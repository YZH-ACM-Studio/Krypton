/**
 * Composer draft: which paper is saved, which tab is open, and the lock.
 * Paper edits go through the paper model. A RangeError leaves the draft unchanged.
 */
import { TEACH_KIND_ORDER } from '@hydrooj/common';
import type { ProblemKind, TeachStatus } from '@hydrooj/common';
import {
  assignPool,
  insertItems,
  moveItem,
  paperAllowedKinds,
  paperIsGrouped,
  removeItem,
  removePool,
  setDraw,
  setGroupScore,
  setItemScore,
  setItemSyncRawMax,
  setPaperHint,
  setQuota,
  syncAllDriftedRawMax,
} from '../paper';
import type { PaperItem, PaperState, PaperTarget } from '../paper';
import { convertQuotas, createPool, editPool } from '../paper-pools';

export interface ComposeState {
  base: PaperState;
  current: PaperState;
  activeKind: ProblemKind | null;
  locked: boolean;
  selection: number[];
}

export type ComposeAction =
  | { type: 'add'; items: PaperItem[]; target: PaperTarget }
  | { type: 'move'; docId: number; stageId?: number | null; target: PaperTarget }
  | { type: 'remove'; docId: number; stageId?: number | null }
  | { type: 'setTarget'; target: number | null }
  | { type: 'toggleExcluded'; docId: number }
  | { type: 'setItemScore'; docId: number; score: number }
  | { type: 'setPaperHint'; docId: number; mode: PaperItem['hintOverride'] }
  | { type: 'setGroupScore'; kind: ProblemKind; score: number }
  | { type: 'syncRawMax'; docId: number; sync: boolean }
  | { type: 'syncAllRawMax' }
  | { type: 'setQuota'; kind: ProblemKind; count: number }
  | { type: 'setDraw'; on: boolean }
  | { type: 'convertQuotas' }
  | { type: 'createPool'; kind: ProblemKind }
  | { type: 'editPool'; id: string; patch: { name: string } | { count: number } }
  | { type: 'removePool'; id: string }
  | { type: 'removeMissingCandidates' }
  | { type: 'assignPool'; docId: number; id: string | null }
  | { type: 'selectMany'; ids: number[] }
  | { type: 'setActiveKind'; kind: ProblemKind }
  | { type: 'unlock' }
  | { type: 'select'; docId: number; on: boolean }
  | { type: 'clearSelection' }
  | { type: 'discard' }
  | { type: 'saved'; paper: PaperState; serverSync?: true };

function initialActiveKind(paper: PaperState): ProblemKind | null {
  if (!paperIsGrouped(paper)) return null;
  const allowed = paperAllowedKinds(paper);
  const present = new Set(paper.items.map((item) => item.kind));
  for (const kind of allowed) {
    if (present.has(kind)) return kind;
  }
  const first = allowed[0];
  if (first === undefined) throw new TypeError('teach_allowed_kinds_empty');
  return first;
}

export function initialComposeState(paper: PaperState, status: TeachStatus): ComposeState {
  return {
    base: paper,
    current: paper,
    activeKind: initialActiveKind(paper),
    locked: (paper.setCodePolicy === undefined || paper.setCodePolicy === 'acm') && (status === 'running' || status === 'ended'),
    selection: [],
  };
}

function applyPaper(state: ComposeState, update: (paper: PaperState) => PaperState): ComposeState {
  let current: PaperState;
  try {
    current = update(state.current);
  } catch (error: unknown) {
    if (error instanceof RangeError) return state;
    throw error;
  }
  if (current === state.current) return state;
  return { ...state, current };
}

function selectDoc(state: ComposeState, docId: number, on: boolean): ComposeState {
  const selected = state.selection.includes(docId);
  if (on) {
    if (selected) return state;
    return { ...state, selection: [...state.selection, docId] };
  }
  if (!selected) return state;
  return { ...state, selection: state.selection.filter((id) => id !== docId) };
}

