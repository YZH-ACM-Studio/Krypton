import { useEffect, useState, type ReactElement } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { SimpleSelect, type SimpleSelectOption } from '@/components/ui/select';
import type { PaperItem, PaperStage } from '../paper';
import { wouldCreateStageCycle } from '../practice-model';

export function PracticeStagePrereqDialog({
  open,
  onOpenChange,
  stage,
  stageIndex,
  stages,
  items,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stage: PaperStage | null;
  stageIndex: number;
  stages: readonly PaperStage[];
  items: readonly PaperItem[];
  onSave: (stageId: number, requireIds: number[]) => void;
}): ReactElement {
  const [chosen, setChosen] = useState<number[]>([]);

  useEffect(() => {
    if (open && stage) {
      setChosen(stage.requireIds.slice());
    }
  }, [open, stage]);

  const toggle = (id: number, checked: boolean) => {
    setChosen((current) => {
      if (checked) return current.includes(id) ? current : [...current, id];
      return current.filter((entry) => entry !== id);
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{stage ? `设置「阶段 ${stageIndex} · ${stage.title}」的先修阶段` : '设置先修阶段'}</DialogTitle>
          <DialogDescription>
            学生需完成所选全部先修阶段后才能进入本阶段；系统会自动阻止形成循环依赖。
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {stage && stages.length <= 1 ? (
            <p className="text-sm text-fg-muted">当前练习只有 1 个阶段，暂无可选先修阶段。</p>
          ) : stage ? (
            <div className="flex flex-col gap-2">
              {stages.map((candidate, index) => {
                if (candidate.id === stage.id) return null;
                const cycle = wouldCreateStageCycle(stage.id, candidate.id, stages);
                const checked = chosen.includes(candidate.id);
                const count = items.filter((item) => item.stageId === candidate.id).length;
                return (
                  <div
                    key={candidate.id}
                    className="flex flex-col gap-1 rounded-md border border-line px-3 py-2.5"
                  >
                    <Checkbox
                      size="sm"
                      checked={checked}
                      disabled={cycle}
                      label={`阶段 ${index + 1} · ${candidate.title}（${count} 题）`}
                      onCheckedChange={(on) => toggle(candidate.id, on)}
                    />
                    {cycle ? (
                      <span className="pl-6 text-xs text-danger-fg">选此项会造成先修循环依赖，已禁用</span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!stage}
            onClick={() => {
              if (!stage) return;
              onSave(stage.id, chosen);
              onOpenChange(false);
            }}
          >
            应用先修设置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PracticeDeleteStageDialog({
  open,
  onOpenChange,
  stage,
  stageIndex,
  stages,
  items,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stage: PaperStage | null;
  stageIndex: number;
  stages: readonly PaperStage[];
  items: readonly PaperItem[];
  onConfirm: (stageId: number, moveToStageId: number | null) => void;
}): ReactElement {
  const others = stage ? stages.filter((entry) => entry.id !== stage.id) : [];
  const stageCount = stage ? items.filter((item) => item.stageId === stage.id).length : 0;
  const [mode, setMode] = useState<'move' | 'drop'>('move');
  const [destId, setDestId] = useState<string>('');

  useEffect(() => {
    if (!open || !stage) return;
    setMode('move');
    const firstOther = stages.find((entry) => entry.id !== stage.id);
    setDestId(firstOther ? String(firstOther.id) : '');
  }, [open, stage, stages]);

  const destOptions: SimpleSelectOption[] = others.map((entry) => {
    const idx = stages.findIndex((item) => item.id === entry.id) + 1;
    const count = items.filter((item) => item.stageId === entry.id).length;
    return { value: String(entry.id), label: `阶段 ${idx} · ${entry.title}（当前 ${count} 题）` };
  });

  const isEmptyStage = stageCount === 0;
  const parsedDest = Number(destId);
  const canConfirm = stage !== null && stages.length > 1 && (isEmptyStage || mode === 'drop' || Number.isSafeInteger(parsedDest));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            {stage ? `删除阶段「阶段 ${stageIndex} · ${stage.title}」？` : '删除阶段'}
          </DialogTitle>
          <DialogDescription>
            {isEmptyStage
              ? '该阶段当前没有题目，删除后会同步清理指向它的先修引用。'
              : `该阶段内还有 ${stageCount} 道题，请决定这批题目的去向：`}
          </DialogDescription>
        </DialogHeader>
        {!isEmptyStage ? (
          <DialogBody>
            <RadioGroup className="gap-3">
              <div className="flex flex-col gap-2 rounded-md border border-line p-3">
                <RadioGroupItem
                  name="practice-delete-stage-mode"
                  value="move"
                  checked={mode === 'move'}
                  label={`把这 ${stageCount} 道题转移到另一个阶段后删除`}
                  onChange={() => setMode('move')}
                />
                {mode === 'move' ? (
                  <div className="pl-6">
                    <SimpleSelect
                      size="sm"
                      ariaLabel="目标阶段"
                      value={destId}
                      options={destOptions}
                      onValueChange={setDestId}
                    />
                  </div>
                ) : null}
              </div>
              <div className="rounded-md border border-line p-3">
                <RadioGroupItem
                  name="practice-delete-stage-mode"
                  value="drop"
                  checked={mode === 'drop'}
                  label={`连同这 ${stageCount} 道题一并移出本练习`}
                  description="题目本身仍保留在题库中，仅从本练习移除引用"
                  onChange={() => setMode('drop')}
                />
              </div>
            </RadioGroup>
          </DialogBody>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            disabled={!canConfirm}
            onClick={() => {
              if (!stage) return;
              const moveTarget = isEmptyStage ? null : mode === 'move' ? parsedDest : null;
              onConfirm(stage.id, moveTarget);
              onOpenChange(false);
            }}
          >
            确认删除
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
