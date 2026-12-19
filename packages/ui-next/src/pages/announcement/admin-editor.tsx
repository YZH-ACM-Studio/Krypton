/**
 * krypton-announcement admin editor page (`admin_announce_edit.html`).
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Save } from 'lucide-react';
import { ModuleWorkspace } from '@/components/management/module-workspace';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import type { SimpleSelectProps } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { announcementWorkspaceNav, type AnnouncementDoc, type Category } from './shared';

const LazyMarkdownEditor = lazy(() =>
  import('@/components/markdown-renderer').then((mod) => ({ default: mod.MarkdownEditor })),
);
const LazySimpleSelect = lazy(() =>
  import('@/components/ui/select').then((mod) => ({ default: mod.SimpleSelect })),
);

function SimpleSelect(props: SimpleSelectProps) {
  return (
    <Suspense
      fallback={(
        <>
          <div className="min-h-10 w-full rounded-md border border-line bg-surface-sunken" aria-busy="true" />
          {props.name ? <input type="hidden" name={props.name} value={props.value ?? props.defaultValue ?? ''} readOnly /> : null}
        </>
      )}
    >
      <LazySimpleSelect {...props} />
    </Suspense>
  );
}

interface EditorBody {
  doc: AnnouncementDoc | null;
  categories: Category[];
  canEditGlobal: boolean;
}

const ANNOUNCE_EDITOR_MIN_HEIGHT = 480;
const ANNOUNCE_EDITOR_MIN_HEIGHT_SHORT = 240;
const SHORT_MARKDOWN_QUERY = '(max-height: 56rem)';

/** datetime-local and the server both read `YYYY-MM-DDTHH:mm` as local time. */
function toDateTimeLocalValue(value: string | Date): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError(`公告时间无效: ${String(value)}`);
  }
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function useShortScreenMarkdownMinHeight(): number {
  const [minHeight, setMinHeight] = useState(ANNOUNCE_EDITOR_MIN_HEIGHT);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(SHORT_MARKDOWN_QUERY);
    const apply = () => setMinHeight(media.matches ? ANNOUNCE_EDITOR_MIN_HEIGHT_SHORT : ANNOUNCE_EDITOR_MIN_HEIGHT);
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, []);
  return minHeight;
}