export function composeReducer(state: ComposeState, action: ComposeAction): ComposeState {
  const allowLocked = action.type === 'setActiveKind'
    || action.type === 'unlock'
    || action.type === 'select'
    || action.type === 'clearSelection'
    || (action.type === 'saved' && action.serverSync === true);
  if (state.locked && !allowLocked) {
    return state;
  }
  switch (action.type) {
    case 'add':
      return applyPaper(state, (paper) => {
        if (!paper.pools?.length) return insertItems(paper, action.items, action.target);
        const existing = new Set(paper.items.map((item) => item.docId));
        const added = new Set(action.items.map((item) => item.docId).filter((pid) => !existing.has(pid)));
        if (!added.size) return paper;
        // Re-adding a removed question uses the selected destination, even if an old pool still references it.
        const pools = paper.pools.map((pool) => ({ ...pool, pids: pool.pids.filter((pid) => !added.has(pid)) }));
        const next = insertItems({ ...paper, pools }, action.items, action.target);
        return action.target.poolId ? assignPool(next, [...added], action.target.poolId, action.target.beforeDocId) : next;
      });
    case 'move':
      return applyPaper(state, (paper) => {
        return action.target.poolId === undefined ? moveItem(paper, action.docId, action.target, action.stageId)
          : assignPool(paper, [action.docId], action.target.poolId, action.target.beforeDocId);
      });
    case 'remove':
      return applyPaper(state, (paper) => removeItem(paper, action.docId, action.stageId));
    case 'setTarget':
      return { ...state, current: { ...state.current, target: action.target } };
    case 'toggleExcluded':
      return {
        ...state,
        current: {
          ...state.current,
          items: state.current.items.map((item) => {
            if (item.docId !== action.docId) return item;
            const nextExcluded = !item.excluded;
            if (!nextExcluded) return { ...item, excluded: false };
            const nextItem: PaperItem = { ...item, excluded: true };
            delete nextItem.syncRawMax;
            return nextItem;
          }),
        },
      };
    case 'setItemScore':
      return applyPaper(state, (paper) => setItemScore(paper, action.docId, action.score));
    case 'setPaperHint':
      return applyPaper(state, (paper) => setPaperHint(paper, action.docId, action.mode));
    case 'setGroupScore':
      return applyPaper(state, (paper) => setGroupScore(paper, action.kind, action.score));
    case 'syncRawMax':
      return applyPaper(state, (paper) => setItemSyncRawMax(paper, action.docId, action.sync));
    case 'syncAllRawMax':
      return applyPaper(state, (paper) => syncAllDriftedRawMax(paper));
    case 'setQuota':
      return applyPaper(state, (paper) => setQuota(paper, action.kind, action.count));
    case 'setDraw':
      return applyPaper(state, (paper) => setDraw(paper, action.on));
    case 'convertQuotas':
      return applyPaper(state, (paper) => {
        const pools = convertQuotas(paper);
        if (typeof pools === 'string') throw new TypeError(pools);
        return { ...paper, pools, quotas: {} };
      });
    case 'createPool':
      return applyPaper(state, (paper) => createPool(paper, action.kind));
    case 'editPool':
      return applyPaper(state, (paper) => editPool(paper, action.id, action.patch));
    case 'removePool':
      return applyPaper(state, (paper) => removePool(paper, action.id));
    case 'removeMissingCandidates':
      return applyPaper(state, (paper) => {
        const available = new Set(paper.items.map((item) => item.docId));
        const pools = paper.pools?.map((pool) => ({ ...pool, pids: pool.pids.filter((pid) => available.has(pid)) }));
        return { ...paper, pools };
      });
    case 'assignPool':
      return applyPaper(state, (paper) => assignPool(paper, [action.docId], action.id));
    case 'selectMany':
      return { ...state, selection: [...new Set(action.ids)] };
    case 'setActiveKind':
      if (state.activeKind === action.kind) return state;
      return { ...state, activeKind: action.kind };
    case 'unlock':
      if (!state.locked) return state;
      return { ...state, locked: false };
    case 'select':
      return selectDoc(state, action.docId, action.on);
    case 'clearSelection':
      if (state.selection.length === 0) return state;
      return { ...state, selection: [] };
    case 'discard':
      if (state.current === state.base && state.selection.length === 0) return state;
      return { ...state, current: state.base, selection: [] };
    case 'saved':
      return { ...state, base: action.paper, current: action.paper };
    default: {
      const unexpected: never = action;
      throw new TypeError(`teach_compose_action_invalid:${String(unexpected)}`);
    }
  }
}

/** Kinds of problems added since prev that did not land on the tab that was open. */
export function landedKindsOutsideActive(prev: ComposeState, next: ComposeState): ProblemKind[] {
  const active = prev.activeKind;
  if (active === null) return [];
  const before = new Set(prev.current.items.map((item) => item.docId));
  const landed = new Set<ProblemKind>();
  for (const item of next.current.items) {
    if (before.has(item.docId) || item.kind === active) continue;
    landed.add(item.kind);
  }
  return TEACH_KIND_ORDER.filter((kind) => landed.has(kind));
}
