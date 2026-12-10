/**
 * Pure domain helpers for multi-stage practice problem sets.
 * Mutations return a fresh normalized PaperState without mutating inputs.
 */
import type { TeachBankItem } from './model';
import {
  insertItems,
  normalizePaper,
  type PaperItem,
  type PaperStage,
  type PaperState,
} from './paper';

export type PracticeSortKey = 'pid' | 'title' | 'diff_asc' | 'diff_desc';

export interface ProblemOccurrence {
  stageId: number;
  stageIndex: number;
  stageTitle: string;
}

export interface PracticeTotals {
  stageCount: number;
  refCount: number;
  uniqueCount: number;
  duplicateCount: number;
  hiddenCount: number;
  occurrences: Map<number, ProblemOccurrence[]>;
}

function requireStages(state: PaperState): readonly PaperStage[] {
  if (state.type !== 'practice' || !Array.isArray(state.stages) || state.stages.length === 0) {
    throw new TypeError('practice_stages_missing');
  }
  return state.stages;
}

function requireStageIndex(stages: readonly PaperStage[], stageId: number): number {
  const index = stages.findIndex((stage) => stage.id === stageId);
  if (index < 0) throw new RangeError(`practice_stage_missing:${stageId}`);
  return index;
}

function cloneStages(stages: readonly PaperStage[]): PaperStage[] {
  return stages.map((stage) => ({
    id: stage.id,
    title: stage.title,
    requireIds: stage.requireIds.slice(),
  }));
}

export function computePracticeTotals(paper: PaperState): PracticeTotals {
  const stages = paper.stages ?? [];
  const stageMeta = new Map<number, { index: number; title: string }>();
  stages.forEach((stage, index) => {
    stageMeta.set(stage.id, { index: index + 1, title: stage.title });
  });

  const occurrences = new Map<number, ProblemOccurrence[]>();
  const uniqueDocs = new Set<number>();
  const hiddenDocs = new Set<number>();

  for (const item of paper.items) {
    uniqueDocs.add(item.docId);
    if (item.hidden) hiddenDocs.add(item.docId);
    if (item.stageId === null) continue;
    const meta = stageMeta.get(item.stageId);
    if (!meta) continue;
    const list = occurrences.get(item.docId) ?? [];
    list.push({ stageId: item.stageId, stageIndex: meta.index, stageTitle: meta.title });
    occurrences.set(item.docId, list);
  }

  let duplicateCount = 0;
  for (const list of occurrences.values()) {
    if (list.length > 1) duplicateCount += 1;
  }

  return {
    stageCount: stages.length,
    refCount: paper.items.length,
    uniqueCount: uniqueDocs.size,
    duplicateCount,
    hiddenCount: hiddenDocs.size,
    occurrences,
  };
}

export function unlockedStagesOf(stageId: number, stages: readonly PaperStage[]): Array<{ stage: PaperStage; index: number }> {
  const result: Array<{ stage: PaperStage; index: number }> = [];
  stages.forEach((stage, index) => {
    if (stage.requireIds.includes(stageId)) {
      result.push({ stage, index: index + 1 });
    }
  });
  return result;
}

/**
 * Returns true if setting `candidatePrereqId` as a prerequisite of `targetStageId`
 * would introduce a self-dependency or cycle in the prerequisite graph.
 */
