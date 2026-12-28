/**
 * Pure paper model shared by the read-only problems tab and the composer.
 * Mutations return a new state and normalize it; they do not mutate the input.
 */
import { assertSetDrawPools, inspectSetDrawPools, drawnPaperRange, roundPaperPoints, setDrawCount, TEACH_ALLOWED_KINDS, TEACH_KIND_ORDER, isTeachGroupedByKind, ptaLabel, validPaperPoints } from '@hydrooj/common';
import type { ProblemKind, SetCodePolicy, SetDrawPool, TeachType } from '@hydrooj/common';
import { draftDraw, poolFacts, poolIndex, poolRepairs } from './paper-pools';
import type { TeachContainerSummary, TeachPaper } from './model';

export interface PaperItem {
  excluded?: boolean;
  hintOverride?: 'on' | 'off';
  compiledFill?: boolean;
  appendedBatchOrder?: number;
  docId: number;
  pid: string;
  title: string;
  kind: ProblemKind;
  score: number | null;
  rawMax?: number;
  currentRawMax?: number;
  syncRawMax?: boolean;
  hidden: boolean;
  difficulty?: number | null;
  stageId: number | null;
}

export interface PaperStage {
  id: number;
  title: string;
  requireIds: number[];
}

export interface PaperState {
  revision?: number;
  legacyPaperVersion?: string;
  /** The points editor owns its revision. ACM-scored sets pass it separately. */
  hintEditor?: { revision?: number };
  target?: number | null;
  type: TeachType;
  rule: string;
  setCodePolicy?: SetCodePolicy;
  items: PaperItem[];
  stages: PaperStage[] | null;
  draw: boolean;
  pools?: SetDrawPool[];
  drawRounds?: number;
  quotas: Partial<Record<ProblemKind, number>>;
}

export interface PaperTarget {
  beforeDocId: number | null;
  stageId: number | null;
  poolId?: string | null;
}

type PaperIssueCode = 'quota_exceeds_pool' | 'mixed_scores_in_draw' | 'quota_invalid' | 'pool_required' | 'pool_name_required' | 'pool_missing_candidates';

export interface PaperIssue {
  kind: ProblemKind | null;
  issue: PaperIssueCode;
}

const SCORE_MIN = 1;
const SCORE_MAX = 1000;
const SUMMARY_SEP = ' \u00B7 ';
const SCORED_OI_RULES: readonly string[] = ['oi', 'ioi', 'strictioi'];

export const DEFAULT_KIND_SCORE: Readonly<Record<ProblemKind, number>> = Object.freeze({
  true_false: 2,
  single: 2,
  multi: 4,
  blank: 2,
  program_fill: 10,
  subjective: 10,
  function: 10,
  programming: 20,
});

function copyItem(item: PaperItem): PaperItem {
  return {
    docId: item.docId,
    pid: item.pid,
    title: item.title,
    kind: item.kind,
    ...(item.hintOverride ? { hintOverride: item.hintOverride } : {}),
    ...(item.compiledFill ? { compiledFill: true } : {}),
    ...(item.appendedBatchOrder === undefined ? {} : { appendedBatchOrder: item.appendedBatchOrder }),
    ...(item.excluded ? { excluded: true } : {}),
    score: item.score,
    ...(item.rawMax === undefined ? {} : { rawMax: item.rawMax }),
    ...(item.currentRawMax === undefined ? {} : { currentRawMax: item.currentRawMax }),
    ...(item.syncRawMax ? { syncRawMax: true } : {}),
    hidden: item.hidden,
    ...(item.difficulty === undefined ? {} : { difficulty: item.difficulty }),
    stageId: item.stageId,
  };
}

export function isCodeScaleKind(kind: ProblemKind): boolean {
  return kind === 'programming' || kind === 'function' || kind === 'program_fill';
}

export function canEditPaperHint(item: PaperItem): boolean {
  return item.kind === 'programming' || item.kind === 'function' || (item.kind === 'program_fill' && item.compiledFill === true);
}

export function setPaperHint(paper: PaperState, docId: number, mode: PaperItem['hintOverride']): PaperState {
  const selected = requireItem(paper, docId);
  if (!paper.hintEditor || !canEditPaperHint(selected) || selected.excluded) throw new TypeError('paper_hint_unavailable');
  if (mode === selected.hintOverride) return paper;
  const next = { ...selected };
  if (mode === undefined) delete next.hintOverride;
  else next.hintOverride = mode;
  return { ...paper, items: paper.items.map((item) => item === selected ? next : item) };
}

