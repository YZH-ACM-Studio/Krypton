import { storedSetConfigOrNull, type SetFeedback, type SetPublication } from './set-config';

export const EXAM_CONTROL_MINUTE_MS = 60_000;
export const DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES = 30;
export const DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES = 0;
export const DISCONNECT_READONLY_MS = 15_000;
export const AUTO_SAVE_WINDOW_MS = 30_000;

export const ROUND_CLOSE_REASONS = Object.freeze([
    'timeout',
    'student_hand_in',
    'admin_force_hand_in',
    'legacy_unknown',
] as const);
export type RoundCloseReason = (typeof ROUND_CLOSE_REASONS)[number];

export const EXAM_CONTROL_ACTIONS = Object.freeze([
    'pause',
    'resume',
    'extend_deadline',
    'reduce_deadline',
    'reopen_timeout_round',
    'undo_hand_in',
] as const);
export type ExamControlAction = (typeof EXAM_CONTROL_ACTIONS)[number];

export type ReopenActionKind = 'reopen_timeout_round' | 'undo_hand_in';

export const STUDENT_ENTRY_STAGES = Object.freeze([
    'not_entered',
    'entered_not_started',
    'answering',
    'supplement_answering',
    'finished',
] as const);
export type StudentEntryStage = (typeof STUDENT_ENTRY_STAGES)[number];

export const ROUND_INTENTS = Object.freeze([
    'open_new',
    'resume_current',
    'reopen_closed',
    'supplement_added',
] as const);
export type RoundIntent = (typeof ROUND_INTENTS)[number];

export const NETWORK_WAIT_REASONS = Object.freeze([
    'none',
    'switch_machine_lock_pending',
    'extend_lock_expired_pending',
    'lock_apply_failed',
] as const);
export type NetworkWaitReason = (typeof NETWORK_WAIT_REASONS)[number];

export interface NetworkWaitState {
    waiting: boolean;
    reason: NetworkWaitReason;
    /** 换机确认或原锁到期续锁未确认期间必须遮蔽试题（Q10、Q12、§3.2）。 */
    obscurePaper: boolean;
    confirmedLockUntil?: Date | null;
    endpointId?: string | null;
    /** 旧机离线待解除仅作监考提示，不阻塞已获批的新机作答（Q11）。 */
    oldEndpointReleasePending?: boolean;
}

export const NO_NETWORK_WAIT: Readonly<NetworkWaitState> = Object.freeze({
    waiting: false,
    reason: 'none',
    obscurePaper: false,
});

export interface FeedbackOpenedFacts {
    /** 全局三项之一：截止后反馈已开放（或曾开放后隐藏）。 */
    afterDeadlineFeedbackOpened: boolean;
    /** 全局三项之二：自由补题已开放（或曾开放后隐藏）。 */
    freePracticeOpened: boolean;
    /** 全局三项之三：题目答案已开放（或曾开放后隐藏）。 */
    answersOpened: boolean;
    /** 本轮结束后，客观题曾开放作答期不可见的新增反馈（曾开放再隐藏仍为 true）。 */
    objectiveNewFeedbackOpened: boolean;
    /** 本轮结束后，代码题曾开放作答期不可见的新增反馈（曾开放再隐藏仍为 true）。 */
    codeNewFeedbackOpened: boolean;
    /** 作答期间原本允许的客观题即时反馈（不阻止恢复，Q18 / A24）。 */
    hadImmediateObjectiveFeedback?: boolean;
    /** 作答期间原本允许的代码题即时反馈（不阻止恢复，Q18 / A24）。 */
    hadImmediateCodeFeedback?: boolean;
}

interface ExamControlTextEntry {
    zh: string;
    en: string;
}

