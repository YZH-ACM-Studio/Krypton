import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { FinishClient, type FinishContext, type FinishDisplay } from '@/lib/vigil-finish';
import { visibleTarget } from '@/lib/vigil-page';

const eventName = 'vigil:finish-request';

export function requestVigilFinish() {
  document.dispatchEvent(new Event(eventName, { cancelable: true }));
}

interface Props extends FinishContext {
  page: unknown;
  domainId: string;
  uid: number;
  tid: string;
}

function title(view: FinishDisplay) {
  if (view.state === 'loading') return '正在核对考试状态';
  if (view.state === 'failed') return '无法结束考试';
  if (view.state === 'pending') return '正在处理';
  if (view.state === 'exit') return '已确认';
  if (view.preview.action === 'leave') return '退出客户端？';
  if (view.preview.action === 'member') return '结束本人考试？';
  if (view.preview.action === 'end') return '结束考试？';
  return view.preview.mode === 'supplement' ? '交回新增题？' : '交卷？';
}

function description(view: FinishDisplay) {
  if (view.state === 'loading') return '请稍候。';
  if (view.state === 'failed' || view.state === 'pending') return view.message;
  if (view.state === 'exit') return '正在退出客户端，请稍候。';
  if (view.preview.action === 'leave') return '仅退出本次登录，已获得的补考机会保留。';
  if (view.preview.action === 'member') return '仅结束本人考试，其他团队成员可继续作答。';
  if (view.preview.action === 'end') return '结束后将退出客户端，无法继续本场考试。';
  const scope = view.preview.mode === 'supplement' ? '仅交回新增题，原题作答保持锁定。' : '本轮交卷后不能继续修改答案。';
  return `${scope}未保存的答案和未提交的代码不会随交卷提交。`;
}

function label(view: Extract<FinishDisplay, { state: 'confirming' }>) {
  if (view.preview.action === 'leave') return '确认退出';
  if (view.preview.action !== 'handIn') return '确认结束';
  return view.preview.mode === 'supplement' ? '确认交回' : '确认交卷';
}

export function VigilFinishDialog({ page, domainId, uid, tid, ...context }: Props) {
  const [view, show] = useState<FinishDisplay | null>(null);
  const client = useRef<FinishClient | null>(null);
  const target = visibleTarget(page, domainId, uid, tid, window.location.pathname) ? page : null;
  const tag = target?.sessionTag;
  const epoch = target?.bindingEpoch;
  const number = target?.page;
  useLayoutEffect(() => {
    if (!tag || !epoch || !number) return;
    const instance = new FinishClient({ sessionTag: tag, bindingEpoch: epoch, tid, page: number }, show);
    client.current = instance;
    document.addEventListener(eventName, instance.open);
    document.addEventListener('input', instance.edited, true);
    document.addEventListener('vigil:edit', instance.edited);
    window.addEventListener('online', instance.check);
    instance.restore();
    return () => {
      document.removeEventListener(eventName, instance.open);
      document.removeEventListener('input', instance.edited, true);
      document.removeEventListener('vigil:edit', instance.edited);
      window.removeEventListener('online', instance.check);
      instance.dispose();
      client.current = null;
      show(null);
    };
  }, [tag, epoch, tid, number]);
  useLayoutEffect(() => {
    client.current?.update(context);
  });
  if (!target || !view) return null;
  const pending = view.state === 'pending' || view.state === 'exit';
  return (
    <Dialog open onOpenChange={(open) => { if (!open) client.current?.cancel(); }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title(view)}</DialogTitle>
          <DialogDescription>{description(view)}</DialogDescription>
        </DialogHeader>
        {pending && <DialogBody><div role="status" className="text-sm text-fg-muted">请保持网络连接</div></DialogBody>}
        <DialogFooter>
          {!pending && <Button type="button" variant="secondary" onClick={() => client.current?.cancel()}>取消</Button>}
          {view.state === 'pending' && <Button type="button" variant="secondary" onClick={() => client.current?.check()}>重新查询</Button>}
          {view.state === 'confirming' && (
            <Button type="button" variant="primary" onClick={() => client.current?.confirm()}>{label(view)}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