export function paperHintOverrides(paper: PaperState): Record<number, 'on' | 'off'> {
  const result: Record<number, 'on' | 'off'> = {};
  for (const item of paper.items) {
    if (item.hintOverride !== undefined) result[item.docId] = item.hintOverride;
  }
  return result;
}

export function itemHasRawMaxDrift(item: Pick<PaperItem, 'excluded' | 'rawMax' | 'currentRawMax'>): boolean {
  return !item.excluded
    && typeof item.rawMax === 'number'
    && typeof item.currentRawMax === 'number'
    && item.rawMax !== item.currentRawMax;
}

export function itemEffectiveRawMax(item: Pick<PaperItem, 'rawMax' | 'currentRawMax' | 'syncRawMax'>): number | null {
  const value = item.syncRawMax ? (item.currentRawMax ?? item.rawMax) : (item.rawMax ?? item.currentRawMax);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function copyStages(stages: PaperStage[] | null): PaperStage[] | null {
  if (!stages) return null;
  return stages.map((stage) => ({
    id: stage.id,
    title: stage.title,
    requireIds: stage.requireIds.slice(),
  }));
}

function copyQuotas(quotas: Partial<Record<ProblemKind, number>>): Partial<Record<ProblemKind, number>> {
  return { ...quotas };
}

function kindRank(kind: ProblemKind): number {
  const index = TEACH_KIND_ORDER.indexOf(kind);
  return index === -1 ? TEACH_KIND_ORDER.length : index;
}

function stableSort(items: readonly PaperItem[], rankOf: (item: PaperItem) => number): PaperItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => rankOf(left.item) - rankOf(right.item) || left.index - right.index)
    .map((entry) => entry.item);
}

function normalizeItems(state: PaperState, items: readonly PaperItem[]): PaperItem[] {
  const copied = items.map(copyItem);
  if (state.pools?.length) {
    const membership = poolIndex(state.pools);
    const stride = state.pools.length + 1;
    return stableSort(copied, (item) => kindRank(item.kind) * stride + (membership.get(item.docId) ?? -1) + 1);
  }
  if (paperIsGrouped(state)) return stableSort(copied, (item) => kindRank(item.kind));
  if (state.type !== 'practice') return copied;
  const stages = state.stages ?? [];
  const rank = new Map(stages.map((stage, index) => [stage.id, index]));
  const tail = stages.length;
  return stableSort(copied, (item) => {
    if (item.stageId === null) return tail;
    return rank.get(item.stageId) ?? tail;
  });
}

function finish(state: PaperState, items: readonly PaperItem[], patch?: Partial<Pick<PaperState, 'draw' | 'quotas'>>): PaperState {
  const next: PaperState = {
    ...state,
    items: [],
    stages: copyStages(state.stages),
    draw: patch?.draw ?? state.draw,
    quotas: copyQuotas(patch?.quotas ?? state.quotas),
  };
  next.items = normalizeItems(next, items);
  if (next.pools?.length) {
    const membership = poolIndex(next.pools);
    // Keep old references visible until the teacher explicitly clears them or restores the candidate.
    const known = new Set([...state.items, ...items].map((item) => item.docId));
    const pools = next.pools.map((pool) => ({ ...pool, pids: pool.pids.filter((pid) => !known.has(pid)) }));
    for (const item of next.items) {
      const index = membership.get(item.docId);
      if (index !== undefined) pools[index]!.pids.push(item.docId);
    }
    next.pools = pools;
  }
  return next;
}

function countByKind(items: readonly PaperItem[]): Map<ProblemKind, number> {
  const counts = new Map<ProblemKind, number>();
  for (const item of items) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return counts;
}

function itemsByKind(items: readonly PaperItem[]): Map<ProblemKind, PaperItem[]> {
  const groups = new Map<ProblemKind, PaperItem[]>();
  for (const item of items) {
    const list = groups.get(item.kind);
    if (list) list.push(item);
    else groups.set(item.kind, [item]);
  }
  return groups;
}