export const EXAM_CONTROL_TEXT = Object.freeze({
    exam_control_time_invalid: {
        zh: '时间参数无效，请刷新页面后重试。',
        en: 'The time value is invalid. Reload the page and try again.',
    },
    exam_control_buffer_invalid: {
        zh: '考后缓冲或封锁时长必须是非负整数分钟。',
        en: 'The post-exam buffer or lockout duration must be a nonnegative integer in minutes.',
    },
    exam_control_close_reason_invalid: {
        zh: '轮次关闭原因无效。',
        en: 'The round close reason is invalid.',
    },
    exam_control_action_invalid: {
        zh: '作答控制操作无效。',
        en: 'The exam control action is invalid.',
    },
    exam_control_extend_minutes_invalid: {
        zh: '延时分钟数必须是大于 0 的整数。',
        en: 'Extension minutes must be a positive integer.',
    },
    exam_control_extend_required: {
        zh: '该轮次已到达截止时间，恢复原卷时必须同时指定有效的延时分钟数。',
        en: 'This round has passed its deadline and requires a positive extension to reopen.',
    },
    exam_control_operation_id_invalid: {
        zh: '操作标识无效，请刷新页面后重试。',
        en: 'The operation ID is invalid. Reload and try again.',
    },
    exam_control_operation_conflict: {
        zh: '该操作标识已用于不同参数，请刷新当前状态后再重新发起操作。',
        en: 'This operation ID was already used with different parameters. Refresh and submit a new request.',
    },
    exam_control_round_not_open: {
        zh: '该轮次未处于作答中，不能调减截止时间。',
        en: 'This round is not currently open, so its deadline cannot be reduced.',
    },
    exam_control_reduce_before_base: {
        zh: '调减后的截止时间不能早于本轮原始截止时间。',
        en: 'The reduced deadline cannot be earlier than the round base deadline.',
    },
    exam_control_reduce_not_earlier: {
        zh: '调减后的截止时间必须早于当前有效截止时间。',
        en: 'The reduced deadline must be earlier than the current effective deadline.',
    },
    exam_control_reduce_not_future: {
        zh: '调减后的截止时间必须晚于当前时间，请重新选择截止时刻。',
        en: 'The reduced deadline must be strictly after the current server time.',
    },
    exam_control_no_round_to_reopen: {
        zh: '该生在本场尚未开启正式作答轮次，没有可恢复的原卷。',
        en: 'This student has not started any formal round in this exam.',
    },
    exam_control_round_not_found: {
        zh: '未找到指定的作答轮次，请刷新当前考生状态后重试。',
        en: 'The target round was not found. Refresh the student status and try again.',
    },
    exam_control_not_latest_round: {
        zh: '该生已开启更新的作答轮次，只能恢复或撤销最近开启的一轮。',
        en: 'The student has opened a newer round. Only the most recently opened round can be reopened or undone.',
    },
    exam_control_round_already_open: {
        zh: '该轮次仍在作答中，无需恢复或撤销交卷。',
        en: 'This round is already open.',
    },
    exam_control_force_hand_in_irreversible: {
        zh: '管理员强制交卷不可撤销，也不能通过延时恢复原卷或补答。',
        en: 'An administrator force hand-in cannot be undone, reopened, or supplemented.',
    },
    exam_control_close_reason_unknown: {
        zh: '历史记录缺少可证明的关闭原因，不能恢复原卷或撤销交卷。',
        en: 'The round close reason cannot be proven from historical data, so recovery is blocked.',
    },
    exam_control_close_reason_mismatch: {
        zh: '所选恢复方式与该轮次的实际关闭原因不匹配，请刷新后使用对应操作。',
        en: 'The requested recovery action does not match how this round closed.',
    },
    exam_control_after_deadline_feedback_opened: {
        zh: '截止后反馈已开放，不能再恢复原卷或撤销交卷。',
        en: 'After-deadline feedback has already opened, so this round cannot be reopened.',
    },
    exam_control_free_practice_opened: {
        zh: '自由补题已开放，不能再恢复原卷或撤销交卷。',
        en: 'Free practice has already opened, so this round cannot be reopened.',
    },
    exam_control_answers_opened: {
        zh: '题目答案已开放，不能再恢复原卷或撤销交卷。',
        en: 'Answers have already opened, so this round cannot be reopened.',
    },
    exam_control_objective_feedback_opened: {
        zh: '本轮结束后曾开放客观题新增反馈，不能再恢复原卷或撤销交卷。',
        en: 'New objective feedback opened after this round closed, so recovery is blocked.',
    },
    exam_control_code_feedback_opened: {
        zh: '本轮结束后曾开放代码题新增反馈，不能再恢复原卷或撤销交卷。',
        en: 'New code feedback opened after this round closed, so recovery is blocked.',
    },
    exam_control_paused: {
        zh: '当前已被教师暂停作答，暂停期间不可编辑、保存、提交、自测或主动交卷。',
        en: 'Answering is paused by the teacher. Editing, saving, submitting, self-testing, and hand-in are disabled.',
    },
    exam_control_stale_version: {
        zh: '作答状态已变更，旧请求未受理，请确认最新状态后重新提交。',
        en: 'The control state changed before this request was accepted. Reload status and submit again.',
    },
    exam_control_readiness_wait: {
        zh: '这台电脑还有必过项未通过，请等待复测或联系监考教师。',
        en: 'Required checks are pending on this computer. Wait for a retest or contact the proctor.',
    },
    exam_control_network_wait: {
        zh: '正在等待终端确认网络锁生效，确认前不能查看试题或作答。',
        en: 'Waiting for endpoint network lock confirmation before displaying questions or accepting writes.',
    },
    exam_control_deadline_passed: {
        zh: '已到达本轮有效截止时间，不能再受理作答写入。',
        en: 'The effective round deadline has passed.',
    },
    exam_control_round_closed: {
        zh: '本轮作答已结束，不能再保存或提交。',
        en: 'This round is closed.',
    },
    exam_control_original_problem_locked: {
        zh: '原卷题目已锁定，当前仅允许补答交卷后新增的题目。',
        en: 'Original round problems are locked. Only newly added problems may be answered.',
    },
} as const satisfies Record<string, ExamControlTextEntry>);

export type ExamControlErrorCode = keyof typeof EXAM_CONTROL_TEXT;

export function examControlMessage(code: string): string {
    const entry = EXAM_CONTROL_TEXT[code as ExamControlErrorCode];
    if (!entry) throw new TypeError('exam_control_action_invalid');
    return entry.zh;
}

function assertValidDate(value: Date): Date {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        throw new TypeError('exam_control_time_invalid');
    }
    return value;
}

export function isRoundCloseReason(value: unknown): value is RoundCloseReason {
    return typeof value === 'string' && (ROUND_CLOSE_REASONS as readonly string[]).includes(value);
}

/** 严格解析显式关闭原因；缺省或非法值抛错。 */
export function parseRoundCloseReason(raw: unknown): RoundCloseReason {
    if (isRoundCloseReason(raw)) return raw;
    throw new TypeError('exam_control_close_reason_invalid');
}

/** 读取历史或当前轮次的关闭原因：缺省收敛为 legacy_unknown，非法显式值立即报错（§3.1）。 */
export function resolveRoundCloseReason(raw: unknown): RoundCloseReason {
    if (raw === undefined || raw === null) return 'legacy_unknown';
    return parseRoundCloseReason(raw);
}

export function isExamControlAction(value: unknown): value is ExamControlAction {
    return typeof value === 'string' && (EXAM_CONTROL_ACTIONS as readonly string[]).includes(value);
}

export interface PostExamBufferConfig {
    entryMode?: unknown;
    clientLoginBlockAfterMinutes?: unknown;
    postExamBufferMinutes?: unknown;
}

function readBufferMinutes(raw: unknown, fallback: number): number {
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        throw new TypeError('exam_control_buffer_invalid');
    }
    return raw;
}

/** Q15 / §3.2: 客户端场次用 clientLoginBlockAfterMinutes ?? 30（保留显式 0）；普通网页用 postExamBufferMinutes ?? 0。 */
export function effectivePostExamBufferMinutes(config: PostExamBufferConfig): number {
    if (config.entryMode === 'client_required') {
        return readBufferMinutes(config.clientLoginBlockAfterMinutes, DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES);
    }
    return readBufferMinutes(config.postExamBufferMinutes, DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES);
}

