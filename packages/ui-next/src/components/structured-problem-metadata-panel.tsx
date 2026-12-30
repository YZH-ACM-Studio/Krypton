import { isRecord } from '@hydrooj/common';
import { ChevronDown, Globe2, Tag } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PublicMindmapNodePickerDialog } from '@/components/mindmap/public-node-picker-dialog';
import { Alert } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { MultiSelect } from '@/components/ui/multi-select';
import { SimpleSelect } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { DIFFICULTY_LEVELS } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';
import {
  isPublicMindmapNodeRequiredError,
  postSchoolBankSingle,
} from '@/pages/teach/api';

export interface KnowledgeMindmapOption {
  id: string;
  mapId: string;
  mapTitle: string;
  label: string;
  tags: string[];
  invalid?: boolean;
}

export interface KnowledgeMapOption {
  id: string;
  title: string;
  visibility: 'hidden' | 'public' | 'teachers_only';
}

export interface StructuredProblemMetadataDocument {
  archivedAt?: unknown;
  difficulty?: string | number;
  docId?: string | number;
  hidden?: boolean;
  /** @deprecated Multi-public-map selection replaces single knowledgeMapId. */
  knowledgeMapId?: unknown;
  knowledgeNodeIds?: unknown[];
  pid?: string | number;
  schoolBank?: unknown;
  title?: string;
}

export interface StructuredProblemMetadataState {
  title: string;
  selectedKnowledgeCount: number;
  hasInvalidKnowledge: boolean;
  hidden?: boolean;
  inSchoolBank?: boolean;
}

interface StructuredProblemMetadataPanelProps {
  pdoc: StructuredProblemMetadataDocument;
  isCreate: boolean;
  locked: boolean;
  /** @deprecated Retained optional for callers; nodes now span all published public mindmaps. */
  knowledgeMaps?: KnowledgeMapOption[];
  mindmapOptions: KnowledgeMindmapOption[];
  canUseCustomPid: boolean;
  canToggleSchoolBank?: boolean;
  inSchoolBank?: boolean;
  hasPublishedPublicNode?: boolean;
  formDirty?: boolean;
  onMetadataChange: () => void;
  onMetadataStateChange?: (state: StructuredProblemMetadataState) => void;
  layout?: 'sidebar' | 'inline';
  visibilityLockedReason?: string;
  canEditMetadata?: boolean;
  canEditTags?: boolean;
  canPublish?: boolean;
  children?: ReactNode;
}

const SHARE_FALLBACK = '共享到学校题库失败';

function objectIdString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const objectId = (value as { $oid?: unknown }).$oid;
    if (typeof objectId === 'string') return objectId;
  }
  return String(value || '');
}

function parseDocId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const normalizedLeft = [...left].sort();
  const normalizedRight = [...right].sort();
  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function readWindowSchoolBankFlags(pdoc: StructuredProblemMetadataDocument): {
  canToggleSchoolBank?: boolean;
  inSchoolBank?: boolean;
  hasPublishedPublicNode?: boolean;
} {
  if (typeof window === 'undefined') return {};
  const pageData = window.__KRYPTON_BOOTSTRAP__?.page?.data;
  if (!isRecord(pageData) || pageData.pdoc !== pdoc) return {};
  return {
    ...(typeof pageData.canToggleSchoolBank === 'boolean' ? { canToggleSchoolBank: pageData.canToggleSchoolBank } : {}),
    ...(typeof pageData.inSchoolBank === 'boolean' ? { inSchoolBank: pageData.inSchoolBank } : {}),
    ...(typeof pageData.hasPublishedPublicNode === 'boolean' ? { hasPublishedPublicNode: pageData.hasPublishedPublicNode } : {}),
  };
}