/** A practice row identifies a chapter reference, not a globally unique problem. */
export function paperItemKey(item: Pick<PaperItem, 'docId' | 'stageId'>): string {
  return item.stageId === null ? String(item.docId) : `${item.stageId}:${item.docId}`;
}

function assertScore(score: number, configured: boolean): void {
  if (configured && validPaperPoints(score)) return;
  if (!Number.isSafeInteger(score) || score < SCORE_MIN || score > SCORE_MAX) throw new RangeError('paper_score_invalid');
}

function assertQuota(count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('paper_quota_invalid');
}

function requireItem(state: PaperState, docId: number, stageId?: number | null): PaperItem {
  const matches = state.items.filter((item) => item.docId === docId && (stageId === undefined || item.stageId === stageId));
  if (matches.length > 1) throw new TypeError('paper_item_ambiguous');
  const found = matches[0];
  if (!found) throw new TypeError('paper_item_missing');
  return found;
}

function lastStageId(stages: PaperStage[] | null): number | null {
  if (!stages || stages.length === 0) return null;
  return stages[stages.length - 1]?.id ?? null;
}

function practiceStageId(state: PaperState, items: readonly PaperItem[], target: PaperTarget): number | null {
  if (target.stageId !== null) return target.stageId;
  if (target.beforeDocId !== null) {
    const before = requireItem({ ...state, items: [...items] }, target.beforeDocId);
    if (before && before.stageId !== null) return before.stageId;
  }
  return lastStageId(state.stages);
}

function lastMatchingIndex(items: readonly PaperItem[], match: (item: PaperItem) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item && match(item)) return index;
  }
  return -1;
}

function placementIndex(items: readonly PaperItem[], placed: PaperItem, target: PaperTarget, grouped: boolean, practice: boolean): number {
  if (target.beforeDocId !== null) {
    const beforeIndex = items.findIndex((item) => item.docId === target.beforeDocId && (!practice || item.stageId === placed.stageId));
    const before = beforeIndex >= 0 ? items[beforeIndex] : undefined;
    if (before) {
      const kindOk = !grouped || before.kind === placed.kind;
      const stageOk = !practice || before.stageId === placed.stageId;
      if (kindOk && stageOk) return beforeIndex;
    }
  }
  if (grouped || practice) {
    const last = lastMatchingIndex(items, (item) => (grouped ? item.kind === placed.kind : item.stageId === placed.stageId));
    return last < 0 ? items.length : last + 1;
  }
  return items.length;
}

function insertAt(items: readonly PaperItem[], index: number, item: PaperItem): PaperItem[] {
  const next = items.slice();
  next.splice(index, 0, item);
  return next;
}

function uniformNumericScore(items: readonly PaperItem[]): number | null {
  if (items.length === 0) return null;
  const first = items[0]?.score;
  if (typeof first !== 'number') return null;
  for (const item of items) {
    if (item.score !== first) return null;
  }
  return first;
}

function scoresDiffer(items: readonly PaperItem[]): boolean {
  if (items.length === 0) return false;
  const first = items[0]?.score;
  return items.some((item) => item.score !== first);
}

function letterLabel(position: number): string {
  let value = position;
  let label = '';
  while (value > 0) {
    value -= 1;
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26);
  }
  return label;
}

function drawnCount(state: PaperState): number {
  if (state.pools) {
    return setDrawCount(draftDraw(state), state.items.filter((item) => !item.excluded).map((item) => item.docId));
  }
  const counts = countByKind(state.items.filter((item) => !item.excluded));
  let total = 0;
  for (const kind of TEACH_KIND_ORDER) {
    const quota = state.quotas[kind] ?? 0;
    if (quota >= 1 && (counts.get(kind) ?? 0) >= 1) total += quota;
  }
  return total;
}

function quotaChangedCount(before: Partial<Record<ProblemKind, number>>, after: Partial<Record<ProblemKind, number>>): number {
  let changes = 0;
  for (const kind of TEACH_KIND_ORDER) {
    const left = Object.hasOwn(before, kind) ? before[kind] : undefined;
    const right = Object.hasOwn(after, kind) ? after[kind] : undefined;
    if (left !== right) changes += 1;
  }
  return changes;
}

