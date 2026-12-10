import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, MoreHorizontal, Plus } from 'lucide-react';
import type { ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { Menu, type MenuItem } from '@/components/ui/menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/cn';
import type { PaperItem, PaperStage } from '../paper';

export function stageDragId(stageId: number): string {
  return `stage:${stageId}`;
}

function StageOutlineRow({
  stage,
  index,
  totalStages,
  count,
  prereqText,
  active,
  problemDragActive,
  onSelect,
  onRename,
  onEditPrereqs,
  onMoveUp,
  onMoveDown,
  onClear,
  onDelete,
}: {
  stage: PaperStage;
  index: number;
  totalStages: number;
  count: number;
  prereqText: string;
  active: boolean;
  problemDragActive: boolean;
  onSelect: () => void;
  onRename: () => void;
  onEditPrereqs: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onClear: () => void;
  onDelete: () => void;
}): ReactElement {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isOver,
  } = useSortable({
    id: stageDragId(stage.id),
    data: { from: 'stage', stageId: stage.id },
  });

  const menuItems: Array<MenuItem | 'separator'> = [
    { label: '重命名', onSelect: onRename },
    { label: '设置先修…', onSelect: onEditPrereqs },
    'separator',
    { label: '上移阶段', disabled: index === 0, onSelect: onMoveUp },
    { label: '下移阶段', disabled: index === totalStages - 1, onSelect: onMoveDown },
    'separator',
    { label: '清空本阶段题目', danger: true, disabled: count === 0, onSelect: onClear },
    { label: '删除阶段…', danger: true, disabled: totalStages <= 1, onSelect: onDelete },
  ];

  const dropHighlight = problemDragActive && isOver;

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-stage-outline-id={stage.id}
      className={cn(
        'flex items-center gap-1 rounded-md border px-1.5 py-1.5',
        active ? 'border-line bg-surface shadow-xs' : 'border-transparent hover:bg-surface-hover',
        dropHighlight && 'border-brand bg-brand-soft ring-2 ring-inset ring-brand',
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={`拖动排序阶段 ${index + 1}`}
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
      >
        <GripVertical />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-auto! min-w-0 flex-1 justify-start px-1.5 py-1 text-left"
        aria-current={active ? 'true' : undefined}
        onClick={onSelect}
      >
        <span className="w-5 shrink-0 font-mono text-2xs text-fg-subtle tabular">
          {String(index + 1).padStart(2, '0')}
        </span>
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span className="w-full truncate text-sm font-medium text-fg">
            {stage.title.trim() || '未命名阶段'}
          </span>
          {prereqText ? (
            <span className="w-full truncate text-2xs text-fg-subtle">{prereqText}</span>
          ) : null}
        </span>
        <span className="shrink-0 text-xs text-fg-subtle tabular">{count}</span>
      </Button>
      <Menu
        label={`阶段 ${index + 1} 操作`}
        trigger={(props) => (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={`阶段 ${index + 1} 操作`}
            {...props}
          >
            <MoreHorizontal />
          </Button>
        )}
        items={menuItems}
      />
    </div>
  );
}

export function PracticeStageOutline({
  stages,
  items,
  activeStageId,
  problemDragActive,
  onSelectStage,
  onAddStage,
  onRenameStage,
  onEditPrereqs,
  onReorderStage,
  onClearStage,
  onDeleteStage,
}: {
  stages: readonly PaperStage[];
  items: readonly PaperItem[];
  activeStageId: number;
  problemDragActive: boolean;
  onSelectStage: (stageId: number) => void;
  onAddStage: () => void;
  onRenameStage: (stageId: number) => void;
  onEditPrereqs: (stageId: number) => void;
  onReorderStage: (stageId: number, targetIndex: number) => void;
  onClearStage: (stageId: number) => void;
  onDeleteStage: (stageId: number) => void;
}): ReactElement {
  const dragIds = stages.map((stage) => stageDragId(stage.id));

  return (
    <aside aria-label="阶段大纲" className="flex h-full min-h-0 flex-col border-b border-line bg-surface-sunken lg:border-r lg:border-b-0">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <span className="text-xs font-semibold text-fg-muted tabular">{`阶段大纲 (${stages.length})`}</span>
        <Button type="button" variant="soft" size="sm" onClick={onAddStage}>
          <Plus />
          新建阶段
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1" viewportLayout="block" viewportClassName="[&>div]:w-full">
        <SortableContext items={dragIds} strategy={verticalListSortingStrategy}>
          <div className="flex flex-col gap-1 p-1.5">
            {stages.map((stage, index) => {
              const count = items.filter((item) => item.stageId === stage.id).length;
              const prereqText = stage.requireIds.length > 0
                ? `先修 ${stage.requireIds.map((rid) => stages.findIndex((entry) => entry.id === rid) + 1).join('、')}`
                : '';
              return (
                <StageOutlineRow
                  key={stage.id}
                  stage={stage}
                  index={index}
                  totalStages={stages.length}
                  count={count}
                  prereqText={prereqText}
                  active={stage.id === activeStageId}
                  problemDragActive={problemDragActive}
                  onSelect={() => onSelectStage(stage.id)}
                  onRename={() => onRenameStage(stage.id)}
                  onEditPrereqs={() => onEditPrereqs(stage.id)}
                  onMoveUp={() => onReorderStage(stage.id, index - 1)}
                  onMoveDown={() => onReorderStage(stage.id, index + 1)}
                  onClear={() => onClearStage(stage.id)}
                  onDelete={() => onDeleteStage(stage.id)}
                />
              );
            })}
          </div>
        </SortableContext>
      </ScrollArea>
      <div className="shrink-0 border-t border-line px-3 py-2 text-2xs text-fg-subtle">
        可以把中间或右侧的题目直接拖到左侧任意阶段。
      </div>
    </aside>
  );
}
