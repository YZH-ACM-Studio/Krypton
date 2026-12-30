import { resolveRoundCloseReason, roundEffectiveEnd, type SetSettings } from '@hydrooj/common';
import type { RoundDoc } from '../model/set-round';

/** Active supplement-only answering gate (Q34 / A65 / A67): strictly voluntary student hand-in before deadline with pending supplementPids. */
export function isActiveSupplementRound(
    round: Pick<RoundDoc, 'state' | 'closeReason' | 'supplementPids' | 'startedAt' | 'effectiveDeadlineAt' | 'legacy'>,
    settings: SetSettings,
    finalEnd: Date,
    now: Date,
): boolean {
    if (round.state !== 'closed' || round.legacy?.scoreLocked) return false;
    if (resolveRoundCloseReason(round.closeReason) !== 'student_hand_in') return false;
    if (!Array.isArray(round.supplementPids) || round.supplementPids.length === 0) return false;
    const deadline = roundEffectiveEnd(settings, finalEnd, round);
    return now.getTime() < deadline.getTime();
}
