import { isRecord } from './object-guards';

export const PORTRAIT_K_PREFERENCES = ['auto', 4, 5, 6] as const;
export type PortraitKPreference = (typeof PORTRAIT_K_PREFERENCES)[number];

export const PORTRAIT_CLUSTER_ARCHETYPE_IDS = [
    'steady_pioneer',
    'deadline_sprinter',
    'midnight_debugger',
    'grit_climber',
    'one_shot_ace',
    'challenge_hunter',
    'rising_star',
    'steady_explorer',
] as const;

export const PORTRAIT_ARCHETYPE_IDS = [
    ...PORTRAIT_CLUSTER_ARCHETYPE_IDS,
    'warming_up',
] as const;

export type PortraitClusterArchetypeId = (typeof PORTRAIT_CLUSTER_ARCHETYPE_IDS)[number];
export type PortraitArchetypeId = (typeof PORTRAIT_ARCHETYPE_IDS)[number];

export const PORTRAIT_AWARD_IDS = [
    'speed_burst',
    'unyielding',
    'challenger',
    'night_watcher',
    'practice_keeper',
    'first_try_ace',
] as const;

export type PortraitAwardId = (typeof PORTRAIT_AWARD_IDS)[number];

export interface PortraitSourceItem {
    tid: string;
    optional: boolean;
}

export interface PortraitArchetypeOverride {
    name?: string;
    tagline?: string;
}

export interface CoursePortraitConfig {
    sources: PortraitSourceItem[];
    requestedK: PortraitKPreference;
    published: boolean;
    showSpeedBurstAward: boolean;
    archetypeOverrides: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
    revision: number;
    updatedAt: Date;
    updatedBy: number;
}

export interface FeatureVector7 {
    responsiveness: number;
    deadlineRush: number;
    nightOwl: number;
    completionScore: number;
    grit: number;
    extension: number;
    growthTrend: number;
}

export const PORTRAIT_FEATURE_KEYS: ReadonlyArray<keyof FeatureVector7> = [
    'responsiveness',
    'deadlineRush',
    'nightOwl',
    'completionScore',
    'grit',
    'extension',
    'growthTrend',
];

export const PORTRAIT_FEATURE_LABELS: Readonly<Record<keyof FeatureVector7, string>> = {
    responsiveness: '动手响应度',
    deadlineRush: 'DDL 压哨指数',
    nightOwl: '夜猫子指数',
    completionScore: '稳健完成度',
    grit: '攻坚韧性',
    extension: '主动拓展度',
    growthTrend: '成长走势',
};

export interface PortraitArchetypeDefaultMeta {
    id: PortraitArchetypeId;
    name: string;
    tagline: string;
    isLowActivity: boolean;
}

export const PORTRAIT_ARCHETYPE_DEFAULTS: Readonly<Record<PortraitArchetypeId, PortraitArchetypeDefaultMeta>> = {
    steady_pioneer: {
        id: 'steady_pioneer',
        name: '早鸟稳健派',
        tagline: '题目刚发就动手，节奏稳得像老司机',
        isLowActivity: false,
    },
    deadline_sprinter: {
        id: 'deadline_sprinter',
        name: 'DDL 踩点大师',
        tagline: '截止前才是灵感爆发的黄金时刻',
        isLowActivity: false,
    },
    midnight_debugger: {
        id: 'midnight_debugger',
        name: '深夜 Debug 侠',
        tagline: '万籁俱寂之时，正是代码最听话之时',
        isLowActivity: false,
    },
    grit_climber: {
        id: 'grit_climber',
        name: '死磕攻坚手',
        tagline: '报错不可怕，不把题调通绝不收工',
        isLowActivity: false,
    },
    one_shot_ace: {
        id: 'one_shot_ace',
        name: '一发入魂手',
        tagline: '思路清晰下手稳，提交经常一遍绿',
        isLowActivity: false,
    },
    challenge_hunter: {
        id: 'challenge_hunter',
        name: '拔高题猎手',
        tagline: '必做题不够吃，专挑拔高和补题加餐',
        isLowActivity: false,
    },
    rising_star: {
        id: 'rising_star',
        name: '稳步逆袭派',
        tagline: '越往后写越顺手，进步肉眼可见',
        isLowActivity: false,
    },
    steady_explorer: {
        id: 'steady_explorer',
        name: '均衡探索者',
        tagline: '节奏从容不冒进，各项表现比较均衡',
        isLowActivity: false,
    },
    warming_up: {
        id: 'warming_up',
        name: '蓄力待发型',
        tagline: '正在热身蓄力中，期待接下来的精彩表现',
        isLowActivity: true,
    },
};

