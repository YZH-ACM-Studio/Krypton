import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { teachPath, type BasicObjectiveKind } from '@hydrooj/common';
import { ArrowLeft, PanelRightClose, PanelRightOpen, Undo2 } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/dialog';
import { StatusDot } from '@/components/ui/display';
import { Popover } from '@/components/ui/menu';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Toolbar, Workspace } from '@/components/ui/page';
import { toast } from '@/components/ui/toast';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { cn } from '@/lib/cn';
import type { TeachBankItem, TeachComposePayload } from '../model';
import {
  paperChangeCount,
  paperFromPayload,
  paperItemKey,
  type PaperItem,
} from '../paper';
import {
  computePracticeTotals,
  describePracticeChanges,
  practiceSummaryText,
} from '../practice-model';
import {
  initialPracticeDraftState,
  practiceDraftReducer,
} from '../practice-draft';
import { PracticePreviewSheet, type PracticePreviewTarget } from '../practice-preview-sheet';
import { ObjectiveSheet } from './objective-sheet';
import { PracticeBankPane } from './practice-bank-pane';
import { PracticeDeleteStageDialog, PracticeStagePrereqDialog } from './practice-stage-dialogs';
import { PracticeStageEditorPane } from './practice-stage-editor';
import { PracticeStageOutline } from './practice-stage-outline';
import { saveComposition } from './save';

type MobilePane = 'stages' | 'editor' | 'bank';

interface DragPreviewCard {
  pid: string;
  title: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stageIdFromQuery(): number | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('stage');
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function bankToPaperItem(item: TeachBankItem): PaperItem {
  return {
    docId: item.docId,
    pid: item.pid,
    title: item.title,
    kind: item.kind,
    score: null,
    hidden: item.hidden,
    difficulty: item.difficulty,
    stageId: null,
  };
}

function collisionRank(id: string | number): number {
  const text = String(id);
  if (text.startsWith('stage:')) return 0;
  if (text.startsWith('paper:')) return 1;
  if (text.startsWith('editor-stage:')) return 2;
  if (text === 'bank-pane') return 3;
  return 4;
}

const practiceCollisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return [];
  return hits.slice().sort((left, right) => collisionRank(left.id) - collisionRank(right.id));
};

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return fallback;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

