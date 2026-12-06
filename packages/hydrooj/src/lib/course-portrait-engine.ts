import { createHash } from 'node:crypto';
import {
    PORTRAIT_ARCHETYPE_DEFAULTS,
    PORTRAIT_AWARD_TITLES,
    PORTRAIT_CLUSTER_ARCHETYPE_IDS,
    PORTRAIT_FEATURE_KEYS,
    zeroFeatureVector7,
    type CoursePortraitEmptyReason,
    type CoursePortraitMode,
    type CoursePortraitResult,
    type CoursePortraitRosterSource,
    type FeatureVector7,
    type PortraitArchetypeId,
    type PortraitArchetypeOverride,
    type PortraitAwardView,
    type PortraitClusterArchetypeId,
    type PortraitClusterView,
    type PortraitKPreference,
    type PortraitSignatureDimension,
    type PortraitSourcePurpose,
    type PortraitStudentRawMetrics,
    type PortraitStudentResult,
    type SpeedBurstFact,
} from '@hydrooj/common';
import {
    runSafePortraitNarration,
    type AnonymousClusterNarrationInput,
    type AnonymousStudentNarrationInput,
    type CoursePortraitNarrator,
} from './course-portrait-narrator';

export interface PortraitRawSubmission {
    uid: number;
    pid: number;
    at: Date;
    kind: 'code' | 'non_code';
    lang: string;
    isAc: boolean;
    codeLength: number;
}

export interface PortraitPracticeSubmission {
    uid: number;
    sourceTid?: string;
    pid: number;
    at: Date;
    isAc: boolean;
}

export interface PortraitEngineSourceInput {
    tid: string;
    optional: boolean;
    purpose: PortraitSourcePurpose;
    beginAt: Date;
    endAt: Date;
    pids: readonly number[];
    submissions: readonly PortraitRawSubmission[];
    scoresByUid: ReadonlyMap<number, number>;
    participatedUids: ReadonlySet<number>;
}

export interface ComputeCoursePortraitInput {
    courseId: string;
    courseTitle: string;
    now: Date;
    rosterSource: CoursePortraitRosterSource;
    rosterUids: readonly number[];
    sources: readonly PortraitEngineSourceInput[];
    practiceRecords?: readonly PortraitPracticeSubmission[];
    invalidSourceTids?: readonly string[];
    configRevision: number;
    requestedK: PortraitKPreference;
    archetypeOverrides?: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
    narrator?: CoursePortraitNarrator;
    narratorTimeoutMs?: number;
}

const SPEED_BURST_MIN_CODE_CHARS = 120;
const SPEED_BURST_WINDOW_MS = 180_000;
const SPEED_BURST_MIN_PROBLEMS = 3;
const KMEANS_RESTARTS = 12;
const KMEANS_MAX_ITERS = 50;
const STD_EPS = 1e-6;
const CST_OFFSET_MS = 8 * 3600_000;
const NIGHT_HOURS = new Set([23, 0, 1, 2, 3, 4]);

function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function zeros(length: number): number[] {
    return Array.from({ length }, () => 0);
}

function round4(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.round(value * 10000) / 10000;
}

function median(values: readonly number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2;
}

function isNightHourCst(at: Date): boolean {
    const shifted = new Date(at.getTime() + CST_OFFSET_MS);
    return NIGHT_HOURS.has(shifted.getUTCHours());
}

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function seedFromCourseAndUids(courseId: string, sortedUids: readonly number[], k: number): number {
    const digest = createHash('sha256')
        .update(`${courseId}:${sortedUids.join(',')}:${k}`)
        .digest();
    return digest.readUInt32LE(0);
}

function featureToArray(vec: FeatureVector7): number[] {
    return [
        vec.responsiveness,
        vec.deadlineRush,
        vec.nightOwl,
        vec.completionScore,
        vec.grit,
        vec.extension,
        vec.growthTrend,
    ];
}

function arrayToFeature(arr: readonly number[]): FeatureVector7 {
    return {
        responsiveness: round4(arr[0] ?? 0),
        deadlineRush: round4(arr[1] ?? 0),
        nightOwl: round4(arr[2] ?? 0),
        completionScore: round4(arr[3] ?? 0),
        grit: round4(arr[4] ?? 0),
        extension: round4(arr[5] ?? 0),
        growthTrend: round4(arr[6] ?? 0),
    };
}

function squaredDist(a: readonly number[], b: readonly number[]): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const diff = a[i] - b[i];
        sum += diff * diff;
    }
    return sum;
}

function euclideanDist(a: readonly number[], b: readonly number[]): number {
    return Math.sqrt(squaredDist(a, b));
}

function linearRegressionSlope(ys: readonly number[]): number {
    const n = ys.length;
    if (n < 3) return 0;
    let sumX = 0;
    let sumY = 0;
    const xs: number[] = [];
    for (let i = 0; i < n; i++) {
        const x = i / (n - 1);
        xs.push(x);
        sumX += x;
        sumY += ys[i];
    }
    const meanX = sumX / n;
    const meanY = sumY / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - meanX;
        num += dx * (ys[i] - meanY);
        den += dx * dx;
    }
    if (den < 1e-12) return 0;
    return clamp(num / den, -1, 1);
}

interface ExtractedStudent {
    uid: number;
    lowActivity: boolean;
    participatedSetCount: number;
    features: FeatureVector7;
    rawMetrics: PortraitStudentRawMetrics;
    speedBurst: SpeedBurstFact | null;
    awards: PortraitAwardView[];
    hardRecoveredProblems: number;
    acCodeProblems: number;
    optionalAvgScore: number;
}

function detectSpeedBurstForSource(submissions: readonly PortraitRawSubmission[]): {
    hit: boolean;
    maxCount: number;
    fastestSpanSec: number;
    sampleChars: number;
} {
    const byPid = new Map<number, PortraitRawSubmission[]>();
    for (const sub of submissions) {
        if (sub.kind !== 'code' || sub.lang === '_') continue;
        let list = byPid.get(sub.pid);
        if (!list) {
            list = [];
            byPid.set(sub.pid, list);
        }
        list.push(sub);
    }

    const qualifyingFirstAcs: Array<{ pid: number; atMs: number; codeLength: number }> = [];
    for (const [pid, list] of byPid) {
        list.sort((a, b) => a.at.getTime() - b.at.getTime());
        const first = list[0];
        if (!first) continue;
        if (first.isAc && first.kind === 'code' && first.lang !== '_' && first.codeLength >= SPEED_BURST_MIN_CODE_CHARS) {
            qualifyingFirstAcs.push({
                pid,
                atMs: first.at.getTime(),
                codeLength: first.codeLength,
            });
        }
    }

    if (qualifyingFirstAcs.length < SPEED_BURST_MIN_PROBLEMS) {
        return { hit: false, maxCount: 0, fastestSpanSec: 0, sampleChars: 0 };
    }

    qualifyingFirstAcs.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.pid - b.pid));

    let bestCount = 0;
    let bestSpanMs = Infinity;
    let bestSampleChars = 0;
    let left = 0;

    for (let right = 0; right < qualifyingFirstAcs.length; right++) {
        while (qualifyingFirstAcs[right].atMs - qualifyingFirstAcs[left].atMs > SPEED_BURST_WINDOW_MS) {
            left++;
        }
        const count = right - left + 1;
        if (count < SPEED_BURST_MIN_PROBLEMS) continue;
        const spanMs = qualifyingFirstAcs[right].atMs - qualifyingFirstAcs[left].atMs;
        if (count > bestCount || (count === bestCount && spanMs < bestSpanMs)) {
            bestCount = count;
            bestSpanMs = spanMs;
            let chars = 0;
            for (let idx = left + 1; idx <= right; idx++) {
                chars += qualifyingFirstAcs[idx].codeLength;
            }
            bestSampleChars = chars;
        }
    }

    if (bestCount < SPEED_BURST_MIN_PROBLEMS) {
        return { hit: false, maxCount: 0, fastestSpanSec: 0, sampleChars: 0 };
    }

    return {
        hit: true,
        maxCount: bestCount,
        fastestSpanSec: Math.max(0, Math.round(bestSpanMs / 1000)),
        sampleChars: bestSampleChars,
    };
}