export function wouldCreateStageCycle(
  targetStageId: number,
  candidatePrereqId: number,
  stages: readonly PaperStage[],
): boolean {
  if (targetStageId === candidatePrereqId) return true;
  const byId = new Map<number, PaperStage>();
  for (const stage of stages) byId.set(stage.id, stage);
  if (!byId.has(targetStageId) || !byId.has(candidatePrereqId)) return false;

  const visited = new Set<number>();
  const stack: number[] = [candidatePrereqId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (current === targetStageId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const node = byId.get(current);
    if (!node) continue;
    for (const reqId of node.requireIds) stack.push(reqId);
  }
  return false;
}

export function nextPracticeStageId(stages: readonly PaperStage[]): number {
  let max = 0;
  const seen = new Set<number>();
  for (const stage of stages) {
    if (!Number.isSafeInteger(stage.id) || stage.id <= 0 || seen.has(stage.id)) {
      throw new TypeError('practice_stage_id_invalid');
    }
    seen.add(stage.id);
    if (stage.id > max) max = stage.id;
  }
  const next = max + 1;
  if (!Number.isSafeInteger(next)) throw new TypeError('practice_stage_id_invalid');
  return next;
}

export function addPracticeStage(state: PaperState, title?: string): { next: PaperState; stageId: number } {
  const stages = requireStages(state);
  const stageId = nextPracticeStageId(stages);
  const nextTitle = title !== undefined ? title : `阶段 ${stages.length + 1}`;
  const nextStages = [...cloneStages(stages), { id: stageId, title: nextTitle, requireIds: [] }];
  return {
    stageId,
    next: normalizePaper({ ...state, stages: nextStages }),
  };
}

export function renamePracticeStage(state: PaperState, stageId: number, title: string): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  const nextStages = stages.map((stage) => (
    stage.id === stageId ? { ...stage, title, requireIds: stage.requireIds.slice() } : { ...stage, requireIds: stage.requireIds.slice() }
  ));
  return { ...state, stages: nextStages };
}

export function setPracticeStagePrereqs(
  state: PaperState,
  stageId: number,
  requireIds: readonly number[],
): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  const byId = new Set(stages.map((stage) => stage.id));
  const chosen = new Set<number>();
  for (const id of requireIds) {
    if (!byId.has(id)) throw new RangeError(`practice_prereq_missing:${id}`);
    if (wouldCreateStageCycle(stageId, id, stages)) {
      throw new RangeError(`practice_prereq_cycle:${stageId}:${id}`);
    }
    chosen.add(id);
  }
  const ordered = stages.map((stage) => stage.id).filter((id) => chosen.has(id));
  const nextStages = stages.map((stage) => (
    stage.id === stageId
      ? { ...stage, requireIds: ordered }
      : { ...stage, requireIds: stage.requireIds.slice() }
  ));
  return { ...state, stages: nextStages };
}

export function reorderPracticeStage(state: PaperState, stageId: number, targetIndex: number): PaperState {
  const stages = requireStages(state);
  const fromIndex = requireStageIndex(stages, stageId);
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= stages.length) {
    throw new RangeError('practice_stage_index_invalid');
  }
  if (fromIndex === targetIndex) return state;
  const nextStages = cloneStages(stages);
  const [moved] = nextStages.splice(fromIndex, 1);
  if (!moved) throw new RangeError('practice_stage_missing');
  nextStages.splice(targetIndex, 0, moved);
  return normalizePaper({ ...state, stages: nextStages });
}

export function deletePracticeStage(
  state: PaperState,
  stageId: number,
  moveToStageId: number | null,
): PaperState {
  const stages = requireStages(state);
  if (stages.length <= 1) throw new RangeError('practice_last_stage');
  requireStageIndex(stages, stageId);
  if (moveToStageId !== null) {
    if (moveToStageId === stageId) throw new RangeError('practice_delete_same_target');
    requireStageIndex(stages, moveToStageId);
  }

  const remainingStages = stages
    .filter((stage) => stage.id !== stageId)
    .map((stage) => ({
      ...stage,
      requireIds: stage.requireIds.filter((id) => id !== stageId),
    }));

  let nextItems: PaperItem[];
  if (moveToStageId === null) {
    nextItems = state.items.filter((item) => item.stageId !== stageId);
  } else {
    const destSeen = new Set(
      state.items.filter((item) => item.stageId === moveToStageId).map((item) => item.docId),
    );
    const movedItems: PaperItem[] = [];
    for (const item of state.items) {
      if (item.stageId !== stageId) continue;
      if (destSeen.has(item.docId)) continue;
      destSeen.add(item.docId);
      movedItems.push({ ...item, stageId: moveToStageId });
    }
    const kept = state.items.filter((item) => item.stageId !== stageId);
    const insertState: PaperState = { ...state, stages: remainingStages, items: kept };
    return insertItems(insertState, movedItems, { beforeDocId: null, stageId: moveToStageId });
  }

  return normalizePaper({ ...state, stages: remainingStages, items: nextItems });
}

