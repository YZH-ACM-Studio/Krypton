import {
    canAcceptStudentWrite,
    computeBaseRoundDeadline,
    effectiveRoundDeadline,
    formalSetEnd,
    isRecord,
    NO_NETWORK_WAIT,
    planRoundEntry,
    readStoredSetConfig,
    resolveNetworkWaitState,
    resolveRoundCloseReason,
    roundEffectiveEnd,
    scoreboardRoundMaximum,
    selectRound,
    type ContestAfterDeadlineEvaluation,
    type ExamControlErrorCode,
    type NetworkWaitReason,
    type RoundCloseReason,
    type SetPermissions,
    type SetProblemFact,
    type StudentEntryStage,
    type StudentWriteDecision,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type { ParticipantControlView } from '../model/exam-control';
import ProblemModel from '../model/problem';
import RecordModel from '../model/record';
import { getOfficialAnswers, participantKey, settleParticipantRounds, type RoundDoc } from '../model/set-round';
import { resolveContestAfterDeadline } from './contest-correction';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { loadPaperProblemFacts, loadSetProblemFacts } from './set-paper-facts';
import { createSetPermissionReader } from './set-permissions';
import { getSetResultVisibility, isRoundActiveAt } from './set-result-visibility';
import type { DraftFacts, JournalFacts, SetWorkspace, SetWorkspaceInput } from './set-workspace';

const EXAM_HOUR_MS = 3_600_000;

export interface SavedAnswerView {
    pid: number;
    answers: Record<string, string | string[]>;
    submittedAnswers: Record<string, string | string[]>;
    version: number;
    judgeResult?: Record<string, 'correct' | 'wrong' | 'partial'>;
    score?: number;
}

export interface StudentExamControlNetworkWait {
    waiting: boolean;
    reason: NetworkWaitReason;
    obscurePaper: boolean;
    confirmedLockUntil: string | null;
}

export interface StudentExamControlProjection {
    domainId: string;
    tid: string;
    serverNow: string;
    controlVersion: number;
    paused: boolean;
    pausedAt: string | null;
    networkWait: StudentExamControlNetworkWait;
    entryStage: StudentEntryStage;
    roundId: string | null;
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    closeReason: RoundCloseReason | null;
    startedAt: string | null;
    contestEndAt: string;
    baseDeadlineAt: string | null;
    effectiveDeadlineAt: string | null;
    paperVersion: number | null;
    supplementPids: number[];
    canWrite: boolean;
    canStart: boolean;
    obscurePaper: boolean;
    earlyHandInAllowed: boolean;
    statusUrl: string;
    blockReason: ExamControlErrorCode | null;
}

export type SetWorkspaceWithControl = SetWorkspace & {
    examControl?: StudentExamControlProjection;
};

export interface LegacyControlStatusDoc {
    attend?: number;
    startAt?: Date | null;
    paperFinalizedAt?: Date | null;
    closeReason?: unknown;
    effectiveDeadlineAt?: Date | null;
    examAttemptsUsed?: number;
    examDraftsClearing?: boolean;
}

export interface BuildStudentExamControlInput {
    tdoc: Tdoc;
    uid: number;
    now: Date;
    control: ParticipantControlView;
    rounds?: readonly RoundDoc[];
    tsdoc?: LegacyControlStatusDoc | null;
    permissions?: SetPermissions | null;
    invitationRequired?: boolean;
    isTeamMember?: boolean;
    canRetakeLegacy?: boolean;
    statusUrl: string;
}

function defaultParticipantControl(): ParticipantControlView {
    return {
        firstEnteredAt: null,
        paused: false,
        pausedAt: null,
        pausedBy: null,
        controlVersion: 0,
        networkWait: { ...NO_NETWORK_WAIT },
        vigilSync: null,
        roundFeedbackFacts: {},
    };
}

function readExamControlModel(): Partial<typeof import('../model/exam-control')> {
    return require('../model/exam-control') as Partial<typeof import('../model/exam-control')>;
}

async function readParticipantControlSafe(domainId: string, tid: ObjectId, uid: number): Promise<ParticipantControlView> {
    const model = readExamControlModel();
    if (typeof model.getParticipantControl !== 'function') return defaultParticipantControl();
    return model.getParticipantControl(domainId, tid, uid);
}

function parseSingleControlVersion(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value.trim())
            ? Number(value.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号无效。`);
    }
    return parsed;
}

/** Parse optional expectedControlVersion from request body and/or query; reject invalid or conflicting values. */
export function parseOptionalExpectedControlVersion(body: unknown, query?: unknown): number | undefined {
    const fromBody = isRecord(body) ? parseSingleControlVersion(body.expectedControlVersion) : undefined;
    const fromQuery = isRecord(query) ? parseSingleControlVersion(query.expectedControlVersion) : undefined;
    if (fromBody !== undefined && fromQuery !== undefined && fromBody !== fromQuery) {
        throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号不一致。`);
    }
    return fromBody ?? fromQuery;
}

