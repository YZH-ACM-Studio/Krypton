import { examPaperQuotaTotal, pickWithoutReplacement } from './exam-paper';
import { PROBLEM_KINDS, type ProblemKind } from './problem-kind';
import { ptaKindName } from './pta';
import type { SetDraw, SetRetake } from './set-config';

export interface SetDrawPool {
    id: string;
    name: string;
    kind: ProblemKind;
    pids: number[];
    count: number;
}

export interface SetDrawShortage {
    id: string;
    name: string;
    kind: ProblemKind;
    required: number;
    available: number;
    missing: number;
}

export class SetDrawShortageError extends TypeError {
    constructor(readonly shortages: SetDrawShortage[]) {
        super('set_config_draw_pool');
    }
}

export function formatSetDrawShortages(shortages: readonly SetDrawShortage[]): string {
    return shortages.map(({ name, kind, available, required, missing }) => {
        const label = ptaKindName(kind);
        const section = name === label ? label : `${label}「${name}」`;
        return `${section}需要 ${required} 道题，现有 ${available} 道，还缺 ${missing} 道题。`;
    }).join('');
}

/** Old drafts can lose a candidate or its assigned marks when changing scoring policies. */
export function inspectSetDrawPools(
    pools: readonly SetDrawPool[],
    allPids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    scores: Readonly<Record<number, unknown>>,
) {
    const present = new Set(allPids);
    if (present.size !== allPids.length) throw new TypeError('set_config_draw_membership');
    const assigned = new Set<number>();
    const missing = new Set<number>();
    const mixed = new Set<string>();
    for (const pool of pools) {
        let points: number | undefined;
        for (const pid of pool.pids) {
            if (assigned.has(pid)) throw new TypeError('set_config_draw_membership');
            assigned.add(pid);
            if (!present.has(pid)) {
                missing.add(pid);
                continue;
            }
            if (kinds.get(pid) !== pool.kind) throw new TypeError('set_config_draw_membership');
            const value = scores[pid];
            if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                throw new TypeError('set_config_draw_score_mixed');
            }
            if (points !== undefined && points !== value) mixed.add(pool.id);
            points = value;
        }
    }
    return { missing, mixed };
}

/** Validate against the entire paper on edit, including questions withdrawn from future draws. */
export function assertSetDrawPools(
    pools: readonly SetDrawPool[],
    allPids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    scores: Readonly<Record<number, unknown>>,
): void {
    const { missing, mixed } = inspectSetDrawPools(pools, allPids, kinds, scores);
    if (missing.size) throw new TypeError('set_config_draw_membership');
    if (mixed.size) throw new TypeError('set_config_draw_score_mixed');
}

export function setDrawCount(draw: SetDraw, activePids: readonly number[]): number {
    if (!draw.enabled) return activePids.length;
    if (draw.quotas) return examPaperQuotaTotal(draw.quotas);
    if (!draw.pools) throw new TypeError('set_config_draw_invalid');
    const fixed = new Set(activePids);
    let drawn = 0;
    for (const pool of draw.pools) {
        drawn += pool.count;
        for (const pid of pool.pids) fixed.delete(pid);
    }
    return fixed.size + drawn;
}

interface DrawHistory {
    roundNo: number;
    paperPids: readonly number[];
}