export function StructuredProblemMetadataPanel({
  pdoc,
  isCreate,
  locked,
  mindmapOptions,
  canUseCustomPid,
  canToggleSchoolBank: canToggleSchoolBankProp,
  inSchoolBank: inSchoolBankProp,
  hasPublishedPublicNode: hasPublishedPublicNodeProp,
  onMetadataChange,
  onMetadataStateChange,
  layout = 'sidebar',
  visibilityLockedReason,
  canEditMetadata = true,
  canEditTags = true,
  canPublish = true,
  children,
}: StructuredProblemMetadataPanelProps) {
  const windowFlags = readWindowSchoolBankFlags(pdoc);
  const canToggleSchoolBank = canToggleSchoolBankProp ?? windowFlags.canToggleSchoolBank ?? false;
  const initialSchoolBank = inSchoolBankProp ?? windowFlags.inSchoolBank ?? Boolean(pdoc.schoolBank);
  const initialKnowledgeNodeIds = useMemo(
    () => (Array.isArray(pdoc.knowledgeNodeIds) ? pdoc.knowledgeNodeIds : []).map(objectIdString).filter(Boolean),
    [pdoc.knowledgeNodeIds],
  );
  const optionById = useMemo(() => new Map(mindmapOptions.map((option) => [option.id, option])), [mindmapOptions]);
  const initialKnowledge = useMemo(
    () =>
      initialKnowledgeNodeIds.map(
        (id): KnowledgeMindmapOption =>
          optionById.get(id) || {
            id,
            mapId: '',
            mapTitle: '未知导图',
            label: `已失效的知识节点 · ${id}`,
            tags: [],
            invalid: true,
          },
      ),
    [initialKnowledgeNodeIds, optionById],
  );
  const [selectedKnowledge, setSelectedKnowledge] = useState<KnowledgeMindmapOption[]>(initialKnowledge);
  const [persistedKnowledgeIds, setPersistedKnowledgeIds] = useState<string[]>(initialKnowledgeNodeIds);
  const [hiddenValue, setHiddenValue] = useState(isCreate || !!pdoc.hidden);
  const [schoolBankEnabled, setSchoolBankEnabled] = useState(initialSchoolBank);
  const [schoolBankBusy, setSchoolBankBusy] = useState(false);
  const [schoolBankError, setSchoolBankError] = useState<string | null>(null);
  const [hasPublishedPublicNode, setHasPublishedPublicNode] = useState<boolean>(
    hasPublishedPublicNodeProp ?? windowFlags.hasPublishedPublicNode ?? initialKnowledge.some((item) => !item.invalid),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSubmitting, setPickerSubmitting] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const schoolBankBusyRef = useRef(false);
  const [title, setTitle] = useState(String(pdoc.title || ''));
  const [titleTouched, setTitleTouched] = useState(false);
  const hasInvalidKnowledge = selectedKnowledge.some((option) => option.invalid);
  const validSelectedCount = selectedKnowledge.filter((option) => !option.invalid).length;
  const docIdNumber = parseDocId(pdoc.docId);
  const displayPid = typeof pdoc.pid === 'string' ? pdoc.pid : pdoc.docId ? `P${pdoc.docId}` : '';
  const knowledgeSelectionChanged = !sameStringSet(
    selectedKnowledge.map((option) => option.id),
    persistedKnowledgeIds,
  );
  const submitKnowledgeFields = isCreate || knowledgeSelectionChanged;
  const requiresPublicNode = !isCreate && (!hiddenValue || schoolBankEnabled);
  const showSchoolBankToggle = !isCreate && !pdoc.archivedAt && docIdNumber !== null && canToggleSchoolBank;

  useEffect(() => {
    onMetadataStateChange?.({
      title,
      selectedKnowledgeCount: validSelectedCount,
      hasInvalidKnowledge,
      hidden: hiddenValue,
      inSchoolBank: schoolBankEnabled,
    });
  }, [hasInvalidKnowledge, hiddenValue, onMetadataStateChange, schoolBankEnabled, title, validSelectedCount]);

  async function toggleSchoolBank(next: boolean) {
    if (docIdNumber === null || schoolBankBusyRef.current) return;
    setSchoolBankError(null);
    if (next && !hasPublishedPublicNode && validSelectedCount === 0) {
      setPickerError(null);
      setPickerOpen(true);
      return;
    }
    schoolBankBusyRef.current = true;
    setSchoolBankBusy(true);
    const prev = schoolBankEnabled;
    setSchoolBankEnabled(next);
    try {
      await postSchoolBankSingle({ docId: docIdNumber, enabled: next }, SHARE_FALLBACK);
      toast.success(next ? '已公开到学校题库' : '已取消公开到学校题库');
    } catch (caught: unknown) {
      setSchoolBankEnabled(prev);
      if (next && isPublicMindmapNodeRequiredError(caught)) {
        setPickerError(null);
        setPickerOpen(true);
      } else {
        const message = caught instanceof Error && caught.message.trim() ? caught.message : SHARE_FALLBACK;
        setSchoolBankError(message);
        toast.error(message);
      }
    } finally {
      schoolBankBusyRef.current = false;
      setSchoolBankBusy(false);
    }
  }

  async function confirmMountPublicNodes(selectedNodeIds: string[]) {
    if (docIdNumber === null || schoolBankBusyRef.current) return;
    schoolBankBusyRef.current = true;
    setPickerSubmitting(true);
    setPickerError(null);
    setSchoolBankError(null);
    try {
      const result = await postSchoolBankSingle(
        { docId: docIdNumber, enabled: true, publicMindmapNodeIds: selectedNodeIds },
        SHARE_FALLBACK,
      );
      const nextNodeIds = result.knowledgeNodeIds && result.knowledgeNodeIds.length > 0
        ? result.knowledgeNodeIds
        : [...new Set([...persistedKnowledgeIds, ...selectedNodeIds])];
      setPersistedKnowledgeIds(nextNodeIds);
      setSelectedKnowledge(
        nextNodeIds.map(
          (id): KnowledgeMindmapOption =>
            optionById.get(id) || {
              id,
              mapId: '',
              mapTitle: '公共知识导图',
              label: id,
              tags: [],
            },
        ),
      );
      setHasPublishedPublicNode(true);
      setSchoolBankEnabled(true);
      setPickerOpen(false);
      toast.success('已挂载公共导图节点并公开到学校题库');
    } catch (caught: unknown) {
      setPickerError(caught instanceof Error && caught.message.trim() ? caught.message : SHARE_FALLBACK);
    } finally {
      schoolBankBusyRef.current = false;
      setPickerSubmitting(false);
    }
  }

  return (
    <aside className={cn('min-w-0 space-y-5', layout === 'sidebar' && 'lg:border-l lg:border-line lg:pl-5')} aria-label="题目元数据">
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-fg">标题</span>
        <Input
          name="title"
          value={title}
          required={canEditMetadata}
          readOnly={!canEditMetadata}
          disabled={!canEditMetadata}
          pattern=".*\S.*"
          aria-invalid={titleTouched && !title.trim() ? true : undefined}
          onBlur={(event) => setTitleTouched(!event.currentTarget.value.trim())}
          onChange={(event) => {
            const next = event.currentTarget.value;
            setTitle(next);
            event.currentTarget.setCustomValidity(next.trim() ? '' : '请输入题目标题');
            if (titleTouched && next.trim()) setTitleTouched(false);
          }}
          onInvalid={(event) => {
            event.currentTarget.setCustomValidity(event.currentTarget.value.trim() ? '' : '请输入题目标题');
            setTitleTouched(true);
          }}
        />
        {titleTouched ? (
          <span role="alert" className="text-xs text-danger-fg">
            标题不能为空。
          </span>
        ) : null}
      </label>

      <section className="space-y-1.5" aria-labelledby="structured-pid-label">
        <span id="structured-pid-label" className="text-sm font-medium text-fg">
          题目编号
        </span>
        {canUseCustomPid ? (
          <details className="group border-y border-line-subtle py-2">
            <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 text-xs text-fg-subtle">
              <span className="min-w-0 break-words">{isCreate ? '自动分配；管理员可展开自定义' : displayPid || '自动编号'}</span>
              <ChevronDown className="size-3.5 shrink-0 text-fg-subtle transition-transform duration-(--dur-2) ease-(--ease-out) group-open:rotate-180" aria-hidden="true" />
            </summary>
            <Input
              name="pid"
              defaultValue={typeof pdoc.pid === 'string' ? pdoc.pid : ''}
              placeholder="留空自动分配，如 P1001"
              pattern="^(?:[a-z0-9]{1,10}-)?[a-zA-Z][a-zA-Z0-9]*$"
              disabled={locked}
              className="mt-2"
            />
          </details>
        ) : (
          <p className="border-y border-line-subtle py-3 text-xs text-fg-subtle">
            {isCreate ? '保存时由系统自动分配' : displayPid || '系统自动编号'}
          </p>
        )}
      </section>

      <section className="min-w-0 space-y-1.5" role="group" aria-labelledby="structured-knowledge-label">
        <span id="structured-knowledge-label" className="flex items-center gap-1.5 text-sm font-medium text-fg">
          <Tag className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
          公共知识节点
        </span>
        <MultiSelect<KnowledgeMindmapOption>
          options={mindmapOptions}
          disabled={!canEditTags}
          value={selectedKnowledge}
          onChange={(next) => {
            setSelectedKnowledge(next);
            onMetadataChange();
          }}
          getKey={(option) => option.id}
          getLabel={(option) => option.label}
          getDescription={(option) =>
            option.invalid
              ? '节点已失效，请移除并重新选择'
              : option.tags.length > 0
                ? option.tags.join(' / ')
                : option.mapTitle
          }
          renderChip={(option) => (
            <span className={option.invalid ? 'min-w-0 break-words text-danger-fg' : 'min-w-0 break-words'}>
              {option.label}
            </span>
          )}
          name={submitKnowledgeFields ? 'knowledgeNodeIds' : undefined}
          placeholder="从公共知识导图选择，支持跨导图多选（私人隐藏题可留空）"
          emptyText="没有匹配的公共知识节点"
        />
        <p className="text-xs text-fg-subtle">
          {requiresPublicNode
            ? '已公开或已开启「公开到学校题库」的题目至少需保留 1 个已发布公共导图节点；保存时服务端重新物化标签。'
            : '私人隐藏题可暂不挂载公共节点；保存时由服务端根据所选公共节点重新物化标签，不接受自由标签。'}
        </p>
        {requiresPublicNode && validSelectedCount === 0 ? (
          <p role="alert" className="text-xs text-danger-fg">
            已公开或已开启「公开到学校题库」的题目至少需保留 1 个已发布公共导图节点。
          </p>
        ) : null}
        {hasInvalidKnowledge ? (
          <p role="alert" className="text-xs text-danger-fg">
            原选择中有已删除或不可选的节点；请移除并重新选择后再保存。
          </p>
        ) : null}
      </section>

      <label className="block min-w-0 space-y-1.5">
        <span className="text-sm font-medium text-fg">难度</span>
        <SimpleSelect
          className="w-full min-w-0 [&>span]:min-w-0"
          name="difficulty"
          disabled={!canEditMetadata}
          defaultValue={String(pdoc.difficulty || 0)}
          options={DIFFICULTY_LEVELS.map((d) => ({ value: String(d.value), label: d.label }))}
          onValueChange={onMetadataChange}
          ariaLabel="题目难度"
        />
      </label>

      {isCreate ? (
        <Alert tone="neutral">新题首次保存固定为隐藏，检查完成后再发布或公开到学校题库。</Alert>
      ) : visibilityLockedReason ? (
        <div className="space-y-2 border-y border-line-subtle py-2">
          <input type="hidden" name="hidden" value="true" />
          <label className="flex min-h-10 items-center gap-2 text-sm text-fg-disabled">
            <Switch checked disabled />
            <span>隐藏题目</span>
          </label>
          <Alert tone="neutral">{visibilityLockedReason}</Alert>
        </div>
      ) : (
        <label className="flex min-h-10 cursor-pointer items-center gap-2 border-y border-line-subtle py-2 text-sm text-fg">
          {canPublish ? <input type="hidden" name="hidden" value={hiddenValue ? 'true' : 'false'} /> : null}
          <Switch
            checked={hiddenValue}
            disabled={!canPublish}
            aria-label="隐藏题目"
            onCheckedChange={(checked) => {
              setHiddenValue(checked);
              onMetadataChange();
            }}
          />
          <span>隐藏题目</span>
        </label>
      )}

      {showSchoolBankToggle ? (
        <div className="space-y-2 rounded-lg border border-line bg-surface-sunken p-3">
          <label className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium text-fg">
            <span className="inline-flex items-center gap-1.5">
              <Globe2 className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
              <span>公开到学校题库</span>
            </span>
            <Switch
              size="sm"
              checked={schoolBankEnabled}
              disabled={schoolBankBusy || pickerSubmitting}
              aria-label="公开到学校题库"
              onCheckedChange={(checked) => {
                void toggleSchoolBank(checked);
              }}
            />
          </label>
          <p className="text-xs text-fg-subtle">
            本域教师组卷可见，学生不可见；开启前需至少挂载 1 个已发布的公共知识导图节点。
          </p>
          {schoolBankError ? <Alert tone="danger">{schoolBankError}</Alert> : null}
        </div>
      ) : null}

      {locked ? (
        <Alert tone="warning">题目结构已锁定；本侧元数据仍可保存，但题号不可修改。</Alert>
      ) : null}
      {children}

      {showSchoolBankToggle ? (
        <PublicMindmapNodePickerDialog
          open={pickerOpen}
          onOpenChange={(nextOpen) => {
            if (!pickerSubmitting) setPickerOpen(nextOpen);
          }}
          problemTitle={title.trim() || displayPid}
          initialSelectedNodeIds={selectedKnowledge.filter((item) => !item.invalid).map((item) => item.id)}
          confirmLabel="挂载并公开到学校题库"
          submitting={pickerSubmitting}
          error={pickerError}
          onConfirm={confirmMountPublicNodes}
        />
      ) : null}
    </aside>
  );
}
