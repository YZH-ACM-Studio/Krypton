import { useEffect, useMemo, useRef, useState } from 'react';
import { TEACH_KIND_ORDER, type ProblemKind, type TeachTab } from '@hydrooj/common';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { cn } from '@/lib/cn';
import {
  effectiveTeachCapabilities,
  TEACH_KIND_LABEL,
  usesAcmScoring,
  type TeachWorkbenchPayload,
} from '../model';
import { paperFromPayload, paperIsGrouped, paperNumbering, paperSummary, type PaperItem } from '../paper';
import { poolName, poolSections } from '../paper-pools';

export const PASS_RATE_PAGE_SIZE = 6;

const MISSING = '\u2014';
const SUMMARY_SEP = ' \u00B7 ';
const ROW_SHELL_CLASS = 'flex w-full min-w-0 items-center gap-2 px-3 sm:gap-4 sm:px-4';
const FOCUS_RING_CLASS =
  'outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring transition-[background-color,color] duration-(--dur-1) ease-(--ease-standard)';

export interface PassRateViewState {
  sectionId: string | null;
  summaryPage: number;
  detailPage: number;
}

export interface PassRateProblemSelection {
  docId: number;
  pid: string;
  title: string;
  filter: 'accepted' | 'attempted';
  viewState: PassRateViewState;
}

export interface PassRateProblemRow {
  docId: number;
  pid: string;
  displayCode: string;
  title: string;
  kind: ProblemKind;
  excluded: boolean;
  accepted: number;
  attempted: number;
  rate: number | null;
}

export interface PassRateSection {
  id: string;
  kind: ProblemKind;
  kindLabel: string;
  label: string;
  ruleText: string;
  isDraw: boolean;
  activeCount: number;
  drawCount: number;
  accepted: number;
  attempted: number;
  rate: number | null;
  rows: PassRateProblemRow[];
}

export type PassRateModel =
  | { status: 'hidden' }
  | { status: 'unavailable'; message: string }
  | { status: 'empty'; message: string }
  | {
      status: 'ready';
      mode: 'direct' | 'summary';
      showKindHeaders: boolean;
      isTeam: boolean;
      usesAcm: boolean;
      unitNoun: '人' | '队';
      scopeText: string;
      perUnitCount: number;
      paperSummaryText: string;
      sections: PassRateSection[];
      directRows: PassRateProblemRow[];
    };

export interface OverviewPassRatesProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
  /** Optional initial position so RATE.2 can restore section and page after returning from StudentsTab. */
  initialViewState?: PassRateViewState;
  onViewStateChange?: (state: PassRateViewState) => void;
  /** Optional per-problem stat click handler reserved for RATE.2 roster drill-down. */
  onSelectProblemStat?: (selection: PassRateProblemSelection) => void;
}

export function passRatePercent(accepted: number, attempted: number): number | null {
  if (attempted <= 0) return null;
  return Math.round((accepted * 100) / attempted);
}

function summarizeRows(rows: readonly PassRateProblemRow[]) {
  let accepted = 0;
  let attempted = 0;
  let activeCount = 0;
  let excludedCount = 0;
  for (const row of rows) {
    if (row.excluded) {
      excludedCount += 1;
      continue;
    }
    activeCount += 1;
    accepted += row.accepted;
    attempted += row.attempted;
  }
  return {
    accepted,
    attempted,
    rate: passRatePercent(accepted, attempted),
    activeCount,
    excludedCount,
  };
}

function formatScope(parts: readonly string[]): string {
  return parts.filter((part) => part.length > 0).join(SUMMARY_SEP);
}