export function effectivePostExamBufferMs(config: PostExamBufferConfig): number {
    return effectivePostExamBufferMinutes(config) * EXAM_CONTROL_MINUTE_MS;
}

/** Q16: 全场考后缓冲从原统一截止 T 起算一次，个人延时或交卷不重算缓冲。 */
export function contestBufferEndAt(contestEndAt: Date, config: PostExamBufferConfig): Date {
    const end = assertValidDate(contestEndAt);
    const result = new Date(end.getTime() + effectivePostExamBufferMs(config));
    return assertValidDate(result);
}

export interface BaseRoundDeadlineInput {
    /** 本场原统一最终截止 T（不被个人延时改写）。 */
    contestEndAt: Date;
    /** 本轮正式开卷时刻。 */
    startedAt: Date;
    /** 个人限时毫秒数；无个人限时传 null/undefined。 */
    personalLimitMs?: number | null;
}

/** §3.2: 计算未加时的原始个人截止 D0 = min(T, startedAt + personalLimitMs) 或 T。 */
export function computeBaseRoundDeadline(input: BaseRoundDeadlineInput): Date {
    const end = assertValidDate(input.contestEndAt);
    const started = assertValidDate(input.startedAt);
    const limit = input.personalLimitMs;
    if (limit === undefined || limit === null) return new Date(end.getTime());
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        throw new TypeError('exam_control_time_invalid');
    }
    return new Date(Math.min(started.getTime() + limit, end.getTime()));
}

/** §3.2: 本轮有效截止 D 永远满足 D >= D0；非法覆盖时间直接报错。 */
export function effectiveRoundDeadline(baseDeadline: Date, overrideDeadline?: Date | null): Date {
    const base = assertValidDate(baseDeadline);
    if (overrideDeadline === undefined || overrideDeadline === null) return new Date(base.getTime());
    const override = assertValidDate(overrideDeadline);
    return new Date(Math.max(base.getTime(), override.getTime()));
}

export interface ExtendDeadlineRecord {
    operationId: string;
    extendMinutes: number;
    targetRoundNo?: number;
    resultingDeadline: Date;
    appliedAt: Date;
}

export interface ComputeExtendedDeadlineInput {
    /** 当前有效截止时间 D。 */
    currentDeadline: Date;
    /** 本次服务端生效时刻 now。 */
    now: Date;
    /** 追加延时的正整数分钟数 m。 */
    extendMinutes: number;
    /** 幂等操作标识（可选）。 */
    operationId?: string;
    /** 目标轮次号（可选，用于幂等重放参数一致校验）。 */
    targetRoundNo?: number;
    /** 已受理的同操作记录（用于网络重试幂等返回原结果，不重复加时）。 */
    priorOperation?: ExtendDeadlineRecord | null;
}

export type ComputeExtendedDeadlineResult =
    | {
        ok: true;
        deadline: Date;
        anchorAt: Date;
        idempotentReplay: boolean;
    }
    | {
        ok: false;
        code: ExamControlErrorCode;
        message: string;
    };

function failResult(code: ExamControlErrorCode): { ok: false; code: ExamControlErrorCode; message: string } {
    return { ok: false, code, message: examControlMessage(code) };
}

/** Q21 / §3.2: 延长 m 分钟取 max(D, now) + m；同 operationId 同参数重试幂等不重复加时，不同参数拒绝。 */
export function computeExtendedDeadline(input: ComputeExtendedDeadlineInput): ComputeExtendedDeadlineResult {
    const current = assertValidDate(input.currentDeadline);
    const now = assertValidDate(input.now);

    if (input.operationId !== undefined) {
        if (typeof input.operationId !== 'string' || !input.operationId.trim()) {
            return failResult('exam_control_operation_id_invalid');
        }
    }

    if (typeof input.extendMinutes !== 'number' || !Number.isSafeInteger(input.extendMinutes) || input.extendMinutes < 1) {
        return failResult('exam_control_extend_minutes_invalid');
    }

    if (input.operationId && input.priorOperation && input.priorOperation.operationId === input.operationId) {
        const prior = input.priorOperation;
        const priorDeadline = assertValidDate(prior.resultingDeadline);
        const priorApplied = assertValidDate(prior.appliedAt);
        const sameMinutes = prior.extendMinutes === input.extendMinutes;
        const sameRound = (input.targetRoundNo ?? null) === (prior.targetRoundNo ?? null);
        if (!sameMinutes || !sameRound) {
            return failResult('exam_control_operation_conflict');
        }
        return {
            ok: true,
            deadline: new Date(priorDeadline.getTime()),
            anchorAt: new Date(priorApplied.getTime()),
            idempotentReplay: true,
        };
    }

    const anchorMs = Math.max(current.getTime(), now.getTime());
    const next = new Date(anchorMs + input.extendMinutes * EXAM_CONTROL_MINUTE_MS);
    assertValidDate(next);
    return {
        ok: true,
        deadline: next,
        anchorAt: new Date(anchorMs),
        idempotentReplay: false,
    };
}

export interface ReduceDeadlineInput {
    /** 本轮未加时的原始截止时间 D0。 */
    baseDeadline: Date;
    /** 本轮当前有效截止时间 D。 */
    currentDeadline: Date;
    /** 教师拟调整到的新截止时间 target。 */
    targetDeadline: Date;
    /** 服务端确认生效时刻 now。 */
    now: Date;
    /** 轮次状态；若传入且不是 open 则拒绝调减（活跃补答轮次需显式声明 hasActiveSupplement）。 */
    roundState?: 'open' | 'closed';
    /** 是否处于活跃补答窗口（已主动交卷、有待补答新题且未过截止）。 */
    hasActiveSupplement?: boolean;
}

export type ReduceDeadlineValidation =
    | { ok: true; deadline: Date }
    | { ok: false; code: ExamControlErrorCode; message: string };

