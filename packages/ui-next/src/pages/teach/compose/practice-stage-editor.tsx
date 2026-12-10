import { useDroppable } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  GitBranch,
  GripVertical,
  MoreHorizontal,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, SearchInput } from '@/components/ui/input';
import { Menu, type MenuItem } from '@/components/ui/menu';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Difficulty } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';
import { TEACH_KIND_LABEL } from '../model';
import { paperItemKey, type PaperItem, type PaperStage } from '../paper';
import { matchesPracticeQuery, type PracticeSortKey, type ProblemOccurrence } from '../practice-model';

function ProblemEditRow({
  item,
  indexInStage,
  totalInStage,
  stageId,
  otherOccurrences,
  selected,
  highlighted,
  onToggleSelect,
  onPreview,
  onMoveStep,
  onTransfer,
  onRemove,
  otherStages,
}: {
  item: PaperItem;
  indexInStage: number;
  totalInStage: number;
  stageId: number;
  otherOccurrences: readonly ProblemOccurrence[];
  selected: boolean;
  highlighted: boolean;
  onToggleSelect: (on: boolean) => void;
  onPreview: () => void;
  onMoveStep: (delta: -1 | 1) => void;
  onTransfer: (toStageId: number, mode: 'move' | 'copy') => void;
  onRemove: () => void;
  otherStages: ReadonlyArray<{ stage: PaperStage; index: number }>;
}): ReactElement {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
  } = useSortable({
    id: `paper:${paperItemKey(item)}`,
    data: { from: 'paper', docId: item.docId, stageId },
  });

  const menuItems: Array<MenuItem | 'separator'> = [
    { label: '预览题面', onSelect: onPreview },
    ...(otherStages.length > 0 ? ['separator' as const] : []),
    ...otherStages.map(({ stage, index }) => ({
      label: `移到：阶段 ${index} · ${stage.title}`,
      onSelect: () => onTransfer(stage.id, 'move'),
    })),
    ...(otherStages.length > 0 ? ['separator' as const] : []),
    ...otherStages.map(({ stage, index }) => ({
      label: `复制到：阶段 ${index} · ${stage.title}`,
      onSelect: () => onTransfer(stage.id, 'copy'),
    })),
  ];

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-editor-row={item.docId}
      className={cn(
        'flex min-w-0 items-center gap-2 px-3 py-2',
        selected && 'bg-brand-soft/60',
        highlighted && 'bg-success-soft',
      )}
    >
      <Checkbox
        size="sm"
        aria-label={`选择 ${item.pid}`}
        checked={selected}
        onCheckedChange={onToggleSelect}
      />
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
      <span className="w-7 shrink-0 font-mono text-xs text-fg-subtle tabular">{indexInStage}</span>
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
        {otherOccurrences.length > 0 ? (
          <Badge tone="warning" size="sm">
            {`复用·阶段 ${otherOccurrences.map((occ) => occ.stageIndex).join('、')}`}
          </Badge>
        ) : null}
        {item.hidden ? <Badge tone="warning" size="sm">隐藏</Badge> : null}
        {item.kind !== 'programming' ? (
          <Badge variant="outline" size="sm">{TEACH_KIND_LABEL[item.kind]}</Badge>
        ) : null}
        {item.difficulty !== undefined && item.difficulty !== null ? (
          <Difficulty level={item.difficulty} />
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`上移 ${item.pid}`}
          disabled={indexInStage === 1}
          onClick={() => onMoveStep(-1)}
        >
          <ArrowUp />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`下移 ${item.pid}`}
          disabled={indexInStage === totalInStage}
          onClick={() => onMoveStep(1)}
        >
          <ArrowDown />
        </Button>
        <Menu
          label={`${item.pid} 操作`}
          trigger={(props) => (
            <Button type="button" variant="ghost" size="sm" iconOnly aria-label={`${item.pid} 更多操作`} {...props}>
              <MoreHorizontal />
            </Button>
          )}
          items={menuItems}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={`移出 ${item.pid}`}
          onClick={onRemove}
        >
          <X />
        </Button>
      </div>
    </div>
  );
}

