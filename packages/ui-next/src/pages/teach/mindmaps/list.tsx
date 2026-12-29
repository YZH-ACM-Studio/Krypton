import { Copy, GitFork, Network, Pencil, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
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
import { DateTime } from '@/components/ui/datetime';
import { Spinner } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input, SearchInput } from '@/components/ui/input';
import { Page, PageHeader, Toolbar } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import {
  cloneTeacherMindmapApi,
  createTeacherMindmapApi,
  deleteTeacherMindmapApi,
  forkPublicMindmapApi,
} from '@/pages/mindmap/api';
import {
  readTeachMindmapsPageData,
  type MindmapLayoutDirection,
  type PublicMindmap,
  type TeacherMindmapListItem,
} from '@/pages/mindmap/types';

const LAYOUT_OPTIONS: Array<{ value: MindmapLayoutDirection; label: string }> = [
  { value: 'RIGHT', label: '中心向左右展开' },
  { value: 'DOWN', label: '从上向下展开' },
];

export function TeachMindmapsPage() {
  const bootstrap = useBootstrap();
  const initial = useMemo(() => readTeachMindmapsPageData(bootstrap.page.data), [bootstrap.page.data]);
  const [myMaps, setMyMaps] = useState<TeacherMindmapListItem[]>(initial.myMaps);
  const [query, setQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const publicById = useMemo(
    () => new Map(initial.publicMaps.map((map) => [map._id, map])),
    [initial.publicMaps],
  );

  const filteredMaps = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('zh-CN');
    if (!normalized) return myMaps;
    return myMaps.filter(
      (map) =>
        map.title.toLocaleLowerCase('zh-CN').includes(normalized) ||
        (map.description ?? '').toLocaleLowerCase('zh-CN').includes(normalized) ||
        map.boundCourses.some((course) => course.title.toLocaleLowerCase('zh-CN').includes(normalized)),
    );
  }, [myMaps, query]);

  const handleClone = async (map: TeacherMindmapListItem) => {
    if (busyId) return;
    setBusyId(map._id);
    setActionError(null);
    try {
      const result = await cloneTeacherMindmapApi({ sourceMapId: map._id });
      toast.success('已复制教师导图副本');
      window.location.assign(domainPath(`/teach/mindmaps/${encodeURIComponent(result.map._id)}/edit`));
    } catch (cause: unknown) {
      setActionError(cause instanceof Error ? cause.message : '复制导图失败');
      setBusyId(null);
    }
  };

  const handleDelete = async (map: TeacherMindmapListItem) => {
    if (busyId || map.boundCourses.length > 0) return;
    const confirmed = await confirmDialog('删除教师导图不会删除题库中的题目，删除后无法恢复。', {
      title: `删除导图「${map.title}」？`,
      confirmLabel: '删除',
      destructive: true,
    });
    if (!confirmed) return;
    setBusyId(map._id);
    setActionError(null);
    try {
      await deleteTeacherMindmapApi({ mapId: map._id, expectedUpdatedAt: map.updatedAt });
      setMyMaps((current) => current.filter((item) => item._id !== map._id));
      toast.success('已删除教师导图');
    } catch (cause: unknown) {
      setActionError(cause instanceof Error ? cause.message : '删除导图失败');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Page width="wide">
      <PageHeader
        title="我的导图"
        description="您在当前域下自建或基于公共导图派生的个人教学导图，可跨学期绑定多门课程并用于组卷。"
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            {initial.publicMaps.length > 0 ? (
              <Button type="button" variant="secondary" onClick={() => setForkOpen(true)}>
                <GitFork /> 基于公共导图派生
              </Button>
            ) : null}
            <Button type="button" variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus /> 新建空白导图
            </Button>
          </div>
        )}
      />

      {actionError ? <Alert tone="danger">{actionError}</Alert> : null}

      <Toolbar>
        <SearchInput
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索导图名称、简介或绑定课程"
          aria-label="搜索我的导图"
          className="w-full sm:w-80"
        />
        <span className="ml-auto text-xs text-fg-subtle tabular">共 {filteredMaps.length} 张导图</span>
      </Toolbar>

      {!filteredMaps.length ? (
        <Panel>
          <EmptyState
            icon={<Network />}
            title={query.trim() ? '没有匹配的教师导图' : '还没有个人教学导图'}
            description={
              query.trim()
                ? '请尝试调整搜索关键词。'
                : '您可以从零新建空白导图，或基于公共知识导图一键派生出可自由调整的个人副本。'
            }
            action={
              query.trim() ? (
                <Button type="button" variant="secondary" onClick={() => setQuery('')}>
                  清除搜索
                </Button>
              ) : (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {initial.publicMaps.length > 0 ? (
                    <Button type="button" variant="secondary" onClick={() => setForkOpen(true)}>
                      <GitFork /> 基于公共导图派生
                    </Button>
                  ) : null}
                  <Button type="button" variant="primary" onClick={() => setCreateOpen(true)}>
                    <Plus /> 新建空白导图
                  </Button>
                </div>
              )
            }
          />
        </Panel>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {filteredMaps.map((map) => {
            const upstream = map.sourcePublicMapId ? publicById.get(map.sourcePublicMapId) : undefined;
            const hasUpdates = Boolean(
              upstream && (!map.sourcePublicMapSyncedAt || upstream.updatedAt > map.sourcePublicMapSyncedAt),
            );
            const isBusy = busyId === map._id;
            const boundCount = map.boundCourses.length;
            return (
              <Panel key={map._id}>
                <div className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <a
                        href={domainPath(`/teach/mindmaps/${encodeURIComponent(map._id)}/edit`)}
                        className="block truncate text-md font-semibold text-fg hover:underline"
                      >
                        {map.title}
                      </a>
                      {map.description ? (
                        <p className="mt-1 line-clamp-2 text-sm text-fg-muted">{map.description}</p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {map.sourcePublicMapId ? (
                        <Badge variant="soft" tone={hasUpdates ? 'info' : 'neutral'} size="sm">
                          {hasUpdates
                            ? `上游有更新 · ${upstream?.title ?? '公共导图'}`
                            : `派生自 ${upstream?.title ?? '公共导图'}`}
                        </Badge>
                      ) : (
                        <Badge variant="outline" size="sm">
                          自建导图
                        </Badge>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs text-fg-subtle">
                    <span>更新于 <DateTime value={map.updatedAt} mode="datetime" /></span>
                    <span>·</span>
                    <span>{map.layoutDirection === 'DOWN' ? '纵向展开' : '左右展开'}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {boundCount > 0 ? (
                      <>
                        <span className="text-xs text-fg-subtle">已绑定课程：</span>
                        {map.boundCourses.map((course) => (
                          <a
                            key={course.tid}
                            href={domainPath(`/course/${encodeURIComponent(course.tid)}/edit?tab=mindmap`)}
                          >
                            <Badge variant="outline" size="sm">
                              {course.title}
                            </Badge>
                          </a>
                        ))}
                      </>
                    ) : (
                      <span className="text-xs text-fg-subtle">暂未绑定课程</span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 border-t border-line-subtle pt-3">
                    <Button asChild variant="primary" size="sm">
                      <a href={domainPath(`/teach/mindmaps/${encodeURIComponent(map._id)}/edit`)}>
                        <Pencil /> 编辑导图
                      </a>
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      loading={isBusy}
                      onClick={() => void handleClone(map)}
                    >
                      <Copy /> 复制副本
                    </Button>
                    <Button
                      type="button"
                      variant="danger-soft"
                      size="sm"
                      disabled={isBusy || boundCount > 0}
                      title={boundCount > 0 ? `仍有 ${boundCount} 门课程绑定此导图，请先解绑课程` : '删除导图'}
                      onClick={() => void handleDelete(map)}
                    >
                      <Trash2 /> 删除
                    </Button>
                  </div>
                </div>
              </Panel>
            );
          })}
        </div>
      )}

      <CreateTeacherMapDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ForkPublicMapDialog open={forkOpen} publicMaps={initial.publicMaps} onOpenChange={setForkOpen} />
    </Page>
  );
}

function CreateTeacherMapDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [layoutDirection, setLayoutDirection] = useState<MindmapLayoutDirection>('RIGHT');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (submitting) return;
    setTitle('');
    setDescription('');
    setLayoutDirection('RIGHT');
    setError(null);
    onOpenChange(false);
  };

  const handleSubmit = async () => {
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const created = await createTeacherMindmapApi({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        layoutDirection,
      });
      window.location.assign(domainPath(`/teach/mindmaps/${encodeURIComponent(created.map._id)}/edit`));
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '新建导图失败');
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>新建空白教师导图</DialogTitle>
          <DialogDescription>新导图仅归属您个人，可用于绑定课程或组卷选点，不会影响全站公共导图。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="导图名称" htmlFor="new-teacher-map-title" required>
            <Input
              id="new-teacher-map-title"
              value={title}
              maxLength={100}
              autoFocus
              disabled={submitting}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：2026 秋 C++ 程序设计大纲"
            />
          </FormField>
          <FormField label="简介（可选）" htmlFor="new-teacher-map-desc">
            <Textarea
              id="new-teacher-map-desc"
              value={description}
              maxLength={2000}
              rows={3}
              disabled={submitting}
              onChange={(event) => setDescription(event.target.value)}
            />
          </FormField>
          <FormField label="布局方向">
            <SimpleSelect
              ariaLabel="新导图布局方向"
              value={layoutDirection}
              disabled={submitting}
              onValueChange={(value) => {
                if (value === 'RIGHT' || value === 'DOWN') setLayoutDirection(value);
              }}
              options={LAYOUT_OPTIONS}
            />
          </FormField>
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={submitting} onClick={close}>
            取消
          </Button>
          <Button type="button" variant="primary" disabled={submitting || !title.trim()} onClick={() => void handleSubmit()}>
            {submitting ? <Spinner /> : <Plus />} 创建并编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ForkPublicMapDialog({
  open,
  publicMaps,
  onOpenChange,
}: {
  open: boolean;
  publicMaps: PublicMindmap[];
  onOpenChange: (open: boolean) => void;
}) {
  const [publicMapId, setPublicMapId] = useState(publicMaps[0]?._id ?? '');
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedPublic = publicMaps.find((map) => map._id === publicMapId) ?? null;

  const close = () => {
    if (submitting) return;
    setError(null);
    onOpenChange(false);
  };

  const handleFork = async () => {
    if (!publicMapId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const forked = await forkPublicMindmapApi({
        publicMapId,
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      window.location.assign(domainPath(`/teach/mindmaps/${encodeURIComponent(forked.map._id)}/edit`));
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : '派生导图失败');
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent size="md" onClose={close}>
        <DialogHeader>
          <DialogTitle>基于公共导图派生个人副本</DialogTitle>
          <DialogDescription>
            将拷贝所选公共导图的节点结构与本域可用公开/校本题指针到您名下，后续可自由调整并随时按需拉取上游增量更新。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <FormField label="选择上游公共导图" required>
            <SimpleSelect
              ariaLabel="选择上游公共导图"
              value={publicMapId}
              disabled={submitting}
              onValueChange={setPublicMapId}
              options={publicMaps.map((map) => ({
                value: map._id,
                label: map.title,
                hint: map.publicVisibility === 'teachers_only' ? '仅教师组卷' : '全站公开',
              }))}
            />
          </FormField>
          <FormField label="自定义名称（留空则沿用公共导图名）" htmlFor="fork-teacher-map-title">
            <Input
              id="fork-teacher-map-title"
              value={title}
              maxLength={100}
              disabled={submitting}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={selectedPublic?.title ?? '导图名称'}
            />
          </FormField>
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={submitting} onClick={close}>
            取消
          </Button>
          <Button type="button" variant="primary" disabled={submitting || !publicMapId} onClick={() => void handleFork()}>
            {submitting ? <Spinner /> : <GitFork />} 确认派生
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
