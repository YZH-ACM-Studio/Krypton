import { SimpleSelect, type SimpleSelectOption } from '@/components/ui/select';
import { canEditPaperHint, type PaperItem } from '../paper';
import type { ComposeAction } from './draft';

const HINT_OPTIONS: SimpleSelectOption[] = [
  { value: 'inherit', label: '跟随题库', hint: '只显示已公开提示' },
  { value: 'on', label: '开启', hint: '也显示出题人允许老师开放的提示' },
  { value: 'off', label: '关闭', hint: '本卷隐藏所有测试点文字提示' },
];

export function PaperHintSelect({ item, locked, dispatch }: {
  item: PaperItem;
  locked: boolean;
  dispatch: (action: ComposeAction) => void;
}) {
  if (!canEditPaperHint(item)) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">
      测试点提示
      <SimpleSelect
        ariaLabel={`${item.pid} 测试点提示`}
        size="sm"
        className="w-28"
        disabled={locked || item.excluded}
        value={item.hintOverride ?? 'inherit'}
        options={HINT_OPTIONS}
        onValueChange={(value) => {
          if (value !== 'inherit' && value !== 'on' && value !== 'off') throw new TypeError('paper_hint_invalid');
          dispatch({ type: 'setPaperHint', docId: item.docId, mode: value === 'inherit' ? undefined : value });
        }}
      />
    </span>
  );
}