function buildStudentAwards(student: Omit<ExtractedStudent, 'awards'>): PortraitAwardView[] {
    const candidates: Array<{ priority: number; award: PortraitAwardView }> = [];
    const { speedBurst, rawMetrics, hardRecoveredProblems, acCodeProblems, optionalAvgScore } = student;

    if (speedBurst) {
        candidates.push({
            priority: 100,
            award: {
                id: 'speed_burst',
                title: PORTRAIT_AWARD_TITLES.speed_burst,
                detail: `曾在 ${speedBurst.fastestSpanSec} 秒内连续一次通过 ${speedBurst.maxOneShotInWindow} 道编程题——要么是本地写完一波梭哈，要么键盘自带神秘外挂。`,
                metricValue: speedBurst.maxOneShotInWindow,
            },
        });
    }

    if (rawMetrics.optionalParticipatedCount >= 2 && optionalAvgScore >= 0.6) {
        candidates.push({
            priority: 90,
            award: {
                id: 'challenger',
                title: PORTRAIT_AWARD_TITLES.challenger,
                detail: `主动完成 ${rawMetrics.optionalParticipatedCount} 份选做拔高练习，平均得分率达 ${Math.round(optionalAvgScore * 100)}%。`,
                metricValue: rawMetrics.optionalParticipatedCount,
            },
        });
    }

    if (hardRecoveredProblems >= 3 && rawMetrics.recoveryAcRate >= 0.8) {
        candidates.push({
            priority: 85,
            award: {
                id: 'unyielding',
                title: PORTRAIT_AWARD_TITLES.unyielding,
                detail: `有 ${hardRecoveredProblems} 道难题历经 4 次以上反复调试终获通过，逆境攻克率 ${Math.round(rawMetrics.recoveryAcRate * 100)}%。`,
                metricValue: hardRecoveredProblems,
            },
        });
    }

    if (acCodeProblems >= 15 && rawMetrics.firstTryAcRate >= 0.85 && (!speedBurst || speedBurst.hitSetCount < 2)) {
        candidates.push({
            priority: 80,
            award: {
                id: 'first_try_ace',
                title: PORTRAIT_AWARD_TITLES.first_try_ace,
                detail: `累计通过 ${acCodeProblems} 道编程题，一次通过率高达 ${Math.round(rawMetrics.firstTryAcRate * 100)}%。`,
                metricValue: round4(rawMetrics.firstTryAcRate),
            },
        });
    }

    if (rawMetrics.practiceAcCount >= 3) {
        candidates.push({
            priority: 75,
            award: {
                id: 'practice_keeper',
                title: PORTRAIT_AWARD_TITLES.practice_keeper,
                detail: `作业截止后仍主动加练，累计课后补过 ${rawMetrics.practiceAcCount} 道题目。`,
                metricValue: rawMetrics.practiceAcCount,
            },
        });
    }

    if (rawMetrics.totalSubmits >= 15 && rawMetrics.nightSubmitRatio >= 0.35) {
        candidates.push({
            priority: 70,
            award: {
                id: 'night_watcher',
                title: PORTRAIT_AWARD_TITLES.night_watcher,
                detail: `在 ${rawMetrics.totalSubmits} 次提交中有 ${Math.round(rawMetrics.nightSubmitRatio * 100)}% 诞生于深夜静谧时刻。`,
                metricValue: round4(rawMetrics.nightSubmitRatio),
            },
        });
    }

    candidates.sort((a, b) => b.priority - a.priority);
    return candidates.slice(0, 2).map((item) => item.award);
}

