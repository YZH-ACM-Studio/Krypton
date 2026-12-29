/**
 * 我的题目（PLAN 2026-07-02 §4）——出题人的工作台。
 * 题库列表对学生隐藏（题库白名单模式）后，出过题的用户在这里管理
 * 自己 own 的题：列表 + 建题入口。数据来自 ProblemMineHandler
 * （/problem/mine，只查 owner=自己）。支持单题/批量公开到学校题库（缺公共节点时引导原子挂载）。
 */
import { isRecord } from '@hydrooj/common';
import { useRef, useState, useSyncExternalStore } from 'react';
import { BookOpen, Eye, EyeOff, Pencil } from 'lucide-react';
import { PublicMindmapNodePickerDialog } from '@/components/mindmap/public-node-picker-dialog';
import { ProblemMineCreateAction } from '@/components/problem-mine-create-action';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { Page, PageHeader } from '@/components/ui/page';
import { Pagination } from '@/components/ui/pagination';
import { Panel } from '@/components/ui/panel';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse } from '@/lib/error-presenter';
import { hasPriv, PRIV } from '@/lib/perms';
import {
  isPublicMindmapNodeRequiredError,
  parseSchoolBankResponse,
  postSchoolBankSingle,
  readStructuredResponseError,
} from './teach/api';

const MD_UP_QUERY = '(min-width: 768px)';
const SCHOOL_BANK_PATH = '/problem/school-bank';
const SHARE_FAILURE = '共享到学校题库失败';

function subscribeMdUp(onChange: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(MD_UP_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function mdUpMatches() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(MD_UP_QUERY).matches;
}

function useMdUp() {
  return useSyncExternalStore(subscribeMdUp, mdUpMatches, () => false);
}

interface OwnedProblem {
  docId: string | number;
  pid?: string | number;
  title?: string;
  tag?: string[];
  hidden?: boolean;
  owner?: number;
  authoringMode?: string;
  archivedAt?: string | null;
  codeEvaluationStatus?: string;
  managedAuthoring?: {
    metadataStatus?: string;
  };
  nAccept?: number;
  nSubmit?: number;
}

interface MineRow {
  problem: OwnedProblem;
  docId: number;
  label: string;
  shared: boolean;
  hasPublishedPublicNode: boolean | null;
  canToggleSchoolBank: boolean;
  toggleDisabledReason: string | null;
}

interface PickerTarget {
  docId: number;
  label: string;
  title: string;
}

function integerDocId(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new TypeError('题目编号必须是整数');
}

/** 缺字段、null、undefined 都是未共享。其它形状不能当成空列表。 */
function readSchoolBankDocIds(data: unknown): number[] {
  if (!isRecord(data) || !Object.hasOwn(data, 'schoolBankDocIds')) return [];
  const value = data.schoolBankDocIds;
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError('学校题库共享标记格式不正确');
  const ids: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw new TypeError('学校题库共享标记格式不正确');
    }
    ids.push(item);
  }
  return ids;
}

function readPublishedPublicNodeDocIds(data: unknown): Set<number> | null {
  if (!isRecord(data) || !Object.hasOwn(data, 'publishedPublicNodeDocIds')) return null;
  const value = data.publishedPublicNodeDocIds;
  if (value == null) return null;
  if (!Array.isArray(value)) throw new TypeError('公共节点标记格式不正确');
  const set = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw new TypeError('公共节点标记格式不正确');
    }
    set.add(item);
  }
  return set;
}

function readCanToggleSchoolBankDocIds(data: unknown): Set<number> | null {
  if (!isRecord(data) || !Object.hasOwn(data, 'canToggleSchoolBankDocIds')) return null;
  const value = data.canToggleSchoolBankDocIds;
  if (value == null) return null;
  if (!Array.isArray(value)) throw new TypeError('学校题库切换权限标记格式不正确');
  const set = new Set<number>();
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
      throw new TypeError('学校题库切换权限标记格式不正确');
    }
    set.add(item);
  }
  return set;
}

function canToggleSchoolBankFallback(problem: OwnedProblem, userId: number, isAdmin: boolean): boolean {
  if (problem.archivedAt != null && problem.archivedAt !== '') return false;
  if (problem.codeEvaluationStatus === 'draft') return false;
  if (problem.authoringMode === 'managed' && problem.managedAuthoring?.metadataStatus === 'draft') return false;
  if (isAdmin) return true;
  if (problem.authoringMode === 'managed') return false;
  if (typeof problem.owner === 'number' && Number.isSafeInteger(problem.owner) && problem.owner !== userId) return false;
  return true;
}