export const PORTRAIT_AWARD_TITLES: Readonly<Record<PortraitAwardId, string>> = {
    speed_burst: '光速通关特别奖',
    unyielding: '百折不挠奖',
    challenger: '拔高先锋奖',
    night_watcher: '午夜守望奖',
    practice_keeper: '课后自驱奖',
    first_try_ace: '一发入魂奖',
};

export interface SpeedBurstFact {
    hitSetCount: number;
    maxOneShotInWindow: number;
    fastestSpanSec: number;
    sampleChars: number;
}

export interface PortraitSignatureDimension {
    key: keyof FeatureVector7;
    zScore: number;
}

export interface PortraitClusterView {
    clusterId: string;
    archetypeId: PortraitArchetypeId;
    name: string;
    tagline: string;
    isLowActivity: boolean;
    count: number;
    ratio: number;
    centroid: FeatureVector7;
    centroid2d: [number, number] | null;
    signatureDimensions: PortraitSignatureDimension[];
}

export interface PortraitAwardView {
    id: PortraitAwardId;
    title: string;
    detail: string;
    metricValue: number;
}

export interface PortraitStudentRawMetrics {
    closedRequiredCount: number;
    participatedRequiredCount: number;
    /** Null when the selected papers have no comparable maximum. */
    avgScoreRatio: number | null;
    firstTryAcRate: number;
    recoveryAcRate: number;
    avgAttemptsPerProblem: number;
    deadlineRushRatio: number;
    nightSubmitRatio: number;
    optionalParticipatedCount: number;
    practiceAcCount: number;
    totalSubmits: number;
}

export interface PortraitStudentResult {
    uid: number;
    clusterId: string;
    archetypeId: PortraitArchetypeId;
    lowActivity: boolean;
    point2d: [number, number] | null;
    features: FeatureVector7;
    rawMetrics: PortraitStudentRawMetrics;
    speedBurst: SpeedBurstFact | null;
    highlights: string[];
    awards: PortraitAwardView[];
}

export type CoursePortraitMode = 'clustered' | 'individual_only' | 'empty';
export type CoursePortraitEmptyReason = 'no_sources' | 'no_students' | 'no_submissions';
export type CoursePortraitRosterSource = 'course_groups' | 'source_participants';

export interface CoursePortraitResult {
    schemaVersion: 1;
    computedAt: Date;
    configRevision: number;
    mode: CoursePortraitMode;
    emptyReason?: CoursePortraitEmptyReason;
    rosterSource: CoursePortraitRosterSource;
    totalStudents: number;
    activeStudents: number;
    lowActivityStudents: number;
    closedSourceCount: number;
    ongoingSourceCount: number;
    invalidSourceTids: string[];
    selectedK: number;
    silhouette: number | null;
    pcaExplainedVariance: [number, number] | null;
    classMeans: FeatureVector7;
    clusters: PortraitClusterView[];
    students: PortraitStudentResult[];
    narratorId: string;
}

export type PortraitSourcePurpose = 'homework' | 'exam' | 'contest';

export interface PortraitCandidateSource {
    tid: string;
    title: string;
    purpose: PortraitSourcePurpose;
    beginAt: string;
    endAt: string;
    closed: boolean;
    problemCount: number;
    inCourseDag: boolean;
    hasSubmissions: boolean;
}

export interface SerializedCoursePortraitConfig {
    sources: PortraitSourceItem[];
    requestedK: PortraitKPreference;
    published: boolean;
    showSpeedBurstAward: boolean;
    archetypeOverrides: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
    revision: number;
    updatedAt: string | null;
}

export interface TeacherPortraitStudentRow extends PortraitStudentResult {
    studentId: string;
    realName: string;
    uname: string;
}