/** Q22 / §3.2: 调减必须满足本轮仍在进行（或处于活跃补答窗口）且 D0 <= target < D 且 target > now。 */
export function validateReducedDeadline(input: ReduceDeadlineInput): ReduceDeadlineValidation {
    const base = assertValidDate(input.baseDeadline);
    const current = assertValidDate(input.currentDeadline);
    const target = assertValidDate(input.targetDeadline);
    const now = assertValidDate(input.now);

    if (current.getTime() < base.getTime()) {
        throw new TypeError('exam_control_time_invalid');
    }
    const roundActive = input.roundState === undefined
        || input.roundState === 'open'
        || (input.roundState === 'closed' && input.hasActiveSupplement === true);
    if (!roundActive || now.getTime() >= current.getTime()) {
        return failResult('exam_control_round_not_open');
    }
    if (target.getTime() < base.getTime()) {
        return failResult('exam_control_reduce_before_base');
    }
    if (target.getTime() >= current.getTime()) {
        return failResult('exam_control_reduce_not_earlier');
    }
    if (target.getTime() <= now.getTime()) {
        return failResult('exam_control_reduce_not_future');
    }
    return { ok: true, deadline: new Date(target.getTime()) };
}

export interface StudentBrowserUnlockInput {
    /** 本场原统一截止 T；若提供，未超过 T 时沿用原规则 T + B。 */
    contestEndAt?: Date | null;
    /** 该生本轮有效截止 D；未开卷或无个别调整时可为空。 */
    effectiveDeadline?: Date | null;
    /** 场次考后缓冲/封锁配置。 */
    bufferConfig: PostExamBufferConfig;
}

/** Q6 / Q15 / §3.2: 要求使用客户端的场次返回该生普通浏览器解封时刻 (max(T, D) + B 或 D + B)；普通网页场返回 null。 */
export function studentBrowserUnlockAt(input: StudentBrowserUnlockInput): Date | null {
    if (input.bufferConfig.entryMode !== 'client_required') return null;
    const contestEnd = input.contestEndAt ? assertValidDate(input.contestEndAt) : null;
    const personalEnd = input.effectiveDeadline ? assertValidDate(input.effectiveDeadline) : null;
    let anchorMs: number;
    if (contestEnd && personalEnd) {
        anchorMs = Math.max(contestEnd.getTime(), personalEnd.getTime());
    } else if (personalEnd) {
        anchorMs = personalEnd.getTime();
    } else if (contestEnd) {
        anchorMs = contestEnd.getTime();
    } else {
        throw new TypeError('exam_control_time_invalid');
    }
    const unlock = new Date(anchorMs + effectivePostExamBufferMs(input.bufferConfig));
    return assertValidDate(unlock);
}

/** 左闭右开：now >= unlockAt 时普通浏览器解封；非客户端场次始终返回 true。 */
export function isStudentBrowserUnlocked(now: Date, input: StudentBrowserUnlockInput): boolean {
    const serverNow = assertValidDate(now);
    const unlockAt = studentBrowserUnlockAt(input);
    if (!unlockAt) return true;
    return serverNow.getTime() >= unlockAt.getTime();
}

export interface ParticipantAfterDeadlineFact {
    roundState: 'open' | 'closed';
    effectiveDeadline: Date;
    /** 已交卷但仍有本轮新增题待补答窗口（Q34）。 */
    hasPendingSupplement?: boolean;
    closeReason?: RoundCloseReason | null;
    /** 以下状态不提前释放正式作答资格（Q4、Q12、Q31、§3.2）。 */
    paused?: boolean;
    disconnected?: boolean;
    networkWait?: NetworkWaitState | boolean;
}

/** 判定单个学生在 now 时刻是否仍保有正式作答或新增题补答资格（左闭右开：now < D）。 */
export function isParticipantBlockingAfterDeadline(participant: ParticipantAfterDeadlineFact, now: Date): boolean {
    const serverNow = assertValidDate(now);
    const deadline = assertValidDate(participant.effectiveDeadline);
    if (serverNow.getTime() >= deadline.getTime()) return false;
    if (participant.roundState === 'open') {
        // 暂停、断线、等锁均不提前释放正式作答资格（Q4、Q12、Q31）
        return true;
    }
    if (participant.hasPendingSupplement) {
        const reason = resolveRoundCloseReason(participant.closeReason);
        return reason === 'student_hand_in';
    }
    return false;
}

export interface ContestAfterDeadlineInput {
    /** 本场原统一最终截止 T。 */
    contestEndAt: Date;
    /** 场次考后缓冲/封锁配置。 */
    bufferConfig: PostExamBufferConfig;
    /** 当前服务端判定时刻。 */
    now: Date;
    /** 本场可能影响全场开放的考生作答事实集合。 */
    participants: readonly ParticipantAfterDeadlineFact[];
}

export interface ContestAfterDeadlineEvaluation {
    open: boolean;
    bufferEndAt: Date;
    blockingCount: number;
    latestBlockingDeadline: Date | null;
}

/** Q4 / Q5 / Q14 / Q16 / Q34: 评估全场统一截止后反馈、自由补题与答案是否达到开放条件。 */
export function evaluateContestAfterDeadline(input: ContestAfterDeadlineInput): ContestAfterDeadlineEvaluation {
    const serverNow = assertValidDate(input.now);
    const bufferEnd = contestBufferEndAt(input.contestEndAt, input.bufferConfig);
    let blockingCount = 0;
    let latestBlockingMs: number | null = null;
    for (const participant of input.participants) {
        if (!isParticipantBlockingAfterDeadline(participant, serverNow)) continue;
        blockingCount += 1;
        const deadlineMs = participant.effectiveDeadline.getTime();
        if (latestBlockingMs === null || deadlineMs > latestBlockingMs) {
            latestBlockingMs = deadlineMs;
        }
    }
    const open = serverNow.getTime() >= bufferEnd.getTime() && blockingCount === 0;
    return {
        open,
        bufferEndAt: bufferEnd,
        blockingCount,
        latestBlockingDeadline: latestBlockingMs === null ? null : new Date(latestBlockingMs),
    };
}