function wholePoolQuotas(items: readonly PaperItem[]): Partial<Record<ProblemKind, number>> {
  const counts = countByKind(items);
  const quotas: Partial<Record<ProblemKind, number>> = {};
  for (const kind of TEACH_KIND_ORDER) {
    const count = counts.get(kind) ?? 0;
    if (count > 0) quotas[kind] = count;
  }
  return quotas;
}

export function paperIsScored(state: PaperState): boolean {
  if (state.setCodePolicy !== undefined) return state.setCodePolicy !== 'acm';
  return state.type === 'homework' || state.type === 'exam' || SCORED_OI_RULES.includes(state.rule);
}

export function paperIsGrouped(state: PaperState): boolean {
  return state.setCodePolicy !== undefined || isTeachGroupedByKind(state.type);
}

export function paperAllowedKinds(state: PaperState): readonly ProblemKind[] {
  return state.setCodePolicy !== undefined ? TEACH_KIND_ORDER : TEACH_ALLOWED_KINDS[state.type];
}

export function paperFromPayload(paper: TeachPaper, container: Pick<TeachContainerSummary, 'type' | 'rule' | 'setCodePolicy' | 'setPurpose' | 'setPublication'>): PaperState {
  const purpose = container.setPurpose ?? container.rule;
  const practice = container.type === 'practice';
  const stages = practice && paper.stages
    ? paper.stages.map((stage) => ({
      id: stage.id,
      title: stage.title,
      requireIds: stage.requireIds.slice(),
    }))
    : null;
  const problemItem = (problem: TeachPaper['problems'][number], stageId: number | null): PaperItem => ({
    docId: problem.docId,
    pid: problem.pid,
    title: problem.title,
    kind: problem.kind,
    ...(problem.hintOverride ? { hintOverride: problem.hintOverride } : {}),
    ...(problem.compiledFill ? { compiledFill: true } : {}),
    ...(problem.appendedBatchOrder === undefined ? {} : { appendedBatchOrder: problem.appendedBatchOrder }),
    score: problem.score,
    ...(problem.rawMax === undefined ? {} : { rawMax: problem.rawMax }),
    ...(problem.currentRawMax === undefined ? {} : { currentRawMax: problem.currentRawMax }),
    ...(problem.excluded ? { excluded: true } : {}),
    hidden: problem.hidden,
    ...(problem.difficulty === undefined ? {} : { difficulty: problem.difficulty }),
    stageId,
  });
  let items: PaperItem[];
  if (practice && paper.stages) {
    const problems = new Map(paper.problems.map((problem) => [problem.docId, problem]));
    const referenced = new Set<number>();
    const references = new Set<string>();
    items = paper.stages.flatMap((stage) => stage.pids.map((docId) => {
      const problem = problems.get(docId);
      if (!problem) throw new TypeError(`paper_item_missing:${docId}`);
      const item = problemItem(problem, stage.id);
      const key = paperItemKey(item);
      if (references.has(key)) throw new TypeError(`paper_reference_duplicate:${key}`);
      references.add(key);
      referenced.add(docId);
      return item;
    }));
    for (const problem of problems.values()) {
      if (!referenced.has(problem.docId)) items.push(problemItem(problem, null));
    }
  } else {
    items = paper.problems.map((problem) => problemItem(problem, null));
  }
  if (paper.drawPools) {
    if (container.setCodePolicy == null || container.setCodePolicy === 'acm') throw new TypeError('paper_pool_mode_invalid');
    const check = container.setPublication === 'draft' ? inspectSetDrawPools : assertSetDrawPools;
    check(...poolFacts(paper.drawPools, items));
  }
  return {
    ...(paper.revision === undefined ? {} : { revision: paper.revision, target: paper.target ?? null }),
    ...(paper.legacyPaperVersion === undefined ? {} : { legacyPaperVersion: paper.legacyPaperVersion }),
    ...(purpose === 'homework' || purpose === 'exam' ? { hintEditor: { revision: paper.hintRevision } } : {}),
    type: container.type,
    rule: container.rule,
    ...(container.setCodePolicy != null ? { setCodePolicy: container.setCodePolicy } : {}),
    items,
    stages,
    draw: paper.examPaperQuotas !== null || paper.drawPools !== undefined,
    ...(paper.drawPools ? { pools: paper.drawPools } : {}),
    ...(paper.drawRounds !== undefined ? { drawRounds: paper.drawRounds } : {}),
    quotas: paper.examPaperQuotas === null ? {} : { ...paper.examPaperQuotas },
  };
}

