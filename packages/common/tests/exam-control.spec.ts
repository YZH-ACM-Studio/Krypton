import { expect } from 'chai';
import { describe, it } from 'node:test';
import { createDraftConfig, parseSetConfig, type SetFeedback } from '../set-config';
import { selectRound, type StoredRound } from '../set-round';
import * as commonIndex from '../index';
import {
    AUTO_SAVE_WINDOW_MS,
    buildRoundTimeSnapshot,
    canAcceptStudentWrite,
    canReopenOrUndoRound,
    classifyRoundIntent,
    computeBaseRoundDeadline,
    computeExtendedDeadline,
    contestBufferEndAt,
    DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES,
    DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES,
    deriveFeedbackOpenedFacts,
    DISCONNECT_READONLY_MS,
    effectivePostExamBufferMinutes,
    effectivePostExamBufferMs,
    effectiveRoundDeadline,
    emptyFeedbackOpenedFacts,
    evaluateContestAfterDeadline,
    EXAM_CONTROL_ACTIONS,
    EXAM_CONTROL_TEXT,
    examControlMessage,
    findLatestOpenedRound,
    isContestAfterDeadlineOpen,
    isDisconnectReadOnly,
    isParticipantBlockingAfterDeadline,
    isStudentBrowserUnlocked,
    mergeFeedbackOpenedFacts,
    NO_NETWORK_WAIT,
    parseRoundCloseReason,
    resolveAutoSaveAction,
    resolveNetworkWaitState,
    resolveRoundCloseReason,
    ROUND_CLOSE_REASONS,
    studentBrowserUnlockAt,
    validateReducedDeadline,
    type FeedbackOpenedFacts,
    type ParticipantAfterDeadlineFact,
    type RoundSummaryForReopen,
} from '../exam-control';

const t = (iso: string) => new Date(iso);
const plusMs = (base: Date, deltaMs: number) => new Date(base.getTime() + deltaMs);

function baseFeedback(overrides: Partial<SetFeedback> = {}): SetFeedback {
    return {
        objective: { when: 'after_deadline', reveal: 'full' },
        code: { when: 'immediate', reveal: 'full', afterDeadline: 'same' },
        programFillChannel: 'code',
        gradesReleased: false,
        ...overrides,
    };
}

describe('exam-control constants, close reasons, and messages', () => {
    it('defines canonical close reasons, control actions, and Chinese messages', () => {
        expect(ROUND_CLOSE_REASONS).to.deep.equal([
            'timeout',
            'student_hand_in',
            'admin_force_hand_in',
            'legacy_unknown',
        ]);
        expect(EXAM_CONTROL_ACTIONS).to.deep.equal([
            'pause',
            'resume',
            'extend_deadline',
            'reduce_deadline',
            'reopen_timeout_round',
            'undo_hand_in',
        ]);
        expect(DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES).to.equal(30);
        expect(DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES).to.equal(0);
        expect(DISCONNECT_READONLY_MS).to.equal(15_000);
        expect(AUTO_SAVE_WINDOW_MS).to.equal(30_000);
        for (const [code, text] of Object.entries(EXAM_CONTROL_TEXT)) {
            expect(text.zh).to.be.a('string').and.not.equal('');
            expect(examControlMessage(code)).to.equal(text.zh);
        }
        expect(() => examControlMessage('non_existent_code')).to.throw(TypeError);
    });

    it('converges missing close reasons to legacy_unknown and rejects illegal explicit values', () => {
        expect(resolveRoundCloseReason(undefined)).to.equal('legacy_unknown');
        expect(resolveRoundCloseReason(null)).to.equal('legacy_unknown');
        expect(resolveRoundCloseReason('legacy_unknown')).to.equal('legacy_unknown');
        expect(resolveRoundCloseReason('timeout')).to.equal('timeout');
        expect(resolveRoundCloseReason('student_hand_in')).to.equal('student_hand_in');
        expect(resolveRoundCloseReason('admin_force_hand_in')).to.equal('admin_force_hand_in');
        expect(() => resolveRoundCloseReason('manual_unknown')).to.throw(TypeError, 'exam_control_close_reason_invalid');
        expect(() => resolveRoundCloseReason(123)).to.throw(TypeError, 'exam_control_close_reason_invalid');
        expect(parseRoundCloseReason('timeout')).to.equal('timeout');
        expect(() => parseRoundCloseReason(undefined)).to.throw(TypeError, 'exam_control_close_reason_invalid');
    });
});

