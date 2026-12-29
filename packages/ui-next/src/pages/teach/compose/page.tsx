/**
 * Compose workspace: toolbar, lock, two panes, and drag between them.
 * The bank and paper panes register with this page's DndContext.
 */
import { domainPath } from '@/lib/domain-path';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { isRecord, parseProblemKind, teachPath, validPaperPoints } from '@hydrooj/common';
import type { BasicObjectiveKind, ProblemKind, TeachStatus, TeachType } from '@hydrooj/common';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/dialog';
import { StatusDot } from '@/components/ui/display';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Toolbar, Workspace } from '@/components/ui/page';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import {
  TEACH_KIND_LABEL,
  TEACH_TYPE_LABEL,
  TEACH_TYPE_NOUN,
  parseTeachComposePayload,
} from '@/pages/teach/model';
import type { TeachBankItem, TeachComposePayload } from '@/pages/teach/model';
import {
  defaultScoreFor,
  isCodeScaleKind,
  paperChangeCount,
  paperFromPayload,
  paperIsScored,
  paperItemKey,
  paperIssues,
  paperIsGrouped,
  paperSummary,
} from '@/pages/teach/paper';
import type { PaperItem, PaperState, PaperTarget } from '@/pages/teach/paper';
import { BankPane } from './bank-pane';
import { composeReducer, initialComposeState, landedKindsOutsideActive } from './draft';
import type { ComposeAction, ComposeState } from './draft';
import { ObjectiveSheet } from './objective-sheet';
import { PaperPane } from './paper-pane';
import { PracticeComposeWorkspace } from './practice-workspace';
import {
  applyMidExamAppendRequest,
  createMidExamBatchId,
  parseMidExamAppendContext,
  previewMidExamAppendRequest,
  saveComposition,
} from './save';
import type {
  MidExamAppendContextMeta,
  MidExamAppendItemPayload,
  MidExamAppendPreviewData,
} from './save';

const EMPTY_TARGET: PaperTarget = { beforeDocId: null, stageId: null };
const SAVE_FAILED = '保存失败';
const UNLOCK_TITLE = '确定要修改已开始的题目集？';
const LEAVE_TITLE = '放弃未保存的修改？';

type Pane = 'bank' | 'paper';
type LeavePhase = 'idle' | 'confirming' | 'armed' | 'saving';

interface ObjectiveRequest {
  kind: BasicObjectiveKind;
  nodeId: string | null;
}

interface DragCard {
  pid: string;
  title: string;
}

interface BankRef {
  docId: number;
  pid: string;
  title: string;
  kind: ProblemKind;
  hidden: boolean;
  rawMax?: number | null;
}

function readInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return fallback;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function kindName(kind: ProblemKind): string {
  if (!Object.hasOwn(TEACH_KIND_LABEL, kind)) throw new TypeError(`paper_kind_invalid:${kind}`);
  return TEACH_KIND_LABEL[kind];
}

function lockBanner(status: TeachStatus, type: TeachType, noun: string, started: number): string {
  const base = status === 'running'
    ? `这个${noun}正在进行，改题会影响正在作答的学生。现在是只读。`
    : status === 'ended'
      ? `这个${noun}已经结束，改题会改变已经出来的成绩。现在是只读。`
      : null;
  if (base === null) throw new TypeError(`teach_compose_lock_status:${status}`);
  if (type === 'exam' && started > 0) return `${base}已有 ${started} 人开考，题库和抽题数改不了。`;
  return base;
}

function unlockMessage(status: TeachStatus): string {
  if (status === 'running') return '正在作答的学生会立刻看到变化；已经抽好的试卷不会重抽。';
  if (status === 'ended') return '已结束的成绩会按新的题目和分值重新计算。';
  throw new TypeError(`teach_compose_lock_status:${status}`);
}

function bankToPaper(item: BankRef): PaperItem {
  const rawMax = typeof item.rawMax === 'number' && Number.isFinite(item.rawMax) ? item.rawMax : undefined;
  return {
    docId: item.docId,
    pid: item.pid,
    title: item.title,
    kind: item.kind,
    score: null,
    // The bank supplies a judged maximum only for compiled program-fill items.
    ...(item.kind === 'program_fill' && rawMax !== undefined ? { compiledFill: true } : {}),
    ...(rawMax === undefined ? {} : { rawMax, currentRawMax: rawMax }),
    hidden: item.hidden,
    stageId: null,
  };
}

function readBankRef(value: unknown): BankRef | null {
  if (!isRecord(value)) return null;
  const docId = readInteger(value.docId);
  if (docId === null || docId <= 0) return null;
  if (typeof value.pid !== 'string' || value.pid.trim() === '') return null;
  if (typeof value.title !== 'string') return null;
  if (typeof value.hidden !== 'boolean') return null;
  let kind: ProblemKind;
  try {
    kind = parseProblemKind(value.kind);
  } catch (error: unknown) {
    console.error('teach compose bank item kind is invalid', { docId, error });
    return null;
  }
  const rawMax = typeof value.rawMax === 'number' && Number.isFinite(value.rawMax) ? value.rawMax : null;
  return {
    docId,
    pid: value.pid,
    title: value.title,
    kind,
    hidden: value.hidden,
    ...(rawMax === null ? {} : { rawMax }),
  };
}

function bankDragDocId(data: unknown): number | null {
  if (!isRecord(data) || data.from !== 'bank' || !isRecord(data.item)) return null;
  return readInteger(data.item.docId);
}

function bankDragRef(data: unknown): BankRef | null {
  if (!isRecord(data) || data.from !== 'bank') return null;
  return readBankRef(data.item);
}

function paperDragDocId(data: unknown): number | null {
  if (!isRecord(data) || data.from !== 'paper') return null;
  return readInteger(data.docId);
}

function paperDragStageId(data: unknown): number | null | undefined {
  if (!isRecord(data) || data.from !== 'paper' || !Object.hasOwn(data, 'stageId')) return undefined;
  if (data.stageId === null) return null;
  const stageId = readInteger(data.stageId);
  if (stageId === null) throw new TypeError('teach_compose_drag_stage');
  return stageId;
}

