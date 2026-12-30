import { isRecord } from './object-guards';
import {
    examDrawUnitContributions,
    parseExamPaperQuotas,
    type ExamPaperQuotas,
} from './exam-paper';
import { PROBLEM_KINDS, parseProblemKind, type ProblemKind } from './problem-kind';
import { assertSetDrawPools, setDrawShortages, SetDrawShortageError, type SetDrawPool } from './set-draw';
import { parseSetAuthorization, parseSetExperience } from './set-experience';
export * from './set-draw';

/**
 * Behavioral source for homework, exam, and contest problem sets.
 * Purpose only chooses a preset. Readers must not infer scoring from `rule`.
 */

export const SET_CONFIG_SCHEMA_VERSION = 1 as const;

export const SET_PURPOSES = Object.freeze(['homework', 'exam', 'contest'] as const);
export type SetPurpose = (typeof SET_PURPOSES)[number];

export const SET_CREATE_KINDS = Object.freeze(['practice', 'homework', 'exam', 'contest'] as const);
export type SetCreateKind = (typeof SET_CREATE_KINDS)[number];

export const SET_PUBLICATIONS = Object.freeze(['draft', 'published'] as const);
export type SetPublication = (typeof SET_PUBLICATIONS)[number];

export const SET_CODE_POLICIES = Object.freeze(['highest', 'last', 'subtask_best', 'retry_decay', 'acm'] as const);
export type SetCodePolicy = (typeof SET_CODE_POLICIES)[number];

export const SET_FEEDBACK_WHENS = Object.freeze(['immediate', 'after_round', 'after_deadline', 'after_release'] as const);
export type SetFeedbackWhen = (typeof SET_FEEDBACK_WHENS)[number];

export const SET_OBJECTIVE_REVEALS = Object.freeze(['full', 'score', 'none'] as const);
export type SetObjectiveReveal = (typeof SET_OBJECTIVE_REVEALS)[number];

export const SET_CODE_REVEALS = Object.freeze(['full', 'verdict', 'none'] as const);
export type SetCodeReveal = (typeof SET_CODE_REVEALS)[number];

export const SET_AFTER_DEADLINE = Object.freeze(['same', 'full'] as const);
export type SetAfterDeadline = (typeof SET_AFTER_DEADLINE)[number];

export const SET_SCOREBOARDS = Object.freeze(['off', 'live', 'during_only', 'after_end'] as const);
export type SetScoreboard = (typeof SET_SCOREBOARDS)[number];

export const SET_ROUND_PICKS = Object.freeze(['highest_total', 'last_round'] as const);
export type SetRoundPick = (typeof SET_ROUND_PICKS)[number];

export const LEGACY_CONTEST_RULES = Object.freeze(['homework', 'exam', 'acm', 'oi', 'ioi', 'strictioi', 'ledo'] as const);
export type LegacyContestRule = (typeof LEGACY_CONTEST_RULES)[number];

const HOUR_MS = 3_600_000;
const HOUR_KEY = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const ACM_KINDS = new Set<ProblemKind>(['programming', 'function', 'program_fill']);

export interface SetObjectiveFeedback {
    when: SetFeedbackWhen;
    reveal: SetObjectiveReveal;
}

export interface SetCodeFeedback {
    when: SetFeedbackWhen;
    reveal: SetCodeReveal;
    afterDeadline: SetAfterDeadline;
}

export const SET_PROGRAM_FILL_CHANNELS = Object.freeze(['objective', 'code'] as const);
export type SetProgramFillChannel = (typeof SET_PROGRAM_FILL_CHANNELS)[number];

export interface SetFeedback {
    objective: SetObjectiveFeedback;
    code: SetCodeFeedback;
    /** Legacy projectors treat every program fill like an objective answer. New presets use `code` only for a judged fill. */
    programFillChannel: SetProgramFillChannel;
    gradesReleased: boolean;
}

export interface SetPersonalLimit {
    hours: number | null;
    requireFullWindow: boolean;
}

export type SetDeadlineTerms = { enabled: false; practice?: true } | { enabled: true; onTimeAt: Date; rules: Record<string, number> };
export interface SetDeadlinePeriod {
    until: Date;
    endAt: Date;
    revision: number;
    terms: SetDeadlineTerms;
}
export type SetLatePolicy = SetDeadlineTerms & { history?: SetDeadlinePeriod[] };

export function deadlineMode(terms: SetDeadlineTerms) {
    return terms.enabled === true ? 'late' : terms.practice ? 'practice' : 'off';
}

export interface SetRetake {
    extra: number;
    onlyAfterFail: boolean;
    requireFullWindow: boolean;
    passScore: number | null;
    pick: SetRoundPick;
}

export interface SetDraw {
    enabled: boolean;
    quotas: ExamPaperQuotas | null;
    /** Named pools are exclusive with legacy quotas. Unassigned questions are fixed only in this format. */
    pools?: SetDrawPool[];
    redrawEachRound: boolean;
    allowRepeatAcrossRounds: boolean;
}

export interface SetSettings {
    experience?: import('./set-experience').SetExperience;
    authorization?: import('./set-experience').SetAuthorization;
    codePolicy: SetCodePolicy;
    earlyHandIn: boolean;
    feedback: SetFeedback;
    scoreboard: SetScoreboard;
    personalLimit: SetPersonalLimit;
    late: SetLatePolicy;
    retake: SetRetake;
    draw: SetDraw;
}

export interface SetConfig {
    schemaVersion: typeof SET_CONFIG_SCHEMA_VERSION;
    purpose: SetPurpose;
    publication: SetPublication;
    revision: number;
    settings: SetSettings;
}

export interface SetProblemFact {
    kind: ProblemKind;
    judged: boolean;
}