describe('exam-control post-exam buffer and browser unlock (Q6, Q14, Q15, Q16, A06, A18, A19)', () => {
    it('uses clientLoginBlockAfterMinutes ?? 30 for client exams (preserving explicit 0) and postExamBufferMinutes ?? 0 for web exams', () => {
        expect(effectivePostExamBufferMinutes({ entryMode: 'client_required' })).to.equal(30);
        expect(effectivePostExamBufferMinutes({ entryMode: 'client_required', clientLoginBlockAfterMinutes: null })).to.equal(30);
        expect(effectivePostExamBufferMinutes({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 0 })).to.equal(0);
        expect(effectivePostExamBufferMinutes({
            entryMode: 'client_required',
            clientLoginBlockAfterMinutes: 10,
            postExamBufferMinutes: 99,
        })).to.equal(10);
        expect(effectivePostExamBufferMs({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 10 })).to.equal(600_000);

        expect(effectivePostExamBufferMinutes({})).to.equal(0);
        expect(effectivePostExamBufferMinutes({ entryMode: 'web', postExamBufferMinutes: null })).to.equal(0);
        expect(effectivePostExamBufferMinutes({
            entryMode: 'web',
            postExamBufferMinutes: 5,
            clientLoginBlockAfterMinutes: 30,
        })).to.equal(5);
        expect(effectivePostExamBufferMs({ entryMode: 'web', postExamBufferMinutes: 5 })).to.equal(300_000);

        expect(() => effectivePostExamBufferMinutes({ entryMode: 'client_required', clientLoginBlockAfterMinutes: -1 }))
            .to.throw(TypeError, 'exam_control_buffer_invalid');
        expect(() => effectivePostExamBufferMinutes({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 1.5 }))
            .to.throw(TypeError, 'exam_control_buffer_invalid');
        expect(() => effectivePostExamBufferMinutes({ entryMode: 'web', postExamBufferMinutes: -5 }))
            .to.throw(TypeError, 'exam_control_buffer_invalid');
        expect(() => effectivePostExamBufferMinutes({ entryMode: 'web', postExamBufferMinutes: '5' }))
            .to.throw(TypeError, 'exam_control_buffer_invalid');
    });

    it('A06 / A19: computes per-student browser unlock D + B for client exams with ±1ms precision and null for web exams', () => {
        const T = t('2026-12-28T10:00:00.000Z');
        const extendedD = t('2026-12-28T10:20:00.000Z');
        const clientCfg = { entryMode: 'client_required', clientLoginBlockAfterMinutes: 10 };

        // A06: other students unlock at 10:10, extended student A unlocks at 10:30
        const otherUnlock = studentBrowserUnlockAt({ contestEndAt: T, effectiveDeadline: T, bufferConfig: clientCfg });
        const extendedUnlock = studentBrowserUnlockAt({ contestEndAt: T, effectiveDeadline: extendedD, bufferConfig: clientCfg });
        expect(otherUnlock?.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        expect(extendedUnlock?.toISOString()).to.equal('2026-12-28T10:30:00.000Z');

        // ±1ms boundary on other student (10:10) and extended student (10:30)
        expect(isStudentBrowserUnlocked(plusMs(otherUnlock!, -1), { contestEndAt: T, effectiveDeadline: T, bufferConfig: clientCfg })).to.equal(false);
        expect(isStudentBrowserUnlocked(otherUnlock!, { contestEndAt: T, effectiveDeadline: T, bufferConfig: clientCfg })).to.equal(true);
        expect(isStudentBrowserUnlocked(plusMs(otherUnlock!, 1), { contestEndAt: T, effectiveDeadline: T, bufferConfig: clientCfg })).to.equal(true);

        expect(isStudentBrowserUnlocked(plusMs(extendedUnlock!, -1), { contestEndAt: T, effectiveDeadline: extendedD, bufferConfig: clientCfg })).to.equal(false);
        expect(isStudentBrowserUnlocked(extendedUnlock!, { contestEndAt: T, effectiveDeadline: extendedD, bufferConfig: clientCfg })).to.equal(true);

        // Unextended student with shorter personal limit keeps T + B (never unlocks before room finishes)
        const shortD = t('2026-12-28T09:00:00.000Z');
        expect(studentBrowserUnlockAt({ contestEndAt: T, effectiveDeadline: shortD, bufferConfig: clientCfg })?.toISOString())
            .to.equal('2026-12-28T10:10:00.000Z');

        // Explicit 0 block minutes unlocks at exact D
        expect(studentBrowserUnlockAt({
            effectiveDeadline: extendedD,
            bufferConfig: { entryMode: 'client_required', clientLoginBlockAfterMinutes: 0 },
        })?.toISOString()).to.equal('2026-12-28T10:20:00.000Z');

        // Web exam does not lock normal browsers
        const webCfg = { entryMode: 'web', postExamBufferMinutes: 10 };
        expect(studentBrowserUnlockAt({ contestEndAt: T, effectiveDeadline: extendedD, bufferConfig: webCfg })).to.equal(null);
        expect(isStudentBrowserUnlocked(t('2026-12-28T09:00:00.000Z'), { contestEndAt: T, effectiveDeadline: extendedD, bufferConfig: webCfg })).to.equal(true);
    });
});

describe('exam-control base, effective, extended, and reduced deadlines (Q2, Q3, Q21, Q22, A02, A03, A30-A35)', () => {
    it('computes D0 = min(startedAt + personalLimitMs, T) and enforces D >= D0', () => {
        const T = t('2026-12-28T10:30:00.000Z');
        const startedAt = t('2026-12-28T09:00:00.000Z');

        // A30: 1h personal limit -> D0 = 10:00
        const d0 = computeBaseRoundDeadline({ contestEndAt: T, startedAt, personalLimitMs: 3_600_000 });
        expect(d0.toISOString()).to.equal('2026-12-28T10:00:00.000Z');

        // Clamped to T when startedAt + limit exceeds T
        const lateStart = t('2026-12-28T10:00:00.000Z');
        expect(computeBaseRoundDeadline({ contestEndAt: T, startedAt: lateStart, personalLimitMs: 3_600_000 }).toISOString())
            .to.equal('2026-12-28T10:30:00.000Z');

        // No personal limit -> T
        expect(computeBaseRoundDeadline({ contestEndAt: T, startedAt, personalLimitMs: null }).toISOString())
            .to.equal('2026-12-28T10:30:00.000Z');

        // effectiveRoundDeadline enforces D >= D0
        expect(effectiveRoundDeadline(d0, null).toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(effectiveRoundDeadline(d0, t('2026-12-28T10:20:00.000Z')).toISOString()).to.equal('2026-12-28T10:20:00.000Z');
        expect(effectiveRoundDeadline(d0, t('2026-12-28T09:50:00.000Z')).toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(() => effectiveRoundDeadline(d0, new Date('invalid'))).to.throw(TypeError, 'exam_control_time_invalid');
    });

    it('A03 / A30 / A31 / A32: computes max(D, now) + m with ±1ms precision and idempotent retry', () => {
        const D = t('2026-12-28T10:00:00.000Z');

        // A03: 09:50 extend 20m -> 10:20
        const a03 = computeExtendedDeadline({ currentDeadline: D, now: t('2026-12-28T09:50:00.000Z'), extendMinutes: 20 });
        expect('deadline' in a03 && a03.deadline.toISOString()).to.equal('2026-12-28T10:20:00.000Z');

        // A30: stack 10m at 09:50 (-> 10:10), then 5m at 10:05 (-> 10:15)
        const first = computeExtendedDeadline({ currentDeadline: D, now: t('2026-12-28T09:50:00.000Z'), extendMinutes: 10 });
        expect('deadline' in first && first.deadline.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        if (!('deadline' in first)) return;
        const second = computeExtendedDeadline({ currentDeadline: first.deadline, now: t('2026-12-28T10:05:00.000Z'), extendMinutes: 5 });
        expect('deadline' in second && second.deadline.toISOString()).to.equal('2026-12-28T10:15:00.000Z');

        // ±1ms around D for max(D, now) + 10m
        const beforeD = computeExtendedDeadline({ currentDeadline: D, now: plusMs(D, -1), extendMinutes: 10 });
        const atD = computeExtendedDeadline({ currentDeadline: D, now: D, extendMinutes: 10 });
        const afterD = computeExtendedDeadline({ currentDeadline: D, now: plusMs(D, 1), extendMinutes: 10 });
        expect('deadline' in beforeD && beforeD.deadline.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        expect('deadline' in atD && atD.deadline.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        expect('deadline' in afterD && afterD.deadline.toISOString()).to.equal('2026-12-28T10:10:00.001Z');

        // A31: timed out at 10:00, confirmed at 10:03 with +10m -> 10:13; retry at 10:04 -> still 10:13
        const opAppliedAt = t('2026-12-28T10:03:00.000Z');
        const a31 = computeExtendedDeadline({
            currentDeadline: D,
            now: opAppliedAt,
            extendMinutes: 10,
            operationId: 'ext-op-1',
            targetRoundNo: 1,
        });
        expect(a31.ok).to.equal(true);
        if (!('deadline' in a31)) return;
        expect(a31.deadline.toISOString()).to.equal('2026-12-28T10:13:00.000Z');
        expect(a31.idempotentReplay).to.equal(false);

        const prior = {
            operationId: 'ext-op-1',
            extendMinutes: 10,
            targetRoundNo: 1,
            resultingDeadline: a31.deadline,
            appliedAt: opAppliedAt,
        };
        const replay = computeExtendedDeadline({
            currentDeadline: a31.deadline,
            now: t('2026-12-28T10:04:00.000Z'),
            extendMinutes: 10,
            operationId: 'ext-op-1',
            targetRoundNo: 1,
            priorOperation: prior,
        });
        expect(replay.ok).to.equal(true);
        if (!('deadline' in replay)) return;
        expect(replay.deadline.toISOString()).to.equal('2026-12-28T10:13:00.000Z');
        expect(replay.idempotentReplay).to.equal(true);

        // Same operationId with different parameters must be rejected (including omitted vs specified targetRoundNo)
        const conflict = computeExtendedDeadline({
            currentDeadline: a31.deadline,
            now: t('2026-12-28T10:04:00.000Z'),
            extendMinutes: 15,
            operationId: 'ext-op-1',
            targetRoundNo: 1,
            priorOperation: prior,
        });
        expect(conflict.ok).to.equal(false);
        if ('code' in conflict) expect(conflict.code).to.equal('exam_control_operation_conflict');

        const omittedRoundConflict = computeExtendedDeadline({
            currentDeadline: a31.deadline,
            now: t('2026-12-28T10:04:00.000Z'),
            extendMinutes: 10,
            operationId: 'ext-op-1',
            priorOperation: prior,
        });
        expect(omittedRoundConflict.ok).to.equal(false);
        if ('code' in omittedRoundConflict) expect(omittedRoundConflict.code).to.equal('exam_control_operation_conflict');

        const addedRoundConflict = computeExtendedDeadline({
            currentDeadline: a31.deadline,
            now: t('2026-12-28T10:04:00.000Z'),
            extendMinutes: 10,
            operationId: 'ext-op-1',
            targetRoundNo: 1,
            priorOperation: { ...prior, targetRoundNo: undefined },
        });
        expect(addedRoundConflict.ok).to.equal(false);
        if ('code' in addedRoundConflict) expect(addedRoundConflict.code).to.equal('exam_control_operation_conflict');

        // A32: buffer 15m, timed out at 10:00, extended +10m at 10:12 -> 10:22
        const a32 = computeExtendedDeadline({
            currentDeadline: D,
            now: t('2026-12-28T10:12:00.000Z'),
            extendMinutes: 10,
        });
        expect('deadline' in a32 && a32.deadline.toISOString()).to.equal('2026-12-28T10:22:00.000Z');

        // Non-positive or non-integer minutes rejected
        const zero = computeExtendedDeadline({ currentDeadline: D, now: D, extendMinutes: 0 });
        expect(zero.ok).to.equal(false);
        if ('code' in zero) expect(zero.code).to.equal('exam_control_extend_minutes_invalid');
        const frac = computeExtendedDeadline({ currentDeadline: D, now: D, extendMinutes: 2.5 });
        expect(frac.ok).to.equal(false);
    });

    it('A33 / A34 / A35: validates D0 <= target < D and target > now at ±1ms boundaries', () => {
        const d0 = t('2026-12-28T10:00:00.000Z');
        const d = t('2026-12-28T11:40:00.000Z');

        // A33: at 09:55, target = D0 (10:00) allowed; target = D0 - 1ms rejected; target = D - 1ms allowed; target = D rejected
        const atBase = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: d0, now: t('2026-12-28T09:55:00.000Z') });
        expect('deadline' in atBase && atBase.deadline.toISOString()).to.equal('2026-12-28T10:00:00.000Z');

        const belowBase = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: plusMs(d0, -1), now: t('2026-12-28T09:55:00.000Z') });
        expect(belowBase.ok).to.equal(false);
        if ('code' in belowBase) expect(belowBase.code).to.equal('exam_control_reduce_before_base');

        const justBelowD = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: plusMs(d, -1), now: t('2026-12-28T09:55:00.000Z') });
        expect(justBelowD.ok).to.equal(true);

        const atD = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: d, now: t('2026-12-28T09:55:00.000Z') });
        expect(atD.ok).to.equal(false);
        if ('code' in atD) expect(atD.code).to.equal('exam_control_reduce_not_earlier');

        // A34: target = 10:10; now = 10:09:59.999 allowed, now = 10:10:00.000 rejected, now = 10:10:00.001 rejected
        const target = t('2026-12-28T10:10:00.000Z');
        expect(validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: target, now: plusMs(target, -1) }).ok).to.equal(true);

        const atNow = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: target, now: target });
        expect(atNow.ok).to.equal(false);
        if ('code' in atNow) expect(atNow.code).to.equal('exam_control_reduce_not_future');

        const pastNow = validateReducedDeadline({ baseDeadline: d0, currentDeadline: d, targetDeadline: target, now: plusMs(target, 1) });
        expect(pastNow.ok).to.equal(false);
        if ('code' in pastNow) expect(pastNow.code).to.equal('exam_control_reduce_not_future');

        // Closed or expired round cannot reduce
        const closedRound = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: d,
            targetDeadline: target,
            now: t('2026-12-28T10:02:00.000Z'),
            roundState: 'closed',
        });
        expect(closedRound.ok).to.equal(false);
        if ('code' in closedRound) expect(closedRound.code).to.equal('exam_control_round_not_open');

        // A35: at 10:02, reduce from 11:40 to 10:10 succeeds
        const a35 = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: d,
            targetDeadline: target,
            now: t('2026-12-28T10:02:00.000Z'),
            roundState: 'open',
        });
        expect('deadline' in a35 && a35.deadline.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
    });
});