export function clearPracticeStage(state: PaperState, stageId: number): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  const nextItems = state.items.filter((item) => item.stageId !== stageId);
  if (nextItems.length === state.items.length) return state;
  return normalizePaper({ ...state, items: nextItems });
}

export function transferPracticeItems(
  state: PaperState,
  docIds: readonly number[],
  fromStageId: number,
  toStageId: number,
  mode: 'move' | 'copy',
): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, fromStageId);
  requireStageIndex(stages, toStageId);
  if (docIds.length === 0) return state;
  if (fromStageId === toStageId && mode === 'move') return state;

  const docSet = new Set(docIds);
  const sourceItems = state.items.filter((item) => item.stageId === fromStageId && docSet.has(item.docId));
  if (sourceItems.length === 0) return state;

  const destExisting = new Set(
    state.items.filter((item) => item.stageId === toStageId).map((item) => item.docId),
  );
  const incoming = sourceItems
    .filter((item) => !destExisting.has(item.docId))
    .map((item) => ({ ...item, stageId: toStageId }));

  const baseItems = mode === 'move'
    ? state.items.filter((item) => item.stageId !== fromStageId || !docSet.has(item.docId))
    : state.items;

  if (incoming.length === 0 && mode === 'copy') return state;
  return insertItems({ ...state, items: baseItems }, incoming, { beforeDocId: null, stageId: toStageId });
}

export function removePracticeItems(state: PaperState, docIds: readonly number[], stageId: number): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  if (docIds.length === 0) return state;
  const docSet = new Set(docIds);
  const nextItems = state.items.filter((item) => item.stageId !== stageId || !docSet.has(item.docId));
  if (nextItems.length === state.items.length) return state;
  return normalizePaper({ ...state, items: nextItems });
}

export function movePracticeItemStep(
  state: PaperState,
  stageId: number,
  docId: number,
  delta: -1 | 1,
): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  const stageItems = state.items.filter((item) => item.stageId === stageId);
  const fromIndex = stageItems.findIndex((item) => item.docId === docId);
  const toIndex = fromIndex + delta;
  if (fromIndex < 0 || toIndex < 0 || toIndex >= stageItems.length) return state;

  const reordered = stageItems.slice();
  const [picked] = reordered.splice(fromIndex, 1);
  if (!picked) return state;
  reordered.splice(toIndex, 0, picked);

  let cursor = 0;
  const nextItems = state.items.map((item) => {
    if (item.stageId !== stageId) return item;
    const replacement = reordered[cursor];
    cursor += 1;
    return replacement ?? item;
  });
  return normalizePaper({ ...state, items: nextItems });
}

function difficultyRank(value: number | null | undefined, descending: boolean): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return descending ? -1 : 999;
}

export function sortPracticeStageItems(state: PaperState, stageId: number, by: PracticeSortKey): PaperState {
  const stages = requireStages(state);
  requireStageIndex(stages, stageId);
  const stageItems = state.items.filter((item) => item.stageId === stageId);
  if (stageItems.length < 2) return state;

  const sorted = stageItems
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      let cmp = 0;
      if (by === 'pid') {
        cmp = left.item.pid.localeCompare(right.item.pid, 'zh-CN');
      } else if (by === 'title') {
        cmp = left.item.title.localeCompare(right.item.title, 'zh-CN');
      } else if (by === 'diff_asc') {
        cmp = difficultyRank(left.item.difficulty, false) - difficultyRank(right.item.difficulty, false)
          || left.item.pid.localeCompare(right.item.pid, 'zh-CN');
      } else if (by === 'diff_desc') {
        cmp = difficultyRank(right.item.difficulty, true) - difficultyRank(left.item.difficulty, true)
          || left.item.pid.localeCompare(right.item.pid, 'zh-CN');
      }
      return cmp || left.index - right.index;
    })
    .map((entry) => entry.item);

  let cursor = 0;
  const nextItems = state.items.map((item) => {
    if (item.stageId !== stageId) return item;
    const replacement = sorted[cursor];
    cursor += 1;
    return replacement ?? item;
  });
  return normalizePaper({ ...state, items: nextItems });
}

