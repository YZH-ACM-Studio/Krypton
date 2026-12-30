/**
 * Exam /contest/:tid/management workspace and shared exam chrome.
 * ACM stays on ContestManagePage / ContestManagementChrome.
 */
import { isRecord, teachComposePath } from '@hydrooj/common';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ClipboardCheck,
  Download,
  ExternalLink,
  FolderOpen,
  LayoutDashboard,
  MessageSquare,
  Printer,
  Send,
  Settings,
  ShieldCheck,
  Trash2,
  Trophy,
  Upload,
  Users,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Panel } from '@/components/ui/panel';
import { confirmFormSubmit } from '@/components/ui/dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { examContestId, isExamRule, readContestId } from '@/lib/contest-exam-display';
import { domainPath } from '@/lib/domain-path';
import { replaceRouteTokens } from '@/lib/format';
import { isSystemAdmin } from '@/lib/perms';
import { ContestExamScoreBatch, readLegacyScoreVersion, type ExamScorePdictRow } from './contest-exam-score-batch';

export { examContestId, isExamRule };

export type ExamManageSection = 'overview' | 'edit' | 'users' | 'clarification' | 'balloon' | 'print';

export interface ExamManageTdoc {
  docId?: string;
  _id?: string;
  title?: string;
  rule?: string;
  owner?: number;
  allowPrint?: boolean;
}

interface ExamManageFile {
  name: string;
  size?: number;
}

interface ExamManageData {
  legacyPaperVersion?: string;
  tdoc: ExamManageTdoc & {
    pids: number[];
    score?: Record<string, number>;
    configured?: boolean;
  };
  files: ExamManageFile[];
  privateFiles: ExamManageFile[];
  pdict: Record<string, ExamScorePdictRow>;
}

function readOwner(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function examContestUrl(detailTemplate: string, tdoc: ExamManageTdoc) {
  const tid = examContestId(tdoc);
  return tid ? replaceRouteTokens(detailTemplate, { TID: tid }) : '';
}

function formatSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function readPids(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((pid): pid is number => typeof pid === 'number' && Number.isInteger(pid));
}

function readFiles(value: unknown): ExamManageFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((file) => {
    if (!isRecord(file) || typeof file.name !== 'string' || !file.name) return [];
    const size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : undefined;
    return [{ name: file.name, ...(size === undefined ? {} : { size }) }];
  });
}

function readPdict(value: unknown): Record<string, ExamScorePdictRow> {
  if (!isRecord(value)) return {};
  const out: Record<string, ExamScorePdictRow> = {};
  for (const [key, row] of Object.entries(value)) {
    if (!isRecord(row)) continue;
    out[key] = { problemKind: row.problemKind, title: row.title, pid: row.pid };
  }
  return out;
}

function readScoreMap(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, score] of Object.entries(value)) {
    if (typeof score === 'number' && Number.isInteger(score) && score >= 1) out[key] = score;
  }
  return Object.keys(out).length ? out : undefined;
}

export function readExamManageData(raw: unknown): ExamManageData {
  const page = isRecord(raw) ? raw : {};
  const tdocRaw = isRecord(page.tdoc) ? page.tdoc : {};
  const pids = readPids(tdocRaw.pids);
  return {
    legacyPaperVersion: readLegacyScoreVersion(page.legacyPaperVersion),
    tdoc: {
      docId: readContestId(tdocRaw.docId),
      _id: readContestId(tdocRaw._id),
      title: typeof tdocRaw.title === 'string' && tdocRaw.title ? tdocRaw.title : '考试',
      rule: typeof tdocRaw.rule === 'string' ? tdocRaw.rule : 'exam',
      owner: readOwner(tdocRaw.owner),
      allowPrint: tdocRaw.allowPrint === true,
      pids,
      score: readScoreMap(tdocRaw.score),
      ...(tdocRaw.setConfig ? { configured: true } : {}),
    },
    files: readFiles(page.files),
    privateFiles: readFiles(page.privateFiles),
    pdict: readPdict(page.pdict),
  };
}

type ExamNavKey = ExamManageSection | 'scoreboard' | 'records' | 'code' | 'grading';

interface ExamNavItem {
  key: ExamNavKey;
  label: string;
  href: string;
  icon: typeof LayoutDashboard;
  show?: boolean;
}

function examManagementItems(tdoc: ExamManageTdoc, contestUrl: string, canGradeSubjective: boolean): ExamNavItem[] {
  const tid = examContestId(tdoc);
  const items: ExamNavItem[] = [
    { key: 'overview', label: '概览', href: `${contestUrl}/management`, icon: LayoutDashboard },
    { key: 'edit', label: '编辑考试', href: `${contestUrl}/edit`, icon: Settings },
    { key: 'users', label: '考生名单', href: `${contestUrl}/user`, icon: Users },
    { key: 'clarification', label: '答疑', href: `${contestUrl}/clarification`, icon: MessageSquare },
    {
      key: 'grading',
      label: '主观题阅卷',
      href: domainPath(`/manage/grading/${encodeURIComponent(tid)}`),
      icon: ClipboardCheck,
      show: canGradeSubjective,
    },
    { key: 'print', label: '打印服务', href: `${contestUrl}/print`, icon: Printer, show: !!tdoc.allowPrint },
    { key: 'scoreboard', label: '排行榜', href: `${contestUrl}/scoreboard`, icon: Trophy },
    { key: 'records', label: '全部提交', href: domainPath(`/record?tid=${encodeURIComponent(tid)}`), icon: Send },
    { key: 'code', label: '导出代码', href: `${contestUrl}/code`, icon: Download },
  ];
  return items.filter((item) => item.show !== false);
}

