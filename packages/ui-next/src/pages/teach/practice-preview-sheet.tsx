import { isBasicObjectiveKind, type ProblemKind } from '@hydrooj/common';
import { ArrowDown, ArrowUp, ExternalLink, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { MarkdownView } from '@/components/markdown-renderer';
import { PublicMindmapNodePickerDialog } from '@/components/mindmap/public-node-picker-dialog';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { Difficulty } from '@/components/ui/verdict';
import { domainPath } from '@/lib/domain-path';
import {
  getJson,
  isPublicMindmapNodeRequiredError,
  postSchoolBankSingle,
  readBankPreviewItemMeta,
  teachApi,
  virtualAccountHref,
  type TeachBankItemMeta,
} from './api';
import {
  TEACH_KIND_LABEL,
  parseTeachBankPreview,
  type TeachBankItem,
  type TeachBankPreview,
  type TeachObjectivePreview,
} from './model';
import type { ProblemOccurrence } from './practice-model';

export interface PracticePreviewTarget {
  docId: number;
  pid: string;
  title: string;
  kind: ProblemKind;
  difficulty: number | null;
  hidden: boolean;
  mine?: boolean;
  schoolShared?: boolean;
  ownerName?: string;
}

interface PracticePreviewSheetProps {
  item: PracticePreviewTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  occurrences: readonly ProblemOccurrence[];
  onJumpToStage?: (stageId: number) => void;
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
  addTargetLabel?: string | null;
  alreadyInTarget?: boolean;
  onAddToTarget?: (() => void) | null;
  onSchoolShared?: (docId: number, shared: boolean) => void;
  onPreviewLoaded?: (item: TeachBankItem) => void;
}

const PREVIEW_FALLBACK = '题目预览加载失败';
const SHARE_FALLBACK = '共享到学校题库失败';

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function optionLetter(index: number): string | null {
  if (!Number.isInteger(index) || index < 0 || index > 25) return null;
  return String.fromCharCode(65 + index);
}

function problemHref(pid: string, docId: number): string {
  const key = pid.trim() !== '' ? pid : String(docId);
  return domainPath(`/p/${encodeURIComponent(key)}`);
}

function limitsText(limits: TeachBankPreview['limits']): string | null {
  const parts: string[] = [];
  if (limits.timeMs !== null) parts.push(`时间限制 ${limits.timeMs} ms`);
  if (limits.memoryMb !== null) parts.push(`内存限制 ${limits.memoryMb} MiB`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function AnswerLine({ label, marked }: { label: string; marked: boolean }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="text-fg">{label}</span>
      {marked ? <Badge tone="success" size="sm">标准答案</Badge> : null}
    </div>
  );
}

function ObjectiveAnswerView({ objective }: { objective: TeachObjectivePreview }): ReactElement {
  if (objective.kind === 'true_false') {
    return (
      <div className="flex flex-col gap-1.5">
        <AnswerLine label="正确" marked={objective.answer} />
        <AnswerLine label="错误" marked={!objective.answer} />
      </div>
    );
  }
  if (objective.kind === 'blank') {
    return (
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 font-mono text-sm text-fg">{objective.answer}</span>
        <Badge tone="success" size="sm">标准答案</Badge>
      </div>
    );
  }
  if (objective.options.length > 26) {
    return <Alert tone="warning">选项超过 26 个，无法按字母显示。</Alert>;
  }
  const correct = new Set<number>(
    objective.kind === 'single' ? [objective.answerIndex] : objective.answerIndexes,
  );
  const badge = objective.kind === 'single' ? '标准答案' : '正确';
  const outOfRange = [...correct].some((index) => index < 0 || index >= objective.options.length);
  if (outOfRange || objective.options.length === 0) {
    return <Alert tone="danger">标准答案超出选项范围。</Alert>;
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {objective.options.map((option, index) => {
        const letter = optionLetter(index);
        if (letter === null) return null;
        return (
          <li key={`${index}-${option}`} className="flex items-start gap-2 text-sm">
            <span className="w-5 shrink-0 font-mono font-medium text-fg">{letter}</span>
            <span className="min-w-0 flex-1 text-fg">{option}</span>
            {correct.has(index) ? <Badge tone="success" size="sm">{badge}</Badge> : null}
          </li>
        );
      })}
    </ul>
  );
}

function ObjectivePreviewBlock({ preview }: { preview: TeachBankPreview }): ReactElement | null {
  if (preview.objective && preview.objective.kind !== preview.item.kind) {
    return <Alert tone="danger">预览题型和标准答案不一致。</Alert>;
  }
  if (preview.objective) {
    return (
      <div className="rounded-md bg-surface-sunken p-3">
        <div className="mb-2 text-xs font-medium text-fg-subtle">客观题选项与标准答案</div>
        <ObjectiveAnswerView objective={preview.objective} />
      </div>
    );
  }
  if (isBasicObjectiveKind(preview.item.kind)) {
    return <Alert tone="danger">这道客观题没有返回标准答案。</Alert>;
  }
  return null;
}

export function PracticePreviewSheet({
  item,
  open,
  onOpenChange,
  occurrences,
  onJumpToStage,
  onPrev,
  onNext,
  addTargetLabel,
  alreadyInTarget = false,
  onAddToTarget,
  onSchoolShared,
  onPreviewLoaded,
}: PracticePreviewSheetProps): ReactElement {
  const [preview, setPreview] = useState<TeachBankPreview | null>(null);
  const [previewMeta, setPreviewMeta] = useState<TeachBankItemMeta | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shared, setShared] = useState(item?.schoolShared ?? false);
  const [sharing, setSharing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSubmitting, setPickerSubmitting] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const sharingRef = useRef(false);
  const onLoadedRef = useRef(onPreviewLoaded);
  const onSharedRef = useRef(onSchoolShared);
  onLoadedRef.current = onPreviewLoaded;
  onSharedRef.current = onSchoolShared;

  const docId = item?.docId ?? null;
  const shown = preview?.item.docId === docId ? preview.item : item;

  useEffect(() => {
    if (!open || docId === null) {
      setPreview(null);
      setPreviewMeta(null);
      setError(null);
      setLoading(false);
      setPickerOpen(false);
      setPickerError(null);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPreview(null);
    setPreviewMeta(null);
    getJson(teachApi.bankPreview('practice', docId), PREVIEW_FALLBACK)
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseTeachBankPreview(raw);
        if (parsed.item.docId !== docId) {
          throw new TypeError(`题目预览 ${parsed.item.docId} 与 ${docId} 不一致`);
        }
        setPreview(parsed);
        setPreviewMeta(readBankPreviewItemMeta(raw));
        setShared(parsed.item.schoolShared);
        onLoadedRef.current?.(parsed.item);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        console.error('practice preview load failed', { docId, error: caught });
        setError(messageOf(caught, PREVIEW_FALLBACK));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, docId]);

  useEffect(() => {
    if (!sharingRef.current && item) {
      setShared(item.schoolShared ?? false);
    }
  }, [item]);

  async function toggleShare(next: boolean) {
    if (!item || sharingRef.current) return;
    if (next && previewMeta?.hasPublishedPublicNode === false) {
      setPickerError(null);
      setPickerOpen(true);
      return;
    }
    sharingRef.current = true;
    setSharing(true);
    const prev = shared;
    setShared(next);
    try {
      await postSchoolBankSingle({ docId: item.docId, enabled: next }, SHARE_FALLBACK);
      onSharedRef.current?.(item.docId, next);
      toast.success(next ? '已共享到学校题库' : '已取消共享');
    } catch (caught: unknown) {
      console.error('practice preview share failed', { docId: item.docId, next, error: caught });
      setShared(prev);
      if (next && isPublicMindmapNodeRequiredError(caught)) {
        setPickerError(null);
        setPickerOpen(true);
      } else {
        toast.error(messageOf(caught, SHARE_FALLBACK));
      }
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  }

  async function confirmMountAndShare(selectedNodeIds: string[]) {
    if (!item || sharingRef.current) return;
    sharingRef.current = true;
    setPickerSubmitting(true);
    setPickerError(null);
    try {
      await postSchoolBankSingle(
        { docId: item.docId, enabled: true, publicMindmapNodeIds: selectedNodeIds },
        SHARE_FALLBACK,
      );
      setShared(true);
      setPreviewMeta((current) => (current ? { ...current, hasPublishedPublicNode: true } : current));
      onSharedRef.current?.(item.docId, true);
      setPickerOpen(false);
      toast.success('已挂载公共导图节点并共享到学校题库');
    } catch (caught: unknown) {
      console.error('practice preview atomic share failed', { docId: item.docId, selectedNodeIds, error: caught });
      setPickerError(messageOf(caught, SHARE_FALLBACK));
    } finally {
      sharingRef.current = false;
      setPickerSubmitting(false);
    }
  }

  const limits = preview ? limitsText(preview.limits) : null;
  const shownKindLabel = shown ? TEACH_KIND_LABEL[shown.kind] : '';
  const pathText = preview?.item.nodePath.length ? preview.item.nodePath.join(' › ') : null;

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="md:max-w-lg">
          <SheetHeader>
            {shown ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs font-medium text-fg-muted">{shown.pid}</span>
                  <Badge variant="outline" size="sm">{shownKindLabel}</Badge>
                  {shown.difficulty !== null ? <Difficulty level={shown.difficulty} /> : null}
                  {shown.hidden ? <Badge tone="warning" size="sm">隐藏题</Badge> : null}
                  {(onPrev || onNext) ? (
                    <div className="ml-auto flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        aria-label="上一题"
                        disabled={!onPrev}
                        onClick={() => onPrev?.()}
                      >
                        <ArrowUp />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        aria-label="下一题"
                        disabled={!onNext}
                        onClick={() => onNext?.()}
                      >
                        <ArrowDown />
                      </Button>
                    </div>
                  ) : null}
                </div>
                <SheetTitle>{shown.title}</SheetTitle>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
                  {pathText ? <span>{pathText}</span> : null}
                  {shown.ownerName ? <span>{`维护人：${shown.ownerName}`}</span> : null}
                  {previewMeta?.virtualOwner ? (
                    <span>
                      归属虚拟账号：
                      <a
                        href={virtualAccountHref(previewMeta.virtualOwner.uid)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-brand-fg hover:underline"
                      >
                        {previewMeta.virtualOwner.uname}
                      </a>
                    </span>
                  ) : null}
                </div>
              </div>
            ) : (
              <SheetTitle>题目预览</SheetTitle>
            )}
          </SheetHeader>
          <SheetBody>
            <div className="flex flex-col gap-4 px-5 py-4">
              {loading ? <p className="text-sm text-fg-muted">正在加载题面…</p> : null}
              {error ? <Alert tone="danger">{error}</Alert> : null}
              {preview ? (
                <>
                  <MarkdownView content={preview.content} />
                  <ObjectivePreviewBlock preview={preview} />
                  {limits ? <p className="text-xs text-fg-subtle tabular">{limits}</p> : null}
                  {preview.item.tags.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {preview.item.tags.map((tag) => (
                        <Badge key={tag} tone="neutral" size="sm">{tag}</Badge>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}
              <div className="border-t border-line-subtle pt-3">
                <div className="mb-2 text-xs font-medium text-fg-subtle tabular">
                  {`在本练习中出现于 (${occurrences.length} 处)`}
                </div>
                {occurrences.length === 0 ? (
                  <p className="text-xs text-fg-subtle">尚未加入本练习的任何阶段</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {occurrences.map((occ) => (
                      <Button
                        key={occ.stageId}
                        type="button"
                        variant="soft"
                        size="sm"
                        onClick={() => {
                          onJumpToStage?.(occ.stageId);
                          onOpenChange(false);
                        }}
                      >
                        {`阶段 ${occ.stageIndex} · ${occ.stageTitle}`}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </SheetBody>
          {shown ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-line bg-surface-sunken px-5 py-3">
              <Button variant="ghost" size="sm" asChild>
                <a href={problemHref(shown.pid, shown.docId)} target="_blank" rel="noopener noreferrer">
                  <ExternalLink />
                  新标签打开题面
                </a>
              </Button>
              {onSchoolShared && shown.mine ? (
                <label className="inline-flex items-center gap-2 text-xs text-fg">
                  <Switch
                    size="sm"
                    checked={shared}
                    disabled={sharing || pickerSubmitting}
                    aria-label="共享到学校题库"
                    onCheckedChange={(next) => { void toggleShare(next); }}
                  />
                  共享到学校题库
                </label>
              ) : null}
              <span className="flex-1" />
              {addTargetLabel ? (
                alreadyInTarget ? (
                  <Badge tone="success">{`已在「${addTargetLabel}」`}</Badge>
                ) : onAddToTarget ? (
                  <Button type="button" variant="primary" size="sm" onClick={onAddToTarget}>
                    <Plus />
                    {`加入「${addTargetLabel}」`}
                  </Button>
                ) : null
              ) : (
                <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
                  关闭
                </Button>
              )}
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
      {shown ? (
        <PublicMindmapNodePickerDialog
          open={pickerOpen}
          onOpenChange={(nextOpen) => {
            if (!pickerSubmitting) setPickerOpen(nextOpen);
          }}
          problemTitle={`${shown.pid} ${shown.title}`}
          confirmLabel="挂载并共享到学校题库"
          submitting={pickerSubmitting}
          error={pickerError}
          onConfirm={confirmMountAndShare}
        />
      ) : null}
    </>
  );
}
