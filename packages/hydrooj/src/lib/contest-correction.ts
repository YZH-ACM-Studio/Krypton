import type { ObjectId } from 'mongodb';
import { contestBufferEndAt } from '@hydrooj/common';
import type { Tdoc } from '../interface';
import { effectiveLockoutWindow } from './contest-lockout';

const POST_CONTEST_PRACTICE_RULES = new Set(['acm', 'oi', 'ioi', 'ledo', 'strictioi']);

export interface PostContestPracticeState {
    supported: boolean;
    open: boolean;
    eligible: boolean;
    availableAt: Date | null;
    /** The rule supports practice, but a contest setting keeps it closed. */
    closedBySetting: boolean;
}

export interface PostContestOpenOptions {
    afterDeadlineOpen?: boolean;
    afterDeadlineAt?: Date | null;
    studentHasActiveRound?: boolean;
}

interface PostContestSettingDoc {
    allowPostContestPractice?: boolean;
    allowPostContestView?: boolean;
    allowPostContestSubmit?: boolean;
}

/** Missing or true keeps today's behavior. Only an explicit false closes the gate. */
export function allowsPostContestPractice(tdoc: PostContestSettingDoc): boolean {
    return tdoc.allowPostContestPractice !== false;
}

export function allowsPostContestView(tdoc: PostContestSettingDoc): boolean {
    return tdoc.allowPostContestView !== false;
}

export function allowsPostContestSubmit(tdoc: PostContestSettingDoc): boolean {
    return tdoc.allowPostContestSubmit !== false;
}

export type PostContestProblemMode = 'view' | 'contest' | 'correction' | 'none';

export function isPostContestPracticeRule(rule: unknown): boolean {
    return typeof rule === 'string' && POST_CONTEST_PRACTICE_RULES.has(rule);
}

export function getPostContestPracticeAvailableAt(tdoc: Tdoc): Date | null {
    if (!isPostContestPracticeRule(tdoc.rule)) return null;
    if (!(tdoc.beginAt instanceof Date) || Number.isNaN(tdoc.beginAt.getTime())) {
        throw new TypeError('Contest beginAt must be a valid Date.');
    }
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) {
        throw new TypeError('Contest endAt must be a valid Date.');
    }
    if (tdoc.beginAt >= tdoc.endAt) throw new TypeError('Contest beginAt must be before endAt.');
    if (tdoc.entryMode === undefined || tdoc.entryMode === 'open') {
        return contestBufferEndAt(tdoc.endAt, {
            entryMode: 'open',
            postExamBufferMinutes: tdoc.postExamBufferMinutes,
        });
    }
    if (tdoc.entryMode !== 'client_required') {
        throw new TypeError('Contest entryMode must be open or client_required.');
    }
    const lockoutWindow = effectiveLockoutWindow(tdoc);
    if (!lockoutWindow) throw new TypeError('Client-required contest must have an effective lockout window.');
    return new Date(lockoutWindow.blockEnd);
}

export function getPostContestPracticeState(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    now = new Date(),
    options?: PostContestOpenOptions,
): PostContestPracticeState {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError('Post-contest practice time must be a valid Date.');
    const baseAvailableAt = getPostContestPracticeAvailableAt(tdoc);
    const supported = baseAvailableAt !== null;
    const availableAt = supported && options?.afterDeadlineAt instanceof Date && !Number.isNaN(options.afterDeadlineAt.getTime())
        && options.afterDeadlineAt.getTime() > baseAvailableAt.getTime()
        ? new Date(options.afterDeadlineAt)
        : baseAvailableAt;
    const closedBySetting = supported && (
        !allowsPostContestPractice(tdoc) || !allowsPostContestView(tdoc) || !allowsPostContestSubmit(tdoc)
    );
    const afterDeadlineGate = options?.afterDeadlineOpen ?? (baseAvailableAt !== null && now >= baseAvailableAt);
    const open = supported && !closedBySetting && afterDeadlineGate && now >= baseAvailableAt;
    return {
        supported,
        open,
        eligible: open && tsdoc?.attend === 1,
        availableAt,
        closedBySetting,
    };
}

export function canUsePostContestPractice(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    now = new Date(),
    options?: PostContestOpenOptions,
): boolean {
    return getPostContestPracticeState(tdoc, tsdoc, now, options).eligible;
}

export async function resolveContestAfterDeadline(
    domainId: string,
    tid: ObjectId,
    now = new Date(),
    tdoc?: Tdoc,
    options: { latch?: boolean; insideEditBoundary?: boolean } = {},
) {
    const { resolveContestAfterDeadlineState } = require('../model/exam-control') as typeof import('../model/exam-control');
    return resolveContestAfterDeadlineState(domainId, tid, now, tdoc, options);
}

export async function hasActiveExtendedRound(
    tdoc: Tdoc,
    uid: number,
    now = new Date(),
): Promise<boolean> {
    const { hasActiveExtendedRoundForUser } = require('../model/exam-control') as typeof import('../model/exam-control');
    return hasActiveExtendedRoundForUser(tdoc, uid, now);
}

