import { paperLinkAt } from '@hydrooj/common';
import { MarkdownView } from '@/components/markdown-renderer';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { cn } from '@/lib/cn';

function ChoiceContent({ text }: { text: string }) {
  const className = 'min-w-0 flex-1 break-words';
  // Keep plain options such as C++ expressions literal. Image options use the question's sanitized renderer.
  for (const token of text.matchAll(/!\[|</g)) {
    if (paperLinkAt(text, token.index)?.image) return <MarkdownView className={className} content={text} />;
  }
  return <span className={className}>{text}</span>;
}

export function SingleChoiceRenderer({
  value,
  options,
  onChange,
  disabled,
  name,
}: {
  value: string | null;
  options: string[];
  onChange: (next: string) => void;
  disabled?: boolean;
  /** 同页多题时，每题使用独立的单选组名。 */
  name: string;
}) {
  return (
    <RadioGroup>
      {options.map((opt, i) => {
        const letter = String.fromCharCode(65 + i);
        const checked = value === letter;
        return (
          <RadioGroupItem
            key={letter}
            name={name}
            value={letter}
            checked={checked}
            disabled={disabled}
            onChange={() => onChange(letter)}
            wrapperClassName={cn(
              'w-full min-w-0 items-start gap-3 rounded-md border border-line p-3 text-sm',
              'transition-colors duration-(--dur-1) ease-(--ease-standard)',
              '[&>span:last-child]:min-w-0 [&>span:last-child]:flex-1',
              checked && 'border-brand bg-brand-soft',
              !checked && 'hover:bg-surface-hover',
            )}
            label={(
              <span className="flex min-w-0 gap-3">
                <span className="shrink-0 font-mono text-xs text-fg-subtle">{letter}.</span>
                <ChoiceContent text={opt} />
              </span>
            )}
          />
        );
      })}
    </RadioGroup>
  );
}

export function MultiChoiceRenderer({
  value,
  options,
  onChange,
  disabled,
}: {
  value: string[];
  options: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const set = new Set(value);
  return (
    <div className="flex flex-col gap-2">
      {options.map((opt, i) => {
        const letter = String.fromCharCode(65 + i);
        const checked = set.has(letter);
        return (
          <label
            key={letter}
            className={cn(
              'flex min-w-0 items-start gap-3 rounded-md border border-line p-3 text-sm text-fg',
              'transition-colors duration-(--dur-1) ease-(--ease-standard)',
              checked && 'border-brand bg-brand-soft',
              !checked && !disabled && 'hover:bg-surface-hover',
              disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer',
            )}
          >
            <Checkbox
              className="mt-0.5 shrink-0"
              checked={checked}
              disabled={disabled}
              onChange={(e) => {
                const next = new Set(set);
                if (e.target.checked) next.add(letter);
                else next.delete(letter);
                onChange(Array.from(next).sort());
              }}
            />
            <span className="shrink-0 font-mono text-xs text-fg-subtle">{letter}.</span>
            <ChoiceContent text={opt} />
          </label>
        );
      })}
    </div>
  );
}

export function BlankRenderer({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  return (
    <Input
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder="在此输入你的答案"
    />
  );
}

export function FillProgramRenderer({ value, onChange, disabled }: { value: string; onChange: (next: string) => void; disabled?: boolean }) {
  return (
    <Input
      value={value}
      onChange={(e) => onChange(e.target.value.replace(/[\r\n]/g, ''))}
      disabled={disabled}
      className="font-mono"
      placeholder="在此填入一行代码"
    />
  );
}
