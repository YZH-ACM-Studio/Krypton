import { expect } from 'chai';
import { describe, it } from 'node:test';
import { STATUS } from '../status';
import {
    comparePaperScores,
    drawnPaperRange,
    effectiveJudgeMax,
    paperAward,
    paperAwardForAttempt,
    paperMaximum,
    paperProblemMaximum,
    pointsForIssuedRound,
    scoreboardRoundMaximum,
    type SetPaperPoints,
    type SetProblemPoints,
} from '../set-points';
import { createDraftConfig, parseSetConfig, type SetSettings } from '../set-config';
import { drawSetPaperPids, setDrawCount, setDrawShortages, SetDrawShortageError, type SetDrawPool } from '../set-draw';
import type { ProblemKind } from '../problem-kind';
import {
    codeScoreBreakdown,
    codeScoreForProblem,
    feedbackOpen,
    planHandIn,
    planOfficialSave,
    planRoundStart,
    planRoundEntry,
    roundEffectiveEnd,
    roundPassed,
    roundPersonalEnd,
    roundTotal,
    selectRound,
    type CodeAttempt,
    type OfficialAnswer,
    type StoredRound,
} from '../set-round';

const begin = new Date('2026-11-10T00:00:00.000Z');
const end = new Date('2026-11-10T10:00:00.000Z');

function settings(overrides: Partial<SetSettings> = {}): SetSettings {
    const base = createDraftConfig('homework');
    return parseSetConfig({ ...base, settings: { ...base.settings, ...overrides } }).settings;
}

function closed(roundNo: number, total: number, passed = false): StoredRound {
    return {
        roundNo,
        state: 'closed',
        startedAt: begin,
        closedAt: new Date(begin.getTime() + 60_000),
        paperPids: [1, 2],
        total,
        passed,
    };
}

describe('paper points', () => {
    it('selects the higher absolute total before comparing rates and reuses only eligible questions within the new quota', () => {
        const policy = settings({ retake: { ...settings().retake, extra: 3 },
            draw: { enabled: true, redrawEachRound: false, allowRepeatAcrossRounds: true, quotas: { programming: 1 } } });
        const previous = { ...closed(1, 72), maxPoints: 90, paperPids: [1, 2] };
        const second = { ...closed(2, 75), maxPoints: 100 };
        expect(selectRound(policy, [previous, second])).to.equal(second);
        const kinds = new Map([[1, 'programming'], [2, 'programming'], [3, 'programming']] as const);
        const clock = { beginAt: begin, endAt: end, now: new Date(+begin + 120000) };
        for (const pool of [[1, 2, 3], [2, 3]]) {
            const next = planRoundStart(policy, clock, [previous], pool, kinds, () => 0);
            expect(next.action === 'open' && next.paperPids).to.deep.equal([pool[0]]);
            expect(previous.paperPids).to.deep.equal([1, 2]);
        }
    });

    it('uses the assigned maximum for partial credit and preserves old weights until edited', () => {
        const points: SetPaperPoints = { 1: { rawMax: 10, points: 20 }, 2: { rawMax: 100, points: 30 } };
        const attempt = { pid: 1, score: 5, recordId: 'a', acceptedAt: begin, status: STATUS.STATUS_WRONG_ANSWER };
        const answer = { pid: 2, rawScore: 60, acceptedAt: begin, status: STATUS.STATUS_MANUAL_GRADED };
        const score = (plan?: SetPaperPoints) => roundTotal(settings(), [1, 2], [answer], [attempt], new Map([[1, 20]]), new Set([1]), begin, plan);
        expect(paperProblemMaximum({ score: { 1: 20 } }, 1, 10)).to.equal(2);
        expect(score().problems[0].score).to.equal(1);
        expect(score(points).problems.map((p) => p.score)).to.deep.equal([10, 18]);
        expect(score(points).total).to.equal(28);
        points[1].excluded = true;
        expect(score(points).total).to.equal(18);
        expect(paperMaximum(points, [1, 2])).to.equal(30);
        expect(paperMaximum(points, [2])).to.equal(30);
    });

    it('rounds each question to hundredths before summing', () => {
        const points = Object.fromEntries([1, 2, 3].map((pid) => [pid, { points: 2.01, rawMax: 10 }]));
        const answers = [1, 2, 3].map((pid) => ({ pid, rawScore: 5, acceptedAt: begin }));
        const result = roundTotal(settings(), [1, 2, 3], answers, [], new Map(), new Set(), begin, points);
        expect(result.problems.map((p) => p.score)).to.deep.equal([1.01, 1.01, 1.01]);
        expect(result.total).to.equal(3.03);
    });

    it('keeps the precision of an old draw unaffected by a withdrawal and rounds newly issued papers', () => {
        const points: SetPaperPoints = { 1: { points: 33, rawMax: 100, fromLegacyWeight: true }, 2: { points: 20, rawMax: 100, excluded: true } };
        const score = (round: Pick<StoredRound, 'paperPids' | 'issuedWithPaperPoints'>) => roundTotal(settings(),
            round.paperPids, [{ pid: 1, rawScore: 12.5, acceptedAt: begin }], [], new Map([[1, 33]]), new Set(), begin, pointsForIssuedRound(points, round)).total;
        expect(score({ paperPids: [1] })).to.equal(4.125);
        expect(score({ paperPids: [1, 2] })).to.equal(4.13);
        expect(score({ paperPids: [1], issuedWithPaperPoints: true })).to.equal(4.13);
        expect(comparePaperScores({ score: 4.125, maxPoints: 33 }, { score: 4.13, maxPoints: 33.04 })).to.equal(0);
    });

    it('refuses to fabricate a smaller current-config denominator for locked legacy rounds with larger frozen scores', () => {
        const rawMax = (pid: number) => (pid === 1 ? 15 : 20);
        // Normal unlocked round returns current denominator (35)
        expect(scoreboardRoundMaximum({}, { paperPids: [1, 2], total: 100 }, rawMax)).to.equal(35);
        // Locked round with persisted maxPoints keeps persisted maxPoints
        expect(scoreboardRoundMaximum({}, {
            paperPids: [1, 2], total: 100, maxPoints: 200, legacy: { scoreLocked: true },
        }, rawMax)).to.equal(200);
        // Locked round without maxPoints whose frozen total exceeds current denominator hides denominator
        expect(scoreboardRoundMaximum({}, {
            paperPids: [1, 2], total: 200, detail: { 1: { score: 100 }, 2: { score: 100 } }, legacy: { scoreLocked: true },
        }, rawMax)).to.equal(undefined);
        // Locked round whose total fits (30 <= 35) but a single problem score exceeds its current max (30 > 15) also hides denominator
        expect(scoreboardRoundMaximum({}, {
            paperPids: [1, 2], total: 30, detail: { 1: { score: 30 } }, legacy: { scoreLocked: true },
        }, rawMax)).to.equal(undefined);
        // Locked round whose frozen scores fit within current scale keeps computed denominator
        expect(scoreboardRoundMaximum({}, {
            paperPids: [1, 2], total: 34, detail: { 1: { score: 14 }, 2: { score: 20 } }, legacy: { scoreLocked: true },
        }, rawMax)).to.equal(35);
    });
});

