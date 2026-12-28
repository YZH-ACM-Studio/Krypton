import type { LegacyContestRule } from './set-config';

export interface LegacyRoundEvidence {
    rule: LegacyContestRule;
    beginAt: Date;
    endAt: Date;
    now: Date;
    startAt?: Date;
    finalizedAt?: Date;
    attemptsUsed?: number;
    personalLimitHours: number | null;
    hasOfficialFacts: boolean;
    hasIssuedPaper?: boolean;
    hasJournalFloor: boolean;
}

export interface ProvenLegacyRound {
    roundNo: number;
    missingRounds: number;
    startedAt: Date;
    startedAtSource: 'status.startAt' | 'contest.beginAt';
    closedAt: Date | null;
    state: 'open' | 'closed';
}

function validDate(value: unknown): value is Date {
    return value instanceof Date && Number.isFinite(value.getTime());
}

function date(value: unknown, field: string): Date {
    if (!validDate(value)) throw new TypeError(`set_migrate_invalid_${field}`);
    return value;
}

type LegacyOpeningEvidence = Omit<LegacyRoundEvidence, 'beginAt' | 'attemptsUsed' | 'hasJournalFloor'>;

/** The roster needs only evidence of opening and the deadline. Prove the precise attempt separately. */
export function legacyRoundOpening(input: LegacyOpeningEvidence): Pick<ProvenLegacyRound, 'closedAt' | 'state'> | null {
    if (validDate(input.finalizedAt)) return { closedAt: input.finalizedAt, state: 'closed' };
    const { startAt, personalLimitHours } = input;
    const clockStarted = (input.rule === 'exam' || personalLimitHours !== null) && validDate(startAt);
    if (!clockStarted && !input.hasIssuedPaper && !input.hasOfficialFacts) return null;
    const deadline = clockStarted && personalLimitHours !== null
        ? new Date(Math.min(input.endAt.getTime(), startAt.getTime() + personalLimitHours * 3_600_000))
        : input.endAt;
    const closedAt = input.now >= deadline ? deadline : null;
    return { closedAt, state: closedAt ? 'closed' : 'open' };
}

/** A retained current attempt keeps its original ordinal; erased attempts never become empty rounds. */
export function proveLegacyRound(input: LegacyRoundEvidence): ProvenLegacyRound | null {
    const beginAt = date(input.beginAt, 'beginAt');
    const endAt = date(input.endAt, 'endAt');
    date(input.now, 'now');
    if (beginAt >= endAt) throw new TypeError('set_migrate_invalid_window');
    if (input.startAt !== undefined) date(input.startAt, 'startAt');
    if (input.finalizedAt !== undefined) date(input.finalizedAt, 'finalizedAt');
    if (input.attemptsUsed !== undefined && (!Number.isSafeInteger(input.attemptsUsed) || input.attemptsUsed < 0)) {
        throw new TypeError('set_migrate_invalid_attemptsUsed');
    }
    const used = input.attemptsUsed ?? (input.finalizedAt ? 1 : 0);
    // A paper and its start are written together. Older untimed visits only wrote startAt.
    if (input.hasIssuedPaper && !input.startAt) throw new TypeError('set_migrate_issued_start_missing');
    const opening = legacyRoundOpening(input);
    if (!opening) {
        if (used) throw new TypeError('set_migrate_current_attempt_missing');
        return null;
    }
    if (input.rule === 'exam' && !input.startAt) throw new TypeError('set_migrate_exam_start_missing');
    if (!input.startAt && input.personalLimitHours !== null) throw new TypeError('set_migrate_timed_start_missing');
    if (input.rule !== 'exam' && used > 1) throw new TypeError('set_migrate_nonexam_attempts_ambiguous');
    if (input.finalizedAt && used < 1) throw new TypeError('set_migrate_finalize_count_conflict');
    const roundNo = input.rule === 'exam' ? used + (input.finalizedAt ? 0 : 1) : 1;
    if (roundNo > 1 && !input.hasJournalFloor) throw new TypeError('set_migrate_exam_floor_missing');
    const personalStart = input.rule === 'exam' || input.personalLimitHours !== null || input.hasIssuedPaper;
    const startedAt = personalStart && input.startAt ? input.startAt : beginAt;
    // A later schedule edit cannot erase the recorded opening of an issued untimed paper.
    const issuedUntimed = input.hasIssuedPaper && input.rule !== 'exam' && input.rule !== 'acm' && input.personalLimitHours === null;
    if ((startedAt < beginAt && !issuedUntimed) || startedAt >= endAt || startedAt > input.now) {
        throw new TypeError('set_migrate_start_outside_window');
    }
    if (input.finalizedAt && (input.finalizedAt < startedAt || input.finalizedAt > input.now)) {
        throw new TypeError('set_migrate_finalize_outside_window');
    }
    return {
        roundNo,
        missingRounds: roundNo - 1,
        startedAt,
        startedAtSource: personalStart && input.startAt ? 'status.startAt' : 'contest.beginAt',
        ...opening,
    };
}
