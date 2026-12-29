/**
 * Editable paper column. Rows and groups register with dnd-kit; the page owns DndContext.
 */
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { roundPaperPoints, validPaperPoints, type ProblemKind, type SetDrawPool } from '@hydrooj/common';
import { GripVertical, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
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
import { PaperHintSelect } from './paper-hint-select';
import { convertQuotas, mixedPoolMessage, poolName, poolRepairs, poolSections, poolShortages } from '../paper-pools';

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

function targetSummary(paper: PaperState, hasMixedPool: boolean): string {
  if (hasMixedPool) return '请统一随机池分值';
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

export interface MidExamAppendStagedProps {
  items: readonly PaperItem[];
  scored: boolean;
  pendingBatchId: string | null;
  busy: boolean;
  error: string | null;
  onSetScore: (docId: number, score: number) => void;
  onRemove: (docId: number) => void;
  onCommit: () => void;
  onCancel: () => void;
  onDismissError: () => void;
}

export function PaperPane({
  state,
  dispatch,
  drawModeLocked = false,
  midExamStarted = false,
  midExamAppendStaged,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
  drawModeLocked?: boolean;
  midExamStarted?: boolean;
  midExamAppendStaged?: MidExamAppendStagedProps;
}): JSX.Element {
  const paper = state.current;
  const hint = footerHint(paper);
  const quotaInvalid = paperIssues(paper).some((issue) => issue.issue === 'quota_invalid');
  const shortages = poolShortages(paper);
  const repairs = poolRepairs(paper);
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
                {targetSummary(paper, repairs.mixed.length > 0)}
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
          {repairs.missing > 0 ? (
            <Alert
              tone="warning"
              action={<Button type="button" size="sm" variant="secondary" disabled={state.locked} onClick={() => dispatch({ type: 'removeMissingCandidates' })}>清理失效引用</Button>}
            >
              随机池引用了已移出题单的 {repairs.missing} 道题。请清理引用后保存，现有题目和分值会保留。
            </Alert>
          ) : null}
          {repairs.mixed.length ? <Alert tone="warning">{mixedPoolMessage(repairs.mixed)}</Alert> : null}
          {drawModeLocked ? (
            <Alert tone="info">
              {midExamStarted
                ? '已有学生开卷，不能切换抽题方式。剔题时可一并调整抽题数，已发试卷不会重抽。'
                : '已有学生开卷，不能切换抽题方式。剔题时可一并调整题池和抽题数，已发试卷不会重抽。'}
            </Alert>
          ) : null}
          {shortages.length ? (
            <Alert tone="warning">
              {(paper.drawRounds ?? 1) > 1 ? `按 ${paper.drawRounds} 轮不重复抽题计算，` : '发布前请补足候选题，'}
              {shortages.join('，')}。
            </Alert>
          ) : null}
          {paper.draw && paper.pools?.some((pool) => !pool.name.trim()) ? (
            <Alert tone="warning">请给每个随机池填写名称。</Alert>
          ) : null}
          {midExamAppendStaged ? <MidExamAppendStagedPanel staged={midExamAppendStaged} /> : null}
          {paperIsGrouped(paper) ? (
            <GroupedPaper state={state} dispatch={dispatch} drawModeLocked={drawModeLocked} midExamStarted={midExamStarted} />
          ) : paper.type === 'practice' && (paper.stages?.length ?? 0) > 1 ? (
            <PracticeStages state={state} dispatch={dispatch} />
          ) : (
            <FlatPaper state={state} dispatch={dispatch} midExamStarted={midExamStarted} />
          )}
          {hint ? <p className="text-center text-xs text-fg-subtle">{hint}</p> : null}
        </div>
      </ScrollArea>
    </section>
  );
}

function MidExamAppendStagedPanel({ staged }: { staged: MidExamAppendStagedProps }): JSX.Element {
  const addedScore = staged.scored
    ? roundPaperPoints(staged.items.reduce((sum, item) => sum + (typeof item.score === 'number' ? item.score : 0), 0))
    : null;
  return (
    <Panel flush>
      <div className={HEADER_CLASS}>
        <span className="font-medium">本次考中追加固定题（全场追加）</span>
        <Badge tone="info" size="sm">{`已选 ${staged.items.length} 题`}</Badge>
        {addedScore !== null && staged.items.length > 0 ? <span>{`新增 ${addedScore} 分`}</span> : null}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={staged.busy} onClick={staged.onCancel}>
            退出追加
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={staged.items.length === 0 || staged.busy}
            loading={staged.busy}
            onClick={staged.onCommit}
          >
            {staged.pendingBatchId ? '按原批次重试追加' : '预览影响并确认追加'}
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-3 px-4 py-3">
        <p className="text-xs text-fg-muted">
          新增题目将固定追加到全卷末尾，已开卷学生原地收到，主动已交卷学生可单独补答新题，强制交卷学生不参与。
        </p>
        {staged.error ? (
          <Alert tone="danger" onDismiss={staged.onDismissError}>{staged.error}</Alert>
        ) : null}
        {staged.items.length === 0 ? (
          <EmptyState
            compact
            title="还没有待追加的固定题"
            description="从左侧题库点击「+」或拖入要全场追加的固定题。"
          />
        ) : (
          <div className="divide-y divide-line-subtle rounded-md border border-line-subtle">
            {staged.items.map((item) => (
              <div key={item.docId} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                <span className="shrink-0 font-mono text-xs text-fg-subtle">{item.pid}</span>
                <span className="min-w-0 flex-1 basis-28 truncate text-sm">{item.title}</span>
                <Badge variant="outline" size="sm" className="shrink-0">{kindLabel(item.kind)}</Badge>
                {staged.scored ? (
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    <CommitNumber
                      label={`${item.pid} 追加分值`}
                      value={typeof item.score === 'number' ? item.score : null}
                      live
                      disabled={staged.busy}
                      allow={validPaperPoints}
                      onCommit={(score) => staged.onSetScore(item.docId, score)}
                    />
                    <span className="text-sm text-fg-muted">分</span>
                  </span>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label={`取消追加 ${item.pid}`}
                  disabled={staged.busy}
                  onClick={() => staged.onRemove(item.docId)}
                >
                  <X />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

function GroupedPaper({
  state,
  dispatch,
  drawModeLocked,
  midExamStarted = false,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
  drawModeLocked: boolean;
  midExamStarted?: boolean;
}): JSX.Element {
  const paper = state.current;
  const allowed = paperAllowedKinds(paper);
  assertAllowedKinds(paper, allowed);
  const active = requireActiveKind(state, allowed);
  const counts: Partial<Record<ProblemKind, number>> = {};
  for (const kind of allowed) counts[kind] = paper.items.filter((item) => item.kind === kind).length;
  const numbers = paperNumbering(paper);
  const named = paper.draw && paper.pools !== undefined;
  const legacy = paper.draw && !paper.pools && paper.revision !== undefined && !drawModeLocked;
  const conversion = legacy ? convertQuotas(paper) : null;
  return (
    <>
      <KindTabs
        kinds={allowed}
        counts={counts}
        value={active}
        onValueChange={(kind) => dispatch({ type: 'setActiveKind', kind })}
      />
      {named ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-fg-muted">
            {paper.pools?.length ? '新题默认加入固定题区。可拖动或选择区域移题，移入已有随机池时沿用该池分值。' : '请先在对应题型下新建随机池，再将同分的等价题移入。'}
          </span>
          {!midExamStarted ? (
            <Button type="button" variant="secondary" size="sm" disabled={state.locked} onClick={() => dispatch({ type: 'createPool', kind: active })}>
              <Plus />新建随机池
            </Button>
          ) : null}
        </div>
      ) : legacy ? (
        <Alert
          tone="info"
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={state.locked || typeof conversion === 'string'}
              onClick={() => dispatch({ type: 'convertQuotas' })}
            >
              改用随机池
            </Button>
          )}
        >
          当前按题型抽题，未设配额的题型不出卷。{typeof conversion === 'string' ? conversion : '转换后每种题型各建一个随机池，保留原有抽题数。'}
        </Alert>
      ) : null}
      {poolSections(paper, active).map(({ pool, items: sectionItems }) => (
        <PaperGroup
          key={pool ? `pool:${pool.id}` : active}
          dropId={pool ? `group:pool:${pool.id}` : `group:${active}`}
          kind={active}
          stageId={null}
          poolId={named ? pool?.id ?? null : undefined}
        >
          {pool ? (
            <PoolHeader pool={pool} items={sectionItems} rounds={paper.drawRounds ?? 1} locked={state.locked} midExamStarted={midExamStarted} dispatch={dispatch} />
          ) : paperIsScored(paper) && (sectionItems.length > 0 || paper.draw) ? (
            <GroupHeader paper={paper} kind={active} items={sectionItems} locked={state.locked} dispatch={dispatch} />
          ) : null}
          {sectionItems.length === 0 ? (
            <EmptyState
              compact
              title={pool ? '还没有候选题' : named ? '还没有固定题' : `还没有${kindLabel(active)}。`}
              description={pool ? '拖入同类题目，或从左侧题库勾选后批量加入。' : EMPTY_DRAG}
            />
          ) : (
            <ProblemList
              paper={paper}
              pool={pool}
              items={sectionItems}
              numbers={numbers}
              scored={paperIsScored(paper)}
              allowCorrection={paper.revision !== undefined}
              showKind={false}
              locked={state.locked}
              midExamStarted={midExamStarted}
              dispatch={dispatch}
            />
          )}
        </PaperGroup>
      ))}
    </>
  );
}

function FlatPaper({
  state,
  dispatch,
  midExamStarted = false,
}: {
  state: ComposeState;
  dispatch: (action: ComposeAction) => void;
  midExamStarted?: boolean;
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
          midExamStarted={midExamStarted}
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
  poolId,
  children,
}: {
  dropId: string;
  kind: ProblemKind | null;
  stageId: number | null;
  poolId?: string | null;
  children: ReactNode;
}): JSX.Element {
  const { setNodeRef } = useDroppable({
    id: dropId,
    data: { to: 'paper', kind, stageId, poolId },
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
  const fixed = paper.draw && paper.pools !== undefined;
  const label = fixed ? '固定题区' : kindLabel(kind);
  const activeItems = items.filter((item) => !item.excluded);
  const uniform = uniformScore(activeItems);
  const draw = paper.draw && !fixed;
  const quota = quotaOf(paper, kind);
  const subtotal = fixed ? roundPaperPoints(sumScores(activeItems))
    : paper.setCodePolicy !== undefined ? groupPointTotal(paper, kind, activeItems)
      : uniform !== null && draw ? roundPaperPoints(quota * uniform) : roundPaperPoints(sumScores(activeItems));
  const issues = paperIssues(paper).filter((issue) => issue.kind === kind);
  const mixed = !fixed && issues.some((issue) => issue.issue === 'mixed_scores_in_draw');
  const exceeds = issues.some((issue) => issue.issue === 'quota_exceeds_pool');
  return (
    <div className={HEADER_CLASS}>
      <span className="font-medium">{label}</span>
      {draw ? (
        <span>
          {`${activeItems.length} 道 \u00B7 每人抽 `}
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
        <span>{`${activeItems.length} 道`}</span>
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

function PoolHeader({ pool, items, rounds, locked, midExamStarted = false, dispatch }: {
  pool: SetDrawPool;
  items: readonly PaperItem[];
  rounds: number;
  locked: boolean;
  midExamStarted?: boolean;
  dispatch: (action: ComposeAction) => void;
}) {
  const first = items[0];
  const name = poolName(pool);
  const active = items.filter((item) => !item.excluded).length;
  const poolScore = first && items.every((item) => item.score === first.score) ? first.score : null;
  const subtotal = poolScore != null && active >= pool.count ? roundPaperPoints(poolScore * pool.count) : '—';
  async function remove() {
    if (items.length && !await confirmDialog(`移除「${name}」后，池内 ${items.length} 道题将移入固定题区并保留分值。`, {
      title: '移除随机池？', confirmLabel: '移入固定题区',
    })) return;
    dispatch({ type: 'removePool', id: pool.id });
  }
  return (
    <div className={HEADER_CLASS}>
      <Input
        size="sm"
        aria-label="随机池名称"
        className="w-36"
        placeholder="填写随机池名称"
        value={pool.name}
        disabled={locked}
        aria-invalid={pool.name.trim() ? undefined : true}
        onChange={(event) => dispatch({ type: 'editPool', id: pool.id, patch: { name: event.target.value } })}
        onBlur={() => {
          if (pool.name !== name && pool.name.trim()) dispatch({ type: 'editPool', id: pool.id, patch: { name } });
        }}
      />
      <span>{`候选 ${active} 道，每人抽 `}
        <CommitNumber
          label={`${name}每人抽题数`}
          value={pool.count}
          live
          disabled={locked}
          allow={(value) => value > 0 && Number.isSafeInteger(value * rounds) && Number.isSafeInteger(value)}
          onCommit={(count) => dispatch({ type: 'editPool', id: pool.id, patch: { count } })}
        />
        {' 道'}
      </span>
      {first ? (
        <span>
          {'每题 '}
          <CommitNumber
            label={`${name}每题分值`}
            value={poolScore}
            live
            disabled={locked}
            allow={validPaperPoints}
            onCommit={(score) => dispatch({ type: 'setItemScore', docId: first.docId, score })}
          />
          {' 分'}
        </span>
      ) : null}
      <span>{`小计 ${subtotal} 分`}</span>
      {!midExamStarted ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={locked}
          aria-label={`移除随机池 ${name}`}
          onClick={() => { void remove(); }}
        >
          移除随机池
        </Button>
      ) : null}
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
  paper,
  pool,
  items,
  numbers,
  scored,
  allowCorrection = false,
  showKind,
  locked,
  midExamStarted = false,
  dispatch,
}: {
  paper?: PaperState;
  pool?: SetDrawPool | null;
  items: readonly PaperItem[];
  numbers: ReadonlyMap<number, string>;
  scored: boolean;
  allowCorrection?: boolean;
  showKind: boolean;
  locked: boolean;
  midExamStarted?: boolean;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const ids = items.map(paperDragId);
  return (
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      <div className="divide-y divide-line-subtle">
        {items.map((item) => (
          <ProblemRow
            key={paperItemKey(item)}
            paper={paper}
            pool={pool}
            item={item}
            number={numberOf(numbers, item.docId)}
            scored={scored}
            allowCorrection={allowCorrection}
            showKind={showKind && item.kind !== 'programming'}
            locked={locked}
            midExamStarted={midExamStarted}
            dispatch={dispatch}
          />
        ))}
      </div>
    </SortableContext>
  );
}

function ProblemRow({
  paper,
  pool,
  item,
  number,
  scored,
  allowCorrection = false,
  showKind,
  locked,
  midExamStarted = false,
  dispatch,
}: {
  paper?: PaperState;
  pool?: SetDrawPool | null;
  item: PaperItem;
  number: string;
  scored: boolean;
  allowCorrection?: boolean;
  showKind: boolean;
  locked: boolean;
  midExamStarted?: boolean;
  dispatch: (action: ComposeAction) => void;
}): JSX.Element {
  const structureLocked = locked || midExamStarted;
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } = useSortable({
    id: paperDragId(item),
    data: { from: 'paper', docId: item.docId, stageId: item.stageId },
    disabled: structureLocked,
  });
  const choices = paper?.pools?.filter((option) => option.kind === item.kind) ?? [];
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5"
    >
      {structureLocked ? null : (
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
      <span className="min-w-0 flex-1 basis-28 truncate text-sm">{item.title}</span>
      {choices.length ? (
        <SimpleSelect
          ariaLabel={`${item.pid} 所属区域`}
          size="sm"
          className="w-32"
          disabled={structureLocked}
          value={pool ? `pool:${pool.id}` : 'fixed'}
          options={[
            { value: 'fixed', label: '固定题区' },
            ...choices.map((choice) => ({ value: `pool:${choice.id}`, label: poolName(choice) })),
          ]}
          onValueChange={(value) => dispatch({ type: 'assignPool', docId: item.docId, id: value === 'fixed' ? null : value.slice(5) })}
        />
      ) : null}
      {paper?.hintEditor ? <PaperHintSelect item={item} locked={locked} dispatch={dispatch} /> : null}
      {item.appendedBatchOrder !== undefined ? <Badge tone="info" size="sm">考中追加</Badge> : null}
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
            disabled={locked || item.excluded === true || Boolean(pool)}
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
        disabled={structureLocked}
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
