import {
    computeBaseRoundDeadline,
    effectiveRoundDeadline,
    type RoundCloseReason,
} from './exam-control';
import type { ExamPaperQuotas } from './exam-paper';
import { drawSetPaperPids } from './set-draw';
import { STATUS } from './status';
import { formalSetEnd, type SetSettings } from './set-config';
import type { ProblemKind } from './problem-kind';
import { paperAward, paperPointEntry, roundPaperPoints, type SetPaperPoints } from './set-points';

const HOUR_MS = 3_600_000;

export const SET_ROUND_TEXT = Object.freeze({
    set_round_not_open: { zh: '作答还没开始。', en: 'Answering has not started.' },
    set_round_closed: { zh: '这一轮已经结束，不能再保存。', en: 'This round is closed.' },
    set_round_attempts_used: { zh: '重做次数已经用完。', en: 'No retakes remain.' },
    set_round_window_short: { zh: '剩余时间不够完整的个人限时，不能开始。', en: 'The remaining time is shorter than the personal limit.' },
    set_round_need_fail: { zh: '已经达到及格分，不能再开一轮。', en: 'A passed round cannot be retaken.' },
    set_round_grading_pending: { zh: '上一轮还有答案等待评定，请等成绩确认后再重做。', en: 'Wait for the previous round to finish grading before retaking.' },
    set_round_problem: { zh: '这道题不在本轮试卷里。', en: 'This problem is not on the current paper.' },
    set_round_conflict: { zh: '答案已在其他页面更新，请先查看最新答案。', en: 'The answer changed in another view. Reload it before saving.' },
    set_round_hand_in_closed: { zh: '这场不能提前交卷。', en: 'Early hand-in is turned off.' },
});

export function setRoundMessage(code: string): string {
    const text = SET_ROUND_TEXT[code as keyof typeof SET_ROUND_TEXT];
    if (!text) throw new TypeError('set_round_not_open');
    return text.zh;
}

function fail(code: keyof typeof SET_ROUND_TEXT): never {
    throw new TypeError(code);
}

export interface SetClock {
    beginAt: Date;
    endAt: Date;
    now: Date;
}

export interface StoredRound {
    roundNo: number;
    state: 'open' | 'closed';
    startedAt: Date;
    closedAt: Date | null;
    baseDeadlineAt?: Date;
    effectiveDeadlineAt?: Date;
    closeReason?: RoundCloseReason;
    supplementPids?: number[];
    paperPids: number[];
    issuedWithPaperPoints?: true;
    total: number;
    maxPoints?: number;
    passed: boolean;
    accept?: number;
    penaltySeconds?: number;
    judgePending?: boolean;
}

export interface OfficialAnswer {
    pid: number;
    version: number;
    operationId: string;
    acceptedAt: Date;
    body: unknown;
    rawScore: number;
    status?: number;
    rid?: string;
    judgeResult?: Readonly<Record<string, 'correct' | 'wrong' | 'partial'>>;
}

export interface CodeAttempt {
    pid: number;
    acceptedAt: Date;
    score: number;
    status: number;
    recordId: string;
    legacyAcmOrder?: number;
    subtasks?: Readonly<Record<string, { score: number; status: number }>>;
}

export type RoundStart =
    | { action: 'resume'; roundNo: number; availableMs: number }
    | { action: 'open'; roundNo: number; availableMs: number; paperPids: number[] }
    | { action: 'deny'; code: keyof typeof SET_ROUND_TEXT };

export type RoundEntry = Exclude<RoundStart, { action: 'open' }>
    | { action: 'open'; roundNo: number; availableMs: number };

function liveDate(value: Date, code: keyof typeof SET_ROUND_TEXT): Date {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) fail(code);
    return value;
}

export function personalLimitMs(settings: SetSettings): number | null {
    const hours = settings.personalLimit.hours;
    if (hours === null) return null;
    return hours * HOUR_MS;
}

export function roundPersonalEnd(settings: SetSettings, finalEnd: Date, startedAt: Date): Date {
    const end = formalSetEnd(settings.late, finalEnd);
    return computeBaseRoundDeadline({
        contestEndAt: end,
        startedAt,
        personalLimitMs: personalLimitMs(settings),
    });
}

export function roundEffectiveEnd(
    settings: SetSettings,
    finalEnd: Date,
    round: Pick<StoredRound, 'startedAt' | 'effectiveDeadlineAt'>,
): Date {
    const base = roundPersonalEnd(settings, finalEnd, round.startedAt);
    return effectiveRoundDeadline(base, round.effectiveDeadlineAt);
}