describe('exam-control contest after-deadline open (Q4, Q5, Q12, Q14, Q16, Q34, A04-A07, A16, A18, A19, A27, A31, A35, X04)', () => {
    const T = t('2026-12-28T10:00:00.000Z');
    const webZero = { entryMode: 'web', postExamBufferMinutes: 0 };

    it('A04 / A05: waits until all extended students expire or hand in without remaining formal work', () => {
        const stuAOpen: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: t('2026-12-28T10:20:00.000Z') };
        const stuBOpen: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: t('2026-12-28T10:30:00.000Z') };

        // A04: A extended to 10:20; at 10:11:59.999 still open -> false; at 10:12 handed in -> true
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:11:59.999Z'), participants: [stuAOpen],
        })).to.equal(false);
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:12:00.000Z'),
            participants: [{ roundState: 'closed', effectiveDeadline: t('2026-12-28T10:20:00.000Z'), closeReason: 'student_hand_in' }],
        })).to.equal(true);

        // A04 expiry ±1ms
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:19:59.999Z'), participants: [stuAOpen],
        })).to.equal(false);
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:20:00.000Z'), participants: [stuAOpen],
        })).to.equal(true);

        // A05: A expires at 10:20, B still open until 10:30 -> still false at 10:20; B hands in at 10:24 -> true
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:20:00.000Z'), participants: [stuAOpen, stuBOpen],
        })).to.equal(false);
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T, bufferConfig: webZero, now: t('2026-12-28T10:24:00.000Z'),
            participants: [stuAOpen, { ...stuBOpen, roundState: 'closed', closeReason: 'student_hand_in' }],
        })).to.equal(true);
    });

    it('A06 / A07 / A18 / A19 / A31 / A35: evaluates max(T + B, active students) without shifting buffer on hand-in or extension', () => {
        const client10 = { entryMode: 'client_required', clientLoginBlockAfterMinutes: 10 };
        const bufEnd10 = contestBufferEndAt(T, client10);
        expect(bufEnd10.toISOString()).to.equal('2026-12-28T10:10:00.000Z');

        // A06: A extended to 10:20, B=10m -> blocked at 10:10 and 10:19:59.999, open at 10:20:00.000
        const stuA: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: t('2026-12-28T10:20:00.000Z') };
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:10:00.000Z'), participants: [stuA] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:19:59.999Z'), participants: [stuA] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:20:00.000Z'), participants: [stuA] })).to.equal(true);

        // A07: A hands in at 10:03 -> still blocked until T + B = 10:10 (never shortened to 10:03 or shifted to 10:13)
        const stuAClosed: ParticipantAfterDeadlineFact = { roundState: 'closed', effectiveDeadline: t('2026-12-28T10:20:00.000Z'), closeReason: 'student_hand_in' };
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:03:00.000Z'), participants: [stuAClosed] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:09:59.999Z'), participants: [stuAClosed] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:10:00.000Z'), participants: [stuAClosed] })).to.equal(true);

        // A18: web exam with 5m buffer -> 10:02 and 10:04:59.999 closed, 10:05:00.000 open
        const web5 = { entryMode: 'web', postExamBufferMinutes: 5 };
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:02:00.000Z'), participants: [] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:04:59.999Z'), participants: [] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:05:00.000Z'), participants: [] })).to.equal(true);

        // A19: client exam 10m lockout, nobody extended -> both open and unlock at exact 10:10:00.000
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:09:59.999Z'), participants: [] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client10, now: t('2026-12-28T10:10:00.000Z'), participants: [] })).to.equal(true);

        // A31: buffer 5m, A reopened to 10:13 -> blocked at 10:05 and 10:12:59.999, open at 10:13:00.000 (not 10:18)
        const aReopened: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: t('2026-12-28T10:13:00.000Z') };
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:05:00.000Z'), participants: [aReopened] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:12:59.999Z'), participants: [aReopened] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: web5, now: t('2026-12-28T10:13:00.000Z'), participants: [aReopened] })).to.equal(true);

        // A35: client 5m, A reduced from 11:40 to 10:10 -> open at 10:10:00.000, A browser unlocks at 10:15:00.000
        const client5 = { entryMode: 'client_required', clientLoginBlockAfterMinutes: 5 };
        const aReduced: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: t('2026-12-28T10:10:00.000Z') };
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client5, now: t('2026-12-28T10:09:59.999Z'), participants: [aReduced] })).to.equal(false);
        expect(isContestAfterDeadlineOpen({ contestEndAt: T, bufferConfig: client5, now: t('2026-12-28T10:10:00.000Z'), participants: [aReduced] })).to.equal(true);
        expect(studentBrowserUnlockAt({ contestEndAt: T, effectiveDeadline: aReduced.effectiveDeadline, bufferConfig: client5 })?.toISOString())
            .to.equal('2026-12-28T10:15:00.000Z');
    });

    it('keeps blocking when student is paused, disconnected, waiting network lock, or has active supplement (Q4, Q12, Q31, Q34)', () => {
        const now = t('2026-12-28T10:10:00.000Z');
        const extended = t('2026-12-28T10:20:00.000Z');

        const pausedStu: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: extended, paused: true };
        const disconnectedStu: ParticipantAfterDeadlineFact = { roundState: 'open', effectiveDeadline: extended, disconnected: true };
        const lockWaitStu: ParticipantAfterDeadlineFact = {
            roundState: 'open',
            effectiveDeadline: extended,
            networkWait: { waiting: true, reason: 'extend_lock_expired_pending', obscurePaper: true },
        };
        const supplementStu: ParticipantAfterDeadlineFact = {
            roundState: 'closed',
            effectiveDeadline: extended,
            closeReason: 'student_hand_in',
            hasPendingSupplement: true,
        };
        const forceHandInStu: ParticipantAfterDeadlineFact = {
            roundState: 'closed',
            effectiveDeadline: extended,
            closeReason: 'admin_force_hand_in',
            hasPendingSupplement: true,
        };
        const timedOutSuppStu: ParticipantAfterDeadlineFact = {
            roundState: 'closed',
            effectiveDeadline: extended,
            closeReason: 'timeout',
            hasPendingSupplement: true,
        };
        const legacyUnknownSuppStu: ParticipantAfterDeadlineFact = {
            roundState: 'closed',
            effectiveDeadline: extended,
            hasPendingSupplement: true,
        };

        expect(isParticipantBlockingAfterDeadline(pausedStu, now)).to.equal(true);
        expect(isParticipantBlockingAfterDeadline(disconnectedStu, now)).to.equal(true);
        expect(isParticipantBlockingAfterDeadline(lockWaitStu, now)).to.equal(true);
        expect(isParticipantBlockingAfterDeadline(supplementStu, now)).to.equal(true);
        expect(isParticipantBlockingAfterDeadline(forceHandInStu, now)).to.equal(false);
        expect(isParticipantBlockingAfterDeadline(timedOutSuppStu, now)).to.equal(false);
        expect(isParticipantBlockingAfterDeadline(legacyUnknownSuppStu, now)).to.equal(false);

        const evalBlocked = evaluateContestAfterDeadline({
            contestEndAt: T,
            bufferConfig: webZero,
            now,
            participants: [pausedStu, disconnectedStu, lockWaitStu, supplementStu, forceHandInStu, timedOutSuppStu, legacyUnknownSuppStu],
        });
        expect(evalBlocked.open).to.equal(false);
        expect(evalBlocked.blockingCount).to.equal(4);
        expect(evalBlocked.latestBlockingDeadline?.toISOString()).to.equal('2026-12-28T10:20:00.000Z');

        // At exact 10:20:00.000, supplement window and open windows expire
        expect(isParticipantBlockingAfterDeadline(supplementStu, extended)).to.equal(false);
        expect(isContestAfterDeadlineOpen({
            contestEndAt: T,
            bufferConfig: webZero,
            now: extended,
            participants: [pausedStu, disconnectedStu, lockWaitStu, supplementStu],
        })).to.equal(true);
    });
});

