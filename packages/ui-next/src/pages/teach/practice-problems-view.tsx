import { domainPath } from '@/lib/domain-path';
import { teachComposePath } from '@hydrooj/common';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileDown,
  Link2,
  PenLine,
  Search,
} from 'lucide-react';
import { useMemo, useRef, useState, type ReactElement } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { Menu, type MenuItem } from '@/components/ui/menu';
import { MiniTabs, type MiniTabItem } from '@/components/ui/mini-tabs';
import { Toolbar } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from '@/components/ui/toast';
import { Difficulty } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';
import { copyTextToClipboard } from '@/lib/clipboard';
import { effectiveTeachCapabilities, TEACH_KIND_LABEL, type TeachWorkbenchPayload } from './model';
import { paperFromPayload, type PaperItem, type PaperStage } from './paper';
import {
  exportPaperWord,
  openPaperPrint,
  paperExportErrorMessage,
} from './paper-export-actions';
import {
  computePracticeTotals,
  matchesPracticeQuery,
  practiceSummaryText,
  unlockedStagesOf,
  type ProblemOccurrence,
} from './practice-model';
import { PracticePreviewSheet, type PracticePreviewTarget } from './practice-preview-sheet';

type DisplayFilter = 'all' | 'dup' | 'hidden';
type DisplayMode = 'split' | 'accordion';

interface MatchedRow {
  item: PaperItem;
  stage: PaperStage;
  stageIndex: number;
  indexInStage: number;
}

function problemHref(pid: string, docId: number): string {
  const key = pid.trim() !== '' ? pid : String(docId);
  return `/p/${encodeURIComponent(key)}`;
}

function stageComposeHref(id: string, stageId: number): string {
  return `${domainPath(teachComposePath('practice', id))}?stage=${stageId}`;
}

function difficultySummary(items: readonly PaperItem[]): string {
  const diffs = items
    .map((item) => item.difficulty)
    .filter((diff): diff is number => typeof diff === 'number' && Number.isFinite(diff));
  if (items.length === 0) return '暂无题目';
  if (diffs.length === 0) return `${items.length} 道题`;
  const min = Math.min(...diffs);
  const max = Math.max(...diffs);
  return min === max ? `难度 ${min}` : `难度 ${min}–${max}`;
}

function previewTargetFromItem(item: PaperItem): PracticePreviewTarget {
  return {
    docId: item.docId,
    pid: item.pid,
    title: item.title,
    kind: item.kind,
    difficulty: item.difficulty ?? null,
    hidden: item.hidden,
  };
}

function StageProblemRow({
  item,
  numberLabel,
  currentStageId,
  occurrences,
  showStageTag,
  stageIndex,
  onPreview,
  onJumpToStage,
}: {
  item: PaperItem;
  numberLabel: string;
  currentStageId: number;
  occurrences: readonly ProblemOccurrence[];
  showStageTag: boolean;
  stageIndex: number;
  onPreview: () => void;
  onJumpToStage: (stageId: number) => void;
}): ReactElement {
  const others = occurrences.filter((occ) => occ.stageId !== currentStageId);
  const firstOther = others[0];
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-4 py-2.5 hover:bg-surface-hover">
      <span className="w-9 shrink-0 font-mono text-xs text-fg-subtle tabular">{numberLabel}</span>
      <span className="w-16 shrink-0 font-mono text-xs text-fg-muted">{item.pid}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="min-w-0 flex-1 justify-start truncate text-left font-medium text-fg"
        onClick={onPreview}
      >
        <span className="truncate">{item.title}</span>
      </Button>
      <div className="flex shrink-0 items-center gap-1.5">
        {showStageTag ? <Badge variant="outline" size="sm">{`阶段 ${stageIndex}`}</Badge> : null}
        {firstOther ? (
          <Button
            type="button"
            variant="soft"
            size="sm"
            onClick={() => onJumpToStage(firstOther.stageId)}
            title={`点击跳转到阶段 ${firstOther.stageIndex}`}
          >
            {`同见于 阶段 ${others.map((occ) => occ.stageIndex).join('、')}`}
          </Button>
        ) : null}
        {item.hidden ? <Badge tone="warning" size="sm">隐藏</Badge> : null}
        {item.kind !== 'programming' ? (
          <Badge variant="outline" size="sm">{TEACH_KIND_LABEL[item.kind]}</Badge>
        ) : null}
        {item.difficulty !== undefined && item.difficulty !== null ? (
          <Difficulty level={item.difficulty} />
        ) : null}
        <Button type="button" variant="ghost" size="sm" onClick={onPreview}>
          预览
        </Button>
        <Button variant="ghost" size="sm" iconOnly asChild>
          <a
            href={problemHref(item.pid, item.docId)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`在新标签页打开 ${item.pid}`}
          >
            <ExternalLink />
          </a>
        </Button>
      </div>
    </div>
  );
}

