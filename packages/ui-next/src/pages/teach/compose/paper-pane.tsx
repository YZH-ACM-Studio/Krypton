/**
 * Editable paper column. Rows and groups register with dnd-kit; the page owns DndContext.
 */
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { roundPaperPoints, validPaperPoints, type ProblemKind } from '@hydrooj/common';
import { GripVertical, X } from 'lucide-react';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { KindTabs } from '@/components/teach/kind-tabs';
import type { ComposeAction, ComposeState } from '@/pages/teach/compose/draft';
import { TEACH_KIND_LABEL } from '@/pages/teach/model';
import {
  configuredPaperRange,
  groupPointTotal,
  isCodeScaleKind,
  itemEffectiveRawMax,
  itemHasRawMaxDrift,
  paperAllowedKinds,
  paperIsGrouped,
  paperIsScored,
  paperIssues,
  paperItemKey,
  paperNumbering,
} from '@/pages/teach/paper';
import type { PaperItem, PaperStage, PaperState } from '@/pages/teach/paper';

const HEADER_CLASS = 'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line-subtle px-4 py-3 text-sm tabular';
const SCORE_MIN = 1;
const SCORE_MAX = 1000;
const GROUP_HINT = '拖进来的题会自动放进对应题型组；在组内拖动可以调整顺序。把题拖回左边就是移出。';
const STAGE_HINT = '拖到哪个阶段，就加到哪个阶段。把题拖回左边就是移出。';
const FLAT_HINT = '拖到两题之间就插在那里，题号随顺序自动变。把题拖回左边就是移出。';
const EMPTY_DRAG = '从左边把题拖到这里，或点题目右侧的「+」。';
const STAGE_DROP = '拖题到这里';
const QUOTA_ALERT = '打开了随机抽题，但每组都是 0 道。';
const MIXED_BADGE = '抽题时本组必须同分';
const EXCEEDS_BADGE = '抽题数超过题数';

function targetSummary(paper: PaperState): string {
  const range = configuredPaperRange(paper);
  if (!range) return '请补足抽题数量';
  const { min, max } = range;
  const label = min === max ? `已配 ${min} 分` : `每份卷满分 ${min}–${max} 分`;
  if (paper.target == null) return label;
  const difference = (a: number, b: number) => a === b ? String(roundPaperPoints(a)) : `${roundPaperPoints(a)}–${roundPaperPoints(b)}`;
  if (paper.target > max) return `${label}，还差 ${difference(paper.target - max, paper.target - min)} 分`;
  if (paper.target < min) return `${label}，超出 ${difference(min - paper.target, max - paper.target)} 分`;
  return `${label}，${min === max ? '已达到目标' : '目标在抽卷满分范围内'}`;
}

export function PaperPane({
  state,
  dispatch,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const paper = state.current;
  const hint = footerHint(paper);
  const quotaInvalid = paperIssues(paper).some((issue) => issue.issue === 'quota_invalid');
  const driftedItems = paperIsScored(paper) ? paper.items.filter((item) => itemHasRawMaxDrift(item) && !item.syncRawMax) : [];
  return (
    <section aria-label="试卷" className="flex h-full min-h-0 flex-col">
      <ScrollArea className="min-h-0 flex-1" viewportLayout="block">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-4">
          {paper.revision !== undefined ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label htmlFor="compose-target">目标总分</label>
              <CommitNumber
                id="compose-target"
                label="目标总分（选填）"
                value={paper.target ?? null}
                disabled={state.locked}
                live
                allow={(value) => value > 0 && roundPaperPoints(value) === value}
                onClear={() => dispatch({ type: 'setTarget', target: null })}
                onCommit={(target) => dispatch({ type: 'setTarget', target })}
              />
              <span aria-live="polite" className="text-fg-muted tabular">
                {targetSummary(paper)}
              </span>
            </div>
          ) : null}
          {driftedItems.length > 0 ? (
            <Alert
              tone="warning"
              action={paper.revision !== undefined ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={state.locked}
                  onClick={() => dispatch({ type: 'syncAllRawMax' })}
                >
                  同步全部评测满分
                </Button>
              ) : undefined}
            >
              {`有 ${driftedItems.length} 道题的试卷折算基数与当前题库评测满分不一致，AC 得分会按旧基数折算。若已完成测试数据调整，请同步评测满分并保存。`}
            </Alert>
          ) : null}
          {quotaInvalid ? <Alert tone="warning">{QUOTA_ALERT}</Alert> : null}
          {paperIsGrouped(paper) ? (
            <GroupedPaper state={state} dispatch={dispatch} />
          ) : paper.type === 'practice' && (paper.stages?.length ?? 0) > 1 ? (
            <PracticeStages state={state} dispatch={dispatch} />
          ) : (
            <FlatPaper state={state} dispatch={dispatch} />
          )}
          {hint ? <p className="text-center text-xs text-fg-subtle">{hint}</p> : null}
        </div>
      </ScrollArea>
    </section>
  );
}