function extractStudents(input: ComputeCoursePortraitInput): {
    extracted: ExtractedStudent[];
    closedCount: number;
    ongoingCount: number;
} {
    const nowMs = input.now.getTime();
    const closedSources = input.sources.filter((s) => nowMs >= s.endAt.getTime());
    const ongoingSources = input.sources.filter((s) => nowMs < s.endAt.getTime());
    const closedRequired = closedSources.filter((s) => !s.optional);
    const ongoingRequired = ongoingSources.filter((s) => !s.optional);
    const optionalSources = input.sources.filter((s) => s.optional);

    const sortedClosedRequired = [...closedRequired].sort((a, b) => {
        const diff = a.beginAt.getTime() - b.beginAt.getTime();
        return diff !== 0 ? diff : a.tid.localeCompare(b.tid);
    });

    const subsBySourceAndUid = new Map<string, Map<number, PortraitRawSubmission[]>>();
    for (const source of input.sources) {
        const byUid = new Map<number, PortraitRawSubmission[]>();
        for (const sub of source.submissions) {
            let arr = byUid.get(sub.uid);
            if (!arr) {
                arr = [];
                byUid.set(sub.uid, arr);
            }
            arr.push(sub);
        }
        subsBySourceAndUid.set(source.tid, byUid);
    }

    const practiceByUid = new Map<number, PortraitPracticeSubmission[]>();
    for (const rec of input.practiceRecords ?? []) {
        let arr = practiceByUid.get(rec.uid);
        if (!arr) {
            arr = [];
            practiceByUid.set(rec.uid, arr);
        }
        arr.push(rec);
    }

    const sortedUids = [...new Set(input.rosterUids)].sort((a, b) => a - b);
    const extracted: ExtractedStudent[] = [];

    for (const uid of sortedUids) {
        const firstProgressRatios: number[] = [];
        let closedFormalSubmits = 0;
        let closedRushSubmits = 0;
        let allSubmitCount = 0;
        let nightSubmitCount = 0;
        let participatedSetCount = 0;

        let attemptedCodeProblems = 0;
        let acCodeProblems = 0;
        let firstTryAcProblems = 0;
        let recoveredProblems = 0;
        let hardRecoveredProblems = 0;
        let totalRetryCountOnRecovered = 0;
        let totalCodeAttempts = 0;

        let hitSetCount = 0;
        let bestWindowCount = 0;
        let bestWindowSpanSec = Infinity;
        let bestWindowChars = 0;

        const hasParticipatedIn = (source: PortraitEngineSourceInput): boolean => {
            if (source.participatedUids.has(uid)) return true;
            const subs = subsBySourceAndUid.get(source.tid)?.get(uid);
            return Boolean(subs && subs.length > 0);
        };

        for (const source of input.sources) {
            const subs = subsBySourceAndUid.get(source.tid)?.get(uid) ?? [];
            const participated = hasParticipatedIn(source);
            if (participated) participatedSetCount++;

            const beginMs = source.beginAt.getTime();
            const endMs = source.endAt.getTime();
            const duration = endMs - beginMs;
            const isClosed = nowMs >= endMs;

            if (subs.length > 0 && duration > 0) {
                let earliestMs = Infinity;
                for (const sub of subs) {
                    const ms = sub.at.getTime();
                    if (ms < earliestMs) earliestMs = ms;
                }
                const progress = clamp((earliestMs - beginMs) / duration, 0, 1);
                firstProgressRatios.push(progress);
            }

            const rushWindowMs = duration > 0
                ? (duration < 2 * 3600_000 ? 0.25 * duration : Math.min(0.2 * duration, 6 * 3600_000))
                : 0;

            for (const sub of subs) {
                allSubmitCount++;
                if (isNightHourCst(sub.at)) nightSubmitCount++;
                if (isClosed) {
                    closedFormalSubmits++;
                    const ms = sub.at.getTime();
                    if (duration > 0 && ms >= endMs - rushWindowMs && ms <= endMs) {
                        closedRushSubmits++;
                    }
                }
            }

            const codeByPid = new Map<number, PortraitRawSubmission[]>();
            for (const sub of subs) {
                if (sub.kind !== 'code' || sub.lang === '_') continue;
                let list = codeByPid.get(sub.pid);
                if (!list) {
                    list = [];
                    codeByPid.set(sub.pid, list);
                }
                list.push(sub);
            }

            for (const list of codeByPid.values()) {
                list.sort((a, b) => a.at.getTime() - b.at.getTime());
                attemptedCodeProblems++;
                totalCodeAttempts += list.length;
                const firstAcIdx = list.findIndex((item) => item.isAc);
                if (firstAcIdx >= 0) {
                    acCodeProblems++;
                    if (firstAcIdx === 0) {
                        firstTryAcProblems++;
                    } else {
                        recoveredProblems++;
                        const attemptsUsed = firstAcIdx + 1;
                        totalRetryCountOnRecovered += attemptsUsed;
                        if (attemptsUsed >= 4) hardRecoveredProblems++;
                    }
                }
            }

            const burst = detectSpeedBurstForSource(subs);
            if (burst.hit) {
                hitSetCount++;
                if (
                    burst.maxCount > bestWindowCount
                    || (burst.maxCount === bestWindowCount && burst.fastestSpanSec < bestWindowSpanSec)
                ) {
                    bestWindowCount = burst.maxCount;
                    bestWindowSpanSec = burst.fastestSpanSec;
                    bestWindowChars = burst.sampleChars;
                }
            }
        }

        const practiceSubs = practiceByUid.get(uid) ?? [];
        const practiceAcKeys = new Set<string>();
        for (const rec of practiceSubs) {
            allSubmitCount++;
            if (isNightHourCst(rec.at)) nightSubmitCount++;
            if (rec.isAc) {
                practiceAcKeys.add(`${rec.sourceTid ?? 'global'}:${rec.pid}`);
            }
        }
        const practiceAcCount = practiceAcKeys.size;

        const participatedClosedReq = closedRequired.filter((s) => hasParticipatedIn(s));
        const closedRequiredCount = closedRequired.length;
        const participatedRequiredCount = participatedClosedReq.length;

        let completionScore = 0;
        let avgScoreRatio = 0;
        if (closedRequiredCount > 0) {
            const participationRate = participatedRequiredCount / closedRequiredCount;
            let scoreSum = 0;
            for (const s of closedRequired) {
                scoreSum += clamp(s.scoresByUid.get(uid) ?? 0, 0, 1);
            }
            avgScoreRatio = scoreSum / closedRequiredCount;
            completionScore = clamp(0.4 * participationRate + 0.6 * avgScoreRatio, 0, 1);
        } else if (ongoingRequired.length > 0) {
            const participatedOngoing = ongoingRequired.filter((s) => hasParticipatedIn(s));
            if (participatedOngoing.length > 0) {
                let scoreSum = 0;
                for (const s of participatedOngoing) {
                    scoreSum += clamp(s.scoresByUid.get(uid) ?? 0, 0, 1);
                }
                avgScoreRatio = scoreSum / participatedOngoing.length;
                const ongoingPartRate = participatedOngoing.length / ongoingRequired.length;
                completionScore = clamp(0.4 * ongoingPartRate + 0.6 * avgScoreRatio, 0, 1);
            }
        }

        const responsiveness = firstProgressRatios.length > 0 ? clamp(1 - median(firstProgressRatios), 0, 1) : 0;
        const deadlineRushRatio = closedFormalSubmits > 0 ? clamp(closedRushSubmits / closedFormalSubmits, 0, 1) : 0;
        const nightSubmitRatio = allSubmitCount > 0 ? clamp(nightSubmitCount / allSubmitCount, 0, 1) : 0;

        const firstTryAcRate = attemptedCodeProblems > 0 ? clamp(firstTryAcProblems / attemptedCodeProblems, 0, 1) : 0;
        const initiallyFailed = attemptedCodeProblems - firstTryAcProblems;
        const recoveryAcRate = initiallyFailed > 0 ? clamp(recoveredProblems / initiallyFailed, 0, 1) : 0;
        const avgAttemptsPerProblem = attemptedCodeProblems > 0 ? round4(totalCodeAttempts / attemptedCodeProblems) : 0;

        let grit = 0;
        if (attemptedCodeProblems > 0 && initiallyFailed === 0) {
            grit = 0.5;
        } else if (initiallyFailed > 0) {
            const avgRetry = recoveredProblems > 0 ? totalRetryCountOnRecovered / recoveredProblems : 1;
            const effortDepth = recoveredProblems > 0 ? clamp((avgRetry - 1) / 5, 0, 1) : 0;
            grit = clamp(0.65 * recoveryAcRate + 0.35 * effortDepth, 0, 1);
        }

        const participatedOptional = optionalSources.filter((s) => hasParticipatedIn(s));
        const optionalParticipatedCount = participatedOptional.length;
        const optionalAvgScore = optionalParticipatedCount > 0
            ? participatedOptional.reduce((sum, s) => sum + clamp(s.scoresByUid.get(uid) ?? 0, 0, 1), 0) / optionalParticipatedCount
            : 0;
        const practiceScore = Math.min(practiceAcCount / 5, 1);
        const extension = optionalSources.length > 0
            ? clamp(0.65 * (optionalParticipatedCount / optionalSources.length) + 0.35 * practiceScore, 0, 1)
            : practiceScore;

        const chronologicalParticipatedScores: number[] = [];
        for (const s of sortedClosedRequired) {
            if (hasParticipatedIn(s)) {
                chronologicalParticipatedScores.push(clamp(s.scoresByUid.get(uid) ?? 0, 0, 1));
            }
        }
        const growthTrend = chronologicalParticipatedScores.length >= 3
            ? linearRegressionSlope(chronologicalParticipatedScores)
            : 0;

        const lowActivity = allSubmitCount === 0 || (closedSources.length >= 2 && participatedSetCount < 2);

        const speedBurst: SpeedBurstFact | null = hitSetCount > 0
            ? {
                  hitSetCount,
                  maxOneShotInWindow: bestWindowCount,
                  fastestSpanSec: bestWindowSpanSec,
                  sampleChars: bestWindowChars,
              }
            : null;

        const features: FeatureVector7 = {
            responsiveness: round4(responsiveness),
            deadlineRush: round4(deadlineRushRatio),
            nightOwl: round4(nightSubmitRatio),
            completionScore: round4(completionScore),
            grit: round4(grit),
            extension: round4(extension),
            growthTrend: round4(growthTrend),
        };

        const rawMetrics: PortraitStudentRawMetrics = {
            closedRequiredCount,
            participatedRequiredCount,
            avgScoreRatio: round4(avgScoreRatio),
            firstTryAcRate: round4(firstTryAcRate),
            recoveryAcRate: round4(recoveryAcRate),
            avgAttemptsPerProblem,
            deadlineRushRatio: round4(deadlineRushRatio),
            nightSubmitRatio: round4(nightSubmitRatio),
            optionalParticipatedCount,
            practiceAcCount,
            totalSubmits: allSubmitCount,
        };

        const baseStudent: Omit<ExtractedStudent, 'awards'> = {
            uid,
            lowActivity,
            participatedSetCount,
            features,
            rawMetrics,
            speedBurst,
            hardRecoveredProblems,
            acCodeProblems,
            optionalAvgScore,
        };

        extracted.push({
            ...baseStudent,
            awards: buildStudentAwards(baseStudent),
        });
    }

    return {
        extracted,
        closedCount: closedSources.length,
        ongoingCount: ongoingSources.length,
    };
}

