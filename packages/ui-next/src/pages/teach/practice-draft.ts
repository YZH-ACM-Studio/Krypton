/**
 * Draft reducer with undo history for the unified practice stage + problem composer.
 */
import { insertItems, moveItem, type PaperItem, type PaperState } from './paper';
import {
  addPracticeStage,
  clearPracticeStage,
  deletePracticeStage,
  movePracticeItemStep,
  renamePracticeStage,
  removePracticeItems,
  reorderPracticeStage,
  setPracticeStagePrereqs,
  sortPracticeStageItems,
  transferPracticeItems,
  type PracticeSortKey,
} from './practice-model';

const MAX_UNDO_HISTORY = 30;

export interface PracticeDraftState {
  base: PaperState;
  current: PaperState;
  history: PaperState[];
  activeStageId: number;
  targetStageId: number;
  targetManual: boolean;
  selectedInStage: number[];
  bankSelection: number[];
}

export type PracticeDraftAction =
  | { type: 'selectStage'; stageId: number }
  | { type: 'setTargetStage'; stageId: number }
  | { type: 'addStage'; title?: string }
  | { type: 'renameStage'; stageId: number; title: string; recordHistory?: boolean }
  | { type: 'setPrereqs'; stageId: number; requireIds: number[] }
  | { type: 'reorderStage'; stageId: number; targetIndex: number }
  | { type: 'deleteStage'; stageId: number; moveToStageId: number | null }
  | { type: 'clearStage'; stageId: number }
  | { type: 'addItems'; items: PaperItem[]; stageId: number; beforeDocId?: number | null }
  | { type: 'moveItemWithinStage'; stageId: number; docId: number; beforeDocId: number | null }
  | { type: 'moveItemStep'; stageId: number; docId: number; delta: -1 | 1 }
  | { type: 'transferItems'; docIds: number[]; fromStageId: number; toStageId: number; mode: 'move' | 'copy' }
  | { type: 'removeItems'; docIds: number[]; stageId: number }
  | { type: 'sortStage'; stageId: number; by: PracticeSortKey }
  | { type: 'toggleSelectInStage'; docId: number; on: boolean }
  | { type: 'selectAllInStage' }
  | { type: 'clearSelectInStage' }
  | { type: 'toggleBankSelect'; docId: number; on: boolean }
  | { type: 'clearBankSelect' }
  | { type: 'undo' }
  | { type: 'discard' }
  | { type: 'saved'; paper: PaperState };

function firstStageId(paper: PaperState): number {
  const first = paper.stages?.[0]?.id;
  if (typeof first !== 'number') throw new TypeError('practice_stages_missing');
  return first;
}

function resolveStageId(paper: PaperState, candidate: number | null | undefined): number {
  const stages = paper.stages ?? [];
  if (typeof candidate === 'number' && stages.some((stage) => stage.id === candidate)) {
    return candidate;
  }
  return firstStageId(paper);
}

export function initialPracticeDraftState(
  paper: PaperState,
  preferredStageId?: number | null,
): PracticeDraftState {
  const initialStage = resolveStageId(paper, preferredStageId);
  return {
    base: paper,
    current: paper,
    history: [],
    activeStageId: initialStage,
    targetStageId: initialStage,
    targetManual: false,
    selectedInStage: [],
    bankSelection: [],
  };
}

function pushSnapshot(history: readonly PaperState[], snapshot: PaperState): PaperState[] {
  const next = [...history, snapshot];
  if (next.length > MAX_UNDO_HISTORY) return next.slice(next.length - MAX_UNDO_HISTORY);
  return next;
}

function applyPaperMutation(
  state: PracticeDraftState,
  update: (paper: PaperState) => PaperState,
  options?: { recordHistory?: boolean },
): PracticeDraftState {
  let nextPaper: PaperState;
  try {
    nextPaper = update(state.current);
  } catch (error: unknown) {
    if (error instanceof RangeError) return state;
    throw error;
  }
  if (nextPaper === state.current) return state;
  const recordHistory = options?.recordHistory ?? true;
  const activeStageId = resolveStageId(nextPaper, state.activeStageId);
  const targetStageId = resolveStageId(nextPaper, state.targetStageId);
  const activeDocIds = new Set(
    nextPaper.items.filter((item) => item.stageId === activeStageId).map((item) => item.docId),
  );
  return {
    ...state,
    current: nextPaper,
    history: recordHistory ? pushSnapshot(state.history, state.current) : state.history,
    activeStageId,
    targetStageId,
    selectedInStage: state.selectedInStage.filter((id) => activeDocIds.has(id)),
  };
}

function toggleId(list: readonly number[], id: number, on: boolean): number[] {
  const exists = list.includes(id);
  if (on) return exists ? list.slice() : [...list, id];
  return exists ? list.filter((entry) => entry !== id) : list.slice();
}

