import { Tag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SearchInput } from '@/components/ui/input';
import { Pagination } from '@/components/ui/pagination';

export interface TaskListData {
  q: string;
  tag: string;
  tagOptions: string[];
  showInactive?: boolean;
  canManage: boolean;
  page: number;
  pageCount: number;
  count: number;
}

function listUrl(data: TaskListData, tag: string) {
  const query = new URLSearchParams();
  if (data.q) query.set('q', data.q);
  if (tag) query.set('tag', tag);
  if (data.showInactive) query.set('showInactive', 'true');
  return `?${query}`;
}

export function TaskListFilters({ data, admin = false }: { data: TaskListData; admin?: boolean }) {
  const searchLabel = admin ? '搜索任务标题' : '搜索任务标题或描述';
  return (
    <form method="get" className="flex w-full min-w-0 flex-wrap items-center gap-3">
      <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
        <SearchInput
          aria-label={searchLabel}
          placeholder={`${searchLabel}…`}
          name="q"
          defaultValue={data.q}
          className="w-full sm:w-72"
        />
        {data.tag && <input type="hidden" name="tag" value={data.tag} />}
        <Button type="submit" variant="secondary">搜索</Button>
      </div>
      {(data.tagOptions.length > 0 || data.tag) && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="按标签筛选">
          <Tag className="size-3.5 text-fg-subtle" aria-hidden="true" />
          {['', ...data.tagOptions].map((tag) => {
            const selected = tag === data.tag;
            return (
              <Button key={tag} asChild size="sm" variant={selected ? 'soft' : 'ghost'} className="max-w-full min-w-0">
                <a href={listUrl(data, selected ? '' : tag)} aria-current={selected ? 'true' : undefined}>
                  <span className="min-w-0 truncate">{tag || '全部'}</span>
                </a>
              </Button>
            );
          })}
        </div>
      )}
      {!admin && data.canManage && (
        <Checkbox
          name="showInactive"
          value="true"
          defaultChecked={data.showInactive}
          onChange={(event) => event.currentTarget.form?.requestSubmit()}
          label="显示已停用"
        />
      )}
    </form>
  );
}

export function TaskListPagination({ data }: { data: TaskListData }) {
  return <Pagination current={data.page} total={data.pageCount} baseUrl={listUrl(data, data.tag)} summary={`共 ${data.count} 个任务`} />;
}