export function PracticeComposeWorkspace({ payload }: { payload: TeachComposePayload }): ReactElement {
  const { container } = payload;
  const [state, dispatch] = useReducer(
    practiceDraftReducer,
    payload,
    (loaded) => initialPracticeDraftState(
      paperFromPayload(loaded.paper, loaded.container),
      stageIdFromQuery(),
    ),
  );

  const [mobilePane, setMobilePane] = useState<MobilePane>('editor');
  const [bankOpen, setBankOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [highlightedKeys, setHighlightedKeys] = useState<Set<string>>(() => new Set());
  const [prereqStageId, setPrereqStageId] = useState<number | null>(null);
  const [deleteStageId, setDeleteStageId] = useState<number | null>(null);
  const [objectiveSheet, setObjectiveSheet] = useState<{ kind: BasicObjectiveKind; nodeId: string | null } | null>(null);
  const [previewState, setPreviewState] = useState<{
    item: PracticePreviewTarget;
    source: 'editor' | 'bank';
    contextStageId: number;
  } | null>(null);
  const [dragCard, setDragCard] = useState<DragPreviewCard | null>(null);
  const [problemDragActive, setProblemDragActive] = useState(false);

  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const bankCacheRef = useRef(new Map<number, TeachBankItem>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const stages = state.current.stages ?? [];
  const totals = useMemo(() => computePracticeTotals(state.current), [state.current]);
  const changeCount = paperChangeCount(state.base, state.current);
  const changeDescriptions = useMemo(() => describePracticeChanges(state.base, state.current), [state.base, state.current]);
  const { allowNavigation, guardDialog } = useUnsavedChangesGuard(changeCount > 0 || objectiveSheet !== null);

  const activeStage = stages.find((stage) => stage.id === state.activeStageId) ?? stages[0];
  const activeStageIndex = activeStage ? stages.findIndex((stage) => stage.id === activeStage.id) + 1 : 1;
  const activeStageItems = useMemo(
    () => (activeStage ? state.current.items.filter((item) => item.stageId === activeStage.id) : []),
    [state.current.items, activeStage],
  );
  const selectedInStageSet = useMemo(() => new Set(state.selectedInStage), [state.selectedInStage]);
  const bankSelectionSet = useMemo(() => new Set(state.bankSelection), [state.bankSelection]);
  const targetStageItemsSet = useMemo(
    () => new Set(state.current.items.filter((item) => item.stageId === state.targetStageId).map((item) => item.docId)),
    [state.current.items, state.targetStageId],
  );
  const targetStage = stages.find((stage) => stage.id === state.targetStageId) ?? activeStage;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      if (state.history.length === 0 || savingRef.current) return;
      event.preventDefault();
      dispatch({ type: 'undo' });
      toast.info('已撤销上一步操作');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.history.length]);

  const flashHighlight = (stageId: number, docIds: readonly number[]) => {
    const keys = docIds.map((id) => `${stageId}:${id}`);
    setHighlightedKeys((current) => {
      const next = new Set(current);
      for (const key of keys) next.add(key);
      return next;
    });
    window.setTimeout(() => {
      if (!mountedRef.current) return;
      setHighlightedKeys((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      });
    }, 1200);
  };

  const rememberBankItems = (items: readonly TeachBankItem[]) => {
    for (const item of items) bankCacheRef.current.set(item.docId, item);
  };

  const addBankItemsToStage = (items: readonly TeachBankItem[], stageId: number, beforeDocId: number | null = null) => {
    if (items.length === 0 || savingRef.current) return;
    rememberBankItems(items);
    const existing = new Set(state.current.items.filter((entry) => entry.stageId === stageId).map((entry) => entry.docId));
    const fresh = items.filter((item) => !existing.has(item.docId));
    if (fresh.length === 0) {
      toast.info('所选题目已在目标阶段中');
      return;
    }
    dispatch({
      type: 'addItems',
      items: fresh.map(bankToPaperItem),
      stageId,
      beforeDocId,
    });
    flashHighlight(stageId, fresh.map((item) => item.docId));
    const stageIdx = stages.findIndex((entry) => entry.id === stageId) + 1;
    const stageTitle = stages.find((entry) => entry.id === stageId)?.title ?? '';
    toast.success(`已加入 ${fresh.length} 道到「阶段 ${stageIdx} · ${stageTitle}」`);
  };

  const destination = teachPath(container.type, container.id, 'problems');

  const leave = async () => {
    if (savingRef.current) return;
    if (changeCount > 0) {
      const confirmed = await confirmDialog(`有 ${changeCount} 项修改还没保存，离开后会丢失。`, {
        title: '放弃未保存的修改？',
        confirmLabel: '放弃并离开',
        destructive: true,
      });
      if (!confirmed || !mountedRef.current) return;
    }
    allowNavigation();
    window.location.assign(destination);
  };

  const handleSave = async () => {
    if (savingRef.current || changeCount === 0) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const snapshot = state.current;
      await saveComposition({ type: 'practice', id: container.id, current: snapshot });
      if (!mountedRef.current) return;
      dispatch({ type: 'saved', paper: snapshot });
      toast.success('已保存');
    } catch (caught: unknown) {
      console.error('practice compose save failed', { id: container.id, error: caught });
      if (mountedRef.current) setSaveError(messageOf(caught, '保存失败'));
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const onDragStart = (event: DragStartEvent) => {
    const data: unknown = event.active.data.current;
    if (!isRecord(data)) return;
    if (data.from === 'bank' && isRecord(data.item)) {
      const pid = typeof data.item.pid === 'string' ? data.item.pid : '';
      const title = typeof data.item.title === 'string' ? data.item.title : '';
      setDragCard({ pid, title });
      setProblemDragActive(true);
      return;
    }
    if (data.from === 'paper' && typeof data.docId === 'number') {
      const found = state.current.items.find((item) => item.docId === data.docId);
      if (found) setDragCard({ pid: found.pid, title: found.title });
      setProblemDragActive(true);
      return;
    }
    if (data.from === 'stage' && typeof data.stageId === 'number') {
      const idx = stages.findIndex((stage) => stage.id === data.stageId);
      const found = stages[idx];
      if (found) setDragCard({ pid: `阶段 ${idx + 1}`, title: found.title });
    }
  };

  const onDragEnd = (event: DragEndEvent) => {
    setDragCard(null);
    setProblemDragActive(false);
    const over = event.over;
    if (!over) return;
    const data: unknown = event.active.data.current;
    if (!isRecord(data)) return;
    const overId = String(over.id);

    if (data.from === 'stage' && typeof data.stageId === 'number') {
      if (!overId.startsWith('stage:')) return;
      const targetId = Number(overId.slice('stage:'.length));
      const targetIndex = stages.findIndex((stage) => stage.id === targetId);
      if (targetIndex >= 0) dispatch({ type: 'reorderStage', stageId: data.stageId, targetIndex });
      return;
    }

    if (data.from === 'bank' && isRecord(data.item) && typeof data.item.docId === 'number') {
      const bankItem = bankCacheRef.current.get(data.item.docId) ?? (data.item as unknown as TeachBankItem);
      if (overId === 'bank-pane') return;
      if (overId.startsWith('stage:')) {
        addBankItemsToStage([bankItem], Number(overId.slice('stage:'.length)));
        return;
      }
      if (overId.startsWith('editor-stage:')) {
        addBankItemsToStage([bankItem], Number(overId.slice('editor-stage:'.length)));
        return;
      }
      if (overId.startsWith('paper:')) {
        const hit = state.current.items.find((item) => `paper:${paperItemKey(item)}` === overId);
        if (hit && hit.stageId !== null) {
          addBankItemsToStage([bankItem], hit.stageId, hit.docId);
        }
      }
      return;
    }

    if (data.from === 'paper' && typeof data.docId === 'number' && typeof data.stageId === 'number') {
      const sourceStageId = data.stageId;
      const docId = data.docId;
      if (overId === 'bank-pane') {
        dispatch({ type: 'removeItems', docIds: [docId], stageId: sourceStageId });
        return;
      }
      if (overId.startsWith('stage:')) {
        const targetId = Number(overId.slice('stage:'.length));
        if (targetId === sourceStageId) return;
        const movingIds = selectedInStageSet.has(docId) && state.selectedInStage.length > 1
          ? [...state.selectedInStage]
          : [docId];
        dispatch({ type: 'transferItems', docIds: movingIds, fromStageId: sourceStageId, toStageId: targetId, mode: 'move' });
        toast.success(`已移入「${stages.find((stage) => stage.id === targetId)?.title ?? ''}」`);
        return;
      }
      if (overId.startsWith('paper:')) {
        const hit = state.current.items.find((item) => `paper:${paperItemKey(item)}` === overId);
        if (!hit || hit.stageId !== sourceStageId || hit.docId === docId) return;
        dispatch({ type: 'moveItemWithinStage', stageId: sourceStageId, docId, beforeDocId: hit.docId });
      }
    }
  };

  const focusStageTitle = (stageId: number) => {
    dispatch({ type: 'selectStage', stageId });
    setMobilePane('editor');
    window.setTimeout(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }, 0);
  };

  const prereqStageIndex = prereqStageId !== null
    ? stages.findIndex((stage) => stage.id === prereqStageId) + 1
    : 1;
  const prereqStage = prereqStageId !== null
    ? stages.find((stage) => stage.id === prereqStageId) ?? null
    : null;

  const deleteStageIndex = deleteStageId !== null
    ? stages.findIndex((stage) => stage.id === deleteStageId) + 1
    : 1;
  const deleteStage = deleteStageId !== null
    ? stages.find((stage) => stage.id === deleteStageId) ?? null
    : null;

  // Siblings for preview sheet
  const previewSiblings = useMemo(() => {
    if (!previewState || previewState.source !== 'editor') return [];
    return state.current.items.filter((item) => item.stageId === previewState.contextStageId);
  }, [previewState, state.current.items]);
  const previewPos = previewState
    ? previewSiblings.findIndex((item) => item.docId === previewState.item.docId)
    : -1;
  const prevItem = previewPos > 0 ? previewSiblings[previewPos - 1] ?? null : null;
  const nextItem = previewPos >= 0 && previewPos < previewSiblings.length - 1
    ? previewSiblings[previewPos + 1] ?? null
    : null;

  const gridClass = bankOpen
    ? 'grid min-h-0 flex-1 overflow-hidden lg:grid-cols-[15rem_minmax(0,1fr)_24rem]'
    : 'grid min-h-0 flex-1 overflow-hidden lg:grid-cols-[15rem_minmax(0,1fr)]';

  return (
    <Workspace>
      <Toolbar
        className="h-auto min-h-10 shrink-0 flex-wrap border-b border-line bg-surface px-2"
        end={(
          <>
            {changeCount > 0 ? (
              <Popover
                placement="bottom-end"
                className="w-72 p-3"
                trigger={(props) => (
                  <Button type="button" variant="ghost" size="sm" className="text-warning-fg" {...props}>
                    <StatusDot tone="warning" />
                    <span aria-live="polite" className="tabular">{`${changeCount} 项修改未保存`}</span>
                  </Button>
                )}
              >
                <div className="flex flex-col gap-1.5 text-xs">
                  <div className="font-semibold text-fg">{`待保存改动（${changeDescriptions.length}）`}</div>
                  <div className="flex flex-col gap-1 text-fg-muted">
                    {changeDescriptions.map((line, idx) => (
                      <div key={idx}>{`· ${line}`}</div>
                    ))}
                  </div>
                </div>
              </Popover>
            ) : (
              <span aria-live="polite" className="invisible inline-flex items-center gap-1.5 text-sm whitespace-nowrap">
                <StatusDot tone="warning" />
                0 项修改未保存
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={state.history.length === 0 || saving}
              onClick={() => {
                dispatch({ type: 'undo' });
                toast.info('已撤销上一步操作');
              }}
            >
              <Undo2 />
              撤销
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setBankOpen((open) => !open)}
            >
              {bankOpen ? <PanelRightClose /> : <PanelRightOpen />}
              {bankOpen ? '收起题库' : '展开题库'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={changeCount === 0 || saving}
              onClick={() => {
                void confirmDialog('工作区会还原到上次保存的阶段结构与题目列表。', {
                  title: '放弃全部未保存修改？',
                  confirmLabel: '放弃修改',
                  destructive: true,
                }).then((confirmed) => {
                  if (confirmed && mountedRef.current) {
                    dispatch({ type: 'discard' });
                    toast.info('已还原为上次保存状态');
                  }
                });
              }}
            >
              放弃修改
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={changeCount === 0 || saving}
              loading={saving}
              onClick={() => { void handleSave(); }}
            >
              保存
            </Button>
          </>
        )}
      >
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { void leave(); }}>
          <ArrowLeft />
          返回工作台
        </Button>
        <span className="min-w-0 truncate text-sm font-semibold text-fg">{container.title}</span>
        <Badge variant="outline" size="sm">练习</Badge>
        <span className="shrink-0 text-sm whitespace-nowrap text-fg-muted tabular">{practiceSummaryText(state.current)}</span>
      </Toolbar>

      {saveError !== null ? (
        <div className="shrink-0 border-b border-line px-3 py-2">
          <Alert tone="danger" onDismiss={() => setSaveError(null)}>{saveError}</Alert>
        </div>
      ) : null}

      <div className="shrink-0 border-b border-line px-2 py-2 lg:hidden">
        <MiniTabs<MobilePane>
          fullWidth
          size="sm"
          aria-label="切换编辑区域"
          value={mobilePane}
          onValueChange={(next) => {
            setMobilePane(next);
            if (next === 'bank') setBankOpen(true);
          }}
          items={[
            { value: 'stages', label: '阶段', count: stages.length },
            { value: 'editor', label: '当前阶段', count: activeStageItems.length },
            { value: 'bank', label: '题库' },
          ]}
        />
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={practiceCollisionDetection}
        onDragStart={onDragStart}
        onDragCancel={() => {
          setDragCard(null);
          setProblemDragActive(false);
        }}
        onDragEnd={onDragEnd}
      >
        {/* ds-allow DS004: 练习工作区三栏布局左大纲 15rem、中区自适应、右题库 24rem */}
        <div className={gridClass}>
          <div className={cn('h-full min-h-0 min-w-0 flex-col', mobilePane === 'stages' ? 'flex' : 'hidden', 'lg:flex')}>
            <PracticeStageOutline
              stages={stages}
              items={state.current.items}
              activeStageId={activeStage?.id ?? state.activeStageId}
              problemDragActive={problemDragActive}
              onSelectStage={(stageId) => {
                dispatch({ type: 'selectStage', stageId });
                setMobilePane('editor');
              }}
              onAddStage={() => {
                dispatch({ type: 'addStage' });
                setMobilePane('editor');
                toast.success('已新建阶段');
                window.setTimeout(() => {
                  titleInputRef.current?.focus();
                  titleInputRef.current?.select();
                }, 0);
              }}
              onRenameStage={focusStageTitle}
              onEditPrereqs={(stageId) => setPrereqStageId(stageId)}
              onReorderStage={(stageId, targetIndex) => dispatch({ type: 'reorderStage', stageId, targetIndex })}
              onClearStage={(stageId) => {
                const stage = stages.find((entry) => entry.id === stageId);
                if (!stage) return;
                dispatch({ type: 'clearStage', stageId });
                toast.info(`已清空「${stage.title}」的题目`);
              }}
              onDeleteStage={(stageId) => setDeleteStageId(stageId)}
            />
          </div>

          <div className={cn('h-full min-h-0 min-w-0 flex-col', mobilePane === 'editor' ? 'flex' : 'hidden', 'lg:flex')}>
            {activeStage ? (
              <PracticeStageEditorPane
                stage={activeStage}
                stageIndex={activeStageIndex}
                stages={stages}
                stageItems={activeStageItems}
                occurrences={totals.occurrences}
                selectedDocIds={selectedInStageSet}
                highlightedKeys={highlightedKeys}
                titleInputRef={titleInputRef}
                bankOpen={bankOpen}
                onOpenBank={() => {
                  setBankOpen(true);
                  setMobilePane('bank');
                }}
                onRenameStage={(stageId, title, recordHistory) => dispatch({
                  type: 'renameStage',
                  stageId,
                  title,
                  recordHistory,
                })}
                onOpenPrereqs={(stageId) => setPrereqStageId(stageId)}
                onSortStage={(stageId, by) => {
                  dispatch({ type: 'sortStage', stageId, by });
                  toast.success('已重新排序当前阶段题目');
                }}
                onToggleSelect={(docId, on) => dispatch({ type: 'toggleSelectInStage', docId, on })}
                onSelectAll={() => dispatch({ type: 'selectAllInStage' })}
                onClearSelection={() => dispatch({ type: 'clearSelectInStage' })}
                onBatchTransfer={(docIds, toStageId, mode) => {
                  dispatch({
                    type: 'transferItems',
                    docIds,
                    fromStageId: activeStage.id,
                    toStageId,
                    mode,
                  });
                  const destTitle = stages.find((entry) => entry.id === toStageId)?.title ?? '';
                  toast.success(mode === 'move' ? `已移动到「${destTitle}」` : `已复制到「${destTitle}」`);
                }}
                onBatchRemove={(docIds) => {
                  dispatch({ type: 'removeItems', docIds, stageId: activeStage.id });
                  toast.success(`已移出 ${docIds.length} 道题目`);
                }}
                onMoveStep={(stageId, docId, delta) => dispatch({ type: 'moveItemStep', stageId, docId, delta })}
                onRemoveItem={(stageId, docId) => dispatch({ type: 'removeItems', docIds: [docId], stageId })}
                onPreviewItem={(item) => setPreviewState({
                  item: {
                    docId: item.docId,
                    pid: item.pid,
                    title: item.title,
                    kind: item.kind,
                    difficulty: item.difficulty ?? null,
                    hidden: item.hidden,
                  },
                  source: 'editor',
                  contextStageId: activeStage.id,
                })}
              />
            ) : null}
          </div>

          {bankOpen ? (
            <div className={cn('h-full min-h-0 min-w-0 flex-col', mobilePane === 'bank' ? 'flex' : 'hidden', 'lg:flex')}>
              <PracticeBankPane
                stages={stages}
                targetStageId={state.targetStageId}
                targetStageItems={targetStageItemsSet}
                occurrences={totals.occurrences}
                selection={bankSelectionSet}
                refreshToken={refreshToken}
                onTargetStageChange={(stageId) => dispatch({ type: 'setTargetStage', stageId })}
                onToggleSelect={(docId, on) => dispatch({ type: 'toggleBankSelect', docId, on })}
                onClearSelection={() => dispatch({ type: 'clearBankSelect' })}
                onAddItems={(items) => addBankItemsToStage(items, state.targetStageId)}
                onPreviewItem={(item) => setPreviewState({
                  item: {
                    docId: item.docId,
                    pid: item.pid,
                    title: item.title,
                    kind: item.kind,
                    difficulty: item.difficulty,
                    hidden: item.hidden,
                    mine: item.mine,
                    schoolShared: item.schoolShared,
                    ownerName: item.ownerName,
                  },
                  source: 'bank',
                  contextStageId: state.targetStageId,
                })}
                onCreateObjective={(kind, nodeId) => setObjectiveSheet({ kind, nodeId })}
                onItemsLoaded={rememberBankItems}
              />
            </div>
          ) : null}
        </div>
        <DragOverlay>
          {dragCard ? (
            <div className="flex max-w-xs items-baseline gap-2 rounded-md border border-line bg-surface-raised px-3 py-2 text-sm shadow-pop">
              <span className="shrink-0 font-mono text-xs text-fg-subtle">{dragCard.pid}</span>
              <span className="min-w-0 truncate">{dragCard.title}</span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      <PracticeStagePrereqDialog
        open={prereqStageId !== null}
        onOpenChange={(open) => {
          if (!open) setPrereqStageId(null);
        }}
        stage={prereqStage}
        stageIndex={prereqStageIndex}
        stages={stages}
        items={state.current.items}
        onSave={(stageId, requireIds) => {
          dispatch({ type: 'setPrereqs', stageId, requireIds });
          toast.success('已更新先修设置');
        }}
      />

      <PracticeDeleteStageDialog
        open={deleteStageId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteStageId(null);
        }}
        stage={deleteStage}
        stageIndex={deleteStageIndex}
        stages={stages}
        items={state.current.items}
        onConfirm={(stageId, moveToStageId) => {
          dispatch({ type: 'deleteStage', stageId, moveToStageId });
          toast.success(moveToStageId !== null ? '已迁移题目并删除阶段' : '已删除阶段');
        }}
      />

      <PracticePreviewSheet
        item={previewState?.item ?? null}
        open={previewState !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewState(null);
        }}
        occurrences={previewState ? (totals.occurrences.get(previewState.item.docId) ?? []) : []}
        onJumpToStage={(stageId) => dispatch({ type: 'selectStage', stageId })}
        onPrev={prevItem && previewState ? () => setPreviewState({
          item: {
            docId: prevItem.docId,
            pid: prevItem.pid,
            title: prevItem.title,
            kind: prevItem.kind,
            difficulty: prevItem.difficulty ?? null,
            hidden: prevItem.hidden,
          },
          source: 'editor',
          contextStageId: previewState.contextStageId,
        }) : null}
        onNext={nextItem && previewState ? () => setPreviewState({
          item: {
            docId: nextItem.docId,
            pid: nextItem.pid,
            title: nextItem.title,
            kind: nextItem.kind,
            difficulty: nextItem.difficulty ?? null,
            hidden: nextItem.hidden,
          },
          source: 'editor',
          contextStageId: previewState.contextStageId,
        }) : null}
        addTargetLabel={previewState?.source === 'bank' && targetStage ? targetStage.title : null}
        alreadyInTarget={previewState ? targetStageItemsSet.has(previewState.item.docId) : false}
        onAddToTarget={previewState?.source === 'bank' ? () => {
          const cached = bankCacheRef.current.get(previewState.item.docId);
          const itemToAdd: PaperItem = cached
            ? bankToPaperItem(cached)
            : {
              docId: previewState.item.docId,
              pid: previewState.item.pid,
              title: previewState.item.title,
              kind: previewState.item.kind,
              score: null,
              hidden: previewState.item.hidden,
              difficulty: previewState.item.difficulty,
              stageId: null,
            };
          dispatch({ type: 'addItems', items: [itemToAdd], stageId: state.targetStageId });
          flashHighlight(state.targetStageId, [itemToAdd.docId]);
          toast.success(`已加入「${targetStage?.title ?? ''}」`);
        } : null}
        onSchoolShared={previewState?.source === 'bank' ? (docId, shared) => {
          const cached = bankCacheRef.current.get(docId);
          if (cached) bankCacheRef.current.set(docId, { ...cached, schoolShared: shared });
          setRefreshToken((value) => value + 1);
        } : undefined}
        onPreviewLoaded={(loaded) => {
          bankCacheRef.current.set(loaded.docId, loaded);
        }}
      />

      <ObjectiveSheet
        open={objectiveSheet !== null}
        onOpenChange={(open) => {
          if (!open) setObjectiveSheet(null);
        }}
        type="practice"
        paperPoints={false}
        initialKind={objectiveSheet?.kind ?? 'single'}
        defaultScore={() => null}
        knowledgeOptions={payload.knowledgeOptions}
        defaultNodeId={objectiveSheet?.nodeId ?? null}
        onCreated={(created) => {
          dispatch({ type: 'addItems', items: [created], stageId: state.targetStageId });
          flashHighlight(state.targetStageId, [created.docId]);
          setRefreshToken((value) => value + 1);
          toast.success(`已新建 ${created.pid} 并加入「${targetStage?.title ?? ''}」`);
        }}
      />

      {guardDialog}
    </Workspace>
  );
}