export function isContestAfterDeadlineOpen(input: ContestAfterDeadlineInput): boolean {
    return evaluateContestAfterDeadline(input).open;
}

export function emptyFeedbackOpenedFacts(): FeedbackOpenedFacts {
    return {
        afterDeadlineFeedbackOpened: false,
        freePracticeOpened: false,
        answersOpened: false,
        objectiveNewFeedbackOpened: false,
        codeNewFeedbackOpened: false,
    };
}

/** Q18 / §3.2: 单调合并开放事实，曾开放后再隐藏仍保持 true，不可倒退。 */
export function mergeFeedbackOpenedFacts(
    current: FeedbackOpenedFacts,
    historical?: Partial<FeedbackOpenedFacts> | null,
): FeedbackOpenedFacts {
    return {
        afterDeadlineFeedbackOpened: Boolean(current.afterDeadlineFeedbackOpened || historical?.afterDeadlineFeedbackOpened),
        freePracticeOpened: Boolean(current.freePracticeOpened || historical?.freePracticeOpened),
        answersOpened: Boolean(current.answersOpened || historical?.answersOpened),
        objectiveNewFeedbackOpened: Boolean(current.objectiveNewFeedbackOpened || historical?.objectiveNewFeedbackOpened),
        codeNewFeedbackOpened: Boolean(current.codeNewFeedbackOpened || historical?.codeNewFeedbackOpened),
        ...(current.hadImmediateObjectiveFeedback || historical?.hadImmediateObjectiveFeedback
            ? { hadImmediateObjectiveFeedback: true } : {}),
        ...(current.hadImmediateCodeFeedback || historical?.hadImmediateCodeFeedback
            ? { hadImmediateCodeFeedback: true } : {}),
    };
}

export interface DeriveFeedbackOpenedInput {
    feedback: SetFeedback;
    roundClosedAt: Date | null;
    now: Date;
    contestAfterDeadlineOpen: boolean;
    freePracticeEnabled: boolean;
    answersPublished: boolean;
    answersAfterDeadlineEnabled?: boolean;
    hasObjectiveProblems?: boolean;
    hasCodeProblems?: boolean;
    /** 持久化历史事实：只要曾开放过，事后隐藏或改配置也必须继续阻断恢复（Q18 / A22）。 */
    historical?: Partial<FeedbackOpenedFacts> | null;
}

/** 结合当前规则、时间与历史持久化锁存事实，区分作答期既有即时反馈与轮后新增开放反馈。 */
export function deriveFeedbackOpenedFacts(input: DeriveFeedbackOpenedInput): FeedbackOpenedFacts {
    const serverNow = assertValidDate(input.now);
    const closedAt = input.roundClosedAt ? assertValidDate(input.roundClosedAt) : null;
    const roundClosed = closedAt !== null && serverNow.getTime() >= closedAt.getTime();
    const hasObjective = input.hasObjectiveProblems ?? true;
    const hasCode = input.hasCodeProblems ?? true;
    const { objective, code, gradesReleased } = input.feedback;

    const hadImmediateObjectiveFeedback = hasObjective && objective.when === 'immediate' && objective.reveal !== 'none';
    const hadImmediateCodeFeedback = hasCode && code.when === 'immediate' && code.reveal !== 'none';

    const objectiveAfterDeadlineRule = hasObjective && objective.when === 'after_deadline' && objective.reveal !== 'none';
    const codeElevatesAfterDeadline = hasCode && code.afterDeadline === 'full'
        && (code.when !== 'immediate' || code.reveal !== 'full');
    const codeAfterDeadlineRule = hasCode
        && ((code.when === 'after_deadline' && code.reveal !== 'none') || codeElevatesAfterDeadline);

    const afterDeadlineFeedbackOpened = Boolean(
        input.contestAfterDeadlineOpen && (objectiveAfterDeadlineRule || codeAfterDeadlineRule),
    );
    const freePracticeOpened = Boolean(input.contestAfterDeadlineOpen && input.freePracticeEnabled);
    const answersOpened = Boolean(
        input.answersPublished || (input.contestAfterDeadlineOpen && input.answersAfterDeadlineEnabled),
    );

    const objectiveNewFeedbackOpened = hasObjective && objective.reveal !== 'none' && (
        (objective.when === 'after_round' && roundClosed)
        || (objective.when === 'after_deadline' && input.contestAfterDeadlineOpen)
        || (objective.when === 'after_release' && gradesReleased)
    );
    const codeNewFeedbackOpened = hasCode && (
        (code.reveal !== 'none' && (
            (code.when === 'after_round' && roundClosed)
            || (code.when === 'after_deadline' && input.contestAfterDeadlineOpen)
            || (code.when === 'after_release' && gradesReleased)
        ))
        || (input.contestAfterDeadlineOpen && codeElevatesAfterDeadline)
    );

    return mergeFeedbackOpenedFacts({
        afterDeadlineFeedbackOpened,
        freePracticeOpened,
        answersOpened,
        objectiveNewFeedbackOpened,
        codeNewFeedbackOpened,
        ...(hadImmediateObjectiveFeedback ? { hadImmediateObjectiveFeedback: true } : {}),
        ...(hadImmediateCodeFeedback ? { hadImmediateCodeFeedback: true } : {}),
    }, input.historical);
}

export interface RoundSummaryForReopen {
    roundNo: number;
    state: 'open' | 'closed';
    startedAt: Date;
    closedAt?: Date | null;
    closeReason?: RoundCloseReason | null;
    effectiveDeadline: Date;
    /** 仅作调用方上下文标记：计分轮不影响最近实际开卷轮次判定（Q19 / A26）。 */
    isScoringRound?: boolean;
}

/** Q19: 按实际开卷顺序返回最近开启的一轮（startedAt 较晚者优先，同时刻按 roundNo 较大者）。 */
export function findLatestOpenedRound<R extends { roundNo: number; startedAt: Date }>(rounds: readonly R[]): R | null {
    let latest: R | null = null;
    for (const round of rounds) {
        const startedMs = assertValidDate(round.startedAt).getTime();
        if (!latest) {
            latest = round;
            continue;
        }
        const latestMs = latest.startedAt.getTime();
        if (startedMs > latestMs || (startedMs === latestMs && round.roundNo > latest.roundNo)) {
            latest = round;
        }
    }
    return latest;
}

