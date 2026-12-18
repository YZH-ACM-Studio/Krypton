/**
 * /collect (student) — file collection list + submit detail.
 *
 * Pages register in PAGE_MAP (see ../resolver.tsx) via:
 *   - collect_main.html    → CollectListPage
 *   - collect_detail.html  → CollectDetailPage
 */
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  ChevronRight,
  Clock,
  Download,
  FolderUp,
  Lock,
  Trash2,
} from 'lucide-react';
import type { FileUploaderProps } from '@/components/uploader';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import { EmptyState } from '@/components/ui/empty-state';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import {
  acceptFromSlot,
  collectDueMs,
  collectFileHref,
  isCollectWindowClosed,
  parseCollectDetailPayload,
  parseCollectListPayload,
  type CollectCurrentFileView,
  type CollectHistoryFileView,
  type CollectListItem,
  type CollectSlotView,
} from './types';

type CollectListTab = 'pending' | 'submitted' | 'closed';
type CountdownTone = 'info' | 'warning' | 'danger' | 'muted';

const LazyFileUploader = lazy(() => import('@/components/uploader').then((mod) => ({ default: mod.FileUploader })));
const LazyMarkdownView = lazy(() => import('@/components/markdown-renderer').then((mod) => ({ default: mod.MarkdownView })));

