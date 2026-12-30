import { useEffect, useState } from 'react';
import { isRecord } from '@hydrooj/common';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { examDomainPath } from '@/lib/domain-path';
import { apiObject } from '@/lib/exam-infra-api';
import { VigilSettings } from './vigil-settings';

interface Scope {
  tid: string;
  machineId?: string;
  expectedSessionId?: string;
  bindingEpoch?: number;
  domainId?: string;
}

export function TeacherDevices({ actionLabel, ...props }: Scope & { actionLabel?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3">
      <Button type="button" size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {actionLabel ?? (props.machineId ? '本机配置与复测' : '调整本场客户端性能')}
      </Button>
      {open ? <Panel title="关联机房考试"><Activities {...props} /></Panel> : null}
    </div>
  );
}

function Activities({ tid, domainId, ...machine }: Scope) {
  const [items, setItems] = useState<Array<{ value: string; label: string }>>();
  const [event, setEvent] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void apiObject(examDomainPath(`/api/admin/vigil/exams/${encodeURIComponent(tid)}/activities`, domainId), { signal: controller.signal }, '读取关联活动失败')
      .then(({ events }) => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(events)) throw new Error('关联考试列表格式错误。');
        const rows = events.map((row: unknown) => {
          if (!isRecord(row) || typeof row.id !== 'string' || typeof row.title !== 'string') throw new Error('关联考试格式错误。');
          return { value: row.id, label: row.title };
        });
        setItems(rows);
        setEvent(rows.length === 1 ? rows[0].value : '');
      }).catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [tid, domainId]);
  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!items) return <p role="status">正在读取关联机房…</p>;
  if (!items.length) return <p className="text-sm">暂无关联的机房考试活动。</p>;
  return (
    <div className="space-y-3">
      {items.length > 1
        ? <SimpleSelect ariaLabel="关联考试" placeholder="选择考试活动" value={event} onValueChange={setEvent} options={items} />
        : <p className="text-sm">{items[0].label}</p>}
      {event ? <VigilSettings eventId={event} domainId={domainId} {...machine} /> : null}
    </div>
  );
}