export function PracticeProblemsView({ payload }: { payload: TeachWorkbenchPayload }): ReactElement {
  const paper = useMemo(() => paperFromPayload(payload.paper, payload.container), [payload.paper, payload.container]);
  const stages = paper.stages ?? [];
  const totals = useMemo(() => computePracticeTotals(paper), [paper]);
  const { id, type } = payload.container;

  const [mode, setMode] = useState<DisplayMode>('split');
  const [selectedStageId, setSelectedStageId] = useState<number | 'all'>(() => stages[0]?.id ?? 'all');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<DisplayFilter>('all');
  const [expandedIds, setExpandedIds] = useState<number[]>(() => (stages[0] ? [stages[0].id] : []));
  const [previewState, setPreviewState] = useState<{ item: PracticePreviewTarget; contextStageId: number } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportingRef = useRef(false);

  const filteringActive = query.trim().length > 0 || filter !== 'all';

  const matchedByStage = useMemo(() => {
    const map = new Map<number, MatchedRow[]>();
    stages.forEach((stage, stageIdx) => {
      const stageItems = paper.items.filter((item) => item.stageId === stage.id);
      const rows: MatchedRow[] = [];
      stageItems.forEach((item, indexInStage) => {
        if (!matchesPracticeQuery(item, query)) return;
        const occs = totals.occurrences.get(item.docId) ?? [];
        if (filter === 'dup' && occs.length <= 1) return;
        if (filter === 'hidden' && !item.hidden) return;
        rows.push({
          item,
          stage,
          stageIndex: stageIdx + 1,
          indexInStage: indexInStage + 1,
        });
      });
      map.set(stage.id, rows);
    });
    return map;
  }, [stages, paper.items, query, filter, totals.occurrences]);

  const allMatchedRows = useMemo(() => {
    const list: MatchedRow[] = [];
    for (const stage of stages) {
      const rows = matchedByStage.get(stage.id);
      if (rows) list.push(...rows);
    }
    return list;
  }, [stages, matchedByStage]);

  const activeStage = useMemo(() => {
    if (selectedStageId === 'all') return null;
    return stages.find((stage) => stage.id === selectedStageId) ?? stages[0] ?? null;
  }, [selectedStageId, stages]);

  const activeStageIndex = activeStage ? stages.findIndex((stage) => stage.id === activeStage.id) : -1;

  const triggerWordExport = (answers: boolean) => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setExportError(null);
    void exportPaperWord(type, id, answers)
      .catch((error: unknown) => {
        console.error('practice paper export failed', { type, id, error });
        setExportError(paperExportErrorMessage(error));
      })
      .finally(() => {
        exportingRef.current = false;
        setExporting(false);
      });
  };

  const caps = effectiveTeachCapabilities(payload.capabilities);
  const exportMenuItems: MenuItem[] = [
    { label: 'Word 空白卷', onSelect: () => { triggerWordExport(false); } },
    ...(caps.canExportAnswers ? [{ label: 'Word 答案卷', onSelect: () => { triggerWordExport(true); } }] : []),
    { label: '打印空白卷', onSelect: () => { openPaperPrint(type, id, false); } },
    ...(caps.canExportAnswers ? [{ label: '打印答案卷', onSelect: () => { openPaperPrint(type, id, true); } }] : []),
  ];

  const filterTabs: MiniTabItem<DisplayFilter>[] = [
    { value: 'all', label: '全部' },
    ...(totals.duplicateCount > 0 ? [{ value: 'dup' as const, label: '跨阶段复用', count: totals.duplicateCount }] : []),
    ...(totals.hiddenCount > 0 ? [{ value: 'hidden' as const, label: '隐藏题', count: totals.hiddenCount }] : []),
  ];

  const handleFilterChange = (next: DisplayFilter) => {
    setFilter(next);
    if (next !== 'all') setSelectedStageId('all');
    else if (selectedStageId === 'all') setSelectedStageId(stages[0]?.id ?? 'all');
  };

  const handleQueryChange = (next: string) => {
    const hadQuery = query.trim().length > 0;
    const hasQuery = next.trim().length > 0;
    setQuery(next);
    if (hasQuery && !hadQuery) setSelectedStageId('all');
    else if (!hasQuery && selectedStageId === 'all' && filter === 'all') {
      setSelectedStageId(stages[0]?.id ?? 'all');
    }
  };

  const resetFilters = () => {
    setQuery('');
    setFilter('all');
    setSelectedStageId(stages[0]?.id ?? 'all');
  };

  const jumpToStage = (stageId: number) => {
    setSelectedStageId(stageId);
    setExpandedIds((prev) => (prev.includes(stageId) ? prev : [...prev, stageId]));
  };

  const copyStagePids = (stage: PaperStage) => {
    const pids = paper.items
      .filter((item) => item.stageId === stage.id)
      .map((item) => item.pid)
      .join(', ');
    if (!pids) {
      toast.info('本阶段暂无题目');
      return;
    }
    void copyTextToClipboard(pids).then((ok) => {
      if (ok) toast.success(`已复制「${stage.title}」题号`);
      else toast.error('复制题号失败');
    });
  };

  // Sibling navigation in the preview drawer
  const previewSiblings = useMemo(() => {
    if (!previewState) return [];
    if (selectedStageId === 'all' && filteringActive) return allMatchedRows.map((row) => row.item);
    return paper.items.filter((item) => item.stageId === previewState.contextStageId);
  }, [previewState, selectedStageId, filteringActive, allMatchedRows, paper.items]);

  const previewPos = previewState
    ? previewSiblings.findIndex((entry) => entry.docId === previewState.item.docId)
    : -1;
  const prevSibling = previewPos > 0 ? previewSiblings[previewPos - 1] ?? null : null;
  const nextSibling = previewPos >= 0 && previewPos < previewSiblings.length - 1
    ? previewSiblings[previewPos + 1] ?? null
    : null;

  const composeTargetStageId = activeStage?.id ?? stages[0]?.id ?? null;
  const composeHref = composeTargetStageId !== null
    ? stageComposeHref(id, composeTargetStageId)
    : domainPath(teachComposePath('practice', id));

  const toggleAccordion = (stageId: number) => {
    setExpandedIds((prev) => (
      prev.includes(stageId) ? prev.filter((item) => item !== stageId) : [...prev, stageId]
    ));
  };

  const allAccordionsOpen = stages.length > 0 && stages.every((stage) => expandedIds.includes(stage.id));

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {exportError !== null ? <Alert tone="danger">{exportError}</Alert> : null}

      <Toolbar
        end={(
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-fg-muted tabular">{practiceSummaryText(paper)}</span>
            <Menu
              label="导出试卷"
              trigger={(props) => (
                <Button variant="secondary" size="sm" type="button" loading={exporting} {...props}>
                  <FileDown />
                  导出试卷
                </Button>
              )}
              items={exportMenuItems}
            />
            {caps.canEditContent ? (
              <Button variant="primary" size="sm" asChild>
                <a href={composeHref}>
                  <PenLine />
                  编辑题目与阶段
                </a>
              </Button>
            ) : null}
          </div>
        )}
      >
        <SearchInput
          size="sm"
          className="w-full sm:w-64"
          value={query}
          placeholder="在全题集搜题号或标题"
          aria-label="在全题集搜题号或标题"
          onChange={(event) => handleQueryChange(event.target.value)}
        />
        {filterTabs.length > 1 ? (
          <MiniTabs<DisplayFilter>
            size="sm"
            aria-label="题目筛选"
            value={filter}
            onValueChange={handleFilterChange}
            items={filterTabs}
          />
        ) : null}
        <MiniTabs<DisplayMode>
          size="sm"
          aria-label="展示形式"
          value={mode}
          onValueChange={(next) => {
            setMode(next);
            if (next === 'accordion' && activeStage) {
              setExpandedIds([activeStage.id]);
            }
          }}
          items={[
            { value: 'split', label: '分栏' },
            { value: 'accordion', label: '平铺折叠' },
          ]}
        />
      </Toolbar>

      {totals.duplicateCount > 0 ? (
        <Alert
          tone="warning"
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => handleFilterChange(filter === 'dup' ? 'all' : 'dup')}
            >
              {filter === 'dup' ? '查看全部' : '只看复用题'}
            </Button>
          )}
        >
          {`检测到 ${totals.duplicateCount} 道题目在多个阶段中重复出现（共 ${totals.refCount} 条引用 / ${totals.uniqueCount} 道唯一题）。学生完成该题时对应阶段都会同步通过。`}
        </Alert>
      ) : null}

      {paper.items.length === 0 && stages.length <= 1 ? (
        <Panel>
          <EmptyState
            compact
            title="还没有题目"
            description="点「编辑题目与阶段」从题库里挑题，或划分阶段。"
            action={(
              <Button variant="primary" size="sm" asChild>
                <a href={composeHref}>
                  <PenLine />
                  编辑题目与阶段
                </a>
              </Button>
            )}
          />
        </Panel>
      ) : mode === 'split' ? (
        <>
          {/* ds-allow DS004: 练习题集分栏左目录 16rem、右主区自适应 */}
          <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
            <Panel flush>
              <div className="flex items-center justify-between border-b border-line-subtle bg-surface-sunken px-3 py-2.5 text-xs font-semibold text-fg-subtle">
                <span>{`阶段目录 (${stages.length})`}</span>
                <span>{stages.length === 1 ? '可在编辑页拆分阶段' : '点击切换'}</span>
              </div>
              <ScrollArea className="max-h-144" viewportLayout="block">
                <div className="flex flex-col gap-0.5 p-1.5">
                  {filteringActive ? (
                    <>
                      <Button
                        type="button"
                        variant={selectedStageId === 'all' ? 'soft' : 'ghost'}
                        size="sm"
                        className="w-full justify-start"
                        onClick={() => setSelectedStageId('all')}
                      >
                        <Search />
                        <span className="min-w-0 flex-1 truncate text-left">全部匹配结果</span>
                        <span className="text-xs text-fg-subtle tabular">{allMatchedRows.length}</span>
                      </Button>
                      <div className="my-1 h-px bg-line-subtle" />
                    </>
                  ) : null}
                  {stages.map((stage, index) => {
                    const stageItems = paper.items.filter((item) => item.stageId === stage.id);
                    const matched = matchedByStage.get(stage.id) ?? [];
                    const selected = selectedStageId === stage.id;
                    const countLabel = filteringActive ? `${matched.length}/${stageItems.length}` : String(stageItems.length);
                    return (
                      <Button
                        key={stage.id}
                        type="button"
                        variant={selected ? 'soft' : 'ghost'}
                        size="sm"
                        className={cn('w-full justify-start', filteringActive && matched.length === 0 && 'text-fg-subtle')}
                        onClick={() => setSelectedStageId(stage.id)}
                      >
                        <span className="w-5 shrink-0 font-mono text-2xs text-fg-subtle tabular">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-left">{stage.title}</span>
                        {stage.requireIds.length > 0 ? <Link2 aria-label="有先修" /> : null}
                        <span className="shrink-0 text-xs text-fg-subtle tabular">{countLabel}</span>
                      </Button>
                    );
                  })}
                </div>
              </ScrollArea>
            </Panel>

            {selectedStageId === 'all' && filteringActive ? (
              <Panel flush>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="text-md font-semibold text-fg">全部阶段匹配结果</span>
                    <Badge tone="neutral" size="sm">{`${allMatchedRows.length} 条`}</Badge>
                  </div>
                  <Button type="button" variant="ghost" size="sm" onClick={resetFilters}>
                    清除筛选
                  </Button>
                </div>
                {allMatchedRows.length === 0 ? (
                  <EmptyState
                    compact
                    title="没有匹配的题目"
                    description="尝试更换关键词，或清除筛选条件。"
                    action={(
                      <Button type="button" variant="secondary" size="sm" onClick={resetFilters}>
                        清除筛选
                      </Button>
                    )}
                  />
                ) : (
                  <div className="divide-y divide-line-subtle">
                    {allMatchedRows.map((row) => (
                      <StageProblemRow
                        key={`${row.stage.id}:${row.item.docId}`}
                        item={row.item}
                        numberLabel={`${row.stageIndex}.${row.indexInStage}`}
                        currentStageId={row.stage.id}
                        occurrences={totals.occurrences.get(row.item.docId) ?? []}
                        showStageTag
                        stageIndex={row.stageIndex}
                        onPreview={() => setPreviewState({
                          item: previewTargetFromItem(row.item),
                          contextStageId: row.stage.id,
                        })}
                        onJumpToStage={jumpToStage}
                      />
                    ))}
                  </div>
                )}
              </Panel>
            ) : activeStage ? (
              <StageDetailPanel
                id={id}
                stage={activeStage}
                stageIndex={activeStageIndex + 1}
                stages={stages}
                stageItems={paper.items.filter((item) => item.stageId === activeStage.id)}
                matchedRows={matchedByStage.get(activeStage.id) ?? []}
                filteringActive={filteringActive}
                occurrences={totals.occurrences}
                onJumpToStage={jumpToStage}
                onCopyPids={() => copyStagePids(activeStage)}
                onResetFilters={resetFilters}
                onPreview={(item) => setPreviewState({
                  item: previewTargetFromItem(item),
                  contextStageId: activeStage.id,
                })}
              />
            ) : null}
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-xs text-fg-subtle">{`共 ${stages.length} 个阶段`}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setExpandedIds(allAccordionsOpen ? [] : stages.map((stage) => stage.id))}
            >
              {allAccordionsOpen ? '全部收起' : '全部展开'}
            </Button>
          </div>
          {stages.map((stage, index) => {
            const matched = matchedByStage.get(stage.id) ?? [];
            if (filteringActive && matched.length === 0) return null;
            const stageItems = paper.items.filter((item) => item.stageId === stage.id);
            const open = expandedIds.includes(stage.id) || filteringActive;
            const prereqLabel = stage.requireIds.length === 0
              ? '无先修'
              : `需先完成 ${stage.requireIds.map((rid) => `阶段 ${stages.findIndex((entry) => entry.id === rid) + 1}`).join('、')}`;
            return (
              <Panel key={stage.id} flush>
                <div className="flex items-center gap-2 px-4 py-3">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-w-0 flex-1 justify-start"
                    aria-expanded={open}
                    onClick={() => toggleAccordion(stage.id)}
                  >
                    {open ? <ChevronDown /> : <ChevronRight />}
                    <span className="font-semibold text-fg">{`阶段 ${index + 1} · ${stage.title}`}</span>
                    <Badge tone="neutral" size="sm">
                      {filteringActive ? `${matched.length}/${stageItems.length} 题` : `${stageItems.length} 题`}
                    </Badge>
                    <span className="truncate text-xs text-fg-subtle">{prereqLabel}</span>
                  </Button>
                  <Button variant="ghost" size="sm" asChild>
                    <a href={stageComposeHref(id, stage.id)}>编辑此阶段</a>
                  </Button>
                </div>
                {open ? (
                  <div className="divide-y divide-line-subtle border-t border-line-subtle">
                    {matched.length === 0 ? (
                      <EmptyState compact title="本阶段还没有题目" />
                    ) : matched.map((row) => (
                      <StageProblemRow
                        key={`${stage.id}:${row.item.docId}`}
                        item={row.item}
                        numberLabel={String(row.indexInStage)}
                        currentStageId={stage.id}
                        occurrences={totals.occurrences.get(row.item.docId) ?? []}
                        showStageTag={false}
                        stageIndex={index + 1}
                        onPreview={() => setPreviewState({
                          item: previewTargetFromItem(row.item),
                          contextStageId: stage.id,
                        })}
                        onJumpToStage={jumpToStage}
                      />
                    ))}
                  </div>
                ) : null}
              </Panel>
            );
          })}
        </div>
      )}

      <PracticePreviewSheet
        item={previewState?.item ?? null}
        open={previewState !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewState(null);
        }}
        occurrences={previewState ? (totals.occurrences.get(previewState.item.docId) ?? []) : []}
        onJumpToStage={jumpToStage}
        onPrev={prevSibling && previewState ? () => setPreviewState({
          item: previewTargetFromItem(prevSibling),
          contextStageId: prevSibling.stageId ?? previewState.contextStageId,
        }) : null}
        onNext={nextSibling && previewState ? () => setPreviewState({
          item: previewTargetFromItem(nextSibling),
          contextStageId: nextSibling.stageId ?? previewState.contextStageId,
        }) : null}
      />
    </div>
  );
}

