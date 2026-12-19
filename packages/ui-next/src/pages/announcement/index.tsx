/**
 * krypton-announcement public list page (`announce_list.html`).
 */
import { ArrowUpDown, Pin } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DateTime } from '@/components/ui/datetime';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Page, PageHeader } from '@/components/ui/page';
import { Pagination } from '@/components/ui/pagination';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { CategoryChip, type AnnouncementDoc, type Category } from './shared';

export function AnnounceListPage() {
  const bs = useBootstrap();
  const data = bs.page.data as {
    docs: AnnouncementDoc[];
    total: number;
    page: number;
    limit: number;
    category: string;
    categories: Category[];
    sort?: 'asc' | 'desc';
  };
  const catMap = new Map(data.categories.map((c) => [c.key, c]));
  const pcount = Math.max(1, Math.ceil(data.total / data.limit));
  const currentSort = data.sort === 'asc' ? 'asc' : 'desc';

  // Preserve current filters when building pagination / sort-toggle URLs.
  const parts: string[] = [];
  if (data.category) parts.push(`category=${encodeURIComponent(data.category)}`);
  if (currentSort === 'asc') parts.push('sort=asc');
  const baseQuery = parts.length ? `?${parts.join('&')}&` : '?';

  const toggleSortUrl = () => {
    const np: string[] = [];
    if (data.category) np.push(`category=${encodeURIComponent(data.category)}`);
    if (currentSort === 'desc') np.push('sort=asc'); // otherwise omit (= desc default)
    return domainPath(np.length ? `/announce?${np.join('&')}` : '/announce');
  };

  return (
    <Page width="wide">
      <PageHeader
        title="公告"
        actions={(
          <Button asChild variant="secondary" size="sm">
            <a href={toggleSortUrl()}>
              <ArrowUpDown />
              {currentSort === 'desc' ? '最新优先' : '最早优先'}
            </a>
          </Button>
        )}
      />

      <div className="min-w-0 max-w-full overflow-x-auto">
        <MiniTabs
          size="sm"
          className="max-w-full overflow-x-auto"
          value={data.category || 'all'}
          onValueChange={(v) => {
            const q: string[] = [];
            if (v !== 'all') q.push(`category=${encodeURIComponent(v)}`);
            if (currentSort === 'asc') q.push('sort=asc');
            window.location.href = domainPath(q.length ? `/announce?${q.join('&')}` : '/announce');
          }}
          items={[{ value: 'all', label: '全部' }, ...data.categories.map((c) => ({ value: c.key, label: c.name }))]}
        />
      </div>

      <Card className="min-w-0">
        <CardContent className="p-0">
          {data.docs.length === 0 ? (
            <p className="py-12 text-center text-sm text-fg-muted">暂无公告</p>
          ) : (
            <ul className="divide-y divide-line">
              {data.docs.map((doc) => {
                const cat = catMap.get(doc.category);
                return (
                  <li key={doc._id} className="min-w-0">
                    <a href={domainPath(`/announce/${doc._id}`)} className="flex min-w-0 items-center gap-3 px-5 py-3.5 transition-colors hover:bg-surface-hover">
                      {doc.pin ? <Pin className="size-3.5 shrink-0 text-warning-fg" /> : <span className="size-3.5 shrink-0" />}
                      <CategoryChip category={cat} />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">{doc.title}</span>
                      <span className="shrink-0 text-xs text-fg-subtle">
                        <DateTime value={doc.publishAt} mode="date" />
                      </span>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {pcount > 1 && (
        <div className="flex justify-center">
          <Pagination current={data.page} total={pcount} baseUrl={baseQuery} />
        </div>
      )}
    </Page>
  );
}