export interface SerializedCoursePortraitSummary {
    schemaVersion: 1;
    computedAt: string;
    configRevision: number;
    mode: CoursePortraitMode;
    emptyReason?: CoursePortraitEmptyReason;
    rosterSource: CoursePortraitRosterSource;
    totalStudents: number;
    activeStudents: number;
    lowActivityStudents: number;
    closedSourceCount: number;
    ongoingSourceCount: number;
    invalidSourceTids: string[];
    selectedK: number;
    silhouette: number | null;
    pcaExplainedVariance: [number, number] | null;
    classMeans: FeatureVector7;
    clusters: PortraitClusterView[];
    narratorId: string;
}

export interface TeacherPortraitResponse {
    role: 'teacher';
    courseId: string;
    courseTitle: string;
    persisted: boolean;
    config: SerializedCoursePortraitConfig;
    result: SerializedCoursePortraitSummary;
    students: TeacherPortraitStudentRow[];
    candidateSources: PortraitCandidateSource[];
}

export interface StudentPortraitClusterView {
    clusterId: string;
    archetypeId: PortraitArchetypeId;
    name: string;
    tagline: string;
    isLowActivity: boolean;
    count: number;
    ratio: number;
    centroid2d: [number, number] | null;
}

export interface StudentPortraitScatterPoint {
    x: number;
    y: number;
    clusterId: string;
}

export interface StudentPortraitSelfView {
    clusterId: string;
    archetypeId: PortraitArchetypeId;
    lowActivity: boolean;
    features: FeatureVector7;
    rawMetrics: PortraitStudentRawMetrics;
    highlights: string[];
    awards: PortraitAwardView[];
}

export interface StudentPortraitResponse {
    role: 'student';
    courseId: string;
    courseTitle: string;
    computedAt: string;
    mode: CoursePortraitMode;
    totalStudents: number;
    activeStudents: number;
    sourceCount: number;
    closedSourceCount: number;
    ongoingSourceCount: number;
    pcaExplainedVariance: [number, number] | null;
    clusters: StudentPortraitClusterView[];
    classMeans: FeatureVector7;
    scatter: StudentPortraitScatterPoint[];
    myPointIndex: number | null;
    me: StudentPortraitSelfView | null;
}

export interface CoursePortraitConfigInput {
    expectedRevision: number;
    sources: PortraitSourceItem[];
    requestedK: PortraitKPreference;
    published: boolean;
    showSpeedBurstAward: boolean;
    archetypeOverrides: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
}

export const PORTRAIT_MAX_SOURCES = 64;
export const PORTRAIT_OVERRIDE_NAME_MAX = 24;
export const PORTRAIT_OVERRIDE_TAGLINE_MAX = 80;

export function suggestedPortraitSources(candidates: readonly PortraitCandidateSource[]): PortraitSourceItem[] {
    return candidates
        .filter((c) => c.inCourseDag && c.hasSubmissions)
        .map((c) => ({ tid: c.tid, optional: /拔高|提高|选做/.test(c.title) }));
}

const OBJECT_ID_HEX_RE = /^[a-f0-9]{24}$/;

export function isPortraitObjectIdHex(value: unknown): value is string {
    return typeof value === 'string' && OBJECT_ID_HEX_RE.test(value);
}

export function isPortraitArchetypeId(value: unknown): value is PortraitArchetypeId {
    return typeof value === 'string' && (PORTRAIT_ARCHETYPE_IDS as readonly string[]).includes(value);
}

export function isPortraitAwardId(value: unknown): value is PortraitAwardId {
    return typeof value === 'string' && (PORTRAIT_AWARD_IDS as readonly string[]).includes(value);
}

export function isPortraitKPreference(value: unknown): value is PortraitKPreference {
    return value === 'auto' || value === 4 || value === 5 || value === 6;
}

export function parsePortraitKPreference(value: unknown): PortraitKPreference {
    if (value === 'auto') return 'auto';
    if (value === 4 || value === '4') return 4;
    if (value === 5 || value === '5') return 5;
    if (value === 6 || value === '6') return 6;
    throw new TypeError('portrait_k_invalid');
}