function StageDetailPanel({
  id,
  stage,
  stageIndex,
  stages,
  stageItems,
  matchedRows,
  filteringActive,
  occurrences,
  onJumpToStage,
  onCopyPids,
  onResetFilters,
  onPreview,
}: {
  id: string;
  stage: PaperStage;
  stageIndex: number;
  stages: readonly PaperStage[];
  stageItems: readonly PaperItem[];
  matchedRows: readonly MatchedRow[];
  filteringActive: boolean;
  occurrences: ReadonlyMap<number, readonly ProblemOccurrence[]>;
  onJumpToStage: (stageId: number) => void;
  onCopyPids: () => void;
  onResetFilters: () => void;
  onPreview: (item: PaperItem) => void;
}): ReactElement {
  const unlocks = unlockedStagesOf(stage.id, stages);
  const nonProgrammingKinds = Array.from(
    new Set(stageItems.filter((item) => item.kind !== 'programming').map((item) => TEACH_KIND_LABEL[item.kind])),
  );

  return (
    <Panel flush>
      <div className="flex flex-col gap-2.5 border-b border-line-subtle px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-fg">{`阶段 ${stageIndex} · ${stage.title}`}</h2>
            <Badge tone="neutral" size="sm">{`${stageItems.length} 题`}</Badge>
            {nonProgrammingKinds.length > 0 ? (
              <Badge variant="outline" size="sm">{`含 ${nonProgrammingKinds.join(' / ')}`}</Badge>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onCopyPids}>
              <Copy />
              复制题号
            </Button>
            <Button variant="secondary" size="sm" asChild>
              <a href={stageComposeHref(id, stage.id)}>
                <PenLine />
                编辑本阶段
              </a>
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-subtle">
          <span className="tabular">{difficultySummary(stageItems)}</span>
          <span>·</span>
          {stage.requireIds.length === 0 ? (
            <span>无先修（可直接开始）</span>
          ) : (
            stage.requireIds.map((reqId) => {
              const reqIdx = stages.findIndex((entry) => entry.id === reqId);
              const reqStage = stages[reqIdx];
              if (!reqStage) return null;
              return (
                <Button
                  key={reqId}
                  type="button"
                  variant="soft"
                  size="sm"
                  onClick={() => onJumpToStage(reqId)}
                >
                  {`前置：阶段 ${reqIdx + 1} · ${reqStage.title}`}
                </Button>
              );
            })
          )}
          {unlocks.map((entry) => (
            <Button
              key={entry.stage.id}
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onJumpToStage(entry.stage.id)}
            >
              {`解锁：阶段 ${entry.index} · ${entry.stage.title}`}
            </Button>
          ))}
        </div>
      </div>

      {stageItems.length === 0 ? (
        <EmptyState
          compact
          title="这个阶段还没有题目"
          description="点右上「编辑本阶段」从题库挑题或从其他阶段移入。"
          action={(
            <Button variant="primary" size="sm" asChild>
              <a href={stageComposeHref(id, stage.id)}>去给本阶段加题</a>
            </Button>
          )}
        />
      ) : matchedRows.length === 0 && filteringActive ? (
        <EmptyState
          compact
          title="当前阶段没有符合筛选的题目"
          description="左侧带数字的阶段仍有匹配结果，或清除筛选查看全阶段。"
          action={(
            <Button type="button" variant="secondary" size="sm" onClick={onResetFilters}>
              清除筛选
            </Button>
          )}
        />
      ) : (
        <div className="divide-y divide-line-subtle">
          {matchedRows.map((row) => (
            <StageProblemRow
              key={`${stage.id}:${row.item.docId}`}
              item={row.item}
              numberLabel={String(row.indexInStage)}
              currentStageId={stage.id}
              occurrences={occurrences.get(row.item.docId) ?? []}
              showStageTag={false}
              stageIndex={stageIndex}
              onPreview={() => onPreview(row.item)}
              onJumpToStage={onJumpToStage}
            />
          ))}
        </div>
      )}
    </Panel>
  );
}