export function lateCoefficient(settings: Pick<SetSettings, 'late'>, acceptedAt: Date): number {
    const late = settings.late.history?.find((period) => acceptedAt < period.until)?.terms ?? settings.late;
    if (!late.enabled) return 1;
    const elapsed = acceptedAt.getTime() - late.onTimeAt.getTime();
    if (elapsed < 0) return 1;
    const hours = elapsed / HOUR_MS;
    const keys = Object.keys(late.rules)
        .map((key) => Number(key))
        .filter((key) => Number.isFinite(key))
        .sort((left, right) => left - right);
    let coefficient = 1;
    for (const key of keys) {
        if (key <= hours) coefficient = late.rules[String(key)] ?? coefficient;
        else break;
    }
    return coefficient;
}

export function effectiveScore(settings: Pick<SetSettings, 'late'>, rawScore: number, acceptedAt: Date): number {
    return rawScore * lateCoefficient(settings, acceptedAt);
}

function availableMs(settings: SetSettings, clock: SetClock): number {
    const remain = clock.endAt.getTime() - clock.now.getTime();
    const limit = personalLimitMs(settings);
    if (limit === null) return Math.max(0, remain);
    return Math.max(0, Math.min(limit, remain));
}

function fullWindowFits(settings: SetSettings, clock: SetClock): boolean {
    const limit = personalLimitMs(settings);
    if (limit === null) return true;
    return clock.now.getTime() + limit <= clock.endAt.getTime();
}

export function planRoundEntry(
    settings: SetSettings,
    clock: SetClock,
    rounds: readonly StoredRound[],
): RoundEntry {
    liveDate(clock.beginAt, 'set_round_not_open');
    liveDate(clock.endAt, 'set_round_not_open');
    liveDate(clock.now, 'set_round_not_open');
    clock = { ...clock, endAt: formalSetEnd(settings.late, clock.endAt) };
    if (clock.now.getTime() < clock.beginAt.getTime()) return { action: 'deny', code: 'set_round_not_open' };
    const open = rounds.find((round) => round.state === 'open');
    if (open) {
        const remaining = roundEffectiveEnd(settings, clock.endAt, open).getTime() - clock.now.getTime();
        if (remaining <= 0) return { action: 'deny', code: 'set_round_closed' };
        return { action: 'resume', roundNo: open.roundNo, availableMs: remaining };
    }
    if (clock.now.getTime() >= clock.endAt.getTime()) return { action: 'deny', code: 'set_round_closed' };
    const closed = rounds.filter((round) => round.state === 'closed');
    const used = closed.reduce((maximum, round) => Math.max(maximum, round.roundNo), 0);
    if (used >= settings.retake.extra + 1) return { action: 'deny', code: 'set_round_attempts_used' };
    if (used > 0) {
        const previous = closed.reduce((best, round) => (round.roundNo > best.roundNo ? round : best));
        if (settings.retake.onlyAfterFail) {
            if (previous.judgePending) return { action: 'deny', code: 'set_round_grading_pending' };
            if (settings.retake.passScore === null || previous.passed) return { action: 'deny', code: 'set_round_need_fail' };
        }
        if (settings.retake.requireFullWindow && !fullWindowFits(settings, clock)) {
            return { action: 'deny', code: 'set_round_window_short' };
        }
    } else if (settings.personalLimit.requireFullWindow && !fullWindowFits(settings, clock)) {
        return { action: 'deny', code: 'set_round_window_short' };
    }
    return { action: 'open', roundNo: used + 1, availableMs: availableMs(settings, clock) };
}

export function planRoundStart(
    settings: SetSettings,
    clock: SetClock,
    rounds: readonly StoredRound[],
    poolPids: readonly number[],
    poolKinds: ReadonlyMap<number, ProblemKind>,
    randomInt: (maxExclusive: number) => number,
): RoundStart {
    const entry = planRoundEntry(settings, clock, rounds);
    if (entry.action !== 'open') return entry;
    return { ...entry, paperPids: drawSetPaperPids(settings.draw, poolPids, poolKinds, randomInt, rounds) };
}

export function stableAnswerBody(value: unknown): string {
    return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => sortValue(item));
    if (typeof value === 'object' && value !== null) {
        const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        return Object.fromEntries(entries.map(([key, item]) => [key, sortValue(item)]));
    }
    return value;
}