export interface SetPublishFacts {
    beginAt: Date;
    endAt: Date;
    problemCount: number;
    audienceConfirmed: boolean;
    participantScopeMode?: 'none' | 'groups' | 'schools';
    participantGroupIds?: readonly string[];
    problems?: readonly SetProblemFact[];
    paperMax?: number | null;
    paperRange?: { min: number; max: number } | null;
    poolPids?: readonly number[];
    poolKinds?: ReadonlyMap<number, ProblemKind>;
    excludedPids?: readonly number[];
    /** Computed from the stored paper and its proposed edit, never supplied by the editor. */
    unchangedPublishedQuotas?: true;
    score?: unknown;
}

interface SetConfigText {
    zh: string;
    en: string;
}

export const SET_CONFIG_TEXT: Readonly<Record<string, SetConfigText>> = Object.freeze({
    set_config_experience_invalid: { zh: '作答与可见性设置无效。', en: 'Invalid problem set interaction settings.' },
    set_config_authorization_invalid: { zh: '用户组授权设置无效。', en: 'Invalid problem set group permissions.' },
    set_config_missing: {
        zh: '题目集还没有可用的配置。',
        en: 'This problem set has no usable configuration.',
    },
    set_config_invalid: {
        zh: '题目集配置无效。',
        en: 'The problem set configuration is invalid.',
    },
    set_config_schema_invalid: {
        zh: '题目集配置版本无法识别。',
        en: 'The problem set configuration version is not recognized.',
    },
    set_config_purpose_invalid: {
        zh: '题目集用途无效。',
        en: 'The problem set purpose is invalid.',
    },
    set_config_publication_invalid: {
        zh: '题目集发布状态无效。',
        en: 'The problem set publication state is invalid.',
    },
    set_config_revision_invalid: {
        zh: '题目集配置版本号无效。',
        en: 'The problem set configuration revision is invalid.',
    },
    set_config_code_policy_invalid: {
        zh: '编程题计分方式无效。',
        en: 'The code scoring policy is invalid.',
    },
    set_config_feedback_invalid: {
        zh: '成绩反馈设置无效。',
        en: 'The result feedback setting is invalid.',
    },
    set_config_scoreboard_invalid: {
        zh: '排行榜设置无效。',
        en: 'The scoreboard setting is invalid.',
    },
    set_config_hours_invalid: {
        zh: '个人限时无效。',
        en: 'The personal time limit is invalid.',
    },
    set_config_limit_flag_invalid: {
        zh: '个人限时的开考限制无效。',
        en: 'The personal time-limit start restriction is invalid.',
    },
    set_config_retake_invalid: {
        zh: '重做设置无效。',
        en: 'The retake setting is invalid.',
    },
    set_config_pass_score_invalid: {
        zh: '及格分无效。',
        en: 'The passing score is invalid.',
    },
    set_config_late_invalid: {
        zh: '迟交设置无效。',
        en: 'The late-submission setting is invalid.',
    },
    set_config_draw_invalid: {
        zh: '随机抽题设置无效。',
        en: 'The random draw setting is invalid.',
    },
    set_config_draw_quotas_invalid: {
        zh: '抽题配额无效。',
        en: 'The draw quotas are invalid.',
    },
    set_config_acm_draw: {
        zh: 'ACM 计分不能和随机抽题同时使用。',
        en: 'ACM scoring cannot be combined with a random draw.',
    },
    set_config_acm_kind: {
        zh: 'ACM 计分只能用于需要评测的编程、函数和程序填空题。',
        en: 'ACM scoring only accepts judged programming, function, and program-fill problems.',
    },
    set_config_code_policy_kind: {
        zh: '当前编程计分方式至少需要一道会评测的题。',
        en: 'This code scoring policy needs at least one judged problem.',
    },
    set_config_schedule_invalid: {
        zh: '开始时间必须早于最终截止时间。',
        en: 'The start time must be earlier than the final deadline.',
    },
    set_config_problems_required: {
        zh: '发布前至少要有一道题。',
        en: 'Add at least one problem before publishing.',
    },
    set_config_audience_required: {
        zh: '发布前要确认作答对象。',
        en: 'Confirm who can take this set before publishing.',
    },
    set_config_homework_groups_required: {
        zh: '作业发布前必须指定至少一个用户组。',
        en: 'Select at least one user group before publishing a homework set.',
    },
    set_config_pass_above_max: {
        zh: '及格分不能高于卷面满分。',
        en: 'The passing score cannot exceed the paper maximum.',
    },
    set_config_late_outside_window: {
        zh: '迟交的准时截止必须落在开始时间和最终截止时间之间。',
        en: 'The on-time deadline must fall between the start and the final deadline.',
    },
    set_config_duration_outside_window: {
        zh: '个人限时不能超过开放时间。',
        en: 'The personal time limit cannot be longer than the open window.',
    },
    set_config_draw_pool: {
        zh: '题池数量不满足抽题配额。',
        en: 'The problem pool does not satisfy the draw quotas.',
    },
    set_config_draw_membership: {
        zh: '随机池只能包含试卷内同一题型的题目，每题只能加入一个区域。',
        en: 'Each pool must contain questions of one kind from the paper, with no duplicates across sections.',
    },
    set_config_draw_score_mixed: {
        zh: '同一随机池内的题目须设置相同的卷面分值。',
        en: 'Questions in a random pool must have the same point value.',
    },
    set_legacy_rule_unknown: {
        zh: '原题目集赛制无法识别，不能转换。',
        en: 'The original contest rule is not recognized and cannot be converted.',
    },
    set_legacy_field_invalid: {
        zh: '原题目集配置已损坏，不能转换。',
        en: 'The original contest configuration is damaged and cannot be converted.',
    },
    set_legacy_unexpected_exam_field: {
        zh: '非考试题目集带有考试专用字段，不能转换。',
        en: 'A non-exam problem set contains exam-only fields and cannot be converted.',
    },
    set_legacy_unexpected_homework_field: {
        zh: '非作业题目集带有作业专用字段，不能转换。',
        en: 'A non-homework problem set contains homework-only fields and cannot be converted.',
    },
    set_legacy_feedback_unmapped: {
        zh: '原题目集的成绩公开方式无法等价转换。',
        en: 'The original result visibility cannot be converted without changing it.',
    },
    set_create_kind_invalid: {
        zh: '不能创建这种题目集。',
        en: 'This problem set kind cannot be created.',
    },
    set_create_kind_forbidden: {
        zh: '你没有创建这种题目集的权限。',
        en: 'You cannot create this kind of problem set.',
    },
});

