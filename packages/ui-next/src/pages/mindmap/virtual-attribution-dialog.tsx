import { Ban, Pencil, Plus, Save, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  confirmDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import {
  createVirtualAttributionApi,
  disableVirtualAttributionApi,
  fetchVirtualAttributionsApi,
  renameVirtualAttributionApi,
  type VirtualAttributionCatalogItem,
} from './virtual-attribution-api';

export interface VirtualAttributionCatalogDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCatalogChange?: (items: VirtualAttributionCatalogItem[]) => void;
}

export function VirtualAttributionCatalogDialog({
  open,
  onOpenChange,
  onCatalogChange,
}: VirtualAttributionCatalogDialogProps) {
  const [items, setItems] = useState<VirtualAttributionCatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const onCatalogChangeRef = useRef(onCatalogChange);
  onCatalogChangeRef.current = onCatalogChange;

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchVirtualAttributionsApi(false, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setItems(result.items);
        onCatalogChangeRef.current?.(result.items);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error && cause.message ? cause.message : '展示署名目录加载失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [open]);

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createVirtualAttributionApi(trimmed);
      setItems(result.items);
      setNewName('');
      onCatalogChangeRef.current?.(result.items);
      toast.success(`已新增展示署名「${result.item.name}」`);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '新增展示署名失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async (item: VirtualAttributionCatalogItem) => {
    const trimmed = editingName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await renameVirtualAttributionApi(item.id, trimmed, item.revision);
      setItems(result.items);
      setEditingId(null);
      setEditingName('');
      onCatalogChangeRef.current?.(result.items);
      toast.success(`已更新展示署名名称为「${result.item.name}」`);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '重命名展示署名失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (item: VirtualAttributionCatalogItem) => {
    if (busy || !item.active) return;
    const confirmed = await confirmDialog(
      `停用「${item.name}」后，不能再挂接到新的题目或课程节点；已挂接对象的历史展示和筛选仍会保留。`,
      {
        title: '确认停用展示署名？',
        confirmLabel: '确认停用',
        destructive: true,
      },
    );
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const result = await disableVirtualAttributionApi(item.id, item.revision);
      setItems(result.items);
      onCatalogChangeRef.current?.(result.items);
      toast.success(`已停用展示署名「${result.item.name}」`);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '停用展示署名失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="lg" onClose={() => !busy && onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>管理展示署名（非登录）</DialogTitle>
          <DialogDescription>
            展示署名仅用于题目与课程节点的对外归集和筛选，不会创建可登录账号，也不会赋予任何编辑或管理权限。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {error ? <Alert tone="danger">{error}</Alert> : null}

          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              aria-label="新增展示署名名称"
              value={newName}
              maxLength={60}
              disabled={busy}
              placeholder="例如：计算机学院教研室、ACM 集训队"
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleCreate();
                }
              }}
              className="min-w-0 flex-1"
            />
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy || !newName.trim()}
              loading={busy}
              onClick={() => void handleCreate()}
              className="shrink-0"
            >
              <Plus />
              新增展示署名
            </Button>
          </div>

          {loading ? (
            <p className="py-6 text-center text-sm text-fg-muted">正在加载展示署名目录…</p>
          ) : items.length === 0 ? (
            <EmptyState compact title="还没有展示署名" description="可在上方创建教研室、课程组或集训队等非登录展示署名。" />
          ) : (
            <ul className="divide-y divide-line-subtle rounded-lg border border-line bg-surface">
              {items.map((item) => {
                const isEditing = editingId === item.id;
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    {isEditing ? (
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <Input
                          size="sm"
                          aria-label="新展示署名名称"
                          value={editingName}
                          maxLength={60}
                          disabled={busy}
                          onChange={(event) => setEditingName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault();
                              void handleRename(item);
                            }
                          }}
                          className="min-w-40 flex-1"
                        />
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          disabled={busy || !editingName.trim()}
                          onClick={() => void handleRename(item)}
                        >
                          <Save />
                          保存名称
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            setEditingId(null);
                            setEditingName('');
                          }}
                        >
                          <X />
                          取消
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="truncate text-sm font-medium text-fg">{item.name}</span>
                          <Badge variant={item.active ? 'soft' : 'outline'} tone={item.active ? 'success' : 'neutral'} size="sm">
                            {item.active ? '启用中' : '已停用'}
                          </Badge>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`重命名 ${item.name}`}
                            onClick={() => {
                              setEditingId(item.id);
                              setEditingName(item.name);
                              setError(null);
                            }}
                          >
                            <Pencil />
                            重命名
                          </Button>
                          {item.active ? (
                            <Button
                              type="button"
                              variant="danger-soft"
                              size="sm"
                              disabled={busy}
                              aria-label={`停用 ${item.name}`}
                              onClick={() => void handleDisable(item)}
                            >
                              <Ban />
                              停用
                            </Button>
                          ) : null}
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