export interface SavePlanItem {
    pid: number;
    body: unknown;
    baseVersion: number;
    rawScore: number;
    status?: number;
    judgeResult?: Readonly<Record<string, 'correct' | 'wrong' | 'partial'>>;
}

export interface SavePlan {
    operationId: string;
    now: Date;
    deadline: Date;
    paperPids: readonly number[];
    current: readonly OfficialAnswer[];
    items: readonly SavePlanItem[];
}

export interface SaveApply {
    changed: OfficialAnswer[];
    unchanged: number[];
}

export function planOfficialSave(plan: SavePlan): SaveApply | { code: keyof typeof SET_ROUND_TEXT; conflicts: number[] } {
    if (plan.now.getTime() >= plan.deadline.getTime()) return { code: 'set_round_closed', conflicts: [] };
    const current = new Map(plan.current.map((answer) => [answer.pid, answer]));
    const conflicts: number[] = [];
    for (const item of plan.items) {
        if (!plan.paperPids.includes(item.pid)) return { code: 'set_round_problem', conflicts: [] };
        const existing = current.get(item.pid);
        const version = existing?.version ?? 0;
        if (item.baseVersion !== version) conflicts.push(item.pid);
    }
    if (conflicts.length) return { code: 'set_round_conflict', conflicts };
    const changed: OfficialAnswer[] = [];
    const unchanged: number[] = [];
    for (const item of plan.items) {
        const existing = current.get(item.pid);
        if (existing && stableAnswerBody(existing.body) === stableAnswerBody(item.body)) {
            unchanged.push(item.pid);
            continue;
        }
        changed.push({
            pid: item.pid,
            version: (existing?.version ?? 0) + 1,
            operationId: plan.operationId,
            acceptedAt: new Date(plan.now.getTime()),
            body: item.body,
            rawScore: item.rawScore,
            ...(item.status === undefined ? {} : { status: item.status }),
            ...(item.judgeResult === undefined ? {} : { judgeResult: item.judgeResult }),
        });
    }
    return { changed, unchanged };
}

export function planHandIn(settings: SetSettings, state: 'open' | 'closed', now: Date, deadline: Date): 'close' | keyof typeof SET_ROUND_TEXT {
    if (state !== 'open') return 'set_round_closed';
    if (!settings.earlyHandIn && now.getTime() < deadline.getTime()) return 'set_round_hand_in_closed';
    return 'close';
}

type ScoringSettings = Pick<SetSettings, 'codePolicy' | 'late'>;
type CodeScore = Pick<CodeAttempt, 'score' | 'acceptedAt' | 'recordId' | 'status'>;
type ScoredAnswer = Pick<OfficialAnswer, 'pid' | 'rawScore' | 'acceptedAt' | 'status' | 'rid'>;

export function compareCodeAttempts(left: CodeAttempt, right: CodeAttempt): number {
    const time = left.acceptedAt.getTime() - right.acceptedAt.getTime();
    if (time) return time;
    // A newly accepted submission follows any migrated ones with the same timestamp.
    const order = (left.legacyAcmOrder ?? Number.MAX_SAFE_INTEGER) - (right.legacyAcmOrder ?? Number.MAX_SAFE_INTEGER);
    return order || left.recordId.localeCompare(right.recordId);
}

function orderedAttempts(attempts: readonly CodeAttempt[], compare = compareCodeAttempts) {
    return attempts.filter(({ status }) => status !== STATUS.STATUS_CANCELED && status !== STATUS.STATUS_IGNORED).sort(compare);
}

function scored({ acceptedAt, recordId, status }: CodeAttempt, score: number): CodeScore {
    return { score, acceptedAt, recordId, status };
}

function acmScore(ordered: readonly CodeAttempt[]): CodeScore | null {
    if (!ordered.length) return null;
    const solved = ordered.find(({ status }) => status === STATUS.STATUS_ACCEPTED);
    return solved ? scored(solved, 1) : scored(ordered[ordered.length - 1], 0);
}

function winningSubtasks(settings: ScoringSettings, ordered: readonly CodeAttempt[]) {
    const subtasks = new Map<string, CodeScore>();
    for (const attempt of ordered) {
        for (const [key, subtask] of Object.entries(attempt.subtasks ?? {})) {
            const current = subtasks.get(key);
            const score = effectiveScore(settings, subtask.score, attempt.acceptedAt);
            if (!current || score > current.score) {
                subtasks.set(key, { score, status: subtask.status, acceptedAt: attempt.acceptedAt, recordId: attempt.recordId });
            }
        }
    }
    return subtasks;
}