export function setConfigMessage(code: string): string {
    const text = SET_CONFIG_TEXT[code];
    if (!text) throw new TypeError('set_config_invalid');
    return text.zh;
}

function fail(code: keyof typeof SET_CONFIG_TEXT): never {
    throw new TypeError(code);
}

function readObject(value: unknown, code: keyof typeof SET_CONFIG_TEXT): Record<string, unknown> {
    if (!isRecord(value)) fail(code);
    return value;
}

function rejectUnknown(value: Record<string, unknown>, allowed: readonly string[], code: keyof typeof SET_CONFIG_TEXT): void {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) fail(code);
    }
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[], code: keyof typeof SET_CONFIG_TEXT): T {
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    fail(code);
}

function readBoolean(value: unknown, code: keyof typeof SET_CONFIG_TEXT): boolean {
    if (typeof value === 'boolean') return value;
    fail(code);
}

function readDate(value: unknown, code: keyof typeof SET_CONFIG_TEXT): Date {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return new Date(value.getTime());
    if (typeof value === 'string' && value.trim()) {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    fail(code);
}

function readRevision(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail('set_config_revision_invalid');
    return value;
}

function readHours(value: unknown): number | null {
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail('set_config_hours_invalid');
    return value;
}

function readExtra(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('set_config_retake_invalid');
    return value;
}

function readPassScore(value: unknown): number | null {
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail('set_config_pass_score_invalid');
    return value;
}

function readPenaltyRules(value: unknown, code: keyof typeof SET_CONFIG_TEXT): Record<string, number> {
    const raw = readObject(value, code);
    const rules: Record<string, number> = {};
    for (const [key, coefficient] of Object.entries(raw)) {
        if (!HOUR_KEY.test(key) || typeof coefficient !== 'number' || !Number.isFinite(coefficient)) fail(code);
        rules[key] = coefficient;
    }
    return rules;
}

function readQuotas(value: unknown): ExamPaperQuotas {
    try {
        const parsed = parseExamPaperQuotas(value);
        const ordered: ExamPaperQuotas = {};
        for (const kind of PROBLEM_KINDS) {
            const count = parsed[kind];
            if (count !== undefined) ordered[kind] = count;
        }
        return ordered;
    } catch (error) {
        if (error instanceof TypeError && error.message === 'exam_paper_quotas_invalid') fail('set_config_draw_quotas_invalid');
        throw error;
    }
}

export function disabledDraw(): SetDraw {
    return {
        enabled: false,
        quotas: null,
        redrawEachRound: true,
        allowRepeatAcrossRounds: true,
    };
}

function readFeedback(value: unknown): SetFeedback {
    const raw = readObject(value, 'set_config_feedback_invalid');
    rejectUnknown(raw, ['objective', 'code', 'programFillChannel', 'gradesReleased'], 'set_config_feedback_invalid');
    const objective = readObject(raw.objective, 'set_config_feedback_invalid');
    rejectUnknown(objective, ['when', 'reveal'], 'set_config_feedback_invalid');
    const code = readObject(raw.code, 'set_config_feedback_invalid');
    rejectUnknown(code, ['when', 'reveal', 'afterDeadline'], 'set_config_feedback_invalid');
    return {
        objective: {
            when: readEnum(objective.when, SET_FEEDBACK_WHENS, 'set_config_feedback_invalid'),
            reveal: readEnum(objective.reveal, SET_OBJECTIVE_REVEALS, 'set_config_feedback_invalid'),
        },
        code: {
            when: readEnum(code.when, SET_FEEDBACK_WHENS, 'set_config_feedback_invalid'),
            reveal: readEnum(code.reveal, SET_CODE_REVEALS, 'set_config_feedback_invalid'),
            afterDeadline: readEnum(code.afterDeadline, SET_AFTER_DEADLINE, 'set_config_feedback_invalid'),
        },
        programFillChannel: readEnum(raw.programFillChannel, SET_PROGRAM_FILL_CHANNELS, 'set_config_feedback_invalid'),
        gradesReleased: readBoolean(raw.gradesReleased, 'set_config_feedback_invalid'),
    };
}

function readPersonalLimit(value: unknown): SetPersonalLimit {
    const raw = readObject(value, 'set_config_hours_invalid');
    rejectUnknown(raw, ['hours', 'requireFullWindow'], 'set_config_hours_invalid');
    const hours = readHours(raw.hours);
    const requireFullWindow = readBoolean(raw.requireFullWindow, 'set_config_limit_flag_invalid');
    if (hours === null && requireFullWindow) fail('set_config_limit_flag_invalid');
    return { hours, requireFullWindow };
}

export function readDeadlineTerms(value: unknown): SetDeadlineTerms {
    const raw = readObject(value, 'set_config_late_invalid');
    const enabled = readBoolean(raw.enabled, 'set_config_late_invalid');
    if (!enabled) {
        rejectUnknown(raw, ['enabled', 'practice'], 'set_config_late_invalid');
        if (Object.hasOwn(raw, 'practice') && raw.practice !== true) fail('set_config_late_invalid');
        return raw.practice === true ? { enabled: false, practice: true } : { enabled: false };
    }
    rejectUnknown(raw, ['enabled', 'onTimeAt', 'rules'], 'set_config_late_invalid');
    return {
        enabled: true,
        onTimeAt: readDate(raw.onTimeAt, 'set_config_late_invalid'),
        rules: readPenaltyRules(raw.rules, 'set_config_late_invalid'),
    };
}

export function readLate(value: unknown): SetLatePolicy {
    const { history, ...current } = readObject(value, 'set_config_late_invalid');
    const terms = readDeadlineTerms(current);
    if (history === undefined) return terms;
    if (!Array.isArray(history) || !history.length) fail('set_config_late_invalid');
    let lastTime = -Infinity;
    let lastRevision = 0;
    return { ...terms, history: history.map((entry) => {
        const period = readObject(entry, 'set_config_late_invalid');
        rejectUnknown(period, ['until', 'endAt', 'revision', 'terms'], 'set_config_late_invalid');
        const until = readDate(period.until, 'set_config_late_invalid');
        const revision = readRevision(period.revision);
        if (until.getTime() <= lastTime || revision <= lastRevision) fail('set_config_late_invalid');
        lastTime = until.getTime();
        lastRevision = revision;
        return { until, revision, endAt: readDate(period.endAt, 'set_config_late_invalid'), terms: readDeadlineTerms(period.terms) };
    }) };
}

export function currentDeadlineTerms(policy: SetLatePolicy): SetDeadlineTerms {
    return policy.enabled === true ? { enabled: true, onTimeAt: policy.onTimeAt, rules: policy.rules }
        : policy.practice ? { enabled: false, practice: true } : { enabled: false };
}

export function changeDeadlinePolicy(previous: SetLatePolicy, next: SetDeadlineTerms, revision: number,
    schedule: { beginAt?: Date; endAt?: Date }, now: Date): SetLatePolicy {
    const terms = readDeadlineTerms(next);
    const history = previous.history ?? [];
    const closingLate = previous.enabled && !terms.enabled;
    if (deadlineMode(previous) === deadlineMode(terms) || !schedule.beginAt || !schedule.endAt
        || (now <= schedule.beginAt && !closingLate)) {
        return history.length ? { ...terms, history } : terms;
    }
    if (history.length && history[history.length - 1].until >= now) fail('set_config_revision_conflict');
    return { ...terms, history: [...history, { until: now, endAt: schedule.endAt, revision, terms: currentDeadlineTerms(previous) }] };
}

/** A supervised exam keeps its scheduled end for Vigil after a teacher closes late submissions. */
export function formalSetEnd(policy: SetLatePolicy, scheduledEnd: Date): Date {
    if (policy.enabled || !policy.history) return scheduledEnd;
    for (let i = policy.history.length - 1; i >= 0; i--) {
        const period = policy.history[i];
        if (!period.terms.enabled) continue;
        if (+period.endAt !== +scheduledEnd) return scheduledEnd;
        return new Date(Math.min(+scheduledEnd, Math.max(+period.terms.onTimeAt, +period.until)));
    }
    return scheduledEnd;
}

function readRetake(value: unknown): SetRetake {
    const raw = readObject(value, 'set_config_retake_invalid');
    rejectUnknown(raw, ['extra', 'onlyAfterFail', 'requireFullWindow', 'passScore', 'pick'], 'set_config_retake_invalid');
    return {
        extra: readExtra(raw.extra),
        onlyAfterFail: readBoolean(raw.onlyAfterFail, 'set_config_retake_invalid'),
        requireFullWindow: readBoolean(raw.requireFullWindow, 'set_config_retake_invalid'),
        passScore: readPassScore(raw.passScore),
        pick: readEnum(raw.pick, SET_ROUND_PICKS, 'set_config_retake_invalid'),
    };
}

/** Draft pools may be short, including when all candidates were omitted from a copy. */
export function parseSetDrawPools(value: unknown): SetDrawPool[] {
    if (!Array.isArray(value) || !value.length) fail('set_config_draw_invalid');
    const ids = new Set<string>();
    const assigned = new Set<number>();
    const pools: SetDrawPool[] = [];
    for (const entry of value) {
        const raw = readObject(entry, 'set_config_draw_invalid');
        rejectUnknown(raw, ['id', 'name', 'kind', 'pids', 'count'], 'set_config_draw_invalid');
        if (typeof raw.id !== 'string' || !raw.id.trim() || ids.has(raw.id.trim())
            || typeof raw.name !== 'string' || !raw.name.trim() || !Array.isArray(raw.pids)) fail('set_config_draw_invalid');
        if (typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) || raw.count < 1) fail('set_config_draw_quotas_invalid');
        const id = raw.id.trim();
        ids.add(id);
        const kind = readEnum(raw.kind, PROBLEM_KINDS, 'set_config_draw_invalid');
        const pids: number[] = [];
        for (const pid of raw.pids) {
            if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || assigned.has(pid)) fail('set_config_draw_membership');
            assigned.add(pid);
            pids.push(pid);
        }
        pools.push({ id, name: raw.name.trim(), kind, pids, count: raw.count });
    }
    return pools;
}

