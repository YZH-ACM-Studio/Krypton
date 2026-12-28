import { createHash, randomUUID } from 'node:crypto';
import {
    isRecord,
    assertSetDrawPools, assertSetPublishable, examPaperQuotasEqual,
    paperMaximum, paperProblemMaximum, parseExamPaperQuotas, parseSetDrawPools, presetSettings, readStoredSetConfig, roundPaperPoints,
    setConfigMessage, setDrawRounds, validPaperPoints, type SetDraw, type SetPaperPoints, type SetPurpose,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type { RoundDoc } from '../model/set-round';
import db from '../service/db';
import ProblemModel from '../model/problem';
import { loadPaperProblemFacts } from './set-paper-facts';
import { planHintOverrides } from './set-hint-overrides';
import { loadSetPublishFacts } from './set-publish-facts';

function reject(message: string): never {
    throw new ValidationError('problemScores', null, localizedErrorText`${message}`);
}

/** Old clients omit pools. They must never silently turn an existing draw off or replace named pools with quotas. */
function editedDraw(draw: SetDraw, purpose: SetPurpose, input: Record<string, unknown>): SetDraw {
    try {
        if (input.pools != null) {
            if (input.quotas !== null) reject('不能同时设置随机池和按题型抽题。');
            return { ...draw, enabled: true, quotas: null, pools: parseSetDrawPools(input.pools) };
        }
        if (input.pools === null && input.quotas === null) return presetSettings(purpose).draw;
        const quotas = input.quotas == null ? null : parseExamPaperQuotas(input.quotas);
        if (draw.pools || draw.enabled !== (quotas !== null)) reject('抽题设置已变化，请重新打开组卷页。');
        return examPaperQuotasEqual(draw.quotas, quotas) ? draw : { ...draw, quotas };
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        if (error.message === 'exam_paper_quotas_invalid') reject('抽题配额无效。');
        reject(setConfigMessage(error.message));
    }
}

interface ImpactRound { participantKey: string; paperPids: number[]; legacy?: { scoreLocked?: boolean } }

function assertIssuedDrawCorrection(before: SetDraw, after: SetDraw, rounds: readonly ImpactRound[]) {
    if (before.enabled !== after.enabled || Boolean(before.pools) !== Boolean(after.pools)) {
        reject('已有学生开卷，不能切换抽题方式。');
    }
    if (!before.pools || !after.pools) return;
    const previous = new Map(before.pools.flatMap((pool) => pool.pids.map((pid) => [pid, pool.id] as const)));
    const next = new Map(after.pools.flatMap((pool) => pool.pids.map((pid) => [pid, pool.id] as const)));
    if (rounds.some((round) => round.paperPids.some((pid) => previous.get(pid) !== next.get(pid)))) {
        reject('已发卷中的题目不能移动到其他区域，请保留原归属并使用「剔除」。');
    }
}

export function paperEditImpact(rounds: ImpactRound[], old: SetPaperPoints, next: SetPaperPoints, changed: Set<number>,
    passScore: number | null) {
    const participants = new Set<string>();
    const changes = new Set<string>();
    let locked = 0;
    for (const round of rounds) {
        if (!round.paperPids.some((pid) => changed.has(pid))) continue;
        if (round.paperPids.some((pid) => !next[pid])) reject('已发卷里的题目不能移出，请使用「剔除」，以便保留原卷和作答。');
        if (round.legacy?.scoreLocked) {
            locked++;
            continue;
        }
        const before = paperMaximum(old, round.paperPids);
        const after = paperMaximum(next, round.paperPids);
        if (after === 0) reject('这次修改会使已发试卷的满分变为 0，请保留至少一道有效计分题。');
        if (passScore !== null && after < passScore) reject(`有已发试卷修改后满分为 ${after}，低于当前及格线 ${passScore}。请先调整及格线。`);
        participants.add(round.participantKey);
        if (before !== after) changes.add(`${before} → ${after}`);
    }
    return { participants: participants.size, changes: [...changes].sort(), locked, passScore };
}

/** Runs under the contest edit boundary shared with round issuance. Confirmation is bound to the same change and impact. */
export async function planPaperPointsEdit(doc: Tdoc, pids: number[], json: string, actor: number) {
    let input: unknown;
    try {
        input = JSON.parse(json);
    } catch {
        reject('试卷配分格式无效。');
    }
    const config = readStoredSetConfig(doc);
    if (config.settings.codePolicy === 'acm') reject('ACM 按通过题数和罚时排名。');
    if (!isRecord(input) || !isRecord(input.points) || !Array.isArray(input.excluded)
        || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 1
        || (input.syncRawMax !== undefined && !Array.isArray(input.syncRawMax))
        || Object.keys(input).some((k) => !['revision', 'points', 'excluded', 'target', 'quotas', 'pools', 'drawRounds', 'confirm', 'reason', 'syncRawMax', 'hintOverrides'].includes(k))) reject('试卷配分格式无效。');
    const target = input.target;
    if (target !== null && (typeof target !== 'number' || target <= 0 || !Number.isSafeInteger(Math.round(target * 100))
        || roundPaperPoints(target) !== target)) reject('目标总分须为正数，最多两位小数。');
    const posted = input.points;
    const pool = new Set(pids);
    const excluded = new Set(input.excluded);
    const rawSyncList: unknown[] = Array.isArray(input.syncRawMax) ? input.syncRawMax : [];
    const syncRawMax = new Set<number>();
    for (const pid of rawSyncList) {
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || !pool.has(pid) || syncRawMax.has(pid)) reject('试卷配分格式无效。');
        syncRawMax.add(pid);
    }
    if (pool.size !== pids.length || excluded.size !== input.excluded.length || [...excluded].some((pid) => !pool.has(pid))
        || Object.keys(posted).length !== pool.size || !pids.every((pid) => Object.hasOwn(posted, pid))) reject('配分必须与卷内题目一一对应。');
    const all = [...new Set([...pids, ...doc.pids])];
    const facts = await loadPaperProblemFacts(ProblemModel, doc.domainId, all);
    const hints = planHintOverrides(doc, pids, config.purpose, input.hintOverrides, facts);
    const previous: SetPaperPoints = {};
    for (const pid of doc.pids) {
        const rawMax = facts.get(pid)!.rawMax;
        previous[pid] = doc.setPoints?.[pid] ?? { rawMax, points: paperProblemMaximum(doc, pid, rawMax) };
    }
    const draw = config.settings.draw;
    const nextDraw = editedDraw(draw, config.purpose, input);
    const drawChanged = !examPaperQuotasEqual(draw.quotas, nextDraw.quotas) || JSON.stringify(draw.pools) !== JSON.stringify(nextDraw.pools);
    const orderChanged = pids.join(',') !== doc.pids.join(',');
    const hasPointOrExclusionChange = all.some((pid) => {
        const prev = previous[pid];
        if (!pool.has(pid)) return Boolean(prev);
        return !prev || prev.points !== posted[pid] || Boolean(prev.excluded) !== excluded.has(pid);
    });
    const hasRawMaxDrift = pids.some((pid) => previous[pid] !== undefined && previous[pid].rawMax !== facts.get(pid)!.rawMax);
    const rounds = hasPointOrExclusionChange || drawChanged || orderChanged || hasRawMaxDrift || syncRawMax.size > 0
        ? await db.collection<RoundDoc>('contest.rounds')
            .find({ domainId: doc.domainId, tid: doc.docId }, { projection: { paperPids: 1, participantKey: 1, roundNo: 1, legacy: 1 } }).toArray()
        : [];
    const next: SetPaperPoints = {};
    for (const pid of pids) {
        const value = posted[pid];
        const liveRawMax = facts.get(pid)!.rawMax;
        const prevEntry = previous[pid];
        const rawMax = !prevEntry || rounds.length === 0 || syncRawMax.has(pid) ? liveRawMax : prevEntry.rawMax;
        if (typeof value !== 'number' || (value !== prevEntry?.points && !validPaperPoints(value)) || (rawMax === 0 && value !== 0)) {
            reject(`题目 ${pid} 的卷内满分无效，请检查分值和原题的评测满分。`);
        }
        const fromLegacyWeight = !excluded.has(pid) && prevEntry?.points === value && prevEntry.rawMax === rawMax
            && (!doc.setPoints || prevEntry.fromLegacyWeight === true);
        next[pid] = { rawMax, points: value, ...(excluded.has(pid) ? { excluded: true } : {}), ...(fromLegacyWeight ? { fromLegacyWeight: true } : {}) };
    }
    const changed = new Set(all.filter((pid) => previous[pid]?.points !== next[pid]?.points
        || previous[pid]?.excluded !== next[pid]?.excluded
        || previous[pid]?.rawMax !== next[pid]?.rawMax));
    const edited = hints !== undefined || changed.size > 0 || drawChanged || orderChanged || (doc.setTargetScore ?? null) !== target;
    // 重做设置可以单独推进版本。仅允许上一版重试已写入且仍有后续工作的同一份试卷。
    const retry = !edited && input.revision === config.revision - 1 && (doc.statusRecalcToken || doc.autoHidePendingPids?.length)
        && (!draw.enabled || input.drawRounds !== undefined);
    if ((input.revision !== config.revision && !retry)
        || (input.drawRounds !== undefined && input.drawRounds !== setDrawRounds(config.settings))) {
        reject('试卷已被修改，请刷新后再保存。');
    }
    const settings = drawChanged ? { ...config.settings, draw: nextDraw } : config.settings;
    const revision = config.revision + Number(edited);
    const candidate = { ...doc, pids, setPoints: next, setConfig: { ...config, settings, revision } };
    const withdrawal = [...changed].some((pid) => next[pid]?.excluded && !previous[pid]?.excluded);
    if (rounds.length && orderChanged && !withdrawal) {
        reject('已有学生开卷，只有在剔题时可以同时调整题池。');
    }
    if (drawChanged && rounds.length) {
        if (!withdrawal) reject('已有学生开卷，只能在剔题时一并调整题池和抽题数。');
        assertIssuedDrawCorrection(draw, nextDraw, rounds);
    }
    const impact = paperEditImpact(rounds, previous, next, changed, settings.retake.passScore);
    try {
        if (config.publication === 'published') {
            assertSetPublishable(candidate.setConfig, await loadSetPublishFacts(candidate, candidate.setConfig, { previous: doc, known: facts, issued: rounds }));
        } else if (nextDraw.pools) {
            assertSetDrawPools(nextDraw.pools, pids, new Map([...facts].map(([pid, f]) => [pid, f.kind])), posted);
        }
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        reject(setConfigMessage(error.message));
    }
    let reason = '';
    if (rounds.length && changed.size) {
        const fingerprint = createHash('sha256').update(JSON.stringify([doc.docId, revision, pids, next, nextDraw, impact, hints])).digest('hex');
        if (input.confirm !== fingerprint) return { confirmation: { ...impact, fingerprint } } as const;
        reason = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (!reason || reason.length > 500) reject('请输入 1 至 500 字的修改理由。');
    }
    const needsRecalc = changed.size > 0 || Boolean(doc.statusRecalcToken);
    const patch: Partial<Tdoc> = {
        pids, setConfig: candidate.setConfig, setTargetScore: typeof target === 'number' ? target : null,
        ...(hints !== undefined ? { hintOverrides: hints } : {}),
        ...(changed.size || (drawChanged && nextDraw.pools && !doc.setPoints)
            ? { setPoints: next, score: Object.fromEntries(Object.entries(doc.score ?? {}).filter(([pid]) => pool.has(Number(pid)))) } : {}),
        ...(needsRecalc ? { statusRecalcToken: randomUUID() } : {}),
    };
    const audit = reason ? { domainId: doc.domainId, contestId: doc.docId, operator: actor, revision,
        ...(drawChanged ? { drawBefore: draw, drawAfter: nextDraw } : {}),
        changed: [...changed].map((pid) => ({ pid, before: previous[pid], after: next[pid] })), reason, impact } : null;
    return { patch, needsRecalc, audit, revision, changedPids: doc.statusRecalcToken ? all : [...changed] } as const;
}