export function buildPassRateModel(payload: TeachWorkbenchPayload): PassRateModel {
  const caps = effectiveTeachCapabilities(payload.capabilities);
  if (payload.container.type === 'practice' || !caps.canViewGrades) {
    return { status: 'hidden' };
  }
  if (payload.stats === null || payload.statsError || payload.stats.problemStats === null) {
    return {
      status: 'unavailable',
      message: payload.statsError?.trim() || '当前未能获取各题统计，请稍后刷新重试。',
    };
  }

  const paper = paperFromPayload(payload.paper, payload.container);
  if (paper.items.length === 0) {
    return {
      status: 'empty',
      message: '去「题目」页签加题后，这里会展示各题通过率。',
    };
  }

  const statsByDocId = new Map(payload.stats.problemStats.map((entry) => [entry.docId, entry]));
  const numbers = paperNumbering(paper);
  const isTeam = payload.container.participationMode === 'team';
  const usesAcm = usesAcmScoring(payload.container);
  const unitNoun: '人' | '队' = isTeam ? '队' : '人';
  const paperSummaryText = paperSummary(paper);

  const toRow = (item: PaperItem, isDrawPaper: boolean): PassRateProblemRow => {
    const stat = statsByDocId.get(item.docId);
    const accepted = stat?.accepted ?? 0;
    const attempted = stat?.attempted ?? 0;
    const fallbackPid = item.pid.trim() || `P${item.docId}`;
    const displayCode = isDrawPaper ? fallbackPid : (numbers.get(item.docId) ?? fallbackPid);
    return {
      docId: item.docId,
      pid: item.pid,
      displayCode,
      title: item.title,
      kind: item.kind,
      excluded: item.excluded === true,
      accepted,
      attempted,
      rate: passRatePercent(accepted, attempted),
    };
  };

  if (paper.draw && paper.pools !== undefined) {
    const sections: PassRateSection[] = [];
    let fixedCount = 0;
    let candidateCount = 0;
    let drawnTotal = 0;
    let excludedTotal = 0;

    for (const kind of TEACH_KIND_ORDER) {
      for (const { pool, items } of poolSections(paper, kind)) {
        if (items.length === 0) continue;
        const rows = items.map((item) => toRow(item, true));
        const totals = summarizeRows(rows);
        excludedTotal += totals.excludedCount;
        if (pool === null) {
          fixedCount += totals.activeCount;
          sections.push({
            id: `fixed:${kind}`,
            kind,
            kindLabel: TEACH_KIND_LABEL[kind],
            label: '固定题',
            ruleText: `${totals.activeCount} 道`,
            isDraw: false,
            activeCount: totals.activeCount,
            drawCount: totals.activeCount,
            accepted: totals.accepted,
            attempted: totals.attempted,
            rate: totals.rate,
            rows,
          });
        } else {
          candidateCount += totals.activeCount;
          if (totals.activeCount > 0) drawnTotal += pool.count;
          sections.push({
            id: `pool:${pool.id}`,
            kind,
            kindLabel: TEACH_KIND_LABEL[kind],
            label: poolName(pool),
            ruleText: `${totals.activeCount} 抽 ${pool.count}`,
            isDraw: true,
            activeCount: totals.activeCount,
            drawCount: pool.count,
            accepted: totals.accepted,
            attempted: totals.attempted,
            rate: totals.rate,
            rows,
          });
        }
      }
    }

    if (sections.some((section) => section.isDraw)) {
      const scopeParts: string[] = [];
      if (fixedCount > 0) scopeParts.push(`${fixedCount} 道固定题`);
      scopeParts.push(`${candidateCount} 道候选题`);
      if (excludedTotal > 0) scopeParts.push(`已剔除 ${excludedTotal} 道`);
      return {
        status: 'ready',
        mode: 'summary',
        showKindHeaders: true,
        isTeam,
        usesAcm,
        unitNoun,
        scopeText: formatScope(scopeParts),
        perUnitCount: fixedCount + drawnTotal,
        paperSummaryText,
        sections,
        directRows: [],
      };
    }
  }

  if (paper.draw && paper.pools === undefined) {
    const isAppendedFixed = (item: PaperItem): boolean => item.appendedBatchOrder !== undefined;

    const sections: PassRateSection[] = [];
    let fixedCount = 0;
    let candidateCount = 0;
    let drawnTotal = 0;
    let excludedTotal = 0;

    for (const kind of TEACH_KIND_ORDER) {
      const quota = paper.quotas[kind] ?? 0;
      const items = paper.items.filter((item) => item.kind === kind);
      if (items.length === 0) continue;
      const appendedItems = items.filter(isAppendedFixed);
      if (quota < 1) {
        if (appendedItems.length === 0) continue;
        const rows = appendedItems.map((item) => toRow(item, true));
        const totals = summarizeRows(rows);
        fixedCount += totals.activeCount;
        excludedTotal += totals.excludedCount;
        sections.push({
          id: `fixed:${kind}`,
          kind,
          kindLabel: TEACH_KIND_LABEL[kind],
          label: `${TEACH_KIND_LABEL[kind]} · 固定题`,
          ruleText: `${totals.activeCount} 道`,
          isDraw: false,
          activeCount: totals.activeCount,
          drawCount: totals.activeCount,
          accepted: totals.accepted,
          attempted: totals.attempted,
          rate: totals.rate,
          rows,
        });
        continue;
      }
      const quotaItems = appendedItems.length > 0
        ? items.filter((item) => !isAppendedFixed(item))
        : items;
      if (quotaItems.length > 0) {
        const rows = quotaItems.map((item) => toRow(item, true));
        const totals = summarizeRows(rows);
        candidateCount += totals.activeCount;
        if (totals.activeCount > 0) drawnTotal += quota;
        excludedTotal += totals.excludedCount;
        sections.push({
          id: `quota:${kind}`,
          kind,
          kindLabel: TEACH_KIND_LABEL[kind],
          label: TEACH_KIND_LABEL[kind],
          ruleText: `${totals.activeCount} 抽 ${quota}`,
          isDraw: true,
          activeCount: totals.activeCount,
          drawCount: quota,
          accepted: totals.accepted,
          attempted: totals.attempted,
          rate: totals.rate,
          rows,
        });
      }
      if (appendedItems.length > 0) {
        const rows = appendedItems.map((item) => toRow(item, true));
        const totals = summarizeRows(rows);
        fixedCount += totals.activeCount;
        excludedTotal += totals.excludedCount;
        sections.push({
          id: `fixed:${kind}`,
          kind,
          kindLabel: TEACH_KIND_LABEL[kind],
          label: `${TEACH_KIND_LABEL[kind]} · 固定题`,
          ruleText: `${totals.activeCount} 道`,
          isDraw: false,
          activeCount: totals.activeCount,
          drawCount: totals.activeCount,
          accepted: totals.accepted,
          attempted: totals.attempted,
          rate: totals.rate,
          rows,
        });
      }
    }

    if (sections.length === 0) {
      return {
        status: 'empty',
        message: '当前出卷配额范围内没有题目。',
      };
    }

    const scopeParts: string[] = [];
    if (fixedCount > 0) scopeParts.push(`${fixedCount} 道固定题`);
    scopeParts.push(`${candidateCount} 道候选题`);
    if (excludedTotal > 0) scopeParts.push(`已剔除 ${excludedTotal} 道`);
    return {
      status: 'ready',
      mode: 'summary',
      showKindHeaders: false,
      isTeam,
      usesAcm,
      unitNoun,
      scopeText: formatScope(scopeParts),
      perUnitCount: fixedCount + drawnTotal,
      paperSummaryText,
      sections,
      directRows: [],
    };
  }

  const grouped = paperIsGrouped(paper);
  const occupiedKinds = TEACH_KIND_ORDER.filter((kind) => paper.items.some((item) => item.kind === kind));
  const orderedItems = grouped
    ? occupiedKinds.flatMap((kind) => paper.items.filter((item) => item.kind === kind))
    : paper.items;
  const directRows = orderedItems.map((item) => toRow(item, false));
  const totals = summarizeRows(directRows);
  const scopeParts =
    occupiedKinds.length === 1
      ? [TEACH_KIND_LABEL[occupiedKinds[0]!], '全部为固定题']
      : [`共 ${totals.activeCount} 道固定题`, `${occupiedKinds.length} 种题型`];
  if (totals.excludedCount > 0) scopeParts.push(`已剔除 ${totals.excludedCount} 道`);

  if (grouped && occupiedKinds.length > 1 && directRows.length > PASS_RATE_PAGE_SIZE) {
    const sections: PassRateSection[] = [];
    for (const kind of occupiedKinds) {
      const kindRows = directRows.filter((row) => row.kind === kind);
      const kindTotals = summarizeRows(kindRows);
      sections.push({
        id: `fixed:${kind}`,
        kind,
        kindLabel: TEACH_KIND_LABEL[kind],
        label: TEACH_KIND_LABEL[kind],
        ruleText: `${kindTotals.activeCount} 道`,
        isDraw: false,
        activeCount: kindTotals.activeCount,
        drawCount: kindTotals.activeCount,
        accepted: kindTotals.accepted,
        attempted: kindTotals.attempted,
        rate: kindTotals.rate,
        rows: kindRows,
      });
    }
    return {
      status: 'ready',
      mode: 'summary',
      showKindHeaders: false,
      isTeam,
      usesAcm,
      unitNoun,
      scopeText: formatScope(scopeParts),
      perUnitCount: totals.activeCount,
      paperSummaryText,
      sections,
      directRows: [],
    };
  }

  return {
    status: 'ready',
    mode: 'direct',
    showKindHeaders: false,
    isTeam,
    usesAcm,
    unitNoun,
    scopeText: formatScope(scopeParts),
    perUnitCount: totals.activeCount,
    paperSummaryText,
    sections: [],
    directRows,
  };
}