function sameNumberList(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function describePracticeChanges(base: PaperState, current: PaperState): string[] {
  const baseStages = base.stages ?? [];
  const curStages = current.stages ?? [];
  const baseById = new Map(baseStages.map((stage) => [stage.id, stage]));
  const curById = new Map(curStages.map((stage) => [stage.id, stage]));
  const diffs: string[] = [];

  const baseOrder = baseStages.map((stage) => stage.id).filter((id) => curById.has(id));
  const curOrder = curStages.map((stage) => stage.id).filter((id) => baseById.has(id));
  if (!sameNumberList(baseOrder, curOrder)) diffs.push('调整了阶段顺序');

  const stageItems = (paper: PaperState, stageId: number) => paper.items
    .filter((item) => item.stageId === stageId)
    .map((item) => item.docId);

  for (const stage of curStages) {
    const label = stage.title.trim() || `阶段 ${curStages.indexOf(stage) + 1}`;
    const prev = baseById.get(stage.id);
    const curPids = stageItems(current, stage.id);
    if (!prev) {
      diffs.push(`新建阶段「${label}」（${curPids.length} 题）`);
      continue;
    }
    const prevLabel = prev.title.trim() || `阶段 ${baseStages.indexOf(prev) + 1}`;
    if (prev.title !== stage.title) {
      diffs.push(`阶段「${prevLabel}」改名为「${label}」`);
    }
    if (!sameNumberList(prev.requireIds, stage.requireIds)) {
      diffs.push(`修改了「${label}」的先修关系`);
    }
    const prevPids = stageItems(base, stage.id);
    const prevSet = new Set(prevPids);
    const curSet = new Set(curPids);
    const added = curPids.filter((id) => !prevSet.has(id)).length;
    const removed = prevPids.filter((id) => !curSet.has(id)).length;
    if (added > 0) diffs.push(`「${label}」加入 ${added} 题`);
    if (removed > 0) diffs.push(`「${label}」移出 ${removed} 题`);
    if (added === 0 && removed === 0 && !sameNumberList(prevPids, curPids)) {
      diffs.push(`调整了「${label}」的题序`);
    }
  }

  for (const prev of baseStages) {
    if (!curById.has(prev.id)) {
      const prevLabel = prev.title.trim() || `阶段 ${baseStages.indexOf(prev) + 1}`;
      diffs.push(`删除阶段「${prevLabel}」`);
    }
  }
  return diffs;
}

export function parsePastedProblemTokens(raw: string, limit = 50): { tokens: string[]; truncated: number } {
  const parts = raw
    .split(/[\s,，;；、]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const token of parts) {
    const key = token.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(token);
  }
  if (unique.length <= limit) return { tokens: unique, truncated: 0 };
  return { tokens: unique.slice(0, limit), truncated: unique.length - limit };
}

export function matchBankItemToToken(items: readonly TeachBankItem[], token: string): TeachBankItem | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  const exactPid = items.find((item) => item.pid.trim().toUpperCase() === upper);
  if (exactPid) return exactPid;
  if (/^[1-9]\d*$/.test(trimmed)) {
    const num = Number(trimmed);
    return items.find((item) => item.docId === num) ?? null;
  }
  const pMatch = /^P([1-9]\d*)$/.exec(upper);
  if (pMatch?.[1]) {
    const num = Number(pMatch[1]);
    return items.find((item) => item.docId === num) ?? null;
  }
  return null;
}

export function matchesPracticeQuery(item: Pick<PaperItem, 'pid' | 'title'>, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return item.pid.toLowerCase().includes(normalized) || item.title.toLowerCase().includes(normalized);
}

export function practiceSummaryText(paper: PaperState): string {
  const totals = computePracticeTotals(paper);
  if (totals.uniqueCount === 0) return '还没有题目';
  const refSuffix = totals.refCount !== totals.uniqueCount ? `（${totals.refCount} 引用）` : '';
  return `${totals.stageCount} 个阶段 · ${totals.uniqueCount} 道题${refSuffix}`;
}