const NARROW_NAV_QUERY = '(max-width: 767px)';

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(NARROW_NAV_QUERY).matches
  ));
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(NARROW_NAV_QUERY);
    const sync = () => setNarrow(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return narrow;
}

export function ExamManagementChrome({
  tdoc,
  active,
  children,
}: {
  tdoc: ExamManageTdoc;
  active: ExamManageSection;
  children: ReactNode;
}) {
  const bs = useBootstrap();
  const narrow = useNarrowViewport();
  const tid = examContestId(tdoc);
  if (!tid) return <>{children}</>;
  const contestUrl = examContestUrl(bs.urls.contestDetail, tdoc);
  const canGradeSubjective = tdoc.owner === bs.user.id || isSystemAdmin(bs.user.priv);
  const items = examManagementItems(tdoc, contestUrl, canGradeSubjective);
  return (
    <div className="min-w-0 space-y-5">
      <nav
        aria-hidden={narrow ? undefined : true}
        aria-label={narrow ? '考试管理' : undefined}
        className="-mx-1 overflow-x-auto px-1 pb-1 md:hidden"
      >
        <div className="inline-flex min-w-max items-center gap-1 rounded-lg bg-surface-active p-1">
          {items.map((item) => {
            const Icon = item.icon;
            const current = item.key === active;
            return (
              <a
                key={item.key}
                href={item.href}
                tabIndex={narrow ? undefined : -1}
                className={cn(
                  'inline-flex min-h-10 shrink-0 items-center gap-2 rounded-md px-3 text-sm font-medium',
                  'transition-[color,background-color,box-shadow] duration-(--dur-2) ease-(--ease-out) motion-reduce:transition-none',
                  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                  current
                    ? 'bg-surface text-fg shadow-sm ring-1 ring-line'
                    : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
                )}
              >
                <Icon className="size-4 shrink-0" />
                {item.label}
              </a>
            );
          })}
        </div>
      </nav>
      <div className="grid min-w-0 gap-5 md:grid-cols-[15rem_minmax(0,1fr)]">
        <aside className="hidden space-y-3 md:block">
          <div className="rounded-lg border border-line bg-surface p-3">
            <a href={contestUrl} className="group block rounded-lg px-2 py-2 hover:bg-surface-hover">
              <p className="line-clamp-2 min-w-0 text-sm font-medium group-hover:text-brand-fg">{tdoc.title || '考试'}</p>
              <p className="mt-1 text-xs text-fg-subtle">返回考试详情</p>
            </a>
            <div className="my-2 h-px bg-line" />
            <nav className="space-y-1" aria-label="考试管理">
              {items.map((item) => {
                const Icon = item.icon;
                const current = item.key === active;
                return (
                  <a
                    key={item.key}
                    href={item.href}
                    aria-current={current ? 'page' : undefined}
                    className={cn(
                      'flex items-center gap-2 rounded-md px-2.5 py-2 text-sm transition-colors duration-(--dur-1)',
                      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                      current ? 'bg-brand-soft text-brand-fg' : 'text-fg-muted hover:bg-surface-hover hover:text-fg',
                    )}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {!['overview', 'edit', 'users', 'clarification', 'print'].includes(String(item.key)) ? (
                      <ExternalLink className="size-3 shrink-0 text-fg-subtle" />
                    ) : null}
                  </a>
                );
              })}
            </nav>
          </div>
        </aside>
        <main className="min-w-0">{children}</main>
      </div>
    </div>
  );
}

