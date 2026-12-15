/**
 * Non-blocking self-check status badge and 4-factor stale warning notice.
 */

import { AlertTriangle, CheckCircle2, CircleDashed, Clock, Loader2, XCircle } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { SimpleTooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/cn';
import type {
  ProblemSelfCheckSummaryView,
  SelfCheckOverallStatus,
  SelfCheckSamplesState,
  SelfCheckTestdataState,
} from '@/lib/problem-self-check';

interface StatusPresentation {
  label: string;
  compactLabel: string;
  tone: BadgeTone;
}

const STATUS_META: Record<SelfCheckOverallStatus, StatusPresentation> = {
  not_run: { label: '未自检', compactLabel: '未检', tone: 'neutral' },
  running: { label: '自检中', compactLabel: '自检中', tone: 'info' },
  passed: { label: '自检通过', compactLabel: '通过', tone: 'success' },
  failed: { label: '自检未通过', compactLabel: '未通过', tone: 'danger' },
  stale: { label: '自检已过期', compactLabel: '已过期', tone: 'warning' },
  incomplete: { label: '自检不完整', compactLabel: '不完整', tone: 'warning' },
};

const TESTDATA_STATE_LABELS: Record<SelfCheckTestdataState, string> = {
  missing: '未配置测试数据',
  skipped: '未运行',
  running: '评测中',
  passed: '通过',
  failed: '未通过',
};

const SAMPLES_STATE_LABELS: Record<SelfCheckSamplesState, string> = {
  no_samples: '未配置样例',
  skipped: '未运行',
  running: '评测中',
  passed: '通过',
  failed: '未通过',
  manual_review: '自定义判题器 · 待人工核对',
};

export function selfCheckStatusMeta(status: SelfCheckOverallStatus): StatusPresentation {
  return STATUS_META[status];
}

export function testdataStateLabel(state: SelfCheckTestdataState | undefined): string {
  return state ? TESTDATA_STATE_LABELS[state] : '未运行';
}

export function samplesStateLabel(state: SelfCheckSamplesState | undefined): string {
  return state ? SAMPLES_STATE_LABELS[state] : '未运行';
}

export function formatSelfCheckTooltip(summary: ProblemSelfCheckSummaryView): string {
  const parts: string[] = [STATUS_META[summary.status].label];
  if (summary.status === 'stale' && summary.staleReasons.length > 0) {
    parts.push(`以下项在上次自检后发生变更：${summary.staleReasons.join('、')}`);
  } else if (summary.staleReasons.length > 0) {
    parts.push(`变更项：${summary.staleReasons.join('、')}`);
  }
  if (summary.testdataState) {
    parts.push(`测试数据：${testdataStateLabel(summary.testdataState)}`);
  }
  if (summary.samplesState) {
    parts.push(`样例：${samplesStateLabel(summary.samplesState)}`);
  }
  if (summary.checkerMode === 'custom' && summary.samplesState !== 'manual_review') {
    parts.push('判题器：自定义判题器');
  }
  if (summary.lastRunByName) {
    parts.push(`最近执行：${summary.lastRunByName}`);
  }
  return parts.join(' · ');
}

function StatusIcon({ status, className }: { status: SelfCheckOverallStatus; className?: string }) {
  switch (status) {
    case 'passed':
      return <CheckCircle2 className={className} aria-hidden="true" />;
    case 'failed':
      return <XCircle className={className} aria-hidden="true" />;
    case 'running':
      return <Loader2 className={cn(className, 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />;
    case 'stale':
      return <Clock className={className} aria-hidden="true" />;
    case 'incomplete':
      return <AlertTriangle className={className} aria-hidden="true" />;
    default:
      return <CircleDashed className={className} aria-hidden="true" />;
  }
}

export function ProblemSelfCheckBadge({
  summary,
  compact = false,
  prefix,
  showStaleInline = false,
  className,
}: {
  summary: ProblemSelfCheckSummaryView | null | undefined;
  compact?: boolean;
  prefix?: string;
  showStaleInline?: boolean;
  className?: string;
}) {
  if (!summary) return null;
  const meta = STATUS_META[summary.status];
  const tooltipText = formatSelfCheckTooltip(summary);
  const label = compact ? meta.compactLabel : meta.label;
  const displayLabel = prefix ? `${prefix} · ${label}` : label;

  const badge = (
    <Badge
      tone={meta.tone}
      size={compact ? 'sm' : 'md'}
      data-self-check-status={summary.status}
      title={tooltipText}
      className={cn('gap-1', className)}
    >
      <StatusIcon status={summary.status} className={compact ? 'size-3 shrink-0' : 'size-3.5 shrink-0'} />
      <span>{displayLabel}</span>
    </Badge>
  );

  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
      <SimpleTooltip content={tooltipText}>{badge}</SimpleTooltip>
      {showStaleInline && summary.status === 'stale' && summary.staleReasons.length > 0 ? (
        <span className="text-xs text-warning-fg">变更：{summary.staleReasons.join('、')}</span>
      ) : null}
    </span>
  );
}

export function ProblemSelfCheckStaleAlert({
  summary,
  className,
}: {
  summary: ProblemSelfCheckSummaryView | null | undefined;
  className?: string;
}) {
  if (!summary || summary.status !== 'stale' || summary.staleReasons.length === 0) return null;
  return (
    <Alert tone="warning" title="自检结果已过期，建议重新运行自检" className={className}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span>上次自检后以下配置或内容已变更：</span>
        {summary.staleReasons.map((reason) => (
          <Badge key={reason} tone="warning" variant="outline" size="sm">
            {reason}
          </Badge>
        ))}
      </div>
    </Alert>
  );
}
