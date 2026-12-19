/**
 * krypton-announcement admin categories page (`admin_announce_categories.html`).
 */
import { lazy, Suspense, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { ModuleWorkspace } from '@/components/management/module-workspace';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { PRIV } from '@/lib/perms';
import { announcementWorkspaceNav, CategoryChip, type Category } from './shared';

const LazyCategoryEditorDialog = lazy(() =>
  import('./category-editor-dialog').then((mod) => ({ default: mod.CategoryEditorDialog })),
);

export function AdminAnnounceCategoriesPage() {
  const data = useBootstrap().page.data as { categories: Category[] };
  const [editing, setEditing] = useState<Category | null>(null);
  const [creating, setCreating] = useState(false);

  return (
    <ModuleWorkspace
      moduleTitle="公告管理"
      title="分类"
      description="维护公告分类的名称、配色、显示状态和排序。内建分类不可删除。"
      navItems={announcementWorkspaceNav(true)}
      activeKey="categories"
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      actions={
        <Button variant="primary" onClick={() => setCreating(true)} className="min-h-10">
          <Plus />
          新增分类
        </Button>
      }
    >
      <Card>
        <CardContent className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">显示</TableHead>
                <TableHead>名称</TableHead>
                <TableHead className="w-24">key</TableHead>
                <TableHead className="w-24">配色</TableHead>
                <TableHead className="w-20">顺序</TableHead>
                <TableHead className="w-20">内建</TableHead>
                <TableHead className="w-32 pr-5 text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.categories.map((c) => (
                <TableRow key={c._id}>
                  <TableCell className="pl-5">
                    <CategoryChip category={c} />
                  </TableCell>
                  <TableCell className="text-sm font-medium">{c.name}</TableCell>
                  <TableCell className="font-mono text-xs text-fg-subtle">{c.key}</TableCell>
                  <TableCell className="text-xs text-fg-subtle">{c.color}</TableCell>
                  <TableCell className="text-xs tabular text-fg-subtle">{c.order}</TableCell>
                  <TableCell>
                    {c.builtin && (
                      <Badge tone="neutral" variant="outline" size="sm">
                        内建
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="pr-5">
                    <TableActions>
                      <TableAction onClick={() => setEditing(c)} icon={Pencil} className="min-h-10">
                        编辑
                      </TableAction>
                      {!c.builtin && (
                        <TableAction
                          formAction={domainPath('/admin/announce/categories')}
                          hidden={{ operation: 'delete', key: c.key }}
                          icon={Trash2}
                          variant="destructive"
                          className="min-h-10"
                          confirm="确定删除分类？"
                        >
                          删除
                        </TableAction>
                      )}
                    </TableActions>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {(creating || editing) && (
        <Suspense fallback={null}>
          <LazyCategoryEditorDialog
            category={editing}
            onClose={() => {
              setEditing(null);
              setCreating(false);
            }}
          />
        </Suspense>
      )}
    </ModuleWorkspace>
  );
}