function stageFromGroup(overId: string, data: unknown): number | null {
  if (isRecord(data) && data.to === 'paper') {
    if (data.stageId === null) return null;
    const stageId = readInteger(data.stageId);
    if (stageId !== null) return stageId;
  }
  const prefix = 'group:stage-';
  if (!overId.startsWith(prefix)) return null;
  const stageId = readInteger(Number(overId.slice(prefix.length)));
  if (stageId === null) throw new TypeError(`teach_compose_drop_stage:${overId}`);
  return stageId;
}

function stageIdInCollisions(collisions: DragEndEvent['collisions']): number | null {
  if (!collisions) return null;
  for (const hit of collisions) {
    const id = String(hit.id);
    if (!id.startsWith('group:stage-')) continue;
    return stageFromGroup(id, null);
  }
  return null;
}

function dropTarget(
  overId: string,
  data: unknown,
  paper: PaperState,
  collisions: DragEndEvent['collisions'],
): PaperTarget | 'bank' | null {
  if (overId === 'bank-pane') return 'bank';
  if (overId.startsWith('paper:')) {
    const row = paper.items.find((item) => `paper:${paperItemKey(item)}` === overId);
    if (!row) return null;
    const pool = paper.pools?.find((entry) => entry.pids.includes(row.docId));
    return { beforeDocId: row.docId, stageId: row.stageId, ...(paper.draw && paper.pools ? { poolId: pool?.id ?? null } : {}) };
  }
  if (overId.startsWith('group:')) {
    const poolId = isRecord(data) && (typeof data.poolId === 'string' || data.poolId === null) ? data.poolId : undefined;
    return { beforeDocId: null, stageId: stageFromGroup(overId, data), poolId };
  }
  // The pointer is in the column but not on a row. Append; a stage group in the same hit list wins.
  if (overId === 'paper-pane') return { beforeDocId: null, stageId: stageIdInCollisions(collisions) };
  return null;
}

function dragCard(data: unknown, paper: PaperState, cache: ReadonlyMap<number, TeachBankItem>): DragCard | null {
  const bankId = bankDragDocId(data);
  if (bankId !== null) {
    const cached = cache.get(bankId);
    if (cached) return { pid: cached.pid, title: cached.title };
    const parsed = bankDragRef(data);
    if (parsed) return { pid: parsed.pid, title: parsed.title };
    return null;
  }
  const paperId = paperDragDocId(data);
  if (paperId === null) return null;
  const item = paper.items.find((entry) => entry.docId === paperId);
  if (!item) return null;
  return { pid: item.pid, title: item.title };
}

function outsideToast(prev: ComposeState, next: ComposeState) {
  const kinds = landedKindsOutsideActive(prev, next);
  if (kinds.length === 0) return;
  const before = new Set(prev.current.items.map((item) => item.docId));
  const outside = new Set<ProblemKind>(kinds);
  let count = 0;
  for (const item of next.current.items) {
    if (before.has(item.docId) || !outside.has(item.kind)) continue;
    count += 1;
  }
  if (count === 0) return;
  const place = kinds.map((kind) => `「${kindName(kind)}」`).join('、');
  toast.info(`已加入 ${count} 道，放在${place}页签`);
}

function collisionRank(id: string | number): number {
  const text = String(id);
  if (text.startsWith('paper:')) return 0;
  if (text.startsWith('group:')) return 1;
  if (text === 'paper-pane') return 2;
  if (text === 'bank-pane') return 3;
  return 4;
}

// Only the rectangle under the pointer counts. closestCenter would treat a drop on the
// toolbar as the nearest row or the bank and rewrite the paper. Keyboard drags report
// coordinates on the target corner, which pointerWithin still hits.
const collisionDetection: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (hits.length === 0) return [];
  return hits.slice().sort((left, right) => collisionRank(left.id) - collisionRank(right.id));
};

function paneClass(shown: boolean, divide: boolean): string {
  return cn(
    'h-full min-h-0 min-w-0 flex-col',
    divide && 'lg:border-r lg:border-line',
    shown ? 'flex' : 'hidden',
    'lg:flex',
  );
}

function PaperColumn({ shown, children }: { shown: boolean; children: ReactNode }) {
  const { setNodeRef } = useDroppable({ id: 'paper-pane' });
  return (
    <div ref={setNodeRef} className={paneClass(shown, false)}>
      {children}
    </div>
  );
}

function objectiveCreateBusy(): boolean {
  for (const button of document.querySelectorAll('button')) {
    if (button.getAttribute('aria-busy') !== 'true') continue;
    if ((button.textContent ?? '').includes('保存并加入试卷')) return true;
  }
  return false;
}

function DragPreview({ pid, title }: DragCard) {
  return (
    <div className="flex max-w-xs items-baseline gap-2 rounded-md border border-line bg-surface-raised px-3 py-2 text-sm shadow-pop">
      <span className="shrink-0 font-mono text-xs text-fg-subtle">{pid}</span>
      <span className="min-w-0 truncate">{title}</span>
    </div>
  );
}

function annotateAppendedItems(paper: PaperState, meta: MidExamAppendContextMeta | null): PaperState {
  if (!meta || meta.batches.length === 0) return paper;
  const orderByPid = new Map<number, number>();
  for (const batch of meta.batches) {
    for (const pid of batch.pids) orderByPid.set(pid, batch.order);
  }
  if (orderByPid.size === 0) return paper;
  let changed = false;
  const items = paper.items.map((item) => {
    const order = orderByPid.get(item.docId);
    if (order === undefined || item.appendedBatchOrder === order) return item;
    changed = true;
    return { ...item, appendedBatchOrder: order };
  });
  return changed ? { ...paper, items } : paper;
}

function formatMidExamConfirmMessage(items: readonly PaperItem[], preview: MidExamAppendPreviewData): string {
  const pidList = items.map((item) => item.pid).join('、');
  const lines = [`确认向全场追加 ${items.length} 道固定题（${pidList}）？`];
  if (preview.maxScoreChanges.length > 0) {
    lines.push(`卷面满分变动：${preview.maxScoreChanges.join('、')} 分。`);
  } else if (preview.addedPoints !== null) {
    lines.push(`本次新增分值：+${preview.addedPoints} 分。`);
  }
  lines.push(`正在作答学生：${preview.answeringCount} 人（原地收到新增题）；`);
  lines.push(`主动已交卷学生：${preview.closedSupplementableCount} 人（可单独补答新题，原题锁定）；`);
  lines.push(`强制交卷跳过：${preview.forcedSkippedCount} 人（不参与补答）。`);
  if (preview.lockedSkippedCount > 0) {
    lines.push(`另有 ${preview.lockedSkippedCount} 名学生的历史锁分轮次不参与追加。`);
  }
  return lines.join('\n');
}