export function normalizePaper(state: PaperState): PaperState {
  return finish(state, state.items);
}

export function defaultScoreFor(state: PaperState, kind: ProblemKind): number | null {
  if (!paperIsScored(state)) return null;
  // Prototype defScore: a scored OI paper always defaults a new problem to 100.
  if (state.setCodePolicy === undefined && state.type === 'oi') return 100;
  for (const item of state.items) {
    if (!item.excluded && item.kind === kind && typeof item.score === 'number') return item.score;
  }
  const fallback = DEFAULT_KIND_SCORE[kind];
  if (typeof fallback !== 'number') throw new TypeError('paper_kind_invalid');
  return fallback;
}

export function insertItems(state: PaperState, items: readonly PaperItem[], target: PaperTarget): PaperState {
  const present = new Set(state.items.map(paperItemKey));
  const scored = paperIsScored(state);
  const grouped = paperIsGrouped(state);
  const practice = state.type === 'practice';
  let next: readonly PaperItem[] = state.items;
  for (const item of items) {
    const candidateRaw = item.currentRawMax ?? item.rawMax;
    const score = item.score === null && scored
      ? state.setCodePolicy !== undefined
        && state.setCodePolicy !== 'acm'
        && isCodeScaleKind(item.kind)
        && typeof candidateRaw === 'number'
        && validPaperPoints(candidateRaw)
        ? candidateRaw
        : defaultScoreFor(state, item.kind)
      : item.score;
    const placed = copyItem({
      ...item,
      score,
      stageId: practice ? practiceStageId(state, next, target) : null,
    });
    const key = paperItemKey(placed);
    if (present.has(key)) continue;
    present.add(key);
    next = insertAt(next, placementIndex(next, placed, target, grouped, practice), placed);
  }
  return finish(state, next);
}

export function moveItem(state: PaperState, docId: number, target: PaperTarget, sourceStageId?: number | null): PaperState {
  const item = requireItem(state, docId, sourceStageId);
  const destination = state.type === 'practice' ? practiceStageId(state, state.items, target) : null;
  if (state.items.some((entry) => entry !== item && entry.docId === docId && entry.stageId === destination)) return state;
  const removed: PaperState = {
    ...state,
    items: state.items.filter((entry) => entry !== item),
  };
  return insertItems(removed, [copyItem(item)], target);
}

export function removeItem(state: PaperState, docId: number, stageId?: number | null): PaperState {
  const removed = requireItem(state, docId, stageId);
  return finish(state, state.items.filter((item) => item !== removed));
}

export function assignPool(state: PaperState, ids: readonly number[], poolId: string | null, beforeDocId?: number | null): PaperState {
  if (!state.draw || !state.pools) throw new TypeError('paper_pool_mode_required');
  const target = state.pools.find((pool) => pool.id === poolId);
  if (poolId !== null && !target) throw new TypeError('paper_pool_missing');
  const moving = new Set(ids);
  const items = state.items.filter((item) => moving.has(item.docId));
  if (items.length !== moving.size || (target && items.some((item) => item.kind !== target.kind))) {
    throw new TypeError('paper_pool_invalid_items');
  }
  const pools = state.pools.map((pool) => {
    const pids = pool.pids.filter((pid) => !moving.has(pid));
    return { ...pool, pids: pool === target ? [...pids, ...moving] : pids };
  });
  // 只有目标池原有候选题同分时，移入的题目才能沿用该分值。
  const members = new Set(target?.pids);
  const score = target ? uniformNumericScore(state.items.filter((item) => members.has(item.docId))) : null;
  const remaining = state.items.filter((item) => !moving.has(item.docId));
  const index = remaining.findIndex((item) => item.docId === beforeDocId);
  const placed = items.map((item) => score !== null && !members.has(item.docId) ? { ...item, score } : item);
  remaining.splice(index < 0 ? remaining.length : index, 0, ...placed);
  return finish({ ...state, pools }, remaining);
}

export function removePool(state: PaperState, poolId: string): PaperState {
  if (!state.pools?.some((pool) => pool.id === poolId)) throw new TypeError('paper_pool_missing');
  const pools = state.pools.filter((pool) => pool.id !== poolId);
  return finish({ ...state, pools }, state.items);
}