export interface CanReopenOrUndoRoundInput {
    action: ReopenActionKind;
    targetRoundNo: number;
    rounds: readonly RoundSummaryForReopen[];
    now: Date;
    feedbackFacts: FeedbackOpenedFacts;
    /** 传入 null 表示明确不附带延时；传入正整数表示同时延时的分钟数；省略时仅做资格校验（除非 enforceExtension 为 true）。 */
    extendMinutes?: number | null;
    /** 为 true 时，需要延时的恢复/撤销若未提供 extendMinutes 也直接拒绝。 */
    enforceExtension?: boolean;
}

export type ReopenEligibilityResult =
    | {
        allowed: true;
        targetRoundNo: number;
        closeReason: 'timeout' | 'student_hand_in';
        requiresExtension: boolean;
        newDeadline: Date | null;
    }
    | {
        allowed: false;
        code: ExamControlErrorCode;
        message: string;
    };

function denyReopen(code: ExamControlErrorCode): { allowed: false; code: ExamControlErrorCode; message: string } {
    return { allowed: false, code, message: examControlMessage(code) };
}

/** Q13 / Q17 / Q18 / Q19 / §3.2: 判定自然超时恢复或撤销学生主动交卷的唯一资格入口。 */
export function canReopenOrUndoRound(input: CanReopenOrUndoRoundInput): ReopenEligibilityResult {
    const serverNow = assertValidDate(input.now);
    if (input.action !== 'reopen_timeout_round' && input.action !== 'undo_hand_in') {
        throw new TypeError('exam_control_action_invalid');
    }
    if (!input.rounds.length) return denyReopen('exam_control_no_round_to_reopen');

    const seenRoundNos = new Set<number>();
    for (const round of input.rounds) {
        assertValidDate(round.startedAt);
        assertValidDate(round.effectiveDeadline);
        if (!Number.isSafeInteger(round.roundNo) || round.roundNo < 1 || seenRoundNos.has(round.roundNo)) {
            throw new TypeError('exam_control_round_not_found');
        }
        seenRoundNos.add(round.roundNo);
    }

    const latest = findLatestOpenedRound(input.rounds);
    const target = input.rounds.find((round) => round.roundNo === input.targetRoundNo);
    if (!target) return denyReopen('exam_control_round_not_found');
    if (!latest || target.roundNo !== latest.roundNo) return denyReopen('exam_control_not_latest_round');
    if (target.state !== 'closed') return denyReopen('exam_control_round_already_open');

    const reason = resolveRoundCloseReason(target.closeReason);
    if (reason === 'admin_force_hand_in') return denyReopen('exam_control_force_hand_in_irreversible');
    if (reason === 'legacy_unknown') return denyReopen('exam_control_close_reason_unknown');
    if (input.action === 'reopen_timeout_round' && reason !== 'timeout') {
        return denyReopen('exam_control_close_reason_mismatch');
    }
    if (input.action === 'undo_hand_in' && reason !== 'student_hand_in') {
        return denyReopen('exam_control_close_reason_mismatch');
    }

    const { feedbackFacts } = input;
    if (feedbackFacts.afterDeadlineFeedbackOpened) return denyReopen('exam_control_after_deadline_feedback_opened');
    if (feedbackFacts.freePracticeOpened) return denyReopen('exam_control_free_practice_opened');
    if (feedbackFacts.answersOpened) return denyReopen('exam_control_answers_opened');
    if (feedbackFacts.objectiveNewFeedbackOpened) return denyReopen('exam_control_objective_feedback_opened');
    if (feedbackFacts.codeNewFeedbackOpened) return denyReopen('exam_control_code_feedback_opened');

    const requiresExtension = input.action === 'reopen_timeout_round'
        || serverNow.getTime() >= target.effectiveDeadline.getTime();

    if (input.extendMinutes === undefined) {
        if (input.enforceExtension && requiresExtension) return denyReopen('exam_control_extend_required');
        return {
            allowed: true,
            targetRoundNo: target.roundNo,
            closeReason: reason,
            requiresExtension,
            newDeadline: requiresExtension ? null : new Date(target.effectiveDeadline.getTime()),
        };
    }

    if (input.extendMinutes === null) {
        if (requiresExtension) return denyReopen('exam_control_extend_required');
        return {
            allowed: true,
            targetRoundNo: target.roundNo,
            closeReason: reason,
            requiresExtension: false,
            newDeadline: new Date(target.effectiveDeadline.getTime()),
        };
    }

    const extended = computeExtendedDeadline({
        currentDeadline: target.effectiveDeadline,
        now: serverNow,
        extendMinutes: input.extendMinutes,
    });
    if ('code' in extended) return denyReopen(extended.code);
    return {
        allowed: true,
        targetRoundNo: target.roundNo,
        closeReason: reason,
        requiresExtension,
        newDeadline: extended.deadline,
    };
}

export interface NetworkWaitInput {
    networkLockActive: boolean;
    switchPendingConfirmation?: boolean;
    confirmedLockUntil?: Date | null;
    effectiveDeadline?: Date | null;
    now: Date;
    lastApplyFailed?: boolean;
    endpointId?: string | null;
    oldEndpointReleasePending?: boolean;
}

