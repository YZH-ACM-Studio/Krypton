import { createHash, randomUUID } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import {
    activePaperPids, effectiveProblemKind, isRecord,
    assertSetDrawPools, assertSetPublishable, examPaperQuotasEqual, findLatestOpenedRound,
    paperMaximum, paperProblemMaximum, parseExamPaperQuotas, parseSetDrawPools, presetSettings, readStoredSetConfig,
    RECALC_CONCURRENCY, resolveRoundCloseReason, roundEffectiveEnd, roundPaperPoints,
    setConfigMessage, setDrawRounds, storedSetConfigOrNull, validPaperPoints,
    type ProblemKind, type SetDraw, type SetPaperPoints, type SetPurpose,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type { MidExamAppendBatchDoc, RoundDoc } from '../model/set-round';
import db from '../service/db';
import ProblemModel, { type ProblemDoc } from '../model/problem';
import { loadPaperProblemFacts } from './set-paper-facts';
import { planHintOverrides } from './set-hint-overrides';
import { loadSetPublishFacts } from './set-publish-facts';

const midAppendLogger = new Logger('mid-exam-append');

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
    const appendCount = (doc as { midExamAppendCount?: number }).midExamAppendCount;
    let appendedFixedPids: number[] | undefined;
    if (typeof appendCount === 'number' && appendCount > 0) {
        const setRound = require('../model/set-round') as typeof import('../model/set-round');
        const priorBatches = await setRound.listMidExamAppendBatches(doc.domainId, doc.docId, { midExamAppendCount: appendCount });
        appendedFixedPids = setRound.appendedFixedPidsFromBatches(priorBatches, pids);
    }
    try {
        if (config.publication === 'published') {
            assertSetPublishable(candidate.setConfig, await loadSetPublishFacts(candidate, candidate.setConfig, {
                previous: doc,
                known: facts,
                issued: rounds,
                ...(appendedFixedPids?.length ? { appendedFixedPids } : {}),
            }));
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

export interface MidExamAppendItemInput {
    pid: number;
    points?: number;
    hintOverride?: 'on' | 'off';
}

export interface MidExamAppendBatchProblemSummary {
    docId: number;
    pid: string;
    title: string;
    kind: ProblemKind;
    score: number | null;
    rawMax?: number;
    hidden: boolean;
}

export interface MidExamAppendBatchSummary {
    batchId: string;
    order: number;
    addedAt: string;
    pids: number[];
    items: MidExamAppendItemInput[];
    problems?: MidExamAppendBatchProblemSummary[];
    completedAt: string | null;
    affectedRoundCount: number;
    supplementRoundCount: number;
    skippedForcedCount: number;
    paperVersion: string;
}

export interface MidExamAppendContext {
    linkedToExamEvent: boolean;
    startedRoundCount: number;
    revision: number | null;
    eligible: boolean;
    blockedReason: string | null;
    batches: MidExamAppendBatchSummary[];
    pendingBatch: MidExamAppendBatchSummary | null;
}

export interface MidExamAppendPreview {
    eligible: true;
    revision: number;
    fingerprint: string;
    items: Array<{ pid: number; kind: ProblemKind; rawMax: number; points: number }>;
    addedPoints: number | null;
    answeringCount: number;
    closedSupplementableCount: number;
    forcedSkippedCount: number;
    lockedSkippedCount: number;
    totalExistingParticipants: number;
    maxScoreChanges: string[];
    newPaperMaxBefore: number | null;
    newPaperMaxAfter: number | null;
    passScore: number | null;
}

export interface ApplyMidExamAppendResult {
    ok: true;
    idempotentReplay: boolean;
    resumed: boolean;
    batch: MidExamAppendBatchDoc;
    revision: number;
    confirmation?: undefined;
}

export interface ApplyMidExamAppendNeedsConfirm {
    ok: false;
    confirmation: MidExamAppendPreview;
}

export function summarizeMidExamBatch(
    batch: MidExamAppendBatchDoc,
    problems?: MidExamAppendBatchProblemSummary[],
): MidExamAppendBatchSummary {
    const items: MidExamAppendItemInput[] = batch.items
        ? batch.items.map((entry) => ({
            pid: entry.pid,
            ...(entry.points === undefined ? {} : { points: entry.points }),
            ...(entry.hintOverride === undefined ? {} : { hintOverride: entry.hintOverride }),
        }))
        : batch.pids.map((pid) => ({
            pid,
            ...(batch.points[pid] ? { points: batch.points[pid].points } : {}),
        }));
    return {
        batchId: batch.batchId,
        order: batch.order,
        addedAt: batch.addedAt instanceof Date ? batch.addedAt.toISOString() : String(batch.addedAt),
        pids: [...batch.pids],
        items,
        ...(problems ? { problems } : {}),
        completedAt: batch.completedAt instanceof Date ? batch.completedAt.toISOString() : null,
        affectedRoundCount: batch.affectedRoundCount,
        supplementRoundCount: batch.supplementRoundCount,
        skippedForcedCount: batch.skippedForcedCount,
        paperVersion: batch.paperVersion,
    };
}

export async function loadMidExamBatchProblemSummaries(
    domainId: string,
    batch: MidExamAppendBatchDoc,
    tdoc: Tdoc,
): Promise<MidExamAppendBatchProblemSummary[]> {
    if (!batch.pids.length) return [];
    const config = storedSetConfigOrNull(tdoc);
    const isAcm = config?.settings.codePolicy === 'acm';
    const projection = ['docId', 'pid', 'title', 'problemKind', 'hidden', 'config'] as unknown as (keyof ProblemDoc)[];
    const pdict = await ProblemModel.getList(domainId, batch.pids, true, false, projection, true);
    const out: MidExamAppendBatchProblemSummary[] = [];
    for (const docId of batch.pids) {
        const rawDoc: unknown = pdict[docId];
        const pdoc = isRecord(rawDoc) ? rawDoc : undefined;
        const pointEntry = batch.points[docId];
        const pid = typeof pdoc?.pid === 'string' && pdoc.pid.trim() ? pdoc.pid : String(docId);
        const title = typeof pdoc?.title === 'string' && pdoc.title.trim() ? pdoc.title : `#${docId}`;
        const kind = pdoc ? effectiveProblemKind(pdoc) : 'programming';
        const hidden = pdoc?.hidden === true;
        out.push({
            docId,
            pid,
            title,
            kind,
            score: isAcm ? null : (pointEntry?.points ?? null),
            ...(pointEntry?.rawMax !== undefined ? { rawMax: pointEntry.rawMax } : {}),
            hidden,
        });
    }
    return out;
}

function normalizeAppendItems(rawItems: readonly MidExamAppendItemInput[]): MidExamAppendItemInput[] {
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
        throw new ValidationError('items', null, localizedErrorText`请至少选择 1 道要追加的固定题（单次最多 50 道）。`);
    }
    const seen = new Set<number>();
    const out: MidExamAppendItemInput[] = [];
    for (const item of rawItems) {
        if (!item || typeof item !== 'object') {
            throw new ValidationError('items', null, localizedErrorText`追加题目参数格式无效。`);
        }
        if (typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid <= 0) {
            throw new ValidationError('items', null, localizedErrorText`追加的题目编号无效。`);
        }
        if (seen.has(item.pid)) {
            throw new ValidationError('items', null, localizedErrorText`追加列表中包含重复题目 ${item.pid}。`);
        }
        if (item.hintOverride !== undefined && item.hintOverride !== 'on' && item.hintOverride !== 'off') {
            throw new ValidationError('hintOverrides', null, localizedErrorText`题目 ${item.pid} 的测试点提示设置无效。`);
        }
        seen.add(item.pid);
        out.push({
            pid: item.pid,
            ...(item.points === undefined ? {} : { points: item.points }),
            ...(item.hintOverride === undefined ? {} : { hintOverride: item.hintOverride }),
        });
    }
    return out;
}

function midExamAppendRequestFingerprint(items: readonly MidExamAppendItemInput[]): string {
    return createHash('sha256').update(JSON.stringify(items.map((item) => ({
        pid: item.pid,
        points: item.points ?? null,
        hintOverride: item.hintOverride ?? null,
    })))).digest('hex');
}

async function checkMidExamAfterDeadlineBlock(domainId: string, tid: ObjectId, tdoc: Tdoc, now: Date): Promise<string | null> {
    const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
    const afterDeadline = await examControl.resolveContestAfterDeadlineState(domainId, tid, now, tdoc, { latch: false });
    if (afterDeadline.open) {
        return '本场已达到全场统一截止后开放条件，不能再通过考中追加题目重新开放作答。';
    }
    const latch = await db.collection<{ facts?: { afterDeadlineFeedbackOpened?: boolean; freePracticeOpened?: boolean; answersOpened?: boolean } }>(
        'contest.examFeedbackFacts',
    ).findOne({ domainId, tid });
    if (
        latch?.facts?.afterDeadlineFeedbackOpened
        || latch?.facts?.freePracticeOpened
        || latch?.facts?.answersOpened
    ) {
        return '本场已开放截止后反馈、自由补题或题目答案，不能再通过考中追加题目重新开放作答。';
    }
    return null;
}

async function hasActiveLabExamEvent(domainId: string, tid: ObjectId): Promise<boolean> {
    const examEvent = require('../model/exam-event') as typeof import('../model/exam-event');
    return examEvent.hasActiveKryptonEventForContest(domainId, tid);
}

/** Read-only mid-exam append eligibility and batch history for Compose UI (Q32-Q34). */
export async function readMidExamAppendContext(
    domainId: string,
    tid: ObjectId,
    tdoc: Tdoc,
    now = new Date(),
): Promise<MidExamAppendContext> {
    const config = storedSetConfigOrNull(tdoc);
    const [linkedToExamEvent, startedRoundCount] = await Promise.all([
        hasActiveLabExamEvent(domainId, tid),
        config ? db.collection<RoundDoc>('contest.rounds').countDocuments({ domainId, tid }) : Promise.resolve(0),
    ]);
    const setRound = require('../model/set-round') as typeof import('../model/set-round');
    const rawBatches = config
        ? await setRound.listMidExamAppendBatches(domainId, tid)
        : [];
    const batches = rawBatches.map((batch) => summarizeMidExamBatch(batch));
    const pendingBatch = batches.find((b) => b.completedAt === null) ?? null;

    let blockedReason: string | null = null;
    if (!config) {
        blockedReason = '仅配置化题目集支持考中全场追加固定题。';
    } else if (config.publication !== 'published') {
        blockedReason = '请先发布题目集后再使用考中追加固定题。';
    } else if (!linkedToExamEvent) {
        blockedReason = '只有关联了机房考试活动的题目集才允许在开卷后追加固定题。';
    } else if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
        blockedReason = '题目集尚未设置有效截止时间，无法使用考中追加固定题。';
    } else {
        blockedReason = await checkMidExamAfterDeadlineBlock(domainId, tid, tdoc, now);
    }

    return {
        linkedToExamEvent,
        startedRoundCount,
        revision: config?.revision ?? null,
        eligible: blockedReason === null,
        blockedReason,
        batches,
        pendingBatch,
    };
}

interface ValidatedMidExamAppendPlan {
    config: ReturnType<typeof readStoredSetConfig>;
    normalizedItems: MidExamAppendItemInput[];
    resolvedItems: Array<{ pid: number; kind: ProblemKind; rawMax: number; points: number; hintOverride?: 'on' | 'off' }>;
    nextPids: number[];
    nextSetPoints: SetPaperPoints | undefined;
    nextScore: Record<number, number>;
    nextHints: Record<number, 'on' | 'off'> | undefined;
    allAppendedPids: number[];
    preview: MidExamAppendPreview;
}

async function buildMidExamAppendPlan(input: {
    domainId: string;
    tdoc: Tdoc;
    expectedRevision: number;
    items: readonly MidExamAppendItemInput[];
    now: Date;
}): Promise<ValidatedMidExamAppendPlan> {
    const { domainId, tdoc, expectedRevision, now } = input;
    const config = storedSetConfigOrNull(tdoc);
    if (!config) {
        throw new ValidationError('contest', null, localizedErrorText`当前题目集不支持考中全场追加固定题。`);
    }
    if (config.publication !== 'published') {
        throw new ValidationError('contest', null, localizedErrorText`请先发布题目集后再使用考中追加固定题。`);
    }
    if (!await hasActiveLabExamEvent(domainId, tdoc.docId)) {
        throw new ValidationError('contest', null, localizedErrorText`只有关联了机房考试活动的题目集才允许在开卷后追加固定题。`);
    }
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
        throw new ValidationError('endAt', null, localizedErrorText`题目集尚未设置有效截止时间，无法使用考中追加固定题。`);
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== config.revision) {
        throw new ValidationError('revision', null, localizedErrorText`试卷已被修改，请刷新后再追加题目。`);
    }
    const afterBlock = await checkMidExamAfterDeadlineBlock(domainId, tdoc.docId, tdoc, now);
    if (afterBlock) {
        throw new ValidationError('contest', null, localizedErrorText`${afterBlock}`);
    }

    const normalizedItems = normalizeAppendItems(input.items);
    const existingPidSet = new Set(tdoc.pids ?? []);
    for (const item of normalizedItems) {
        if (existingPidSet.has(item.pid)) {
            throw new ValidationError('items', null, localizedErrorText`题目 ${item.pid} 已在当前试卷中，不能重复追加。`);
        }
    }

    const newPids = normalizedItems.map((item) => item.pid);
    const nextPids = [...(tdoc.pids ?? []), ...newPids];
    const isAcm = config.settings.codePolicy === 'acm';

    // Validate full problem documents exist, are not draft, and have valid judge configs
    const checkProjection = [
        'docId', 'pid', 'title', 'content', 'problemKind', 'config',
        'metadataStatus', 'statementFormat', 'programmingStatement', 'additional_file',
    ] as unknown as (keyof ProblemDoc)[];
    const rawDocs = await ProblemModel.getList(domainId, newPids, true, true, checkProjection, true);
    for (const pid of newPids) {
        const rawDoc: unknown = rawDocs[pid];
        const pdoc = isRecord(rawDoc) ? rawDoc : undefined;
        if (!pdoc) {
            throw new ValidationError('items', null, localizedErrorText`题目 ${pid} 不存在或无权使用。`);
        }
        if (pdoc.metadataStatus === 'draft') {
            throw new ValidationError('items', null, localizedErrorText`题目 ${pid} 仍为草稿状态，不能追加到正式考试中。`);
        }
        if (typeof pdoc.title !== 'string' || !pdoc.title.trim()) {
            throw new ValidationError('items', null, localizedErrorText`题目 ${pid} 缺少有效标题，无法追加。`);
        }
        if (typeof pdoc.content !== 'string') {
            throw new ValidationError('items', null, localizedErrorText`题目 ${pid} 缺少有效题面，无法追加。`);
        }
    }

    let facts: Awaited<ReturnType<typeof loadPaperProblemFacts>>;
    try {
        facts = await loadPaperProblemFacts(ProblemModel, domainId, nextPids);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'set_judge_max_invalid') {
            throw new ValidationError('items', null, localizedErrorText`新增题目中存在评测配置未就绪的编程题，请先完善测试数据配置后再追加。`);
        }
        throw error;
    }

    const resolvedItems: Array<{ pid: number; kind: ProblemKind; rawMax: number; points: number; hintOverride?: 'on' | 'off' }> = [];
    for (const item of normalizedItems) {
        const fact = facts.get(item.pid);
        if (!fact) throw new ValidationError('items', null, localizedErrorText`题目 ${item.pid} 信息缺失，无法追加。`);
        const rawMax = fact.rawMax;
        if (isAcm) {
            resolvedItems.push({ pid: item.pid, kind: fact.kind, rawMax, points: rawMax || 100, ...(item.hintOverride ? { hintOverride: item.hintOverride } : {}) });
        } else {
            const pts = item.points;
            if (typeof pts !== 'number' || (rawMax === 0 ? pts !== 0 : !validPaperPoints(pts))) {
                throw new ValidationError('points', null, localizedErrorText`题目 ${item.pid} 的卷内满分无效，请检查分值和原题的评测满分。`);
            }
            resolvedItems.push({ pid: item.pid, kind: fact.kind, rawMax, points: pts, ...(item.hintOverride ? { hintOverride: item.hintOverride } : {}) });
        }
    }

    const previousPoints: SetPaperPoints = {};
    for (const pid of tdoc.pids) {
        const rawMax = facts.get(pid)!.rawMax;
        previousPoints[pid] = tdoc.setPoints?.[pid] ?? { rawMax, points: paperProblemMaximum(tdoc, pid, rawMax), fromLegacyWeight: true };
    }
    const nextSetPoints: SetPaperPoints | undefined = isAcm ? tdoc.setPoints : { ...previousPoints };
    if (nextSetPoints) {
        for (const item of resolvedItems) {
            nextSetPoints[item.pid] = { rawMax: item.rawMax, points: item.points };
        }
    }

    const nextScore: Record<number, number> = { ...(tdoc.score ?? {}) };
    for (const item of resolvedItems) {
        nextScore[item.pid] = isAcm ? 100 : Math.max(1, Math.round(item.points));
    }

    let nextHints: Record<number, 'on' | 'off'> | undefined;
    if (resolvedItems.some((item) => item.hintOverride !== undefined)) {
        const mergedOverrides: Record<string, string> = { ...(tdoc.hintOverrides ?? {}) };
        for (const item of resolvedItems) {
            if (item.hintOverride !== undefined) mergedOverrides[String(item.pid)] = item.hintOverride;
        }
        nextHints = planHintOverrides(tdoc, nextPids, config.purpose, mergedOverrides, facts);
    }

    const setRound = require('../model/set-round') as typeof import('../model/set-round');
    const priorBatches = await setRound.listMidExamAppendBatches(domainId, tdoc.docId, tdoc as { midExamAppendCount?: number });
    const allAppendedPids = [
        ...setRound.appendedFixedPidsFromBatches(priorBatches, tdoc.pids),
        ...newPids,
    ];

    const rounds = await db.collection<RoundDoc>('contest.rounds')
        .find({ domainId, tid: tdoc.docId })
        .toArray();

    const candidateConfig = { ...config, revision: config.revision + 1 };
    const candidateTdoc = {
        ...tdoc,
        pids: nextPids,
        score: nextScore,
        ...(nextSetPoints ? { setPoints: nextSetPoints } : {}),
        ...(nextHints !== undefined ? { hintOverrides: nextHints } : {}),
        setConfig: candidateConfig,
        midExamAppendCount: priorBatches.length + 1,
    } as Tdoc;

    const beforeFacts = await loadSetPublishFacts(tdoc, config, { previous: tdoc, known: facts, issued: rounds });
    let afterFacts: Awaited<ReturnType<typeof loadSetPublishFacts>>;
    try {
        afterFacts = await loadSetPublishFacts(candidateTdoc, candidateConfig, {
            previous: tdoc,
            known: facts,
            issued: rounds,
            appendedFixedPids: allAppendedPids,
        });
        assertSetPublishable(candidateConfig, afterFacts);
    } catch (error) {
        if (error instanceof TypeError) {
            throw new ValidationError('items', null, localizedErrorText`${setConfigMessage(error.message)}`);
        }
        throw error;
    }

    // Group existing rounds by participant and evaluate latest opened round per participant
    const byParticipant = new Map<string, RoundDoc[]>();
    for (const round of rounds) {
        const list = byParticipant.get(round.participantKey);
        if (list) list.push(round);
        else byParticipant.set(round.participantKey, [round]);
    }

    let answeringCount = 0;
    let closedSupplementableCount = 0;
    let forcedSkippedCount = 0;
    let lockedSkippedCount = 0;
    const changeSet = new Set<string>();
    const addedPoints = isAcm ? null : roundPaperPoints(resolvedItems.reduce((sum, item) => sum + item.points, 0));

    for (const participantRounds of byParticipant.values()) {
        const latest = findLatestOpenedRound(participantRounds);
        if (!latest) continue;
        if (latest.legacy?.scoreLocked) {
            lockedSkippedCount++;
            continue;
        }
        const effectiveDeadline = roundEffectiveEnd(config.settings, tdoc.endAt, latest);
        const effectivelyClosed = latest.state === 'closed' || now.getTime() >= effectiveDeadline.getTime();
        const effectiveCloseReason = latest.state === 'closed'
            ? resolveRoundCloseReason(latest.closeReason)
            : (effectivelyClosed ? 'timeout' : null);

        if (effectivelyClosed && effectiveCloseReason === 'admin_force_hand_in') {
            forcedSkippedCount++;
            continue;
        }
        if (effectivelyClosed) {
            // CORE-06(a): Only voluntary hand-ins strictly before effectiveDeadline enter supplement mode;
            // timed-out, expired, or legacy_unknown closed rounds are skipped until explicitly reopened.
            if (effectiveCloseReason !== 'student_hand_in' || now.getTime() >= effectiveDeadline.getTime()) {
                continue;
            }
            closedSupplementableCount++;
        } else {
            answeringCount++;
        }

        if (!isAcm && nextSetPoints) {
            const beforeMax = paperMaximum(previousPoints, latest.paperPids);
            const afterMax = paperMaximum(nextSetPoints, [...latest.paperPids, ...newPids.filter((pid) => !latest.paperPids.includes(pid))]);
            if (beforeMax !== afterMax) changeSet.add(`${beforeMax} → ${afterMax}`);
        }
    }

    const previewBase = {
        eligible: true as const,
        revision: config.revision,
        items: resolvedItems.map(({ pid, kind, rawMax, points }) => ({ pid, kind, rawMax, points })),
        addedPoints,
        answeringCount,
        closedSupplementableCount,
        forcedSkippedCount,
        lockedSkippedCount,
        totalExistingParticipants: byParticipant.size,
        maxScoreChanges: [...changeSet].sort(),
        newPaperMaxBefore: isAcm ? null : beforeFacts.paperMax,
        newPaperMaxAfter: isAcm ? null : afterFacts.paperMax,
        passScore: config.settings.retake.passScore,
    };
    const fingerprint = createHash('sha256').update(JSON.stringify([
        tdoc.docId.toHexString(),
        previewBase.revision,
        previewBase.items,
        previewBase.answeringCount,
        previewBase.closedSupplementableCount,
        previewBase.forcedSkippedCount,
        previewBase.maxScoreChanges,
        activePaperPids(tdoc.pids, tdoc.setPoints),
    ])).digest('hex');

    return {
        config,
        normalizedItems,
        resolvedItems,
        nextPids,
        nextSetPoints,
        nextScore,
        nextHints,
        allAppendedPids,
        preview: { ...previewBase, fingerprint },
    };
}