function* scoredAttempts(settings: ScoringSettings, ordered: readonly CodeAttempt[]) {
    let tries = 0;
    for (const attempt of ordered) {
        let raw = attempt.score;
        if (settings.codePolicy === 'retry_decay') {
            const valid = attempt.status !== STATUS.STATUS_COMPILE_ERROR && attempt.status !== STATUS.STATUS_FORMAT_ERROR;
            if (valid) tries += 1;
            raw = valid ? Math.round(Math.max(0.7, 0.95 ** (tries - 1)) * raw) : 0;
        }
        yield scored(attempt, effectiveScore(settings, raw, attempt.acceptedAt));
    }
}

/** Retain the original attempt order for retry penalties and the first winner of each tied subtask. */
export function codeScoreBreakdown(settings: ScoringSettings, attempts: readonly CodeAttempt[], compare = compareCodeAttempts) {
    const ordered = orderedAttempts(attempts, compare);
    return {
        scores: new Map(Array.from(scoredAttempts(settings, ordered), (item) => [item.recordId, item.score] as const)),
        subtasks: settings.codePolicy === 'subtask_best' ? winningSubtasks(settings, ordered) : new Map<string, CodeScore>(),
    };
}

export function codeScoreForProblem(settings: ScoringSettings, attempts: readonly CodeAttempt[]): CodeScore | null {
    const ordered = orderedAttempts(attempts);
    if (settings.codePolicy === 'acm') return acmScore(ordered);
    if (!ordered.length) return null;
    if (settings.codePolicy === 'last') {
        const last = ordered[ordered.length - 1];
        return scored(last, effectiveScore(settings, last.score, last.acceptedAt));
    }
    if (settings.codePolicy === 'subtask_best') {
        const subtasks = winningSubtasks(settings, ordered);
        if (subtasks.size) {
            let score = 0;
            let status = Number.NEGATIVE_INFINITY;
            let { acceptedAt, recordId } = ordered[0];
            for (const subtask of subtasks.values()) {
                score += subtask.score;
                status = Math.max(status, subtask.status);
                if (subtask.acceptedAt >= acceptedAt) ({ acceptedAt, recordId } = subtask);
            }
            return { score, acceptedAt, recordId, status };
        }
    }
    let best: CodeScore | null = null;
    for (const entry of scoredAttempts(settings, ordered)) {
        if (!best || entry.score > best.score) best = entry;
    }
    return best;
}

export interface ProblemScore {
    pid: number;
    score: number;
    acceptedAt: Date | null;
    status: number;
    recordId?: string;
    penaltySeconds?: number;
    elapsedSeconds?: number;
    wrongAttempts?: number;
}

