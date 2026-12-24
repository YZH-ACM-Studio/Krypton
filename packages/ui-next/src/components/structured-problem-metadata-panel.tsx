import { ChevronDown, Tag } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { MultiSelect } from '@/components/ui/multi-select';
import { SimpleSelect } from '@/components/ui/select';
import { DIFFICULTY_LEVELS } from '@/components/ui/verdict';
import { cn } from '@/lib/cn';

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
  visibility: 'hidden' | 'public';
}

export interface StructuredProblemMetadataDocument {
  difficulty?: string | number;
  docId?: string | number;
  hidden?: boolean;
  knowledgeMapId?: unknown;
  knowledgeNodeIds?: unknown[];
  pid?: string | number;
  title?: string;
}

export interface StructuredProblemMetadataState {
  title: string;
  selectedKnowledgeCount: number;
  hasInvalidKnowledge: boolean;
}

interface StructuredProblemMetadataPanelProps {
  pdoc: StructuredProblemMetadataDocument;
  isCreate: boolean;
  locked: boolean;
  knowledgeMaps: KnowledgeMapOption[];
  mindmapOptions: KnowledgeMindmapOption[];
  canUseCustomPid: boolean;
  formDirty?: boolean;
  onMetadataChange: () => void;
  onMetadataStateChange?: (state: StructuredProblemMetadataState) => void;
  layout?: 'sidebar' | 'inline';
  visibilityLockedReason?: string;
  children?: ReactNode;
}

function objectIdString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const objectId = (value as { $oid?: unknown }).$oid;
    if (typeof objectId === 'string') return objectId;
  }
  return String(value || '');
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const normalizedLeft = [...left].sort();
  const normalizedRight = [...right].sort();
  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