function RateMetric({ rate }: { rate: number | null }) {
  return (
    <span className="flex w-12 shrink-0 items-center justify-end gap-2 sm:w-36">
      {rate !== null ? (
        <>
          <span className="hidden min-w-0 flex-1 sm:block">
            <Progress value={rate} size="sm" />
          </span>
          <span className="w-10 shrink-0 text-right text-xs font-medium tabular text-fg">{`${rate}%`}</span>
        </>
      ) : (
        <span className="w-10 shrink-0 text-right text-xs tabular text-fg-subtle">{MISSING}</span>
      )}
    </span>
  );
}

function sectionCrumbLabel(section: PassRateSection): string {
  const parts =
    section.label === section.kindLabel
      ? [section.kindLabel, section.ruleText]
      : [section.kindLabel, section.label, section.ruleText];
  return parts.join(SUMMARY_SEP);
}

function sectionAriaLabel(section: PassRateSection): string {
  const name = section.label === section.kindLabel ? section.label : `${section.kindLabel} ${section.label}`;
  const rateText = section.rate === null ? '暂无通过率' : `通过率 ${section.rate}%`;
  return `${name}，${section.ruleText}，通过 ${section.accepted} 题次，尝试 ${section.attempted} 题次，${rateText}，查看逐题统计`;
}