export function parsePortraitSourceItems(value: unknown): PortraitSourceItem[] {
    if (!Array.isArray(value)) throw new TypeError('portrait_sources_not_array');
    if (value.length > PORTRAIT_MAX_SOURCES) throw new RangeError('portrait_sources_too_many');
    const seen = new Set<string>();
    return value.map((entry, index) => {
        if (!isRecord(entry)) throw new TypeError(`portrait_source_invalid:${index}`);
        const keys = Object.keys(entry);
        if (keys.some((key) => key !== 'tid' && key !== 'optional')) {
            throw new TypeError(`portrait_source_unknown_key:${index}`);
        }
        const rawTid = typeof entry.tid === 'string' ? entry.tid.trim().toLowerCase() : '';
        if (!isPortraitObjectIdHex(rawTid)) throw new TypeError(`portrait_source_tid_invalid:${index}`);
        if (seen.has(rawTid)) throw new TypeError(`portrait_source_duplicate:${rawTid}`);
        if (typeof entry.optional !== 'boolean') throw new TypeError(`portrait_source_optional_invalid:${index}`);
        seen.add(rawTid);
        return { tid: rawTid, optional: entry.optional };
    });
}

export function parsePortraitArchetypeOverrides(
    value: unknown,
): Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> {
    if (value === undefined || value === null) return {};
    if (!isRecord(value)) throw new TypeError('portrait_overrides_invalid');
    const result: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> = {};
    for (const [key, rawItem] of Object.entries(value)) {
        if (!isPortraitArchetypeId(key)) throw new TypeError(`portrait_override_archetype_invalid:${key}`);
        if (rawItem === undefined || rawItem === null) continue;
        if (!isRecord(rawItem)) throw new TypeError(`portrait_override_entry_invalid:${key}`);
        for (const itemKey of Object.keys(rawItem)) {
            if (itemKey !== 'name' && itemKey !== 'tagline') {
                throw new TypeError(`portrait_override_unknown_key:${key}.${itemKey}`);
            }
        }
        const cleaned: PortraitArchetypeOverride = {};
        if (rawItem.name !== undefined) {
            if (typeof rawItem.name !== 'string') throw new TypeError(`portrait_override_name_type:${key}`);
            const trimmed = rawItem.name.trim();
            if (trimmed.length > PORTRAIT_OVERRIDE_NAME_MAX) {
                throw new RangeError(`portrait_override_name_length:${key}`);
            }
            if (trimmed.length > 0) cleaned.name = trimmed;
        }
        if (rawItem.tagline !== undefined) {
            if (typeof rawItem.tagline !== 'string') throw new TypeError(`portrait_override_tagline_type:${key}`);
            const trimmed = rawItem.tagline.trim();
            if (trimmed.length > PORTRAIT_OVERRIDE_TAGLINE_MAX) {
                throw new RangeError(`portrait_override_tagline_length:${key}`);
            }
            if (trimmed.length > 0) cleaned.tagline = trimmed;
        }
        if (cleaned.name !== undefined || cleaned.tagline !== undefined) {
            result[key] = cleaned;
        }
    }
    return result;
}

export function parseCoursePortraitConfigInput(raw: unknown): CoursePortraitConfigInput {
    if (!isRecord(raw)) throw new TypeError('portrait_config_invalid');
    const allowedKeys = new Set([
        'expectedRevision',
        'sources',
        'requestedK',
        'published',
        'showSpeedBurstAward',
        'archetypeOverrides',
    ]);
    for (const key of Object.keys(raw)) {
        if (!allowedKeys.has(key)) throw new TypeError(`portrait_config_unknown_key:${key}`);
    }
    const expectedRevision = raw.expectedRevision;
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new TypeError('portrait_expected_revision_invalid');
    }
    if (typeof raw.published !== 'boolean') throw new TypeError('portrait_published_invalid');
    if (typeof raw.showSpeedBurstAward !== 'boolean') throw new TypeError('portrait_show_speed_burst_invalid');
    return {
        expectedRevision,
        sources: parsePortraitSourceItems(raw.sources),
        requestedK: parsePortraitKPreference(raw.requestedK),
        published: raw.published,
        showSpeedBurstAward: raw.showSpeedBurstAward,
        archetypeOverrides: parsePortraitArchetypeOverrides(raw.archetypeOverrides),
    };
}

export function zeroFeatureVector7(): FeatureVector7 {
    return {
        responsiveness: 0,
        deadlineRush: 0,
        nightOwl: 0,
        completionScore: 0,
        grit: 0,
        extension: 0,
        growthTrend: 0,
    };
}