export function TeachComposePage(): JSX.Element {
  const bootstrap = useBootstrap();
  const payload = useMemo(() => parseTeachComposePayload(bootstrap.page.data), [bootstrap.page.data]);
  const initialMidExamMeta = useMemo(() => parseMidExamAppendContext(bootstrap.page.data), [bootstrap.page.data]);
  if (payload.container.type === 'practice') {
    return <PracticeComposeWorkspace payload={payload} />;
  }
  return <LegacyComposeWorkspace payload={payload} initialMidExamMeta={initialMidExamMeta} />;
}

function LegacyComposeWorkspace({
  payload,
  initialMidExamMeta,
}: {
  payload: TeachComposePayload;
  initialMidExamMeta: MidExamAppendContextMeta | null;
}): JSX.Element {
  const { container } = payload;
  const purposeLabel = container.setPurpose === 'contest' ? '比赛' : container.setPurpose === 'homework' ? '作业' : container.setPurpose === 'exam' ? '考试' : TEACH_TYPE_LABEL[container.type];
  const [state, dispatch] = useReducer(
    composeReducer,
    { payload, meta: initialMidExamMeta },
    (loaded) => initialComposeState(
      annotateAppendedItems(paperFromPayload(loaded.payload.paper, loaded.payload.container), loaded.meta),
      loaded.payload.container.status,
    ),
  );
  const [midExamMeta, setMidExamMeta] = useState<MidExamAppendContextMeta | null>(initialMidExamMeta);
  const [appendMode, setAppendMode] = useState(false);
  const [stagedItems, setStagedItems] = useState<PaperItem[]>([]);
  const [appendBatchId, setAppendBatchId] = useState<string | null>(null);
  const [appendConfirmFingerprint, setAppendConfirmFingerprint] = useState<string | null>(null);
  const [appendBusy, setAppendBusy] = useState(false);
  const [appendError, setAppendError] = useState<string | null>(null);
  const appendBusyRef = useRef(false);
  const [pane, setPane] = useState<Pane>('bank');
  const [sheet, setSheet] = useState<ObjectiveRequest | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [saving, setSaving] = useState(false);
  const [legacyPending, setLegacyPending] = useState(payload.paper.legacyPaperPending === true);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<DragCard | null>(null);
  const stateRef = useRef(state);
  const sheetRef = useRef<ObjectiveRequest | null>(sheet);
  const savingRef = useRef(false);
  const leavePending = useRef(false);
  const leavePhase = useRef<LeavePhase>('idle');
  const discardOnLeave = useRef(false);
  const savingCreatedRef = useRef(false);
  const createdDuringConfirm = useRef<PaperItem | null>(null);
  const announcedCreated = useRef<number | null>(null);
  const unlockPending = useRef(false);
  const mountedRef = useRef(true);
  const bankCache = useRef(new Map<number, TeachBankItem>());
  // Paper edits that arrive while saveComposition is in flight. `saved` must commit
  // the snapshot before these run, or the new problems are replaced by that snapshot.
  const pendingEdits = useRef<ComposeAction[]>([]);
  const leaveAfterSave = useRef(false);
  stateRef.current = state;
  sheetRef.current = sheet;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const changeCount = paperChangeCount(state.base, state.current);
  const issues = paperIssues(state.current);
  const { allowNavigation, guardDialog } = useUnsavedChangesGuard(changeCount > 0 || sheet !== null || stagedItems.length > 0);
  const selection = useMemo(() => new Set(state.selection), [state.selection]);
  const inPaper = useMemo(
    () => new Set([
      ...state.current.items.map((item) => item.docId),
      ...stagedItems.map((item) => item.docId),
    ]),
    [state.current.items, stagedItems],
  );
  const startedCount = Math.max(payload.examStartedCount, midExamMeta?.startedRoundCount ?? 0);
  const midExamStarted = state.current.setCodePolicy !== undefined
    && container.setPublication === 'published'
    && startedCount > 0;
  const showLabAppendEntry = midExamStarted && midExamMeta?.linkedToExamEvent === true;
  const labStructureLocked = showLabAppendEntry;
  const interactiveLocked = state.locked || saving || appendBusy;
  const canDrawPools = state.current.revision !== undefined && state.current.setCodePolicy !== undefined && state.current.setCodePolicy !== 'acm';
  const drawModeLocked = canDrawPools && startedCount > 0;
  const paneState = interactiveLocked === state.locked ? state : { ...state, locked: true };
  const destination = domainPath(teachPath(container.type, container.id, 'problems'));
  const banner = state.locked
    ? lockBanner(container.status, container.type, TEACH_TYPE_NOUN[container.type], startedCount)
    : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function remember(items: readonly TeachBankItem[]) {
    for (const item of items) bankCache.current.set(item.docId, item);
  }

  function projectedState(): ComposeState {
    return pendingEdits.current.reduce(
      (draft, action) => composeReducer(draft, action),
      stateRef.current,
    );
  }

  function applyEdit(action: ComposeAction) {
    if (savingRef.current) {
      pendingEdits.current.push(action);
      return;
    }
    dispatch(action);
  }

  function takePendingEdits(base: ComposeState): { actions: ComposeAction[]; next: ComposeState } {
    const actions = pendingEdits.current;
    pendingEdits.current = [];
    let next = base;
    for (const action of actions) next = composeReducer(next, action);
    return { actions, next };
  }

  function stageBankItems(items: readonly BankRef[], clearSelection: boolean) {
    if (items.length === 0 || appendBusyRef.current) return;
    const currentPaper = stateRef.current.current;
    const scored = paperIsScored(currentPaper);
    const existingIds = new Set<number>([
      ...currentPaper.items.map((item) => item.docId),
      ...stagedItems.map((item) => item.docId),
    ]);
    const nextAdded: PaperItem[] = [];
    for (const ref of items) {
      if (existingIds.has(ref.docId)) continue;
      existingIds.add(ref.docId);
      const baseItem = bankToPaper(ref);
      const candidateRaw = baseItem.currentRawMax ?? baseItem.rawMax;
      const score = scored
        ? isCodeScaleKind(baseItem.kind) && typeof candidateRaw === 'number' && validPaperPoints(candidateRaw)
          ? candidateRaw
          : defaultScoreFor(currentPaper, baseItem.kind)
        : null;
      nextAdded.push({ ...baseItem, score });
    }
    if (nextAdded.length === 0) {
      toast.info('所选题目已在试卷或待追加列表中。');
      if (clearSelection) dispatch({ type: 'clearSelection' });
      return;
    }
    setStagedItems((prev) => [...prev, ...nextAdded]);
    setAppendBatchId(null);
    setAppendConfirmFingerprint(null);
    setAppendError(null);
    if (clearSelection) dispatch({ type: 'clearSelection' });
    if (nextAdded.length < items.length) {
      toast.info(`已暂存 ${nextAdded.length} 道固定题，跳过 ${items.length - nextAdded.length} 道重复题。`);
    }
  }

  function updateStagedScore(docId: number, score: number) {
    setStagedItems((prev) => prev.map((item) => (item.docId === docId ? { ...item, score } : item)));
    setAppendBatchId(null);
    setAppendConfirmFingerprint(null);
    setAppendError(null);
  }

  function removeStagedItem(docId: number) {
    setStagedItems((prev) => prev.filter((item) => item.docId !== docId));
    setAppendBatchId(null);
    setAppendConfirmFingerprint(null);
    setAppendError(null);
  }

  function enterAppendMode() {
    if (!showLabAppendEntry || !midExamMeta?.eligible || appendBusyRef.current) return;
    setAppendMode(true);
    setAppendError(null);
    dispatch({ type: 'clearSelection' });
  }

  function exitAppendMode() {
    if (appendBusyRef.current) return;
    setAppendMode(false);
    setStagedItems([]);
    setAppendBatchId(null);
    setAppendConfirmFingerprint(null);
    setAppendError(null);
    dispatch({ type: 'clearSelection' });
  }

  function currentAppendRevision(): number | null {
    const paper = stateRef.current.current;
    if (paper.revision !== undefined) return paper.revision;
    if (paper.hintEditor?.revision !== undefined) return paper.hintEditor.revision;
    return midExamMeta?.revision ?? null;
  }

  async function commitMidExamAppend() {
    if (appendBusyRef.current || stagedItems.length === 0) return;
    const expectedRevision = currentAppendRevision();
    if (expectedRevision === null) {
      setAppendError('缺少试卷版本号，请刷新页面后重试。');
      return;
    }
    const paper = stateRef.current.current;
    const scored = paperIsScored(paper);
    const itemsPayload: MidExamAppendItemPayload[] = [];
    for (const item of stagedItems) {
      if (scored) {
        if (typeof item.score !== 'number' || !validPaperPoints(item.score)) {
          setAppendError(`请为 ${item.pid} 设置有效的卷内分值。`);
          return;
        }
        itemsPayload.push({ pid: item.docId, points: item.score });
      } else {
        itemsPayload.push({ pid: item.docId });
      }
    }

    appendBusyRef.current = true;
    setAppendBusy(true);
    setAppendError(null);
    try {
      let batchId = appendBatchId;
      let confirmFp = appendConfirmFingerprint ?? undefined;
      if (batchId === null) {
        const preview = await previewMidExamAppendRequest({
          type: container.type,
          id: container.id,
          expectedRevision,
          items: itemsPayload,
        });
        if (!mountedRef.current) return;
        const confirmed = await confirmDialog(formatMidExamConfirmMessage(stagedItems, preview), {
          title: '确认全场追加固定题？',
          confirmLabel: '确认全场追加',
        });
        if (!confirmed || !mountedRef.current) return;
        batchId = createMidExamBatchId();
        confirmFp = preview.fingerprint;
        setAppendBatchId(batchId);
        setAppendConfirmFingerprint(confirmFp);
      }

      let response = await applyMidExamAppendRequest({
        type: container.type,
        id: container.id,
        batchId,
        expectedRevision,
        items: itemsPayload,
        ...(confirmFp ? { confirmFingerprint: confirmFp } : {}),
      });
      if (!mountedRef.current) return;
      while (!response.ok) {
        const reconfirmed = await confirmDialog(formatMidExamConfirmMessage(stagedItems, response.confirmation), {
          title: '确认全场追加固定题？',
          confirmLabel: '确认全场追加',
        });
        if (!reconfirmed || !mountedRef.current) return;
        confirmFp = response.confirmation.fingerprint;
        setAppendConfirmFingerprint(confirmFp);
        response = await applyMidExamAppendRequest({
          type: container.type,
          id: container.id,
          batchId,
          expectedRevision,
          items: itemsPayload,
          confirmFingerprint: confirmFp,
        });
        if (!mountedRef.current) return;
      }

      const appendedWithOrder = stagedItems.map((item) => ({ ...item, appendedBatchOrder: response.batch.order }));
      const basePaper = stateRef.current.current;
      const nextPaper: PaperState = {
        ...basePaper,
        items: [...basePaper.items, ...appendedWithOrder],
        ...(basePaper.setCodePolicy === 'acm'
          ? (basePaper.hintEditor ? { hintEditor: { revision: response.revision } } : {})
          : { revision: response.revision }),
      };
      dispatch({ type: 'saved', paper: nextPaper, serverSync: true });
      if (paperIsGrouped(nextPaper) && appendedWithOrder[0]) {
        dispatch({ type: 'setActiveKind', kind: appendedWithOrder[0].kind });
      }
      setMidExamMeta((prev) => {
        if (!prev) return prev;
        const otherBatches = prev.batches.filter((b) => b.batchId !== response.batch.batchId);
        return {
          ...prev,
          revision: response.revision,
          batches: [...otherBatches, response.batch],
          pendingBatch: null,
        };
      });
      setStagedItems([]);
      setAppendBatchId(null);
      setAppendConfirmFingerprint(null);
      setAppendMode(false);
      toast.success(`已全场追加 ${response.batch.pids.length} 道固定题`);
    } catch (error: unknown) {
      console.error('teach compose mid-exam append failed', { type: container.type, id: container.id, error });
      if (mountedRef.current) setAppendError(messageOf(error, '考中追加失败，请按原批次重试。'));
    } finally {
      appendBusyRef.current = false;
      if (mountedRef.current) setAppendBusy(false);
    }
  }

  async function resumePendingAppend() {
    const pending = midExamMeta?.pendingBatch;
    if (!pending || appendBusyRef.current) return;
    const expectedRevision = currentAppendRevision();
    if (expectedRevision === null) {
      setSaveError('缺少试卷版本号，请刷新页面后重试。');
      return;
    }
    appendBusyRef.current = true;
    setAppendBusy(true);
    setSaveError(null);
    try {
      const response = await applyMidExamAppendRequest({
        type: container.type,
        id: container.id,
        batchId: pending.batchId,
        expectedRevision,
        items: pending.items,
      });
      if (!mountedRef.current) return;
      if (response.ok) {
        const basePaper = stateRef.current.current;
        const batchPidSet = new Set(response.batch.pids);
        const existingIds = new Set(basePaper.items.map((item) => item.docId));
        const scored = paperIsScored(basePaper);
        const problemsById = new Map(
          (response.batch.problems ?? []).map((entry) => [entry.docId, entry] as const),
        );
        const itemsById = new Map(
          response.batch.items.map((entry) => [entry.pid, entry] as const),
        );
        const mergedItems: PaperItem[] = basePaper.items.map((item) => (
          batchPidSet.has(item.docId) && item.appendedBatchOrder === undefined
            ? { ...item, appendedBatchOrder: response.batch.order }
            : item
        ));
        const newlyAdded: PaperItem[] = [];
        for (const docId of response.batch.pids) {
          if (existingIds.has(docId)) continue;
          const fromServer = problemsById.get(docId);
          const fromCache = bankCache.current.get(docId);
          const fromInput = itemsById.get(docId);
          const nextItem: PaperItem = fromServer
            ? {
              docId: fromServer.docId,
              pid: fromServer.pid,
              title: fromServer.title,
              kind: fromServer.kind,
              score: scored ? (fromServer.score ?? fromInput?.points ?? null) : null,
              ...(fromServer.rawMax === undefined ? {} : { rawMax: fromServer.rawMax, currentRawMax: fromServer.rawMax }),
              hidden: fromServer.hidden,
              stageId: null,
              appendedBatchOrder: response.batch.order,
            }
            : fromCache
              ? {
                ...bankToPaper(fromCache),
                score: scored ? (fromInput?.points ?? defaultScoreFor(basePaper, fromCache.kind)) : null,
                appendedBatchOrder: response.batch.order,
              }
              : {
                docId,
                pid: String(docId),
                title: `#${docId}`,
                kind: 'programming',
                score: scored ? (fromInput?.points ?? null) : null,
                hidden: false,
                stageId: null,
                appendedBatchOrder: response.batch.order,
              };
          mergedItems.push(nextItem);
          newlyAdded.push(nextItem);
        }
        const nextPaper: PaperState = {
          ...basePaper,
          items: mergedItems,
          ...(basePaper.setCodePolicy === 'acm'
            ? (basePaper.hintEditor ? { hintEditor: { revision: response.revision } } : {})
            : { revision: response.revision }),
        };
        dispatch({ type: 'saved', paper: nextPaper, serverSync: true });
        if (paperIsGrouped(nextPaper) && newlyAdded[0]) {
          dispatch({ type: 'setActiveKind', kind: newlyAdded[0].kind });
        }
        setMidExamMeta((prev) => {
          if (!prev) return prev;
          const otherBatches = prev.batches.filter((b) => b.batchId !== response.batch.batchId);
          return {
            ...prev,
            revision: response.revision,
            batches: [...otherBatches, response.batch],
            pendingBatch: null,
          };
        });
        toast.success(`已恢复完成第 ${response.batch.order} 批考中追加同步`);
      }
    } catch (error: unknown) {
      console.error('teach compose resume pending append failed', { type: container.type, id: container.id, error });
      if (mountedRef.current) setSaveError(messageOf(error, '恢复中断批次失败，请重试。'));
    } finally {
      appendBusyRef.current = false;
      if (mountedRef.current) setAppendBusy(false);
    }
  }

  function addBankItems(items: readonly BankRef[], target: PaperTarget, clearSelection: boolean) {
    if (appendMode) {
      stageBankItems(items, clearSelection);
      return;
    }
    if (labStructureLocked) return;
    const prev = projectedState();
    if (items.length === 0 || prev.locked) return;
    if (target.poolId && !canDropIntoPool(prev.current, target.poolId, items)) return;
    const paperItems = items.map(bankToPaper);
    const action: ComposeAction = { type: 'add', items: paperItems, target };
    const next = composeReducer(prev, action);
    const added = next.current.items.length - prev.current.items.length;
    if (added !== items.length) toast.info(`已加入 ${added} 道，跳过 ${items.length - added} 道重复题。`);
    applyEdit(action);
    if (clearSelection) dispatch({ type: 'clearSelection' });
    outsideToast(prev, next);
  }

  function canDropIntoPool(paper: PaperState, poolId: string, items: readonly { kind: ProblemKind }[]) {
    const pool = paper.pools?.find((entry) => entry.id === poolId);
    if (!pool) {
      toast.error('该随机池已移除，请重新选择。');
      return false;
    }
    if (items.some((item) => item.kind !== pool.kind)) {
      toast.info(`此随机池只能加入${kindName(pool.kind)}。`);
      return false;
    }
    return true;
  }

  function resolveBankRef(docId: number, data: unknown): BankRef | null {
    const cached = bankCache.current.get(docId);
    if (cached) return cached;
    const parsed = bankDragRef(data);
    if (parsed && parsed.docId === docId) return parsed;
    console.error('teach compose bank drag has no cached item', { docId });
    return null;
  }

  function onDragStart(event: DragStartEvent) {
    const data: unknown = event.active.data.current;
    setDragPreview(dragCard(data, stateRef.current.current, bankCache.current));
  }

  function onDragCancel() {
    setDragPreview(null);
  }

  function onDragEnd(event: DragEndEvent) {
    setDragPreview(null);
    const over = event.over;
    if (!over) return;
    const data: unknown = event.active.data.current;
    const overId = String(over.id);
    const overData: unknown = over.data.current;
    const paper = stateRef.current.current;
    const target = dropTarget(overId, overData, paper, event.collisions);
    const bankId = bankDragDocId(data);
    if (bankId !== null) {
      if (target === null || target === 'bank') return;
      const item = resolveBankRef(bankId, data);
      if (!item) return;
      if (appendMode) {
        stageBankItems([item], false);
        return;
      }
      if (labStructureLocked) return;
      addBankItems([item], target, false);
      return;
    }
    if (labStructureLocked) return;
    const docId = paperDragDocId(data);
    if (docId === null) {
      console.error('teach compose drag source is unknown', { id: String(event.active.id) });
      return;
    }
    const stageId = paperDragStageId(data);
    const scope = stageId === undefined ? {} : { stageId };
    if (target === 'bank') {
      applyEdit({ type: 'remove', docId, ...scope });
      return;
    }
    if (target === null || (target.beforeDocId === docId && (stageId === undefined || target.stageId === stageId))) return;
    const source = paper.items.find((item) => item.docId === docId);
    if (!source || (target.poolId && !canDropIntoPool(paper, target.poolId, [source]))) return;
    applyEdit({ type: 'move', docId, target, ...scope });
  }

  function composedWithCreated(item: PaperItem, discard: boolean, forceUnlocked: boolean): ComposeState | null {
    const saved = stateRef.current;
    let source: ComposeState = discard
      ? { ...saved, current: saved.base, selection: [] }
      : projectedState();
    if (forceUnlocked) source = { ...source, locked: false };
    const action: ComposeAction = { type: 'add', items: [item], target: EMPTY_TARGET };
    const next = composeReducer(source, action);
    const landed = next.current.items.some((entry) => entry.docId === item.docId)
      && !source.current.items.some((entry) => entry.docId === item.docId);
    if (!landed) {
      console.error('teach compose did not add the new problem', {
        docId: item.docId,
        pid: item.pid,
        locked: source.locked,
      });
      return null;
    }
    return next;
  }

  function showCreated(item: PaperItem, discard: boolean) {
    const action: ComposeAction = { type: 'add', items: [item], target: EMPTY_TARGET };
    if (discard) {
      pendingEdits.current = [];
      dispatch({ type: 'discard' });
      dispatch(action);
    } else {
      applyEdit(action);
    }
    setRefreshToken((value) => value + 1);
    if (paperIsGrouped(state.current)) dispatch({ type: 'setActiveKind', kind: item.kind });
    if (announcedCreated.current === item.docId) return;
    announcedCreated.current = item.docId;
    toast.success(`已新建 ${item.pid} 并加入「${kindName(item.kind)}」`);
  }

  async function saveCreatedThenLeave(item: PaperItem, discard: boolean) {
    leavePhase.current = 'saving';
    const next = composedWithCreated(item, discard, true);
    if (!next) {
      savingCreatedRef.current = false;
      leavePhase.current = 'idle';
      discardOnLeave.current = false;
      return;
    }
    if (mountedRef.current) {
      const visible = stateRef.current.current.items.some((entry) => entry.docId === item.docId);
      if (!visible) showCreated(item, discard);
      else if (discard) {
        pendingEdits.current = [];
        dispatch({ type: 'discard' });
        dispatch({ type: 'add', items: [item], target: EMPTY_TARGET });
      }
    }
    // After the new problem is on screen. Setting this earlier makes applyEdit
    // park that add in pendingEdits, and the in-flight save would omit it.
    savingRef.current = true;
    if (mountedRef.current) setSaving(true);
    try {
      await saveComposition({ type: container.type, id: container.id, current: next.current });
      assignLeave();
    } catch (error: unknown) {
      console.error('teach compose save created problem failed', {
        type: container.type,
        id: container.id,
        docId: item.docId,
        pid: item.pid,
        error,
      });
      savingRef.current = false;
      savingCreatedRef.current = false;
      leavePhase.current = 'idle';
      discardOnLeave.current = false;
      if (mountedRef.current) {
        setSaving(false);
        setSaveError(messageOf(error, SAVE_FAILED));
      }
    }
  }

  function onCreated(item: PaperItem) {
    if (appendMode) {
      if (!mountedRef.current) return;
      stageBankItems([{
        docId: item.docId,
        pid: item.pid,
        title: item.title,
        kind: item.kind,
        hidden: item.hidden,
        ...(item.rawMax === undefined ? {} : { rawMax: item.rawMax }),
      }], false);
      setRefreshToken((value) => value + 1);
      toast.success(`已新建 ${item.pid} 并加入待追加列表`);
      return;
    }
    const phase = leavePhase.current;
    const unmounted = !mountedRef.current;
    if (phase === 'confirming') createdDuringConfirm.current = item;
    if (phase === 'armed' || unmounted) {
      savingCreatedRef.current = true;
      void saveCreatedThenLeave(item, phase === 'armed' && discardOnLeave.current);
      return;
    }
    const added = composedWithCreated(item, false, false);
    if (!added || unmounted) return;
    showCreated(item, false);
  }

  async function confirmUnlock() {
    const confirmed = await confirmDialog(unlockMessage(container.status), {
      title: UNLOCK_TITLE,
      confirmLabel: '仍要修改',
    });
    if (!confirmed || !mountedRef.current) return;
    dispatch({ type: 'unlock' });
  }

  function askUnlock() {
    if (unlockPending.current || !stateRef.current.locked) return;
    unlockPending.current = true;
    void confirmUnlock().finally(() => {
      unlockPending.current = false;
    });
  }

  function assignLeave() {
    if (mountedRef.current) allowNavigation();
    window.location.assign(destination);
  }

  async function confirmLeave(count: number) {
    const confirmed = await confirmDialog(`有 ${count} 项修改还没保存，离开后会丢失。`, {
      title: LEAVE_TITLE,
      confirmLabel: '放弃并离开',
      destructive: true,
    });
    if (!confirmed || !mountedRef.current) return;
    assignLeave();
  }

  async function confirmLeaveThenArm(count: number) {
    const confirmed = await confirmDialog(`有 ${count} 项修改还没保存，离开后会丢失。`, {
      title: LEAVE_TITLE,
      confirmLabel: '放弃并离开',
      destructive: true,
    });
    if (!confirmed || !mountedRef.current) {
      leavePhase.current = 'idle';
      createdDuringConfirm.current = null;
      return;
    }
    const pending = createdDuringConfirm.current;
    createdDuringConfirm.current = null;
    if (pending) {
      savingCreatedRef.current = true;
      await saveCreatedThenLeave(pending, true);
      return;
    }
    if (objectiveCreateBusy()) {
      discardOnLeave.current = true;
      leavePhase.current = 'armed';
      return;
    }
    leavePhase.current = 'idle';
    assignLeave();
  }

  function armLeaveOrConfirm(count: number) {
    if (count > 0) {
      leavePhase.current = 'confirming';
      void confirmLeaveThenArm(count);
      return;
    }
    if (objectiveCreateBusy()) {
      discardOnLeave.current = false;
      leavePhase.current = 'armed';
      return;
    }
    assignLeave();
  }

  function startLeave(count: number) {
    if (sheetRef.current !== null) {
      armLeaveOrConfirm(count);
      return;
    }
    if (count === 0) {
      assignLeave();
      return;
    }
    leavePending.current = true;
    void confirmLeave(count).finally(() => {
      leavePending.current = false;
    });
  }

  function leave() {
    if (leavePending.current) return;
    const phase = leavePhase.current;
    if (phase === 'confirming' || phase === 'armed' || phase === 'saving') return;
    if (savingRef.current) {
      leaveAfterSave.current = true;
      return;
    }
    const count = paperChangeCount(stateRef.current.base, stateRef.current.current);
    if (sheetRef.current !== null) {
      armLeaveOrConfirm(count);
      return;
    }
    startLeave(count);
  }

  function onSheetOpenChange(open: boolean) {
    if (open) return;
    sheetRef.current = null;
    setSheet(null);
    if (leavePhase.current !== 'armed' || savingCreatedRef.current) return;
    const discard = discardOnLeave.current;
    leavePhase.current = 'idle';
    discardOnLeave.current = false;
    if (discard) {
      assignLeave();
      return;
    }
    startLeave(paperChangeCount(stateRef.current.base, stateRef.current.current));
  }

  function finishDeferredLeave(next: ComposeState | null, saved: boolean) {
    if (!leaveAfterSave.current) return;
    leaveAfterSave.current = false;
    if (!mountedRef.current || next === null) return;
    const count = paperChangeCount(next.base, next.current);
    if (sheetRef.current !== null) {
      if (leavePhase.current === 'idle') armLeaveOrConfirm(count);
      return;
    }
    if (saved && count === 0) {
      assignLeave();
      return;
    }
    startLeave(count);
  }

  async function savePaper() {
    if (savingRef.current) return;
    const invalid = document.querySelector<HTMLInputElement>('input[data-paper-number][aria-invalid="true"]');
    if (invalid) {
      invalid.focus();
      invalid.reportValidity();
      return;
    }
    const snapshot = stateRef.current.current;
    if (stateRef.current.locked || (paperChangeCount(stateRef.current.base, snapshot) === 0 && !legacyPending)) return;
    if (paperIssues(snapshot).length > 0) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    let saved = false;
    let settled: ComposeState | null = null;
    try {
      const revision = await saveComposition({ type: container.type, id: container.id, current: snapshot });
      const normalizedItems = snapshot.items.map((item) => {
        if (!item.syncRawMax) return item;
        const nextItem: PaperItem = { ...item, rawMax: item.currentRawMax ?? item.rawMax };
        delete nextItem.syncRawMax;
        return nextItem;
      });
      let savedPaper = snapshot;
      if (typeof revision === 'object') savedPaper = { ...snapshot, legacyPaperVersion: revision.version };
      else if (revision !== undefined) {
        savedPaper = snapshot.setCodePolicy === 'acm'
          ? { ...snapshot, hintEditor: { revision } }
          : { ...snapshot, revision, items: normalizedItems, ...(snapshot.draw ? {} : { drawRounds: 1 }) };
      }
      if (!mountedRef.current) return;
      if (typeof revision === 'object') setLegacyPending(revision.pending);
      const savedState = composeReducer(stateRef.current, { type: 'saved', paper: savedPaper });
      const pending = takePendingEdits(savedState);
      dispatch({ type: 'saved', paper: savedPaper });
      for (const action of pending.actions) dispatch(action);
      toast.success('已保存');
      saved = true;
      settled = pending.next;
    } catch (error: unknown) {
      console.error('teach compose save failed', { type: container.type, id: container.id, error });
      if (mountedRef.current) setSaveError(messageOf(error, SAVE_FAILED));
      if (mountedRef.current) {
        const pending = takePendingEdits(stateRef.current);
        for (const action of pending.actions) dispatch(action);
        settled = pending.next;
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
    finishDeferredLeave(settled, saved);
  }

  const drawId = `teach-compose-draw-${container.id}`;

  async function toggleDraw(on: boolean) {
    if (canDrawPools && !on && (state.current.pools?.length || Object.keys(state.current.quotas).length)) {
      const confirmed = await confirmDialog('关闭后会移除池和抽题配额，所有未剔除的题目都会出现在每份试卷中。', {
        title: '关闭随机抽题？', confirmLabel: '转为固定题',
      });
      if (!confirmed || !mountedRef.current) return;
    }
    dispatch({ type: 'setDraw', on });
  }

  return (
    <Workspace>
      <Toolbar
        className="h-auto min-h-10 shrink-0 flex-wrap border-b border-line bg-surface px-2"
        end={(
          <>
            <span
              aria-live="polite"
              className={cn(
                'inline-flex shrink-0 items-center gap-1.5 text-sm whitespace-nowrap text-warning-fg',
                changeCount === 0 && 'invisible',
              )}
            >
              <StatusDot tone="warning" />
              {`${changeCount} 项修改未保存`}
            </span>
            <Button type="button" variant="ghost" size="sm" disabled={changeCount === 0 || saving} onClick={() => dispatch({ type: 'discard' })}>
              放弃修改
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={(changeCount === 0 && !legacyPending) || issues.length > 0 || interactiveLocked}
              loading={saving}
              onClick={() => { void savePaper(); }}
            >
              {legacyPending && changeCount === 0 ? '重试保存' : '保存'}
            </Button>
          </>
        )}
      >
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={leave}>
          <ArrowLeft />
          返回工作台
        </Button>
        <span className="min-w-0 truncate text-sm font-semibold text-fg">{container.title}</span>
        <Badge variant="outline" size="sm" className="shrink-0">{purposeLabel}</Badge>
        {canDrawPools || (container.type === 'exam' && container.setPublication == null) ? (
          <label htmlFor={drawId} className="inline-flex shrink-0 items-center gap-2 text-sm text-fg">
            <Switch
              id={drawId}
              size="sm"
              checked={state.current.draw}
              disabled={interactiveLocked || drawModeLocked}
              onCheckedChange={(on) => { void toggleDraw(on); }}
            />
            随机抽题
          </label>
        ) : null}
        <span className="shrink-0 text-sm whitespace-nowrap text-fg-muted tabular">{paperSummary(state.current)}</span>
      </Toolbar>
      {banner !== null || saveError !== null || legacyPending || showLabAppendEntry ? (
        <div className="flex shrink-0 flex-col gap-2 border-b border-line px-3 py-2">
          {banner !== null ? (
            <Alert
              tone="warning"
              action={(
                <Button type="button" variant="secondary" size="sm" onClick={askUnlock}>
                  仍要修改
                </Button>
              )}
            >
              {banner}
            </Alert>
          ) : null}
          {showLabAppendEntry && midExamMeta?.pendingBatch ? (
            <Alert
              tone="warning"
              action={(
                <Button type="button" variant="secondary" size="sm" loading={appendBusy} onClick={() => { void resumePendingAppend(); }}>
                  继续完成中断批次
                </Button>
              )}
            >
              {`检测到未完成的考中追加批次（第 ${midExamMeta.pendingBatch.order} 批，共 ${midExamMeta.pendingBatch.pids.length} 题），请按原批次号继续同步，确保全场学生不漏题。`}
            </Alert>
          ) : showLabAppendEntry && midExamMeta?.eligible ? (
            <Alert
              tone="info"
              action={!appendMode ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={saving || appendBusy || changeCount > 0}
                  onClick={enterAppendMode}
                >
                  考中追加固定题
                </Button>
              ) : undefined}
            >
              {`本场已关联机房考试活动且已有 ${startedCount} 人开卷。原题不可直接删除、替换或重排（错题可使用「剔除」）；如需临时补发固定题，请通过专用「考中追加固定题」通道全场追加。`}
            </Alert>
          ) : showLabAppendEntry && midExamMeta?.blockedReason ? (
            <Alert tone="warning">{midExamMeta.blockedReason}</Alert>
          ) : null}
          {legacyPending ? (
            <Alert tone="warning">试卷已写入，成绩重算或题目可见性更新尚未完成。请重试保存。</Alert>
          ) : null}
          {saveError !== null ? (
            <Alert tone="danger" onDismiss={() => setSaveError(null)}>{saveError}</Alert>
          ) : null}
        </div>
      ) : null}
      <div className="shrink-0 border-b border-line px-2 py-2 lg:hidden">
        <MiniTabs<Pane>
          fullWidth
          size="sm"
          aria-label="切换"
          value={pane}
          onValueChange={setPane}
          items={[
            { value: 'bank', label: '题库' },
            { value: 'paper', label: '试卷', count: state.current.items.length },
          ]}
        />
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={onDragStart}
        onDragCancel={onDragCancel}
        onDragEnd={onDragEnd}
      >
        {/* ds-allow DS004: 组卷台左栏 24rem，右栏占剩余宽度，间距档写不出这条轨道 */}
        <div className="grid min-h-0 flex-1 overflow-hidden lg:grid-cols-[24rem_minmax(0,1fr)]">
          <div className={paneClass(pane === 'bank', true)}>
            <div className="min-h-0 w-full flex-1">
              <BankPane
                type={container.setPublication != null ? 'exam' : container.type}
                locked={appendMode ? appendBusy : (interactiveLocked || labStructureLocked)}
                inPaper={inPaper}
                selection={selection}
                pools={appendMode ? undefined : (state.current.draw ? state.current.pools : undefined)}
                onSelectMany={canDrawPools && !labStructureLocked ? (ids) => dispatch({ type: 'selectMany', ids }) : undefined}
                onToggleSelect={(docId, on) => dispatch({ type: 'select', docId, on })}
                onClearSelection={() => dispatch({ type: 'clearSelection' })}
                onAdd={(items, poolId) => {
                  remember(items);
                  if (appendMode) {
                    stageBankItems(items, true);
                    return;
                  }
                  addBankItems(items, poolId ? { ...EMPTY_TARGET, poolId } : EMPTY_TARGET, true);
                }}
                onCreateObjective={(kind, node) => setSheet({ kind, nodeId: node?.nodeId ?? null })}
                onItemsLoaded={remember}
                refreshToken={refreshToken}
              />
            </div>
          </div>
          <PaperColumn shown={pane === 'paper'}>
            <div className="min-h-0 w-full flex-1">
              <PaperPane
                state={paneState}
                dispatch={dispatch}
                drawModeLocked={drawModeLocked}
                midExamStarted={labStructureLocked}
                midExamAppendStaged={appendMode ? {
                  items: stagedItems,
                  scored: paperIsScored(state.current),
                  pendingBatchId: appendBatchId,
                  busy: appendBusy,
                  error: appendError,
                  onSetScore: updateStagedScore,
                  onRemove: removeStagedItem,
                  onCommit: () => { void commitMidExamAppend(); },
                  onCancel: exitAppendMode,
                  onDismissError: () => setAppendError(null),
                } : undefined}
              />
            </div>
          </PaperColumn>
        </div>
        <DragOverlay>{dragPreview ? <DragPreview pid={dragPreview.pid} title={dragPreview.title} /> : null}</DragOverlay>
      </DndContext>
      {guardDialog}
      <ObjectiveSheet
        open={sheet !== null}
        onOpenChange={onSheetOpenChange}
        type={container.setPublication != null ? 'exam' : container.type}
        paperPoints={state.current.setCodePolicy !== undefined && state.current.setCodePolicy !== 'acm'}
        initialKind={sheet?.kind ?? 'single'}
        defaultScore={(kind) => defaultScoreFor(state.current, kind)}
        knowledgeOptions={payload.knowledgeOptions}
        defaultNodeId={sheet?.nodeId ?? null}
        onCreated={onCreated}
      />
    </Workspace>
  );
}