type PendingFocus = { target: 'return' } | { target: 'section'; sectionId: string } | null;

export function OverviewPassRates({
  payload,
  onNavigateTab,
  initialViewState,
  onViewStateChange,
  onSelectProblemStat,
}: OverviewPassRatesProps) {
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const model = useMemo(() => buildPassRateModel(payload), [payload]);
  const containerKey = `${payload.container.type}:${payload.container.id}`;

  const [trackedContainerKey, setTrackedContainerKey] = useState(containerKey);
  const [viewState, setViewState] = useState<PassRateViewState>(() => ({
    sectionId: initialViewState?.sectionId ?? null,
    summaryPage: Math.max(0, initialViewState?.summaryPage ?? 0),
    detailPage: Math.max(0, initialViewState?.detailPage ?? 0),
  }));
  const [pendingFocus, setPendingFocus] = useState<PendingFocus>(null);

  if (trackedContainerKey !== containerKey) {
    setTrackedContainerKey(containerKey);
    setViewState({
      sectionId: initialViewState?.sectionId ?? null,
      summaryPage: Math.max(0, initialViewState?.summaryPage ?? 0),
      detailPage: Math.max(0, initialViewState?.detailPage ?? 0),
    });
    setPendingFocus(null);
  }

  const returnButtonRef = useRef<HTMLButtonElement | null>(null);
  const sectionButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    if (!pendingFocus) return;
    if (pendingFocus.target === 'return') {
      returnButtonRef.current?.focus({ preventScroll: true });
    } else {
      sectionButtonRefs.current.get(pendingFocus.sectionId)?.focus({ preventScroll: true });
    }
    setPendingFocus(null);
  }, [pendingFocus, viewState.sectionId, viewState.summaryPage]);

  const commitViewState = (next: PassRateViewState) => {
    setViewState(next);
    onViewStateChange?.(next);
  };

  if (model.status === 'hidden') return null;

  const canOpenGrades = caps.canViewGrades || caps.canGrade || caps.canViewRoster;
  const canDrillToRoster = Boolean(
    onSelectProblemStat
    && caps.canViewGrades
    && caps.canViewRoster
    && payload.container.type !== 'practice',
  );
  const gradesAction = canOpenGrades ? (
    <Button type="button" variant="ghost" size="sm" onClick={() => onNavigateTab('grades')}>
      看成绩
    </Button>
  ) : null;

  if (model.status === 'unavailable') {
    return (
      <Panel title="各题通过率" actions={gradesAction ?? undefined}>
        <EmptyState compact title="通过率统计暂不可用" description={model.message} />
      </Panel>
    );
  }

  if (model.status === 'empty') {
    return (
      <Panel title="各题通过率" actions={gradesAction ?? undefined}>
        <EmptyState
          compact
          title="还没有题目"
          description={model.message}
          action={(
            <Button type="button" variant="secondary" size="sm" onClick={() => onNavigateTab('problems')}>
              去加题
            </Button>
          )}
        />
      </Panel>
    );
  }

  const selectedSection =
    model.mode === 'summary' && viewState.sectionId !== null
      ? (model.sections.find((section) => section.id === viewState.sectionId) ?? null)
      : null;

  const isSummaryView = model.mode === 'summary' && selectedSection === null;
  const totalCount = isSummaryView
    ? model.sections.length
    : (selectedSection ? selectedSection.rows.length : model.directRows.length);
  const pageCount = Math.max(1, Math.ceil(totalCount / PASS_RATE_PAGE_SIZE));
  const rawPage = isSummaryView ? viewState.summaryPage : viewState.detailPage;
  const currentPage = Math.min(Math.max(0, rawPage), pageCount - 1);
  const start = currentPage * PASS_RATE_PAGE_SIZE;
  const end = Math.min(start + PASS_RATE_PAGE_SIZE, totalCount);

  const visibleSections = isSummaryView ? model.sections.slice(start, end) : [];
  const visibleProblems = isSummaryView
    ? []
    : (selectedSection ? selectedSection.rows : model.directRows).slice(start, end);

  const setCurrentPage = (page: number) => {
    const clamped = Math.min(Math.max(0, page), pageCount - 1);
    commitViewState(
      isSummaryView
        ? { ...viewState, summaryPage: clamped }
        : { ...viewState, detailPage: clamped },
    );
  };

  const openSection = (sectionId: string) => {
    commitViewState({
      sectionId,
      summaryPage: currentPage,
      detailPage: 0,
    });
    setPendingFocus({ target: 'return' });
  };

  const closeSection = () => {
    const backId = selectedSection?.id ?? null;
    commitViewState({
      ...viewState,
      sectionId: null,
    });
    if (backId !== null) setPendingFocus({ target: 'section', sectionId: backId });
  };

  const positionText = `${start + 1}\u2013${end} / ${totalCount} ${isSummaryView ? '个题区' : '道题'}`;
  const pageOptions = Array.from({ length: pageCount }, (_, index) => ({
    value: String(index),
    label: `${index + 1} / ${pageCount}`,
  }));

  const currentSnapshot: PassRateViewState = {
    sectionId: selectedSection?.id ?? null,
    summaryPage: isSummaryView ? currentPage : viewState.summaryPage,
    detailPage: isSummaryView ? viewState.detailPage : currentPage,
  };

  let previousKind: ProblemKind | null = null;

  return (
    <Panel
      flush
      title="各题通过率"
      description={model.scopeText}
      actions={(
        <div className="flex items-center gap-3">
          <span className="whitespace-nowrap text-xs text-fg-subtle tabular">
            {`每${model.unitNoun} `}
            <strong className="text-lg font-semibold text-fg">{model.perUnitCount}</strong>
            {' 题'}
          </span>
          {gradesAction}
        </div>
      )}
      footer={pageCount > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-subtle tabular">
          <span>{positionText}</span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="上一页"
              disabled={currentPage === 0}
              onClick={() => setCurrentPage(currentPage - 1)}
            >
              <ChevronLeft />
            </Button>
            <SimpleSelect
              size="sm"
              className="w-24 tabular"
              ariaLabel="跳转到指定页"
              value={String(currentPage)}
              options={pageOptions}
              onValueChange={(value) => {
                const parsed = Number(value);
                if (Number.isInteger(parsed)) setCurrentPage(parsed);
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="下一页"
              disabled={currentPage >= pageCount - 1}
              onClick={() => setCurrentPage(currentPage + 1)}
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
      ) : undefined}
    >
      {selectedSection ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line-subtle px-3 py-2 sm:px-4">
          <Button
            ref={returnButtonRef}
            type="button"
            variant="ghost"
            size="sm"
            className="text-brand-fg hover:text-brand-fg"
            onClick={closeSection}
          >
            <ChevronLeft aria-hidden="true" />
            全部题区
          </Button>
          <span className="min-w-0 truncate text-xs font-medium text-fg">
            {sectionCrumbLabel(selectedSection)}
          </span>
        </div>
      ) : null}

      <div className={cn(ROW_SHELL_CLASS, 'border-b border-line-subtle bg-surface-sunken py-2 text-xs font-medium text-fg-subtle')}>
        <span className="min-w-0 flex-1 text-left">
          {isSummaryView ? '题型与题区' : '题号与题名'}
        </span>
        <span className="w-20 shrink-0 text-right sm:w-32">
          <span>通过 / 尝试</span>
          <span className="block sm:inline">
            {isSummaryView ? '（题次）' : `（${model.unitNoun}）`}
          </span>
        </span>
        <span className="w-12 shrink-0 text-right sm:w-36">通过率</span>
        {isSummaryView ? <span aria-hidden="true" className="w-4 shrink-0" /> : null}
      </div>

      {isSummaryView ? (
        <div className="divide-y divide-line-subtle">
          {visibleSections.map((section) => {
            const showKindHeading = model.showKindHeaders && section.kind !== previousKind;
            previousKind = section.kind;
            return (
              <div key={section.id} className="min-w-0">
                {showKindHeading ? (
                  <div className="bg-surface px-3 pt-3 pb-1 text-xs font-medium text-fg-subtle sm:px-4">
                    {section.kindLabel}
                  </div>
                ) : null}
                {/* ds-allow DS005: 题区汇总行同时包含名称、抽题规则、题次和通过率进度条，标准 Button 会裁掉多列内容 */}
                <button
                  type="button"
                  data-pass-rate-row="section"
                  data-section-id={section.id}
                  aria-label={sectionAriaLabel(section)}
                  ref={(node) => {
                    if (node) sectionButtonRefs.current.set(section.id, node);
                    else sectionButtonRefs.current.delete(section.id);
                  }}
                  onClick={() => openSection(section.id)}
                  className={cn(
                    ROW_SHELL_CLASS,
                    FOCUS_RING_CLASS,
                    'min-h-12 cursor-pointer py-2.5 text-left hover:bg-surface-hover',
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
                    <span className="min-w-0 truncate text-sm font-medium text-fg" title={section.label}>
                      {section.label}
                    </span>
                    <span className="shrink-0 text-xs whitespace-nowrap text-fg-subtle tabular">
                      {section.ruleText}
                    </span>
                  </span>
                  <span className="w-20 shrink-0 text-right text-xs whitespace-nowrap tabular text-fg sm:w-32">
                    {`${section.accepted} / ${section.attempted}`}
                  </span>
                  <RateMetric rate={section.rate} />
                  <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-fg-subtle" />
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="divide-y divide-line-subtle">
          {visibleProblems.map((row) => (
            <div
              key={row.docId}
              data-pass-rate-row="problem"
              data-doc-id={row.docId}
              className={cn(ROW_SHELL_CLASS, 'min-h-12 py-2.5')}
            >
              <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 sm:flex-row sm:items-center sm:gap-2">
                <span className="shrink-0 font-mono text-xs font-medium tabular text-fg-subtle">
                  {row.displayCode}
                </span>
                <span className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:flex-1">
                  <span className="min-w-0 flex-1 truncate text-sm text-fg" title={row.title}>
                    {row.title}
                  </span>
                  {row.excluded ? (
                    <Badge tone="warning" size="sm" className="shrink-0">
                      已剔除
                    </Badge>
                  ) : null}
                </span>
              </span>
              {canDrillToRoster && onSelectProblemStat ? (
                <span className="flex w-20 shrink-0 items-center justify-end gap-1 text-xs whitespace-nowrap tabular sm:w-32">
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="text-xs tabular"
                    disabled={row.accepted <= 0}
                    aria-label={`${row.title} 通过名单（${row.accepted} ${model.unitNoun}）`}
                    onClick={() => onSelectProblemStat({
                      docId: row.docId,
                      pid: row.pid,
                      title: row.title,
                      filter: 'accepted',
                      viewState: currentSnapshot,
                    })}
                  >
                    {row.accepted}
                  </Button>
                  <span className="text-fg-subtle">/</span>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="text-xs tabular"
                    disabled={row.attempted <= 0}
                    aria-label={`${row.title} 尝试名单（${row.attempted} ${model.unitNoun}）`}
                    onClick={() => onSelectProblemStat({
                      docId: row.docId,
                      pid: row.pid,
                      title: row.title,
                      filter: 'attempted',
                      viewState: currentSnapshot,
                    })}
                  >
                    {row.attempted}
                  </Button>
                </span>
              ) : (
                <span className="w-20 shrink-0 text-right text-xs whitespace-nowrap tabular text-fg sm:w-32">
                  {`${row.accepted} / ${row.attempted}`}
                </span>
              )}
              <RateMetric rate={row.rate} />
            </div>
          ))}
        </div>
      )}

      <span className="sr-only" aria-live="polite">
        {`${selectedSection ? sectionCrumbLabel(selectedSection) : model.scopeText}，${positionText}`}
      </span>
    </Panel>
  );
}