/** Q10 / Q11 / Q12: 计算学生当前是否因换机网络锁或续锁到期未确认而需遮蔽试题等待。 */
export function resolveNetworkWaitState(input: NetworkWaitInput): NetworkWaitState {
    const serverNow = assertValidDate(input.now);
    if (!input.networkLockActive) return NO_NETWORK_WAIT;
    const confirmedLockUntil = input.confirmedLockUntil ? assertValidDate(input.confirmedLockUntil) : null;
    const effectiveDeadline = input.effectiveDeadline ? assertValidDate(input.effectiveDeadline) : null;
    const extra: Pick<NetworkWaitState, 'confirmedLockUntil' | 'endpointId' | 'oldEndpointReleasePending'> = {
        ...(confirmedLockUntil !== null ? { confirmedLockUntil: new Date(confirmedLockUntil.getTime()) } : {}),
        ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {}),
        ...(input.oldEndpointReleasePending ? { oldEndpointReleasePending: true } : {}),
    };

    if (input.switchPendingConfirmation) {
        return {
            waiting: true,
            reason: input.lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending',
            obscurePaper: true,
            ...extra,
        };
    }
    if (
        confirmedLockUntil !== null
        && effectiveDeadline !== null
        && confirmedLockUntil.getTime() < effectiveDeadline.getTime()
        && serverNow.getTime() >= confirmedLockUntil.getTime()
    ) {
        return {
            waiting: true,
            reason: input.lastApplyFailed ? 'lock_apply_failed' : 'extend_lock_expired_pending',
            obscurePaper: true,
            ...extra,
        };
    }
    return {
        waiting: false,
        reason: 'none',
        obscurePaper: false,
        ...extra,
    };
}

/** Q31: 自上次向 OJ 成功确认本场作答状态起连续满 15 秒无法确认时进入只读。仅监考视频断流不触发。 */
export function isDisconnectReadOnly(
    lastConfirmedAt: Date | null,
    now: Date,
    thresholdMs = DISCONNECT_READONLY_MS,
): boolean {
    const serverNow = assertValidDate(now);
    if (lastConfirmedAt === null) return false;
    const confirmed = assertValidDate(lastConfirmedAt);
    if (typeof thresholdMs !== 'number' || !Number.isFinite(thresholdMs) || thresholdMs <= 0) {
        throw new TypeError('exam_control_time_invalid');
    }
    return serverNow.getTime() - confirmed.getTime() >= thresholdMs;
}

export interface AutoSaveDecisionInput {
    autoSaveEnabled: boolean;
    paused: boolean;
    now: Date;
    effectiveDeadline: Date;
    hasPendingChanges: boolean;
    windowMs?: number;
}

export type AutoSaveAction =
    | { action: 'none'; reason: 'disabled' | 'expired' | 'no_pending_changes' }
    | { action: 'suppress'; reason: 'paused' }
    | { action: 'trigger_now'; remainingMs: number }
    | { action: 'schedule'; triggerAt: Date; remainingMs: number };

/** Q29: 暂停期间禁止自动保存/提交；恢复时若距有效截止 <= 30s 且有未提交改动立即补做一次，否则按新截止前 30s 定时。 */
export function resolveAutoSaveAction(input: AutoSaveDecisionInput): AutoSaveAction {
    const serverNow = assertValidDate(input.now);
    const deadline = assertValidDate(input.effectiveDeadline);
    const windowMs = input.windowMs ?? AUTO_SAVE_WINDOW_MS;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
        throw new TypeError('exam_control_time_invalid');
    }
    if (!input.autoSaveEnabled) return { action: 'none', reason: 'disabled' };
    const remainingMs = deadline.getTime() - serverNow.getTime();
    if (remainingMs <= 0) return { action: 'none', reason: 'expired' };
    if (input.paused) return { action: 'suppress', reason: 'paused' };
    if (remainingMs <= windowMs) {
        if (!input.hasPendingChanges) return { action: 'none', reason: 'no_pending_changes' };
        return { action: 'trigger_now', remainingMs };
    }
    return {
        action: 'schedule',
        triggerAt: new Date(deadline.getTime() - windowMs),
        remainingMs,
    };
}

export interface StudentWriteAcceptanceInput {
    roundState: 'open' | 'closed';
    closeReason?: RoundCloseReason | null;
    now: Date;
    effectiveDeadline: Date;
    paused: boolean;
    networkWait: NetworkWaitState;
    currentControlVersion: number;
    expectedControlVersion?: number;
    /** 同一次操作在暂停前已正式受理的重试查询（Q30 / A54）。 */
    alreadyAccepted?: boolean;
    /** 交卷后追加的新增题补答集合（Q34）。 */
    supplementPids?: readonly number[];
    /** 本次写入目标题目 ID（补答模式下用于核对原题锁定）。 */
    targetPid?: number;
}

export type StudentWriteDecision =
    | { accept: true; mode: 'idempotent_replay' | 'resume_current' | 'supplement_added' }
    | { accept: false; code: ExamControlErrorCode; message: string };

/** Q1 / Q2 / Q10 / Q12 / Q28 / Q30 / Q34: 统一判定服务端是否受理学生作答写入。 */
export function canAcceptStudentWrite(input: StudentWriteAcceptanceInput): StudentWriteDecision {
    const serverNow = assertValidDate(input.now);
    const deadline = assertValidDate(input.effectiveDeadline);

    if (input.alreadyAccepted) {
        return { accept: true, mode: 'idempotent_replay' };
    }
    if (
        input.expectedControlVersion !== undefined
        && input.expectedControlVersion !== input.currentControlVersion
    ) {
        return {
            accept: false,
            code: 'exam_control_stale_version',
            message: examControlMessage('exam_control_stale_version'),
        };
    }
    if (serverNow.getTime() >= deadline.getTime()) {
        return {
            accept: false,
            code: 'exam_control_deadline_passed',
            message: examControlMessage('exam_control_deadline_passed'),
        };
    }

    const supplementMode = input.roundState === 'closed';
    if (supplementMode) {
        if (!input.supplementPids || input.supplementPids.length === 0) {
            return {
                accept: false,
                code: 'exam_control_round_closed',
                message: examControlMessage('exam_control_round_closed'),
            };
        }
        const reason = resolveRoundCloseReason(input.closeReason);
        if (reason === 'admin_force_hand_in') {
            return {
                accept: false,
                code: 'exam_control_force_hand_in_irreversible',
                message: examControlMessage('exam_control_force_hand_in_irreversible'),
            };
        }
        if (reason !== 'student_hand_in') {
            return {
                accept: false,
                code: 'exam_control_round_closed',
                message: examControlMessage('exam_control_round_closed'),
            };
        }
    }

    if (input.networkWait.waiting) {
        return {
            accept: false,
            code: 'exam_control_network_wait',
            message: examControlMessage('exam_control_network_wait'),
        };
    }
    if (input.paused) {
        return {
            accept: false,
            code: 'exam_control_paused',
            message: examControlMessage('exam_control_paused'),
        };
    }

    if (supplementMode) {
        if (input.targetPid !== undefined && !input.supplementPids?.includes(input.targetPid)) {
            return {
                accept: false,
                code: 'exam_control_original_problem_locked',
                message: examControlMessage('exam_control_original_problem_locked'),
            };
        }
        return { accept: true, mode: 'supplement_added' };
    }
    return { accept: true, mode: 'resume_current' };
}

