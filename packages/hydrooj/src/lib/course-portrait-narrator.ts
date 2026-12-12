import { Logger } from '@hydrooj/utils';
import {
    isPortraitArchetypeId,
    PORTRAIT_ARCHETYPE_DEFAULTS,
    PORTRAIT_FEATURE_KEYS,
    PORTRAIT_OVERRIDE_NAME_MAX,
    PORTRAIT_OVERRIDE_TAGLINE_MAX,
    type FeatureVector7,
    type PortraitArchetypeId,
    type PortraitArchetypeOverride,
    type PortraitAwardView,
    type PortraitSignatureDimension,
    type PortraitStudentRawMetrics,
} from '@hydrooj/common';

const logger = new Logger('course-portrait-narrator');

export const LOCAL_NARRATOR_ID = 'local-deterministic-v1';

export interface AnonymousClusterNarrationInput {
    archetypeId: PortraitArchetypeId;
    defaultName: string;
    defaultTagline: string;
    count: number;
    ratio: number;
    centroid: FeatureVector7;
    signatureDimensions: PortraitSignatureDimension[];
}

export interface AnonymousStudentNarrationInput {
    anonId: string;
    archetypeId: PortraitArchetypeId;
    lowActivity: boolean;
    features: FeatureVector7;
    classMeans: FeatureVector7;
    featureStds: FeatureVector7;
    rawMetrics: PortraitStudentRawMetrics;
    awards: PortraitAwardView[];
}

export interface CoursePortraitNarrationOutput {
    clusters?: Partial<Record<PortraitArchetypeId, { name?: string; tagline?: string }>>;
    studentHighlights?: Record<string, string[]>;
}

export interface CoursePortraitNarrator {
    readonly id: string;
    narrate(input: {
        courseTitle: string;
        clusters: readonly AnonymousClusterNarrationInput[];
        students: readonly AnonymousStudentNarrationInput[];
    }): Promise<CoursePortraitNarrationOutput>;
}

const HIGHLIGHT_MAX_LEN = 120;
const HIGHLIGHT_MAX_ITEMS = 3;