function validDateOrNull(value: unknown): Date | null {
    return value instanceof Date && !Number.isNaN(value.getTime()) ? value : null;
}

function toIsoOrNull(value: Date | null | undefined): string | null {
    const valid = validDateOrNull(value);
    return valid ? valid.toISOString() : null;
}

function positiveDurationMs(hours: unknown): number | null {
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) return null;
    return Math.round(hours * EXAM_HOUR_MS);
}

export function legacyFormalEndAt(tdoc: Tdoc): Date {
    const legacy = (tdoc as { legacyDeadline?: { late?: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline;
    if (legacy?.late) return formalSetEnd(legacy.late, tdoc.endAt);
    return tdoc.endAt;
}

function readPaperVersion(tdoc: Tdoc, round?: RoundDoc | null): number | null {
    const fromTdoc = (tdoc as { paperVersion?: unknown }).paperVersion;
    if (typeof fromTdoc === 'number' && Number.isSafeInteger(fromTdoc) && fromTdoc >= 0) return fromTdoc;
    const fromRound = (round as { paperVersion?: unknown } | null | undefined)?.paperVersion;
    if (typeof fromRound === 'number' && Number.isSafeInteger(fromRound) && fromRound >= 0) return fromRound;
    if (round) {
        const history = Array.isArray(round.appendHistory) ? round.appendHistory : [];
        const historyOrder = history.length > 0 ? history[history.length - 1]!.order : 0;
        const appliedCount = Array.isArray(round.appliedBatchIds) ? round.appliedBatchIds.length : 0;
        const roundVersion = Math.max(
            Number.isSafeInteger(historyOrder) && historyOrder >= 0 ? historyOrder : 0,
            appliedCount,
        );
        return roundVersion > 0 ? roundVersion : null;
    }
    const appendCount = (tdoc as { midExamAppendCount?: unknown }).midExamAppendCount;
    if (typeof appendCount === 'number' && Number.isSafeInteger(appendCount) && appendCount > 0) {
        return appendCount;
    }
    return null;
}

function writeBlockCode(decision: StudentWriteDecision | null): ExamControlErrorCode | null {
    if (!decision || decision.accept || !('code' in decision)) return null;
    return decision.code;
}

function resolveStudentNetworkWait(
    control: ParticipantControlView,
    effectiveDeadline: Date | null,
    now: Date,
): StudentExamControlNetworkWait {
    const model = require('../model/exam-control') as Partial<typeof import('../model/exam-control')>;
    if (typeof model.computeEffectiveNetworkWait === 'function') {
        const computed = model.computeEffectiveNetworkWait(control, effectiveDeadline, now);
        return {
            waiting: computed.waiting === true,
            reason: computed.reason,
            obscurePaper: computed.obscurePaper === true,
            confirmedLockUntil: toIsoOrNull(computed.confirmedLockUntil),
        };
    }

    // Fallback only when an isolated unit test stubs `../model/exam-control` without `computeEffectiveNetworkWait`.
    const raw = control.networkWait ?? NO_NETWORK_WAIT;
    const win = control.networkWindow ?? null;
    const rawConfirmed = validDateOrNull(raw.confirmedLockUntil);
    const winConfirmed = validDateOrNull(win?.confirmedLockUntil);
    if (effectiveDeadline !== null && now.getTime() >= effectiveDeadline.getTime()) {
        return {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: toIsoOrNull(winConfirmed ?? rawConfirmed),
        };
    }
    const isSwitchPending = raw.waiting === true && raw.reason === 'switch_machine_lock_pending';
    if (win && effectiveDeadline !== null) {
        if (isSwitchPending && raw.endpointId && win.endpointId !== raw.endpointId) {
            return {
                waiting: true,
                reason: raw.reason,
                obscurePaper: raw.obscurePaper === true,
                confirmedLockUntil: toIsoOrNull(rawConfirmed),
            };
        }
        const lastApplyFailed = win.executionStatus === 'failed' || win.executionStatus === 'capability_not_supported';
        if (winConfirmed === null) {
            if (!win.clientConfirmed) {
                return {
                    waiting: true,
                    reason: isSwitchPending
                        ? (lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending')
                        : (lastApplyFailed ? 'lock_apply_failed' : 'extend_lock_expired_pending'),
                    obscurePaper: true,
                    confirmedLockUntil: null,
                };
            }
            return {
                waiting: false,
                reason: 'none',
                obscurePaper: false,
                confirmedLockUntil: null,
            };
        }
        const resolved = resolveNetworkWaitState({
            networkLockActive: true,
            confirmedLockUntil: winConfirmed,
            effectiveDeadline,
            now,
            lastApplyFailed,
        });
        return {
            waiting: resolved.waiting,
            reason: resolved.waiting && isSwitchPending && !lastApplyFailed ? 'switch_machine_lock_pending' : resolved.reason,
            obscurePaper: resolved.obscurePaper,
            confirmedLockUntil: winConfirmed.toISOString(),
        };
    }
    if (raw.waiting === true) {
        return {
            waiting: true,
            reason: raw.reason,
            obscurePaper: raw.obscurePaper === true,
            confirmedLockUntil: toIsoOrNull(rawConfirmed),
        };
    }
    if (
        rawConfirmed !== null
        && effectiveDeadline !== null
        && rawConfirmed.getTime() < effectiveDeadline.getTime()
        && now.getTime() >= rawConfirmed.getTime()
    ) {
        const computed = resolveNetworkWaitState({
            networkLockActive: true,
            switchPendingConfirmation: false,
            confirmedLockUntil: rawConfirmed,
            effectiveDeadline,
            now,
            lastApplyFailed: raw.reason === 'lock_apply_failed',
        });
        return {
            waiting: computed.waiting,
            reason: computed.reason,
            obscurePaper: computed.obscurePaper,
            confirmedLockUntil: rawConfirmed.toISOString(),
        };
    }
    return {
        waiting: false,
        reason: 'none',
        obscurePaper: false,
        confirmedLockUntil: toIsoOrNull(rawConfirmed),
    };
}

/** Build lightweight, client-safe student control status for configured sets, legacy exams and legacy contests/homeworks. */
export function buildStudentExamControlStatus(input: BuildStudentExamControlInput): StudentExamControlProjection {
    const { tdoc, now, control, statusUrl } = input;
    const tid = tdoc.docId.toHexString();
    const paused = control.paused === true;
    const pausedAt = toIsoOrNull(control.pausedAt);
    const controlVersion = typeof control.controlVersion === 'number' && Number.isSafeInteger(control.controlVersion) && control.controlVersion >= 0
        ? control.controlVersion
        : 0;
    const isTeamMember = input.isTeamMember === true;
    const invitationRequired = input.invitationRequired === true;

    if (tdoc.setConfig !== undefined) {
        const config = readStoredSetConfig(tdoc);
        const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
        const rounds = input.rounds ?? [];
        const round = rounds.find((entry) => entry.state === 'open') ?? rounds[rounds.length - 1] ?? null;
        const personalLimitMs = positiveDurationMs(config.settings.personalLimit.hours);
        const baseDeadline = round
            ? computeBaseRoundDeadline({ contestEndAt: formalEnd, startedAt: round.startedAt, personalLimitMs })
            : null;
        const effectiveDeadline = round ? roundEffectiveEnd(config.settings, formalEnd, round) : null;
        const resolvedCloseReason = round ? resolveRoundCloseReason(round.closeReason) : null;
        const supplementPids = round
            && round.state === 'closed'
            && !round.legacy?.scoreLocked
            && Array.isArray(round.supplementPids)
            && round.supplementPids.length > 0
            && resolvedCloseReason === 'student_hand_in'
            && effectiveDeadline !== null
            && now.getTime() < effectiveDeadline.getTime()
            ? [...round.supplementPids]
            : [];
        const roundOpenNow = Boolean(round && round.state === 'open' && effectiveDeadline !== null && now.getTime() < effectiveDeadline.getTime());
        const roundState: 'open' | 'closed' | null = !round ? null : roundOpenNow ? 'open' : 'closed';
        const closeReason: RoundCloseReason | null = roundState === 'closed'
            ? (round?.state === 'open' ? 'timeout' : resolvedCloseReason)
            : null;
        const networkWait = resolveStudentNetworkWait(control, effectiveDeadline ?? formalEnd, now);
        const obscurePaper = (networkWait.waiting && networkWait.obscurePaper) || (roundState === null && paused);
        const entryStage: StudentEntryStage = roundState === 'open'
            ? 'answering'
            : roundState === 'closed' && supplementPids.length > 0 && effectiveDeadline !== null && now.getTime() < effectiveDeadline.getTime()
                ? 'supplement_answering'
                : roundState === 'closed'
                    ? 'finished'
                    : control.firstEnteredAt
                        ? 'entered_not_started'
                        : 'not_entered';
        const startPlan = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
        const canStart = !paused
            && !networkWait.waiting
            && !invitationRequired
            && !isTeamMember
            && input.permissions?.problems !== 'hidden'
            && startPlan.action === 'open';
        const writeDecision = round !== null && effectiveDeadline !== null
            ? canAcceptStudentWrite({
                roundState: roundState === 'open' ? 'open' : 'closed',
                closeReason,
                now,
                effectiveDeadline,
                paused,
                networkWait: {
                    waiting: networkWait.waiting,
                    reason: networkWait.reason,
                    obscurePaper: networkWait.obscurePaper,
                },
                currentControlVersion: controlVersion,
                supplementPids,
            })
            : null;
        const canWrite = !isTeamMember
            && (!input.permissions || input.permissions.problems === 'answer')
            && writeDecision !== null
            && writeDecision.accept === true;
        const blockReason: ExamControlErrorCode | null = canWrite
            ? null
            : writeBlockCode(writeDecision)
                ?? (networkWait.waiting
                    ? 'exam_control_network_wait'
                    : paused
                        ? 'exam_control_paused'
                        : null);
        return {
            domainId: tdoc.domainId,
            tid,
            serverNow: now.toISOString(),
            controlVersion,
            paused,
            pausedAt,
            networkWait,
            entryStage,
            roundId: round ? round._id.toHexString() : null,
            roundNo: round ? round.roundNo : null,
            roundState,
            closeReason,
            startedAt: round ? round.startedAt.toISOString() : null,
            contestEndAt: formalEnd.toISOString(),
            baseDeadlineAt: toIsoOrNull(baseDeadline),
            effectiveDeadlineAt: toIsoOrNull(effectiveDeadline),
            paperVersion: readPaperVersion(tdoc, round),
            supplementPids,
            canWrite,
            canStart,
            obscurePaper,
            earlyHandInAllowed: config.settings.earlyHandIn === true,
            statusUrl,
            blockReason,
        };
    }

    const formalEnd = legacyFormalEndAt(tdoc);
    const tsdoc = input.tsdoc ?? null;
    const startedAt = validDateOrNull(tsdoc?.startAt);
    const personalLimitMs = positiveDurationMs(tdoc.duration);
    const overrideDeadline = validDateOrNull(tsdoc?.effectiveDeadlineAt);

    if (tdoc.rule === 'exam') {
        const finalizedAt = validDateOrNull(tsdoc?.paperFinalizedAt);
        const finalized = finalizedAt !== null;
        const baseDeadline = startedAt
            ? computeBaseRoundDeadline({ contestEndAt: formalEnd, startedAt, personalLimitMs })
            : null;
        const effectiveDeadline = baseDeadline ? effectiveRoundDeadline(baseDeadline, overrideDeadline) : null;
        const roundOpenNow = Boolean(startedAt && !finalized && effectiveDeadline !== null && now.getTime() < effectiveDeadline.getTime());
        const roundState: 'open' | 'closed' | null = !startedAt ? null : roundOpenNow ? 'open' : 'closed';
        const closeReason: RoundCloseReason | null = roundState === 'closed'
            ? (finalized ? resolveRoundCloseReason(tsdoc?.closeReason) : 'timeout')
            : null;
        const attemptsUsed = typeof tsdoc?.examAttemptsUsed === 'number' && Number.isSafeInteger(tsdoc.examAttemptsUsed) && tsdoc.examAttemptsUsed >= 0
            ? tsdoc.examAttemptsUsed
            : 0;
        const roundNo = startedAt ? (finalized ? Math.max(1, attemptsUsed) : attemptsUsed + 1) : null;
        const networkWait = resolveStudentNetworkWait(control, effectiveDeadline ?? formalEnd, now);
        const obscurePaper = (networkWait.waiting && networkWait.obscurePaper) || (roundState === null && paused);
        const entryStage: StudentEntryStage = roundState === 'open'
            ? 'answering'
            : roundState === 'closed'
                ? 'finished'
                : control.firstEnteredAt
                    ? 'entered_not_started'
                    : 'not_entered';
        const inWindow = now.getTime() >= tdoc.beginAt.getTime() && now.getTime() < formalEnd.getTime();
        const canStart = !paused
            && !networkWait.waiting
            && !invitationRequired
            && inWindow
            && (!startedAt || Boolean(input.canRetakeLegacy) || tsdoc?.examDraftsClearing === true);
        const writeDecision = startedAt !== null && effectiveDeadline !== null
            ? canAcceptStudentWrite({
                roundState: roundState === 'open' ? 'open' : 'closed',
                closeReason,
                now,
                effectiveDeadline,
                paused,
                networkWait: {
                    waiting: networkWait.waiting,
                    reason: networkWait.reason,
                    obscurePaper: networkWait.obscurePaper,
                },
                currentControlVersion: controlVersion,
            })
            : null;
        const canWrite = writeDecision !== null && writeDecision.accept === true;
        const blockReason: ExamControlErrorCode | null = canWrite
            ? null
            : writeBlockCode(writeDecision)
                ?? (networkWait.waiting
                    ? 'exam_control_network_wait'
                    : paused
                        ? 'exam_control_paused'
                        : null);
        return {
            domainId: tdoc.domainId,
            tid,
            serverNow: now.toISOString(),
            controlVersion,
            paused,
            pausedAt,
            networkWait,
            entryStage,
            roundId: null,
            roundNo,
            roundState,
            closeReason,
            startedAt: toIsoOrNull(startedAt),
            contestEndAt: formalEnd.toISOString(),
            baseDeadlineAt: toIsoOrNull(baseDeadline),
            effectiveDeadlineAt: toIsoOrNull(effectiveDeadline),
            paperVersion: readPaperVersion(tdoc),
            supplementPids: [],
            canWrite,
            canStart,
            obscurePaper,
            earlyHandInAllowed: true,
            statusUrl,
            blockReason,
        };
    }

    // Legacy acm / ioi / oi / strictioi / ledo / homework
    const baseDeadline = startedAt
        ? computeBaseRoundDeadline({ contestEndAt: formalEnd, startedAt, personalLimitMs })
        : formalEnd;
    const effectiveDeadline = effectiveRoundDeadline(baseDeadline, overrideDeadline);
    const beforeBegin = now.getTime() < tdoc.beginAt.getTime();
    const pastDeadline = now.getTime() >= effectiveDeadline.getTime();
    const timedNotStarted = personalLimitMs !== null && !startedAt;
    const pausedBeforeStart = !startedAt && paused && !pastDeadline;
    const roundState: 'open' | 'closed' | null = beforeBegin || (timedNotStarted && !pastDeadline) || pausedBeforeStart
        ? null
        : pastDeadline
            ? 'closed'
            : 'open';
    const closeReason: RoundCloseReason | null = roundState === 'closed' ? 'timeout' : null;
    const networkWait = resolveStudentNetworkWait(control, effectiveDeadline, now);
    const obscurePaper = (networkWait.waiting && networkWait.obscurePaper) || (roundState === null && paused);
    const entryStage: StudentEntryStage = roundState === 'open'
        ? 'answering'
        : roundState === 'closed'
            ? 'finished'
            : control.firstEnteredAt
                ? 'entered_not_started'
                : 'not_entered';
    const canStart = !paused
        && !networkWait.waiting
        && !invitationRequired
        && !isTeamMember
        && personalLimitMs !== null
        && !startedAt
        && !beforeBegin
        && now.getTime() < formalEnd.getTime();
    const writeDecision = roundState !== null
        ? canAcceptStudentWrite({
            roundState,
            closeReason,
            now,
            effectiveDeadline,
            paused,
            networkWait: {
                waiting: networkWait.waiting,
                reason: networkWait.reason,
                obscurePaper: networkWait.obscurePaper,
            },
            currentControlVersion: controlVersion,
        })
        : null;
    const canWrite = !isTeamMember && writeDecision !== null && writeDecision.accept === true;
    const blockReason: ExamControlErrorCode | null = canWrite
        ? null
        : writeBlockCode(writeDecision)
            ?? (networkWait.waiting
                ? 'exam_control_network_wait'
                : paused
                    ? 'exam_control_paused'
                    : null);
    return {
        domainId: tdoc.domainId,
        tid,
        serverNow: now.toISOString(),
        controlVersion,
        paused,
        pausedAt,
        networkWait,
        entryStage,
        roundId: null,
        roundNo: startedAt ? 1 : null,
        roundState,
        closeReason,
        startedAt: toIsoOrNull(startedAt),
        contestEndAt: formalEnd.toISOString(),
        baseDeadlineAt: toIsoOrNull(baseDeadline),
        effectiveDeadlineAt: toIsoOrNull(effectiveDeadline),
        paperVersion: readPaperVersion(tdoc),
        supplementPids: [],
        canWrite,
        canStart,
        obscurePaper,
        earlyHandInAllowed: false,
        statusUrl,
        blockReason,
    };
}

export async function loadStudentExamControlProjection(input: {
    tdoc: Tdoc;
    uid: number;
    now?: Date;
    teamId?: ObjectId | null;
    tsdoc?: LegacyControlStatusDoc | null;
    rounds?: readonly RoundDoc[];
    permissions?: SetPermissions | null;
    invitationRequired?: boolean;
    isTeamMember?: boolean;
    canRetakeLegacy?: boolean;
    statusUrl: string;
}): Promise<StudentExamControlProjection> {
    const now = input.now ?? new Date();
    const control = await readParticipantControlSafe(input.tdoc.domainId, input.tdoc.docId, input.uid);
    let rounds = input.rounds;
    if (input.tdoc.setConfig !== undefined && rounds === undefined) {
        rounds = await withSetParticipantBoundary(
            input.tdoc.domainId,
            input.tdoc.docId,
            participantKey(input.uid, input.teamId),
            () => settleParticipantRounds(input.tdoc.domainId, input.tdoc.docId, input.uid, input.teamId, now),
        );
    }
    return buildStudentExamControlStatus({
        tdoc: input.tdoc,
        uid: input.uid,
        now,
        control,
        rounds,
        tsdoc: input.tsdoc,
        permissions: input.permissions,
        invitationRequired: input.invitationRequired,
        isTeamMember: input.isTeamMember,
        canRetakeLegacy: input.canRetakeLegacy,
        statusUrl: input.statusUrl,
    });
}

/** Attach live examControl projection inside workspace without adding top-level response keys. */
export function attachExamControlToWorkspace(
    workspace: SetWorkspace,
    examControl: StudentExamControlProjection | null | undefined,
): SetWorkspaceWithControl {
    if (!examControl || workspace.mode === 'preview') return workspace;
    const blocked = examControl.paused || examControl.networkWait.waiting || examControl.obscurePaper;
    return {
        ...workspace,
        action: {
            ...workspace.action,
            canStart: workspace.action.canStart && examControl.canStart,
            canSubmit: workspace.action.canSubmit && !blocked,
            canFinalize: workspace.action.canFinalize && !blocked,
        },
        examControl,
    };
}

function answerBody(value: unknown): Record<string, string | string[]> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('set_answer_body_invalid');
    const out: Record<string, string | string[]> = {};
    for (const [key, answer] of Object.entries(value)) {
        if (typeof answer === 'string') out[key] = answer;
        else if (Array.isArray(answer) && answer.every((part) => typeof part === 'string')) out[key] = [...answer];
        else throw new TypeError('set_answer_body_invalid');
    }
    return out;
}

export interface LoadSetStudentStateOptions {
    includeJournalAndResult?: boolean;
    afterDeadline?: ContestAfterDeadlineEvaluation;
    latchAfterDeadline?: boolean;
    statusUrl?: string;
    invitationRequired?: boolean;
    isTeamMember?: boolean;
}

/** Load formal answers once for both the workspace and the save/reload response. */
export async function loadSetStudentState(
    tdoc: Tdoc,
    uid: number,
    teamId?: ObjectId | null,
    now = new Date(),
    options: LoadSetStudentStateOptions = {},
) {
    const includeJournalAndResult = options.includeJournalAndResult ?? true;
    // Resolve and latch global after-deadline open state BEFORE acquiring participant boundary
    // so contest-edit-boundary -> participant-boundary lock order is never inverted.
    const afterDeadline = options.afterDeadline ?? await resolveContestAfterDeadline(tdoc.domainId, tdoc.docId, now, tdoc, {
        latch: options.latchAfterDeadline ?? true,
    });
    return withSetParticipantBoundary(tdoc.domainId, tdoc.docId, participantKey(uid, teamId), async () => {
        const config = readStoredSetConfig(tdoc);
        const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
        const permissionsFor = createSetPermissionReader(tdoc.domainId, uid);
        const [permissions, control, rounds] = await Promise.all([
            permissionsFor(config),
            readParticipantControlSafe(tdoc.domainId, tdoc.docId, uid),
            settleParticipantRounds(tdoc.domainId, tdoc.docId, uid, teamId, now),
        ]);
        const round = rounds.find((entry) => entry.state === 'open') ?? rounds[rounds.length - 1] ?? null;
        const defaultPrefix = config.purpose === 'homework' ? 'homework' : config.purpose === 'contest' ? 'contest' : 'paper';
        const examControl = buildStudentExamControlStatus({
            tdoc,
            uid,
            now,
            control,
            rounds,
            permissions,
            invitationRequired: options.invitationRequired,
            isTeamMember: options.isTeamMember,
            statusUrl: options.statusUrl ?? `/${defaultPrefix}/${tdoc.docId.toHexString()}/round/control-status`,
        });
        const selected = includeJournalAndResult ? selectRound(config.settings, rounds) : null;
        const obscured = examControl.obscurePaper === true;
        const pids = obscured
            ? []
            : includeJournalAndResult
                ? [...new Set([...(round?.paperPids ?? []), ...(selected?.paperPids ?? [])])]
                : [...new Set(round?.paperPids ?? [])];
        const rawMaxByPid = new Map<number, number>();
        let problemFacts: Map<number, SetProblemFact> = new Map();
        if (pids.length > 0) {
            if (typeof ProblemModel.getMulti === 'function') {
                problemFacts = await loadSetProblemFacts(ProblemModel, tdoc.domainId, pids);
            } else {
                const loaded = await loadPaperProblemFacts(ProblemModel, tdoc.domainId, pids);
                problemFacts = loaded;
                for (const [pid, fact] of loaded) rawMaxByPid.set(pid, fact.rawMax);
            }
        }
        const visibility = (source: RoundDoc, pid: number) => {
            const fact = problemFacts.get(pid);
            if (!fact) throw new TypeError('set_round_problem_missing');
            return getSetResultVisibility(config.settings, fact, {
                now,
                endAt: tdoc.endAt,
                roundClosedAt: source.closedAt,
                afterDeadlineOpen: afterDeadline.open,
            });
        };
        const answers: SavedAnswerView[] = [];
        const drafts = new Map<number, DraftFacts>();
        const journal = new Map<number, JournalFacts>();
        if (round && !obscured) {
            for (const answer of await getOfficialAnswers(tdoc.domainId, round)) {
                if (!round.paperPids.includes(answer.pid)) throw new TypeError('set_round_answer_scope');
                const body = answerBody(answer.body);
                const visible = visibility(round, answer.pid);
                const score = round.detail?.[answer.pid]?.score;
                const result: SavedAnswerView = {
                    pid: answer.pid, answers: body, submittedAnswers: body, version: answer.version,
                    ...(visible.details && answer.judgeResult && Object.keys(answer.judgeResult).length ? { judgeResult: answer.judgeResult } : {}),
                    ...(visible.score && typeof score === 'number' ? { score } : {}),
                };
                answers.push(result);
                drafts.set(answer.pid, { ...result, code: null, judgeResult: result.judgeResult ?? null });
            }
            if (includeJournalAndResult) {
                const records = await RecordModel.coll.find({ domainId: tdoc.domainId, setRoundId: round._id })
                    .project({ pid: 1, status: 1 }).toArray();
                for (const record of records) {
                    if (!round.paperPids.includes(record.pid)) throw new TypeError('set_round_record_scope');
                    const visible = visibility(round, record.pid);
                    const detail = round.detail?.[record.pid];
                    journal.set(record.pid, {
                        submits: (journal.get(record.pid)?.submits ?? 0) + 1,
                        lastStatus: visible.verdict ? detail?.status ?? null : null,
                        lastScore: visible.score ? detail?.score ?? null : null,
                    });
                }
            }
        }
        const canStart = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
        const studentHasActiveRound = round ? isRoundActiveAt(config.settings, formalEnd, round, now) : false;
        const inaccessible = obscured
            || permissions?.problems === 'hidden'
            || (permissions?.afterEnd === false && now >= tdoc.endAt && !studentHasActiveRound);
        const showScore = includeJournalAndResult
            && !inaccessible
            && !config.settings.experience?.hideTotalScore
            && selected !== null
            && selected.paperPids.every((pid) => (!selected.legacy?.scoreLocked && tdoc.setPoints?.[pid]?.excluded) || visibility(selected, pid).score);
        if (
            showScore
            && selected !== null
            && config.settings.codePolicy !== 'acm'
            && selected.maxPoints === undefined
            && (!tdoc.setPoints || selected.legacy?.scoreLocked)
        ) {
            const rawMaxCandidates = selected.legacy?.scoreLocked && selected.detail
                ? pids.filter((pid) => selected.paperPids.includes(pid) || Object.hasOwn(selected.detail, String(pid)))
                : selected.paperPids;
            const missingRawMaxPids = rawMaxCandidates.filter((pid) => rawMaxByPid.get(pid) === undefined && tdoc.setPoints?.[pid]?.rawMax === undefined);
            if (missingRawMaxPids.length) {
                const paperFacts = await loadPaperProblemFacts(ProblemModel, tdoc.domainId, missingRawMaxPids);
                for (const [pid, fact] of paperFacts) rawMaxByPid.set(pid, fact.rawMax);
            }
        }
        const roundDeadline = round ? roundEffectiveEnd(config.settings, formalEnd, round) : null;
        const activeSupplementPids = round
            && round.state === 'closed'
            && !round.legacy?.scoreLocked
            && Array.isArray(round.supplementPids)
            && round.supplementPids.length > 0
            && resolveRoundCloseReason(round.closeReason) === 'student_hand_in'
            && roundDeadline !== null
            && now.getTime() < roundDeadline.getTime()
            ? [...round.supplementPids]
            : [];
        const hasPendingSupplement = activeSupplementPids.length > 0;
        const effectiveDeadlineAt = round?.effectiveDeadlineAt ? roundEffectiveEnd(config.settings, formalEnd, round) : undefined;
        const officialRound: SetWorkspaceInput['officialRound'] = round ? {
            id: round._id.toHexString(), roundNo: round.roundNo, startedAt: round.startedAt, closedAt: round.closedAt,
            ...(effectiveDeadlineAt ? { effectiveDeadlineAt } : {}),
            ...(hasPendingSupplement ? { hasPendingSupplement: true as const, supplementPids: activeSupplementPids } : {}),
            ...(typeof round.paperVersion === 'string' && round.paperVersion.length > 0 ? { paperVersion: round.paperVersion } : {}),
            ...(round.legacy?.scoreLocked ? { scoreLocked: true } : {}),
        } : null;
        return {
            permissions,
            round,
            rounds,
            pids: inaccessible ? [] : round?.paperPids ?? [],
            answers: inaccessible ? [] : answers,
            drafts,
            journal,
            officialRound,
            examControl,
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt: afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt,
            canRetakeRound: !examControl.paused && !examControl.networkWait.waiting && !!round && round.state === 'closed' && canStart.action === 'open',
            officialResult: includeJournalAndResult ? {
                score: showScore ? selected.total : null,
                ...(showScore && config.settings.codePolicy !== 'acm'
                    ? { maxPoints: scoreboardRoundMaximum(tdoc, selected, (pid) => rawMaxByPid.get(pid)) ?? null } : {}),
                accepted: showScore ? selected.accept ?? 0 : null,
                showScore,
            } : { score: null, accepted: null, showScore: false },
        };
    });
}

export function setWorkspaceState(state: Awaited<ReturnType<typeof loadSetStudentState>> | null) {
    return {
        permissions: state?.permissions ?? null,
        drafts: state?.drafts ?? new Map<number, DraftFacts>(),
        journal: state?.journal ?? new Map<number, JournalFacts>(),
        officialRound: state?.officialRound ?? null,
        ...(state?.officialRound?.paperVersion ? { paperVersion: state.officialRound.paperVersion } : {}),
        canRetakeRound: state?.canRetakeRound ?? false,
        officialResult: state?.officialResult ?? { score: null, accepted: null, showScore: false },
        ...(state ? { afterDeadlineOpen: state.afterDeadlineOpen, afterDeadlineAt: state.afterDeadlineAt } : {}),
    };
}

export function setAnswerResponse(state: Awaited<ReturnType<typeof loadSetStudentState>>) {
    return {
        roundId: state.officialRound?.id ?? null,
        roundNo: state.officialRound?.roundNo ?? null,
        closedAt: state.officialRound?.closedAt?.toISOString() ?? null,
        drafts: state.answers,
    };
}
