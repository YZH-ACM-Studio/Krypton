/**
 * Course completion from a contest that already stores its chosen round.
 * Missing setConfig returns null so the caller keeps the legacy paper/journal branch.
 * setRoundClosedAt belongs to the selected formal round. tsdoc.score is its total.
 * settings.retake.passScore is the line; null means handing in is enough.
 */
import { storedSetConfigOrNull, type SetConfig } from '@hydrooj/common';

export interface SetRoundStatus {
    setRoundId?: unknown;
    setRoundClosedAt?: unknown;
    setJudgePending?: unknown;
    paperFinalizedAt?: unknown;
    score?: unknown;
}

function roundHandedIn(tsdoc: SetRoundStatus | null | undefined): boolean {
    const value = tsdoc?.setRoundClosedAt;
    return tsdoc?.setRoundId != null && value instanceof Date && !Number.isNaN(value.getTime())
        && tsdoc.setJudgePending === false;
}

function chosenRoundTotal(tsdoc: SetRoundStatus | null | undefined): number | null {
    const score = tsdoc?.score;
    if (typeof score !== 'number' || !Number.isFinite(score)) return null;
    return score;
}

export function courseCompleteFromSet(tdoc: unknown, tsdoc: SetRoundStatus | null | undefined): boolean | null {
    const config = storedSetConfigOrNull(tdoc);
    return config ? courseRoundComplete(config, tsdoc) : null;
}

export function courseRoundComplete(config: SetConfig, tsdoc: SetRoundStatus | null | undefined): boolean {
    if (config.publication !== 'published' || !roundHandedIn(tsdoc)) return false;
    const { passScore } = config.settings.retake;
    if (passScore === null) return true;
    const total = chosenRoundTotal(tsdoc);
    return total !== null && total >= passScore;
}