function standardizeMatrix(vectors: readonly FeatureVector7[]): {
    means: number[];
    stds: number[];
    zMatrix: number[][];
} {
    const n = vectors.length;
    const dim = 7;
    if (n === 0) {
        return {
            means: zeros(dim),
            stds: zeros(dim),
            zMatrix: [],
        };
    }
    const raw = vectors.map(featureToArray);
    const means = zeros(dim);
    const stds = zeros(dim);

    for (let j = 0; j < dim; j++) {
        let sum = 0;
        for (let i = 0; i < n; i++) sum += raw[i][j];
        means[j] = sum / n;
    }
    for (let j = 0; j < dim; j++) {
        let sq = 0;
        for (let i = 0; i < n; i++) {
            const d = raw[i][j] - means[j];
            sq += d * d;
        }
        stds[j] = Math.sqrt(sq / n);
    }

    const zMatrix = raw.map((row) =>
        row.map((val, j) => (stds[j] < STD_EPS ? 0 : (val - means[j]) / stds[j])),
    );
    return { means, stds, zMatrix };
}

function candidateKs(activeCount: number, requestedK: PortraitKPreference): number[] {
    if (activeCount < 8) return [];
    if (requestedK !== 'auto' && activeCount >= 2 * requestedK) {
        return [requestedK];
    }
    if (activeCount < 20) {
        const upper = Math.min(4, Math.floor(activeCount / 3));
        const ks: number[] = [];
        for (let k = 2; k <= upper; k++) ks.push(k);
        return ks.length > 0 ? ks : [2];
    }
    const autoKs = [4, 5, 6].filter((k) => activeCount >= 2 * k);
    return autoKs.length > 0 ? autoKs : [Math.min(4, Math.floor(activeCount / 2))];
}

interface KMeansSolution {
    k: number;
    assignments: number[];
    centroidsZ: number[][];
    sse: number;
    silhouette: number;
}

function initKMeansPlusPlus(zMatrix: readonly number[][], k: number, rng: () => number): number[][] {
    const n = zMatrix.length;
    const chosenIndices: number[] = [];
    const first = Math.min(n - 1, Math.floor(rng() * n));
    chosenIndices.push(first);

    const minDistSq = Array.from({ length: n }, () => Infinity);
    while (chosenIndices.length < k) {
        const lastCenter = zMatrix[chosenIndices[chosenIndices.length - 1]];
        let totalWeight = 0;
        for (let i = 0; i < n; i++) {
            const d2 = squaredDist(zMatrix[i], lastCenter);
            if (d2 < minDistSq[i]) minDistSq[i] = d2;
            totalWeight += minDistSq[i];
        }
        if (totalWeight <= 1e-12) {
            let picked = 0;
            while (chosenIndices.includes(picked) && picked < n - 1) picked++;
            chosenIndices.push(picked);
            continue;
        }
        let target = rng() * totalWeight;
        let nextIdx = n - 1;
        for (let i = 0; i < n; i++) {
            target -= minDistSq[i];
            if (target <= 0) {
                nextIdx = i;
                break;
            }
        }
        chosenIndices.push(nextIdx);
    }

    return chosenIndices.map((idx) => [...zMatrix[idx]]);
}

function computeSilhouette(zMatrix: readonly number[][], assignments: readonly number[], k: number): number {
    const n = zMatrix.length;
    if (n <= k || k < 2) return 0;

    const clusterMembers: number[][] = Array.from({ length: k }, () => []);
    for (let i = 0; i < n; i++) {
        clusterMembers[assignments[i]].push(i);
    }
    if (clusterMembers.some((m) => m.length === 0)) return -1;

    let totalSil = 0;
    for (let i = 0; i < n; i++) {
        const ownCluster = assignments[i];
        const ownMembers = clusterMembers[ownCluster];
        let a = 0;
        if (ownMembers.length > 1) {
            let sum = 0;
            for (const j of ownMembers) {
                if (j !== i) sum += euclideanDist(zMatrix[i], zMatrix[j]);
            }
            a = sum / (ownMembers.length - 1);
        }

        let b = Infinity;
        for (let c = 0; c < k; c++) {
            if (c === ownCluster) continue;
            const members = clusterMembers[c];
            if (members.length === 0) continue;
            let sum = 0;
            for (const j of members) {
                sum += euclideanDist(zMatrix[i], zMatrix[j]);
            }
            const avg = sum / members.length;
            if (avg < b) b = avg;
        }
        if (!Number.isFinite(b)) b = 0;
        const denom = Math.max(a, b);
        const s = denom > 1e-12 ? (b - a) / denom : 0;
        totalSil += s;
    }

    return totalSil / n;
}

