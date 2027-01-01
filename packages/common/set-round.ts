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
import {
    effectiveJudgeMax,
    paperAwardForAttempt,
    paperPointEntry,
    roundPaperPoints,
    type SetPaperPoints,
    type SetProblemPoints,
} from './set-points';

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
    judgeMaxScore?: number;
    status?: number;
    rid?: string;
    judgeResult?: Readonly<Record<string, 'correct' | 'wrong' | 'partial'>>;
}

export interface CodeAttempt {
    pid: number;
    acceptedAt: Date;
    score: number;
    judgeMaxScore?: number;
    status: number;
    recordId: string;
    legacyAcmOrder?: number;
    subtasks?: Readonly<Record<string, { score: number; maxScore?: number; status: number }>>;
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
    judgeMaxScore?: number;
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
            ...(item.judgeMaxScore === undefined ? {} : { judgeMaxScore: item.judgeMaxScore }),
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
export type CodeScore = Pick<CodeAttempt, 'score' | 'acceptedAt' | 'recordId' | 'status'>;
type ScoredAnswer = Pick<OfficialAnswer, 'pid' | 'rawScore' | 'judgeMaxScore' | 'acceptedAt' | 'status' | 'rid'>;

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

function attemptDenom(attempt: Pick<CodeAttempt, 'judgeMaxScore'>, entry: SetProblemPoints): number {
    return effectiveJudgeMax(attempt.judgeMaxScore, entry.rawMax);
}

function isHigherRatio(candNum: number, candDenom: number, bestNum: number, bestDenom: number): boolean {
    if (candNum <= 0) return false;
    if (bestNum <= 0) return true;
    if (candDenom === bestDenom) return candNum > bestNum;
    const lhs = candNum * bestDenom;
    const rhs = bestNum * candDenom;
    const diff = lhs - rhs;
    return diff > Number.EPSILON * 4 * Math.max(Math.abs(lhs), Math.abs(rhs));
}

interface WinningSubtask {
    score: number;
    denom: number;
    share: number;
    status: number;
    acceptedAt: Date;
    recordId: string;
}

function resolveWinningSubtasks(
    settings: ScoringSettings,
    ordered: readonly CodeAttempt[],
    pointEntry?: SetProblemPoints,
): { subtasks: Map<string, WinningSubtask>; sameDenom: boolean; commonDenom: number } {
    const subtasks = new Map<string, WinningSubtask>();
    if (!pointEntry) {
        for (const attempt of ordered) {
            for (const [key, subtask] of Object.entries(attempt.subtasks ?? {})) {
                const current = subtasks.get(key);
                const score = effectiveScore(settings, subtask.score, attempt.acceptedAt);
                if (!current || score > current.score) {
                    subtasks.set(key, {
                        score,
                        denom: 0,
                        share: 0,
                        status: subtask.status,
                        acceptedAt: attempt.acceptedAt,
                        recordId: attempt.recordId,
                    });
                }
            }
        }
        return { subtasks, sameDenom: true, commonDenom: 0 };
    }
    const withSubtasks = ordered.filter((attempt) => attempt.subtasks && Object.keys(attempt.subtasks).length > 0);
    if (!withSubtasks.length) {
        return { subtasks, sameDenom: true, commonDenom: pointEntry.rawMax };
    }
    const commonDenom = attemptDenom(withSubtasks[0], pointEntry);
    const sameDenom = withSubtasks.every((attempt) => attemptDenom(attempt, pointEntry) === commonDenom);
    for (const attempt of withSubtasks) {
        const denom = attemptDenom(attempt, pointEntry);
        for (const [key, subtask] of Object.entries(attempt.subtasks ?? {})) {
            const current = subtasks.get(key);
            const score = effectiveScore(settings, subtask.score, attempt.acceptedAt);
            const share = score <= 0 ? 0 : score / denom;
            const better = !current || (sameDenom ? score > current.score : isHigherRatio(score, denom, current.score, current.denom));
            if (better) {
                subtasks.set(key, {
                    score,
                    denom,
                    share,
                    status: subtask.status,
                    acceptedAt: attempt.acceptedAt,
                    recordId: attempt.recordId,
                });
            }
        }
    }
    return { subtasks, sameDenom, commonDenom };
}

function winningSubtasks(settings: ScoringSettings, ordered: readonly CodeAttempt[], pointEntry?: SetProblemPoints): Map<string, CodeScore> {
    const { subtasks } = resolveWinningSubtasks(settings, ordered, pointEntry);
    const projected = new Map<string, CodeScore>();
    for (const [key, item] of subtasks) {
        let score: number;
        if (!pointEntry) {
            score = item.score;
        } else if (pointEntry.excluded) {
            score = 0;
        } else {
            if (!Number.isFinite(item.score)) throw new TypeError('set_points_invalid');
            score = item.score <= 0 ? 0 : item.share * pointEntry.points;
            if (!Number.isFinite(score)) throw new TypeError('set_points_invalid');
        }
        projected.set(key, { score, status: item.status, acceptedAt: item.acceptedAt, recordId: item.recordId });
    }
    return projected;
}

interface ScoredAttemptEntry {
    attempt: CodeAttempt;
    score: number;
    compareNum: number;
    compareDenom: number;
}

function* scoredAttempts(
    settings: ScoringSettings,
    ordered: readonly CodeAttempt[],
    pointEntry?: SetProblemPoints,
): Generator<ScoredAttemptEntry> {
    const useLegacyRetryRound =
        settings.codePolicy === 'retry_decay'
        && (!pointEntry
            || ordered
                .filter(
                    (attempt) =>
                        attempt.status !== STATUS.STATUS_COMPILE_ERROR
                        && attempt.status !== STATUS.STATUS_FORMAT_ERROR
                        && (attempt.status !== STATUS.STATUS_SYSTEM_ERROR || !Number.isFinite(attempt.score) || attempt.score > 0),
                )
                .every((attempt) => attemptDenom(attempt, pointEntry) === 100));
    let tries = 0;
    for (const attempt of ordered) {
        if (settings.codePolicy === 'retry_decay') {
            const valid = attempt.status !== STATUS.STATUS_COMPILE_ERROR && attempt.status !== STATUS.STATUS_FORMAT_ERROR;
            if (valid) tries += 1;
            const decay = valid ? Math.max(0.7, 0.95 ** (tries - 1)) : 0;
            if (!pointEntry) {
                const raw = valid ? Math.round(decay * attempt.score) : 0;
                const eff = effectiveScore(settings, raw, attempt.acceptedAt);
                yield { attempt, score: eff, compareNum: eff, compareDenom: 1 };
                continue;
            }
            if (useLegacyRetryRound) {
                const raw = valid ? Math.round(decay * attempt.score) : 0;
                const eff = effectiveScore(settings, raw, attempt.acceptedAt);
                yield { attempt, score: paperAwardForAttempt(pointEntry, eff, 100), compareNum: eff, compareDenom: 100 };
                continue;
            }
            if (!pointEntry.excluded && valid && !Number.isFinite(attempt.score)) throw new TypeError('set_points_invalid');
            const denom = attemptDenom(attempt, pointEntry);
            const late = lateCoefficient(settings, attempt.acceptedAt);
            const eff = valid ? decay * attempt.score * late : 0;
            const paper =
                pointEntry.excluded || eff <= 0 ? 0 : roundPaperPoints(decay * (attempt.score / denom) * late * pointEntry.points);
            yield { attempt, score: paper, compareNum: eff, compareDenom: denom };
            continue;
        }
        const eff = effectiveScore(settings, attempt.score, attempt.acceptedAt);
        if (!pointEntry) {
            yield { attempt, score: eff, compareNum: eff, compareDenom: 1 };
            continue;
        }
        const denom = attemptDenom(attempt, pointEntry);
        yield { attempt, score: paperAwardForAttempt(pointEntry, eff, attempt.judgeMaxScore), compareNum: eff, compareDenom: denom };
    }
}

/** Retain the original attempt order for retry penalties and the first winner of each tied subtask. */
export function codeScoreBreakdown(
    settings: ScoringSettings,
    attempts: readonly CodeAttempt[],
    compare = compareCodeAttempts,
    pointEntry?: SetProblemPoints,
) {
    const ordered = orderedAttempts(attempts, compare);
    return {
        scores: new Map(Array.from(scoredAttempts(settings, ordered, pointEntry), (item) => [item.attempt.recordId, item.score] as const)),
        subtasks: settings.codePolicy === 'subtask_best' ? winningSubtasks(settings, ordered, pointEntry) : new Map<string, CodeScore>(),
    };
}

export function codeScoreForProblem(
    settings: ScoringSettings,
    attempts: readonly CodeAttempt[],
    pointEntry?: SetProblemPoints,
): CodeScore | null {
    const ordered = orderedAttempts(attempts);
    if (settings.codePolicy === 'acm') return acmScore(ordered);
    if (!ordered.length) return null;
    if (settings.codePolicy === 'last') {
        const last = ordered[ordered.length - 1];
        const raw = effectiveScore(settings, last.score, last.acceptedAt);
        return scored(last, pointEntry ? paperAwardForAttempt(pointEntry, raw, last.judgeMaxScore) : raw);
    }
    if (settings.codePolicy === 'subtask_best') {
        const { subtasks, sameDenom, commonDenom } = resolveWinningSubtasks(settings, ordered, pointEntry);
        if (subtasks.size) {
            let status = Number.NEGATIVE_INFINITY;
            let { acceptedAt, recordId } = ordered[0];
            if (!pointEntry || sameDenom) {
                let rawTotal = 0;
                for (const subtask of subtasks.values()) {
                    rawTotal += subtask.score;
                    status = Math.max(status, subtask.status);
                    if (subtask.acceptedAt >= acceptedAt) ({ acceptedAt, recordId } = subtask);
                }
                const score = pointEntry ? paperAwardForAttempt(pointEntry, rawTotal, commonDenom) : rawTotal;
                return { score, acceptedAt, recordId, status };
            }
            let totalShare = 0;
            for (const subtask of subtasks.values()) {
                totalShare += subtask.share;
                status = Math.max(status, subtask.status);
                if (subtask.acceptedAt >= acceptedAt) ({ acceptedAt, recordId } = subtask);
            }
            if (!Number.isFinite(totalShare)) throw new TypeError('set_points_invalid');
            const clamped = Math.min(1, totalShare);
            const score = pointEntry.excluded || clamped <= 0 ? 0 : roundPaperPoints(clamped * pointEntry.points);
            return { score, acceptedAt, recordId, status };
        }
    }
    let best: ScoredAttemptEntry | null = null;
    for (const entry of scoredAttempts(settings, ordered, pointEntry)) {
        const better = !best
            || (best.compareDenom === entry.compareDenom
                ? entry.compareNum > best.compareNum
                : isHigherRatio(entry.compareNum, entry.compareDenom, best.compareNum, best.compareDenom));
        if (better) best = entry;
    }
    return best ? scored(best.attempt, best.score) : null;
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
            const picked = codeScoreForProblem(settings, attemptsByPid.get(pid) ?? [], entry ?? undefined);
            const score = entry ? (picked?.score ?? 0) : (picked?.score ?? 0) * weight;
            total += score;
            problems.push({ pid, score, acceptedAt: picked?.acceptedAt ?? null, status: picked?.status ?? STATUS.STATUS_WAITING,
                ...(picked ? { recordId: picked.recordId } : {}) });
            continue;
        }
        const answer = answerByPid.get(pid);
        const raw = answer ? effectiveScore(settings, answer.rawScore, answer.acceptedAt) : 0;
        const score = entry ? paperAwardForAttempt(entry, raw, answer?.judgeMaxScore) : raw * weight;
        const fullScore = effectiveJudgeMax(answer?.judgeMaxScore, entry && entry.rawMax > 0 ? entry.rawMax : 100);
        total += score;
        problems.push({ pid, score, acceptedAt: answer?.acceptedAt ?? null,
            ...(answer?.rid ? { recordId: answer.rid } : {}),
            status: answer ? answer.status ?? (answer.rawScore >= fullScore ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER) : STATUS.STATUS_WAITING });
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
