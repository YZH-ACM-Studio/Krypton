import {
    copyConfigAsDraft,
    deadlineMode,
    isPlainObject,
    isRecord,
    mapLegacyContest,
    storedSetConfigOrNull,
    type SetConfig,
    type SetPaperPoints,
    type SetProblemPoints,
    type SetPurpose,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { ContestNotFoundError } from '../error';
import type { Tdoc } from '../interface';
import { getParticipationMode } from '../model/contest-participation';
import { legacyDeadlineSettings } from './set-settings-edit';

const logger = new Logger('set-publication');

/** Own keys must be the decimal form of a copied pid. Values are finite scores at least 0. */
function copiedScore(raw: unknown, pids: readonly number[]): Record<number, number> | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!isPlainObject(raw) || Object.getOwnPropertySymbols(raw).length !== 0) throw new TypeError('set_copy_score_invalid');
    const score: Record<number, number> = {};
    for (const key of Object.getOwnPropertyNames(raw)) {
        const pid = pids.find((item) => key === String(item));
        const value = raw[key];
        if (pid === undefined || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new TypeError('set_copy_score_invalid');
        }
        score[pid] = value;
    }
    return score;
}

export { storedSetConfigOrNull };

export function isUnscheduledDraft(tdoc: Tdoc): boolean {
    return tdoc.beginAt == null && tdoc.endAt == null && storedSetConfigOrNull(tdoc)?.publication === 'draft';
}

export function practicePurpose(tdoc: Tdoc) {
    if (getParticipationMode(tdoc) === 'team') return null;
    const config = storedSetConfigOrNull(tdoc);
    const purpose = config?.purpose ?? tdoc.rule;
    if (purpose !== 'homework' && purpose !== 'exam') return null;
    const late = config?.settings.late ?? (tdoc.legacyDeadline && legacyDeadlineSettings(tdoc).late);
    if (!late || deadlineMode(late) !== 'practice' || (config && config.publication !== 'published')) return null;
    return purpose;
}

export async function setPracticeLink(handler: Pick<import('../service/server').Handler, 'user' | 'domain' | 'session' | 'url'>, tdoc: Tdoc, browser: boolean) {
    if (!browser || !practicePurpose(tdoc)) return null;
    const { practicePaperFor } = require('./set-practice') as typeof import('./set-practice');
    return (await practicePaperFor(handler, tdoc)) ? handler.url('set_practice', { tid: tdoc.docId }) : null;
}

/** The publication gate applies to configured sets; legacy containers keep their own access checks. */
export function requirePublishedForStudent(tdoc: Tdoc, manager: boolean) {
    if (manager) return;
    const config = storedSetConfigOrNull(tdoc);
    if (!config || config.publication === 'published') return;
    logger.info('problem set hidden from student domain=%s tid=%s reason=draft', tdoc.domainId, String(tdoc.docId));
    throw new ContestNotFoundError(tdoc.domainId, tdoc.docId);
}