function schoolBankDisabledReason(problem: OwnedProblem, userId: number, isAdmin: boolean): string {
  if (problem.archivedAt != null && problem.archivedAt !== '') return '已归档题目不能切换学校题库共享';
  if (problem.codeEvaluationStatus === 'draft') return '未发布草稿题不能切换学校题库共享';
  if (problem.authoringMode === 'managed' && problem.managedAuthoring?.metadataStatus === 'draft') {
    return '托管草稿题需先审核发布，不能切换学校题库共享';
  }
  if (problem.authoringMode === 'managed' && !isAdmin) return '托管题目不能直接切换学校题库共享';
  if (typeof problem.owner === 'number' && Number.isSafeInteger(problem.owner) && problem.owner !== userId && !isAdmin) {
    return '仅题目所有者可切换学校题库共享';
  }
  return '当前题目不支持切换学校题库共享';
}

function readMinePagePayload(raw: unknown): {
  pdocs: OwnedProblem[];
  page: number;
  pcount: number;
  ppcount: number;
  canCreate: boolean;
} {
  const rec = isRecord(raw) ? raw : {};
  const pdocs = Array.isArray(rec.pdocs) ? (rec.pdocs as OwnedProblem[]) : [];
  const page = typeof rec.page === 'number' && Number.isSafeInteger(rec.page) ? rec.page : 1;
  const ppcount = typeof rec.ppcount === 'number' && Number.isSafeInteger(rec.ppcount) ? rec.ppcount : 1;
  const pcount = typeof rec.pcount === 'number' && Number.isSafeInteger(rec.pcount) ? rec.pcount : pdocs.length;
  return {
    pdocs,
    page,
    pcount,
    ppcount,
    canCreate: rec.canCreate === true,
  };
}

function problemLabel(problem: OwnedProblem, docId: number): string {
  if (problem.pid) return String(problem.pid);
  return `P${docId}`;
}

function problemHref(problem: OwnedProblem, docId: number) {
  return domainPath(`/p/${problem.pid || docId}`);
}

async function postJsonBatch(path: string, body: Record<string, unknown>, fallback: string): Promise<Record<string, unknown>> {
  const response = await fetchHydroResponse(domainPath(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  }, fallback);
  if (!response.ok) throw await readStructuredResponseError(response, fallback);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('服务器返回了无法解析的响应');
  }
  if (!isRecord(payload)) throw new Error('服务器返回了无法解析的响应');
  return payload;
}

function failureText(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return SHARE_FAILURE;
}

function ProblemVisibilityBadge({ hidden }: { hidden?: boolean }) {
  return hidden ? (
    <Badge tone="warning" size="sm">
      <EyeOff className="size-3" aria-hidden="true" />
      隐藏
    </Badge>
  ) : (
    <Badge tone="success" size="sm">
      <Eye className="size-3" aria-hidden="true" />
      可见
    </Badge>
  );
}

function SharedBadge() {
  return <Badge size="sm">已共享</Badge>;
}

function ProblemTitleBlock({ problem, docId }: { problem: OwnedProblem; docId: number }) {
  return (
    <>
      <a href={problemHref(problem, docId)} className="block min-w-0 truncate text-sm font-medium text-fg hover:text-brand-fg hover:underline">
        {problem.title}
      </a>
      <div className="mt-1 flex min-w-0 flex-wrap gap-1">
        {(problem.tag || []).slice(0, 4).map((tag: string) => (
          <Badge key={tag} variant="outline" size="sm" className="h-auto! max-w-full min-w-0 shrink! whitespace-normal! break-words py-0.5">
            {tag}
          </Badge>
        ))}
      </div>
    </>
  );
}

function ProblemSelectBox({
  label,
  checked,
  disabled,
  title,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  title?: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      size="sm"
      checked={checked}
      disabled={disabled}
      title={title}
      aria-label={`选择 ${label}`}
      onCheckedChange={onCheckedChange}
    />
  );
}