export function practiceDraftReducer(
  state: PracticeDraftState,
  action: PracticeDraftAction,
): PracticeDraftState {
  switch (action.type) {
    case 'selectStage': {
      const nextStageId = resolveStageId(state.current, action.stageId);
      const nextTarget = state.targetManual ? state.targetStageId : nextStageId;
      return {
        ...state,
        activeStageId: nextStageId,
        targetStageId: nextTarget,
        selectedInStage: nextStageId === state.activeStageId ? state.selectedInStage : [],
      };
    }
    case 'setTargetStage': {
      const nextTarget = resolveStageId(state.current, action.stageId);
      return {
        ...state,
        targetStageId: nextTarget,
        targetManual: true,
      };
    }
    case 'addStage': {
      const { next, stageId } = addPracticeStage(state.current, action.title);
      return {
        ...state,
        current: next,
        history: pushSnapshot(state.history, state.current),
        activeStageId: stageId,
        targetStageId: state.targetManual ? state.targetStageId : stageId,
        selectedInStage: [],
      };
    }
    case 'renameStage':
      return applyPaperMutation(
        state,
        (paper) => renamePracticeStage(paper, action.stageId, action.title),
        { recordHistory: action.recordHistory },
      );
    case 'setPrereqs':
      return applyPaperMutation(state, (paper) => setPracticeStagePrereqs(paper, action.stageId, action.requireIds));
    case 'reorderStage':
      return applyPaperMutation(state, (paper) => reorderPracticeStage(paper, action.stageId, action.targetIndex));
    case 'deleteStage': {
      const stages = state.current.stages ?? [];
      const deletedIndex = stages.findIndex((stage) => stage.id === action.stageId);
      const mutated = applyPaperMutation(
        state,
        (paper) => deletePracticeStage(paper, action.stageId, action.moveToStageId),
      );
      if (mutated === state) return state;
      const remaining = mutated.current.stages ?? [];
      const fallback = action.moveToStageId !== null
        ? resolveStageId(mutated.current, action.moveToStageId)
        : remaining[Math.max(0, Math.min(deletedIndex, remaining.length - 1))]?.id ?? firstStageId(mutated.current);
      const nextActive = state.activeStageId === action.stageId ? fallback : mutated.activeStageId;
      const nextTarget = state.targetStageId === action.stageId ? nextActive : mutated.targetStageId;
      return {
        ...mutated,
        activeStageId: nextActive,
        targetStageId: nextTarget,
        selectedInStage: nextActive === state.activeStageId ? mutated.selectedInStage : [],
      };
    }
    case 'clearStage':
      return applyPaperMutation(state, (paper) => clearPracticeStage(paper, action.stageId));
    case 'addItems': {
      if (action.items.length === 0) return state;
      const mutated = applyPaperMutation(
        state,
        (paper) => insertItems(paper, action.items, {
          beforeDocId: action.beforeDocId ?? null,
          stageId: action.stageId,
        }),
      );
      if (mutated === state) return state;
      return { ...mutated, bankSelection: [] };
    }
    case 'moveItemWithinStage':
      return applyPaperMutation(
        state,
        (paper) => moveItem(paper, action.docId, {
          beforeDocId: action.beforeDocId,
          stageId: action.stageId,
        }, action.stageId),
      );
    case 'moveItemStep':
      return applyPaperMutation(
        state,
        (paper) => movePracticeItemStep(paper, action.stageId, action.docId, action.delta),
      );
    case 'transferItems':
      return applyPaperMutation(
        state,
        (paper) => transferPracticeItems(paper, action.docIds, action.fromStageId, action.toStageId, action.mode),
      );
    case 'removeItems':
      return applyPaperMutation(state, (paper) => removePracticeItems(paper, action.docIds, action.stageId));
    case 'sortStage':
      return applyPaperMutation(state, (paper) => sortPracticeStageItems(paper, action.stageId, action.by));
    case 'toggleSelectInStage':
      return {
        ...state,
        selectedInStage: toggleId(state.selectedInStage, action.docId, action.on),
      };
    case 'selectAllInStage': {
      const stagePids = state.current.items
        .filter((item) => item.stageId === state.activeStageId)
        .map((item) => item.docId);
      return { ...state, selectedInStage: stagePids };
    }
    case 'clearSelectInStage':
      return state.selectedInStage.length === 0 ? state : { ...state, selectedInStage: [] };
    case 'toggleBankSelect':
      return {
        ...state,
        bankSelection: toggleId(state.bankSelection, action.docId, action.on),
      };
    case 'clearBankSelect':
      return state.bankSelection.length === 0 ? state : { ...state, bankSelection: [] };
    case 'undo': {
      if (state.history.length === 0) return state;
      const previous = state.history[state.history.length - 1];
      if (!previous) return state;
      const activeStageId = resolveStageId(previous, state.activeStageId);
      const targetStageId = resolveStageId(previous, state.targetStageId);
      return {
        ...state,
        current: previous,
        history: state.history.slice(0, -1),
        activeStageId,
        targetStageId,
        selectedInStage: [],
      };
    }
    case 'discard': {
      const activeStageId = resolveStageId(state.base, state.activeStageId);
      const targetStageId = state.targetManual ? resolveStageId(state.base, state.targetStageId) : activeStageId;
      return {
        ...state,
        current: state.base,
        history: [],
        activeStageId,
        targetStageId,
        selectedInStage: [],
        bankSelection: [],
      };
    }
    case 'saved': {
      const activeStageId = resolveStageId(action.paper, state.activeStageId);
      const targetStageId = resolveStageId(action.paper, state.targetStageId);
      return {
        ...state,
        base: action.paper,
        current: action.paper,
        history: [],
        activeStageId,
        targetStageId,
        selectedInStage: [],
      };
    }
    default: {
      const unexpected: never = action;
      throw new TypeError(`practice_draft_action_invalid:${String(unexpected)}`);
    }
  }
}
