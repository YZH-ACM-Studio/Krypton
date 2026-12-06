import { BookOpen } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { EmptyState } from '@/components/ui/empty-state';
import { Page, PageHeader } from '@/components/ui/page';
import { Pagination } from '@/components/ui/pagination';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';
import { replaceRouteTokens } from '@/lib/format';

interface SolutionDocument {
  _id?: unknown;
  docId?: unknown;
  parentId?: string | number;
  vote?: number;
}

interface UserSolutionsData {
  udoc?: { _id?: string | number; uname?: string };
  psdocs?: unknown;
  pdict?: Record<string, { pid?: string; title?: string }>;
  page?: unknown;
  pageCount?: unknown;
  count?: unknown;
}

function readCount(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`user_solutions_${name}_invalid`);
  }
  return value;
}

function solutionId(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (value && typeof value === 'object' && '$oid' in value && typeof value.$oid === 'string' && value.$oid.trim()) {
    return value.$oid.trim();
  }
  return '';
}

function readSolutions(value: unknown): SolutionDocument[] {
  if (!Array.isArray(value)) throw new TypeError('user_solutions_list_invalid');
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new TypeError('user_solutions_list_invalid');
    return item as SolutionDocument;
  });
}

export function UserSolutionsPage() {
  const bs = useBootstrap();
  const data = bs.page.data as UserSolutionsData;
  const udoc = data.udoc || {};
  const psdocs = readSolutions(data.psdocs);
  const pdict = data.pdict || {};
  const page = readCount(data.page, 'page', 1);
  const pageCount = readCount(data.pageCount, 'pageCount', 0);
  const count = readCount(data.count, 'count', 0);
  const name = udoc.uname || '用户';
  const profileHref = udoc._id === undefined || udoc._id === null
    ? ''
    : replaceRouteTokens(bs.urls.userDetail, { UID: String(udoc._id) });
  const listHref = profileHref ? `${profileHref}/solutions` : '';

  return (
    <Page width="wide">
      <PageHeader
        title="全部题解"
        description={`${name} 发表的题解`}
        breadcrumb={profileHref ? <Breadcrumb items={[{ label: name, href: profileHref }, { label: '全部题解' }]} /> : undefined}
        meta={<span className="tabular">共 {count} 篇</span>}
      />
      <Panel flush>
        {psdocs.length ? (
          <div className="divide-y divide-line-subtle">
            {psdocs.map((ps) => {
              const id = solutionId(ps.docId) || solutionId(ps._id);
              const problem = pdict[String(ps.parentId)];
              const displayPid = problem?.pid || ps.parentId || '—';
              const title = problem?.title || '题解';
              const href = id && ps.parentId !== undefined && ps.parentId !== null
                ? `${replaceRouteTokens(bs.urls.problemDetail, { PID: String(ps.parentId) })}/solution/${id}`
                : '';
              const row = (
                <>
                  <span className="font-mono text-2xs text-fg-subtle">{displayPid}</span>
                  <span className="truncate">{title}</span>
                  {ps.vote ? (
                    <Badge variant="outline" size="sm" className="ml-auto">
                      {ps.vote}↑
                    </Badge>
                  ) : null}
                </>
              );
              return href ? (
                <a
                  key={id}
                  href={href}
                  className="flex min-h-12 items-center gap-2 px-4 py-3 text-sm transition-colors duration-(--dur-1) ease-(--ease-standard) hover:bg-surface-hover"
                >
                  {row}
                </a>
              ) : (
                <div key={id || title} className="flex min-h-12 items-center gap-2 px-4 py-3 text-sm">
                  {row}
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState icon={<BookOpen />} title={count === 0 ? '还没有题解' : '这一页没有题解'} description={count === 0 ? `${name} 还没有发表题解。` : undefined} />
        )}
      </Panel>
      {listHref && pageCount > 1 ? (
        <Pagination current={page} total={pageCount} baseUrl={listHref} summary={`共 ${count} 篇`} />
      ) : null}
    </Page>
  );
}