function pct(ratio: number): string {
    return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function buildLowActivityHighlights(metrics: PortraitStudentRawMetrics): string[] {
    const items: string[] = [];
    if (metrics.totalSubmits === 0) {
        items.push('目前尚未产生课程作业提交记录，蓄力热身阶段随时可以出发。');
    } else {
        items.push(`目前累计提交 ${metrics.totalSubmits} 次，已完成 ${metrics.participatedRequiredCount} 次必做练习热身。`);
    }
    if (metrics.closedRequiredCount > 0) {
        items.push(`本课程已截止 ${metrics.closedRequiredCount} 份必做作业，挑一份顺手的基础题开启节奏吧。`);
    } else {
        items.push('当前课程作业仍在开放窗口内，早点动手更容易找到编程手感。');
    }
    if (metrics.practiceAcCount > 0) {
        items.push(`课后已主动补过 ${metrics.practiceAcCount} 道题目，保持这个探索势头。`);
    } else {
        items.push('遇到编译或样例报错别担心，每一次调试都是在积累经验值。');
    }
    return items.slice(0, HIGHLIGHT_MAX_ITEMS);
}

export function buildDeterministicStudentHighlights(student: AnonymousStudentNarrationInput): string[] {
    if (student.lowActivity) {
        return buildLowActivityHighlights(student.rawMetrics);
    }
    const { features, classMeans, featureStds, rawMetrics } = student;
    const zByKey: Record<keyof FeatureVector7, number> = {
        responsiveness: featureStds.responsiveness > 1e-6 ? (features.responsiveness - classMeans.responsiveness) / featureStds.responsiveness : 0,
        deadlineRush: featureStds.deadlineRush > 1e-6 ? (features.deadlineRush - classMeans.deadlineRush) / featureStds.deadlineRush : 0,
        nightOwl: featureStds.nightOwl > 1e-6 ? (features.nightOwl - classMeans.nightOwl) / featureStds.nightOwl : 0,
        completionScore: featureStds.completionScore > 1e-6 ? (features.completionScore - classMeans.completionScore) / featureStds.completionScore : 0,
        grit: featureStds.grit > 1e-6 ? (features.grit - classMeans.grit) / featureStds.grit : 0,
        extension: featureStds.extension > 1e-6 ? (features.extension - classMeans.extension) / featureStds.extension : 0,
        growthTrend: featureStds.growthTrend > 1e-6 ? (features.growthTrend - classMeans.growthTrend) / featureStds.growthTrend : 0,
    };

    const candidates: Array<{ key: string; score: number; text: string }> = [];

    for (const key of PORTRAIT_FEATURE_KEYS) {
        const z = zByKey[key];
        const absZ = Math.abs(z);
        switch (key) {
            case 'responsiveness': {
                if (features.responsiveness >= 0.65 || z >= 0.4) {
                    candidates.push({
                        key,
                        score: absZ + (features.responsiveness >= 0.75 ? 0.5 : 0),
                        text: `作业发布后平均在前 ${Math.max(1, Math.round((1 - features.responsiveness) * 100))}% 时间点就开始动手，动手响应度达 ${pct(features.responsiveness)}。`,
                    });
                } else if (z <= -0.5) {
                    candidates.push({
                        key,
                        score: absZ,
                        text: `习惯在作业窗口后半程集中发力（平均在进度 ${Math.round((1 - features.responsiveness) * 100)}% 左右开写）。`,
                    });
                }
                break;
            }
            case 'deadlineRush': {
                if (rawMetrics.deadlineRushRatio >= 0.35 || z >= 0.5) {
                    candidates.push({
                        key,
                        score: absZ + (rawMetrics.deadlineRushRatio >= 0.5 ? 0.4 : 0),
                        text: `已截止作业中有 ${pct(rawMetrics.deadlineRushRatio)} 的提交集中在截止前冲刺窗口，临场专注力拉满。`,
                    });
                } else if (rawMetrics.closedRequiredCount > 0 && rawMetrics.deadlineRushRatio <= 0.1) {
                    candidates.push({
                        key,
                        score: absZ + 0.2,
                        text: `极少拖到最后一刻，截止前压哨提交仅占 ${pct(rawMetrics.deadlineRushRatio)}，时间规划从容。`,
                    });
                }
                break;
            }
            case 'nightOwl': {
                if (rawMetrics.nightSubmitRatio >= 0.25 || z >= 0.5) {
                    candidates.push({
                        key,
                        score: absZ + (rawMetrics.nightSubmitRatio >= 0.4 ? 0.4 : 0),
                        text: `累计 ${rawMetrics.totalSubmits} 次提交里有 ${pct(rawMetrics.nightSubmitRatio)} 发生在 23:00–05:00 深夜时段。`,
                    });
                } else if (rawMetrics.totalSubmits >= 5 && rawMetrics.nightSubmitRatio === 0) {
                    candidates.push({
                        key,
                        score: absZ + 0.15,
                        text: `全部 ${rawMetrics.totalSubmits} 次提交均在白天与常规时段完成，作息相当规律。`,
                    });
                }
                break;
            }
            case 'completionScore': {
                if (rawMetrics.avgScoreRatio === null) break;
                if (rawMetrics.closedRequiredCount > 0) {
                    candidates.push({
                        key,
                        score: absZ + 0.35,
                        text: `已截止必做作业参与 ${rawMetrics.participatedRequiredCount}/${rawMetrics.closedRequiredCount} 次，平均得分率 ${pct(rawMetrics.avgScoreRatio)}。`,
                    });
                } else {
                    candidates.push({
                        key,
                        score: absZ + 0.25,
                        text: `当前参与作业平均得分率 ${pct(rawMetrics.avgScoreRatio)}，稳步推进课程练习。`,
                    });
                }
                break;
            }
            case 'grit': {
                if (rawMetrics.firstTryAcRate >= 0.8 && rawMetrics.totalSubmits >= 3) {
                    candidates.push({
                        key,
                        score: Math.max(absZ, 0.85),
                        text: `编程题一次通过率高达 ${pct(rawMetrics.firstTryAcRate)}，平均每题仅需 ${rawMetrics.avgAttemptsPerProblem.toFixed(1)} 次提交。`,
                    });
                } else if (rawMetrics.recoveryAcRate >= 0.6 || z >= 0.4) {
                    candidates.push({
                        key,
                        score: absZ + 0.35,
                        text: `首次未过的题目中有 ${pct(rawMetrics.recoveryAcRate)} 最终被死磕调通（题均尝试 ${rawMetrics.avgAttemptsPerProblem.toFixed(1)} 次）。`,
                    });
                }
                break;
            }
            case 'extension': {
                if (rawMetrics.optionalParticipatedCount > 0 || rawMetrics.practiceAcCount > 0) {
                    candidates.push({
                        key,
                        score: absZ + 0.4,
                        text: `主动挑战 ${rawMetrics.optionalParticipatedCount} 份选做拔高练习，并在课后补过 ${rawMetrics.practiceAcCount} 道题。`,
                    });
                }
                break;
            }
            case 'growthTrend': {
                if (features.growthTrend >= 0.15) {
                    candidates.push({
                        key,
                        score: absZ + 0.45,
                        text: `近期作业得分曲线呈明显上升势头（成长斜率 +${features.growthTrend.toFixed(2)}），手感渐入佳境。`,
                    });
                }
                break;
            }
            default:
                break;
        }
    }

    candidates.sort((left, right) => right.score - left.score);
    const chosen = candidates.slice(0, HIGHLIGHT_MAX_ITEMS).map((item) => item.text);

    if (chosen.length < HIGHLIGHT_MAX_ITEMS) {
        const ratio = rawMetrics.avgScoreRatio === null ? '' : `，平均得分率 ${pct(rawMetrics.avgScoreRatio)}`;
        const fallbacks = [
            rawMetrics.closedRequiredCount > 0
                ? `已参与 ${rawMetrics.participatedRequiredCount}/${rawMetrics.closedRequiredCount} 份已截止必做作业${ratio}。`
                : `累计提交 ${rawMetrics.totalSubmits} 次${ratio}。`,
            `编程题一次通过率 ${pct(rawMetrics.firstTryAcRate)}，遇到波折后攻克率 ${pct(rawMetrics.recoveryAcRate)}。`,
            `动手响应度 ${pct(features.responsiveness)}，整体学习节奏与班级均值保持同步。`,
        ];
        for (const text of fallbacks) {
            if (chosen.length >= HIGHLIGHT_MAX_ITEMS) break;
            if (!chosen.includes(text)) chosen.push(text);
        }
    }

    return chosen.slice(0, HIGHLIGHT_MAX_ITEMS);
}

export class LocalDeterministicNarrator implements CoursePortraitNarrator {
    readonly id = LOCAL_NARRATOR_ID;

    async narrate(input: {
        courseTitle: string;
        clusters: readonly AnonymousClusterNarrationInput[];
        students: readonly AnonymousStudentNarrationInput[];
    }): Promise<CoursePortraitNarrationOutput> {
        const clusters: Partial<Record<PortraitArchetypeId, { name?: string; tagline?: string }>> = {};
        for (const cluster of input.clusters) {
            const defaults = PORTRAIT_ARCHETYPE_DEFAULTS[cluster.archetypeId];
            clusters[cluster.archetypeId] = {
                name: cluster.defaultName || defaults.name,
                tagline: cluster.defaultTagline || defaults.tagline,
            };
        }
        const studentHighlights: Record<string, string[]> = {};
        for (const student of input.students) {
            studentHighlights[student.anonId] = buildDeterministicStudentHighlights(student);
        }
        return { clusters, studentHighlights };
    }
}

export const localDeterministicNarrator = new LocalDeterministicNarrator();

let registeredExternalNarrator: CoursePortraitNarrator | null = null;

export function registerCoursePortraitNarrator(narrator: CoursePortraitNarrator | null): void {
    registeredExternalNarrator = narrator;
}

export function getActiveCoursePortraitNarrator(): CoursePortraitNarrator {
    return registeredExternalNarrator ?? localDeterministicNarrator;
}

function assertAnonymousNarrationInput(input: {
    courseTitle: string;
    clusters: readonly AnonymousClusterNarrationInput[];
    students: readonly AnonymousStudentNarrationInput[];
}): void {
    for (const student of input.students) {
        if (!/^s_\d+$/.test(student.anonId)) {
            throw new TypeError(`Invalid anonymous student id: ${student.anonId}`);
        }
        const raw = student as unknown as Record<string, unknown>;
        if ('uid' in raw || 'studentId' in raw || 'realName' in raw || 'uname' in raw) {
            throw new TypeError('PII field forbidden in CoursePortraitNarrator input');
        }
    }
}

function validateNarrationOutput(
    output: unknown,
    validAnonIds: ReadonlySet<string>,
): CoursePortraitNarrationOutput {
    if (!output || typeof output !== 'object' || Array.isArray(output)) {
        throw new TypeError('narrator_output_not_object');
    }
    const record = output as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (key !== 'clusters' && key !== 'studentHighlights') {
            throw new TypeError(`narrator_unknown_top_key:${key}`);
        }
    }
    const validatedClusters: Partial<Record<PortraitArchetypeId, { name?: string; tagline?: string }>> = {};
    if (record.clusters !== undefined) {
        if (!record.clusters || typeof record.clusters !== 'object' || Array.isArray(record.clusters)) {
            throw new TypeError('narrator_clusters_invalid');
        }
        for (const [archetypeKey, rawCluster] of Object.entries(record.clusters as Record<string, unknown>)) {
            if (!isPortraitArchetypeId(archetypeKey)) {
                throw new TypeError(`narrator_cluster_key_invalid:${archetypeKey}`);
            }
            if (!rawCluster || typeof rawCluster !== 'object' || Array.isArray(rawCluster)) {
                throw new TypeError(`narrator_cluster_entry_invalid:${archetypeKey}`);
            }
            const entry = rawCluster as Record<string, unknown>;
            for (const field of Object.keys(entry)) {
                if (field !== 'name' && field !== 'tagline') {
                    throw new TypeError(`narrator_cluster_field_invalid:${field}`);
                }
            }
            const next: { name?: string; tagline?: string } = {};
            if (entry.name !== undefined) {
                if (typeof entry.name !== 'string') throw new TypeError('narrator_cluster_name_type');
                const trimmed = entry.name.trim();
                if (!trimmed || trimmed.length > PORTRAIT_OVERRIDE_NAME_MAX) {
                    throw new RangeError('narrator_cluster_name_bounds');
                }
                next.name = trimmed;
            }
            if (entry.tagline !== undefined) {
                if (typeof entry.tagline !== 'string') throw new TypeError('narrator_cluster_tagline_type');
                const trimmed = entry.tagline.trim();
                if (!trimmed || trimmed.length > PORTRAIT_OVERRIDE_TAGLINE_MAX) {
                    throw new RangeError('narrator_cluster_tagline_bounds');
                }
                next.tagline = trimmed;
            }
            validatedClusters[archetypeKey] = next;
        }
    }

    const validatedHighlights: Record<string, string[]> = {};
    if (record.studentHighlights !== undefined) {
        if (!record.studentHighlights || typeof record.studentHighlights !== 'object' || Array.isArray(record.studentHighlights)) {
            throw new TypeError('narrator_highlights_invalid');
        }
        for (const [anonId, rawList] of Object.entries(record.studentHighlights as Record<string, unknown>)) {
            if (!validAnonIds.has(anonId)) {
                throw new TypeError(`narrator_unknown_anon_id:${anonId}`);
            }
            if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > HIGHLIGHT_MAX_ITEMS) {
                throw new RangeError(`narrator_highlights_count:${anonId}`);
            }
            const lines = rawList.map((line) => {
                if (typeof line !== 'string') throw new TypeError(`narrator_highlight_type:${anonId}`);
                const trimmed = line.trim();
                if (!trimmed || trimmed.length > HIGHLIGHT_MAX_LEN) {
                    throw new RangeError(`narrator_highlight_bounds:${anonId}`);
                }
                return trimmed;
            });
            validatedHighlights[anonId] = lines;
        }
    }

    return {
        clusters: validatedClusters,
        studentHighlights: validatedHighlights,
    };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`narrator_timeout_${timeoutMs}ms`));
        }, timeoutMs);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

