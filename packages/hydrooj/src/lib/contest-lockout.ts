import {
    effectiveRoundDeadline,
    examPaperPersonalEnd,
    findLatestOpenedRound,
    formalSetEnd,
    isExamPaperStarted,
    roundPersonalEnd,
    storedSetConfigOrNull,
    studentBrowserUnlockAt,
} from '@hydrooj/common';
import type { Tdoc } from '../interface';

function validDate(value: unknown, field: string): Date {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new TypeError(`Contest ${field} must be a valid Date.`);
    return value;
}

function lockoutMinutes(value: unknown, fallback: number, field: string): number {
    if (value === null || value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw new TypeError(`Contest ${field} must be a nonnegative safe integer.`);
    }
    return value as number;
}

/**
 * Canonical wall-clock lockout window for client-required contests.
 * Both Vigil and post-contest practice must use this exact calculation.
 */
export function effectiveLockoutWindow(tdoc: Tdoc): { blockStart: Date; blockEnd: Date } | null {
    if (tdoc.entryMode !== 'client_required') return null;
    const beginAt = validDate(tdoc.beginAt, 'beginAt');
    const endAt = validDate(tdoc.endAt, 'endAt');
    if (beginAt >= endAt) throw new TypeError('Contest beginAt must be before endAt.');
    const beforeMin = lockoutMinutes(tdoc.clientLoginBlockBeforeMinutes, 60, 'clientLoginBlockBeforeMinutes');
    const afterMin = lockoutMinutes(tdoc.clientLoginBlockAfterMinutes, 30, 'clientLoginBlockAfterMinutes');
    const blockStart = new Date(beginAt.getTime() - beforeMin * 60_000);
    const blockEnd = new Date(endAt.getTime() + afterMin * 60_000);
    if (Number.isNaN(blockStart.getTime()) || Number.isNaN(blockEnd.getTime()) || blockEnd < endAt) {
        throw new TypeError('Contest lockout window is outside the supported Date range.');
    }
    return { blockStart, blockEnd };
}

/**
 * Per-student ordinary-browser lockout window for client-required contests (Q6 / A06 / A07 / A19).
 * Computes `blockEnd = max(tdoc.endAt, personalEffectiveDeadline) + B`, preserving explicit `0`
 * and defaulting unset `clientLoginBlockAfterMinutes` to `30`.
 */
export function effectiveStudentLockoutWindow(
    tdoc: Tdoc,
    personalEffectiveDeadline?: Date | null,
): { blockStart: Date; blockEnd: Date } | null {
    const base = effectiveLockoutWindow(tdoc);
    if (!base) return null;
    if (personalEffectiveDeadline === undefined || personalEffectiveDeadline === null) {
        return base;
    }
    const personal = validDate(personalEffectiveDeadline, 'personalEffectiveDeadline');
    const unlockAt = studentBrowserUnlockAt({
        contestEndAt: tdoc.endAt,
        effectiveDeadline: personal,
        bufferConfig: {
            entryMode: tdoc.entryMode,
            clientLoginBlockAfterMinutes: tdoc.clientLoginBlockAfterMinutes,
            postExamBufferMinutes: (tdoc as { postExamBufferMinutes?: unknown }).postExamBufferMinutes,
        },
    });
    if (!unlockAt || Number.isNaN(unlockAt.getTime()) || unlockAt.getTime() < base.blockEnd.getTime()) {
        throw new TypeError('Student lockout window is outside the supported Date range.');
    }
    return { blockStart: base.blockStart, blockEnd: unlockAt };
}

export interface LockoutRoundRecord {
    roundNo: number;
    startedAt: Date;
    baseDeadlineAt?: Date | null;
    effectiveDeadlineAt?: Date | null;
}

/**
 * Resolve a single student's canonical personal effective deadline from either
 * configured `contest.rounds` (always using the latest opened round so retakes
 * never inherit an earlier round's extension, Q20) or legacy `rule === 'exam'`
 * `document.status`.
 */
export function resolvePersonalEffectiveDeadlineFromRecords(
    tdoc: Tdoc,
    rounds?: readonly LockoutRoundRecord[] | null,
    legacyStatus?: Record<string, unknown> | null,
): Date | null {
    if ((tdoc as { participationMode?: unknown }).participationMode === 'team') return null;
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return null;

    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (!rounds || rounds.length === 0) return null;
        const latest = findLatestOpenedRound(rounds);
        if (!latest) return null;
        const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
        const baseDeadline = latest.baseDeadlineAt instanceof Date && !Number.isNaN(latest.baseDeadlineAt.getTime())
            ? new Date(latest.baseDeadlineAt.getTime())
            : roundPersonalEnd(config.settings, formalEnd, latest.startedAt);
        return effectiveRoundDeadline(baseDeadline, latest.effectiveDeadlineAt);
    }

    if (tdoc.rule === 'exam' && legacyStatus) {
        const hasOverride = legacyStatus.effectiveDeadlineAt instanceof Date
            && !Number.isNaN(legacyStatus.effectiveDeadlineAt.getTime());
        if (!hasOverride && !isExamPaperStarted(legacyStatus)) return null;
        const legacy = (tdoc as { legacyDeadline?: { late: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline;
        const formalEnd = legacy ? formalSetEnd(legacy.late, tdoc.endAt) : tdoc.endAt;
        return examPaperPersonalEnd({ ...tdoc, endAt: formalEnd }, legacyStatus);
    }

    return null;
}
