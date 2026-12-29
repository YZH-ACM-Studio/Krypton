/** Public read-only mindmap browser (`/mindmap`). */
import { ReactFlowProvider } from '@xyflow/react';
import { ExternalLink, Network, Sparkles, UserRound } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { PageHeader, Toolbar, Workspace } from '@/components/ui/page';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Difficulty } from '@/components/ui/verdict';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { loadNodeProblems, mindmapProblemHref, MindmapApiError, virtualAccountHref } from './api';
import { initialCollapsedNodes, MindmapCanvas } from './canvas';
import {
  readPublicMindmapPageData,
  virtualAccountOptionLabel,
  type MindmapNode,
  type PanelProblem,
} from './types';

/** Complement of the `lg` sidebar (`min-width: 1024px`). */
const PUBLIC_DESKTOP_QUERY = '(min-width: 1024px)';

function mapPageHref(mapId: string, virtualOwnerUid: number | null): string {
  const params = new URLSearchParams();
  params.set('map', mapId);
  if (virtualOwnerUid !== null) params.set('virtualOwnerUid', String(virtualOwnerUid));
  return domainPath(`/mindmap?${params.toString()}`);
}

function ownerFilterHref(virtualOwnerUid: string): string {
  return domainPath(
    virtualOwnerUid
      ? `/mindmap?virtualOwnerUid=${encodeURIComponent(virtualOwnerUid)}`
      : '/mindmap',
  );
}

function useMatchMedia(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(query);
    const sync = () => setMatches(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [query]);
  return matches;
}

function NodeSummary({ selected, compact }: { selected: MindmapNode; compact?: boolean }) {
  return (
    <>
      {compact ? null : <p className="text-2xs font-medium text-fg-subtle">知识节点</p>}
      {compact ? null : <h2 className="mt-1 truncate text-lg font-semibold text-fg">{selected.topic}</h2>}
      {selected.description ? <p className="mt-1 line-clamp-2 text-sm text-fg-muted">{selected.description}</p> : null}
      {selected.tags.length ? (
        <div className={cn('flex flex-wrap gap-1.5', selected.description || !compact ? 'mt-3' : 'mt-1')}>
          {selected.tags.map((tag) => (
            <Badge key={tag} variant="outline" size="sm">
              {tag}
            </Badge>
          ))}
        </div>
      ) : null}
    </>
  );
}

function ProblemFilters({
  query,
  sort,
  onQueryChange,
  onSortChange,
}: {
  query: string;
  sort: 'pid' | 'difficulty' | 'accept';
  onQueryChange: (value: string) => void;
  onSortChange: (value: 'pid' | 'difficulty' | 'accept') => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <SearchInput
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder="搜索题号或标题"
        size="sm"
      />
      <MiniTabs
        size="sm"
        value={sort}
        onValueChange={(value) => onSortChange(value as typeof sort)}
        items={[
          { value: 'pid', label: '题号' },
          { value: 'difficulty', label: '难度' },
          { value: 'accept', label: '通过数' },
        ]}
      />
    </div>
  );
}