export function setItemScore(state: PaperState, docId: number, score: number): PaperState {
  assertScore(score, state.setCodePolicy !== undefined);
  requireItem(state, docId);
  const ids = new Set(state.pools?.find((pool) => pool.pids.includes(docId))?.pids ?? [docId]);
  return { ...state, items: state.items.map((item) => (ids.has(item.docId) ? { ...item, score } : item)) };
}

export function setItemSyncRawMax(state: PaperState, docId: number, sync: boolean): PaperState {
  const target = requireItem(state, docId);
  if (sync && !itemHasRawMaxDrift(target)) return state;
  return {
    ...state,
    items: state.items.map((item) => {
      if (item.docId !== docId) return item;
      const next = copyItem(item);
      if (sync) next.syncRawMax = true;
      else delete next.syncRawMax;
      return next;
    }),
  };
}

export function syncAllDriftedRawMax(state: PaperState): PaperState {
  let changed = false;
  const items = state.items.map((item) => {
    if (!itemHasRawMaxDrift(item) || item.syncRawMax) return item;
    changed = true;
    return { ...copyItem(item), syncRawMax: true };
  });
  return changed ? { ...state, items } : state;
}

export function setGroupScore(state: PaperState, kind: ProblemKind, score: number): PaperState {
  assertScore(score, state.setCodePolicy !== undefined);
  const pooled = poolIndex(state.pools ?? []);
  return { ...state, items: state.items.map((item) => (item.kind === kind && !item.excluded && !pooled.has(item.docId) ? { ...item, score } : item)) };
}

export function setQuota(state: PaperState, kind: ProblemKind, count: number): PaperState {
  assertQuota(count);
  return { ...state, quotas: { ...state.quotas, [kind]: count } };
}

export function setDraw(state: PaperState, on: boolean): PaperState {
  if (state.setCodePolicy !== undefined) {
    if (state.setCodePolicy === 'acm') throw new TypeError('set_config_acm_draw');
    if (state.draw === on) return state;
    return { ...state, draw: on, quotas: {}, pools: [] };
  }
  const quotas = on && Object.keys(state.quotas).length === 0 ? wholePoolQuotas(state.items) : state.quotas;
  return finish(state, state.items, { draw: on, quotas });
}

export function paperPids(state: PaperState): number[] {
  return state.items.map((item) => item.docId);
}

export function paperScores(state: PaperState): Record<number, number> | null {
  if (!paperIsScored(state)) return null;
  const scores: Record<number, number> = {};
  for (const item of state.items) {
    if (typeof item.score === 'number') scores[item.docId] = item.score;
  }
  return scores;
}

export function paperQuotas(state: PaperState): Partial<Record<ProblemKind, number>> | null {
  if (state.pools) return null;
  if ((state.type !== 'exam' && state.setCodePolicy === undefined) || !state.draw) return null;
  const counts = countByKind(state.items.filter((item) => !item.excluded));
  const quotas: Partial<Record<ProblemKind, number>> = {};
  for (const kind of TEACH_KIND_ORDER) {
    const quota = state.quotas[kind];
    if (quota === undefined || quota < 1) continue;
    if ((counts.get(kind) ?? 0) < 1) continue;
    quotas[kind] = quota;
  }
  return Object.keys(quotas).length > 0 ? quotas : null;
}

export function paperStagesForSave(state: PaperState): Array<{ id: number; title: string; requireIds: number[]; pids: number[] }> {
  const stages = state.stages ?? [];
  return stages.map((stage) => ({
    id: stage.id,
    title: stage.title,
    requireIds: stage.requireIds.slice(),
    pids: state.items.filter((item) => item.stageId === stage.id).map((item) => item.docId),
  }));
}

export function paperNumbering(state: PaperState): Map<number, string> {
  const grouped = paperIsGrouped(state);
  const letters = !grouped && state.type !== 'practice';
  const labels = new Map<number, string>();
  const seenInKind = new Map<ProblemKind, number>();
  state.items.forEach((item, index) => {
    if (!grouped) {
      if (!labels.has(item.docId)) labels.set(item.docId, letters ? letterLabel(index + 1) : String(labels.size + 1));
      return;
    }
    const indexInKind = seenInKind.get(item.kind) ?? 0;
    seenInKind.set(item.kind, indexInKind + 1);
    labels.set(item.docId, ptaLabel(item.kind, indexInKind));
  });
  return labels;
}