function readDraw(value: unknown): SetDraw {
    const raw = readObject(value, 'set_config_draw_invalid');
    rejectUnknown(raw, ['enabled', 'quotas', 'pools', 'redrawEachRound', 'allowRepeatAcrossRounds'], 'set_config_draw_invalid');
    const enabled = readBoolean(raw.enabled, 'set_config_draw_invalid');
    const redrawEachRound = readBoolean(raw.redrawEachRound, 'set_config_draw_invalid');
    const allowRepeatAcrossRounds = readBoolean(raw.allowRepeatAcrossRounds, 'set_config_draw_invalid');
    if (Object.hasOwn(raw, 'pools')) {
        if (!enabled || raw.quotas !== null) fail('set_config_draw_invalid');
        return { enabled, quotas: null, pools: parseSetDrawPools(raw.pools), redrawEachRound, allowRepeatAcrossRounds };
    }
    if (!enabled) {
        if (raw.quotas !== null || redrawEachRound !== true || allowRepeatAcrossRounds !== true) fail('set_config_draw_invalid');
        return disabledDraw();
    }
    if (raw.quotas === null) fail('set_config_draw_invalid');
    return {
        enabled: true,
        quotas: readQuotas(raw.quotas),
        redrawEachRound,
        allowRepeatAcrossRounds,
    };
}