function FileUploader(props: FileUploaderProps) {
  return (
    <Suspense fallback={<div className="min-h-24 rounded-md border border-dashed border-line bg-surface-sunken" aria-busy="true" />}>
      <LazyFileUploader {...props} />
    </Suspense>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function scheduleLocalTarget(targetMs: number, onReach: () => void): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (cancelled) return;
    const remaining = targetMs - Date.now();
    if (remaining <= 0) {
      onReach();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      arm();
    }, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

function nextCollectDelayMs(remaining: number, alwaysShowRemaining: boolean): number | null {
  if (remaining <= 0) return null;
  if (!alwaysShowRemaining && remaining > 7 * DAY_MS) {
    return Math.max(1, Math.min(MAX_TIMEOUT_MS, remaining - 7 * DAY_MS));
  }
  if (remaining > DAY_MS) {
    const untilOneDay = remaining - DAY_MS;
    const nextMinute = (remaining % MINUTE_MS) + 1;
    return Math.max(1, Math.min(MAX_TIMEOUT_MS, untilOneDay + 1, nextMinute));
  }
  if (remaining === DAY_MS) {
    return 1;
  }
  const modSecond = remaining % 1000;
  return Math.max(1, Math.min(remaining, modSecond === 0 ? 1000 : modSecond));
}

function formatCountdown(totalMs: number): string {
  const ms = Math.max(0, totalMs);
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}天 ${pad(hours)}:${pad(minutes)}`;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function actionErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function PayloadError({ message }: { message: string }) {
  return (
    <Page width="wide">
      <Alert tone="danger">页面数据无效：{message}</Alert>
    </Page>
  );
}

function collectCountdownNotice(
  dueAtMs: number,
  now: number,
  closed: boolean,
  alwaysShowRemaining: boolean,
): { label: string; target?: number; tone: CountdownTone } | null {
  if (closed || now >= dueAtMs) return { label: '收集已截止', tone: 'muted' };
  const remaining = dueAtMs - now;
  const day = 24 * 60 * 60 * 1000;
  if (remaining <= day) return { label: '即将截止', target: dueAtMs, tone: 'danger' };
  if (remaining <= 3 * day) return { label: '截止倒计时', target: dueAtMs, tone: 'warning' };
  if (alwaysShowRemaining || remaining <= 7 * day) return { label: '截止倒计时', target: dueAtMs, tone: 'info' };
  return null;
}

function CollectCountdownNotice({
  dueAtMs,
  closed,
  alwaysShowRemaining = false,
}: {
  dueAtMs: number;
  closed: boolean;
  alwaysShowRemaining?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (closed) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (cancelled) return;
      const current = Date.now();
      const delay = nextCollectDelayMs(dueAtMs - current, alwaysShowRemaining);
      if (delay === null) {
        setNow((prev) => (prev >= dueAtMs ? prev : current));
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        setNow(Date.now());
        arm();
      }, delay);
    };
    arm();
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [dueAtMs, closed, alwaysShowRemaining]);

  const notice = collectCountdownNotice(dueAtMs, now, closed, alwaysShowRemaining);
  if (!notice) return null;
  const tone = notice.tone === 'muted' ? 'neutral' : notice.tone;
  return (
    <Alert tone={tone}>
      <span className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="min-w-0">{notice.label}</span>
        {notice.target ? <span className="ml-auto font-mono tabular">{formatCountdown(notice.target - now)}</span> : null}
      </span>
    </Alert>
  );
}

function classifyListItem(item: CollectListItem, now: number): CollectListTab {
  const dueAtMs = collectDueMs(item.dueAt);
  if (item.submitted) return 'submitted';
  if (dueAtMs === null || isCollectWindowClosed(item.status, dueAtMs, now)) return 'closed';
  return 'pending';
}

function filesForSlot(files: CollectCurrentFileView[], slotId: string): CollectCurrentFileView[] {
  return files.filter((file) => file.slotId === slotId);
}

async function postCollectOperation(requestId: string, fields: Record<string, string>, fallback: string): Promise<void> {
  const body = new URLSearchParams(fields);
  const response = await fetchHydroResponse(domainPath(`/collect/${encodeURIComponent(requestId)}`), {
    method: 'POST',
    body,
    credentials: 'include',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, fallback));
}

function historyBySlot(history: CollectHistoryFileView[]): Array<{ slotId: string; files: CollectHistoryFileView[] }> {
  const order: string[] = [];
  const grouped = new Map<string, CollectHistoryFileView[]>();
  const sorted = [...history].sort((a, b) => {
    if (b.version !== a.version) return b.version - a.version;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
  for (const file of sorted) {
    const existing = grouped.get(file.slotId);
    if (!existing) {
      order.push(file.slotId);
      grouped.set(file.slotId, [file]);
    } else {
      existing.push(file);
    }
  }
  return order.map((slotId) => {
    const files = grouped.get(slotId);
    return { slotId, files: files || [] };
  });
}

export function CollectListPage() {
  const bs = useBootstrap();
  const parsed = useMemo(() => parseCollectListPayload(bs.page.data), [bs.page.data]);
  const [boundaryNow, setBoundaryNow] = useState(() => Date.now());
  const [tab, setTab] = useState<CollectListTab>('pending');

  const nextDeadlineMs = useMemo(() => {
    if (!parsed.ok) return null;
    let earliest: number | null = null;
    for (const item of parsed.value.requests) {
      if (item.submitted) continue;
      const dueAtMs = collectDueMs(item.dueAt);
      if (dueAtMs === null || isCollectWindowClosed(item.status, dueAtMs, boundaryNow)) continue;
      if (earliest === null || dueAtMs < earliest) earliest = dueAtMs;
    }
    return earliest;
  }, [parsed, boundaryNow]);

  useEffect(() => {
    if (nextDeadlineMs === null) return undefined;
    return scheduleLocalTarget(nextDeadlineMs, () => setBoundaryNow(Date.now()));
  }, [nextDeadlineMs]);

  const counts = useMemo(() => {
    const empty = { pending: 0, submitted: 0, closed: 0 };
    if (!parsed.ok) return empty;
    return parsed.value.requests.reduce((acc, item) => {
      acc[classifyListItem(item, boundaryNow)] += 1;
      return acc;
    }, empty);
  }, [parsed, boundaryNow]);

  const filtered = useMemo(() => {
    if (!parsed.ok) return [];
    return parsed.value.requests.filter((item) => classifyListItem(item, boundaryNow) === tab);
  }, [parsed, boundaryNow, tab]);

  if (!parsed.ok) return <PayloadError message={parsed.error} />;

  return (
    <Page width="wide">
      <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="w-full min-w-0 flex-1">
          <PageHeader
            title={<span className="min-w-0 break-words">文件收集</span>}
            description="按槽位上传文件，截止前可替换，确认后才算已交。"
            actions={bs.user.canManageCollect ? (
              <Button asChild variant="secondary" size="sm">
                <a href={domainPath('/admin/collect')}>
                  <FolderUp />
                  管理收集
                </a>
              </Button>
            ) : undefined}
            tabs={(
              <MiniTabs
                value={tab}
                onValueChange={setTab}
                aria-label="文件收集分类"
                className="max-w-full overflow-x-auto overflow-y-hidden scrollbar-none"
                items={[
                  { value: 'pending', label: '未交文件', count: counts.pending },
                  { value: 'submitted', label: '已交文件', count: counts.submitted },
                  { value: 'closed', label: '已截止', count: counts.closed },
                ]}
              />
            )}
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Panel as="div">
          <EmptyState compact icon={<FolderUp />} title="当前没有文件收集" />
        </Panel>
      ) : (
        <div className="grid w-full min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((item) => {
            const dueAtMs = collectDueMs(item.dueAt);
            const closed = dueAtMs === null || isCollectWindowClosed(item.status, dueAtMs, boundaryNow);
            return (
              <Panel key={item._id} as="div" className="h-full">
                <div className="flex h-full flex-col gap-3">
                  <div className="flex min-h-10 min-w-0 items-start justify-between gap-2">
                    <h3 className="min-w-0 flex-1 break-words text-sm font-semibold text-fg line-clamp-2">{item.title}</h3>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      {item.submitted ? (
                        <Badge tone="success" dot>已交文件</Badge>
                      ) : (
                        <Badge tone="neutral" dot>未交文件</Badge>
                      )}
                      {item.examLocked && !item.submitted ? (
                        <Badge tone="warning">
                          <Lock className="size-3" />
                          须先考试
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5 rounded-md bg-surface-sunken p-2.5 text-xs">
                    <div className="flex min-w-0 items-start gap-1.5 text-fg-subtle">
                      <Clock className="mt-0.5 size-3 shrink-0" />
                      <span className="shrink-0">截止</span>
                      <span className="min-w-0 flex-1 break-words text-fg">
                        <DateTime value={item.dueAt} mode="datetime" />
                      </span>
                    </div>
                    {dueAtMs !== null ? <CollectCountdownNotice dueAtMs={dueAtMs} closed={closed} /> : null}
                  </div>
                  <div className="mt-auto pt-1">
                    <Button
                      asChild
                      className="w-full"
                      variant={item.submitted || closed ? 'secondary' : 'soft'}
                      size="md"
                    >
                      <a href={domainPath(`/collect/${encodeURIComponent(item._id)}`)}>
                        {item.submitted || closed ? '查看' : '去交文件'}
                        <ChevronRight />
                      </a>
                    </Button>
                  </div>
                </div>
              </Panel>
            );
          })}
        </div>
      )}
    </Page>
  );
}

function SlotFiles({
  requestId,
  maxFileBytes,
  remainingBytes,
  slot,
  files,
  open,
  busy,
  replacingFileId,
  busyFileId,
  onReplace,
  onDelete,
}: {
  requestId: string;
  maxFileBytes: number;
  remainingBytes: number;
  slot: CollectSlotView;
  files: CollectCurrentFileView[];
  open: boolean;
  busy: boolean;
  replacingFileId: string | null;
  busyFileId: string | null;
  onReplace: (fileId: string) => void;
  onDelete: (file: CollectCurrentFileView) => void;
}) {
  if (files.length === 0) {
    return <p className="text-xs text-fg-subtle">还没有文件</p>;
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {files.map((file) => {
        const assignedName = file.assignedName || file.originalName;
        const replacementBytes = Math.min(maxFileBytes, remainingBytes + file.size);
        return (
          <li key={file.fileId} className="min-w-0 rounded-md bg-surface-sunken px-2.5 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <span className="block break-all font-medium">{assignedName}</span>
                {file.originalName !== assignedName ? (
                  <span className="block break-all text-fg-subtle">{file.originalName}</span>
                ) : null}
                <span className="mt-0.5 block text-fg-subtle tabular">{formatSize(file.size)}</span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button variant="ghost" size="sm" iconOnly asChild>
                  <a
                    href={collectFileHref(requestId, file)}
                    aria-label={`下载${assignedName}`}
                  >
                    <Download />
                  </a>
                </Button>
                {open ? (
                  <>
                    <Button type="button" variant="ghost" size="sm" disabled={busy || replacementBytes <= 0} onClick={() => onReplace(file.fileId)}>
                      替换
                    </Button>
                    <Button
                      type="button"
                      variant="danger-soft"
                      size="sm"
                      iconOnly
                      loading={busyFileId === file.fileId}
                      disabled={busy}
                      onClick={() => onDelete(file)}
                      aria-label={`删除${file.originalName}`}
                    >
                      <Trash2 />
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
            {open && replacingFileId === file.fileId ? (
              <div className="mt-2">
                <FileUploader
                  endpoint={domainPath(`/collect/${encodeURIComponent(requestId)}`)}
                  meta={{ operation: 'replace_file', slotId: slot.id, fileId: file.fileId }}
                  maxFileSize={replacementBytes}
                  maxFiles={1}
                  uploadConcurrency={1}
                  retryOnFailure={false}
                  accept={acceptFromSlot(slot)}
                  onBatchComplete={() => window.location.reload()}
                />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function CollectHistory({
  requestId,
  slots,
  history,
}: {
  requestId: string;
  slots: CollectSlotView[];
  history: CollectHistoryFileView[];
}) {
  const slotTitle = new Map(slots.map((slot) => [slot.id, slot.title]));
  return (
    <Panel title="历史版本">
      <div className="flex flex-col gap-4">
        {historyBySlot(history).map((group) => (
          <div key={group.slotId} className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-fg-subtle">{slotTitle.get(group.slotId) || group.slotId}</p>
            <ul className="divide-y divide-line-subtle">
              {group.files.map((file) => (
                <li key={`${file.fileId}:${file.version}`} className="flex min-w-0 flex-wrap items-center gap-2 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 break-all">{file.originalName}</span>
                  <span className="shrink-0 text-fg-subtle tabular">v{file.version}</span>
                  <span className="shrink-0 text-fg-subtle tabular">{formatSize(file.size)}</span>
                  <DateTime value={file.createdAt} mode="datetime" className="shrink-0 text-fg-subtle" />
                  {file.current ? <Badge size="sm">当前</Badge> : null}
                  <Button variant="ghost" size="sm" iconOnly asChild>
                    <a
                      href={collectFileHref(requestId, file)}
                      aria-label={`下载${file.originalName} 第 ${file.version} 版`}
                    >
                      <Download />
                    </a>
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Panel>
  );
}

export function CollectDetailPage() {
  const bs = useBootstrap();
  const parsed = useMemo(() => parseCollectDetailPayload(bs.page.data), [bs.page.data]);
  const [boundaryNow, setBoundaryNow] = useState(() => Date.now());
  const [actionError, setActionError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [replacingFileId, setReplacingFileId] = useState<string | null>(null);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);

  const detailDueAtMs = parsed.ok ? collectDueMs(parsed.value.dueAt) : null;
  const detailClosed = !parsed.ok || detailDueAtMs === null || isCollectWindowClosed(parsed.value.status, detailDueAtMs, boundaryNow);

  useEffect(() => {
    if (detailClosed || detailDueAtMs === null) return undefined;
    return scheduleLocalTarget(detailDueAtMs, () => setBoundaryNow(Date.now()));
  }, [detailClosed, detailDueAtMs]);

  if (!parsed.ok) return <PayloadError message={parsed.error} />;

  const data = parsed.value;
  const dueAtMs = detailDueAtMs;
  const closed = detailClosed;
  const open = !closed && data.member;
  const examLocked = data.examGate.locked;
  const writable = open && !examLocked;
  const busy = confirming || busyFileId !== null;
  const usedBytes = data.currentFiles.reduce((sum, file) => sum + file.size, 0);
  const remainingBytes = data.maxTotalBytes - usedBytes;
  const remainingFiles = data.maxFiles - data.currentFiles.length;

  const confirm = async () => {
    if (busy || !writable || data.submitted || !data.filled) return;
    setConfirming(true);
    setActionError('');
    try {
      await postCollectOperation(data._id, { operation: 'confirm' }, '确认提交失败');
      window.location.reload();
    } catch (error) {
      setActionError(actionErrorMessage(error, '确认提交失败'));
      setConfirming(false);
    }
  };

  const deleteFile = async (file: CollectCurrentFileView) => {
    if (!writable || busy) return;
    setBusyFileId(file.fileId);
    setActionError('');
    try {
      await postCollectOperation(
        data._id,
        { operation: 'delete_file', slotId: file.slotId, fileId: file.fileId },
        '删除文件失败',
      );
      window.location.reload();
    } catch (error) {
      setActionError(actionErrorMessage(error, '删除文件失败'));
      setBusyFileId(null);
    }
  };

  return (
    <Page width="wide">
      <div className="flex min-w-0 flex-col gap-3">
        <PageHeader
          breadcrumb={(
            <Button variant="ghost" size="sm" asChild>
              <a href={domainPath('/collect')}>返回文件收集</a>
            </Button>
          )}
          title={<span className="min-w-0 break-words">{data.title}</span>}
          meta={(
            <>
              {data.submitted ? (
                <Badge tone="success" dot>已交文件</Badge>
              ) : (
                <Badge tone="neutral" dot>未交文件</Badge>
              )}
              {closed ? <Badge tone="warning" dot>已截止</Badge> : null}
              <span className="inline-flex items-center gap-1.5">
                <Clock className="size-3" />
                截止 <DateTime value={data.dueAt} mode="datetime" />
              </span>
            </>
          )}
          actions={(
            <>
              {bs.user.canManageCollect ? (
                <Button asChild variant="secondary" size="sm">
                  <a href={domainPath(`/admin/collect/${encodeURIComponent(data._id)}`)}>进度</a>
                </Button>
              ) : null}
              {writable && !data.submitted ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="min-h-11"
                  disabled={!data.filled || busy}
                  loading={confirming}
                  onClick={() => void confirm()}
                >
                  确认提交
                </Button>
              ) : null}
            </>
          )}
        />
        {dueAtMs !== null ? <CollectCountdownNotice dueAtMs={dueAtMs} closed={closed} alwaysShowRemaining /> : null}
        {closed ? <Alert tone="neutral">收集已截止</Alert> : null}
        {examLocked ? (
          <Alert tone="warning">
            {/* 考试已结束且未参加，无法提交 is shown via examGate.message when the server sends it. */}
            {data.examGate.message || '须先完成课程结业考试才能提交'}
            {data.examGate.examHref ? (
              <>
                {' '}
                <a href={data.examGate.examHref} className="font-medium text-brand-fg underline underline-offset-2">
                  去考试
                </a>
              </>
            ) : null}
          </Alert>
        ) : null}
        {writable && !data.submitted && !data.filled ? (
          <Alert tone="warning">请先为每个必填槽上传文件，再点确认提交。</Alert>
        ) : null}
        {writable ? (
          <p className="text-sm text-fg-subtle tabular">
            单文件上限 {formatSize(data.maxFileBytes)} · 已用 {formatSize(usedBytes)} / {formatSize(data.maxTotalBytes)} · 共 {data.currentFiles.length} / {data.maxFiles} 个文件
          </p>
        ) : null}
      </div>

      {actionError ? <Alert tone="danger">{actionError}</Alert> : null}

      {data.description.trim() ? (
        <Panel title="说明">
          <Suspense fallback={<p className="text-sm text-fg-subtle" aria-busy="true">正在加载说明…</p>}>
            <LazyMarkdownView content={data.description} />
          </Suspense>
        </Panel>
      ) : null}

      {data.slots.map((slot) => {
        const files = filesForSlot(data.currentFiles, slot.id);
        const availableFiles = Math.min(slot.maxFiles - files.length, remainingFiles);
        return (
          <Panel
            key={slot.id}
            title={<span className="min-w-0 break-words">{slot.title}</span>}
            description={(
              <span className="flex min-w-0 flex-wrap gap-1.5">
                {slot.required ? <Badge tone="warning">必填</Badge> : <Badge tone="neutral">选填</Badge>}
                <Badge variant="outline" tone="neutral" size="sm">
                  {slot.allowedExt.map((ext) => `.${ext}`).join(' / ')}
                </Badge>
                <Badge tone="neutral" size="sm">
                  {files.length}/{slot.maxFiles} 个文件
                </Badge>
              </span>
            )}
          >
            <div className="flex flex-col gap-3">
              <SlotFiles
                requestId={data._id}
                maxFileBytes={data.maxFileBytes}
                remainingBytes={remainingBytes}
                slot={slot}
                files={files}
                open={writable}
                busy={busy}
                replacingFileId={replacingFileId}
                busyFileId={busyFileId}
                onReplace={(fileId) => setReplacingFileId((current) => (current === fileId ? null : fileId))}
                onDelete={(file) => void deleteFile(file)}
              />
              {writable && availableFiles > 0 && remainingBytes > 0 ? (
                <div className="flex flex-col gap-2">
                  <p className="break-all text-xs text-fg-subtle">将保存为 {slot.nextAssignedName}</p>
                  <FileUploader
                    endpoint={domainPath(`/collect/${encodeURIComponent(data._id)}`)}
                    meta={{ operation: 'upload_file', slotId: slot.id }}
                    maxFileSize={Math.min(data.maxFileBytes, remainingBytes)}
                    maxFiles={availableFiles}
                    uploadConcurrency={1}
                    retryOnFailure={false}
                    accept={acceptFromSlot(slot)}
                    onBatchComplete={() => window.location.reload()}
                  />
                </div>
              ) : null}
            </div>
          </Panel>
        );
      })}

      {writable && !data.submitted ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            className="min-h-11"
            disabled={!data.filled || busy}
            loading={confirming}
            onClick={() => void confirm()}
          >
            确认提交
          </Button>
        </div>
      ) : null}

      {data.history && data.history.length > 0 ? <CollectHistory requestId={data._id} slots={data.slots} history={data.history} /> : null}
    </Page>
  );
}
