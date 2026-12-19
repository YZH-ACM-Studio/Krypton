/**
 * krypton-announcement public detail page (`announce_detail.html`).
 */
import { lazy, Suspense } from 'react';
import { ArrowUpDown, Eye, Pin } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DateTime } from '@/components/ui/datetime';
import { Page, PageHeader } from '@/components/ui/page';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { CategoryChip, type AnnouncementDoc, type Category } from './shared';

const LazyMarkdownView = lazy(() =>
  import('@/components/markdown-renderer').then((mod) => ({ default: mod.MarkdownView })),
);

export function AnnounceDetailPage() {
  const bs = useBootstrap();
  const data = bs.page.data as {
    doc: AnnouncementDoc;
    category: Category | null;
  };
  return (
    <Page width="prose">
      <PageHeader
        title={data.doc.title}
        meta={(
          <>
            {data.doc.pin ? <Pin className="size-3.5 shrink-0 text-warning-fg" /> : null}
            <CategoryChip category={data.category || undefined} size="md" />
            <span className="min-w-0 break-words">
              <DateTime value={data.doc.publishAt} />
            </span>
            <span className="inline-flex items-center gap-1 tabular">
              <Eye className="size-3.5" />
              {data.doc.views}
            </span>
          </>
        )}
        actions={(
          <Button variant="ghost" size="sm" asChild>
            <a href={domainPath('/announce')}>
              <ArrowUpDown className="rotate-90" />
              返回公告列表
            </a>
          </Button>
        )}
      />
      <Card className="min-w-0 overflow-x-auto">
        <CardContent>
          <Suspense fallback={<div className="min-h-24" aria-busy="true" />}>
            <LazyMarkdownView content={data.doc.content} />
          </Suspense>
        </CardContent>
      </Card>
    </Page>
  );
}