function GroupedPaper({
  state,
  dispatch,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const paper = state.current;
  const allowed = paperAllowedKinds(paper);
  assertAllowedKinds(paper, allowed);
  const active = requireActiveKind(state, allowed);
  const items = paper.items.filter((item) => item.kind === active);
  const counts: Partial<Record<ProblemKind, number>> = {};
  for (const kind of allowed) counts[kind] = paper.items.filter((item) => item.kind === kind).length;
  const numbers = paperNumbering(paper);
  return (
    <>
      <KindTabs
        kinds={allowed}
        counts={counts}
        value={active}
        onValueChange={(kind) => dispatch({ type: 'setActiveKind', kind })}
      />
      <PaperGroup dropId={`group:${active}`} kind={active} stageId={null}>
        {paperIsScored(paper) && (items.length > 0 || paper.draw) ? (
          <GroupHeader paper={paper} kind={active} items={items} locked={state.locked} dispatch={dispatch} />
        ) : null}
        {items.length === 0 ? (
          <EmptyState compact title={`还没有${kindLabel(active)}。`} description={EMPTY_DRAG} />
        ) : (
          <ProblemList
            items={items}
            numbers={numbers}
            scored={paperIsScored(paper)}
            allowCorrection={paper.revision !== undefined}
            showKind={false}
            locked={state.locked}
            dispatch={dispatch}
          />
        )}
      </PaperGroup>
    </>
  );
}

function FlatPaper({
  state,
  dispatch,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const paper = state.current;
  const scored = paperIsScored(paper);
  return (
    <PaperGroup dropId="group:flat" kind={null} stageId={null}>
      {paper.items.length === 0 ? (
        <EmptyState compact title="还没有题目。" description={EMPTY_DRAG} />
      ) : (
        <ProblemList
          items={paper.items}
          numbers={paperNumbering(paper)}
          scored={scored}
          allowCorrection={paper.revision !== undefined}
          showKind
          locked={state.locked}
          dispatch={dispatch}
        />
      )}
    </PaperGroup>
  );
}

function PracticeStages({
  state,
  dispatch,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const paper = state.current;
  const stages = paper.stages ?? [];
  assertPracticeStages(paper, stages);
  const numbers = paperNumbering(paper);
  return (
    <>
      {stages.map((stage, index) => {
        const items = paper.items.filter((item) => item.stageId === stage.id);
        return (
          <PaperGroup key={stage.id} dropId={`group:stage-${stage.id}`} kind={null} stageId={stage.id}>
            <StageHeader index={index} stage={stage} stages={stages} />
            {items.length === 0 ? (
              <p className="px-4 py-2.5 text-sm text-fg-subtle">{STAGE_DROP}</p>
            ) : (
              <ProblemList
                items={items}
                numbers={numbers}
                scored={false}
                showKind
                locked={state.locked}
                dispatch={dispatch}
              />
            )}
          </PaperGroup>
        );
      })}
    </>
  );
}

function PaperGroup({
  dropId,
  kind,
  stageId,
  children,
}: {
  dropId: string;
  kind: ProblemKind | null;
  stageId: number | null;
  children: ReactNode;
}): JSX.Element {
  const { setNodeRef } = useDroppable({
    id: dropId,
    data: { to: 'paper', kind, stageId },
  });
  return (
    <div ref={setNodeRef} className="min-w-0">
      <Panel as="div" flush>
        {children}
      </Panel>
    </div>
  );
}

function GroupHeader({
  paper,
  kind,
  items,
  locked,
  dispatch,
}: {
  paper: PaperState;
  kind: ProblemKind;
  items: readonly PaperItem[];
  locked: boolean;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const label = kindLabel(kind);
  const activeItems = items.filter((item) => !item.excluded);
  const uniform = uniformScore(activeItems);
  const draw = paper.draw;
  const quota = quotaOf(paper, kind);
  const subtotal = paper.setCodePolicy !== undefined ? groupPointTotal(paper, kind, activeItems) : uniform !== null && draw ? roundPaperPoints(quota * uniform) : roundPaperPoints(sumScores(activeItems));
  const issues = paperIssues(paper).filter((issue) => issue.kind === kind);
  const mixed = issues.some((issue) => issue.issue === 'mixed_scores_in_draw');
  const exceeds = issues.some((issue) => issue.issue === 'quota_exceeds_pool');
  return (
    <div className={HEADER_CLASS}>
      <span className="font-medium">{label}</span>
      {draw ? (
        <span>
          {`${items.length} 道 \u00B7 每人抽 `}
          <CommitNumber
            label={`${label}每人抽题数`}
            value={quota}
            live={paper.revision !== undefined}
            disabled={locked || (paper.setCodePolicy !== undefined && paper.revision === undefined)}
            allow={quotaAllowed}
            onCommit={(count) => dispatch({ type: 'setQuota', kind, count })}
          />
          {' 道'}
        </span>
      ) : (
        <span>{`${items.length} 道`}</span>
      )}
      {items.length === 0 ? (
        <span>{'每题 \u2014 分'}</span>
      ) : (
        <span>
          {'每题 '}
          <CommitNumber
            label={`${label}每题分值`}
            value={uniform}
            live={paper.revision !== undefined}
            disabled={locked}
            allow={paper.revision === undefined ? scoreAllowed : validPaperPoints}
            onCommit={(score) => dispatch({ type: 'setGroupScore', kind, score })}
          />
          {' 分'}
        </span>
      )}
      <span>{`小计 ${subtotal} 分`}</span>
      {mixed ? <Badge tone="warning" size="sm">{MIXED_BADGE}</Badge> : null}
      {exceeds ? <Badge tone="danger" size="sm">{EXCEEDS_BADGE}</Badge> : null}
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
}): JSX.Element {
  return (
    <div className={HEADER_CLASS}>
      <span className="font-medium">{`阶段 ${index + 1} \u00B7 ${stage.title}`}</span>
      <span className="text-xs text-fg-subtle">{prerequisiteLabel(stage, stages)}</span>
    </div>
  );
}

function ProblemList({
  items,
  numbers,
  scored,
  allowCorrection = false,
  showKind,
  locked,
  dispatch,
}: {
  items: readonly PaperItem[];
  numbers: ReadonlyMap<number, string>;
  scored: boolean;
  allowCorrection?: boolean;
  showKind: boolean;
  locked: boolean;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const ids = items.map(paperDragId);
  return (
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      <div className="divide-y divide-line-subtle">
        {items.map((item) => (
          <ProblemRow
            key={paperItemKey(item)}
            item={item}
            number={numberOf(numbers, item.docId)}
            scored={scored}
            allowCorrection={allowCorrection}
            showKind={showKind && item.kind !== 'programming'}
            locked={locked}
            dispatch={dispatch}
          />
        ))}
      </div>
    </SortableContext>
  );
}

function ProblemRow({
  item,
  number,
  scored,
  allowCorrection = false,
  showKind,
  locked,
  dispatch,
}: {
  item: PaperItem;
  number: string;
  scored: boolean;
  allowCorrection?: boolean;
  showKind: boolean;
  locked: boolean;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } = useSortable({
    id: paperDragId(item),
    data: { from: 'paper', docId: item.docId, stageId: item.stageId },
    disabled: locked,
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className="flex min-w-0 items-center gap-3 px-4 py-2.5"
    >
      {locked ? null : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label="拖动排序"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
        >
          <GripVertical />
        </Button>
      )}
      <span className="w-8 shrink-0 text-xs tabular text-fg-subtle">{number}</span>
      <span className="shrink-0 font-mono text-xs text-fg-subtle">{item.pid}</span>
      <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
      {item.excluded ? <Badge tone="warning" size="sm">已剔除</Badge> : null}
      {showKind ? <Badge variant="outline" size="sm" className="shrink-0">{kindLabel(item.kind)}</Badge> : null}
      {scored ? (
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {!item.excluded && itemHasRawMaxDrift(item) ? (
            item.syncRawMax ? (
              <>
                <Badge tone="info" size="sm" className="shrink-0">{`保存后按 ${item.currentRawMax} 分折算`}</Badge>
                {allowCorrection ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={locked}
                    onClick={() => dispatch({ type: 'syncRawMax', docId: item.docId, sync: false })}
                  >
                    取消同步
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <Badge tone="warning" size="sm" className="shrink-0">{`基数过期：卷内 ${item.rawMax} / 题库 ${item.currentRawMax}`}</Badge>
                {allowCorrection ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={locked}
                    onClick={() => dispatch({ type: 'syncRawMax', docId: item.docId, sync: true })}
                  >
                    同步基数
                  </Button>
                ) : null}
              </>
            )
          ) : !item.excluded
            && isCodeScaleKind(item.kind)
            && itemEffectiveRawMax(item) !== null
            && typeof item.score === 'number'
            && itemEffectiveRawMax(item) !== item.score ? (
              <span className="shrink-0 text-xs text-fg-subtle tabular">{`原题 ${itemEffectiveRawMax(item)} 分折算`}</span>
            ) : null}
          <CommitNumber
            label={`${item.pid} 分值`}
            value={typeof item.score === 'number' ? item.score : null}
            live={allowCorrection}
            disabled={locked || item.excluded === true}
            allow={allowCorrection ? validPaperPoints : scoreAllowed}
            onCommit={(score) => dispatch({ type: 'setItemScore', docId: item.docId, score })}
          />
          <span className="text-sm text-fg-muted">分</span>
        </span>
      ) : null}
      {allowCorrection ? (
        <Button variant="ghost" size="sm" disabled={locked} onClick={() => dispatch({ type: 'toggleExcluded', docId: item.docId })}>
          {item.excluded ? '撤销剔除' : '剔除'}
        </Button>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={`移出 ${item.pid}`}
        disabled={locked}
        onClick={() => dispatch({ type: 'remove', docId: item.docId, ...(item.stageId === null ? {} : { stageId: item.stageId }) })}
      >
        <X />
      </Button>
    </div>
  );
}

function CommitNumber({
  id,
  live = false, onClear, label,
  value,
  disabled,
  allow,
  onCommit,
}: {
  id?: string;
  live?: boolean;
  onClear?: () => void;
  label: string;
  value: number | null;
  disabled: boolean;
  allow: (value: number) => boolean;
  onCommit: (value: number) => void;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const shown = draft ?? (value === null ? '' : String(value));

  useEffect(() => {
    const node = fieldRef.current;
    if (!node) return undefined;
    const blockWheel = (event: WheelEvent) => {
      if (document.activeElement !== node) return;
      event.preventDefault();
      const scroller = node.closest('[data-radix-scroll-area-viewport]');
      if (scroller instanceof HTMLElement) scroller.scrollTop += event.deltaY;
    };
    node.addEventListener('wheel', blockWheel, { passive: false });
    return () => node.removeEventListener('wheel', blockWheel);
  }, []);

  function publish(next: string | null) {
    draftRef.current = next;
    setDraft(next);
  }

  const error = live && draft !== null && draft.trim() !== '' && !allow(Number(draft))
    ? '数值超出范围或小数位数过多。' : '';
  function edit(text: string) {
    publish(text);
    if (!live) return;
    if (text === '' && onClear) onClear();
    else if (text !== '' && allow(Number(text)) && Number(text) !== value) onCommit(Number(text));
  }
  function commit(text: string) {
    if (error) {
      fieldRef.current?.reportValidity();
      return;
    }
    if (!text.trim() && onClear) {
      publish(null);
      if (value !== null) onClear();
      return;
    }
    const parsed = text.trim() && Number.isFinite(Number(text)) ? Number(text) : null;
    publish(null);
    if (parsed === null || !allow(parsed) || parsed === value) return;
    onCommit(parsed);
  }

  useEffect(() => {
    fieldRef.current?.setCustomValidity(error);
  }, [error]);
  return (
    <Input
      id={id}
      data-paper-number={live ? true : undefined}
      aria-invalid={error ? true : undefined}
      step="any"
      ref={fieldRef}
      size="sm"
      type="number"
      className="w-16"
      aria-label={label}
      disabled={disabled}
      value={shown}
      placeholder={value === null ? '\u2014' : undefined}
      onChange={(event) => edit(event.target.value)}
      onBlur={() => {
        const pending = draftRef.current;
        if (pending === null) return;
        commit(pending);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        commit(draftRef.current ?? (value === null ? '' : String(value)));
      }}
    />
  );
}

function footerHint(paper: PaperState): string | null {
  if (paper.items.length === 0) return null;
  if (paperIsGrouped(paper)) return GROUP_HINT;
  if (paper.type === 'practice' && (paper.stages?.length ?? 0) > 1) return STAGE_HINT;
  return FLAT_HINT;
}

function requireActiveKind(state: ComposeState, allowed: readonly ProblemKind[]): ProblemKind {
  const kind = state.activeKind;
  if (kind === null || !allowed.includes(kind)) throw new TypeError('paper_active_kind_invalid');
  return kind;
}

function assertAllowedKinds(paper: PaperState, allowed: readonly ProblemKind[]): void {
  for (const item of paper.items) {
    if (!allowed.includes(item.kind)) throw new TypeError(`paper_kind_not_allowed:${item.kind}`);
  }
}

function assertPracticeStages(paper: PaperState, stages: readonly PaperStage[]): void {
  const ids = new Set<number>();
  for (const stage of stages) {
    if (ids.has(stage.id)) throw new TypeError(`paper_stage_duplicate:${stage.id}`);
    ids.add(stage.id);
  }
  for (const item of paper.items) {
    if (item.stageId === null || !ids.has(item.stageId)) throw new TypeError(`paper_item_stage_invalid:${item.docId}`);
  }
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

function quotaOf(paper: PaperState, kind: ProblemKind): number {
  if (!Object.hasOwn(paper.quotas, kind)) return 0;
  const quota = paper.quotas[kind];
  if (typeof quota !== 'number' || !Number.isFinite(quota)) throw new TypeError('paper_quota_invalid');
  return quota;
}

function prerequisiteLabel(stage: PaperStage, stages: readonly PaperStage[]): string {
  if (stage.requireIds.length === 0) return '无先修';
  const names = stage.requireIds.map((id) => {
    const required = stages.find((entry) => entry.id === id);
    if (!required) throw new TypeError(`paper_stage_missing:${id}`);
    return `\u300C${required.title}\u300D`;
  });
  return `需先完成${names.join('\u3001')}`;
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

function paperDragId(item: PaperItem): string {
  return `paper:${paperItemKey(item)}`;
}

function scoreAllowed(value: number): boolean {
  return Number.isSafeInteger(value) && value >= SCORE_MIN && value <= SCORE_MAX;
}

function quotaAllowed(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
