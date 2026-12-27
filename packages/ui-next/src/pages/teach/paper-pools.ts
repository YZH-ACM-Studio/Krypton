import { inspectSetDrawPools, setDrawShortages, TEACH_KIND_ORDER, type ProblemKind, type SetDraw, type SetDrawPool } from '@hydrooj/common';
import { TEACH_KIND_LABEL } from './model';
import type { PaperItem, PaperState } from './paper';

export function poolIndex(pools: readonly SetDrawPool[]): Map<number, number> {
  const membership = new Map<number, number>();
  pools.forEach((pool, index) => {
    for (const pid of pool.pids) {
      if (membership.has(pid)) throw new TypeError(`paper_pool_duplicate_pid:${pid}`);
      membership.set(pid, index);
    }
  });
  return membership;
}

/** 区域内的顺序和整卷顺序始终来自同一份题单。 */
export function poolSections(paper: PaperState, kind: ProblemKind) {
  const pools = paper.pools?.filter((pool) => pool.kind === kind) ?? [];
  const membership = poolIndex(pools);
  const sections: Array<{ pool: SetDrawPool | null; items: PaperItem[] }> = [
    { pool: null, items: [] },
    ...pools.map((pool) => ({ pool, items: [] })),
  ];
  for (const item of paper.items) {
    if (item.kind !== kind) continue;
    const position = (membership.get(item.docId) ?? -1) + 1;
    sections[position]!.items.push(item);
  }
  return sections;
}

export function poolName(pool: SetDrawPool) {
  return pool.name.trim() || '未命名随机池';
}

export function poolFacts(pools: SetDrawPool[], items: PaperItem[]) {
  return [
    pools, items.map((item) => item.docId),
    new Map(items.map((item) => [item.docId, item.kind])),
    Object.fromEntries(items.map((item) => [item.docId, item.score])),
  ] as const;
}

export function poolRepairs(paper: PaperState) {
  if (!paper.pools?.length) return { missing: 0, mixed: [] };
  const { missing, mixed } = inspectSetDrawPools(...poolFacts(paper.pools, paper.items));
  return { missing: missing.size, mixed: paper.pools.filter((pool) => mixed.has(pool.id)) };
}

export function mixedPoolMessage(pools: SetDrawPool[]) {
  return `${pools.map((pool) => `${TEACH_KIND_LABEL[pool.kind]}「${poolName(pool)}」`).join('、')}的分值不一致，请统一每题分值后保存。`;
}

export function createPool(paper: PaperState, kind: ProblemKind): PaperState {
  if (!paper.draw || !paper.pools) throw new TypeError('paper_pool_mode_required');
  const pools = paper.pools;
  const ids = new Set(pools.map((pool) => pool.id));
  const names = new Set(pools.filter((pool) => pool.kind === kind).map((pool) => pool.name));
  let index = 1;
  while (ids.has(`${kind}-${index}`) || names.has(`随机池 ${index}`)) index += 1;
  const pool = { id: `${kind}-${index}`, name: `随机池 ${index}`, kind, count: 1, pids: [] };
  return { ...paper, pools: [...pools, pool] };
}

export function editPool(paper: PaperState, id: string, patch: { name: string } | { count: number }): PaperState {
  if (!paper.pools?.some((pool) => pool.id === id)) throw new TypeError('paper_pool_missing');
  if ('count' in patch && (!Number.isSafeInteger(patch.count) || patch.count < 1)) throw new TypeError('paper_pool_count_invalid');
  return { ...paper, pools: paper.pools.map((pool) => pool.id === id ? { ...pool, ...patch } : pool) };
}

/** drawRounds 是服务端按重做、沿用首卷和重复策略折算后的实际抽题次数。 */
export function draftDraw(paper: PaperState): SetDraw {
  return {
    enabled: paper.draw,
    redrawEachRound: true,
    allowRepeatAcrossRounds: (paper.drawRounds ?? 1) === 1,
    ...(paper.pools ? { pools: paper.pools, quotas: null } : { quotas: paper.quotas }),
  };
}

export function poolShortages(paper: PaperState): string[] {
  if (!paper.draw || paper.setCodePolicy === undefined) return [];
  const active = paper.items.filter((item) => !item.excluded);
  const shortages = setDrawShortages(
    { draw: draftDraw(paper), retake: { extra: (paper.drawRounds ?? 1) - 1 } },
    active.map((item) => item.docId),
    new Map(active.map((item) => [item.docId, item.kind])),
  );
  return shortages.map(({ kind, name, missing }) =>
    `${TEACH_KIND_LABEL[kind]}${paper.pools ? `「${name.trim() || '未命名随机池'}」` : ''}还缺 ${missing} 道`);
}

/** 旧配额卷只在每道题有明确的抽取归属且各组同分时才能无损转为命名池。 */
export function convertQuotas(paper: PaperState): SetDrawPool[] | string {
  const pools: SetDrawPool[] = [];
  for (const kind of TEACH_KIND_ORDER) {
    const items = paper.items.filter((item) => item.kind === kind);
    const count = paper.quotas[kind] ?? 0;
    if (!items.length && !count) continue;
    if (!count) return `${TEACH_KIND_LABEL[kind]}原本不抽取，请先移出这些题或设置抽取数量。`;
    if (new Set(items.map((item) => item.score)).size > 1) return `请先统一${TEACH_KIND_LABEL[kind]}的卷面分值。`;
    pools.push({ id: `${kind}-1`, kind, count, name: '随机池 1', pids: items.map((item) => item.docId) });
  }
  return pools;
}