export function ExamContestManagePage({ seat }: { seat?: ReactNode }) {
  const bs = useBootstrap();
  const data = readExamManageData(bs.page.data);
  const { tdoc } = data;
  const contestUrl = examContestUrl(bs.urls.contestDetail, tdoc);
  const [selectedPublic, setSelectedPublic] = useState<Set<string>>(new Set());
  const [selectedPrivate, setSelectedPrivate] = useState<Set<string>>(new Set());

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button asChild variant="ghost" iconOnly>
          <a href={contestUrl || bs.urls.contests} aria-label="返回考试详情">
            <ArrowLeft />
          </a>
        </Button>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate text-lg font-semibold">考试管理</h2>
            <Badge variant="outline" tone="neutral">考试</Badge>
          </div>
          <p className="truncate text-sm text-fg-muted">{tdoc.title}</p>
        </div>
      </div>

      <ExamManagementChrome tdoc={tdoc} active="overview">
        <div className="space-y-6">
          <p className="text-sm text-fg-muted">
            机房座位、卷面分值和考生材料。排行、全部提交和代码从侧栏进入。
          </p>
          {seat}
          {tdoc.configured ? <Button asChild variant="secondary"><a href={domainPath(teachComposePath('exam', examContestId(tdoc)))}>编辑试卷与配分</a></Button>
            : <ContestExamScoreBatch pids={tdoc.pids} pdict={data.pdict} scores={tdoc.score} legacyPaperVersion={data.legacyPaperVersion} />}
          <div className="space-y-3">
            <div>
              <h2 className="text-lg font-semibold">考试材料</h2>
              <p className="mt-1 text-sm text-fg-muted">公开附件考生可见。私有材料只给管理员。</p>
            </div>
            <div className="grid gap-4 xl:grid-cols-2">
              <ExamFileCard
                title="公开文件"
                description="考生说明、公式或开考须知。"
                icon={FolderOpen}
                fileList={data.files}
                type="public"
                contestUrl={contestUrl}
                selected={selectedPublic}
                setSelected={setSelectedPublic}
              />
              <ExamFileCard
                title="私有材料"
                description="仅管理员可见，不会发给考生。"
                icon={ShieldCheck}
                fileList={data.privateFiles}
                type="private"
                contestUrl={contestUrl}
                selected={selectedPrivate}
                setSelected={setSelectedPrivate}
              />
            </div>
          </div>
        </div>
      </ExamManagementChrome>
    </div>
  );
}

function ExamFileCard({
  title,
  description,
  icon: Icon,
  fileList,
  type,
  contestUrl,
  selected,
  setSelected,
}: {
  title: string;
  description: string;
  icon: typeof FolderOpen;
  fileList: ExamManageFile[];
  type: 'public' | 'private';
  contestUrl: string;
  selected: Set<string>;
  setSelected: (next: Set<string>) => void;
}) {
  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelected(next);
  };

  return (
    <Panel
      flush
      description={description}
      title={(
        <span className="inline-flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0" />
          {title}
          <span className="shrink-0 font-normal text-fg-subtle tabular">({fileList.length})</span>
        </span>
      )}
      actions={selected.size > 0 ? (
        <form
          method="post"
          onSubmit={(event) => {
            void confirmFormSubmit(event, `确认删除选中的 ${selected.size} 个文件吗？`, { destructive: true });
          }}
        >
          <input type="hidden" name="operation" value="delete_files" />
          <input type="hidden" name="type" value={type} />
          {Array.from(selected).map((name) => (
            <input key={name} type="hidden" name="files" value={name} />
          ))}
          <Button type="submit" size="sm" variant="danger-soft">
            <Trash2 />
            删除 ({selected.size})
          </Button>
        </form>
      ) : undefined}
    >
        <form method="post" encType="multipart/form-data" className="flex w-full flex-wrap items-center gap-2 border-b border-line-subtle px-4 py-2.5">
          <input type="hidden" name="type" value={type} />
          <input type="file" name="file" aria-label={type === 'public' ? '上传公开文件' : '上传私有材料'} className="max-w-full min-w-0 flex-1 text-xs" />
          <Button type="submit" name="operation" value="upload_file" size="sm" variant="secondary" className="shrink-0">
            <Upload />
            上传
          </Button>
        </form>
        {fileList.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox
                    checked={selected.size === fileList.length && fileList.length > 0}
                    onChange={() => setSelected(selected.size === fileList.length ? new Set() : new Set(fileList.map((file) => file.name)))}
                    aria-label={`全选${title}`}
                  />
                </TableHead>
                <TableHead>文件名</TableHead>
                <TableHead className="w-24 text-right">大小</TableHead>
                <TableHead className="w-24 text-center">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fileList.map((file) => (
                <TableRow key={file.name}>
                  <TableCell>
                    <Checkbox
                      checked={selected.has(file.name)}
                      onChange={() => toggle(file.name)}
                      aria-label={`选择 ${file.name}`}
                    />
                  </TableCell>
                  <TableCell className="font-mono text-sm">{file.name}</TableCell>
                  <TableCell className="text-right text-sm text-fg-subtle tabular">{formatSize(file.size || 0)}</TableCell>
                  <TableCell className="text-center">
                    <div className="flex justify-center gap-1">
                      <Button asChild variant="ghost" size="sm" iconOnly>
                        <a href={`${contestUrl}/file/${type}/${encodeURIComponent(file.name)}`} aria-label={`下载 ${file.name}`}>
                          <Download />
                        </a>
                      </Button>
                      <form
                        method="post"
                        className="inline"
                        onSubmit={(event) => {
                          void confirmFormSubmit(event, `确认删除 ${file.name} 吗？`, { destructive: true });
                        }}
                      >
                        <input type="hidden" name="operation" value="delete_files" />
                        <input type="hidden" name="files" value={file.name} />
                        <input type="hidden" name="type" value={type} />
                        <Button type="submit" variant="danger-soft" size="sm" iconOnly aria-label={`删除 ${file.name}`}>
                          <Trash2 />
                        </Button>
                      </form>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <EmptyState compact title="暂无文件" />
        )}
    </Panel>
  );
}