export function PracticeStageEditorPane({
  stage,
  stageIndex,
  stages,
  stageItems,
  occurrences,
  selectedDocIds,
  highlightedKeys,
  titleInputRef,
  bankOpen,
  onOpenBank,
  onRenameStage,
  onOpenPrereqs,
  onSortStage,
  onToggleSelect,
  onSelectAll,
  onClearSelection,
  onBatchTransfer,
  onBatchRemove,
  onMoveStep,
  onRemoveItem,
  onPreviewItem,
}: {
  stage: PaperStage;
  stageIndex: number;
  stages: readonly PaperStage[];
  stageItems: readonly PaperItem[];
  occurrences: ReadonlyMap<number, readonly ProblemOccurrence[]>;
  selectedDocIds: ReadonlySet<number>;
  highlightedKeys: ReadonlySet<string>;
  titleInputRef: RefObject<HTMLInputElement | null>;
  bankOpen: boolean;
  onOpenBank: () => void;
  onRenameStage: (stageId: number, title: string, recordHistory: boolean) => void;
  onOpenPrereqs: (stageId: number) => void;
  onSortStage: (stageId: number, by: PracticeSortKey) => void;
  onToggleSelect: (docId: number, on: boolean) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onBatchTransfer: (docIds: number[], toStageId: number, mode: 'move' | 'copy') => void;
  onBatchRemove: (docIds: number[]) => void;
  onMoveStep: (stageId: number, docId: number, delta: -1 | 1) => void;
  onRemoveItem: (stageId: number, docId: number) => void;
  onPreviewItem: (item: PaperItem) => void;
}): ReactElement {
  const [search, setSearch] = useState('');
  const historyRecordedForEdit = useRef(false);

  useEffect(() => {
    setSearch('');
    historyRecordedForEdit.current = false;
  }, [stage.id]);

  const { setNodeRef, isOver } = useDroppable({
    id: `editor-stage:${stage.id}`,
    data: { to: 'paper', kind: null, stageId: stage.id },
  });

  const filteredItems = stageItems
    .map((item, idx) => ({ item, indexInStage: idx + 1 }))
    .filter(({ item }) => matchesPracticeQuery(item, search));

  const prereqLabel = stage.requireIds.length === 0
    ? '无先修'
    : stage.requireIds.map((rid) => `阶段 ${stages.findIndex((entry) => entry.id === rid) + 1}`).join('、');

  const otherStages = stages
    .map((entry, idx) => ({ stage: entry, index: idx + 1 }))
    .filter((entry) => entry.stage.id !== stage.id);

  const sortMenuItems: MenuItem[] = [
    { label: '按题号升序', onSelect: () => onSortStage(stage.id, 'pid') },
    { label: '按标题字典序', onSelect: () => onSortStage(stage.id, 'title') },
    { label: '按难度从低到高', onSelect: () => onSortStage(stage.id, 'diff_asc') },
    { label: '按难度从高到低', onSelect: () => onSortStage(stage.id, 'diff_desc') },
  ];

  const moveBatchItems: MenuItem[] = otherStages.map(({ stage: dest, index }) => ({
    label: `阶段 ${index} · ${dest.title}`,
    onSelect: () => onBatchTransfer([...selectedDocIds], dest.id, 'move'),
  }));

  const copyBatchItems: MenuItem[] = otherStages.map(({ stage: dest, index }) => ({
    label: `阶段 ${index} · ${dest.title}`,
    onSelect: () => onBatchTransfer([...selectedDocIds], dest.id, 'copy'),
  }));

  return (
    <section
      ref={setNodeRef}
      aria-label="当前阶段编辑区"
      className={cn('flex h-full min-h-0 flex-col bg-bg', isOver && 'ring-2 ring-inset ring-brand')}
    >
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-line bg-surface px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="brand" size="md">{`阶段 ${stageIndex}`}</Badge>
          <div className="min-w-44 flex-1">
            <Input
              ref={titleInputRef}
              size="sm"
              value={stage.title}
              placeholder="输入阶段名称"
              aria-label="阶段名称"
              onChange={(event) => {
                const recordHistory = !historyRecordedForEdit.current;
                historyRecordedForEdit.current = true;
                onRenameStage(stage.id, event.target.value, recordHistory);
              }}
              onBlur={() => {
                historyRecordedForEdit.current = false;
              }}
            />
          </div>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenPrereqs(stage.id)}>
            <GitBranch />
            {`先修：${prereqLabel}`}
            <ChevronDown />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            size="sm"
            className="min-w-44 flex-1"
            value={search}
            placeholder="在当前阶段内搜题号或标题"
            aria-label="在当前阶段内搜题号或标题"
            onChange={(event) => setSearch(event.target.value)}
          />
          <Menu
            label="一键排序"
            trigger={(props) => (
              <Button type="button" variant="secondary" size="sm" disabled={stageItems.length < 2} {...props}>
                <ArrowUpDown />
                一键排序
              </Button>
            )}
            items={sortMenuItems}
          />
          <span className="shrink-0 text-xs text-fg-subtle tabular">{`共 ${stageItems.length} 道`}</span>
        </div>
      </div>

      {selectedDocIds.size > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-brand-line bg-brand-soft px-4 py-2 text-sm">
          <span className="font-medium text-brand-fg tabular">{`已选 ${selectedDocIds.size} 道`}</span>
          <Button type="button" variant="ghost" size="sm" onClick={onSelectAll}>
            全选本阶段
          </Button>
          {otherStages.length > 0 ? (
            <>
              <Menu
                label="批量移动到阶段"
                trigger={(props) => (
                  <Button type="button" variant="secondary" size="sm" {...props}>
                    移动到阶段
                    <ChevronDown />
                  </Button>
                )}
                items={moveBatchItems}
              />
              <Menu
                label="批量复制到阶段"
                trigger={(props) => (
                  <Button type="button" variant="secondary" size="sm" {...props}>
                    复制到阶段
                    <ChevronDown />
                  </Button>
                )}
                items={copyBatchItems}
              />
            </>
          ) : null}
          <Button
            type="button"
            variant="danger-soft"
            size="sm"
            onClick={() => onBatchRemove([...selectedDocIds])}
          >
            移出本阶段
          </Button>
          <span className="flex-1" />
          <Button type="button" variant="ghost" size="sm" onClick={onClearSelection}>
            取消选择
          </Button>
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
        <div className="p-4">
          {stageItems.length === 0 ? (
            <Panel>
              <EmptyState
                compact
                title="这个阶段还没有题目"
                description="从右侧题库点击「+」、粘贴题号，或从其他阶段拖题进来。"
                action={!bankOpen ? (
                  <Button type="button" variant="primary" size="sm" onClick={onOpenBank}>
                    打开右侧题库挑题
                  </Button>
                ) : undefined}
              />
            </Panel>
          ) : filteredItems.length === 0 ? (
            <Panel>
              <EmptyState
                compact
                title="当前阶段没有匹配的题目"
                description="清空搜索词即可查看本阶段全部题目。"
                action={(
                  <Button type="button" variant="secondary" size="sm" onClick={() => setSearch('')}>
                    清空搜索
                  </Button>
                )}
              />
            </Panel>
          ) : (
            <Panel flush>
              <SortableContext
                items={filteredItems.map(({ item }) => `paper:${paperItemKey(item)}`)}
                strategy={verticalListSortingStrategy}
              >
                <div className="divide-y divide-line-subtle">
                  {filteredItems.map(({ item, indexInStage }) => {
                    const others = (occurrences.get(item.docId) ?? []).filter(
                      (occ) => occ.stageId !== stage.id,
                    );
                    return (
                      <ProblemEditRow
                        key={paperItemKey(item)}
                        item={item}
                        indexInStage={indexInStage}
                        totalInStage={stageItems.length}
                        stageId={stage.id}
                        otherOccurrences={others}
                        selected={selectedDocIds.has(item.docId)}
                        highlighted={highlightedKeys.has(`${stage.id}:${item.docId}`)}
                        onToggleSelect={(on) => onToggleSelect(item.docId, on)}
                        onPreview={() => onPreviewItem(item)}
                        onMoveStep={(delta) => onMoveStep(stage.id, item.docId, delta)}
                        onTransfer={(toStageId, mode) => onBatchTransfer([item.docId], toStageId, mode)}
                        onRemove={() => onRemoveItem(stage.id, item.docId)}
                        otherStages={otherStages}
                      />
                    );
                  })}
                </div>
              </SortableContext>
            </Panel>
          )}
        </div>
      </ScrollArea>
    </section>
  );
}