function ProblemResults({
  problems,
  visibleProblems,
  loading,
  problemError,
}: {
  problems: PanelProblem[];
  visibleProblems: PanelProblem[];
  loading: boolean;
  problemError: string | null;
}) {
  return (
    <>
      {loading ? <p className="py-10 text-center text-sm text-fg-muted">正在加载…</p> : null}
      {!loading && problemError ? <p className="px-4 py-10 text-center text-sm text-danger-fg">{problemError}</p> : null}
      {!loading && !problemError && !visibleProblems.length ? (
        <p className="py-10 text-center text-sm text-fg-muted">{problems.length ? '没有匹配题目' : '此节点暂无公开题目'}</p>
      ) : null}
      {!loading && !problemError ? (
        <ul className="divide-y divide-line-subtle">
          {visibleProblems.map((problem) => (
            <li key={`${problem.domainId}:${problem.docId}`}>
              <a href={mindmapProblemHref(problem)} className="flex min-h-12 items-center gap-2 px-4 py-3 hover:bg-surface-hover">
                <Difficulty level={problem.difficulty} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-fg">{problem.title}</span>
                  <span className="block font-mono text-2xs text-fg-subtle">
                    {problem.pid} · <span className="tabular">{problem.nAccept}/{problem.nSubmit}</span>
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function ProblemPanel({
  selected,
  problems,
  visibleProblems,
  loading,
  problemError,
  query,
  sort,
  onQueryChange,
  onSortChange,
}: {
  selected: MindmapNode | null;
  problems: PanelProblem[];
  visibleProblems: PanelProblem[];
  loading: boolean;
  problemError: string | null;
  query: string;
  sort: 'pid' | 'difficulty' | 'accept';
  onQueryChange: (value: string) => void;
  onSortChange: (value: 'pid' | 'difficulty' | 'accept') => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className="border-b border-line-subtle px-4 py-4">
        {selected ? (
          <NodeSummary selected={selected} />
        ) : (
          <EmptyState compact icon={<Sparkles />} title="选择一个节点查看公开题目" />
        )}
      </header>
      {selected ? (
        <>
          <div className="shrink-0 border-b border-line-subtle p-3">
            <ProblemFilters query={query} sort={sort} onQueryChange={onQueryChange} onSortChange={onSortChange} />
          </div>
          <ScrollArea className="min-h-0 flex-1">
            <ProblemResults
              problems={problems}
              visibleProblems={visibleProblems}
              loading={loading}
              problemError={problemError}
            />
          </ScrollArea>
        </>
      ) : null}
    </div>
  );
}

export function MindmapPage() {
  const bootstrap = useBootstrap();
  const data = useMemo(() => readPublicMindmapPageData(bootstrap.page.data), [bootstrap.page.data]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [problems, setProblems] = useState<PanelProblem[]>([]);
  const [loading, setLoading] = useState(false);
  const [problemError, setProblemError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'pid' | 'difficulty' | 'accept'>('pid');
  const [collapsed, setCollapsed] = useState(() =>
    initialCollapsedNodes(data.nodes, data.activeMap?.rootNodeId ?? null),
  );

  const activeMap = data.activeMap;
  const selected = selectedId ? data.nodes.find((node) => node._id === selectedId) ?? null : null;

  useEffect(() => {
    setQuery('');
    if (!selectedId || !activeMap) {
      setProblems([]);
      setProblemError(null);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setProblemError(null);
    void loadNodeProblems(activeMap._id, selectedId, false, true)
      .then((items) => {
        if (!cancelled) setProblems(items);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setProblems([]);
        setProblemError(
          error instanceof MindmapApiError && error.status === 403
            ? '你没有浏览题库关联信息的权限'
            : error instanceof Error && error.message
              ? error.message
              : '关联题目加载失败',
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeMap, selectedId]);

  const visibleProblems = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    let result = normalized
      ? problems.filter((problem) => problem.pid.toLowerCase().includes(normalized) || problem.title.toLowerCase().includes(normalized))
      : problems;
    if (sort === 'difficulty') result = [...result].sort((left, right) => left.difficulty - right.difficulty);
    else if (sort === 'accept') result = [...result].sort((left, right) => right.nAccept - left.nAccept);
    else result = [...result].sort((left, right) => left.pid.localeCompare(right.pid, 'zh-CN', { numeric: true }));
    return result;
  }, [problems, query, sort]);

  const compact = !useMatchMedia(PUBLIC_DESKTOP_QUERY);

  const ownerFilterSelect = data.virtualAccountOptions.length > 0 ? (
    <SimpleSelect
      value={data.virtualOwnerUid === null ? '' : String(data.virtualOwnerUid)}
      onValueChange={(nextUid) => window.location.assign(ownerFilterHref(nextUid))}
      options={[
        { value: '', label: '全部课程组' },
        ...data.virtualAccountOptions.map((account) => ({
          value: String(account.uid),
          label: virtualAccountOptionLabel(account),
        })),
      ]}
      ariaLabel="课程组"
      size="sm"
      className="w-48 shrink-0"
      contentClassName="[&_[role=option]]:min-h-10"
    />
  ) : null;

  if (data.maps.length === 0 && data.virtualOwnerUid === null) {
    return (
      <Workspace className="flex w-full min-w-0 overflow-hidden">
        <EmptyState
          className="my-auto"
          icon={<Network />}
          title="还没有公开的知识导图"
          description="管理员发布全站公开导图后会在这里显示。"
        />
      </Workspace>
    );
  }

  if (!activeMap || data.maps.length === 0) {
    return (
      <Workspace className="flex w-full min-w-0 overflow-hidden">
        <div className="shrink-0 px-4 pt-4 sm:px-6">
          <PageHeader title="知识导图" />
        </div>
        <Toolbar className="h-10 shrink-0 border-b border-line bg-surface px-2">
          {ownerFilterSelect}
        </Toolbar>
        <EmptyState
          className="my-auto"
          icon={<Network />}
          title="当前课程组下暂无公开导图"
          description="请切换其他课程组，或清除筛选查看全部公开知识导图。"
          action={(
            <Button type="button" variant="secondary" size="sm" onClick={() => window.location.assign(ownerFilterHref(''))}>
              清除筛选
            </Button>
          )}
        />
      </Workspace>
    );
  }

  return (
    <ReactFlowProvider>
      <Workspace className="flex w-full min-w-0 overflow-hidden">
        <div className="shrink-0 px-4 pt-4 sm:px-6">
          <PageHeader
            title={activeMap.title}
            description={activeMap.description}
          />
        </div>
        <Toolbar className="h-10 shrink-0 flex-nowrap border-b border-line bg-surface px-2">
          <SimpleSelect
            value={activeMap._id}
            onValueChange={(mapId) => window.location.assign(mapPageHref(mapId, data.virtualOwnerUid))}
            options={data.maps.map((map) => ({
              value: map._id,
              label: map.title,
              ...(map.virtualOwner ? { hint: map.virtualOwner.uname } : {}),
            }))}
            placeholder="选择公开导图"
            ariaLabel="公共导图"
            size="sm"
            className="w-56 shrink-0"
            contentClassName="[&_[role=option]]:min-h-10"
          />
          {ownerFilterSelect}
          {activeMap.virtualOwner ? (
            <Button asChild variant="ghost" size="sm" className="shrink-0">
              <a href={virtualAccountHref(activeMap.virtualOwner.uid)}>
                <UserRound aria-hidden="true" />
                <span>{activeMap.virtualOwner.uname}</span>
                <ExternalLink aria-hidden="true" className="size-3 text-fg-subtle" />
              </a>
            </Button>
          ) : null}
          <span className="ml-auto hidden text-xs text-fg-subtle tabular sm:inline">
            {data.nodes.length} 个知识节点
          </span>
        </Toolbar>
        <div className="flex min-h-0 min-w-0 flex-1">
          <section className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <MindmapCanvas
              nodes={data.nodes}
              config={activeMap}
              selectedId={selectedId}
              onSelect={setSelectedId}
              collapsed={collapsed}
              onCollapsedChange={setCollapsed}
            />
          </section>
          <aside className="hidden min-h-0 w-80 shrink-0 flex-col border-l border-line bg-surface lg:flex">
            <ProblemPanel
              selected={selected}
              problems={problems}
              visibleProblems={visibleProblems}
              loading={loading}
              problemError={problemError}
              query={query}
              sort={sort}
              onQueryChange={setQuery}
              onSortChange={setSort}
            />
          </aside>
        </div>
        <Sheet
          open={!!selected && compact}
          onOpenChange={(open) => {
            if (!open) setSelectedId(null);
          }}
        >
          <SheetContent side="bottom">
            <SheetHeader>
              <SheetTitle>{selected?.topic || '公开题目'}</SheetTitle>
              {selected ? <NodeSummary selected={selected} compact /> : null}
            </SheetHeader>
            <div className="shrink-0 border-b border-line-subtle p-3">
              <ProblemFilters query={query} sort={sort} onQueryChange={setQuery} onSortChange={setSort} />
            </div>
            <SheetBody>
              <ProblemResults
                problems={problems}
                visibleProblems={visibleProblems}
                loading={loading}
                problemError={problemError}
              />
            </SheetBody>
          </SheetContent>
        </Sheet>
      </Workspace>
    </ReactFlowProvider>
  );
}