describe('random pools per paper', () => {
    const pools: SetDrawPool[] = [
        { id: 'a', name: '数组', kind: 'single', count: 2, pids: [2, 3, 4, 5, 6, 7] },
        { id: 'b', name: '循环', kind: 'single', count: 1, pids: [8, 9, 10] },
    ];
    const pids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const kinds = new Map<number, ProblemKind>(pids.map((pid) => [pid, 'single']));
    const draw = { enabled: true, quotas: null, pools, redrawEachRound: true, allowRepeatAcrossRounds: false };
    const policy = settings({ draw, retake: { ...settings().retake, extra: 2 } });
    const clock = { beginAt: begin, endAt: end, now: new Date(+begin + 120000) };
    const leaveOrder = (limit: number) => limit - 1;

    it('counts each fixed question and only the drawn fraction of each equal-score pool', () => {
        const items = pids.map((pid) => ({ kind: 'single' as const, pid, points: pid === 1 ? 4 : pid < 8 ? 3 : 5 }));
        expect(setDrawCount(draw, pids)).to.equal(4);
        expect(setDrawCount(draw, pids.slice(1))).to.equal(3);
        expect(drawnPaperRange(items, null, pools)).to.deep.equal({ min: 15, max: 15 });
        expect(drawnPaperRange(items.slice(1), null, pools)).to.deep.equal({ min: 11, max: 11 });
        expect(drawnPaperRange(items.slice(0, 7), null, pools)).to.equal(null);
        items[1].points = 4;
        expect(drawnPaperRange(items, null, pools)).to.equal(null);
        expect(drawnPaperRange(items, { single: 2 })).to.deep.equal({ min: 6, max: 10 });
    });

    it('keeps fixed questions, removes every previous random pick, and never redraws on resume', () => {
        const history: StoredRound[] = [];
        for (const [index, expected] of [[1, 2, 3, 8], [1, 4, 5, 9], [1, 6, 7, 10]].entries()) {
            expect(setDrawShortages(policy, pids, kinds, history)).to.deep.equal([]);
            const result = planRoundStart(policy, clock, history, pids, kinds, leaveOrder);
            expect(result.action === 'open' && result.paperPids).to.deep.equal(expected);
            const round = { ...closed(index + 1, 0), paperPids: expected };
            const resume = planRoundStart(policy, clock, [...history, { ...round, state: 'open', closedAt: null }], [], new Map(),
                () => { throw new Error('unexpected redraw'); });
            expect(resume.action).to.equal('resume');
            history.push(round);
        }
        expect(setDrawShortages(policy, [], kinds, history)).to.deep.equal([]);
        expect(drawSetPaperPids({ ...draw, allowRepeatAcrossRounds: true }, pids, kinds, leaveOrder, history))
            .to.deep.equal([1, 2, 3, 8]);
        expect(drawSetPaperPids(draw, pids, kinds, () => 0)).to.deep.equal([1, 3, 4, 9]);
    });

    it('validates unissued rounds after changes and keeps only eligible questions when reusing a paper', () => {
        const prior = [{ roundNo: 1, paperPids: [1, 2, 3, 4, 8] }];
        expect(setDrawShortages(policy, pids, kinds, prior)).to.deep.equal([
            { id: 'a', name: '数组', kind: 'single', required: 4, available: 3, missing: 1 },
        ]);
        const reuse = { ...draw, redrawEachRound: false };
        const reduced = pids.filter((pid) => pid !== 2 && pid !== 8);
        expect(drawSetPaperPids(reuse, reduced, kinds, leaveOrder, prior)).to.deep.equal([1, 3, 4, 9]);
        expect(prior[0].paperPids).to.deep.equal([1, 2, 3, 4, 8]);
        const original = [{ roundNo: 1, paperPids: [1, 4, 2, 8] }];
        expect(drawSetPaperPids(reuse, pids, kinds, () => { throw new Error('unexpected redraw'); }, original))
            .to.deep.equal([1, 4, 2, 8]);
    });

    it('excludes every previous pick under legacy quotas without turning unconfigured kinds into fixed items', () => {
        const legacy = { ...settings().draw, enabled: true, quotas: { single: 2 }, allowRepeatAcrossRounds: false };
        const mixed = new Map(kinds).set(1, 'multi');
        const candidates = [1, 2, 3, 4, 5];
        const history = [{ roundNo: 1, paperPids: [2, 3] }];
        expect(setDrawCount(legacy, candidates)).to.equal(2);
        expect(drawSetPaperPids(legacy, candidates, mixed, leaveOrder, history)).to.deep.equal([4, 5]);
        expect(drawSetPaperPids(legacy, candidates, mixed, () => 0, history)).to.deep.equal([5, 4]);
        expect(() => drawSetPaperPids(legacy, [1, 2, 3, 4], mixed, leaveOrder, history)).to.throw(SetDrawShortageError);
        expect(setDrawShortages({ draw: legacy, retake: { extra: 2 } }, candidates, mixed, history))
            .to.deep.equal([{ id: 'single', name: '单选题', kind: 'single', required: 4, available: 2, missing: 2 }]);
    });
});