function ShareActions({
  count,
  pending,
  onShare,
  onUnshare,
}: {
  count: number;
  pending: boolean;
  onShare: () => void;
  onUnshare: () => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
      <span className="text-sm text-fg-muted tabular">已选 {count} 道</span>
      <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={onShare}>
        共享到学校题库
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onUnshare}>
        取消共享
      </Button>
    </div>
  );
}

export function ProblemMinePage() {
  const bs = useBootstrap();
  const raw = bs.page.data;
  const data = readMinePagePayload(raw);
  const pdocs = data.pdocs;
  const page = data.page;
  const pageCount = data.ppcount;
  const mdUp = useMdUp();
  const initialSharedIds = readSchoolBankDocIds(raw);
  const initialPublishedIds = readPublishedPublicNodeDocIds(raw);
  const canToggleSchoolBankIds = readCanToggleSchoolBankDocIds(raw);
  const isSystemAdmin = hasPriv(bs.user.priv, PRIV.PRIV_EDIT_SYSTEM);
  const [sharedIds, setSharedIds] = useState<ReadonlySet<number>>(() => new Set(initialSharedIds));
  const [publishedPublicIds, setPublishedPublicIds] = useState<ReadonlySet<number> | null>(() => initialPublishedIds);
  const [rowBusyId, setRowBusyId] = useState<number | null>(null);
  const [pickerTarget, setPickerTarget] = useState<PickerTarget | null>(null);
  const [pickerSubmitting, setPickerSubmitting] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const rows: MineRow[] = pdocs.map((problem) => {
    const docId = integerDocId(problem.docId);
    const canToggleSchoolBank =
      canToggleSchoolBankIds !== null
        ? canToggleSchoolBankIds.has(docId)
        : canToggleSchoolBankFallback(problem, bs.user.id, isSystemAdmin);
    return {
      problem,
      docId,
      label: problemLabel(problem, docId),
      shared: sharedIds.has(docId),
      hasPublishedPublicNode: publishedPublicIds === null ? null : publishedPublicIds.has(docId),
      canToggleSchoolBank,
      toggleDisabledReason: canToggleSchoolBank ? null : schoolBankDisabledReason(problem, bs.user.id, isSystemAdmin),
    };
  });
  const rowByDocId = new Map(rows.map((row) => [row.docId, row]));
  const pageIds: number[] = [];
  const toggleablePageIds: number[] = [];
  for (const row of rows) {
    if (!pageIds.includes(row.docId)) {
      pageIds.push(row.docId);
      if (row.canToggleSchoolBank) toggleablePageIds.push(row.docId);
    }
  }
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set());
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const selectedIds = toggleablePageIds.filter((id) => selected.has(id));
  const allChecked = toggleablePageIds.length > 0 && selectedIds.length === toggleablePageIds.length;
  const someChecked = selectedIds.length > 0 && !allChecked;

  function setChecked(docId: number, checked: boolean) {
    if (checked && !rowByDocId.get(docId)?.canToggleSchoolBank) return;
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(docId);
      else next.delete(docId);
      return next;
    });
  }

  function setPageChecked(checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      for (const id of toggleablePageIds) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  function openPickerForDocId(docId: number) {
    const row = rowByDocId.get(docId);
    setPickerError(null);
    setPickerTarget({
      docId,
      label: row?.label ?? `P${docId}`,
      title: row?.problem.title || row?.label || `P${docId}`,
    });
  }

  async function toggleRowSchoolBank(row: MineRow, next: boolean): Promise<void> {
    if (!row.canToggleSchoolBank || pendingRef.current || rowBusyId !== null) return;
    setBannerError(null);
    if (next && row.hasPublishedPublicNode === false) {
      openPickerForDocId(row.docId);
      return;
    }
    setRowBusyId(row.docId);
    try {
      await postSchoolBankSingle({ docId: row.docId, enabled: next }, SHARE_FAILURE);
      setSharedIds((current) => {
        const updated = new Set(current);
        if (next) updated.add(row.docId);
        else updated.delete(row.docId);
        return updated;
      });
      toast.success(next ? `已公开 ${row.label} 到学校题库` : `已取消共享 ${row.label}`);
    } catch (error) {
      console.error(SHARE_FAILURE, error);
      if (next && isPublicMindmapNodeRequiredError(error)) {
        openPickerForDocId(row.docId);
      } else {
        toast.error(failureText(error));
      }
    } finally {
      setRowBusyId(null);
    }
  }

  async function confirmMountAndShare(selectedNodeIds: string[]): Promise<void> {
    if (!pickerTarget) return;
    const target = pickerTarget;
    setPickerSubmitting(true);
    setPickerError(null);
    setBannerError(null);
    try {
      await postSchoolBankSingle(
        { docId: target.docId, enabled: true, publicMindmapNodeIds: selectedNodeIds },
        SHARE_FAILURE,
      );
      setSharedIds((current) => {
        const updated = new Set(current);
        updated.add(target.docId);
        return updated;
      });
      setPublishedPublicIds((current) => {
        if (current === null) return null;
        const updated = new Set(current);
        updated.add(target.docId);
        return updated;
      });
      setPickerTarget(null);
      toast.success(`已为 ${target.label} 挂载公共节点并公开到学校题库`);
    } catch (error) {
      console.error(SHARE_FAILURE, error);
      setPickerError(failureText(error));
    } finally {
      setPickerSubmitting(false);
    }
  }

  async function updateShare(shared: boolean): Promise<void> {
    if (pendingRef.current) return;
    const docIds = toggleablePageIds.filter((id) => selected.has(id));
    if (docIds.length === 0) return;
    setBannerError(null);
    if (shared && docIds.length === 1) {
      const onlyRow = rowByDocId.get(docIds[0]);
      if (onlyRow && onlyRow.hasPublishedPublicNode === false) {
        openPickerForDocId(onlyRow.docId);
        return;
      }
    }
    pendingRef.current = true;
    setPending(true);
    try {
      const payload = await postJsonBatch(SCHOOL_BANK_PATH, { docIds, shared }, SHARE_FAILURE);
      parseSchoolBankResponse(payload);
      toast.success(shared ? `已共享 ${docIds.length} 道` : `已取消共享 ${docIds.length} 道`);
      window.location.reload();
    } catch (error) {
      console.error(SHARE_FAILURE, error);
      pendingRef.current = false;
      setPending(false);
      if (shared && isPublicMindmapNodeRequiredError(error)) {
        const singleMissingId =
          error.missingPublicNodeDocIds.length === 1
            ? error.missingPublicNodeDocIds[0]
            : docIds.length === 1
              ? docIds[0]
              : null;
        if (singleMissingId !== null && rowByDocId.has(singleMissingId)) {
          openPickerForDocId(singleMissingId);
          return;
        }
        setBannerError(error.message);
      }
      toast.error(failureText(error));
    }
  }

  return (
    <Page width="wide">
      <PageHeader
        title={(
          <span className="inline-flex min-w-0 items-center gap-2">
            <BookOpen className="size-5 shrink-0 text-fg-subtle" aria-hidden="true" />
            <span className="min-w-0 truncate">我的题目</span>
          </span>
        )}
        meta={<span className="tabular">共 {data.pcount} 题</span>}
        actions={<ProblemMineCreateAction allowed={data.canCreate} />}
      />

      {bannerError ? (
        <Alert tone="warning" onDismiss={() => setBannerError(null)}>
          {bannerError}
        </Alert>
      ) : null}

      <Panel
        flush
        actions={selectedIds.length > 0 ? (
          <ShareActions
            count={selectedIds.length}
            pending={pending}
            onShare={() => { void updateShare(true); }}
            onUnshare={() => { void updateShare(false); }}
          />
        ) : undefined}
      >
        {rows.length === 0 ? (
          <EmptyState
            title="你还没有参与出题。"
            description={data.canCreate ? '点击右上角「新建题目」开始。' : undefined}
          />
        ) : (
          mdUp ? (
            <Table density="flush">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      size="sm"
                      checked={allChecked}
                      indeterminate={someChecked}
                      disabled={pending || toggleablePageIds.length === 0}
                      aria-label="选择本页全部题目"
                      onCheckedChange={setPageChecked}
                    />
                  </TableHead>
                  <TableHead className="w-28">ID</TableHead>
                  <TableHead>标题</TableHead>
                  <TableHead className="w-36 text-center">状态</TableHead>
                  <TableHead className="w-28 text-right">通过 / 提交</TableHead>
                  <TableHead className="w-48 text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={String(row.docId)}>
                    <TableCell>
                      <ProblemSelectBox
                        label={row.label}
                        checked={row.canToggleSchoolBank && selected.has(row.docId)}
                        disabled={pending || !row.canToggleSchoolBank}
                        title={row.toggleDisabledReason ?? undefined}
                        onCheckedChange={(checked) => setChecked(row.docId, checked)}
                      />
                    </TableCell>
                    <TableCell className="font-mono text-xs">{row.label}</TableCell>
                    <TableCell className="min-w-0">
                      <ProblemTitleBlock problem={row.problem} docId={row.docId} />
                    </TableCell>
                    <TableCell className="text-center">
                      <span className="inline-flex flex-wrap items-center justify-center gap-1">
                        <ProblemVisibilityBadge hidden={row.problem.hidden} />
                        {row.shared ? <SharedBadge /> : null}
                      </span>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs text-fg-subtle tabular">
                      {row.problem.nAccept ?? 0} / {row.problem.nSubmit ?? 0}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        <label
                          className={
                            row.canToggleSchoolBank
                              ? 'inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted'
                              : 'inline-flex cursor-not-allowed items-center gap-1.5 text-xs text-fg-subtle opacity-60'
                          }
                          title={row.toggleDisabledReason ?? undefined}
                        >
                          <Switch
                            size="sm"
                            checked={row.shared}
                            disabled={!row.canToggleSchoolBank || pending || rowBusyId === row.docId || pickerSubmitting}
                            title={row.toggleDisabledReason ?? undefined}
                            aria-label={`公开 ${row.label} 到学校题库`}
                            onCheckedChange={(checked) => { void toggleRowSchoolBank(row, checked); }}
                          />
                          <span>公开到学校</span>
                        </label>
                        <Button asChild variant="secondary" size="sm">
                          <a href={`${problemHref(row.problem, row.docId)}/edit`}>
                            <Pencil />
                            编辑
                          </a>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <ul className="flex flex-col gap-3 p-3">
              {rows.map((row) => (
                <li key={String(row.docId)} className="grid grid-cols-1 gap-3 rounded-lg border border-line bg-surface p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                      <span className="shrink-0 text-xs text-fg-subtle">ID</span>
                      <span className="min-w-0 truncate font-mono text-xs text-fg">{row.label}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {row.shared ? <SharedBadge /> : null}
                      <ProblemSelectBox
                        label={row.label}
                        checked={row.canToggleSchoolBank && selected.has(row.docId)}
                        disabled={pending || !row.canToggleSchoolBank}
                        title={row.toggleDisabledReason ?? undefined}
                        onCheckedChange={(checked) => setChecked(row.docId, checked)}
                      />
                    </div>
                  </div>
                  <div className="min-w-0">
                    <ProblemTitleBlock problem={row.problem} docId={row.docId} />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-xs text-fg-subtle">状态</span>
                    <ProblemVisibilityBadge hidden={row.problem.hidden} />
                  </div>
                  <div className="flex items-center justify-between gap-2" title={row.toggleDisabledReason ?? undefined}>
                    <span className="shrink-0 text-xs text-fg-subtle">公开到学校题库</span>
                    <Switch
                      size="sm"
                      checked={row.shared}
                      disabled={!row.canToggleSchoolBank || pending || rowBusyId === row.docId || pickerSubmitting}
                      title={row.toggleDisabledReason ?? undefined}
                      aria-label={`公开 ${row.label} 到学校题库`}
                      onCheckedChange={(checked) => { void toggleRowSchoolBank(row, checked); }}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="shrink-0 text-xs text-fg-subtle">通过 / 提交</span>
                    <span className="font-mono text-xs text-fg-subtle tabular">
                      {row.problem.nAccept ?? 0} / {row.problem.nSubmit ?? 0}
                    </span>
                  </div>
                  <Button asChild variant="secondary" size="sm" className="w-full">
                    <a href={`${problemHref(row.problem, row.docId)}/edit`}>
                      <Pencil />
                      编辑
                    </a>
                  </Button>
                </li>
              ))}
            </ul>
          )
        )}
      </Panel>

      <Pagination current={page} total={pageCount} baseUrl={domainPath('/problem/mine')} />

      <PublicMindmapNodePickerDialog
        open={pickerTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !pickerSubmitting) setPickerTarget(null);
        }}
        problemTitle={pickerTarget ? `${pickerTarget.label} ${pickerTarget.title}` : undefined}
        confirmLabel="挂载并公开到学校题库"
        submitting={pickerSubmitting}
        error={pickerError}
        onConfirm={confirmMountAndShare}
      />
    </Page>
  );
}