export async function resolvePostContestPracticeState(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    now = new Date(),
    options: { latch?: boolean } = {},
): Promise<PostContestPracticeState> {
    if (!isPostContestPracticeRule(tdoc.rule)) {
        return getPostContestPracticeState(tdoc, tsdoc, now);
    }
    const afterDeadline = await resolveContestAfterDeadline(tdoc.domainId, tdoc.docId, now, tdoc, {
        latch: options.latch ?? true,
    });
    return getPostContestPracticeState(tdoc, tsdoc, now, {
        afterDeadlineOpen: afterDeadline.open,
        afterDeadlineAt: afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt,
    });
}

export async function resolveCanUsePostContestPractice(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    now = new Date(),
    options: { latch?: boolean } = {},
): Promise<boolean> {
    return (await resolvePostContestPracticeState(tdoc, tsdoc, now, options)).eligible;
}

/**
 * Contest membership reads the container problem face during the contest, and
 * again after it when practice is open. Closing practice or submit must not
 * hide statements from attendees while viewing stays open. Client lockout
 * stays on the public face until practice actually opens.
 */
export function contestMembershipUsesContainerFace(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    canManageContest: boolean,
    now = new Date(),
    options?: PostContestOpenOptions,
): boolean {
    const practice = getPostContestPracticeState(tdoc, tsdoc, now, options);
    const ended = !options?.studentHasActiveRound
        && tdoc.endAt instanceof Date
        && !Number.isNaN(tdoc.endAt.getTime())
        && now >= tdoc.endAt;
    const lockoutOver = (options?.afterDeadlineOpen ?? true)
        && practice.availableAt instanceof Date
        && !Number.isNaN(practice.availableAt.getTime())
        && now >= practice.availableAt;
    return (
        !practice.supported
        || canManageContest
        || (!!tsdoc?.attend && !ended)
        || practice.eligible
        || (lockoutOver && !!tsdoc?.attend && practice.closedBySetting && allowsPostContestView(tdoc))
    );
}

export function canAccessPostContestPracticeRecord(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    context: { pid: number; actorUid: number; recordUid: number },
    now = new Date(),
    options?: PostContestOpenOptions,
): boolean {
    if (!Array.isArray(tdoc.pids) || tdoc.pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
        throw new TypeError('Contest problem ids must be positive integers.');
    }
    if (!Number.isSafeInteger(context.pid) || context.pid <= 0) {
        throw new TypeError('Practice record pid must be a positive integer.');
    }
    if (!Number.isSafeInteger(context.actorUid) || context.actorUid <= 0 || !Number.isSafeInteger(context.recordUid) || context.recordUid <= 0) {
        throw new TypeError('Practice record user ids must be positive integers.');
    }
    return context.actorUid === context.recordUid && tdoc.pids.includes(context.pid) && canUsePostContestPractice(tdoc, tsdoc, now, options);
}

export function getContestSubmissionScope<T>(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    contestId: T,
    now = new Date(),
    options?: PostContestOpenOptions,
): { postContestPractice: boolean; recordContestId: T | undefined } {
    const postContestPractice = canUsePostContestPractice(tdoc, tsdoc, now, options);
    return {
        postContestPractice,
        recordContestId: postContestPractice ? undefined : contestId,
    };
}

export function resolvePostContestProblemMode(
    tdoc: Tdoc,
    tsdoc: { attend?: number; startAt?: Date; endAt?: Date } | null | undefined,
    access: {
        canManageContest: boolean;
        canViewDirectly: boolean;
        subjective: boolean;
    },
    now = new Date(),
    options?: PostContestOpenOptions,
): PostContestProblemMode | null {
    const practice = getPostContestPracticeState(tdoc, tsdoc, now, options);
    if (!practice.supported) return null;

    const participantEndAt = tsdoc?.endAt instanceof Date && tsdoc.endAt < tdoc.endAt ? tsdoc.endAt : tdoc.endAt;
    const ongoing = options?.studentHasActiveRound || (tdoc.beginAt <= now && now < participantEndAt);
    if (tsdoc?.attend === 1 && ongoing) return 'contest';
    if (now >= tdoc.endAt && !allowsPostContestView(tdoc) && !access.canManageContest) return 'none';
    if (practice.eligible && !access.subjective) return 'correction';
    if (access.canManageContest || access.canViewDirectly) return 'view';
    // Practice or submit is closed, but the attendee can still read the statement
    // once the client lockout has ended. During the lockout the statement stays hidden.
    const lockoutOver = (options?.afterDeadlineOpen ?? true)
        && practice.availableAt instanceof Date
        && !Number.isNaN(practice.availableAt.getTime())
        && now >= practice.availableAt;
    if (lockoutOver && practice.closedBySetting && allowsPostContestView(tdoc) && tsdoc?.attend === 1) return 'view';
    return 'none';
}