export function roundTotal(
    settings: ScoringSettings,
    paperPids: readonly number[],
    answers: readonly ScoredAnswer[],
    attempts: readonly CodeAttempt[],
    weights: ReadonlyMap<number, number>,
    codePids: ReadonlySet<number>,
    roundStartedAt: Date,
    points?: SetPaperPoints,
): { total: number; problems: ProblemScore[]; accept: number; penaltySeconds: number } {
    const attemptsByPid = new Map<number, CodeAttempt[]>();
    for (const attempt of attempts) {
        const { pid } = attempt;
        const group = attemptsByPid.get(pid);
        if (group) group.push(attempt);
        else attemptsByPid.set(pid, [attempt]);
    }
    const answerByPid = new Map<number, ScoredAnswer>();
    for (const answer of answers) {
        if (!answerByPid.has(answer.pid)) answerByPid.set(answer.pid, answer);
    }
    const problems: ProblemScore[] = [];
    let total = 0;
    let accept = 0;
    let penaltySeconds = 0;
    for (const pid of paperPids) {
        const weight = (weights.get(pid) ?? 100) / 100;
        const entry = points && settings.codePolicy !== 'acm' ? paperPointEntry(points, pid) : null;
        if (entry?.excluded) continue;
        if (settings.codePolicy === 'acm') {
            if (!codePids.has(pid)) continue;
            const problemAttempts = orderedAttempts(attemptsByPid.get(pid) ?? []);
            const picked = acmScore(problemAttempts);
            const winning = picked?.score === 1 ? problemAttempts.find((attempt) => attempt.recordId === picked.recordId) : undefined;
            const wrongBefore = problemAttempts.filter((attempt) =>
                ![STATUS.STATUS_ACCEPTED, STATUS.STATUS_COMPILE_ERROR, STATUS.STATUS_FORMAT_ERROR].includes(attempt.status)
                && (!winning || compareCodeAttempts(attempt, winning) < 0)).length;
            const elapsedSeconds = picked ? Math.max(0, Math.floor((picked.acceptedAt.getTime() - roundStartedAt.getTime()) / 1000)) : 0;
            if (picked?.score === 1) {
                accept += 1;
                penaltySeconds += elapsedSeconds + wrongBefore * 20 * 60;
            }
            problems.push({ pid, score: picked?.score ?? 0, acceptedAt: picked?.acceptedAt ?? null,
                status: picked?.status ?? STATUS.STATUS_WAITING,
                ...(picked ? { recordId: picked.recordId } : {}),
                penaltySeconds: wrongBefore * 20 * 60, elapsedSeconds, wrongAttempts: wrongBefore });
            continue;
        }
        if (codePids.has(pid)) {
            const picked = codeScoreForProblem(settings, attemptsByPid.get(pid) ?? []);
            const raw = picked?.score ?? 0;
            const score = entry ? paperAward(entry, raw) : raw * weight;
            total += score;
            problems.push({ pid, score, acceptedAt: picked?.acceptedAt ?? null, status: picked?.status ?? STATUS.STATUS_WAITING,
                ...(picked ? { recordId: picked.recordId } : {}) });
            continue;
        }
        const answer = answerByPid.get(pid);
        const raw = answer ? effectiveScore(settings, answer.rawScore, answer.acceptedAt) : 0;
        const score = entry ? paperAward(entry, raw) : raw * weight;
        total += score;
        problems.push({ pid, score, acceptedAt: answer?.acceptedAt ?? null,
            ...(answer?.rid ? { recordId: answer.rid } : {}),
            status: answer ? answer.status ?? (answer.rawScore >= 100 ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER) : STATUS.STATUS_WAITING });
    }
    if (settings.codePolicy === 'acm') return { total: accept, problems, accept, penaltySeconds };
    return { total: points ? roundPaperPoints(total) : total, problems, accept, penaltySeconds };
}

export function selectRound<R extends StoredRound>(settings: SetSettings, rounds: readonly R[]): R | null {
    const closed = rounds.filter((round) => round.state === 'closed');
    const pool = closed.length ? closed : rounds.filter((round) => round.state === 'open');
    if (!pool.length) return null;
    if (settings.retake.pick === 'last_round') {
        return pool.reduce((best, round) => (round.roundNo > best.roundNo ? round : best));
    }
    return pool.reduce((best, round) => {
        if (round.total > best.total) return round;
        if (settings.codePolicy === 'acm' && round.total === best.total
            && (round.penaltySeconds ?? 0) < (best.penaltySeconds ?? 0)) return round;
        if (settings.codePolicy === 'acm' && round.total === best.total
            && (round.penaltySeconds ?? 0) > (best.penaltySeconds ?? 0)) return best;
        if (round.total === best.total && round.roundNo < best.roundNo) return round;
        return best;
    });
}

export function roundPassed(settings: SetSettings, total: number): boolean {
    if (settings.retake.passScore === null) return false;
    return total >= settings.retake.passScore;
}

export function feedbackOpen(
    when: SetSettings['feedback']['objective']['when'],
    gradesReleased: boolean,
    now: Date,
    roundClosedAt: Date | null,
    finalEnd: Date,
    contestAfterDeadlineOpen?: boolean,
): boolean {
    if (when === 'immediate') return true;
    if (when === 'after_round') return roundClosedAt !== null && now.getTime() >= roundClosedAt.getTime();
    if (when === 'after_deadline') {
        if (contestAfterDeadlineOpen !== undefined) {
            return contestAfterDeadlineOpen && now.getTime() >= finalEnd.getTime();
        }
        return now.getTime() >= finalEnd.getTime();
    }
    return gradesReleased;
}

export const RECALC_CONCURRENCY = 8;

export function recalcChunks<T>(items: readonly T[], size = RECALC_CONCURRENCY): T[][] {
    if (!Number.isInteger(size) || size < 1) throw new TypeError('set_round_not_open');
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
    return chunks;
}

export function quotasOrNull(settings: SetSettings): ExamPaperQuotas | null {
    return settings.draw.enabled ? settings.draw.quotas : null;
}