export function AdminAnnounceEditorPage() {
  const bs = useBootstrap();
  const data = bs.page.data as EditorBody;
  const uid = bs.user.id;
  const markdownMinHeight = useShortScreenMarkdownMinHeight();
  const isNew = !data.doc;
  const initialContent = data.doc?.content || '';
  const contentRef = useRef(initialContent);
  const contentInputRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(data.doc?.title || '');
  const [category, setCategory] = useState(data.doc?.category || data.categories[0]?.key || 'announcement');
  const [scope, setScope] = useState<'global' | 'domain'>(data.doc?.scope || 'domain');
  const [pin, setPin] = useState(!!data.doc?.pin);
  const [hidden, setHidden] = useState(!!data.doc?.hidden);
  const [publishAt, setPublishAt] = useState(() => toDateTimeLocalValue(data.doc?.publishAt || new Date()));
  const [unpublishAt, setUnpublishAt] = useState(() => (data.doc?.unpublishAt ? toDateTimeLocalValue(data.doc.unpublishAt) : ''));

  const handleContentChange = useCallback((next: string) => {
    contentRef.current = next;
    if (contentInputRef.current) {
      contentInputRef.current.value = next;
    }
  }, []);

  const pasteUpload = useMemo(
    () => ({
      endpoint: '/file',
      makeUrl: (filename: string) => `/file/${uid}/${filename}?noDisposition=1`,
    }),
    [uid],
  );

  return (
    <ModuleWorkspace
      moduleTitle="公告管理"
      title={isNew ? '新建公告' : '编辑公告'}
      description={isNew ? '撰写正文并设置发布范围与时间。' : '修改公告内容和发布设置，保存后立即按现有可见性规则生效。'}
      navItems={announcementWorkspaceNav(data.canEditGlobal)}
      activeKey="announcements"
      bypassPrivGate
      actions={
        <Button asChild variant="secondary" className="min-h-10">
          <a href={domainPath('/admin/announce')}>返回列表</a>
        </Button>
      }
    >
      <form method="post" action={domainPath(isNew ? '/admin/announce' : `/admin/announce/${data.doc!._id}/edit`)} className="space-y-5">
        <input type="hidden" name="operation" value={isNew ? 'create' : 'update'} />
        {!isNew && <input type="hidden" name="aid" value={data.doc!._id} />}
        <input ref={contentInputRef} type="hidden" name="content" value={contentRef.current} readOnly />
        {/* Explicit booleans preserve the existing update contract when a
            checkbox is cleared; unchecked native checkboxes submit nothing. */}
        <input type="hidden" name="pin" value={pin ? 'true' : 'false'} />
        <input type="hidden" name="hidden" value={hidden ? 'true' : 'false'} />

        <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_20rem] xl:items-start">
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle className="text-lg">公告内容</CardTitle>
            </CardHeader>
            <CardContent className="space-y-5">
              <FormField label="标题" required htmlFor="ann-title">
                <Input id="ann-title" name="title" value={title} onChange={(e) => setTitle(e.target.value)} required className="min-h-10" />
              </FormField>
              <FormField label="正文（Markdown）">
                <Suspense fallback={<div className="min-h-48 rounded-md border border-line bg-surface-sunken" aria-busy="true" />}>
                  <LazyMarkdownEditor
                    value={initialContent}
                    onChange={handleContentChange}
                    minHeight={markdownMinHeight}
                    pasteUpload={pasteUpload}
                  />
                </Suspense>
              </FormField>
            </CardContent>
          </Card>

          <div className="min-w-0 space-y-5">
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="text-lg">发布设置</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <FormField label="分类" required htmlFor="ann-cat">
                  <SimpleSelect
                    id="ann-cat"
                    name="category"
                    value={category}
                    onValueChange={setCategory}
                    className="min-h-10"
                    contentClassName="[&_[role=option]]:min-h-10"
                    options={data.categories.map((c) => ({ value: c.key, label: c.name }))}
                  />
                </FormField>
                <FormField label="范围" htmlFor="ann-scope">
                  <SimpleSelect
                    id="ann-scope"
                    name="scope"
                    value={scope}
                    onValueChange={(v) => setScope(v as 'global' | 'domain')}
                    disabled={!isNew}
                    className="min-h-10"
                    contentClassName="[&_[role=option]]:min-h-10"
                    options={[{ value: 'domain', label: '当前域' }, ...(data.canEditGlobal ? [{ value: 'global', label: '全局（全 OJ）' }] : [])]}
                  />
                </FormField>
                <FormField label="发布时间" htmlFor="ann-pub">
                  <Input
                    id="ann-pub"
                    name="publishAt"
                    type="datetime-local"
                    value={publishAt}
                    onChange={(e) => setPublishAt(e.target.value)}
                    className="min-h-10 min-w-0 w-full"
                  />
                </FormField>
                <FormField label="下线时间（可选）" htmlFor="ann-unpub">
                  <Input
                    id="ann-unpub"
                    name="unpublishAt"
                    type="datetime-local"
                    value={unpublishAt}
                    onChange={(e) => setUnpublishAt(e.target.value)}
                    className="min-h-10 min-w-0 w-full"
                  />
                </FormField>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-lg">展示状态</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                  <Switch checked={pin} onChange={(e) => setPin(e.target.checked)} />
                  置顶
                </label>
                <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                  <Switch checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
                  隐藏（暂不公开）
                </label>
              </CardContent>
            </Card>
          </div>
        </div>

        <div className="sticky bottom-0 z-20 -mx-1 flex min-w-0 flex-wrap justify-end gap-2 border-t border-line bg-bg px-1 pt-4 pb-4">
          <Button type="button" variant="ghost" asChild className="min-h-10">
            <a href={domainPath('/admin/announce')}>取消</a>
          </Button>
          <Button type="submit" variant="primary" className="min-h-10">
            <Save />
            {isNew ? '创建' : '保存'}
          </Button>
        </div>
      </form>
    </ModuleWorkspace>
  );
}