export function configuredPaperRange(state: PaperState) {
  return drawnPaperRange(state.items.filter((item) => !item.excluded && item.score !== null)
    .map((item) => ({ pid: item.docId, kind: item.kind, points: item.score! })), paperQuotas(state), state.draw ? state.pools : undefined);
}

/** Show the range for mixed-score draws and the subtotal for a fixed group. */
export function groupPointTotal(state: PaperState, kind: ProblemKind, items: readonly PaperItem[]): string {
  const range = drawnPaperRange(
    items.filter((item) => !item.excluded && item.score !== null).map((item) => ({ pid: item.docId, kind, points: item.score! })),
    state.draw && !state.pools ? { [kind]: state.quotas[kind] ?? 0 } : null,
    state.draw ? state.pools?.filter((pool) => pool.kind === kind) : undefined,
  );
  if (!range) return '—';
  return range.min === range.max ? String(range.min) : `${range.min}–${range.max}`;
}

export function paperFullScore(state: PaperState): number | null {
  if (!paperIsScored(state)) return null;
  if (state.setCodePolicy !== undefined) {
    const range = configuredPaperRange(state);
    return range && range.min === range.max ? range.min : null;
  }
  if ((state.type === 'exam' || state.setCodePolicy !== undefined) && state.draw) {
    const groups = itemsByKind(state.items.filter((item) => !item.excluded));
    let total = 0;
    for (const kind of TEACH_KIND_ORDER) {
      const quota = state.quotas[kind] ?? 0;
      if (quota < 1) continue;
      const group = groups.get(kind) ?? [];
      // A positive quota on an empty kind is quota_exceeds_pool, not an unknown score.
      if (group.length === 0) continue;
      const score = uniformNumericScore(group);
      if (score === null) return null;
      total += quota * score;
    }
    return roundPaperPoints(total);
  }
  let total = 0;
  for (const item of state.items) {
    if (!item.excluded && typeof item.score === 'number') total += item.score;
  }
  return roundPaperPoints(total);
}

export function paperSummary(state: PaperState): string {
  const count = state.items.length;
  if (count === 0) return '还没有题目';
  if (state.setCodePolicy === 'acm') return [`共 ${count} 道`, 'ACM 罚时'].join(SUMMARY_SEP);
  if ((state.type === 'exam' || state.setCodePolicy !== undefined) && state.draw) {
    const full = paperFullScore(state);
    const range = full === null && state.setCodePolicy !== undefined ? configuredPaperRange(state) : null;
    const scoreText = full !== null ? String(full) : range ? `${range.min}–${range.max}` : '—';
    return [`题库 ${count} 道`, `每人 ${drawnCount(state)} 道`, `满分 ${scoreText}`].join(SUMMARY_SEP);
  }
  if (state.type === 'acm' && state.setCodePolicy === undefined) return [`共 ${count} 道`, `A\u2013${letterLabel(count)}`].join(SUMMARY_SEP);
  if (state.type === 'practice') {
    const stages = state.stages?.length ?? 0;
    if (stages === 1) return `共 ${count} 道`;
    return [`共 ${count} 道`, `${stages} 个阶段`].join(SUMMARY_SEP);
  }
  const full = paperFullScore(state);
  const scoreText = full === null ? '\u2014' : String(full);
  return [`共 ${count} 道`, `满分 ${scoreText}`].join(SUMMARY_SEP);
}