export function parseSetSettings(value: unknown): SetSettings {
    const raw = readObject(value, 'set_config_invalid');
    rejectUnknown(
        raw,
        ['codePolicy', 'earlyHandIn', 'feedback', 'scoreboard', 'personalLimit', 'late', 'retake', 'draw', 'experience', 'authorization'],
        'set_config_invalid',
    );
    return {
        ...(Object.hasOwn(raw, 'experience') ? { experience: parseSetExperience(raw.experience) } : {}),
        ...(Object.hasOwn(raw, 'authorization') ? { authorization: parseSetAuthorization(raw.authorization) } : {}),
        codePolicy: readEnum(raw.codePolicy, SET_CODE_POLICIES, 'set_config_code_policy_invalid'),
        earlyHandIn: readBoolean(raw.earlyHandIn, 'set_config_invalid'),
        feedback: readFeedback(raw.feedback),
        scoreboard: readEnum(raw.scoreboard, SET_SCOREBOARDS, 'set_config_scoreboard_invalid'),
        personalLimit: readPersonalLimit(raw.personalLimit),
        late: readLate(raw.late),
        retake: readRetake(raw.retake),
        draw: readDraw(raw.draw),
    };
}

export function parseSetConfig(value: unknown): SetConfig {
    const raw = readObject(value, 'set_config_invalid');
    rejectUnknown(raw, ['schemaVersion', 'purpose', 'publication', 'revision', 'settings'], 'set_config_invalid');
    if (raw.schemaVersion !== SET_CONFIG_SCHEMA_VERSION) fail('set_config_schema_invalid');
    return {
        schemaVersion: SET_CONFIG_SCHEMA_VERSION,
        purpose: readEnum(raw.purpose, SET_PURPOSES, 'set_config_purpose_invalid'),
        publication: readEnum(raw.publication, SET_PUBLICATIONS, 'set_config_publication_invalid'),
        revision: readRevision(raw.revision),
        settings: parseSetSettings(raw.settings),
    };
}

/** Only an absent field selects legacy behavior. A present configuration must parse. */
export function storedSetConfigOrNull(doc: unknown): SetConfig | null {
    if (!isRecord(doc) || !Object.hasOwn(doc, 'setConfig')) return null;
    return parseSetConfig(doc.setConfig);
}

export function readStoredSetConfig(doc: unknown): SetConfig {
    return storedSetConfigOrNull(doc) ?? fail('set_config_missing');
}

function immediateFull(): SetObjectiveFeedback {
    return { when: 'immediate', reveal: 'full' };
}

function codeImmediateFull(): SetCodeFeedback {
    return { when: 'immediate', reveal: 'full', afterDeadline: 'same' };
}

function baseRetake(): SetRetake {
    return {
        extra: 0,
        onlyAfterFail: false,
        requireFullWindow: false,
        passScore: null,
        pick: 'highest_total',
    };
}

export function presetSettings(purpose: SetPurpose): SetSettings {
    const parsed = readEnum(purpose, SET_PURPOSES, 'set_config_purpose_invalid');
    return {
        codePolicy: 'highest',
        earlyHandIn: parsed === 'exam',
        feedback: {
            objective: { when: 'after_deadline', reveal: 'full' },
            code: codeImmediateFull(),
            programFillChannel: 'code',
            gradesReleased: false,
        },
        scoreboard: parsed === 'contest' ? 'live' : 'off',
        personalLimit: { hours: null, requireFullWindow: false },
        late: { enabled: false },
        retake: baseRetake(),
        draw: disabledDraw(),
    };
}

export function createDraftConfig(purpose: SetPurpose): SetConfig {
    return {
        schemaVersion: SET_CONFIG_SCHEMA_VERSION,
        purpose,
        publication: 'draft',
        revision: 1,
        settings: presetSettings(purpose),
    };
}

export function setCreateKindsAllowed(privEditSystem: boolean): readonly SetCreateKind[] {
    if (typeof privEditSystem !== 'boolean') fail('set_create_kind_invalid');
    return privEditSystem ? SET_CREATE_KINDS : (['homework', 'exam'] as const);
}

export function assertCanCreateSetKind(kind: unknown, privEditSystem: boolean): SetCreateKind {
    const parsed = readEnum(kind, SET_CREATE_KINDS, 'set_create_kind_invalid');
    if (!setCreateKindsAllowed(privEditSystem).includes(parsed)) fail('set_create_kind_forbidden');
    return parsed;
}

export function assertSetCombination(settings: SetSettings, problems?: readonly SetProblemFact[]): void {
    checkCombination(parseSetSettings(settings), problems);
}

