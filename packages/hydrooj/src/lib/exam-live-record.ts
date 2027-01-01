import { contestBufferEndAt, examPaperPersonalEnd, examShowsVerdict, homeworkKindRevealsVerdict, type ProblemKind } from '@hydrooj/common';
import { concealObjectiveRecord } from './homework-objective-verdict';
import { storedSetConfigOrNull } from './set-publication';

interface ExamClock {
    rule?: unknown;
    endAt?: unknown;
    examShowVerdict?: unknown;
    entryMode?: unknown;
    clientLoginBlockAfterMinutes?: unknown;
    postExamBufferMinutes?: unknown;
}

export interface ProjectLiveExamRecordOptions {
    now?: Date;
    afterDeadlineOpen?: boolean;
}

function examStillRunning(tdoc: ExamClock, options?: ProjectLiveExamRecordOptions): boolean {
    if (storedSetConfigOrNull(tdoc)) return false;
    if (tdoc.rule !== 'exam') return false;
    if (options?.afterDeadlineOpen !== undefined) return !options.afterDeadlineOpen;
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return true;
    const now = options?.now ?? new Date();
    const unlockAt = contestBufferEndAt(tdoc.endAt, {
        entryMode: tdoc.entryMode,
        clientLoginBlockAfterMinutes: tdoc.clientLoginBlockAfterMinutes,
        postExamBufferMinutes: tdoc.postExamBufferMinutes,
    });
    return now.getTime() < unlockAt.getTime();
}

/**
 * Whole-paper hiding applies to objective kinds only.
 * Function and programming records keep status, score, and test points while the exam is open.
 */
export function projectLiveExamRecord<T extends { status?: number; score?: number; judgeMaxScore?: number }>(
    tdoc: ExamClock,
    rdoc: T,
    kind: ProblemKind | null,
    options?: ProjectLiveExamRecordOptions,
): T {
    if (!examStillRunning(tdoc, options) || examShowsVerdict(tdoc)) return rdoc;
    if (kind && homeworkKindRevealsVerdict(kind)) return rdoc;
    return concealObjectiveRecord(rdoc);
}

interface LegacyHintsDoc extends ExamClock {
    setConfig?: unknown;
    duration?: unknown;
    legacyDeadline?: unknown;
}

interface LegacyHintsStatus {
    startAt?: Date | null;
    effectiveDeadlineAt?: Date | null;
    paperFinalizedAt?: Date | null;
}

/**
 * Unified legacy test-case hint release gate (Q3 / Q4):
 * - For legacy `exam` with an active/extended personal clock (`startAt` or `effectiveDeadlineAt`),
 *   honors `examPaperPersonalEnd` so extended attempts never leak `testHints` before `effectiveDeadlineAt`
 *   (neither before nor past `tdoc.endAt`).
 * - Once `tdoc.endAt` elapses, requires `afterDeadlineOpen === true` unless a personal timed deadline
 *   already expired strictly before `tdoc.endAt`.
 */
export function isLegacyHintsReleased(
    tdoc: LegacyHintsDoc | undefined,
    immediateVerdict: boolean,
    contestIsDone: boolean,
    status?: LegacyHintsStatus | null,
    options?: { now?: Date; afterDeadlineOpen?: boolean },
): boolean {
    if (!tdoc || tdoc.setConfig || immediateVerdict) return true;
    const nowMs = (options?.now ?? new Date()).getTime();
    const hasPersonalExamClock = tdoc.rule === 'exam'
        && (status?.startAt instanceof Date || status?.effectiveDeadlineAt instanceof Date);
    if (hasPersonalExamClock && tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime())) {
        const personalEnd = examPaperPersonalEnd(
            tdoc as Parameters<typeof examPaperPersonalEnd>[0],
            status as Parameters<typeof examPaperPersonalEnd>[1],
        );
        if (nowMs < personalEnd.getTime()) return false;
        if (!contestIsDone) return false;
        if (options?.afterDeadlineOpen !== undefined && nowMs >= tdoc.endAt.getTime()) {
            if (personalEnd.getTime() < tdoc.endAt.getTime()) return true;
            return options.afterDeadlineOpen;
        }
        return true;
    }
    if (!contestIsDone) return false;
    if (
        options?.afterDeadlineOpen !== undefined
        && tdoc.endAt instanceof Date
        && nowMs >= tdoc.endAt.getTime()
    ) {
        if (typeof tdoc.duration === 'number' && tdoc.duration > 0 && status?.startAt instanceof Date) {
            const personalEnd = status.startAt.getTime() + tdoc.duration * 3_600_000;
            if (personalEnd < tdoc.endAt.getTime()) return true;
        }
        return options.afterDeadlineOpen;
    }
    return true;
}
