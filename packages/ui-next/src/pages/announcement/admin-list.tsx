/**
 * krypton-announcement admin list page (`admin_announce_list.html`).
 */
import { useMemo, useState } from 'react';
import { Calendar, Eye, EyeOff, GripVertical, Pencil, Pin, PinOff, Plus, Save, Trash2 } from 'lucide-react';
import { ModuleWorkspace } from '@/components/management/module-workspace';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DateTime } from '@/components/ui/datetime';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { announcementWorkspaceNav, CategoryChip, type AnnouncementDoc, type Category } from './shared';

interface AdminListBody {
  docs: AnnouncementDoc[];
  categories: Category[];
  canEditGlobal: boolean;
}

export function AdminAnnounceListPage() {
  const data = useBootstrap().page.data as AdminListBody;
  const catMap = new Map(data.categories.map((c) => [c.key, c]));

  // Drag-and-drop reorder state — held locally; flushed on save.
  const [orderedIds, setOrderedIds] = useState<string[]>(() => data.docs.map((d) => d._id));
  const dragRef = useState<string | null>(null);
  const [savingOrder, setSavingOrder] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);

  const items = useMemo(() => {
    const map = new Map(data.docs.map((d) => [d._id, d]));
    const ordered = orderedIds.map((id) => map.get(id)).filter((d): d is AnnouncementDoc => !!d);
    // Append any docs not in orderedIds (e.g., a new one created since mount).
    for (const d of data.docs) if (!orderedIds.includes(d._id)) ordered.push(d);
    return ordered;
  }, [data.docs, orderedIds]);

  const handleSaveOrder = async () => {
    if (savingOrder) return;
    setSavingOrder(true);
    setOrderError(null);
    const form = new URLSearchParams();
    form.set('operation', 'reorder');
    for (const id of orderedIds) form.append('orderedIds', id);
    try {
      const response = await fetchHydroResponse(domainPath('/admin/announce'), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: form,
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '保存顺序失败'));
      window.location.reload();
    } catch (error) {
      setOrderError(error instanceof Error ? error.message : String(error));
      setSavingOrder(false);
    }
  };

  return (
    <ModuleWorkspace
      moduleTitle="公告管理"
      title="公告"
      description="集中维护当前域公告；系统管理员还可以发布全站公告和管理分类。"
      navItems={announcementWorkspaceNav(data.canEditGlobal)}
      activeKey="announcements"
      bypassPrivGate
      actions={
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => void handleSaveOrder()} className="min-h-10" disabled={savingOrder}>
            <Save />
            {savingOrder ? '保存中…' : '保存顺序'}
          </Button>
          <Button asChild variant="primary" className="min-h-10">
            <a href={domainPath('/admin/announce/new')}>
              <Plus />
              新建公告
            </a>
          </Button>
        </div>
      }
    >
      {orderError ? (
        <p role="alert" className="rounded-lg border border-danger-line bg-danger-soft px-4 py-3 text-sm text-danger-fg">
          {orderError}
        </p>
      ) : null}
      <Card>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 pl-5" />
                <TableHead className="w-14">置顶</TableHead>
                <TableHead className="w-20">范围</TableHead>
                <TableHead className="w-24">分类</TableHead>
                <TableHead>标题</TableHead>
                <TableHead className="w-32">发布时间</TableHead>
                <TableHead className="w-24">状态</TableHead>
                <TableHead className="w-32 pr-5 text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((doc) => {
                const cat = catMap.get(doc.category);
                const canEdit = doc.scope !== 'global' || data.canEditGlobal;
                return (
                  <TableRow
                    key={doc._id}
                    {...(canEdit ? { draggable: true } : {})}
                    onDragStart={() => {
                      if (!canEdit) return;
                      dragRef[1](doc._id);
                    }}
                    onDragOver={(e) => {
                      if (canEdit) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (!canEdit) return;
                      const from = dragRef[0];
                      if (!from || from === doc._id) return;
                      const fromIdx = orderedIds.indexOf(from);
                      const toIdx = orderedIds.indexOf(doc._id);
                      if (fromIdx === -1 || toIdx === -1) return;
                      const next = [...orderedIds];
                      next.splice(fromIdx, 1);
                      next.splice(toIdx, 0, from);
                      setOrderedIds(next);
                    }}
                  >
                    <TableCell className="pl-5">
                      {canEdit ? <GripVertical className="size-3.5 cursor-grab text-fg-subtle" /> : null}
                    </TableCell>
                    <TableCell>{doc.pin ? <Pin className="size-4 text-warning-fg" /> : null}</TableCell>
                    <TableCell>
                      <Badge variant="outline" tone="neutral" size="sm">
                        {doc.scope === 'global' ? '全局' : '当前域'}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <CategoryChip category={cat} />
                    </TableCell>
                    <TableCell className="text-sm font-medium">
                      <a href={domainPath(`/announce/${doc._id}`)} className="inline-flex min-h-10 min-w-0 items-center text-fg hover:text-brand-fg">
                        {doc.title}
                      </a>
                    </TableCell>
                    <TableCell className="text-xs text-fg-subtle">
                      <DateTime value={doc.publishAt} mode="date" />
                    </TableCell>
                    <TableCell>
                      {doc.hidden ? (
                        <Badge tone="danger" size="sm">
                          <EyeOff className="size-3" />
                          隐藏
                        </Badge>
                      ) : new Date(doc.publishAt) > new Date() ? (
                        <Badge tone="info" size="sm">
                          <Calendar className="size-3" />
                          定时
                        </Badge>
                      ) : doc.unpublishAt && new Date(doc.unpublishAt) <= new Date() ? (
                        <Badge tone="neutral" size="sm">
                          已下线
                        </Badge>
                      ) : (
                        <Badge tone="success" size="sm">
                          <Eye className="size-3" />
                          已发布
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="pr-5">
                      {canEdit ? (
                        <TableActions>
                          <TableAction href={domainPath(`/admin/announce/${doc._id}/edit`)} icon={Pencil} className="min-h-10">
                            编辑
                          </TableAction>
                          <TableAction
                            formAction={domainPath(`/admin/announce/${doc._id}/edit`)}
                            hidden={{ operation: 'update', aid: doc._id, pin: doc.pin ? 'false' : 'true' }}
                            icon={doc.pin ? PinOff : Pin}
                            className="min-h-10"
                          >
                            {doc.pin ? '取消置顶' : '置顶'}
                          </TableAction>
                          <TableAction
                            formAction={domainPath(`/admin/announce/${doc._id}/edit`)}
                            hidden={{ operation: 'delete', aid: doc._id }}
                            icon={Trash2}
                            variant="destructive"
                            className="min-h-10"
                            confirm="确定要删除这条公告吗？该操作无法撤销。"
                          >
                            删除
                          </TableAction>
                        </TableActions>
                      ) : (
                        <span className="text-xs text-fg-subtle">仅查看</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-12 text-center text-sm text-fg-muted">
                    暂无公告，点击右上角新建。
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </ModuleWorkspace>
  );
}