function runKMeansForK(
    zMatrix: readonly number[][],
    k: number,
    seed: number,
): KMeansSolution {
    const n = zMatrix.length;
    const dim = zMatrix[0]?.length ?? 7;
    const rng = mulberry32(seed);

    let bestAssignments: number[] | null = null;
    let bestCentroids: number[][] | null = null;
    let bestSse = Infinity;

    for (let restart = 0; restart < KMEANS_RESTARTS; restart++) {
        const centroids = initKMeansPlusPlus(zMatrix, k, rng);
        const assignments = zeros(n);

        for (let iter = 0; iter < KMEANS_MAX_ITERS; iter++) {
            let changed = false;
            const counts = zeros(k);

            for (let i = 0; i < n; i++) {
                let bestC = 0;
                let bestD = Infinity;
                for (let c = 0; c < k; c++) {
                    const d = squaredDist(zMatrix[i], centroids[c]);
                    if (d < bestD) {
                        bestD = d;
                        bestC = c;
                    }
                }
                if (assignments[i] !== bestC) {
                    assignments[i] = bestC;
                    changed = true;
                }
                counts[bestC]++;
            }

            // Repair any empty cluster deterministically using farthest point from its assigned centroid
            for (let c = 0; c < k; c++) {
                if (counts[c] > 0) continue;
                let donorIdx = -1;
                let maxDist = -1;
                for (let i = 0; i < n; i++) {
                    const currentC = assignments[i];
                    if (counts[currentC] <= 1) continue;
                    const d = squaredDist(zMatrix[i], centroids[currentC]);
                    if (d > maxDist) {
                        maxDist = d;
                        donorIdx = i;
                    }
                }
                if (donorIdx >= 0) {
                    counts[assignments[donorIdx]]--;
                    assignments[donorIdx] = c;
                    counts[c]++;
                    changed = true;
                }
            }

            const sums: number[][] = Array.from({ length: k }, () => zeros(dim));
            for (let i = 0; i < n; i++) {
                const c = assignments[i];
                for (let j = 0; j < dim; j++) sums[c][j] += zMatrix[i][j];
            }
            for (let c = 0; c < k; c++) {
                if (counts[c] > 0) {
                    for (let j = 0; j < dim; j++) centroids[c][j] = sums[c][j] / counts[c];
                }
            }

            if (!changed && iter > 0) break;
        }

        const finalCounts = zeros(k);
        let sse = 0;
        for (let i = 0; i < n; i++) {
            const c = assignments[i];
            finalCounts[c]++;
            sse += squaredDist(zMatrix[i], centroids[c]);
        }

        if (finalCounts.every((cnt) => cnt > 0) && sse < bestSse - 1e-12) {
            bestSse = sse;
            bestAssignments = [...assignments];
            bestCentroids = centroids.map((row) => [...row]);
        }
    }

    if (!bestAssignments || !bestCentroids) {
        const fallbackAssignments = zMatrix.map((_, idx) => idx % k);
        const sums: number[][] = Array.from({ length: k }, () => zeros(dim));
        const counts = zeros(k);
        for (let i = 0; i < n; i++) {
            const c = fallbackAssignments[i];
            counts[c]++;
            for (let j = 0; j < dim; j++) sums[c][j] += zMatrix[i][j];
        }
        const centroids = sums.map((row, c) => row.map((v) => (counts[c] > 0 ? v / counts[c] : 0)));
        return {
            k,
            assignments: fallbackAssignments,
            centroidsZ: centroids,
            sse: 0,
            silhouette: 0,
        };
    }

    return {
        k,
        assignments: bestAssignments,
        centroidsZ: bestCentroids,
        sse: bestSse,
        silhouette: computeSilhouette(zMatrix, bestAssignments, k),
    };
}