describe('exam-control reopen/undo eligibility and feedback facts (Q13, Q17-Q19, A16-A26, X04)', () => {
    const T = t('2026-12-28T10:00:00.000Z');

    it('A16 / A17: allows timeout reopen before global open and rejects if any of the 3 global items opened', () => {
        const timedOutRound: RoundSummaryForReopen = {
            roundNo: 1,
            state: 'closed',
            startedAt: t('2026-12-28T09:00:00.000Z'),
            closedAt: T,
            closeReason: 'timeout',
            effectiveDeadline: T,
        };

        // A16: nothing opened yet -> allowed with extension
        const a16 = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [timedOutRound],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: 10,
        });
        expect(a16.allowed).to.equal(true);
        if ('newDeadline' in a16) {
            expect(a16.requiresExtension).to.equal(true);
            expect(a16.newDeadline?.toISOString()).to.equal('2026-12-28T10:12:00.000Z');
        }

        // A17: afterDeadlineFeedbackOpened alone blocks reopen even when practice & answers are still closed
        const a17 = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [timedOutRound],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: { ...emptyFeedbackOpenedFacts(), afterDeadlineFeedbackOpened: true },
            extendMinutes: 10,
        });
        expect(a17.allowed).to.equal(false);
        if ('code' in a17) expect(a17.code).to.equal('exam_control_after_deadline_feedback_opened');

        // Free practice opened alone blocks
        const practiceBlocked = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [timedOutRound],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: { ...emptyFeedbackOpenedFacts(), freePracticeOpened: true },
            extendMinutes: 10,
        });
        expect(practiceBlocked.allowed).to.equal(false);
        if ('code' in practiceBlocked) expect(practiceBlocked.code).to.equal('exam_control_free_practice_opened');

        // Answers opened alone blocks
        const answersBlocked = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [timedOutRound],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: { ...emptyFeedbackOpenedFacts(), answersOpened: true },
            extendMinutes: 10,
        });
        expect(answersBlocked.allowed).to.equal(false);
        if ('code' in answersBlocked) expect(answersBlocked.code).to.equal('exam_control_answers_opened');
    });

    it('A20 / A21 / X04: allows undo of student_hand_in, forbids admin_force_hand_in and legacy_unknown', () => {
        const studentHandIn: RoundSummaryForReopen = {
            roundNo: 1,
            state: 'closed',
            startedAt: t('2026-12-28T09:00:00.000Z'),
            closedAt: t('2026-12-28T09:40:00.000Z'),
            closeReason: 'student_hand_in',
            effectiveDeadline: T,
        };

        // A20: student hand-in before deadline -> undo allowed without extension
        const a20 = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [studentHandIn],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
        });
        expect(a20.allowed).to.equal(true);
        if ('newDeadline' in a20) {
            expect(a20.requiresExtension).to.equal(false);
            expect(a20.newDeadline?.toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        }

        // Undo of expired student_hand_in requires legal extension (§3.2)
        const expiredUndoNoExt = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [studentHandIn],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: null,
        });
        expect(expiredUndoNoExt.allowed).to.equal(false);
        if ('code' in expiredUndoNoExt) expect(expiredUndoNoExt.code).to.equal('exam_control_extend_required');

        const expiredUndoWithExt = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [studentHandIn],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: 10,
        });
        expect(expiredUndoWithExt.allowed).to.equal(true);
        if ('newDeadline' in expiredUndoWithExt) {
            expect(expiredUndoWithExt.requiresExtension).to.equal(true);
            expect(expiredUndoWithExt.newDeadline?.toISOString()).to.equal('2026-12-28T10:12:00.000Z');
        }

        // A21: admin_force_hand_in cannot be undone or reopened by timeout path
        const forced: RoundSummaryForReopen = { ...studentHandIn, closeReason: 'admin_force_hand_in' };
        for (const action of ['undo_hand_in', 'reopen_timeout_round'] as const) {
            const res = canReopenOrUndoRound({
                action,
                targetRoundNo: 1,
                rounds: [forced],
                now: t('2026-12-28T09:42:00.000Z'),
                feedbackFacts: emptyFeedbackOpenedFacts(),
                extendMinutes: 10,
            });
            expect(res.allowed).to.equal(false);
            if ('code' in res) expect(res.code).to.equal('exam_control_force_hand_in_irreversible');
        }

        // X04: legacy_unknown / missing closeReason rejected on both paths
        for (const rawReason of [undefined, null, 'legacy_unknown'] as const) {
            const legacy: RoundSummaryForReopen = { ...studentHandIn, closeReason: rawReason };
            for (const action of ['undo_hand_in', 'reopen_timeout_round'] as const) {
                const res = canReopenOrUndoRound({
                    action,
                    targetRoundNo: 1,
                    rounds: [legacy],
                    now: t('2026-12-28T09:42:00.000Z'),
                    feedbackFacts: emptyFeedbackOpenedFacts(),
                    extendMinutes: 10,
                });
                expect(res.allowed).to.equal(false);
                if ('code' in res) expect(res.code).to.equal('exam_control_close_reason_unknown');
            }
        }
    });

    it('A22 / A23 / A24: distinguishes newly opened post-close feedback (including re-hidden latch) from during-round immediate feedback', () => {
        const closedAt = t('2026-12-28T09:40:00.000Z');
        const round: RoundSummaryForReopen = {
            roundNo: 1,
            state: 'closed',
            startedAt: t('2026-12-28T09:00:00.000Z'),
            closedAt,
            closeReason: 'student_hand_in',
            effectiveDeadline: T,
        };

        // A22: after_round objective score opens at closedAt even if unviewed, and stays blocked after teacher re-hides
        const a22Facts = deriveFeedbackOpenedFacts({
            feedback: baseFeedback({ objective: { when: 'after_round', reveal: 'score' } }),
            roundClosedAt: closedAt,
            now: t('2026-12-28T09:40:00.000Z'),
            contestAfterDeadlineOpen: false,
            freePracticeEnabled: false,
            answersPublished: false,
        });
        expect(a22Facts.objectiveNewFeedbackOpened).to.equal(true);
        const a22Res = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [round],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: a22Facts,
        });
        expect(a22Res.allowed).to.equal(false);
        if ('code' in a22Res) expect(a22Res.code).to.equal('exam_control_objective_feedback_opened');

        // Re-hiding objective feedback later still retains historical latch
        const reHiddenFacts = deriveFeedbackOpenedFacts({
            feedback: baseFeedback({ objective: { when: 'after_release', reveal: 'none' } }),
            roundClosedAt: closedAt,
            now: t('2026-12-28T09:42:00.000Z'),
            contestAfterDeadlineOpen: false,
            freePracticeEnabled: false,
            answersPublished: false,
            historical: a22Facts,
        });
        expect(reHiddenFacts.objectiveNewFeedbackOpened).to.equal(true);
        expect(canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [round],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: reHiddenFacts,
        }).allowed).to.equal(false);

        // A23: natural timeout before T, code feedback after_round opens full details -> blocks reopen
        const a23Facts = deriveFeedbackOpenedFacts({
            feedback: baseFeedback({ code: { when: 'after_round', reveal: 'full', afterDeadline: 'same' } }),
            roundClosedAt: closedAt,
            now: t('2026-12-28T09:41:00.000Z'),
            contestAfterDeadlineOpen: false,
            freePracticeEnabled: false,
            answersPublished: false,
        });
        expect(a23Facts.codeNewFeedbackOpened).to.equal(true);
        const a23Res = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [{ ...round, closeReason: 'timeout', effectiveDeadline: closedAt }],
            now: t('2026-12-28T09:41:00.000Z'),
            feedbackFacts: a23Facts,
            extendMinutes: 10,
        });
        expect(a23Res.allowed).to.equal(false);
        if ('code' in a23Res) expect(a23Res.code).to.equal('exam_control_code_feedback_opened');

        // A24: immediate code feedback during answering does NOT block undo when no new post-close feedback opened
        const a24Facts = deriveFeedbackOpenedFacts({
            feedback: baseFeedback({
                objective: { when: 'after_deadline', reveal: 'full' },
                code: { when: 'immediate', reveal: 'full', afterDeadline: 'same' },
            }),
            roundClosedAt: closedAt,
            now: t('2026-12-28T09:42:00.000Z'),
            contestAfterDeadlineOpen: false,
            freePracticeEnabled: false,
            answersPublished: false,
        });
        expect(a24Facts.hadImmediateCodeFeedback).to.equal(true);
        expect(a24Facts.codeNewFeedbackOpened).to.equal(false);
        expect(a24Facts.objectiveNewFeedbackOpened).to.equal(false);
        expect(canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [round],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: a24Facts,
        }).allowed).to.equal(true);

        // Monotone merge never clears previously opened facts
        const merged: FeedbackOpenedFacts = mergeFeedbackOpenedFacts(emptyFeedbackOpenedFacts(), { answersOpened: true });
        expect(merged.answersOpened).to.equal(true);
    });

    it('A25 / A26 / X04: permits reopening only the latest actually opened round even when an older round is the scoring round', () => {
        const round1: RoundSummaryForReopen = {
            roundNo: 1,
            state: 'closed',
            startedAt: t('2026-12-28T09:00:00.000Z'),
            closedAt: t('2026-12-28T09:20:00.000Z'),
            closeReason: 'student_hand_in',
            effectiveDeadline: T,
            isScoringRound: true,
        };
        const round2Open: RoundSummaryForReopen = {
            roundNo: 2,
            state: 'open',
            startedAt: t('2026-12-28T09:25:00.000Z'),
            closedAt: null,
            effectiveDeadline: T,
            isScoringRound: false,
        };

        // A25: round 2 opened while teacher had round 1 undo dialog open -> reject round 1
        expect(findLatestOpenedRound([round1, round2Open])?.roundNo).to.equal(2);
        const a25 = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [round1, round2Open],
            now: t('2026-12-28T09:26:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
        });
        expect(a25.allowed).to.equal(false);
        if ('code' in a25) expect(a25.code).to.equal('exam_control_not_latest_round');

        // A26: round 2 closed, round 1 has higher score and is scoring round -> round 1 forbidden, round 2 allowed
        const round2Closed: RoundSummaryForReopen = {
            ...round2Open,
            state: 'closed',
            closedAt: t('2026-12-28T09:40:00.000Z'),
            closeReason: 'student_hand_in',
        };
        const a26Old = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [round2Closed, round1],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
        });
        expect(a26Old.allowed).to.equal(false);
        if ('code' in a26Old) expect(a26Old.code).to.equal('exam_control_not_latest_round');

        const a26Latest = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 2,
            rounds: [round2Closed, round1],
            now: t('2026-12-28T09:42:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
        });
        expect(a26Latest.allowed).to.equal(true);
    });
});