/** Dry-run preview of mid-exam fixed-problem append impact without writing (Q32-Q34). */
export async function previewMidExamAppend(input: {
    domainId: string;
    tdoc: Tdoc;
    expectedRevision: number;
    items: readonly MidExamAppendItemInput[];
    now?: Date;
}): Promise<MidExamAppendPreview> {
    const now = input.now ?? new Date();
    const plan = await buildMidExamAppendPlan({
        domainId: input.domainId,
        tdoc: input.tdoc,
        expectedRevision: input.expectedRevision,
        items: input.items,
        now,
    });
    return plan.preview;
}

/**
 * Serialized, idempotent, crash-resumable mid-exam fixed-problem append (Q32-Q34, §3.2-§3.3, X18).
 * Acquire the contest edit boundary first, then the team read boundary for teams, then the participant.
 */
export async function applyMidExamAppend(input: {
    domainId: string;
    tid: ObjectId;
    actorUid: number;
    batchId: string;
    expectedRevision: number;
    items: readonly MidExamAppendItemInput[];
    confirmFingerprint?: string;
    now?: Date;
    beforeContestEditHook?: (batch: MidExamAppendBatchDoc) => Promise<void>;
    afterContestEditHook?: (batch: MidExamAppendBatchDoc) => Promise<void>;
    beforeSyncHook?: (batch: MidExamAppendBatchDoc) => Promise<void>;
    persistVisibility?: (tdoc: Tdoc, pids: number[], persist: (vis: Record<string, unknown>) => Promise<ObjectId>) => Promise<unknown>;
}): Promise<ApplyMidExamAppendResult | ApplyMidExamAppendNeedsConfirm> {
    const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : '';
    if (!batchId || batchId.length > 128) {
        throw new ValidationError('batchId', null, localizedErrorText`追加批次编号无效，请刷新页面后重试。`);
    }
    if (!Number.isSafeInteger(input.actorUid) || input.actorUid <= 0) {
        throw new ValidationError('actorUid', null, localizedErrorText`操作人信息无效。`);
    }
    const now = input.now ?? new Date();
    const normalizedItems = normalizeAppendItems(input.items);
    const requestFingerprint = midExamAppendRequestFingerprint(normalizedItems);

    const { withContestEditBoundary } = require('./contest-edit-boundary') as typeof import('./contest-edit-boundary');
    const contest = require('../model/contest') as typeof import('../model/contest');
    const setRound = require('../model/set-round') as typeof import('../model/set-round');
    const oplog = require('../model/oplog') as typeof import('../model/oplog');
    const { captureIssuedStatements } = require('./issued-paper') as typeof import('./issued-paper');

    return withContestEditBoundary(input.domainId, input.tid, async () => {
        const liveTdoc = await contest.get(input.domainId, input.tid);
        const liveConfig = storedSetConfigOrNull(liveTdoc);
        if (!liveConfig || liveConfig.publication !== 'published') {
            throw new ValidationError('contest', null, localizedErrorText`只有已发布的配置化题目集支持考中追加固定题。`);
        }
        if (!await hasActiveLabExamEvent(input.domainId, input.tid)) {
            throw new ValidationError('contest', null, localizedErrorText`只有关联了机房考试活动的题目集才允许在开卷后追加固定题。`);
        }

        // Helper to sync all existing participants idempotently for a batch and mark completedAt
        const syncAllParticipantsAndComplete = async (
            currentTdoc: Tdoc,
            batchDoc: MidExamAppendBatchDoc,
        ): Promise<MidExamAppendBatchDoc> => {
            if (input.beforeSyncHook) await input.beforeSyncHook(batchDoc);
            const allRounds = await db.collection<RoundDoc>('contest.rounds')
                .find({ domainId: input.domainId, tid: input.tid }, { projection: { participantKey: 1 } })
                .toArray();
            const participantKeys = [...new Set(allRounds.map((r) => r.participantKey))];
            const preloadedBatches = await setRound.listMidExamAppendBatches(input.domainId, input.tid, { midExamAppendCount: batchDoc.order });
            if (participantKeys.length > 0) {
                let cursor = 0;
                let failed = false;
                const worker = async () => {
                    try {
                        while (!failed && cursor < participantKeys.length) {
                            const key = participantKeys[cursor++];
                            await setRound.settleAndSyncMidExamBatchForParticipant(
                                input.domainId,
                                input.tid,
                                key,
                                currentTdoc,
                                now,
                                preloadedBatches,
                            );
                        }
                    } catch (error) {
                        failed = true;
                        throw error;
                    }
                };
                const results = await Promise.allSettled(
                    Array.from({ length: Math.min(RECALC_CONCURRENCY, participantKeys.length) }, worker),
                );
                for (const res of results) {
                    if (res.status === 'rejected') throw res.reason;
                }
            }

            // Compute exact counts across all rounds for this batchId (accurate even after partial crash recovery)
            const finalRounds = await db.collection<RoundDoc>('contest.rounds')
                .find(
                    { domainId: input.domainId, tid: input.tid },
                    {
                        projection: {
                            _id: 0,
                            appliedBatchIds: 1,
                            skippedAppendBatchIds: 1,
                            'appendHistory.batchId': 1,
                            'appendHistory.asSupplement': 1,
                            'legacy.scoreLocked': 1,
                            closeReason: 1,
                        },
                    },
                )
                .toArray();
            let affectedRoundCount = 0;
            let supplementRoundCount = 0;
            let skippedForcedCount = 0;
            let lockedSkippedCount = 0;
            for (const round of finalRounds) {
                if (round.appliedBatchIds?.includes(batchDoc.batchId)) {
                    affectedRoundCount++;
                    const hist = round.appendHistory?.find((h) => h.batchId === batchDoc.batchId);
                    if (hist?.asSupplement) supplementRoundCount++;
                } else if (round.skippedAppendBatchIds?.includes(batchDoc.batchId)) {
                    if (round.legacy?.scoreLocked) lockedSkippedCount++;
                    else if (resolveRoundCloseReason(round.closeReason) === 'admin_force_hand_in') skippedForcedCount++;
                }
            }
            const completedBatch: MidExamAppendBatchDoc = {
                ...batchDoc,
                completedAt: now,
                affectedRoundCount,
                supplementRoundCount,
                skippedForcedCount,
                lockedSkippedCount,
            };
            await setRound.midExamAppendBatches.updateOne(
                { domainId: input.domainId, tid: input.tid, batchId: batchDoc.batchId },
                {
                    $set: {
                        completedAt: now,
                        affectedRoundCount,
                        supplementRoundCount,
                        skippedForcedCount,
                        lockedSkippedCount,
                    },
                },
            );
            await contest.recalcConfiguredSet(currentTdoc, batchDoc.pids);
            return completedBatch;
        };

        // 1) Check idempotent replay / crash-recovery resume by batchId
        const existingBatch = await setRound.midExamAppendBatches.findOne({
            domainId: input.domainId,
            tid: input.tid,
            batchId,
        });
        if (existingBatch) {
            if (existingBatch.requestFingerprint !== requestFingerprint) {
                midAppendLogger.warn(
                    'mid-exam append batch conflict domain=%s tid=%s batch=%s actor=%d',
                    input.domainId, input.tid.toHexString(), batchId, input.actorUid,
                );
                throw new ValidationError('batchId', null, localizedErrorText`该追加批次编号已用于不同的题目或配分，请刷新页面后重试。`);
            }
            if (existingBatch.completedAt !== null) {
                midAppendLogger.info(
                    'mid-exam append replayed domain=%s tid=%s batch=%s order=%d actor=%d',
                    input.domainId, input.tid.toHexString(), batchId, existingBatch.order, input.actorUid,
                );
                return {
                    ok: true,
                    idempotentReplay: true,
                    resumed: false,
                    batch: existingBatch,
                    revision: liveConfig.revision,
                };
            }
            // Interrupted batch recovery: finish contest.edit + visibility if needed, then sync all remaining rounds
            let resumedTdoc = liveTdoc;
            if (!existingBatch.contestUpdated) {
                const alreadyOnContest = existingBatch.pids.length > 0
                    && existingBatch.pids.every((pid) => (liveTdoc.pids ?? []).includes(pid));
                if (alreadyOnContest) {
                    // Window B: contest.edit already landed before crash; drain pending autoHide visibility if any, then mark contestUpdated=true
                    if (input.persistVisibility && liveTdoc.autoHidePendingPids?.length) {
                        await input.persistVisibility(liveTdoc, liveTdoc.pids ?? [], async (visibility) => {
                            if (Object.keys(visibility).length) {
                                await contest.edit(input.domainId, input.tid, visibility as Partial<Tdoc>);
                            }
                            return input.tid;
                        });
                    }
                    await setRound.midExamAppendBatches.updateOne(
                        { domainId: input.domainId, tid: input.tid, batchId },
                        { $set: { contestUpdated: true } },
                    );
                    existingBatch.contestUpdated = true;
                    resumedTdoc = await contest.get(input.domainId, input.tid);
                } else {
                    // Window A: contest.edit had not landed yet; rebuild plan and persist via persistVisibility gate
                    const plan = await buildMidExamAppendPlan({
                        domainId: input.domainId,
                        tdoc: liveTdoc,
                        expectedRevision: liveConfig.revision,
                        items: normalizedItems,
                        now,
                    });
                    const nextRevision = liveConfig.revision + 1;
                    const patch = {
                        pids: plan.nextPids,
                        score: plan.nextScore,
                        ...(plan.nextSetPoints ? { setPoints: plan.nextSetPoints } : {}),
                        ...(plan.nextHints !== undefined ? { hintOverrides: plan.nextHints } : {}),
                        setConfig: { ...liveConfig, revision: nextRevision },
                        midExamAppendCount: existingBatch.order,
                        statusRecalcToken: randomUUID(),
                    } as Partial<Tdoc>;
                    const persistContest = async (visibility: Record<string, unknown>) => {
                        await contest.edit(input.domainId, input.tid, { ...patch, ...visibility }, { confirmedMidExamAppend: true });
                        return input.tid;
                    };
                    if (input.persistVisibility) {
                        await input.persistVisibility(liveTdoc, plan.nextPids, persistContest);
                    } else {
                        await persistContest({});
                    }
                    await setRound.midExamAppendBatches.updateOne(
                        { domainId: input.domainId, tid: input.tid, batchId },
                        { $set: { contestUpdated: true } },
                    );
                    existingBatch.contestUpdated = true;
                    resumedTdoc = await contest.get(input.domainId, input.tid);
                }
            }
            const completed = await syncAllParticipantsAndComplete(resumedTdoc, existingBatch);
            const finalConfig = readStoredSetConfig(resumedTdoc);
            await oplog.add({
                type: 'set.mid-exam-append',
                domainId: input.domainId,
                contestId: input.tid,
                operator: input.actorUid,
                batchId,
                order: completed.order,
                revision: finalConfig.revision,
                pids: completed.pids,
                affectedRoundCount: completed.affectedRoundCount,
                supplementRoundCount: completed.supplementRoundCount,
                skippedForcedCount: completed.skippedForcedCount,
                paperVersion: completed.paperVersion,
                resumed: true,
                time: now,
            });
            midAppendLogger.info(
                'mid-exam append resumed domain=%s tid=%s batch=%s order=%d actor=%d affected=%d supplement=%d forcedSkipped=%d',
                input.domainId, input.tid.toHexString(), batchId, completed.order, input.actorUid,
                completed.affectedRoundCount, completed.supplementRoundCount, completed.skippedForcedCount,
            );
            return {
                ok: true,
                idempotentReplay: true,
                resumed: true,
                batch: completed,
                revision: finalConfig.revision,
            };
        }

        // 1b) Reject starting a new batchId while an earlier batch is still unfinished (prevents order collision & preserves linear order)
        const existingBatches = await setRound.listMidExamAppendBatches(input.domainId, input.tid);
        const unfinishedBatch = existingBatches.find((batch) => batch.completedAt === null);
        if (unfinishedBatch) {
            throw new ValidationError(
                'batchId',
                null,
                localizedErrorText`存在尚未完成的考中追加批次（第 ${unfinishedBatch.order} 批），请先按原批次恢复完成后再发起新追加。`,
            );
        }

        // 2) Full pre-check & live preview
        const plan = await buildMidExamAppendPlan({
            domainId: input.domainId,
            tdoc: liveTdoc,
            expectedRevision: input.expectedRevision,
            items: normalizedItems,
            now,
        });
        const confirmFingerprint = typeof input.confirmFingerprint === 'string'
            ? input.confirmFingerprint.trim()
            : '';
        if (!confirmFingerprint) {
            throw new ValidationError('confirmFingerprint', null, localizedErrorText`请先预览追加影响并确认后再提交。`);
        }
        if (confirmFingerprint !== plan.preview.fingerprint) {
            return { ok: false, confirmation: plan.preview };
        }

        // 3) Capture immutable issued statements for new fixed problems BEFORE mutating contest doc
        const newPids = plan.resolvedItems.map((item) => item.pid);
        const isAcm = plan.config.settings.codePolicy === 'acm';
        const isTeam = (liveTdoc as { participationMode?: string }).participationMode === 'team';
        let issuedStatements: Record<number, string> | undefined;
        if (!isAcm && !isTeam) {
            const candidateForCapture = {
                ...liveTdoc,
                pids: plan.nextPids,
                ...(plan.nextSetPoints ? { setPoints: plan.nextSetPoints } : {}),
            } as Tdoc;
            issuedStatements = await captureIssuedStatements(candidateForCapture, newPids);
        }

        // 4) Insert pending batch record first for crash-safe durability
        const order = Math.max(0, ...existingBatches.map((batch) => batch.order)) + 1;
        const paperVersion = createHash('sha256').update(JSON.stringify([
            input.domainId,
            input.tid.toHexString(),
            batchId,
            order,
            plan.nextPids,
        ])).digest('hex');

        const pointsRecord: Record<number, { points: number; rawMax: number }> = {};
        for (const item of plan.resolvedItems) {
            pointsRecord[item.pid] = { points: item.points, rawMax: item.rawMax };
        }

        const batchDoc: MidExamAppendBatchDoc = {
            _id: new (require('mongodb').ObjectId as typeof ObjectId)(),
            domainId: input.domainId,
            tid: input.tid,
            batchId,
            order,
            addedAt: now,
            actorUid: input.actorUid,
            pids: newPids,
            points: pointsRecord,
            items: normalizedItems,
            ...(issuedStatements ? { issuedStatements } : {}),
            paperVersion,
            requestFingerprint,
            contestUpdated: false,
            completedAt: null,
            affectedRoundCount: 0,
            supplementRoundCount: 0,
            skippedForcedCount: 0,
            lockedSkippedCount: 0,
        };
        await setRound.midExamAppendBatches.insertOne(batchDoc);
        if (input.beforeContestEditHook) await input.beforeContestEditHook(batchDoc);

        // 5) Persist contest paper update under confirmedMidExamAppend gate
        const nextRevision = plan.config.revision + 1;
        const contestPatch = {
            pids: plan.nextPids,
            score: plan.nextScore,
            ...(plan.nextSetPoints ? { setPoints: plan.nextSetPoints } : {}),
            ...(plan.nextHints !== undefined ? { hintOverrides: plan.nextHints } : {}),
            setConfig: { ...plan.config, revision: nextRevision },
            midExamAppendCount: order,
            statusRecalcToken: randomUUID(),
        } as Partial<Tdoc>;

        const persistContest = async (visibility: Record<string, unknown>) => {
            await contest.edit(input.domainId, input.tid, { ...contestPatch, ...visibility }, { confirmedMidExamAppend: true });
            return input.tid;
        };
        if (input.persistVisibility) {
            await input.persistVisibility(liveTdoc, plan.nextPids, persistContest);
        } else {
            await persistContest({});
        }
        if (input.afterContestEditHook) await input.afterContestEditHook(batchDoc);
        await setRound.midExamAppendBatches.updateOne(
            { domainId: input.domainId, tid: input.tid, batchId },
            { $set: { contestUpdated: true } },
        );
        batchDoc.contestUpdated = true;

        // 6) Sync all existing participants and finalize batch + score recalc
        const updatedTdoc = await contest.get(input.domainId, input.tid);
        const completed = await syncAllParticipantsAndComplete(updatedTdoc, batchDoc);

        await oplog.add({
            type: 'set.mid-exam-append',
            domainId: input.domainId,
            contestId: input.tid,
            operator: input.actorUid,
            batchId,
            order,
            revision: nextRevision,
            pids: newPids,
            affectedRoundCount: completed.affectedRoundCount,
            supplementRoundCount: completed.supplementRoundCount,
            skippedForcedCount: completed.skippedForcedCount,
            paperVersion,
            time: now,
        });
        midAppendLogger.info(
            'mid-exam append applied domain=%s tid=%s batch=%s order=%d actor=%d pids=%d affected=%d supplement=%d forcedSkipped=%d rev=%d',
            input.domainId, input.tid.toHexString(), batchId, order, input.actorUid, newPids.length,
            completed.affectedRoundCount, completed.supplementRoundCount, completed.skippedForcedCount, nextRevision,
        );

        return {
            ok: true,
            idempotentReplay: false,
            resumed: false,
            batch: completed,
            revision: nextRevision,
        };
    }, 'write');
}
