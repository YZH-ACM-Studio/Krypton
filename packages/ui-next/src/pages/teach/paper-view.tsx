import { useEffect, useRef } from 'react';
import { roundPaperPoints, TEACH_KIND_ORDER } from '@hydrooj/common';
import type { ProblemKind } from '@hydrooj/common';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { KindTabs } from '@/components/teach/kind-tabs';
import { TEACH_KIND_LABEL } from '@/pages/teach/model';
import {
  groupPointTotal,
  isCodeScaleKind,
  itemEffectiveRawMax,
  itemHasRawMaxDrift,
  paperIsGrouped,
  paperIsScored,
  paperNumbering,
} from '@/pages/teach/paper';
import type { PaperItem, PaperStage, PaperState } from '@/pages/teach/paper';
import { mixedPoolMessage, poolRepairs, poolSections, poolShortages } from './paper-pools';

const HEADER_CLASS = 'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-4 py-3 text-sm tabular';
const EMPTY_TITLE = '还没有题目';
const EMPTY_DESCRIPTION = '点「编辑题目」从题库里加题。';
const DRAW_MISMATCH = '抽题时本组必须同分';

export function PaperView({
  state,
  activeKind,
  onActiveKindChange,
}: {
  state: PaperState;
  activeKind: ProblemKind | null;
  onActiveKindChange: (kind: ProblemKind) => void;
}) {
  if (state.items.length === 0 && !state.pools?.length) return <PaperEmpty />;
  const driftedCount = paperIsScored(state) ? state.items.filter((item) => itemHasRawMaxDrift(item)).length : 0;
  const content = paperIsGrouped(state)
    ? <GroupedPaper state={state} activeKind={activeKind} onActiveKindChange={onActiveKindChange} />
    : state.type === 'practice' && (state.stages?.length ?? 0) > 1
      ? <PracticeStages state={state} />
      : <FlatPaper state={state} />;
  if (driftedCount === 0) return content;
  return (
    <div className="grid min-w-0 gap-3">
      <Alert tone="warning">
        {`有 ${driftedCount} 道题的试卷折算基数与当前题库评测满分不一致，请进入「编辑题目」同步评测满分后再保存。`}
      </Alert>
      {content}
    </div>
  );
}

function PaperEmpty() {
  return <EmptyState compact title={EMPTY_TITLE} description={EMPTY_DESCRIPTION} />;
}

function GroupedPaper({
  state,
  activeKind,
  onActiveKindChange,
}: {
  state: PaperState;
  activeKind: ProblemKind | null;
  onActiveKindChange: (kind: ProblemKind) => void;
}) {
  const occupied = occupiedKinds(state.items, state.pools?.map((pool) => pool.kind));
  const shown = shownKind(occupied, activeKind);
  const reported = useRef<ProblemKind | null>(null);
  useEffect(() => {
    if (shown === null || shown === activeKind) {
      reported.current = null;
      return;
    }
    // A parent that ignores the callback, or passes a new one each render, must still be told once.
    if (reported.current === shown) return;
    reported.current = shown;
    onActiveKindChange(shown);
  }, [shown, activeKind, onActiveKindChange]);

  if (shown === null) return <PaperEmpty />;
  const numbers = paperNumbering(state);
  const shortages = poolShortages(state);
  const repairs = poolRepairs(state);
  const counts: Partial<Record<ProblemKind, number>> = {};
  for (const kind of occupied) counts[kind] = state.items.filter((item) => item.kind === kind).length;
  return (
    <div className="grid min-w-0 gap-3">
      {repairs.missing > 0 ? <Alert tone="warning">随机池引用了已移出题单的 {repairs.missing} 道题。请在「编辑题目」中清理失效引用。</Alert> : null}
      {repairs.mixed.length ? <Alert tone="warning">{mixedPoolMessage(repairs.mixed)}</Alert> : null}
      {shortages.length ? <Alert tone="warning">{shortages.join('，')}。</Alert> : null}
      <KindTabs
        kinds={occupied}
        counts={counts}
        value={shown}
        onValueChange={onActiveKindChange}
      />
      {poolSections(state, shown).map(({ pool, items }) => {
        const active = items.filter((item) => !item.excluded);
        const points = pool && repairs.mixed.includes(pool) ? null : active[0]?.score;
        const subtotal = pool ? (points != null && active.length >= pool.count ? roundPaperPoints(points * pool.count) : '—')
          : roundPaperPoints(sumScores(active));
        if (state.pools?.length && !pool && !items.length) return null;
        return (
          <Panel key={pool ? `pool:${pool.id}` : shown} flush>
            {state.pools?.length ? (
              <div className={HEADER_CLASS}>
                <span className="font-medium">{pool?.name ?? '固定题区'}</span>
                <span>{pool ? `候选 ${active.length} 道，每人抽 ${pool.count} 道` : `共 ${active.length} 道`}</span>
                {pool && points != null ? <span>{`每题 ${points} 分`}</span> : null}
                <span>{`小计 ${subtotal} 分`}</span>
              </div>
            ) : <GroupHeader state={state} kind={shown} items={items} />}
            <ProblemRows items={items} numbers={numbers} showKind={false} showScore={paperIsScored(state)} />
          </Panel>
        );
      })}
    </div>
  );
}