export async function runSafePortraitNarration(options: {
    courseTitle: string;
    clusters: readonly AnonymousClusterNarrationInput[];
    students: readonly AnonymousStudentNarrationInput[];
    overrides?: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
    narrator?: CoursePortraitNarrator;
    timeoutMs?: number;
}): Promise<{
    narratorId: string;
    clusterText: Record<PortraitArchetypeId, { name: string; tagline: string }>;
    studentHighlights: Record<string, string[]>;
}> {
    assertAnonymousNarrationInput(options);
    const localResult = await localDeterministicNarrator.narrate({
        courseTitle: options.courseTitle,
        clusters: options.clusters,
        students: options.students,
    });

    const chosenNarrator = options.narrator ?? getActiveCoursePortraitNarrator();
    let activeNarratorId = LOCAL_NARRATOR_ID;
    let externalOutput: CoursePortraitNarrationOutput | null = null;

    if (chosenNarrator.id !== LOCAL_NARRATOR_ID) {
        const validAnonIds = new Set(options.students.map((item) => item.anonId));
        const timeoutMs = options.timeoutMs ?? 4000;
        try {
            const raw = await withTimeout(
                chosenNarrator.narrate({
                    courseTitle: options.courseTitle,
                    clusters: options.clusters,
                    students: options.students,
                }),
                timeoutMs,
            );
            externalOutput = validateNarrationOutput(raw, validAnonIds);
            activeNarratorId = chosenNarrator.id;
        } catch (error) {
            logger.warn(
                'Course portrait narrator fallback narrator=%s course=%s reason=%s',
                chosenNarrator.id,
                options.courseTitle,
                error instanceof Error ? error.message : String(error),
            );
            externalOutput = null;
            activeNarratorId = LOCAL_NARRATOR_ID;
        }
    }

    const clusterText = {} as Record<PortraitArchetypeId, { name: string; tagline: string }>;
    for (const [key, meta] of Object.entries(PORTRAIT_ARCHETYPE_DEFAULTS) as Array<
        [PortraitArchetypeId, (typeof PORTRAIT_ARCHETYPE_DEFAULTS)[PortraitArchetypeId]]
    >) {
        const fromLocal = localResult.clusters?.[key];
        const fromExternal = externalOutput?.clusters?.[key];
        const fromTeacher = options.overrides?.[key];
        clusterText[key] = {
            name: fromTeacher?.name || fromExternal?.name || fromLocal?.name || meta.name,
            tagline: fromTeacher?.tagline || fromExternal?.tagline || fromLocal?.tagline || meta.tagline,
        };
    }

    const studentHighlights: Record<string, string[]> = {};
    for (const student of options.students) {
        const localLines = localResult.studentHighlights?.[student.anonId] ?? buildDeterministicStudentHighlights(student);
        const externalLines = externalOutput?.studentHighlights?.[student.anonId];
        studentHighlights[student.anonId] = externalLines && externalLines.length > 0 ? externalLines : localLines;
    }

    return {
        narratorId: activeNarratorId,
        clusterText,
        studentHighlights,
    };
}