export function copiedDraftUpdate(
    source: unknown,
    kind: SetPurpose,
): { pids: number[]; setConfig: SetConfig; score?: Record<number, number> } {
    if (!isRecord(source)) throw new TypeError('set_copy_source_missing');
    const config = copyConfigAsDraft(storedSetConfigOrNull(source) ?? mapLegacyContest(source));
    if (config.purpose !== kind) throw new TypeError('set_copy_purpose_mismatch');
    const pids = source.pids;
    if (!Array.isArray(pids) || pids.some((pid) => typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
        throw new TypeError('set_copy_pids_invalid');
    }
    const pidList = pids as number[];
    const score = copiedScore(source.score, pidList);
    if (score === undefined) return { pids: pidList, setConfig: config };
    return { pids: pidList, setConfig: config, score };
}

export interface CopiedDraftFields {
    pids: number[];
    content: string;
    copiedFrom: {
        type: string;
        id: unknown;
        title: string;
        ownerUid: number;
        copiedBy: number;
        copiedAt: Date;
    };
    score?: Record<number, number>;
}

/** Drops problems the copier cannot select. Does not carry a window or audience. */
export function selectCopiedDraftFields(input: {
    pids: readonly number[];
    score?: Record<number, number>;
    unusable: ReadonlySet<number>;
    statement: string;
    sourceType: string;
    sourceId: unknown;
    sourceTitle: string;
    ownerUid: number;
    copiedBy: number;
    copiedAt: Date;
}): CopiedDraftFields {
    if (!Number.isSafeInteger(input.ownerUid) || input.ownerUid <= 0) throw new TypeError('set_copy_owner_invalid');
    if (!Number.isSafeInteger(input.copiedBy) || input.copiedBy <= 0) throw new TypeError('set_copy_actor_invalid');
    if (input.sourceTitle.trim() === '') throw new TypeError('set_copy_title_invalid');
    const pids = input.pids.filter((pid) => !input.unusable.has(pid));
    const score: Record<number, number> = {};
    if (input.score) {
        for (const pid of pids) {
            const value = input.score[pid];
            if (value !== undefined) score[pid] = value;
        }
    }
    return {
        pids,
        content: input.statement,
        copiedFrom: {
            type: input.sourceType,
            id: input.sourceId,
            title: input.sourceTitle,
            ownerUid: input.ownerUid,
            copiedBy: input.copiedBy,
            copiedAt: input.copiedAt,
        },
        ...(Object.keys(score).length > 0 ? { score } : {}),
    };
}

export function isExcludedPointEntry(sourceSetPoints: unknown, pid: number): boolean {
    if (!isRecord(sourceSetPoints)) return false;
    const entry = sourceSetPoints[String(pid)];
    return isRecord(entry) && entry.excluded === true;
}

/** Keep the intended quota even if no candidate survived the copy. An incomplete draft must be replenished before publication. */
export function sanitizeCopiedSetDraw(config: SetConfig, pids: readonly number[]): SetConfig {
    const { draw } = config.settings;
    if (!draw.pools) return config;
    const retained = new Set(pids);
    const pools = draw.pools.map((pool) => ({ ...pool, pids: pool.pids.filter((pid) => retained.has(pid)) }));
    return { ...config, settings: { ...config.settings, draw: { ...draw, pools } } };
}

export function sanitizeCopiedSetPoints(
    sourceSetPoints: unknown,
    pids: readonly number[],
    liveRawMaxByPid?: ReadonlyMap<number, number>,
): SetPaperPoints | undefined {
    if (!isRecord(sourceSetPoints) || pids.length === 0) return undefined;
    const entries: Array<[number, SetProblemPoints]> = [];
    for (const pid of pids) {
        const raw = sourceSetPoints[String(pid)];
        if (!isRecord(raw) || raw.excluded === true) continue;
        if (typeof raw.points !== 'number' || !Number.isFinite(raw.points) || raw.points < 0) continue;
        if (typeof raw.rawMax !== 'number' || !Number.isFinite(raw.rawMax) || raw.rawMax < 0) continue;
        if (raw.rawMax === 0 && raw.points !== 0) continue;
        const liveRawMax = liveRawMaxByPid?.get(pid);
        const rawMax = liveRawMax !== undefined
            && Number.isFinite(liveRawMax)
            && liveRawMax >= 0
            && (liveRawMax !== 0 || raw.points === 0)
            ? liveRawMax
            : raw.rawMax;
        entries.push([
            pid,
            {
                points: raw.points,
                rawMax,
                ...(raw.fromLegacyWeight === true ? { fromLegacyWeight: true as const } : {}),
            },
        ]);
    }
    if (entries.length === 0 || entries.length !== pids.length) return undefined;
    return Object.fromEntries(entries);
}

/** Refresh stale `rawMax` on an unstarted/draft set without touching point values or excluded entries. */
export function refreshSetPointsRawMax(
    setPoints: SetPaperPoints | undefined,
    liveRawMaxByPid: ReadonlyMap<number, number>,
): SetPaperPoints | undefined {
    if (!setPoints || !liveRawMaxByPid.size) return undefined;
    let changed = false;
    const next: SetPaperPoints = { ...setPoints };
    for (const [pidKey, entry] of Object.entries(setPoints)) {
        const pid = Number(pidKey);
        if (!Number.isSafeInteger(pid) || entry.excluded) continue;
        const liveRawMax = liveRawMaxByPid.get(pid);
        if (liveRawMax === undefined || !Number.isFinite(liveRawMax) || liveRawMax < 0) continue;
        if (liveRawMax === 0 && entry.points !== 0) continue;
        if (entry.rawMax === liveRawMax) continue;
        next[pid] = {
            points: entry.points,
            rawMax: liveRawMax,
            ...(entry.fromLegacyWeight ? { fromLegacyWeight: true as const } : {}),
        };
        changed = true;
    }
    return changed ? next : undefined;
}

export function liveRawMaxFromPublishFacts(
    doc: { pids: readonly number[]; setPoints?: SetPaperPoints },
    publishFacts: { problems?: readonly unknown[] },
): Map<number, number> {
    const out = new Map<number, number>();
    if (!publishFacts.problems?.length) return out;
    const activePids = doc.pids.filter((pid) => !doc.setPoints?.[pid]?.excluded);
    for (let i = 0; i < activePids.length && i < publishFacts.problems.length; i++) {
        const item = publishFacts.problems[i];
        if (isRecord(item) && typeof item.rawMax === 'number' && Number.isFinite(item.rawMax) && item.rawMax >= 0) {
            out.set(activePids[i], item.rawMax);
        }
    }
    return out;
}