export function computePca2D(
    zMatrix: readonly number[][],
    centroidsZ: readonly number[][],
): {
    points2d: Array<[number, number]>;
    centroids2d: Array<[number, number]>;
    explainedVariance: [number, number];
} {
    const n = zMatrix.length;
    const dim = 7;
    if (n === 0) {
        return { points2d: [], centroids2d: [], explainedVariance: [0, 0] };
    }

    // 7x7 sample covariance matrix
    const cov: number[][] = Array.from({ length: dim }, () => zeros(dim));
    for (let i = 0; i < n; i++) {
        for (let a = 0; a < dim; a++) {
            for (let b = a; b < dim; b++) {
                cov[a][b] += zMatrix[i][a] * zMatrix[i][b];
            }
        }
    }
    for (let a = 0; a < dim; a++) {
        for (let b = a; b < dim; b++) {
            cov[a][b] /= n;
            cov[b][a] = cov[a][b];
        }
    }

    // Symmetric Jacobi eigenvalue decomposition
    const aMat = cov.map((row) => [...row]);
    const vMat: number[][] = Array.from({ length: dim }, (_, r) =>
        Array.from({ length: dim }, (__, c) => (r === c ? 1 : 0)),
    );

    for (let sweep = 0; sweep < 100; sweep++) {
        let maxOff = 0;
        let p = 0;
        let q = 1;
        for (let i = 0; i < dim; i++) {
            for (let j = i + 1; j < dim; j++) {
                const absVal = Math.abs(aMat[i][j]);
                if (absVal > maxOff) {
                    maxOff = absVal;
                    p = i;
                    q = j;
                }
            }
        }
        if (maxOff < 1e-12) break;

        const app = aMat[p][p];
        const aqq = aMat[q][q];
        const apq = aMat[p][q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0
            ? 1 / (tau + Math.sqrt(1 + tau * tau))
            : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const cos = 1 / Math.sqrt(1 + t * t);
        const sin = t * cos;

        aMat[p][p] = app - t * apq;
        aMat[q][q] = aqq + t * apq;
        aMat[p][q] = 0;
        aMat[q][p] = 0;

        for (let k = 0; k < dim; k++) {
            if (k !== p && k !== q) {
                const akp = aMat[k][p];
                const akq = aMat[k][q];
                aMat[k][p] = cos * akp - sin * akq;
                aMat[p][k] = aMat[k][p];
                aMat[k][q] = sin * akp + cos * akq;
                aMat[q][k] = aMat[k][q];
            }
        }

        for (let k = 0; k < dim; k++) {
            const vkp = vMat[k][p];
            const vkq = vMat[k][q];
            vMat[k][p] = cos * vkp - sin * vkq;
            vMat[k][q] = sin * vkp + cos * vkq;
        }
    }

    const eigenPairs = Array.from({ length: dim }, (_, idx) => {
        const vec = Array.from({ length: dim }, (__, row) => vMat[row][idx]);
        // Canonicalize sign deterministically: largest-magnitude entry >= 0
        let maxIdx = 0;
        for (let i = 1; i < dim; i++) {
            if (Math.abs(vec[i]) > Math.abs(vec[maxIdx]) + 1e-12) maxIdx = i;
        }
        if (vec[maxIdx] < 0) {
            for (let i = 0; i < dim; i++) vec[i] = -vec[i];
        }
        return { value: Math.max(0, aMat[idx][idx]), vec };
    });

    eigenPairs.sort((left, right) => right.value - left.value);
    const totalVar = eigenPairs.reduce((sum, item) => sum + item.value, 0);
    const v1 = eigenPairs[0].vec;
    const v2 = eigenPairs[1].vec;

    const project = (row: readonly number[]): [number, number] => {
        let x = 0;
        let y = 0;
        for (let j = 0; j < dim; j++) {
            x += row[j] * v1[j];
            y += row[j] * v2[j];
        }
        return [x, y];
    };

    const rawPoints = zMatrix.map(project);
    const rawCentroids = centroidsZ.map(project);

    let maxCoord = 1e-6;
    for (const [x, y] of [...rawPoints, ...rawCentroids]) {
        if (Math.abs(x) > maxCoord) maxCoord = Math.abs(x);
        if (Math.abs(y) > maxCoord) maxCoord = Math.abs(y);
    }

    const scale = (pt: [number, number]): [number, number] => [
        round4(clamp(pt[0] / maxCoord, -1, 1)),
        round4(clamp(pt[1] / maxCoord, -1, 1)),
    ];

    const explainedVariance: [number, number] = totalVar > 1e-9
        ? [round4(eigenPairs[0].value / totalVar), round4(eigenPairs[1].value / totalVar)]
        : [0, 0];

    return {
        points2d: rawPoints.map(scale),
        centroids2d: rawCentroids.map(scale),
        explainedVariance,
    };
}

interface ClusterSignalSummary {
    centroidZ: readonly number[];
    centroidRaw: FeatureVector7;
    firstTryAcZ: number;
    attemptsZ: number;
}

function scoreArchetypeMatch(archetype: PortraitClusterArchetypeId, sig: ClusterSignalSummary): number {
    const [zResp, zRush, zNight, zComp, zGrit, zExt, zGrowth] = sig.centroidZ;
    const meanAbsZ = sig.centroidZ.reduce((sum, val) => sum + Math.abs(val), 0) / 7;

    switch (archetype) {
        case 'steady_pioneer':
            return 1.35 * zResp + 1.15 * zComp - 0.9 * zRush + 0.3 * (sig.centroidRaw.responsiveness - 0.5);
        case 'deadline_sprinter':
            return 1.65 * zRush - zResp + 0.3 * (sig.centroidRaw.deadlineRush - 0.4);
        case 'midnight_debugger':
            return 1.85 * zNight + 0.3 * (sig.centroidRaw.nightOwl - 0.3);
        case 'grit_climber':
            return 1.55 * zGrit + 0.55 * sig.attemptsZ - 0.4 * sig.firstTryAcZ;
        case 'one_shot_ace':
            return 1.55 * sig.firstTryAcZ + 0.75 * zComp - 0.55 * sig.attemptsZ;
        case 'challenge_hunter':
            return 1.65 * zExt + 0.65 * zComp;
        case 'rising_star':
            return 1.75 * zGrowth;
        case 'steady_explorer':
            return 0.55 - 0.55 * meanAbsZ;
        default:
            return 0;
    }
}

export function matchClustersToArchetypes(signals: readonly ClusterSignalSummary[]): PortraitClusterArchetypeId[] {
    const k = signals.length;
    const archetypes = PORTRAIT_CLUSTER_ARCHETYPE_IDS;
    const m = archetypes.length;
    if (k === 0) return [];
    if (k > m) throw new RangeError(`Cluster count ${k} exceeds archetype library size ${m}`);

    const scoreMatrix: number[][] = signals.map((sig) =>
        archetypes.map((arch) => scoreArchetypeMatch(arch, sig)),
    );

    const used = Array.from({ length: m }, () => false);
    const current = zeros(k);
    let bestScore = -Infinity;
    let bestAssignment: number[] = Array.from({ length: k }, (_, i) => i);

    const dfs = (clusterIdx: number, accScore: number) => {
        if (clusterIdx === k) {
            if (accScore > bestScore + 1e-12) {
                bestScore = accScore;
                bestAssignment = [...current];
            }
            return;
        }
        for (let a = 0; a < m; a++) {
            if (used[a]) continue;
            used[a] = true;
            current[clusterIdx] = a;
            dfs(clusterIdx + 1, accScore + scoreMatrix[clusterIdx][a]);
            used[a] = false;
        }
    };

    dfs(0, 0);
    return bestAssignment.map((idx) => archetypes[idx]);
}

function topSignatureDimensions(centroidZ: readonly number[]): PortraitSignatureDimension[] {
    const pairs: PortraitSignatureDimension[] = PORTRAIT_FEATURE_KEYS.map((key, idx) => ({
        key,
        zScore: round4(centroidZ[idx] ?? 0),
    }));
    pairs.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
    return pairs.slice(0, 3);
}

export async function computeCoursePortrait(input: ComputeCoursePortraitInput): Promise<CoursePortraitResult> {
    const computedAt = new Date(input.now.getTime());
    const invalidSourceTids = [...(input.invalidSourceTids ?? [])];

    if (input.sources.length === 0) {
        return {
            schemaVersion: 1,
            computedAt,
            configRevision: input.configRevision,
            mode: 'empty',
            emptyReason: 'no_sources',
            rosterSource: input.rosterSource,
            totalStudents: input.rosterUids.length,
            activeStudents: 0,
            lowActivityStudents: 0,
            closedSourceCount: 0,
            ongoingSourceCount: 0,
            invalidSourceTids,
            selectedK: 0,
            silhouette: null,
            pcaExplainedVariance: null,
            classMeans: zeroFeatureVector7(),
            clusters: [],
            students: [],
            narratorId: input.narrator?.id ?? 'local-deterministic-v1',
        };
    }

    if (input.rosterUids.length === 0) {
        const nowMs = input.now.getTime();
        const closedSourceCount = input.sources.filter((s) => nowMs >= s.endAt.getTime()).length;
        return {
            schemaVersion: 1,
            computedAt,
            configRevision: input.configRevision,
            mode: 'empty',
            emptyReason: 'no_students',
            rosterSource: input.rosterSource,
            totalStudents: 0,
            activeStudents: 0,
            lowActivityStudents: 0,
            closedSourceCount,
            ongoingSourceCount: input.sources.length - closedSourceCount,
            invalidSourceTids,
            selectedK: 0,
            silhouette: null,
            pcaExplainedVariance: null,
            classMeans: zeroFeatureVector7(),
            clusters: [],
            students: [],
            narratorId: input.narrator?.id ?? 'local-deterministic-v1',
        };
    }

    const { extracted, closedCount, ongoingCount } = extractStudents(input);
    const activeList = extracted.filter((s) => !s.lowActivity);
    const lowActivityList = extracted.filter((s) => s.lowActivity);
    const totalStudents = extracted.length;
    const activeStudents = activeList.length;
    const lowActivityStudents = lowActivityList.length;

    if (activeStudents === 0) {
        const emptyReason: CoursePortraitEmptyReason = 'no_submissions';
        const anonStudents: AnonymousStudentNarrationInput[] = extracted.map((s, idx) => ({
            anonId: `s_${String(idx + 1).padStart(3, '0')}`,
            archetypeId: 'warming_up',
            lowActivity: true,
            features: s.features,
            classMeans: zeroFeatureVector7(),
            featureStds: zeroFeatureVector7(),
            rawMetrics: s.rawMetrics,
            awards: s.awards,
        }));

        const warmingClusterInput: AnonymousClusterNarrationInput = {
            archetypeId: 'warming_up',
            defaultName: PORTRAIT_ARCHETYPE_DEFAULTS.warming_up.name,
            defaultTagline: PORTRAIT_ARCHETYPE_DEFAULTS.warming_up.tagline,
            count: lowActivityStudents,
            ratio: 1,
            centroid: zeroFeatureVector7(),
            signatureDimensions: [],
        };

        const narration = await runSafePortraitNarration({
            courseTitle: input.courseTitle,
            clusters: lowActivityStudents > 0 ? [warmingClusterInput] : [],
            students: anonStudents,
            overrides: input.archetypeOverrides,
            narrator: input.narrator,
            timeoutMs: input.narratorTimeoutMs,
        });

        const warmingCluster: PortraitClusterView[] = lowActivityStudents > 0
            ? [
                  {
                      clusterId: 'warming_up',
                      archetypeId: 'warming_up',
                      name: narration.clusterText.warming_up.name,
                      tagline: narration.clusterText.warming_up.tagline,
                      isLowActivity: true,
                      count: lowActivityStudents,
                      ratio: 1,
                      centroid: zeroFeatureVector7(),
                      centroid2d: null,
                      signatureDimensions: [],
                  },
              ]
            : [];

        return {
            schemaVersion: 1,
            computedAt,
            configRevision: input.configRevision,
            mode: 'empty',
            emptyReason,
            rosterSource: input.rosterSource,
            totalStudents,
            activeStudents: 0,
            lowActivityStudents,
            closedSourceCount: closedCount,
            ongoingSourceCount: ongoingCount,
            invalidSourceTids,
            selectedK: 0,
            silhouette: null,
            pcaExplainedVariance: null,
            classMeans: zeroFeatureVector7(),
            clusters: warmingCluster,
            students: extracted.map((s, idx) => ({
                uid: s.uid,
                clusterId: 'warming_up',
                archetypeId: 'warming_up',
                lowActivity: true,
                point2d: null,
                features: s.features,
                rawMetrics: s.rawMetrics,
                speedBurst: s.speedBurst,
                highlights: narration.studentHighlights[`s_${String(idx + 1).padStart(3, '0')}`] ?? [],
                awards: s.awards,
            })),
            narratorId: narration.narratorId,
        };
    }

    const { means, stds, zMatrix } = standardizeMatrix(activeList.map((s) => s.features));
    const classMeans = arrayToFeature(means);
    const featureStds = arrayToFeature(stds);

    let mode: CoursePortraitMode;
    let selectedK = 0;
    let silhouette: number | null = null;
    let pcaExplainedVariance: [number, number] | null = null;
    const activePoints2d = new Map<number, [number, number]>();
    const studentArchetypeByUid = new Map<number, PortraitArchetypeId>();
    const rawClusters: Array<{
        archetypeId: PortraitArchetypeId;
        isLowActivity: boolean;
        count: number;
        ratio: number;
        centroid: FeatureVector7;
        centroid2d: [number, number] | null;
        signatureDimensions: PortraitSignatureDimension[];
    }> = [];

    if (activeStudents < 8) {
        mode = 'individual_only';
        if (activeStudents >= 2) {
            const pca = computePca2D(zMatrix, []);
            pcaExplainedVariance = pca.explainedVariance;
            activeList.forEach((s, idx) => {
                activePoints2d.set(s.uid, pca.points2d[idx]);
            });
        } else {
            activePoints2d.set(activeList[0].uid, [0, 0]);
        }

        const meanFirstTry = activeList.reduce((sum, s) => sum + s.rawMetrics.firstTryAcRate, 0) / activeStudents;
        const stdFirstTry = Math.sqrt(
            activeList.reduce((sum, s) => sum + (s.rawMetrics.firstTryAcRate - meanFirstTry) ** 2, 0) / activeStudents,
        );
        const meanAttempts = activeList.reduce((sum, s) => sum + s.rawMetrics.avgAttemptsPerProblem, 0) / activeStudents;
        const stdAttempts = Math.sqrt(
            activeList.reduce((sum, s) => sum + (s.rawMetrics.avgAttemptsPerProblem - meanAttempts) ** 2, 0) / activeStudents,
        );

        activeList.forEach((s, idx) => {
            const sig: ClusterSignalSummary = {
                centroidZ: zMatrix[idx],
                centroidRaw: s.features,
                firstTryAcZ: stdFirstTry > STD_EPS ? (s.rawMetrics.firstTryAcRate - meanFirstTry) / stdFirstTry : 0,
                attemptsZ: stdAttempts > STD_EPS ? (s.rawMetrics.avgAttemptsPerProblem - meanAttempts) / stdAttempts : 0,
            };
            let bestArch: PortraitClusterArchetypeId = 'steady_explorer';
            let bestScore = -Infinity;
            for (const arch of PORTRAIT_CLUSTER_ARCHETYPE_IDS) {
                const sc = scoreArchetypeMatch(arch, sig);
                if (sc > bestScore) {
                    bestScore = sc;
                    bestArch = arch;
                }
            }
            studentArchetypeByUid.set(s.uid, bestArch);
        });
    } else {
        mode = 'clustered';
        const ks = candidateKs(activeStudents, input.requestedK);
        const sortedActiveUids = activeList.map((s) => s.uid);

        let bestSolution: KMeansSolution | null = null;
        for (const k of ks) {
            const seed = seedFromCourseAndUids(input.courseId, sortedActiveUids, k);
            const sol = runKMeansForK(zMatrix, k, seed);
            if (!bestSolution || sol.silhouette > bestSolution.silhouette + 1e-9) {
                bestSolution = sol;
            }
        }
        if (!bestSolution) throw new Error('kmeans_no_solution');

        selectedK = bestSolution.k;
        silhouette = round4(bestSolution.silhouette);

        const pca = computePca2D(zMatrix, bestSolution.centroidsZ);
        pcaExplainedVariance = pca.explainedVariance;
        activeList.forEach((s, idx) => {
            activePoints2d.set(s.uid, pca.points2d[idx]);
        });

        const meanFirstTry = activeList.reduce((sum, s) => sum + s.rawMetrics.firstTryAcRate, 0) / activeStudents;
        const stdFirstTry = Math.sqrt(
            activeList.reduce((sum, s) => sum + (s.rawMetrics.firstTryAcRate - meanFirstTry) ** 2, 0) / activeStudents,
        );
        const meanAttempts = activeList.reduce((sum, s) => sum + s.rawMetrics.avgAttemptsPerProblem, 0) / activeStudents;
        const stdAttempts = Math.sqrt(
            activeList.reduce((sum, s) => sum + (s.rawMetrics.avgAttemptsPerProblem - meanAttempts) ** 2, 0) / activeStudents,
        );

        const clusterMembers: ExtractedStudent[][] = Array.from({ length: selectedK }, () => []);
        bestSolution.assignments.forEach((cIdx, sIdx) => {
            clusterMembers[cIdx].push(activeList[sIdx]);
        });

        const signals: ClusterSignalSummary[] = clusterMembers.map((members, cIdx) => {
            const rawCentroidArr = zeros(7);
            for (const m of members) {
                const arr = featureToArray(m.features);
                for (let j = 0; j < 7; j++) rawCentroidArr[j] += arr[j];
            }
            for (let j = 0; j < 7; j++) rawCentroidArr[j] /= Math.max(1, members.length);

            const avgFirstTry = members.reduce((sum, m) => sum + m.rawMetrics.firstTryAcRate, 0) / Math.max(1, members.length);
            const avgAtt = members.reduce((sum, m) => sum + m.rawMetrics.avgAttemptsPerProblem, 0) / Math.max(1, members.length);

            return {
                centroidZ: bestSolution.centroidsZ[cIdx],
                centroidRaw: arrayToFeature(rawCentroidArr),
                firstTryAcZ: stdFirstTry > STD_EPS ? (avgFirstTry - meanFirstTry) / stdFirstTry : 0,
                attemptsZ: stdAttempts > STD_EPS ? (avgAtt - meanAttempts) / stdAttempts : 0,
            };
        });

        const matchedArchetypes = matchClustersToArchetypes(signals);

        for (let cIdx = 0; cIdx < selectedK; cIdx++) {
            const archId = matchedArchetypes[cIdx];
            const members = clusterMembers[cIdx];
            for (const m of members) {
                studentArchetypeByUid.set(m.uid, archId);
            }
            rawClusters.push({
                archetypeId: archId,
                isLowActivity: false,
                count: members.length,
                ratio: round4(members.length / totalStudents),
                centroid: signals[cIdx].centroidRaw,
                centroid2d: pca.centroids2d[cIdx],
                signatureDimensions: topSignatureDimensions(bestSolution.centroidsZ[cIdx]),
            });
        }

        // Sort active clusters descending by count, then archetypeId for deterministic presentation
        rawClusters.sort((a, b) => (b.count !== a.count ? b.count - a.count : a.archetypeId.localeCompare(b.archetypeId)));
    }

    if (lowActivityStudents > 0) {
        for (const s of lowActivityList) {
            studentArchetypeByUid.set(s.uid, 'warming_up');
        }
        const lowCentroidArr = zeros(7);
        for (const m of lowActivityList) {
            const arr = featureToArray(m.features);
            for (let j = 0; j < 7; j++) lowCentroidArr[j] += arr[j];
        }
        for (let j = 0; j < 7; j++) lowCentroidArr[j] /= lowActivityStudents;

        rawClusters.push({
            archetypeId: 'warming_up',
            isLowActivity: true,
            count: lowActivityStudents,
            ratio: round4(lowActivityStudents / totalStudents),
            centroid: arrayToFeature(lowCentroidArr),
            centroid2d: null,
            signatureDimensions: [],
        });
    }

    const clusterNarrationInputs: AnonymousClusterNarrationInput[] = rawClusters.map((c) => ({
        archetypeId: c.archetypeId,
        defaultName: PORTRAIT_ARCHETYPE_DEFAULTS[c.archetypeId].name,
        defaultTagline: PORTRAIT_ARCHETYPE_DEFAULTS[c.archetypeId].tagline,
        count: c.count,
        ratio: c.ratio,
        centroid: c.centroid,
        signatureDimensions: c.signatureDimensions,
    }));

    const studentNarrationInputs: AnonymousStudentNarrationInput[] = extracted.map((s, idx) => {
        const archId = studentArchetypeByUid.get(s.uid) ?? (s.lowActivity ? 'warming_up' : 'steady_explorer');
        return {
            anonId: `s_${String(idx + 1).padStart(3, '0')}`,
            archetypeId: archId,
            lowActivity: s.lowActivity,
            features: s.features,
            classMeans,
            featureStds,
            rawMetrics: s.rawMetrics,
            awards: s.awards,
        };
    });

    const narration = await runSafePortraitNarration({
        courseTitle: input.courseTitle,
        clusters: clusterNarrationInputs,
        students: studentNarrationInputs,
        overrides: input.archetypeOverrides,
        narrator: input.narrator,
        timeoutMs: input.narratorTimeoutMs,
    });

    const finalClusters: PortraitClusterView[] = rawClusters.map((c) => ({
        clusterId: c.archetypeId,
        archetypeId: c.archetypeId,
        name: narration.clusterText[c.archetypeId].name,
        tagline: narration.clusterText[c.archetypeId].tagline,
        isLowActivity: c.isLowActivity,
        count: c.count,
        ratio: c.ratio,
        centroid: c.centroid,
        centroid2d: c.centroid2d,
        signatureDimensions: c.signatureDimensions,
    }));

    const finalStudents: PortraitStudentResult[] = extracted.map((s, idx) => {
        const archId = studentArchetypeByUid.get(s.uid) ?? (s.lowActivity ? 'warming_up' : 'steady_explorer');
        const anonId = `s_${String(idx + 1).padStart(3, '0')}`;
        return {
            uid: s.uid,
            clusterId: archId,
            archetypeId: archId,
            lowActivity: s.lowActivity,
            point2d: s.lowActivity ? null : (activePoints2d.get(s.uid) ?? null),
            features: s.features,
            rawMetrics: s.rawMetrics,
            speedBurst: s.speedBurst,
            highlights: narration.studentHighlights[anonId] ?? [],
            awards: s.awards,
        };
    });

    return {
        schemaVersion: 1,
        computedAt,
        configRevision: input.configRevision,
        mode,
        rosterSource: input.rosterSource,
        totalStudents,
        activeStudents,
        lowActivityStudents,
        closedSourceCount: closedCount,
        ongoingSourceCount: ongoingCount,
        invalidSourceTids,
        selectedK,
        silhouette,
        pcaExplainedVariance,
        classMeans,
        clusters: finalClusters,
        students: finalStudents,
        narratorId: narration.narratorId,
    };
}
