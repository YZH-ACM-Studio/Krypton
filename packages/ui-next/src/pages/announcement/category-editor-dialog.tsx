import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormField, FormRow } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { domainPath } from '@/lib/domain-path';
import { CategoryChip, type Category } from './shared';

export function CategoryEditorDialog({ category, onClose }: { category: Category | null; onClose: () => void }) {
  const isNew = !category;
  const [key, setKey] = useState(category?.key || '');
  const [name, setName] = useState(category?.name || '');
  const [color, setColor] = useState(category?.color || 'gray');
  const [order, setOrder] = useState(category?.order || 100);
  const [hidden, setHidden] = useState(!!category?.hidden);

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="md" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>{isNew ? '新增分类' : '编辑分类'}</DialogTitle>
        </DialogHeader>
        <form method="post" action={domainPath('/admin/announce/categories')} className="flex flex-col">
          <DialogBody className="space-y-4 p-5">
            <input type="hidden" name="operation" value="upsert" />
            {!isNew ? <input type="hidden" name="key" value={key} /> : null}
            <FormRow columns={2}>
              <FormField label="Key" required htmlFor="cat-key">
                <Input id="cat-key" name="key" value={key} onChange={(e) => setKey(e.target.value)} disabled={!isNew} required className="min-h-10" />
              </FormField>
              <FormField label="显示名称" required htmlFor="cat-name">
                <Input id="cat-name" name="name" value={name} onChange={(e) => setName(e.target.value)} required className="min-h-10" />
              </FormField>
            </FormRow>
            <FormRow columns={2}>
              <FormField label="配色" htmlFor="cat-color">
                <SimpleSelect
                  id="cat-color"
                  name="color"
                  value={color}
                  onValueChange={setColor}
                  className="min-h-10"
                  contentClassName="[&_[role=option]]:min-h-10"
                  options={['gray', 'amber', 'blue', 'purple', 'green', 'rose', 'sky'].map((c) => ({
                    value: c,
                    label: c,
                  }))}
                />
              </FormField>
              <FormField label="排序" htmlFor="cat-order">
                <Input
                  id="cat-order"
                  name="order"
                  type="number"
                  value={order}
                  onChange={(e) => setOrder(Number(e.target.value) || 100)}
                  className="min-h-10"
                />
              </FormField>
            </FormRow>
            <label className="flex min-h-10 min-w-0 cursor-pointer items-start gap-2 text-sm">
              <Switch name="hidden" value="true" checked={hidden} onChange={(e) => setHidden(e.target.checked)} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words leading-5">隐藏（仍可用于已有公告，但不出现在新建下拉里）</span>
            </label>
            <div className="rounded-md border border-line bg-surface-sunken p-3">
              <p className="mb-2 text-xs text-fg-subtle">预览：</p>
              <CategoryChip category={{ name: name || '示例', color }} size="md" />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} className="min-h-10">
              取消
            </Button>
            <Button type="submit" variant="primary" className="min-h-10">
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