export interface RoundTimeSnapshot {
    serverNow: Date;
    contestEndAt: Date;
    postExamBufferMs: number;
    contestBufferEndAt: Date;
    baseDeadline: Date | null;
    effectiveDeadline: Date | null;
    browserUnlockAt: Date | null;
    remainingMs: number;
}

export interface BuildRoundTimeSnapshotInput {
    serverNow: Date;
    contestEndAt: Date;
    bufferConfig: PostExamBufferConfig;
    startedAt?: Date | null;
    personalLimitMs?: number | null;
    overrideDeadline?: Date | null;
}

/** 构造可供 OJ、教师工作台、Vigil 与学生端消费的统一时间快照。 */
export function buildRoundTimeSnapshot(input: BuildRoundTimeSnapshotInput): RoundTimeSnapshot {
    const serverNow = assertValidDate(input.serverNow);
    const contestEndAt = assertValidDate(input.contestEndAt);
    const bufferMs = effectivePostExamBufferMs(input.bufferConfig);
    const bufferEnd = contestBufferEndAt(contestEndAt, input.bufferConfig);

    let baseDeadline: Date | null = null;
    let effectiveDeadline: Date | null = null;
    if (input.startedAt) {
        baseDeadline = computeBaseRoundDeadline({
            contestEndAt,
            startedAt: input.startedAt,
            personalLimitMs: input.personalLimitMs,
        });
        effectiveDeadline = effectiveRoundDeadline(baseDeadline, input.overrideDeadline);
    }

    const browserUnlockAt = studentBrowserUnlockAt({
        contestEndAt,
        effectiveDeadline,
        bufferConfig: input.bufferConfig,
    });
    const remainingMs = effectiveDeadline
        ? Math.max(0, effectiveDeadline.getTime() - serverNow.getTime())
        : 0;

    return {
        serverNow: new Date(serverNow.getTime()),
        contestEndAt: new Date(contestEndAt.getTime()),
        postExamBufferMs: bufferMs,
        contestBufferEndAt: bufferEnd,
        baseDeadline,
        effectiveDeadline,
        browserUnlockAt,
        remainingMs,
    };
}

export interface ClassifyRoundIntentInput {
    hasOpenRound: boolean;
    reopenRequested: boolean;
    hasSupplementWindow: boolean;
}

/** 区分开新卷、继续当前轮、恢复已关闭轮次和补答本轮新增题（TIME.1）。 */
export function classifyRoundIntent(input: ClassifyRoundIntentInput): RoundIntent {
    if (input.reopenRequested) return 'reopen_closed';
    if (input.hasOpenRound) return 'resume_current';
    if (input.hasSupplementWindow) return 'supplement_added';
    return 'open_new';
}

export interface ParticipantControlState {
    controlVersion: number;
    paused: boolean;
    pausedAt?: Date | null;
    enteredAt?: Date | null;
    networkWait: NetworkWaitState;
}

export interface ExamControlCommand {
    operationId: string;
    targetUid: number;
    expectedControlVersion: number;
    expectedRoundNo: number | null;
    action: ExamControlAction;
    extendMinutes?: number;
    targetDeadline?: Date;
    expectedSessionId?: string | null;
}

export interface ExamControlOperationResult {
    ok: boolean;
    action: ExamControlAction;
    operationId: string;
    appliedAt: Date;
    controlVersion: number;
    idempotentReplay?: boolean;
    entryStage: StudentEntryStage;
    paused: boolean;
    roundNo: number | null;
    closeReason: RoundCloseReason | null;
    timeSnapshot: RoundTimeSnapshot;
    allowedActions: ExamControlAction[];
    denyCode?: ExamControlErrorCode;
    denyMessage?: string;
    networkSyncState?: 'not_required' | 'pending' | 'applied' | 'failed' | 'unknown';
}

export interface ContestExamAnswerControlSupportInput {
    type?: string | null;
    rule?: string | null;
    participationMode?: string | null;
    endAt?: Date | string | null;
    setPublication?: SetPublication | null;
    setConfig?: unknown;
}

function hasValidExamControlEndAt(endAt: Date | string | null | undefined): boolean {
    if (endAt instanceof Date) return !Number.isNaN(endAt.getTime());
    if (typeof endAt === 'string') return endAt.trim() !== '' && Number.isFinite(Date.parse(endAt));
    return false;
}

/** Shared support predicate for single-student exam answer control across OJ API, Vigil, and UI. */
export function contestSupportsExamAnswerControl(
    input: ContestExamAnswerControlSupportInput | null | undefined,
): boolean {
    if (!input || typeof input !== 'object') return false;
    if (input.type === 'practice' || input.rule === 'practice') return false;
    if (input.participationMode === 'team') return false;
    if (!hasValidExamControlEndAt(input.endAt)) return false;

    let setPublication: SetPublication | null = null;
    if (input.setPublication !== undefined) {
        setPublication = input.setPublication;
    } else if (input.setConfig !== undefined) {
        try {
            setPublication = storedSetConfigOrNull(input)?.publication ?? null;
        } catch {
            return false;
        }
    }

    if (setPublication !== null) return setPublication === 'published';
    return input.rule === 'exam';
}