function FlatPaper({ state }: { state: PaperState }) {
  return (
    <Panel flush>
      <ProblemRows
        items={state.items}
        numbers={paperNumbering(state)}
        showKind
        showScore={paperIsScored(state)}
      />
    </Panel>
  );
}

function PracticeStages({ state }: { state: PaperState }) {
  const stages = state.stages ?? [];
  assertItemStages(state, stages);
  const numbers = paperNumbering(state);
  return (
    <div className="grid min-w-0 gap-3">
      {stages.map((stage, index) => (
        <Panel key={stage.id} flush>
          <StageHeader index={index} stage={stage} stages={stages} />
          <ProblemRows
            items={state.items.filter((item) => item.stageId === stage.id)}
            numbers={numbers}
            showKind
            showScore={false}
          />
        </Panel>
      ))}
    </div>
  );
}

function GroupHeader({
  state,
  kind,
  items,
}: {
  state: PaperState;
  kind: ProblemKind;
  items: readonly PaperItem[];
}) {
  const draw = state.draw;
  const scored = paperIsScored(state);
  const active = items.filter((item) => !item.excluded);
  const uniform = uniformScore(active);
  const quota = quotaOf(state.quotas, kind);
  const subtotal = state.setCodePolicy !== undefined ? groupPointTotal(state, kind, active) : uniform !== null && draw ? quota * uniform : sumScores(items);
  const countLine = draw ? `${items.length} 道 \u00B7 每人抽 ${quota} 道` : `${items.length} 道`;
  const perQuestion = uniform === null ? '每题 不同' : `每题 ${uniform} 分`;
  return (
    <div className={HEADER_CLASS}>
      <span className="font-medium">{kindLabel(kind)}</span>
      <span>{countLine}</span>
      {scored ? <span>{perQuestion}</span> : null}
      {scored ? <span>{`小计 ${subtotal} 分`}</span> : null}
      {scored && state.setCodePolicy === undefined && draw && uniform === null ? <Badge tone="warning" size="sm">{DRAW_MISMATCH}</Badge> : null}
    </div>
  );
}

function StageHeader({
  index,
  stage,
  stages,
}: {
  index: number;
  stage: PaperStage;
  stages: readonly PaperStage[];
}) {
  return (
    <div className={HEADER_CLASS}>
      <span className="font-medium">{`阶段 ${index + 1} \u00B7 ${stage.title}`}</span>
      <span className="text-xs text-fg-subtle">{prerequisiteLabel(stage, stages)}</span>
    </div>
  );
}