export function paperIssues(state: PaperState): PaperIssue[] {
  if ((state.type !== 'exam' && state.setCodePolicy === undefined) || !state.draw) return [];
  if (state.pools) {
    if (state.pools.length === 0) return [{ kind: null, issue: 'pool_required' }];
    const { missing, mixed } = poolRepairs(state);
    const issues: PaperIssue[] = state.pools.filter((pool) => !pool.name.trim()).map((pool) => ({ kind: pool.kind, issue: 'pool_name_required' }));
    if (missing) issues.push({ kind: null, issue: 'pool_missing_candidates' });
    for (const pool of mixed) issues.push({ kind: pool.kind, issue: 'mixed_scores_in_draw' });
    return issues;
  }
  const counts = countByKind(state.items.filter((item) => !item.excluded));
  const groups = itemsByKind(state.items.filter((item) => !item.excluded));
  const issues: PaperIssue[] = [];
  let anyPositiveQuota = false;
  for (const kind of TEACH_KIND_ORDER) {
    const quota = state.quotas[kind] ?? 0;
    const count = counts.get(kind) ?? 0;
    if (quota >= 1) anyPositiveQuota = true;
    if (quota >= 1 && quota > count) issues.push({ kind, issue: 'quota_exceeds_pool' });
    if (state.setCodePolicy === undefined && quota >= 1 && count >= 1 && scoresDiffer(groups.get(kind) ?? [])) issues.push({ kind, issue: 'mixed_scores_in_draw' });
  }
  if (state.items.length > 0 && !anyPositiveQuota) issues.push({ kind: null, issue: 'quota_invalid' });
  return issues;
}

function sameRequireIds(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((id, index) => id === right[index]);
}

function stageChangeCount(baseStages: readonly PaperStage[] | null, nextStages: readonly PaperStage[] | null): number {
  if (!baseStages && !nextStages) return 0;
  const base = baseStages ?? [];
  const next = nextStages ?? [];
  const baseById = new Map(base.map((stage) => [stage.id, stage]));
  const nextById = new Map(next.map((stage) => [stage.id, stage]));
  let changes = 0;
  for (const stage of next) {
    const previous = baseById.get(stage.id);
    if (!previous) {
      changes += 1;
      continue;
    }
    if (previous.title !== stage.title || !sameRequireIds(previous.requireIds, stage.requireIds)) {
      changes += 1;
    }
  }
  for (const stage of base) {
    if (!nextById.has(stage.id)) changes += 1;
  }
  const baseOrder = base.map((stage) => stage.id).filter((id) => nextById.has(id));
  const nextOrder = next.map((stage) => stage.id).filter((id) => baseById.has(id));
  if (baseOrder.length !== nextOrder.length || baseOrder.some((id, index) => id !== nextOrder[index])) {
    changes += 1;
  }
  return changes;
}

export function paperChangeCount(base: PaperState, next: PaperState): number {
  const baseIds = new Set(base.items.map(paperItemKey));
  const nextIds = new Set(next.items.map(paperItemKey));
  const addedItems = next.items.filter((item) => !baseIds.has(paperItemKey(item)));
  const removedItems = base.items.filter((item) => !nextIds.has(paperItemKey(item)));
  const addedByDoc = new Map<number, number>();
  for (const item of addedItems) addedByDoc.set(item.docId, (addedByDoc.get(item.docId) ?? 0) + 1);
  let moves = 0;
  for (const item of removedItems) {
    const count = addedByDoc.get(item.docId) ?? 0;
    if (count > 0) {
      moves += 1;
      addedByDoc.set(item.docId, count - 1);
    }
  }
  const added = addedItems.length - moves;
  const removed = removedItems.length - moves;
  const baseById = new Map(base.items.map((item) => [paperItemKey(item), item]));
  let scoreChanges = 0;
  for (const item of next.items) {
    const previous = baseById.get(paperItemKey(item));
    if (!previous) continue;
    if (previous.score !== item.score || previous.hintOverride !== item.hintOverride || Boolean(previous.excluded) !== Boolean(item.excluded)
      || Boolean(previous.syncRawMax) !== Boolean(item.syncRawMax)) scoreChanges += 1;
  }
  const baseOrder = base.items.map(paperItemKey).filter((key) => nextIds.has(key));
  const nextOrder = next.items.map(paperItemKey).filter((key) => baseIds.has(key));
  const orderChanged = baseOrder.length !== nextOrder.length || baseOrder.some((docId, index) => docId !== nextOrder[index]);
  if (base.target !== next.target) scoreChanges += 1;
  const drawChanged = base.draw !== next.draw
    || (base.draw && JSON.stringify(base.pools) !== JSON.stringify(next.pools)) ? 1 : 0;
  // Order and stage membership share one structural bit, so one move counts as 1.
  const structureChanged = orderChanged || moves > 0 ? 1 : 0;
  return added + removed + scoreChanges + structureChanged + quotaChangedCount(base.quotas, next.quotas) + drawChanged + stageChangeCount(base.stages, next.stages);
}
