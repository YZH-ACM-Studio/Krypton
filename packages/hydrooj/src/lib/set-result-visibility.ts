import {
    feedbackOpen,
    feedbackSideForProblem,
    formalSetEnd,
    resolveRoundCloseReason,
    roundEffectiveEnd,
    type RoundCloseReason,
    type SetProblemFact,
    type SetSettings,
} from '@hydrooj/common';

export interface SetResultVisibility {
    score: boolean;
    verdict: boolean;
    details: boolean;
}

/** Pure check for whether a configured round grants active formal answering (or pending supplement) at `now`. */
export function isRoundActiveAt(
    settings: SetSettings,
    formalEnd: Date,
    round: {
        state: 'open' | 'closed';
        startedAt: Date;
        effectiveDeadlineAt?: Date;
        supplementPids?: readonly number[];
        closeReason?: RoundCloseReason | null;
        legacy?: { scoreLocked?: boolean };
    } | null | undefined,
    now = new Date(),
): boolean {
    if (!round) return false;
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError('exam_control_time_invalid');
    const deadline = roundEffectiveEnd(settings, formalEnd, round);
    if (now.getTime() >= deadline.getTime()) return false;
    if (round.state === 'open') return true;
    if (round.legacy?.scoreLocked) return false;
    const hasPendingSupplement = Array.isArray(round.supplementPids) && round.supplementPids.length > 0;
    return hasPendingSupplement && resolveRoundCloseReason(round.closeReason) === 'student_hand_in';
}

/** Each result is gated by its own round, never by another completed attempt. */
export function getSetResultVisibility(
    settings: SetSettings,
    fact: SetProblemFact,
    clock: { now: Date; endAt: Date; roundClosedAt: Date | null; afterDeadlineOpen?: boolean },
): SetResultVisibility {
    const code = feedbackSideForProblem(settings, fact) === 'code';
    const feedback = code ? settings.feedback.code : settings.feedback.objective;
    const endAt = formalSetEnd(settings.late, clock.endAt);
    const deadlineOpen = clock.afterDeadlineOpen ?? (clock.now.getTime() >= endAt.getTime());
    if (code && settings.feedback.code.afterDeadline === 'full' && deadlineOpen && clock.now.getTime() >= endAt.getTime()) {
        return { score: true, verdict: true, details: !settings.experience?.hideTestCases };
    }
    const open = feedbackOpen(feedback.when, settings.feedback.gradesReleased, clock.now, clock.roundClosedAt, endAt, clock.afterDeadlineOpen);
    if (!open || feedback.reveal === 'none') return { score: false, verdict: false, details: false };
    return {
        score: feedback.reveal === 'full' || feedback.reveal === 'score',
        verdict: feedback.reveal === 'full' || feedback.reveal === 'verdict',
        details: feedback.reveal === 'full' && (!fact.judged || !settings.experience?.hideTestCases),
    };
}