function ProblemRows({
  items,
  numbers,
  showKind,
  showScore,
}: {
  items: readonly PaperItem[];
  numbers: ReadonlyMap<number, string>;
  showKind: boolean;
  showScore: boolean;
}) {
  return (
    <div className="divide-y divide-line-subtle">
      {items.map((item) => (
        <div key={item.docId} className="flex min-w-0 items-center gap-3 px-4 py-2.5">
          <span className="w-8 shrink-0 font-mono text-xs tabular text-fg-subtle">{numberOf(numbers, item.docId)}</span>
          <span className="shrink-0 font-mono text-xs text-fg-subtle">{item.pid}</span>
          <span className="min-w-0 truncate text-sm">{item.title}</span>
          {item.appendedBatchOrder !== undefined ? <Badge tone="info" size="sm">考中追加</Badge> : null}
          {item.excluded ? <Badge tone="warning" size="sm">已剔除</Badge> : null}
          {showKind && item.kind !== 'programming' ? (
            <Badge variant="outline" size="sm">{kindLabel(item.kind)}</Badge>
          ) : null}
          {showScore && !item.excluded ? (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {itemHasRawMaxDrift(item) ? (
                <Badge tone="warning" size="sm" className="shrink-0">{`基数过期：卷内 ${item.rawMax} / 题库 ${item.currentRawMax}`}</Badge>
              ) : isCodeScaleKind(item.kind)
                && itemEffectiveRawMax(item) !== null
                && typeof item.score === 'number'
                && itemEffectiveRawMax(item) !== item.score ? (
                  <span className="shrink-0 text-xs text-fg-subtle tabular">{`原题 ${itemEffectiveRawMax(item)} 分折算`}</span>
                ) : null}
              <span className="shrink-0 tabular text-sm text-fg-muted">{scoreLabel(item.score)}</span>
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function occupiedKinds(items: readonly PaperItem[], poolKinds?: ProblemKind[]): ProblemKind[] {
  const present = new Set<ProblemKind>(poolKinds);
  for (const item of items) {
    if (!TEACH_KIND_ORDER.includes(item.kind)) throw new TypeError(`paper_kind_invalid:${String(item.kind)}`);
    present.add(item.kind);
  }
  return TEACH_KIND_ORDER.filter((kind) => present.has(kind));
}

function shownKind(occupied: readonly ProblemKind[], activeKind: ProblemKind | null): ProblemKind | null {
  if (occupied.length === 0) return null;
  if (activeKind !== null && occupied.includes(activeKind)) return activeKind;
  const first = occupied[0];
  return first ?? null;
}

function uniformScore(items: readonly PaperItem[]): number | null {
  const first = items[0]?.score;
  if (typeof first !== 'number' || !Number.isFinite(first)) return null;
  for (const item of items) {
    if (item.score !== first) return null;
  }
  return first;
}

function sumScores(items: readonly PaperItem[]): number {
  let total = 0;
  for (const item of items) {
    if (typeof item.score === 'number' && Number.isFinite(item.score)) total += item.score;
  }
  return total;
}

function quotaOf(quotas: PaperState['quotas'], kind: ProblemKind): number {
  if (!Object.hasOwn(quotas, kind)) return 0;
  const quota = quotas[kind];
  if (typeof quota !== 'number' || !Number.isFinite(quota)) throw new TypeError('paper_quota_invalid');
  return quota;
}

function assertItemStages(state: PaperState, stages: readonly PaperStage[]): void {
  const ids = new Set(stages.map((stage) => stage.id));
  for (const item of state.items) {
    if (item.stageId === null || !ids.has(item.stageId)) throw new TypeError(`paper_item_stage_invalid:${item.docId}`);
  }
}

function prerequisiteLabel(stage: PaperStage, stages: readonly PaperStage[]): string {
  if (stage.requireIds.length === 0) return '无先修';
  const names = stage.requireIds.map((id) => {
    const required = stages.find((entry) => entry.id === id);
    if (!required) throw new TypeError(`paper_stage_missing:${id}`);
    return `「${required.title}」`;
  });
  return `需先完成${names.join('、')}`;
}

function numberOf(numbers: ReadonlyMap<number, string>, docId: number): string {
  const label = numbers.get(docId);
  if (label === undefined) throw new TypeError(`paper_number_missing:${docId}`);
  return label;
}

function kindLabel(kind: ProblemKind): string {
  if (!Object.hasOwn(TEACH_KIND_LABEL, kind)) throw new TypeError(`paper_kind_invalid:${String(kind)}`);
  return TEACH_KIND_LABEL[kind];
}

function scoreLabel(score: number | null): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '\u2014';
  return `${score} 分`;
}