/** Resolve both formats once. Only a named pool configuration has a fixed section. */
function availablePools(
    draw: SetDraw,
    activePids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    rounds: readonly DrawHistory[],
) {
    const used = new Set<number>();
    if (draw.redrawEachRound && !draw.allowRepeatAcrossRounds) {
        for (const round of rounds) for (const pid of round.paperPids) used.add(pid);
    }
    const fixed = new Set(activePids);
    if (fixed.size !== activePids.length) throw new TypeError('set_config_draw_membership');
    if (draw.pools) {
        const pools = draw.pools.map((pool) => {
            const pids = pool.pids.filter((pid) => {
                if (!fixed.delete(pid)) return false;
                if (kinds.get(pid) !== pool.kind) throw new TypeError('set_config_draw_membership');
                return !used.has(pid);
            });
            return { ...pool, pids };
        });
        return { pools, fixed };
    }
    if (!draw.quotas) throw new TypeError('set_config_draw_invalid');
    const pools: SetDrawPool[] = [];
    const byKind = new Map<ProblemKind, number[]>();
    for (const kind of PROBLEM_KINDS) {
        const count = draw.quotas[kind];
        if (!count) continue;
        const pids: number[] = [];
        pools.push({ kind, count, pids, id: kind, name: ptaKindName(kind) });
        byKind.set(kind, pids);
    }
    for (const pid of activePids) {
        const kind = kinds.get(pid);
        if (!kind) throw new TypeError('set_config_draw_pool');
        if (!used.has(pid)) byKind.get(kind)?.push(pid);
    }
    fixed.clear();
    return { pools, fixed };
}

function shortagesFor(pools: readonly SetDrawPool[], draws: number): SetDrawShortage[] {
    const shortages: SetDrawShortage[] = [];
    for (const { id, name, kind, count, pids } of pools) {
        const required = count * draws;
        if (!Number.isSafeInteger(required)) throw new TypeError('set_config_draw_quotas_invalid');
        const available = pids.length;
        if (available < required) shortages.push({ id, name, kind, required, available, missing: required - available });
    }
    return shortages;
}

interface DrawSettings {
    draw: SetDraw;
    retake: Pick<SetRetake, 'extra'>;
}

/** 首次组卷和重做设置保存后均按相同的剩余轮次核对题量。 */
export function setDrawRounds({ draw, retake }: DrawSettings, issued = 0): number {
    const remaining = retake.extra + 1 - issued;
    if (remaining <= 0) return 0;
    return draw.redrawEachRound && !draw.allowRepeatAcrossRounds ? remaining : 1;
}

/** Omit rounds to validate a new participant. For existing participants, count only unissued rounds. */
export function setDrawShortages(
    settings: DrawSettings,
    activePids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    rounds: readonly DrawHistory[] = [],
): SetDrawShortage[] {
    const { draw } = settings;
    if (!draw.enabled) return [];
    const issued = rounds.reduce((max, round) => Math.max(max, round.roundNo), 0);
    const draws = setDrawRounds(settings, issued);
    if (draws === 0) return [];
    return shortagesFor(availablePools(draw, activePids, kinds, rounds).pools, draws);
}

/** Issue one new paper. Resuming an existing round never invokes the draw. */
export function drawSetPaperPids(
    draw: SetDraw,
    activePids: readonly number[],
    kinds: ReadonlyMap<number, ProblemKind>,
    randomInt: (maxExclusive: number) => number,
    rounds: readonly DrawHistory[] = [],
): number[] {
    if (!draw.enabled) return [...activePids];
    const { pools, fixed } = availablePools(draw, activePids, kinds, rounds);
    const shortages = shortagesFor(pools, 1);
    if (shortages.length) throw new SetDrawShortageError(shortages);
    const first = !draw.redrawEachRound && rounds.length
        ? rounds.reduce((a, b) => a.roundNo < b.roundNo ? a : b).paperPids
        : undefined;
    const selected = [...fixed];
    for (const pool of pools) {
        const candidates = new Set(pool.pids);
        // Reuse the first paper's order when a withdrawal also reduces the quota.
        const kept = first ? first.filter((pid) => candidates.has(pid)).slice(0, pool.count) : [];
        selected.push(...kept);
        const missing = pool.count - kept.length;
        if (!missing) continue;
        for (const pid of kept) candidates.delete(pid);
        selected.push(...pickWithoutReplacement([...candidates], missing, randomInt));
    }
    if (!first && !draw.pools) return selected;
    const chosen = new Set(selected);
    if (first && first.length === chosen.size && first.every((pid) => chosen.has(pid))) return [...first];
    // Named pools retain the configured order of sections and questions.
    return activePids.filter((pid) => chosen.has(pid));
}