export function StructuredProblemMetadataPanel({
  pdoc,
  isCreate,
  locked,
  knowledgeMaps,
  mindmapOptions,
  canUseCustomPid,
  onMetadataChange,
  onMetadataStateChange,
  layout = 'sidebar',
  visibilityLockedReason,
  children,
}: StructuredProblemMetadataPanelProps) {
  const initialKnowledgeMapId = objectIdString(pdoc.knowledgeMapId || (knowledgeMaps.length === 1 ? knowledgeMaps[0].id : ''));
  const initialKnowledgeNodeIds = useMemo(
    () => (Array.isArray(pdoc.knowledgeNodeIds) ? pdoc.knowledgeNodeIds : []).map(objectIdString).filter(Boolean),
    [pdoc.knowledgeNodeIds],
  );
  const [knowledgeMapId, setKnowledgeMapId] = useState(initialKnowledgeMapId);
  const scopedMindmapOptions = mindmapOptions.filter((option) => option.mapId === knowledgeMapId);
  const initialKnowledge = useMemo(() => {
    const byId = new Map(mindmapOptions.map((option) => [option.id, option]));
    return initialKnowledgeNodeIds.map(
      (id): KnowledgeMindmapOption =>
        byId.get(id) || {
          id,
          mapId: initialKnowledgeMapId,
          mapTitle: knowledgeMaps.find((map) => map.id === initialKnowledgeMapId)?.title || '未知导图',
          label: `已失效的知识节点 · ${id}`,
          tags: [],
          invalid: true,
        },
    );
  }, [initialKnowledgeMapId, initialKnowledgeNodeIds, knowledgeMaps, mindmapOptions]);
  const [selectedKnowledge, setSelectedKnowledge] = useState<KnowledgeMindmapOption[]>(initialKnowledge);
  const [hiddenValue, setHiddenValue] = useState(!!pdoc.hidden);
  const [title, setTitle] = useState(String(pdoc.title || ''));
  const [titleTouched, setTitleTouched] = useState(false);
  const hasInvalidKnowledge = selectedKnowledge.some((option) => option.invalid);
  const displayPid = typeof pdoc.pid === 'string' ? pdoc.pid : pdoc.docId ? `P${pdoc.docId}` : '';
  const persistedMapTitle = knowledgeMaps.find((map) => map.id === knowledgeMapId)?.title || '所属导图不可用';
  const knowledgeSelectionChanged =
    knowledgeMapId !== initialKnowledgeMapId ||
    !sameStringSet(
      selectedKnowledge.map((option) => option.id),
      initialKnowledgeNodeIds,
    );
  const submitKnowledgeFields = isCreate || knowledgeSelectionChanged;
  const showKnowledgeMapPicker = isCreate && knowledgeMaps.length !== 1;

  useEffect(() => {
    onMetadataStateChange?.({
      title,
      selectedKnowledgeCount: selectedKnowledge.filter((option) => !option.invalid).length,
      hasInvalidKnowledge,
    });
  }, [hasInvalidKnowledge, onMetadataStateChange, selectedKnowledge, title]);

  return (
    <aside className={cn('min-w-0 space-y-5', layout === 'sidebar' && 'lg:border-l lg:border-line lg:pl-5')} aria-label="题目元数据">
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-fg">标题</span>
        <Input
          name="title"
          value={title}
          required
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
          知识标签
        </span>
        {showKnowledgeMapPicker ? (
          <SimpleSelect
            className="w-full min-w-0 [&>span]:min-w-0"
            name="knowledgeMapId"
            value={knowledgeMapId}
            onValueChange={(next) => {
              if (next === knowledgeMapId) return;
              setKnowledgeMapId(next);
              setSelectedKnowledge([]);
              onMetadataChange();
            }}
            options={[
              ...(knowledgeMaps.length > 1 ? [{ value: '', label: '请选择所属导图' }] : []),
              ...knowledgeMaps.map((map) => ({ value: map.id, label: map.title })),
            ]}
            ariaLabel="所属知识导图"
          />
        ) : isCreate ? (
          <input type="hidden" name="knowledgeMapId" value={knowledgeMapId} />
        ) : (
          <>
            {submitKnowledgeFields ? <input type="hidden" name="knowledgeMapId" value={knowledgeMapId} /> : null}
            <p className="min-w-0 break-words border-y border-line-subtle py-3 text-sm font-medium text-fg">{persistedMapTitle}</p>
          </>
        )}
        <MultiSelect<KnowledgeMindmapOption>
          options={scopedMindmapOptions}
          value={selectedKnowledge}
          onChange={(next) => {
            setSelectedKnowledge(next);
            onMetadataChange();
          }}
          getKey={(option) => option.id}
          getLabel={(option) => option.label}
          getDescription={(option) => (option.invalid ? '节点已失效，请移除并重新选择' : option.tags.join(' / '))}
          renderChip={(option) => <span className={option.invalid ? 'min-w-0 break-words text-danger-fg' : 'min-w-0 break-words'}>{option.label}</span>}
          name={submitKnowledgeFields ? 'knowledgeNodeIds' : undefined}
          placeholder="从知识导图选择，可多选"
          emptyText="没有匹配的知识节点"
          disabled={!knowledgeMapId}
        />
        <p className="text-xs text-fg-subtle">保存时由服务端重新物化所选节点及其带标签祖先；不接受自由标签。</p>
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
          defaultValue={String(pdoc.difficulty || 0)}
          options={DIFFICULTY_LEVELS.map((d) => ({ value: String(d.value), label: d.label }))}
          onValueChange={onMetadataChange}
          ariaLabel="题目难度"
        />
      </label>

      {isCreate ? (
        <Alert tone="neutral">新题首次保存固定为隐藏，检查完成后再发布。</Alert>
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
          <input type="hidden" name="hidden" value={hiddenValue ? 'true' : 'false'} />
          <Switch
            checked={hiddenValue}
            aria-label="隐藏题目"
            onCheckedChange={(checked) => {
              setHiddenValue(checked);
              onMetadataChange();
            }}
          />
          <span>隐藏题目</span>
        </label>
      )}
      {locked ? (
        <Alert tone="warning">题目结构已锁定；本侧元数据仍可保存，但题号不可修改。</Alert>
      ) : null}
      {children}
    </aside>
  );
}
