import { SimpleSelect } from '@/components/ui/select';

const options = [
  { value: 'private', label: '私有' },
  { value: 'teacher', label: '允许组卷教师开放' },
  { value: 'public', label: '公开' },
];

interface TestCaseHintScopeProps {
  label: string;
  item: { hintPublic?: unknown; hintTeacher?: boolean };
  disabled?: boolean;
  onChange: (flags: { hintPublic: boolean; hintTeacher: boolean }) => void;
}

export function TestCaseHintScope({ label, item, disabled, onChange }: TestCaseHintScopeProps) {
  const scope = item.hintPublic === true ? 'public' : item.hintTeacher === true ? 'teacher' : 'private';
  return (
    <div className="col-span-full flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-xs text-fg-subtle">文字提示可见范围</span>
      <SimpleSelect
        size="sm"
        className="w-44 max-w-full"
        ariaLabel={label}
        disabled={disabled}
        options={options}
        value={scope}
        onValueChange={(value) => onChange({ hintPublic: value === 'public', hintTeacher: value === 'teacher' })}
      />
      {scope === 'teacher' ? (
        <span className="text-xs text-fg-subtle">仅在组卷教师开启提示且允许查看评测详情时显示。</span>
      ) : null}
    </div>
  );
}