function checkCombination({ codePolicy, draw }: SetSettings, problems?: readonly SetProblemFact[]): void {
    if (codePolicy === 'acm' && draw.enabled) fail('set_config_acm_draw');
    if (!problems) return;
    if (codePolicy === 'acm') {
        for (const problem of problems) {
            if (!isRecord(problem) || problem.judged !== true || !ACM_KINDS.has(problem.kind)) fail('set_config_acm_kind');
        }
    }
    if ((codePolicy === 'subtask_best' || codePolicy === 'retry_decay') && problems.length > 0) {
        if (!problems.some((problem) => isRecord(problem) && problem.judged === true)) fail('set_config_code_policy_kind');
    }
}

export function assertSetPublishable(config: SetConfig, facts: SetPublishFacts): void {
    const parsed = parseSetConfig(config);
    const beginAt = readDate(facts?.beginAt, 'set_config_schedule_invalid');
    const endAt = readDate(facts?.endAt, 'set_config_schedule_invalid');
    if (beginAt.getTime() >= endAt.getTime()) fail('set_config_schedule_invalid');
    if (typeof facts.problemCount !== 'number' || !Number.isInteger(facts.problemCount) || facts.problemCount < 1) {
        fail('set_config_problems_required');
    }
    // Audience confirmation is a first-publication action, not a requirement to edit legacy published sets.
    if (parsed.publication === 'draft' && facts.audienceConfirmed !== true) fail('set_config_audience_required');
    if (parsed.purpose === 'homework') {
        const hasValidGroups = facts.participantScopeMode === 'groups'
            && Array.isArray(facts.participantGroupIds)
            && facts.participantGroupIds.length > 0
            && facts.participantGroupIds.every((id) => typeof id === 'string' && id.trim().length > 0);
        if (parsed.publication === 'draft') {
            if (!hasValidGroups) fail('set_config_homework_groups_required');
        } else if (facts.participantScopeMode !== undefined && !hasValidGroups) {
            fail('set_config_homework_groups_required');
        }
    }
    const problemsMatch = !!facts.problems && facts.problems.length === facts.problemCount;
    if (parsed.settings.codePolicy === 'acm' && !problemsMatch) fail('set_config_acm_kind');
    if ((parsed.settings.codePolicy === 'subtask_best' || parsed.settings.codePolicy === 'retry_decay') && !problemsMatch) {
        fail('set_config_code_policy_kind');
    }
    checkCombination(parsed.settings, facts.problems);
    const draw = parsed.settings.draw;
    if (draw.enabled) {
        const { poolPids, poolKinds, score } = facts;
        if (!poolPids || !poolKinds) fail('set_config_draw_pool');
        if (draw.pools) {
            if (!isRecord(score)) fail('set_config_draw_score_mixed');
            const excluded = new Set(facts.excludedPids);
            const active = draw.pools.map((pool) => ({ ...pool, pids: pool.pids.filter((pid) => !excluded.has(pid)) }));
            assertSetDrawPools(active, poolPids, poolKinds, score);
        }
        // Existing quota papers were required to cover one draw. New papers and changed draw rules need all rounds.
        const capacity = parsed.publication === 'published' && draw.quotas && facts.unchangedPublishedQuotas
            ? { draw, retake: { extra: 0 } } : parsed.settings;
        const shortages = setDrawShortages(capacity, poolPids, poolKinds);
        if (shortages.length) throw new SetDrawShortageError(shortages);
        if (draw.quotas && facts.paperRange === undefined
            && examDrawUnitContributions({ score, examPaperQuotas: draw.quotas }, poolPids, poolKinds) === null) {
            fail('set_config_draw_score_mixed');
        }
    }
    const minimum = facts.paperRange === undefined ? facts.paperMax : facts.paperRange?.min;
    if (
        parsed.settings.retake.passScore !== null &&
        (typeof minimum !== 'number' || !Number.isFinite(minimum) || parsed.settings.retake.passScore > minimum)
    ) {
        fail('set_config_pass_above_max');
    }
    if (parsed.settings.late.enabled) {
        const onTime = parsed.settings.late.onTimeAt.getTime();
        if (onTime < beginAt.getTime() || onTime >= endAt.getTime()) fail('set_config_late_outside_window');
    }
    const hours = parsed.settings.personalLimit.hours;
    if (hours !== null && hours * HOUR_MS > endAt.getTime() - beginAt.getTime()) fail('set_config_duration_outside_window');
}

function present(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key) && record[key] !== undefined;
}

function legacyRule(value: unknown): LegacyContestRule {
    return readEnum(value, LEGACY_CONTEST_RULES, 'set_legacy_rule_unknown');
}

function legacyDate(value: unknown): Date {
    return readDate(value, 'set_legacy_field_invalid');
}

function legacyBoolean(value: unknown, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    return readBoolean(value, 'set_legacy_field_invalid');
}

function rejectForeignExamFields(record: Record<string, unknown>): void {
    for (const key of ['examPaperQuotas', 'examShowVerdict', 'examPassScore', 'examAttemptLimit']) {
        if (present(record, key)) fail('set_legacy_unexpected_exam_field');
    }
}

function rejectForeignHomeworkField(record: Record<string, unknown>): void {
    if (present(record, 'homeworkShowObjectiveVerdict')) fail('set_legacy_unexpected_homework_field');
}

function legacyHours(value: unknown): number | null {
    if (value === undefined || value === null || value === 0) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) fail('set_legacy_field_invalid');
    return value;
}

function legacyAttemptExtra(record: Record<string, unknown>): number {
    if (!present(record, 'examAttemptLimit')) return 0;
    const raw = record.examAttemptLimit;
    if (typeof raw === 'string' && raw.trim() === '') return 0;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) fail('set_legacy_field_invalid');
    return raw - 1;
}