describe('formal rounds', () => {
    it('resumes the open round and keeps a short personal window startable', () => {
        const config = settings({ personalLimit: { hours: 3, requireFullWindow: false } });
        const clock = { beginAt: begin, endAt: end, now: new Date('2026-11-10T08:00:00.000Z') };
        const opened = planRoundStart(config, clock, [], [1], new Map(), () => 0);
        expect(opened.action).to.equal('open');
        if (opened.action !== 'open') return;
        expect(opened.availableMs).to.equal(2 * 3_600_000);
        const again = planRoundStart(config, clock, [{ ...closed(1, 0), startedAt: new Date('2026-11-10T07:00:00.000Z'), state: 'open', closedAt: null }], [1], new Map(), () => 0);
        expect(again).to.deep.equal({ action: 'resume', roundNo: 1, availableMs: 2 * 3_600_000 });
        const legacy = settings({ personalLimit: { hours: 3, requireFullWindow: true } });
        expect(planRoundStart(legacy, clock, [], [1], new Map(), () => 0)).to.deep.equal({
            action: 'deny',
            code: 'set_round_window_short',
        });
    });

    it('denies an expired personal round and counts missing historical round numbers as used', () => {
        const config = settings({ personalLimit: { hours: 1, requireFullWindow: false },
            retake: { extra: 3, onlyAfterFail: false, requireFullWindow: false, passScore: null, pick: 'highest_total' } });
        const clock = { beginAt: begin, endAt: end, now: new Date('2026-11-10T01:00:00.000Z') };
        expect(planRoundEntry(config, clock, [{ ...closed(1, 0), state: 'open', closedAt: null }])).to.deep.equal({
            action: 'deny', code: 'set_round_closed',
        });
        expect(planRoundEntry(config, clock, [closed(3, 50)])).to.deep.equal({ action: 'open', roundNo: 4, availableMs: 3_600_000 });
        expect(planRoundEntry(config, clock, [closed(4, 50)])).to.deep.equal({ action: 'deny', code: 'set_round_attempts_used' });
        expect(planOfficialSave({ operationId: 'late', now: end, deadline: end, paperPids: [1], current: [],
            items: [{ pid: 1, body: {}, baseVersion: 0, rawScore: 0 }] })).to.deep.equal({ code: 'set_round_closed', conflicts: [] });
    });

    it('counts ACM wrong answers by acceptance order and selects the equal-score round with lower penalty', () => {
        const config = settings({ codePolicy: 'acm' });
        const attempt = (id: string, seconds: number, status: number): CodeAttempt => ({
            pid: 1, acceptedAt: new Date(+begin + seconds * 1000), score: status === STATUS.STATUS_ACCEPTED ? 100 : 0, status, recordId: id,
        });
        const total = roundTotal(config, [1, 2], [], [
            attempt('a', 10, STATUS.STATUS_WRONG_ANSWER), attempt('b', 20, STATUS.STATUS_COMPILE_ERROR),
            attempt('c', 30, STATUS.STATUS_ACCEPTED), attempt('d', 30, STATUS.STATUS_WRONG_ANSWER),
            attempt('e', 0, STATUS.STATUS_CANCELED),
        ], new Map(), new Set([1, 2]), begin);
        expect(total.total).to.equal(1);
        expect(total.penaltySeconds).to.equal(1230);
        expect(total.problems[0]).to.include({ score: 1, recordId: 'c', wrongAttempts: 1, elapsedSeconds: 30, penaltySeconds: 1200 });
        expect(total.problems[1]).to.include({ score: 0, acceptedAt: null });
        expect(selectRound(config, [{ ...closed(1, 1), penaltySeconds: 2400 }, { ...closed(2, 1), penaltySeconds: 1230 }])?.roundNo).to.equal(2);
    });

    it('keeps paper order, the first saved answer and the earliest tied score across interleaved problems', () => {
        const attempts = ['c', 'b', 'a'].map((recordId) => ({
            pid: recordId === 'b' ? 2 : 1, acceptedAt: begin, recordId, score: 75, status: STATUS.STATUS_WRONG_ANSWER,
        }));
        const answers = [30, 90].map((rawScore) => ({ pid: 3, acceptedAt: begin, rawScore }));
        const result = roundTotal(settings({ codePolicy: 'subtask_best' }), [2, 3, 1], answers, attempts, new Map(), new Set([1, 2]), begin);
        expect(result.problems.map(({ pid, score, recordId }) => [pid, score, recordId])).to.deep.equal([
            [2, 75, 'b'], [3, 30, undefined], [1, 75, 'a'],
        ]);
        expect(attempts.map((item) => item.recordId)).to.deep.equal(['c', 'b', 'a']);
    });

    it('counts only eligible retries and uses the final eligible attempt for an unsolved ACM problem', () => {
        const attempts = [STATUS.STATUS_COMPILE_ERROR, STATUS.STATUS_FORMAT_ERROR, STATUS.STATUS_WRONG_ANSWER,
            STATUS.STATUS_WRONG_ANSWER, STATUS.STATUS_IGNORED, STATUS.STATUS_CANCELED].map((status, i) => ({
            pid: 1, acceptedAt: begin, recordId: String(i), score: i === 2 ? 20 : 100, status,
        })).reverse();
        const acm = settings({ codePolicy: 'acm' });
        const result = roundTotal(acm, [1], [], attempts, new Map(), new Set([1]), begin);
        expect(result.problems[0]).to.include({ score: 0, recordId: '3', wrongAttempts: 2 });
        expect(result.penaltySeconds).to.equal(0);
        expect(codeScoreForProblem(acm, attempts)).to.include({ score: 0, recordId: '3' });
        expect(codeScoreForProblem(settings({ codePolicy: 'retry_decay' }), attempts)).to.include({ recordId: '3', score: 95 });
    });

    it('applies lateness independently when selecting subtask best results', () => {
        const config = settings({ codePolicy: 'subtask_best',
            late: { enabled: true, onTimeAt: new Date(+begin + 3600_000), rules: { 0: 0.5 } } });
        const early: CodeAttempt = { pid: 1, acceptedAt: begin, score: 60, status: 2, recordId: 'early',
            subtasks: { a: { score: 60, status: 1 }, b: { score: 0, status: 2 } } };
        const late: CodeAttempt = { pid: 1, acceptedAt: end, score: 100, status: 1, recordId: 'late',
            subtasks: { a: { score: 60, status: 1 }, b: { score: 40, status: 1 } } };
        expect(codeScoreForProblem(config, [late, early])?.score).to.equal(80);
    });

    it('lets a passed student retake unless the old exam rule is stored', () => {
        const open = settings({ retake: { extra: 1, onlyAfterFail: false, requireFullWindow: false, passScore: 60, pick: 'highest_total' } });
        const clock = { beginAt: begin, endAt: end, now: new Date('2026-11-10T01:00:00.000Z') };
        expect(planRoundStart(open, clock, [closed(1, 80, true)], [1], new Map(), () => 0).action).to.equal('open');
        const oldExam = settings({ retake: { extra: 1, onlyAfterFail: true, requireFullWindow: false, passScore: 60, pick: 'last_round' } });
        expect(planRoundStart(oldExam, clock, [closed(1, 80, true)], [1], new Map(), () => 0)).to.deep.equal({
            action: 'deny',
            code: 'set_round_need_fail',
        });
        expect(planRoundEntry(oldExam, clock, [{ ...closed(1, 0), judgePending: true }])).to.deep.equal({
            action: 'deny', code: 'set_round_grading_pending',
        });
        expect(planRoundStart(open, clock, [closed(1, 80, true), closed(2, 70, true)], [1], new Map(), () => 0)).to.deep.equal({
            action: 'deny',
            code: 'set_round_attempts_used',
        });
    });

    it('keeps the acceptance time of an unchanged answer and rejects a stale version', () => {
        const acceptedAt = new Date('2026-11-10T01:00:00.000Z');
        const current = [{ pid: 1, version: 2, operationId: 'old', acceptedAt, body: { a: '1' }, rawScore: 10 }];
        const same = planOfficialSave({
            operationId: 'new',
            now: new Date('2026-11-10T02:00:00.000Z'),
            deadline: end,
            paperPids: [1],
            current,
            items: [{ pid: 1, body: { a: '1' }, baseVersion: 2, rawScore: 10 }],
        });
        expect(same).to.deep.equal({ changed: [], unchanged: [1] });
        const conflict = planOfficialSave({
            operationId: 'new',
            now: new Date('2026-11-10T02:00:00.000Z'),
            deadline: end,
            paperPids: [1],
            current,
            items: [{ pid: 1, body: { a: '2' }, baseVersion: 1, rawScore: 0 }],
        });
        expect(conflict).to.deep.equal({ code: 'set_round_conflict', conflicts: [1] });
        const cleared = planOfficialSave({
            operationId: 'clear',
            now: new Date('2026-11-10T02:00:00.000Z'),
            deadline: end,
            paperPids: [1],
            current,
            items: [{ pid: 1, body: {}, baseVersion: 2, rawScore: 0 }],
        });
        expect('changed' in cleared && cleared.changed[0]?.acceptedAt.toISOString()).to.equal('2026-11-10T02:00:00.000Z');
    });

    it('selects a whole round and applies the late coefficient before the highest pick', () => {
        const config = settings({
            codePolicy: 'highest',
            late: { enabled: true, onTimeAt: new Date('2026-11-10T02:00:00.000Z'), rules: { 0: 0.5 } },
        });
        const early: CodeAttempt = { pid: 7, acceptedAt: new Date('2026-11-10T01:00:00.000Z'), score: 80, status: STATUS.STATUS_ACCEPTED, recordId: 'a' };
        const late: CodeAttempt = { pid: 7, acceptedAt: new Date('2026-11-10T03:00:00.000Z'), score: 100, status: STATUS.STATUS_ACCEPTED, recordId: 'b' };
        expect(codeScoreForProblem(config, [early, late])?.score).to.equal(80);
        const last = settings({ codePolicy: 'last' });
        expect(codeScoreForProblem(last, [early, { ...late, score: 0 }])?.score).to.equal(0);
        const rounds = [closed(1, 80), closed(2, 60)];
        expect(selectRound(settings(), rounds)?.roundNo).to.equal(1);
        expect(selectRound(settings({ retake: { extra: 1, onlyAfterFail: false, requireFullWindow: false, passScore: null, pick: 'last_round' } }), rounds)?.roundNo).to.equal(2);
        const mixed = roundTotal(settings(), [1, 2], [], [
            { pid: 1, acceptedAt: begin, score: 100, status: STATUS.STATUS_ACCEPTED, recordId: 'r1' },
            { pid: 2, acceptedAt: begin, score: 0, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'r2' },
        ], new Map([[1, 100], [2, 100]]), new Set([1, 2]), begin);
        expect(mixed.total).to.equal(100);
        expect(roundPassed(settings({ retake: { extra: 0, onlyAfterFail: false, requireFullWindow: false, passScore: 60, pick: 'highest_total' } }), 80)).to.equal(true);
    });

    it('ends a round only by the clock when early hand-in is off', () => {
        const now = new Date('2026-11-10T01:00:00.000Z');
        expect(planHandIn(settings({ earlyHandIn: false }), 'open', now, end)).to.equal('set_round_hand_in_closed');
        expect(planHandIn(settings({ earlyHandIn: true }), 'open', now, end)).to.equal('close');
        expect(roundPersonalEnd(settings({ personalLimit: { hours: 1, requireFullWindow: false } }), end, new Date('2026-11-10T09:30:00.000Z')).toISOString()).to.equal(end.toISOString());
        expect(feedbackOpen('after_deadline', false, now, null, end)).to.equal(false);
        expect(feedbackOpen('after_release', true, now, null, end)).to.equal(true);
    });

    it('A03 / A27 / A28 / A29 / A30: resumes extended open rounds past T while keeping retakes strictly bound to T', () => {
        const T = new Date('2026-11-10T10:00:00.000Z');
        const extended = new Date('2026-11-10T10:20:00.000Z');
        const config = settings({
            retake: { extra: 1, onlyAfterFail: false, requireFullWindow: false, passScore: null, pick: 'highest_total' },
        });

        // A03: extended open round resumes past T up to D - 1ms and closes at exact D
        const openExtended: StoredRound = {
            ...closed(1, 0),
            state: 'open',
            closedAt: null,
            effectiveDeadlineAt: extended,
        };
        expect(roundEffectiveEnd(config, T, openExtended).toISOString()).to.equal(extended.toISOString());
        expect(planRoundEntry(config, { beginAt: begin, endAt: T, now: new Date('2026-11-10T10:05:00.000Z') }, [openExtended]))
            .to.deep.equal({ action: 'resume', roundNo: 1, availableMs: 15 * 60_000 });
        expect(planRoundEntry(config, { beginAt: begin, endAt: T, now: new Date('2026-11-10T10:19:59.999Z') }, [openExtended]))
            .to.deep.equal({ action: 'resume', roundNo: 1, availableMs: 1 });
        expect(planRoundEntry(config, { beginAt: begin, endAt: T, now: extended }, [openExtended]))
            .to.deep.equal({ action: 'deny', code: 'set_round_closed' });

        // A27: round 1 extended to 10:20, handed in at 10:05 -> cannot open round 2 because now >= T
        const closedExtended: StoredRound = {
            ...closed(1, 40),
            closedAt: new Date('2026-11-10T10:05:00.000Z'),
            closeReason: 'student_hand_in',
            effectiveDeadlineAt: extended,
        };
        expect(planRoundEntry(config, { beginAt: begin, endAt: T, now: new Date('2026-11-10T10:05:00.000Z') }, [closedExtended]))
            .to.deep.equal({ action: 'deny', code: 'set_round_closed' });

        // A28: round 1 extended to 10:20, handed in at 09:50 -> round 2 opened at 09:52 ends at T (10:00), NOT 10:20
        const closedEarly: StoredRound = {
            ...closed(1, 40),
            closedAt: new Date('2026-11-10T09:50:00.000Z'),
            closeReason: 'student_hand_in',
            effectiveDeadlineAt: extended,
        };
        expect(planRoundEntry(config, { beginAt: begin, endAt: T, now: new Date('2026-11-10T09:52:00.000Z') }, [closedEarly]))
            .to.deep.equal({ action: 'open', roundNo: 2, availableMs: 8 * 60_000 });

        // A29: retake requires full 20m window; at 09:50 only 10m left before T -> denied despite round 1 extension to 10:20
        const fullRetake = settings({
            personalLimit: { hours: 1 / 3, requireFullWindow: false },
            retake: { extra: 1, onlyAfterFail: false, requireFullWindow: true, passScore: null, pick: 'highest_total' },
        });
        expect(planRoundEntry(fullRetake, { beginAt: begin, endAt: T, now: new Date('2026-11-10T09:50:00.000Z') }, [closedEarly]))
            .to.deep.equal({ action: 'deny', code: 'set_round_window_short' });

        // feedbackOpen respects contestAfterDeadlineOpen override for Q4/Q14/Q16
        const afterT = new Date('2026-11-10T10:02:00.000Z');
        expect(feedbackOpen('after_deadline', false, afterT, T, T, false)).to.equal(false);
        expect(feedbackOpen('after_deadline', false, afterT, T, T, true)).to.equal(true);
        expect(feedbackOpen('after_deadline', false, new Date('2026-11-10T09:59:59.999Z'), null, T, true)).to.equal(false);
    });
});

