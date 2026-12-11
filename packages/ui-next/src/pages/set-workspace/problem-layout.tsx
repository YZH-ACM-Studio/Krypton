import { ChevronLeft, ChevronRight, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import { MarkdownView, type ContentValue } from '@/components/markdown-renderer';
import { ProgrammingStatementView, type ProgrammingStatementViewData } from '@/components/programming-statement';
import { ResizableSplit } from '@/components/resizable-split';
import { Button } from '@/components/ui/button';
import type { WorkspaceProblem } from './model';

export function WorkspaceAttachments({ files }: { files: WorkspaceProblem['attachments'] }) {
  if (!files?.length) return null;
  return <ul aria-label="题目附件" className="mt-3 space-y-1">
    {files.map(({ name, href }) => <li key={name}><a className="text-brand underline" href={href}>{name}</a></li>)}
  </ul>;
}

interface LimitPair { time: string | null; memory: string | null }

function limitText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function firstLimit(source: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const text = limitText(source[key]);
    if (text) return text;
  }
  return null;
}

export function resolvedLimits(config: Record<string, unknown>, statement: unknown): LimitPair {
  const limits = statement && typeof statement === 'object' && 'limits' in statement ? statement.limits : null;
  const view = limits && typeof limits === 'object' ? limits : null;
  return {
    time: firstLimit(config, ['time', 'timeMax', 'timeMin']) ?? (view && 'time' in view ? limitText(view.time) : null),
    memory: firstLimit(config, ['memory', 'memoryMax', 'memoryMin']) ?? (view && 'memory' in view ? limitText(view.memory) : null),
  };
}

function StepControl({ label, href }: { label: string; href: string | null }) {
  const icon = label === '上一题' ? <ChevronLeft /> : <ChevronRight />;
  if (!href) {
    return (
      <Button type="button" variant="secondary" size="sm" iconOnly disabled aria-label={label}>
        {icon}
      </Button>
    );
  }
  return (
    <Button asChild variant="secondary" size="sm" iconOnly>
      <a href={href} aria-label={label}>{icon}</a>
    </Button>
  );
}

function LimitsLine({ time, memory }: LimitPair) {
  const parts = [time, memory].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return <p className="font-mono text-sm tabular text-fg">{parts.join(' · ')}</p>;
}

function WorkspaceStatementImpl({
  content,
  statement,
  preferred,
  limits,
  onOpenSample,
}: {
  content: ContentValue;
  statement?: ProgrammingStatementViewData | null;
  preferred?: string;
  limits: LimitPair;
  onOpenSample?: (sampleId: number) => void;
}) {
  const line = limits.time || limits.memory ? <LimitsLine time={limits.time} memory={limits.memory} /> : null;
  if (statement) {
    return <ProgrammingStatementView statement={statement} preferredLang={preferred} limits={line} onOpenSample={onOpenSample} />;
  }
  return (
    <>
      <MarkdownView content={content} preferredLang={preferred} />
      {line ? (
        <section className="min-w-0 space-y-3">
          <h2 className="text-lg font-semibold">时空限制</h2>
          {line}
        </section>
      ) : null}
    </>
  );
}

export const WorkspaceStatement = memo(WorkspaceStatementImpl);

interface WorkspaceProblemLayoutProps {
  label: string;
  title: string;
  meta?: ReactNode;
  previous: string | null;
  next: string | null;
  columnCollapsed: boolean;
  toggleColumn: () => void;
  statement: ReactNode;
  editor?: ReactNode;
}

export function WorkspaceProblemLayout({
  label, title, meta, previous, next, columnCollapsed, toggleColumn, statement, editor,
}: WorkspaceProblemLayoutProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      <header className="sticky top-0 z-10 flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-2">
        <Button type="button" variant="ghost" size="sm" iconOnly aria-label="收起或展开题目总览" aria-pressed={columnCollapsed} onClick={toggleColumn}>
          {columnCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </Button>
        <span className="font-mono text-sm font-semibold">{label}</span>
        <h2 className="min-w-0 truncate text-md font-semibold">{title}</h2>
        {meta}
        <span className="ml-auto flex items-center gap-1">
          <StepControl label="上一题" href={previous} />
          <StepControl label="下一题" href={next} />
        </span>
      </header>
      {editor ? <ResizableSplit defaultLeftPercent={44} handleLabel="调整题面和编辑器的宽度" left={statement} right={editor} /> : statement}
    </div>
  );
}