function legacyPassScore(record: Record<string, unknown>): number | null {
    if (!present(record, 'examPassScore')) return null;
    const raw = record.examPassScore;
    if (raw === 0 || raw === null || (typeof raw === 'string' && raw.trim() === '')) return null;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) fail('set_legacy_field_invalid');
    return raw;
}

function legacyObjective(rule: LegacyContestRule, record: Record<string, unknown>): SetObjectiveFeedback {
    if (rule === 'homework') {
        const flag = record.homeworkShowObjectiveVerdict;
        if (flag === undefined || flag === true) return immediateFull();
        if (flag === false) return { when: 'immediate', reveal: 'none' };
        fail('set_legacy_field_invalid');
    }
    if (rule === 'exam') {
        const flag = record.examShowVerdict;
        if (flag === undefined || flag === true) return immediateFull();
        if (flag === false) return { when: 'after_deadline', reveal: 'full' };
        fail('set_legacy_field_invalid');
    }
    if (rule === 'oi') return { when: 'after_deadline', reveal: 'full' };
    return immediateFull();
}

/** Callers share the parsed settings across all problems in the set. */
export function feedbackSideForProblem(settings: SetSettings, problem: SetProblemFact): 'objective' | 'code' {
    const kind = parseProblemKind(problem.kind);
    if (kind === 'function' || kind === 'programming') return 'code';
    if (kind === 'program_fill' && problem.judged === true) return settings.feedback.programFillChannel;
    return 'objective';
}

function legacyCode(rule: LegacyContestRule): SetCodeFeedback {
    if (rule === 'oi') return { when: 'after_deadline', reveal: 'full', afterDeadline: 'same' };
    if (rule === 'acm') return { when: 'immediate', reveal: 'verdict', afterDeadline: 'full' };
    return codeImmediateFull();
}

function legacyCodePolicy(rule: LegacyContestRule): SetCodePolicy {
    if (rule === 'ioi') return 'highest';
    if (rule === 'strictioi') return 'subtask_best';
    if (rule === 'ledo') return 'retry_decay';
    if (rule === 'acm') return 'acm';
    return 'last';
}

function legacyScoreboard(rule: LegacyContestRule, keepHidden: boolean): SetScoreboard {
    if (rule === 'homework') return 'live';
    if (rule === 'ioi' || rule === 'acm' || rule === 'ledo') return keepHidden ? 'during_only' : 'live';
    return keepHidden ? 'off' : 'after_end';
}

function legacyPurpose(rule: LegacyContestRule): SetPurpose {
    if (rule === 'homework') return 'homework';
    if (rule === 'exam') return 'exam';
    return 'contest';
}

export function legacyHomeworkLate(record: Record<string, unknown>): SetLatePolicy {
    if (!present(record, 'penaltySince') || !present(record, 'endAt')) fail('set_legacy_field_invalid');
    const rules = present(record, 'penaltyRules') ? readPenaltyRules(record.penaltyRules, 'set_legacy_field_invalid') : {};
    const onTimeAt = legacyDate(record.penaltySince);
    const endAt = legacyDate(record.endAt);
    if (onTimeAt.getTime() > endAt.getTime()) fail('set_legacy_field_invalid');
    if (onTimeAt.getTime() === endAt.getTime()) return { enabled: false };
    return { enabled: true, onTimeAt, rules };
}

function legacyDraw(record: Record<string, unknown>): SetDraw {
    if (!present(record, 'examPaperQuotas') || record.examPaperQuotas === null) return disabledDraw();
    try {
        return {
            enabled: true,
            quotas: readQuotas(record.examPaperQuotas),
            redrawEachRound: true,
            allowRepeatAcrossRounds: true,
        };
    } catch (error) {
        if (error instanceof TypeError && error.message === 'set_config_draw_quotas_invalid') fail('set_legacy_field_invalid');
        throw error;
    }
}

/** Converts one stored contest into the equivalent configuration. Does not apply new presets. */
export function mapLegacyContest(doc: unknown): SetConfig {
    const record = readObject(doc, 'set_legacy_field_invalid');
    const rule = legacyRule(record.rule);
    if (rule !== 'exam') rejectForeignExamFields(record);
    if (rule !== 'homework') rejectForeignHomeworkField(record);
    const keepHidden = legacyBoolean(record.keepScoreboardHidden, false);
    if (keepHidden && (rule === 'oi' || rule === 'strictioi')) fail('set_legacy_feedback_unmapped');
    const hours = legacyHours(record.duration);
    const exam = rule === 'exam';
    return parseSetConfig({
        schemaVersion: SET_CONFIG_SCHEMA_VERSION,
        purpose: legacyPurpose(rule),
        publication: 'published',
        revision: 1,
        settings: {
            codePolicy: legacyCodePolicy(rule),
            earlyHandIn: exam,
            feedback: {
                objective: legacyObjective(rule, record),
                code: legacyCode(rule),
                programFillChannel: 'objective',
                gradesReleased: false,
            },
            scoreboard: legacyScoreboard(rule, keepHidden),
            personalLimit: {
                hours,
                requireFullWindow: exam && hours !== null,
            },
            late: record.legacyDeadline !== undefined ? readLate(readObject(record.legacyDeadline, 'set_config_late_invalid').late)
                : rule === 'homework' ? legacyHomeworkLate(record) : { enabled: false },
            retake: exam
                ? {
                      extra: legacyAttemptExtra(record),
                      onlyAfterFail: true,
                      requireFullWindow: true,
                      passScore: legacyPassScore(record),
                      pick: 'last_round',
                  }
                : baseRetake(),
            draw: exam ? legacyDraw(record) : disabledDraw(),
        },
    });
}

