import { ArrowLeft, Code2, FileArchive, FileText, FlaskConical, FolderInput, Send, Settings2, ShieldCheck } from 'lucide-react';
import { type ReactNode, useMemo } from 'react';
import { SendProblemToCph } from '@/components/competitive-companion-bridge';
import { ProblemSelfCheckBadge } from '@/components/problem-self-check-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import type { ProblemSelfCheckSummaryView } from '@/lib/problem-self-check';

export type ProblemEditorWorkspacePage = 'edit' | 'collaboration' | 'config' | 'files' | 'self-check';
export type ProblemEditorFileSection = 'testdata' | 'additional';

interface WorkspaceItem {
  key: string;
  label: string;
  description: string;
  href: string;
  icon: typeof FileText;
  disabled?: boolean;
  disabledReason?: string;
  badge?: ReactNode;
}

export function ProblemEditorWorkspace({
  page,
  problemUrl,
  title,
  pid,
  isCreate = false,
  fileSection = 'testdata',
  editEnabled = true,
  dataEnabled = true,
  configEnabled,
  dataReadOnly = false,
  additionalFilesEnabled,
  selfCheckEnabled = false,
  selfCheckSummary,
  collaborationEnabled = true,
  canSubmit = false,
  status,
  actions,
  children,
}: {
  page: ProblemEditorWorkspacePage;
  problemUrl: string;
  title: string;
  pid: string;
  isCreate?: boolean;
  fileSection?: ProblemEditorFileSection;
  editEnabled?: boolean;
  dataEnabled?: boolean;
  configEnabled?: boolean;
  dataReadOnly?: boolean;
  additionalFilesEnabled?: boolean;
  selfCheckEnabled?: boolean;
  selfCheckSummary?: ProblemSelfCheckSummaryView | null;
  collaborationEnabled?: boolean;
  canSubmit?: boolean;
  status?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const canOpenAdditional = additionalFilesEnabled ?? (dataEnabled || editEnabled);
  const effectiveConfigEnabled = configEnabled ?? dataEnabled;
  const items = useMemo<WorkspaceItem[]>(() => {
    const editUrl = isCreate ? (typeof window === 'undefined' ? domainPath('/problem/create/programming') : window.location.pathname) : `${problemUrl}/edit`;
    const createDisabledReason = '创建题目后可用';
    return [
      {
        key: 'edit',
        label: '题目内容',
        description: '标题、题号、标签、来源与题面',
        href: editUrl,
        icon: FileText,
        disabled: !editEnabled,
        disabledReason: '当前角色没有题面或标签权限',
      },
      {
        key: 'config',
        label: '评测配置',
        description: dataReadOnly ? '只读查看语言、时空限制、用例与子任务' : '语言、时空限制、用例与子任务',
        href: `${problemUrl}/config`,
        icon: Settings2,
        disabled: isCreate || !effectiveConfigEnabled,
        disabledReason: isCreate
          ? createDisabledReason
          : dataEnabled && !effectiveConfigEnabled
            ? '当前题型请在题目编辑页修改配置'
            : '当前角色没有评测数据权限',
        badge: !isCreate && dataReadOnly ? <Badge tone="neutral" variant="soft" size="sm">只读</Badge> : null,
      },
      {
        key: 'testdata',
        label: '测试数据',
        description: dataReadOnly ? '只读查看与下载输入输出文件' : '输入、输出、生成器与标程',
        href: `${problemUrl}/files?section=testdata`,
        icon: FolderInput,
        disabled: isCreate || !dataEnabled,
        disabledReason: isCreate ? createDisabledReason : '当前角色没有评测数据权限',
        badge: !isCreate && dataReadOnly ? <Badge tone="neutral" variant="soft" size="sm">只读</Badge> : null,
      },
      {
        key: 'self-check',
        label: '标程与自检',
        description: '维护标程、校验测试点与样例',
        href: `${problemUrl}/self-check`,
        icon: FlaskConical,
        disabled: isCreate || !selfCheckEnabled,
        disabledReason: isCreate ? createDisabledReason : '当前角色没有标程与自检权限',
        badge:
          !isCreate && selfCheckEnabled && selfCheckSummary ? (
            <ProblemSelfCheckBadge summary={selfCheckSummary} compact />
          ) : null,
      },
      {
        key: 'additional',
        label: '附加文件',
        description: '题面图片与选手可下载文件',
        href: `${problemUrl}/files?section=additional`,
        icon: FileArchive,
        disabled: isCreate || !canOpenAdditional,
        disabledReason: isCreate ? createDisabledReason : '当前角色没有附加文件权限',
      },
      {
        key: 'collaboration',
        label: '权限与协作',
        description: '协作者、原子能力、贡献待办与审核发布',
        href: `${editUrl}?section=collaboration`,
        icon: ShieldCheck,
        disabled: isCreate || !collaborationEnabled,
        disabledReason: isCreate ? createDisabledReason : '当前角色无协作管理权限',
      },
    ];
  }, [canOpenAdditional, collaborationEnabled, dataEnabled, dataReadOnly, editEnabled, effectiveConfigEnabled, isCreate, problemUrl, selfCheckEnabled, selfCheckSummary]);

  const activeKey = page === 'config' ? 'config' : page === 'files' ? fileSection : page;

  const renderItem = (item: WorkspaceItem, compact: boolean) => {
    const active = item.key === activeKey;
    const className = cn(
      'group flex min-h-12 items-center gap-3 rounded-md text-sm outline-none',
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
      compact ? 'shrink-0 px-3' : 'px-3 py-2.5',
      active ? 'bg-surface text-fg shadow-sm' : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
      item.disabled && 'cursor-not-allowed opacity-45 hover:bg-transparent hover:text-fg-muted',
    );
    const content = (
      <>
        <item.icon className="size-4 shrink-0" aria-hidden="true" />
        <span className={compact ? 'inline-flex items-center gap-1.5 font-medium' : 'min-w-0 flex-1'}>
          <span className={compact ? 'inline-flex items-center gap-1.5 font-medium' : 'flex min-w-0 items-center justify-between gap-1.5 font-medium'}>
            <span className="min-w-0 truncate">{item.label}</span>
            {item.badge}
          </span>
          {!compact ? <span className="mt-0.5 block text-2xs text-fg-subtle">{item.description}</span> : null}
        </span>
      </>
    );
    return item.disabled ? (
      <span
        key={item.key}
        aria-disabled="true"
        aria-label={`${item.label}，${item.disabledReason}`}
        title={item.disabledReason}
        className={className}
      >
        {content}
      </span>
    ) : (
      <a key={item.key} href={item.href} aria-current={active ? 'step' : undefined} className={className}>
        {content}
      </a>
    );
  };

  return (
    <section className="w-full min-w-0 space-y-5 pb-10">
      <header className="border-b border-line pb-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0 space-y-1">
            {isCreate ? (
              <a href={domainPath('/problem/create')} className="mb-2 inline-flex items-center gap-1.5 text-xs text-fg-subtle hover:text-fg">
                <ArrowLeft className="size-3.5 shrink-0" />
                选择其他题型
              </a>
            ) : null}
            <p className="text-xs font-medium text-fg-subtle">编程题工作区 · {pid || '新题'}</p>
            <h2 className="text-lg font-semibold">{title || '新建编程题'}</h2>
            <p className="max-w-prose text-sm text-fg-muted">题目内容、评测、文件与协作分别使用现有功能页面；题型固定为编程题。</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {status}
            {!isCreate ? <SendProblemToCph href={problemUrl} compact /> : null}
            {!isCreate && canSubmit ? (
              <>
                <Button asChild size="sm" variant="secondary">
                  <a href={`${problemUrl}?ide=1`}>
                    <Code2 />
                    IDE
                  </a>
                </Button>
                <Button asChild size="sm" variant="secondary">
                  <a href={`${problemUrl}/submit`}>
                    <Send />
                    提交
                  </a>
                </Button>
              </>
            ) : null}
            {actions}
          </div>
        </div>
      </header>

      <nav aria-label="编程题编辑步骤" className="-mx-1 overflow-x-auto px-1 pb-1 lg:hidden">
        <div className="inline-flex min-w-max items-center gap-1 rounded-lg bg-surface-sunken p-1">{items.map((item) => renderItem(item, true))}</div>
      </nav>

      {isCreate ? (
        <p role="status" className="rounded-lg bg-surface-sunken px-4 py-3 text-sm text-fg-muted">
          先创建题目；取得真实题号后，评测配置、文件与协作功能会在完整工作区开放。
        </p>
      ) : null}

      <div className="grid min-w-0 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <aside className="hidden lg:block">
          <nav aria-label="编程题编辑步骤" className="sticky top-2 space-y-1 rounded-lg bg-surface-sunken p-2">
            {items.map((item) => renderItem(item, false))}
          </nav>
        </aside>
        <main id="problem-editor-content" className="min-w-0">
          {children}
        </main>
      </div>
    </section>
  );
}