describe('judgeMaxScore snapshot scaling and mixed-denominator policies', () => {
    it('effectiveJudgeMax and paperAwardForAttempt handle positive snapshots, fallbacks, zero and excluded entries', () => {
        expect(effectiveJudgeMax(25, 100)).to.equal(25);
        expect(effectiveJudgeMax(undefined, 100)).to.equal(100);
        expect(effectiveJudgeMax(null, 100)).to.equal(100);
        expect(effectiveJudgeMax(0, 100)).to.equal(100);
        expect(effectiveJudgeMax(-10, 100)).to.equal(100);
        expect(effectiveJudgeMax(Number.NaN, 100)).to.equal(100);
        expect(effectiveJudgeMax(Number.POSITIVE_INFINITY, 100)).to.equal(100);

        const entry: SetProblemPoints = { points: 25, rawMax: 100 };
        expect(paperAwardForAttempt(entry, 25, 25)).to.equal(25);
        expect(paperAwardForAttempt(entry, 25, undefined)).to.equal(6.25);
        expect(paperAwardForAttempt(entry, 0, 0)).to.equal(0);
        expect(paperAwardForAttempt(entry, 0, 25)).to.equal(0);
        expect(paperAwardForAttempt(entry, -5, 25)).to.equal(0);
        expect(paperAwardForAttempt({ points: 0, rawMax: 0 }, 0, undefined)).to.equal(0);
        expect(paperAwardForAttempt({ ...entry, excluded: true }, 25, 25)).to.equal(0);
        expect(paperAwardForAttempt({ ...entry, excluded: true }, Number.NEGATIVE_INFINITY, 25)).to.equal(0);
        // Non-finite raw values (-Infinity / +Infinity / NaN) fail fast identically to paperAward.
        for (const bad of [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, Number.NaN]) {
            expect(() => paperAwardForAttempt(entry, bad, 25)).to.throw(TypeError, 'set_points_invalid');
        }
        // Existing paperAward signature and behavior stay untouched.
        expect(paperAward(entry, 25)).to.equal(6.25);
    });

    it('reproduces and eliminates the 20/25/25/30 stale rawMax=100 double-scaling incident', () => {
        const stalePoints: SetPaperPoints = {
            1: { points: 20, rawMax: 100 },
            2: { points: 25, rawMax: 100 },
            3: { points: 25, rawMax: 100 },
            4: { points: 30, rawMax: 100 },
        };
        const fullAttempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: begin, score: 20, judgeMaxScore: 20, status: STATUS.STATUS_ACCEPTED, recordId: 'r1' },
            { pid: 2, acceptedAt: begin, score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'r2' },
            { pid: 3, acceptedAt: begin, score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'r3' },
            { pid: 4, acceptedAt: begin, score: 30, judgeMaxScore: 30, status: STATUS.STATUS_ACCEPTED, recordId: 'r4' },
        ];
        const scored = roundTotal(settings(), [1, 2, 3, 4], [], fullAttempts, new Map(), new Set([1, 2, 3, 4]), begin, stalePoints);
        expect(scored.problems.map((p) => p.score)).to.deep.equal([20, 25, 25, 30]);
        expect(scored.total).to.equal(100);

        // Partial credit scales accurately against each record's own judgeMaxScore.
        const partialAttempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: begin, score: 10, judgeMaxScore: 20, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'p1' },
            { pid: 2, acceptedAt: begin, score: 12.5, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'p2' },
            { pid: 3, acceptedAt: begin, score: 5, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'p3' },
            { pid: 4, acceptedAt: begin, score: 15, judgeMaxScore: 30, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'p4' },
        ];
        const partial = roundTotal(settings(), [1, 2, 3, 4], [], partialAttempts, new Map(), new Set([1, 2, 3, 4]), begin, stalePoints);
        expect(partial.problems.map((p) => p.score)).to.deep.equal([10, 12.5, 5, 15]);
        expect(partial.total).to.equal(42.5);

        // OfficialAnswer with judgeMaxScore is also immune to stale rawMax=100.
        const answers: Pick<OfficialAnswer, 'pid' | 'rawScore' | 'judgeMaxScore' | 'acceptedAt'>[] = [
            { pid: 1, rawScore: 20, judgeMaxScore: 20, acceptedAt: begin },
            { pid: 2, rawScore: 10, judgeMaxScore: 25, acceptedAt: begin },
        ];
        const objScored = roundTotal(settings(), [1, 2], answers, [], new Map(), new Set(), begin, stalePoints);
        expect(objScored.problems.map((p) => [p.score, p.status])).to.deep.equal([
            [20, STATUS.STATUS_ACCEPTED],
            [10, STATUS.STATUS_WRONG_ANSWER],
        ]);
        expect(objScored.total).to.equal(30);
    });

    it('falls back 100% to entry.rawMax for legacy records without judgeMaxScore', () => {
        const points: SetPaperPoints = {
            1: { points: 20, rawMax: 100 },
            2: { points: 25, rawMax: 25 },
            3: { points: 30, rawMax: 100 },
        };
        const legacyAttempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: begin, score: 80, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'l1' },
            { pid: 2, acceptedAt: begin, score: 20, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'l2' },
        ];
        const legacyAnswers = [{ pid: 3, rawScore: 50, acceptedAt: begin }];
        const scored = roundTotal(settings(), [1, 2, 3], legacyAnswers, legacyAttempts, new Map(), new Set([1, 2]), begin, points);
        expect(scored.problems.map((p) => p.score)).to.deep.equal([16, 20, 15]);
        expect(scored.total).to.equal(51);
    });

    it('selects and converts mixed-denominator attempts accurately under highest and last policies', () => {
        const entry: SetProblemPoints = { points: 25, rawMax: 100 };
        const t1 = new Date(+begin + 60_000);
        const t2 = new Date(+begin + 120_000);
        const tLate = new Date(+begin + 7_200_000);

        const a80of100: CodeAttempt = { pid: 1, acceptedAt: t1, score: 80, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'a' };
        const b25of25: CodeAttempt = { pid: 1, acceptedAt: t2, score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'b' };
        const b20of25: CodeAttempt = { pid: 1, acceptedAt: t2, score: 20, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'b-tie' };

        // highest: 25/25 (100% -> 25) beats 80/100 (80% -> 20) despite raw 80 > 25.
        const highest = settings({ codePolicy: 'highest' });
        expect(codeScoreForProblem(highest, [a80of100, b25of25], entry)).to.include({ recordId: 'b', score: 25, status: STATUS.STATUS_ACCEPTED });
        expect(codeScoreForProblem(highest, [b25of25, a80of100], entry)).to.include({ recordId: 'b', score: 25, status: STATUS.STATUS_ACCEPTED });
        // Exact tie across denominators (80/100 === 20/25 === 0.8) preserves the earlier attempt.
        expect(codeScoreForProblem(highest, [a80of100, b20of25], entry)).to.include({ recordId: 'a', score: 20 });

        // highest with late penalty: on-time 80/100 (0.8 -> 20) beats late 25/25 * 0.5 (0.5 -> 12.5).
        const lateHighest = settings({
            codePolicy: 'highest',
            late: { enabled: true, onTimeAt: new Date(+begin + 3_600_000), rules: { 0: 0.5 } },
        });
        expect(codeScoreForProblem(lateHighest, [a80of100, { ...b25of25, acceptedAt: tLate }], entry))
            .to.include({ recordId: 'a', score: 20 });

        // last: picks chronologically last attempt and converts using its own denominator.
        const last = settings({ codePolicy: 'last' });
        expect(codeScoreForProblem(last, [a80of100, b25of25], entry)).to.include({ recordId: 'b', score: 25 });
        expect(codeScoreForProblem(last, [{ ...b25of25, acceptedAt: t1 }, { ...a80of100, acceptedAt: t2 }], entry))
            .to.include({ recordId: 'a', score: 20 });
        // breakdown exposes per-attempt paper scores under pointEntry.
        const breakdown = codeScoreBreakdown(highest, [a80of100, b25of25], undefined, entry);
        expect(breakdown.scores.get('a')).to.equal(20);
        expect(breakdown.scores.get('b')).to.equal(25);
    });

    it('preserves 100-scale Math.round retry_decay and uses continuous ratio for non-100 and mixed denominators', () => {
        const retry = settings({ codePolicy: 'retry_decay' });
        const t1 = new Date(+begin + 60_000);
        const t2 = new Date(+begin + 120_000);
        const t3 = new Date(+begin + 180_000);

        // Single-denominator 100 (legacy absent judgeMaxScore & rawMax=100): Math.round(0.95 * 70) = 67 -> 67/100 * 20 = 13.4.
        const legacy100Entry: SetProblemPoints = { points: 20, rawMax: 100 };
        const legacy100Attempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 50, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'r1' },
            { pid: 1, acceptedAt: t2, score: 70, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'r2' },
        ];
        expect(codeScoreForProblem(retry, legacy100Attempts, legacy100Entry)).to.include({ recordId: 'r2', score: 13.4 });
        expect(codeScoreBreakdown(retry, legacy100Attempts, undefined, legacy100Entry).scores.get('r2')).to.equal(13.4);

        // Non-100 scale (25-point problem): try 2 AC gives 0.95 * (25/25) * 25 = 23.75 (not distorted Math.round(23.75)=24).
        const entry25: SetProblemPoints = { points: 25, rawMax: 25 };
        const non100Attempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 0, judgeMaxScore: 25, status: STATUS.STATUS_COMPILE_ERROR, recordId: 'ce' },
            { pid: 1, acceptedAt: t2, score: 10, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'w1' },
            { pid: 1, acceptedAt: t3, score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'a2' },
        ];
        expect(codeScoreForProblem(retry, non100Attempts, entry25)).to.include({ recordId: 'a2', score: 23.75 });
        const non100Breakdown = codeScoreBreakdown(retry, non100Attempts, undefined, entry25);
        expect(non100Breakdown.scores.get('ce')).to.equal(0);
        expect(non100Breakdown.scores.get('w1')).to.equal(10);
        expect(non100Breakdown.scores.get('a2')).to.equal(23.75);

        // Mixed denominators (80/100 on try 1 -> 20, then 25/25 on try 2 -> 0.95 * 25 = 23.75).
        const mixedAttempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 80, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'm1' },
            { pid: 1, acceptedAt: t2, score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'm2' },
        ];
        expect(codeScoreForProblem(retry, mixedAttempts, { points: 25, rawMax: 100 })).to.include({ recordId: 'm2', score: 23.75 });

        // Mixed denominators with late coefficient: try 1 100/100 on-time (25) beats try 2 25/25 late 0.5x (0.95 * 0.5 * 25 = 11.88).
        const lateRetry = settings({
            codePolicy: 'retry_decay',
            late: { enabled: true, onTimeAt: new Date(+begin + 3_600_000), rules: { 0: 0.5 } },
        });
        const lateMixed: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 80, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'lm1' },
            { pid: 1, acceptedAt: new Date(+begin + 7_200_000), score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'lm2' },
        ];
        const lateMixedBreakdown = codeScoreBreakdown(lateRetry, lateMixed, undefined, entry25);
        expect(lateMixedBreakdown.scores.get('lm1')).to.equal(20);
        expect(lateMixedBreakdown.scores.get('lm2')).to.equal(11.88);
        expect(codeScoreForProblem(lateRetry, lateMixed, entry25)).to.include({ recordId: 'lm1', score: 20 });

        // CE/FE/SE with a different denominator (or fallback rawMax) must never flip useLegacyRetryRound
        // and retroactively reduce an existing 100-scale submission's rounded retry_decay score.
        const ceAfter100: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 10, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'c1' },
            { pid: 1, acceptedAt: t2, score: 89, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'c2' },
            { pid: 1, acceptedAt: t3, score: 0, judgeMaxScore: 25, status: STATUS.STATUS_COMPILE_ERROR, recordId: 'c3-ce' },
            { pid: 1, acceptedAt: new Date(+begin + 240_000), score: 0, status: STATUS.STATUS_FORMAT_ERROR, recordId: 'c4-fe' },
        ];
        expect(codeScoreForProblem(retry, ceAfter100, { points: 20, rawMax: 25 })).to.include({ recordId: 'c2', score: 17 });
        expect(codeScoreBreakdown(retry, ceAfter100, undefined, { points: 20, rawMax: 25 }).scores.get('c2')).to.equal(17);

        const seBefore100: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 0, status: STATUS.STATUS_SYSTEM_ERROR, recordId: 'se1' },
            { pid: 1, acceptedAt: t2, score: 70, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'w2' },
        ];
        expect(codeScoreForProblem(retry, seBefore100, { points: 20, rawMax: 20 })).to.include({ recordId: 'w2', score: 13.4 });
        expect(codeScoreBreakdown(retry, seBefore100, undefined, { points: 20, rawMax: 20 }).scores.get('w2')).to.equal(13.4);

        // Only 0-score CE/FE/SE attempts stay 0 without throwing.
        const onlyInvalid: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 0, judgeMaxScore: 25, status: STATUS.STATUS_COMPILE_ERROR, recordId: 'only-ce' },
            { pid: 1, acceptedAt: t2, score: 0, status: STATUS.STATUS_SYSTEM_ERROR, recordId: 'only-se' },
        ];
        expect(codeScoreForProblem(retry, onlyInvalid, { points: 20, rawMax: 25 })).to.include({ recordId: 'only-ce', score: 0 });

        // Positive-score SE (e.g. earlier subtasks passed before a checker SE) must participate in denominator check
        // so non-100 partial SE credit is scaled by its real denominator (25) rather than hardcoded 100.
        const positiveSe: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 20, judgeMaxScore: 25, status: STATUS.STATUS_SYSTEM_ERROR, recordId: 'se-partial' },
        ];
        expect(codeScoreForProblem(retry, positiveSe, entry25)).to.include({ recordId: 'se-partial', score: 20 });
        expect(codeScoreBreakdown(retry, positiveSe, undefined, entry25).scores.get('se-partial')).to.equal(20);

        // Positive-score non-100 SE mixed with a 100-scale WA uses continuous mixed-denominator ratio (0.95 * 20/25 * 25 = 19).
        const mixedPositiveSe: CodeAttempt[] = [
            { pid: 1, acceptedAt: t1, score: 50, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'wa-100' },
            { pid: 1, acceptedAt: t2, score: 20, judgeMaxScore: 25, status: STATUS.STATUS_SYSTEM_ERROR, recordId: 'se-25' },
        ];
        expect(codeScoreForProblem(retry, mixedPositiveSe, entry25)).to.include({ recordId: 'se-25', score: 19 });
        expect(codeScoreBreakdown(retry, mixedPositiveSe, undefined, entry25).scores.get('se-25')).to.equal(19);
    });

    it('handles single-denom precision, mixed-denom proportional scaling, overflow clamping, and lateness in subtask_best', () => {
        const subBest = settings({ codePolicy: 'subtask_best' });
        const t1 = new Date(+begin + 60_000);
        const t2 = new Date(+begin + 120_000);
        const t3 = new Date(+begin + 180_000);
        const entry25Stale: SetProblemPoints = { points: 25, rawMax: 100 };

        // 1. Single-denominator (all judged attempts have judgeMaxScore=25 even with stale rawMax=100 and an earlier CE without subtasks).
        const singleDenomAttempts: CodeAttempt[] = [
            { pid: 1, acceptedAt: begin, score: 0, status: STATUS.STATUS_COMPILE_ERROR, recordId: 'ce' },
            {
                pid: 1, acceptedAt: t1, score: 10, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 's1',
                subtasks: { 1: { score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, maxScore: 15, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: t2, score: 15, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 's2',
                subtasks: { 1: { score: 0, maxScore: 10, status: STATUS.STATUS_WRONG_ANSWER }, 2: { score: 15, maxScore: 15, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(subBest, singleDenomAttempts, entry25Stale)).to.include({ score: 25, status: STATUS.STATUS_ACCEPTED });

        // Single-denom decimal precision: sums raw subtask scores before dividing once (no 0.01 rounding loss).
        const decimalAttempts: CodeAttempt[] = [
            {
                pid: 1, acceptedAt: t1, score: 33.3333333333333, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'd1',
                subtasks: { 1: { score: 33.3333333333333, status: STATUS.STATUS_ACCEPTED } },
            },
            {
                pid: 1, acceptedAt: t2, score: 33.3333333333333, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'd2',
                subtasks: { 2: { score: 33.3333333333333, status: STATUS.STATUS_ACCEPTED } },
            },
            {
                pid: 1, acceptedAt: t3, score: 33.3333333333334, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'd3',
                subtasks: { 3: { score: 33.3333333333334, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(subBest, decimalAttempts, { points: 25, rawMax: 100 })?.score).to.equal(25);

        // 2. Mixed denominators (100 -> 25 proportional rescale): 40/100 + 15/25 = 1.0 -> 25 full score.
        const proportionalMixed: CodeAttempt[] = [
            {
                pid: 1, acceptedAt: t1, score: 40, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'm1',
                subtasks: { 1: { score: 40, maxScore: 40, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, maxScore: 60, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: t2, score: 15, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'm2',
                subtasks: { 1: { score: 0, maxScore: 10, status: STATUS.STATUS_WRONG_ANSWER }, 2: { score: 15, maxScore: 15, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(subBest, proportionalMixed, entry25Stale)).to.include({ score: 25, status: STATUS.STATUS_ACCEPTED });
        const mixedBreakdown = codeScoreBreakdown(subBest, proportionalMixed, undefined, entry25Stale);
        expect(mixedBreakdown.subtasks.get('1')).to.include({ recordId: 'm1', score: 10 });
        expect(mixedBreakdown.subtasks.get('2')).to.include({ recordId: 'm2', score: 15 });

        // 3. Mixed denominators with redistributed subtask weights causing totalShare > 1 -> clamped to 1.0 (25, never 30).
        const overflowMixed: CodeAttempt[] = [
            {
                pid: 1, acceptedAt: t1, score: 60, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'o1',
                subtasks: { 1: { score: 60, maxScore: 60, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, maxScore: 40, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: t2, score: 15, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'o2',
                subtasks: { 1: { score: 0, maxScore: 10, status: STATUS.STATUS_WRONG_ANSWER }, 2: { score: 15, maxScore: 15, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(subBest, overflowMixed, entry25Stale)).to.include({ score: 25, status: STATUS.STATUS_ACCEPTED });

        // 4. Mixed denominators with independent late coefficient: on-time 40/100 (0.4) + late 15/25*0.5 (0.3) = 0.7 -> 17.5.
        // Also subtask 1 tie (on-time 40/100 vs on-time 10/25) keeps earlier winner.
        const lateSubBest = settings({
            codePolicy: 'subtask_best',
            late: { enabled: true, onTimeAt: new Date(+begin + 3_600_000), rules: { 0: 0.5 } },
        });
        const lateMixedAttempts: CodeAttempt[] = [
            {
                pid: 1, acceptedAt: t1, score: 40, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'lt1',
                subtasks: { 1: { score: 40, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: t2, score: 10, judgeMaxScore: 25, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'lt2',
                subtasks: { 1: { score: 10, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: new Date(+begin + 7_200_000), score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED, recordId: 'lt3',
                subtasks: { 1: { score: 10, status: STATUS.STATUS_ACCEPTED }, 2: { score: 15, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(lateSubBest, lateMixedAttempts, entry25Stale)).to.include({ score: 17.5, status: STATUS.STATUS_ACCEPTED });
        const lateBreakdown = codeScoreBreakdown(lateSubBest, lateMixedAttempts, undefined, entry25Stale);
        expect(lateBreakdown.subtasks.get('1')?.recordId).to.equal('lt1');
        expect(lateBreakdown.subtasks.get('2')?.recordId).to.equal('lt3');

        // 5. Tiny positive subtask contributions (each < 0.005 paper points, summing to 0.01) must remain > 0
        // in codeScoreBreakdown.subtasks so paper exports do not drop genuine contributing submissions.
        const tinyLate = settings({
            codePolicy: 'subtask_best',
            late: { enabled: true, onTimeAt: begin, rules: { 0: 0.4 } },
        });
        const tinyEntry: SetProblemPoints = { points: 1, rawMax: 100 };
        const tinyAttempts: CodeAttempt[] = [
            {
                pid: 1, acceptedAt: t1, score: 1, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'tiny-a',
                subtasks: { 1: { score: 1, status: STATUS.STATUS_ACCEPTED }, 2: { score: 0, status: STATUS.STATUS_WRONG_ANSWER } },
            },
            {
                pid: 1, acceptedAt: t2, score: 1, judgeMaxScore: 100, status: STATUS.STATUS_WRONG_ANSWER, recordId: 'tiny-b',
                subtasks: { 1: { score: 0, status: STATUS.STATUS_WRONG_ANSWER }, 2: { score: 1, status: STATUS.STATUS_ACCEPTED } },
            },
        ];
        expect(codeScoreForProblem(tinyLate, tinyAttempts, tinyEntry)?.score).to.equal(0.01);
        const tinyBreakdown = codeScoreBreakdown(tinyLate, tinyAttempts, undefined, tinyEntry);
        expect(tinyBreakdown.subtasks.get('1')?.recordId).to.equal('tiny-a');
        expect(tinyBreakdown.subtasks.get('1')?.score).to.be.closeTo(0.004, 1e-12);
        expect(tinyBreakdown.subtasks.get('2')?.recordId).to.equal('tiny-b');
        expect(tinyBreakdown.subtasks.get('2')?.score).to.be.closeTo(0.004, 1e-12);
    });
});