describe('exam-control pause, disconnect, auto-save, network-wait, write acceptance, and time snapshots (Q1, Q2, Q10, Q12, Q28-Q31, Q34)', () => {
    const T = t('2026-12-28T10:00:00.000Z');

    it('Q31: enters read-only at exactly 15_000ms without OJ confirmation (14_999ms stays writable)', () => {
        const lastConfirmed = t('2026-12-28T09:30:00.000Z');
        expect(isDisconnectReadOnly(lastConfirmed, plusMs(lastConfirmed, 14_999))).to.equal(false);
        expect(isDisconnectReadOnly(lastConfirmed, plusMs(lastConfirmed, 15_000))).to.equal(true);
        expect(isDisconnectReadOnly(lastConfirmed, plusMs(lastConfirmed, 15_001))).to.equal(true);
        expect(isDisconnectReadOnly(null, T)).to.equal(false);
    });

    it('Q29: suppresses auto-save while paused, triggers immediately within 30s on resume, reschedules on extension', () => {
        // Paused at 09:59:30 -> suppress
        expect(resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: true,
            now: t('2026-12-28T09:59:30.000Z'),
            effectiveDeadline: T,
            hasPendingChanges: true,
        })).to.deep.equal({ action: 'suppress', reason: 'paused' });

        // Resumed at 09:59:50 (10s left <= 30s) -> trigger_now
        expect(resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: false,
            now: t('2026-12-28T09:59:50.000Z'),
            effectiveDeadline: T,
            hasPendingChanges: true,
        })).to.deep.equal({ action: 'trigger_now', remainingMs: 10_000 });

        // Boundary: 30_000ms left -> trigger_now; 30_001ms left -> schedule
        expect(resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: false,
            now: plusMs(T, -30_000),
            effectiveDeadline: T,
            hasPendingChanges: true,
        }).action).to.equal('trigger_now');
        const scheduled = resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: false,
            now: plusMs(T, -30_001),
            effectiveDeadline: T,
            hasPendingChanges: true,
        });
        expect(scheduled.action).to.equal('schedule');
        if (scheduled.action === 'schedule') {
            expect(scheduled.triggerAt.toISOString()).to.equal('2026-12-28T09:59:30.000Z');
        }

        // Extended to 10:10 -> rescheduled to 10:09:30
        const extended = resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: false,
            now: t('2026-12-28T09:59:50.000Z'),
            effectiveDeadline: t('2026-12-28T10:10:00.000Z'),
            hasPendingChanges: true,
        });
        expect(extended.action).to.equal('schedule');
        if (extended.action === 'schedule') {
            expect(extended.triggerAt.toISOString()).to.equal('2026-12-28T10:09:30.000Z');
        }

        // Expired -> none
        expect(resolveAutoSaveAction({
            autoSaveEnabled: true,
            paused: false,
            now: T,
            effectiveDeadline: T,
            hasPendingChanges: true,
        })).to.deep.equal({ action: 'none', reason: 'expired' });

        // Disabled -> none
        expect(resolveAutoSaveAction({
            autoSaveEnabled: false,
            paused: false,
            now: t('2026-12-28T09:59:50.000Z'),
            effectiveDeadline: T,
            hasPendingChanges: true,
        })).to.deep.equal({ action: 'none', reason: 'disabled' });
    });

    it('Q1 / Q2 / Q10 / Q12 / Q30 / Q34: enforces write acceptance priority, stale version rejection, and supplement locking', () => {
        const now = t('2026-12-28T09:50:00.000Z');

        // Already-accepted retry succeeds even if now paused (Q30)
        expect(canAcceptStudentWrite({
            roundState: 'open',
            now,
            effectiveDeadline: T,
            paused: true,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 3,
            expectedControlVersion: 2,
            alreadyAccepted: true,
        })).to.deep.equal({ accept: true, mode: 'idempotent_replay' });

        // Stale controlVersion rejected even after immediate resume (Q30 / A55)
        const stale = canAcceptStudentWrite({
            roundState: 'open',
            now,
            effectiveDeadline: T,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 3,
            expectedControlVersion: 1,
        });
        expect(stale.accept).to.equal(false);
        if ('code' in stale) expect(stale.code).to.equal('exam_control_stale_version');

        // Paused rejected, network wait rejected, deadline >= D rejected (Q1, Q2, Q10, Q12)
        const paused = canAcceptStudentWrite({
            roundState: 'open', now, effectiveDeadline: T, paused: true, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(paused.accept).to.equal(false);
        if ('code' in paused) expect(paused.code).to.equal('exam_control_paused');

        const waitState = resolveNetworkWaitState({
            networkLockActive: true,
            switchPendingConfirmation: false,
            confirmedLockUntil: T,
            effectiveDeadline: t('2026-12-28T10:20:00.000Z'),
            now: T,
        });
        expect(waitState.waiting).to.equal(true);
        expect(waitState.obscurePaper).to.equal(true);
        expect(waitState.reason).to.equal('extend_lock_expired_pending');

        const waitingWrite = canAcceptStudentWrite({
            roundState: 'open', now: T, effectiveDeadline: t('2026-12-28T10:20:00.000Z'), paused: false, networkWait: waitState,
            currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(waitingWrite.accept).to.equal(false);
        if ('code' in waitingWrite) expect(waitingWrite.code).to.equal('exam_control_network_wait');

        // Q34: supplement write on closed student_hand_in allows only supplement pids, rejects original pids and admin_force_hand_in
        expect(canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'student_hand_in',
            now,
            effectiveDeadline: T,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 1,
            expectedControlVersion: 1,
            supplementPids: [901],
            targetPid: 901,
        })).to.deep.equal({ accept: true, mode: 'supplement_added' });

        const lockedOrig = canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'student_hand_in',
            now,
            effectiveDeadline: T,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 1,
            expectedControlVersion: 1,
            supplementPids: [901],
            targetPid: 101,
        });
        expect(lockedOrig.accept).to.equal(false);
        if ('code' in lockedOrig) expect(lockedOrig.code).to.equal('exam_control_original_problem_locked');

        const forcedSupp = canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'admin_force_hand_in',
            now,
            effectiveDeadline: T,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 1,
            expectedControlVersion: 1,
            supplementPids: [901],
            targetPid: 901,
        });
        expect(forcedSupp.accept).to.equal(false);
        if ('code' in forcedSupp) expect(forcedSupp.code).to.equal('exam_control_force_hand_in_irreversible');

        // Priority regression (#19): deadline_passed, round_closed, and force_hand_in take precedence over paused / networkWait
        const expiredWhilePaused = canAcceptStudentWrite({
            roundState: 'open', now: T, effectiveDeadline: T, paused: true, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(expiredWhilePaused.accept).to.equal(false);
        if ('code' in expiredWhilePaused) expect(expiredWhilePaused.code).to.equal('exam_control_deadline_passed');

        const expiredWhileWaiting = canAcceptStudentWrite({
            roundState: 'open', now: t('2026-12-28T10:20:00.000Z'), effectiveDeadline: t('2026-12-28T10:20:00.000Z'),
            paused: false, networkWait: waitState, currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(expiredWhileWaiting.accept).to.equal(false);
        if ('code' in expiredWhileWaiting) expect(expiredWhileWaiting.code).to.equal('exam_control_deadline_passed');

        const closedNoSuppPaused = canAcceptStudentWrite({
            roundState: 'closed', closeReason: 'student_hand_in', now, effectiveDeadline: T,
            paused: true, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(closedNoSuppPaused.accept).to.equal(false);
        if ('code' in closedNoSuppPaused) expect(closedNoSuppPaused.code).to.equal('exam_control_round_closed');

        const closedNoSuppWaiting = canAcceptStudentWrite({
            roundState: 'closed', closeReason: 'student_hand_in', now, effectiveDeadline: T,
            paused: false, networkWait: waitState, currentControlVersion: 2, expectedControlVersion: 2,
        });
        expect(closedNoSuppWaiting.accept).to.equal(false);
        if ('code' in closedNoSuppWaiting) expect(closedNoSuppWaiting.code).to.equal('exam_control_round_closed');

        const forcedSuppWhilePaused = canAcceptStudentWrite({
            roundState: 'closed', closeReason: 'admin_force_hand_in', now, effectiveDeadline: T,
            paused: true, networkWait: waitState, currentControlVersion: 2, expectedControlVersion: 2,
            supplementPids: [901], targetPid: 901,
        });
        expect(forcedSuppWhilePaused.accept).to.equal(false);
        if ('code' in forcedSuppWhilePaused) expect(forcedSuppWhilePaused.code).to.equal('exam_control_force_hand_in_irreversible');

        // Active eligible supplement window still enforces networkWait and paused
        const activeSuppPaused = canAcceptStudentWrite({
            roundState: 'closed', closeReason: 'student_hand_in', now, effectiveDeadline: T,
            paused: true, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2, expectedControlVersion: 2,
            supplementPids: [901], targetPid: 901,
        });
        expect(activeSuppPaused.accept).to.equal(false);
        if ('code' in activeSuppPaused) expect(activeSuppPaused.code).to.equal('exam_control_paused');

        // A67: timeout and legacy_unknown closed rounds MUST reject supplement writes with round_closed (even if paused/waiting)
        const timeoutSupp = canAcceptStudentWrite({
            roundState: 'closed', closeReason: 'timeout', now, effectiveDeadline: T,
            paused: false, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2, expectedControlVersion: 2,
            supplementPids: [901], targetPid: 901,
        });
        expect(timeoutSupp.accept).to.equal(false);
        if ('code' in timeoutSupp) expect(timeoutSupp.code).to.equal('exam_control_round_closed');

        const legacyUnknownSuppPaused = canAcceptStudentWrite({
            roundState: 'closed', now, effectiveDeadline: T,
            paused: true, networkWait: waitState, currentControlVersion: 2, expectedControlVersion: 2,
            supplementPids: [901], targetPid: 901,
        });
        expect(legacyUnknownSuppPaused.accept).to.equal(false);
        if ('code' in legacyUnknownSuppPaused) expect(legacyUnknownSuppPaused.code).to.equal('exam_control_round_closed');
    });

    it('builds deterministic RoundTimeSnapshot and classifies round intents', () => {
        const snapshot = buildRoundTimeSnapshot({
            serverNow: t('2026-12-28T09:50:00.000Z'),
            contestEndAt: T,
            bufferConfig: { entryMode: 'client_required', clientLoginBlockAfterMinutes: 10 },
            startedAt: t('2026-12-28T09:00:00.000Z'),
            personalLimitMs: null,
            overrideDeadline: t('2026-12-28T10:20:00.000Z'),
        });
        expect(snapshot.contestEndAt.toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(snapshot.contestBufferEndAt.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        expect(snapshot.baseDeadline?.toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(snapshot.effectiveDeadline?.toISOString()).to.equal('2026-12-28T10:20:00.000Z');
        expect(snapshot.browserUnlockAt?.toISOString()).to.equal('2026-12-28T10:30:00.000Z');
        expect(snapshot.remainingMs).to.equal(30 * 60_000);

        expect(classifyRoundIntent({ hasOpenRound: false, reopenRequested: false, hasSupplementWindow: false })).to.equal('open_new');
        expect(classifyRoundIntent({ hasOpenRound: true, reopenRequested: false, hasSupplementWindow: false })).to.equal('resume_current');
        expect(classifyRoundIntent({ hasOpenRound: false, reopenRequested: true, hasSupplementWindow: false })).to.equal('reopen_closed');
        expect(classifyRoundIntent({ hasOpenRound: false, reopenRequested: false, hasSupplementWindow: true })).to.equal('supplement_added');
    });

    it('A02 / Q2 / Q28: pause never auto-compensates deadline, and unstarted student resumed after T has no round to reopen', () => {
        const startedAt = t('2026-12-28T09:00:00.000Z');
        const webZero = { entryMode: 'web', postExamBufferMinutes: 0 };

        // A02: paused 09:30..09:40 -> deadline stays 10:00:00.000
        const duringPause = buildRoundTimeSnapshot({
            serverNow: t('2026-12-28T09:30:00.000Z'),
            contestEndAt: T,
            bufferConfig: webZero,
            startedAt,
            personalLimitMs: null,
        });
        const afterResume = buildRoundTimeSnapshot({
            serverNow: t('2026-12-28T09:40:00.000Z'),
            contestEndAt: T,
            bufferConfig: webZero,
            startedAt,
            personalLimitMs: null,
        });
        expect(duringPause.effectiveDeadline?.toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(afterResume.effectiveDeadline?.toISOString()).to.equal('2026-12-28T10:00:00.000Z');
        expect(afterResume.remainingMs).to.equal(20 * 60_000);

        // Write allowed at T - 1ms when unpaused, denied at exact T
        expect(canAcceptStudentWrite({
            roundState: 'open', now: plusMs(T, -1), effectiveDeadline: T, paused: false, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2,
        })).to.deep.equal({ accept: true, mode: 'resume_current' });
        const atDeadline = canAcceptStudentWrite({
            roundState: 'open', now: T, effectiveDeadline: T, paused: false, networkWait: NO_NETWORK_WAIT, currentControlVersion: 2,
        });
        expect(atDeadline.accept).to.equal(false);
        if ('code' in atDeadline) expect(atDeadline.code).to.equal('exam_control_deadline_passed');

        // Q28 / A49: unstarted student resumed after T has no round to reopen
        const noRound = canReopenOrUndoRound({
            action: 'reopen_timeout_round',
            targetRoundNo: 1,
            rounds: [],
            now: t('2026-12-28T10:02:00.000Z'),
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: 10,
        });
        expect(noRound.allowed).to.equal(false);
        if ('code' in noRound) expect(noRound.code).to.equal('exam_control_no_round_to_reopen');
    });

    it('X04: freezes ±1ms around D0, D, T, T+B across two extended students, reduction, scoring vs latest round, unknown legacy reason, and JSON restart round-trip', () => {
        const T0 = t('2026-12-28T10:00:00.000Z');
        const client5 = { entryMode: 'client_required', clientLoginBlockAfterMinutes: 5 };
        const bufEnd = contestBufferEndAt(T0, client5); // 10:05:00.000
        expect(bufEnd.toISOString()).to.equal('2026-12-28T10:05:00.000Z');

        // Student A extended to 10:20, hands in at 10:03; Student B extended to 11:40, reduced to 10:10 at 10:02
        const d0 = computeBaseRoundDeadline({ contestEndAt: T0, startedAt: t('2026-12-28T09:00:00.000Z'), personalLimitMs: null });
        const reduced = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: t('2026-12-28T11:40:00.000Z'),
            targetDeadline: t('2026-12-28T10:10:00.000Z'),
            now: t('2026-12-28T10:02:00.000Z'),
            roundState: 'open',
        });
        expect(reduced.ok).to.equal(true);
        if (!('deadline' in reduced)) return;

        // Serialize and hydrate persisted state (simulating server restart)
        const serialized = JSON.stringify({
            contestEndAt: T0.toISOString(),
            bufferConfig: client5,
            participants: [
                { roundState: 'closed', effectiveDeadline: '2026-12-28T10:20:00.000Z', closeReason: 'student_hand_in' },
                { roundState: 'open', effectiveDeadline: reduced.deadline.toISOString() },
            ],
        });
        const hydrated = JSON.parse(serialized) as {
            contestEndAt: string;
            bufferConfig: { entryMode: string; clientLoginBlockAfterMinutes: number };
            participants: Array<{ roundState: 'open' | 'closed'; effectiveDeadline: string; closeReason?: 'student_hand_in' }>;
        };
        const participants: ParticipantAfterDeadlineFact[] = hydrated.participants.map((p) => ({
            ...p,
            effectiveDeadline: new Date(p.effectiveDeadline),
        }));

        // ±1ms around T (10:00), T+B (10:05), and reduced D (10:10)
        for (const probe of [
            plusMs(T0, -1), T0, plusMs(T0, 1),
            plusMs(bufEnd, -1), bufEnd, plusMs(bufEnd, 1),
            plusMs(reduced.deadline, -1),
        ]) {
            expect(isContestAfterDeadlineOpen({
                contestEndAt: new Date(hydrated.contestEndAt),
                bufferConfig: hydrated.bufferConfig,
                now: probe,
                participants,
            })).to.equal(false);
        }
        expect(isContestAfterDeadlineOpen({
            contestEndAt: new Date(hydrated.contestEndAt),
            bufferConfig: hydrated.bufferConfig,
            now: reduced.deadline,
            participants,
        })).to.equal(true);
        expect(isContestAfterDeadlineOpen({
            contestEndAt: new Date(hydrated.contestEndAt),
            bufferConfig: hydrated.bufferConfig,
            now: plusMs(reduced.deadline, 1),
            participants,
        })).to.equal(true);

        // Undo hand-in ±1ms around D (expired requires extension, before D does not)
        const handInRound: RoundSummaryForReopen = {
            roundNo: 1,
            state: 'closed',
            startedAt: t('2026-12-28T09:00:00.000Z'),
            closedAt: t('2026-12-28T09:40:00.000Z'),
            closeReason: 'student_hand_in',
            effectiveDeadline: d0,
        };
        const beforeExpiry = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [handInRound],
            now: plusMs(d0, -1),
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: null,
        });
        expect(beforeExpiry.allowed).to.equal(true);
        const atExpiry = canReopenOrUndoRound({
            action: 'undo_hand_in',
            targetRoundNo: 1,
            rounds: [handInRound],
            now: d0,
            feedbackFacts: emptyFeedbackOpenedFacts(),
            extendMinutes: null,
        });
        expect(atExpiry.allowed).to.equal(false);
        if ('code' in atExpiry) expect(atExpiry.code).to.equal('exam_control_extend_required');

        // Scoring round (round 1, highest total) differs from latest opened round (round 2)
        const setSettings = parseSetConfig(createDraftConfig('exam')).settings;
        const storedRounds: StoredRound[] = [
            { roundNo: 1, state: 'closed', startedAt: t('2026-12-28T09:00:00.000Z'), closedAt: t('2026-12-28T09:20:00.000Z'), closeReason: 'student_hand_in', paperPids: [1], total: 95, passed: true },
            { roundNo: 2, state: 'closed', startedAt: t('2026-12-28T09:25:00.000Z'), closedAt: t('2026-12-28T09:40:00.000Z'), closeReason: 'student_hand_in', paperPids: [1], total: 60, passed: false },
        ];
        expect(selectRound(setSettings, storedRounds)?.roundNo).to.equal(1);
        expect(findLatestOpenedRound(storedRounds)?.roundNo).to.equal(2);

        // Index re-exports exam-control symbols
        expect(commonIndex.canReopenOrUndoRound).to.equal(canReopenOrUndoRound);
        expect(commonIndex.isContestAfterDeadlineOpen).to.equal(isContestAfterDeadlineOpen);
        expect(commonIndex.effectivePostExamBufferMinutes).to.equal(effectivePostExamBufferMinutes);
    });

    it('CORE-06(c): validateReducedDeadline permits active supplement_answering closed rounds and rejects non-supplement closed rounds', () => {
        const d0 = t('2026-12-28T10:00:00.000Z');
        const extended = t('2026-12-28T10:30:00.000Z');
        const target = t('2026-12-28T10:15:00.000Z');
        const now = t('2026-12-28T10:05:00.000Z');

        const deniedWithoutSupplement = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: extended,
            targetDeadline: target,
            now,
            roundState: 'closed',
        });
        expect(deniedWithoutSupplement.ok).to.equal(false);
        if ('code' in deniedWithoutSupplement) expect(deniedWithoutSupplement.code).to.equal('exam_control_round_not_open');

        const allowedSupplement = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: extended,
            targetDeadline: target,
            now,
            roundState: 'closed',
            hasActiveSupplement: true,
        });
        expect(allowedSupplement.ok).to.equal(true);
        if (allowedSupplement.ok) expect(allowedSupplement.deadline.getTime()).to.equal(target.getTime());

        const expiredSupplement = validateReducedDeadline({
            baseDeadline: d0,
            currentDeadline: extended,
            targetDeadline: target,
            now: extended,
            roundState: 'closed',
            hasActiveSupplement: true,
        });
        expect(expiredSupplement.ok).to.equal(false);
        if ('code' in expiredSupplement) expect(expiredSupplement.code).to.equal('exam_control_round_not_open');
    });
});
