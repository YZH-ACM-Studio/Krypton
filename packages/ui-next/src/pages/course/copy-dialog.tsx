import { Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/display';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { CourseMindmapBindingState, CourseMindmapCopyMode } from './types';

interface CopyModeOption {
  value: CourseMindmapCopyMode;
  label: string;
  description: string;
}

export function defaultMindmapCopyMode(bindingState: CourseMindmapBindingState): CourseMindmapCopyMode {
  if (bindingState === 'public_readonly') return 'keep_public';
  if (bindingState === 'teacher_owned') return 'reuse_own';
  return 'none';
}

function optionsForState(bindingState: CourseMindmapBindingState, mapTitle?: string): CopyModeOption[] {
  const name = mapTitle ? `「${mapTitle}」` : '当前导图';
  if (bindingState === 'public_readonly') {
    return [
      {
        value: 'keep_public',
        label: '保持绑定同一公共导图',
        description: `新课程继续只读关联公共导图${name}，完整保留章节的知识点映射关系。`,
      },
      {
        value: 'none',
        label: '不复制导图绑定',
        description: '新课程不绑定知识导图，并自动剥离新课程章节上的旧知识点来源标记。',
      },
    ];
  }
  if (bindingState === 'teacher_owned') {
    return [
      {
        value: 'reuse_own',
        label: '共用我的当前教师导图',
        description: `新课程与原课程共同绑定${name}，适合同课跨学期复用（删除任一课程不会删除导图）。`,
      },
      {
        value: 'clone_own',
        label: '克隆一份新的教师导图',
        description: '深拷贝一份独立的个人教师导图副本，并自动重映射新课程章节的知识点关联。',
      },
      {
        value: 'none',
        label: '不复制导图绑定',
        description: '新课程不绑定知识导图，并自动剥离新课程章节上的旧知识点来源标记。',
      },
    ];
  }
  return [
    {
      value: 'none',
      label: '不复制导图绑定',
      description: '新课程不绑定知识导图，并自动剥离章节上的旧知识点来源标记。',
    },
  ];
}

export interface CourseCopyDialogProps {
  open: boolean;
  courseTitle: string;
  bindingState: CourseMindmapBindingState;
  mindmapTitle?: string;
  submitting: boolean;
  error?: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (mindmapCopyMode: CourseMindmapCopyMode) => Promise<void> | void;
}

export function CourseCopyDialog({
  open,
  courseTitle,
  bindingState,
  mindmapTitle,
  submitting,
  error,
  onOpenChange,
  onConfirm,
}: CourseCopyDialogProps) {
  const [mode, setMode] = useState<CourseMindmapCopyMode>(() => defaultMindmapCopyMode(bindingState));

  useEffect(() => {
    if (open) setMode(defaultMindmapCopyMode(bindingState));
  }, [bindingState, open]);

  const options = optionsForState(bindingState, mindmapTitle);

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent size="md" onClose={submitting ? undefined : () => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>复制课程「{courseTitle}」</DialogTitle>
          <DialogDescription>
            将复制课程的章节、讲义、题目与视频文件（不复制学生观看记录、成绩与报名）。请选择新课程的知识导图策略。
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          {bindingState === 'teacher_readonly_other' ? (
            <Alert tone="info">
              原课程绑定了其他教师的个人导图{mindmapTitle ? `「${mindmapTitle}」` : ''}。跨教师复制课程将自动剥离导图绑定与章节知识点来源，避免越权复用他人私有导图。
            </Alert>
          ) : (
            <div className="flex flex-col gap-2">
              <span id="course-copy-mindmap-mode-label" className="text-sm font-medium text-fg">
                知识导图复制方式
              </span>
              <RadioGroup aria-labelledby="course-copy-mindmap-mode-label">
                {options.map((option) => {
                  const checked = mode === option.value;
                  return (
                    <RadioGroupItem
                      key={option.value}
                      id={`course-copy-mode-${option.value}`}
                      name="course-copy-mindmap-mode"
                      value={option.value}
                      checked={checked}
                      disabled={submitting}
                      onChange={() => setMode(option.value)}
                      label={<span className="font-medium">{option.label}</span>}
                      description={<span>{option.description}</span>}
                      wrapperClassName={
                        checked
                          ? 'w-full rounded-md border border-brand bg-brand-soft p-2.5 transition-colors'
                          : 'w-full rounded-md border border-line bg-surface p-2.5 transition-colors hover:bg-surface-hover'
                      }
                    />
                  );
                })}
              </RadioGroup>
            </div>
          )}
          {error ? <Alert tone="danger">{error}</Alert> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" variant="primary" disabled={submitting} onClick={() => void onConfirm(mode)}>
            {submitting ? <Spinner /> : <Copy />} 确认复制
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