export function summarizeSetSettings(settings: SetSettings): string {
    const code = {
        highest: '编程题取本轮最高分',
        last: '编程题取最后一次提交',
        subtask_best: '编程题按子任务最优',
        retry_decay: '编程题按重试衰减',
        acm: 'ACM 罚时',
    }[settings.codePolicy];
    const board = {
        off: '学生排行榜关闭',
        live: '学生排行榜实时',
        after_end: '学生排行榜结束后公开',
        during_only: '学生排行榜只在进行中公开',
    }[settings.scoreboard];
    if (!code || !board) throw new TypeError('set_config_invalid');
    const hours = settings.personalLimit.hours === null ? '不限个人时间' : `个人限时 ${settings.personalLimit.hours} 小时`;
    const late = { late: '允许迟交', practice: '截止后可补题', off: '不允许迟交' }[deadlineMode(settings.late)];
    const draw = settings.draw.enabled ? '开启抽题' : '不抽题';
    return `${code}。${board}。${hours}。${late}。${draw}。`;
}

export const POST_END_ACCESS_MODES = ['hidden', 'view_only', 'practice'] as const;
export type PostEndAccessMode = (typeof POST_END_ACCESS_MODES)[number];
export type PostEndPracticeKind = 'contest_correction' | 'set_practice' | 'none';

const POST_END_CONTEST_CORRECTION_RULES = new Set<string>(['acm', 'oi', 'ioi', 'ledo', 'strictioi']);

export interface PostEndCapabilityInput {
    purpose?: SetPurpose | null;
    rule?: string | null;
    participationMode?: 'individual' | 'team' | string | null;
}

/**
 * Classifies which post-end practice mechanism a container actually supports at runtime.
 * Never expands free practice to container types that lack a runtime practice path.
 */
export function resolvePostEndPracticeKind(input: PostEndCapabilityInput): PostEndPracticeKind {
    const rule = typeof input.rule === 'string' ? input.rule : '';
    if (POST_END_CONTEST_CORRECTION_RULES.has(rule)) {
        return 'contest_correction';
    }
    const purpose = input.purpose ?? null;
    if (purpose === 'homework' || purpose === 'exam' || (purpose === null && (rule === 'homework' || rule === 'exam'))) {
        return input.participationMode === 'team' ? 'none' : 'set_practice';
    }
    return 'none';
}

export function supportsVirtualContestOption(input: PostEndCapabilityInput): boolean {
    if (input.participationMode === 'team') return false;
    if (input.purpose === 'contest') return true;
    if (input.purpose === 'homework' || input.purpose === 'exam') return false;
    const rule = typeof input.rule === 'string' ? input.rule : '';
    return POST_END_CONTEST_CORRECTION_RULES.has(rule);
}

export interface PostEndAccessSource {
    practiceKind: PostEndPracticeKind;
    allowPostContestView?: boolean | null;
    allowPostContestPractice?: boolean | null;
    allowPostContestSubmit?: boolean | null;
    late?: SetLatePolicy | SetDeadlineTerms | null;
}

/** Lossless read projection from stored post-end flags + late policy to the 3-state UI radio. */
export function resolvePostEndAccess(source: PostEndAccessSource): PostEndAccessMode {
    if (source.allowPostContestView === false) return 'hidden';
    if (source.practiceKind === 'contest_correction') {
        return source.allowPostContestPractice !== false && source.allowPostContestSubmit !== false
            ? 'practice'
            : 'view_only';
    }
    if (source.practiceKind === 'set_practice') {
        const mode = source.late ? deadlineMode(source.late) : 'off';
        return mode === 'practice' && source.allowPostContestSubmit !== false ? 'practice' : 'view_only';
    }
    return 'view_only';
}

export interface PostEndAccessPatch {
    allowPostContestView: boolean;
    allowPostContestPractice?: boolean;
    allowPostContestSubmit?: boolean;
    late?: SetDeadlineTerms;
}

/**
 * Computes the minimal explicit field updates when a teacher intentionally selects a 3-state
 * post-end access level. Callers must NOT call this when the teacher did not change access level.
 */
export function planPostEndAccessPatch(
    practiceKind: PostEndPracticeKind,
    target: PostEndAccessMode,
    currentLate?: SetLatePolicy | SetDeadlineTerms | null,
): PostEndAccessPatch {
    const parsedTarget = readEnum(target, POST_END_ACCESS_MODES, 'set_config_late_invalid');
    if (practiceKind === 'contest_correction') {
        if (parsedTarget === 'hidden') {
            return {
                allowPostContestView: false,
                allowPostContestPractice: false,
                allowPostContestSubmit: false,
            };
        }
        if (parsedTarget === 'view_only') {
            return {
                allowPostContestView: true,
                allowPostContestPractice: false,
                allowPostContestSubmit: false,
            };
        }
        return {
            allowPostContestView: true,
            allowPostContestPractice: true,
            allowPostContestSubmit: true,
        };
    }
    if (practiceKind === 'set_practice') {
        const mode = currentLate ? deadlineMode(currentLate) : 'off';
        if (parsedTarget === 'practice') {
            if (mode === 'late') fail('set_config_late_invalid');
            return {
                allowPostContestView: true,
                allowPostContestSubmit: true,
                late: { enabled: false, practice: true },
            };
        }
        if (parsedTarget === 'hidden') {
            return mode === 'practice'
                ? { allowPostContestView: false, late: { enabled: false } }
                : { allowPostContestView: false };
        }
        return mode === 'practice'
            ? { allowPostContestView: true, late: { enabled: false } }
            : { allowPostContestView: true };
    }
    if (parsedTarget === 'practice') fail('set_config_late_invalid');
    return { allowPostContestView: parsedTarget !== 'hidden' };
}
