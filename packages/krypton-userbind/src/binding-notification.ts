import type { Collection } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { MessageModel, ObjectId, PRIV, UserModel, UserNotFoundError } from 'hydrooj';
import { bindingRequestsColl } from './db';
import type { BindingRequest } from './types';

const logger = new Logger('userbind.notification');

export const NOTIFICATION_CLAIM_TTL_MS = 5 * 60 * 1000;
export const NOTIFICATION_SWEEP_LIMIT = 100;
export const ADMIN_RECIPIENTS_CACHE_TTL_MS = 60 * 1000;
export const MAX_NOTIFY_ATTEMPTS = 5;
export const INITIAL_NOTIFY_RETRY_BACKOFF_MS = 60 * 1000;

export interface BindingRequestNotificationDoc extends BindingRequest {
    notifyAttempts?: number;
    notifyNextRetryAt?: Date | null;
    notifyFailedAt?: Date | null;
    notifyError?: string | null;
}

const notificationRequestsColl = bindingRequestsColl as unknown as Collection<BindingRequestNotificationDoc>;

interface UpdateResult {
    matchedCount: number;
}

export interface BindingNotificationRetryState {
    attempts: number;
    nextRetryAt: Date;
    error: string;
}

export interface BindingNotificationFailureState {
    attempts: number;
    failedAt: Date;
    error: string;
    permanent: boolean;
}

export interface BindingNotificationDependencies {
    now(): Date;
    claim(requestId: ObjectId, claimedAt: Date, staleBefore: Date): Promise<BindingRequestNotificationDoc | null>;
    listAdminRecipients(): Promise<number[]>;
    getApplicantName(domainId: string, userId: number): Promise<string>;
    send(recipients: number[], content: string): Promise<unknown>;
    markNotified(requestId: ObjectId, claimedAt: Date, notifiedAt: Date): Promise<UpdateResult>;
    releaseClaim(requestId: ObjectId, claimedAt: Date, retryState?: BindingNotificationRetryState): Promise<UpdateResult>;
    markFailed?(requestId: ObjectId, claimedAt: Date, failure: BindingNotificationFailureState): Promise<UpdateResult>;
}

export interface BindingNotificationSweepDependencies extends BindingNotificationDependencies {
    findPending(now: Date, staleBefore: Date, limit: number): Promise<Array<Pick<BindingRequestNotificationDoc, '_id'>>>;
}

export interface NotifyBindingRequestOptions {
    adminRecipients?: readonly number[];
}

export class BindingNotificationPermanentError extends Error {
    readonly permanent = true;

    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'BindingNotificationPermanentError';
    }
}

export function isPermanentNotificationError(error: unknown): boolean {
    if (error instanceof BindingNotificationPermanentError) return true;
    if (typeof UserNotFoundError === 'function' && error instanceof UserNotFoundError) return true;
    if (typeof error === 'object' && error !== null) {
        const candidate = error as { permanent?: unknown; name?: unknown; code?: unknown; message?: unknown };
        if (candidate.permanent === true) return true;
        if (candidate.name === 'UserNotFoundError' || candidate.code === 'UserNotFoundError') return true;
        if (typeof candidate.message === 'string' && candidate.message.startsWith('Binding request applicant does not exist:')) {
            return true;
        }
    }
    return false;
}

export function computeNotifyRetryBackoffMs(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    return INITIAL_NOTIFY_RETRY_BACKOFF_MS * (2 ** exponent);
}

function formatNotificationError(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    return text.slice(0, 1000);
}

interface AdminRecipientsCacheEntry {
    uids: number[];
    expiresAt: number;
}

let adminRecipientsCache: AdminRecipientsCacheEntry | null = null;
let adminRecipientsCacheGeneration = 0;
const attachedInvalidationBuses = new WeakSet<object>();

export function clearAdminRecipientsCache(): void {
    adminRecipientsCacheGeneration += 1;
    adminRecipientsCache = null;
}

function ensureAdminRecipientsBusInvalidation(): void {
    const runtimeBus = (global as { bus?: { on?: (event: string, listener: () => void) => unknown } }).bus;
    if (runtimeBus && typeof runtimeBus.on === 'function' && !attachedInvalidationBuses.has(runtimeBus)) {
        attachedInvalidationBuses.add(runtimeBus);
        runtimeBus.on('user/delcache', () => {
            clearAdminRecipientsCache();
        });
    }
}

ensureAdminRecipientsBusInvalidation();

async function listDefaultAdminRecipients(): Promise<number[]> {
    ensureAdminRecipientsBusInvalidation();
    const nowMs = Date.now();
    if (adminRecipientsCache && adminRecipientsCache.expiresAt > nowMs) {
        return [...adminRecipientsCache.uids];
    }
    const generation = adminRecipientsCacheGeneration;
    const uids = (await UserModel.getMulti(
        { priv: { $bitsAllSet: PRIV.PRIV_EDIT_SYSTEM } } as any,
        ['_id'],
    ).toArray()).map((user) => user._id);
    if (generation === adminRecipientsCacheGeneration && uids.length > 0) {
        adminRecipientsCache = {
            uids: [...uids],
            expiresAt: nowMs + ADMIN_RECIPIENTS_CACHE_TTL_MS,
        };
    }
    return uids;
}

function requestReviewUrl(domainId: string): string {
    const prefix = domainId === 'system' ? '' : `/d/${encodeURIComponent(domainId)}`;
    return `${prefix}/admin/userbind/requests?status=pending`;
}

export function buildBindingNotificationContent(request: BindingRequest, applicantName: string): string {
    return JSON.stringify({
        message: '新的绑定申请\n申请人：{0}（UID {1}）\n学号：{2}\n姓名：{3}\n查看申请：{4:link}',
        params: [
            applicantName,
            request.userId,
            request.studentIdInput,
            request.realNameInput,
            requestReviewUrl(request.domainId),
        ],
    });
}

const defaultDependencies: BindingNotificationDependencies = {
    now: () => new Date(),
    claim: (requestId, claimedAt, staleBefore) => notificationRequestsColl.findOneAndUpdate(
        {
            _id: requestId,
            status: 'pending',
            notifiedAt: null,
            notifyFailedAt: null,
            $and: [
                {
                    $or: [
                        { notifyClaimedAt: null },
                        { notifyClaimedAt: { $lt: staleBefore } },
                    ],
                },
                {
                    $or: [
                        { notifyNextRetryAt: null },
                        { notifyNextRetryAt: { $lte: claimedAt } },
                    ],
                },
            ],
        },
        { $set: { notifyClaimedAt: claimedAt } },
        { returnDocument: 'after' },
    ),
    listAdminRecipients: listDefaultAdminRecipients,
    getApplicantName: async (domainId, userId) => {
        const applicant = await UserModel.getById(domainId, userId);
        if (!applicant) {
            throw new BindingNotificationPermanentError(
                `Binding request applicant does not exist: domain=${domainId} uid=${userId}`,
            );
        }
        return applicant.uname;
    },
    send: (recipients, content) => MessageModel.send(
        1,
        recipients,
        content,
        MessageModel.FLAG_UNREAD | MessageModel.FLAG_I18N,
    ),
    markNotified: (requestId, claimedAt, notifiedAt) => notificationRequestsColl.updateOne(
        { _id: requestId, notifyClaimedAt: claimedAt },
        {
            $set: { notifiedAt },
            $unset: { notifyClaimedAt: '', notifyNextRetryAt: '', notifyFailedAt: '', notifyError: '' },
        },
    ),
    releaseClaim: (requestId, claimedAt, retryState) => notificationRequestsColl.updateOne(
        { _id: requestId, notifyClaimedAt: claimedAt, notifiedAt: null },
        retryState
            ? {
                $set: {
                    notifyAttempts: retryState.attempts,
                    notifyNextRetryAt: retryState.nextRetryAt,
                    notifyError: retryState.error,
                },
                $unset: { notifyClaimedAt: '' },
            }
            : { $unset: { notifyClaimedAt: '' } },
    ),
    markFailed: (requestId, claimedAt, failure) => notificationRequestsColl.updateOne(
        { _id: requestId, notifyClaimedAt: claimedAt, notifiedAt: null },
        {
            $set: {
                notifyAttempts: failure.attempts,
                notifyFailedAt: failure.failedAt,
                notifyError: failure.error,
            },
            $unset: { notifyClaimedAt: '', notifyNextRetryAt: '' },
        },
    ),
};

const defaultSweepDependencies: BindingNotificationSweepDependencies = {
    ...defaultDependencies,
    findPending: (now, staleBefore, limit) => notificationRequestsColl.find({
        status: 'pending',
        notifiedAt: null,
        notifyFailedAt: null,
        $and: [
            {
                $or: [
                    { notifyClaimedAt: null },
                    { notifyClaimedAt: { $lt: staleBefore } },
                ],
            },
            {
                $or: [
                    { notifyNextRetryAt: null },
                    { notifyNextRetryAt: { $lte: now } },
                ],
            },
        ],
    }).project<{ _id: ObjectId }>({ _id: 1 }).sort({ createdAt: 1 }).limit(limit).toArray(),
};

export async function notifyBindingRequest(
    requestId: ObjectId,
    dependencies: BindingNotificationDependencies = defaultDependencies,
    options: NotifyBindingRequestOptions = {},
): Promise<boolean> {
    const claimedAt = dependencies.now();
    const staleBefore = new Date(claimedAt.getTime() - NOTIFICATION_CLAIM_TTL_MS);
    const request = await dependencies.claim(requestId, claimedAt, staleBefore);
    if (!request) return false;

    try {
        const [recipients, applicantName] = await Promise.all([
            options.adminRecipients !== undefined
                ? Promise.resolve([...options.adminRecipients])
                : dependencies.listAdminRecipients(),
            dependencies.getApplicantName(request.domainId, request.userId),
        ]);
        if (!recipients.length) throw new Error('No PRIV_EDIT_SYSTEM recipient exists for binding request notification');
        await dependencies.send(recipients, buildBindingNotificationContent(request, applicantName));
        const marked = await dependencies.markNotified(requestId, claimedAt, dependencies.now());
        if (marked.matchedCount !== 1) {
            throw new Error(`Binding request notification claim was lost before completion: ${requestId}`);
        }
        return true;
    } catch (error) {
        const failedAt = dependencies.now();
        const previousAttempts = typeof request.notifyAttempts === 'number' && Number.isFinite(request.notifyAttempts)
            ? Math.max(0, Math.floor(request.notifyAttempts))
            : 0;
        const nextAttempts = previousAttempts + 1;
        const permanent = isPermanentNotificationError(error);
        const errorMessage = formatNotificationError(error);
        const exhausted = !permanent && nextAttempts >= MAX_NOTIFY_ATTEMPTS;

        if ((permanent || exhausted) && typeof dependencies.markFailed === 'function') {
            if (permanent) {
                logger.error(
                    'Binding request notification permanently failed (poison pill) requestId=%s domain=%s userId=%d attempts=%d error=%s',
                    String(requestId),
                    request.domainId,
                    request.userId,
                    nextAttempts,
                    errorMessage,
                );
            } else {
                logger.error(
                    'Binding request notification dead-lettered after %d/%d attempts requestId=%s domain=%s userId=%d error=%s',
                    nextAttempts,
                    MAX_NOTIFY_ATTEMPTS,
                    String(requestId),
                    request.domainId,
                    request.userId,
                    errorMessage,
                );
            }
            const markedFailed = await dependencies.markFailed(requestId, claimedAt, {
                attempts: nextAttempts,
                failedAt,
                error: errorMessage,
                permanent,
            });
            if (markedFailed.matchedCount !== 1) {
                throw new AggregateError(
                    [error, new Error(`Failed to mark binding notification as failed: ${requestId}`)],
                    'Binding request notification failed and its failure state could not be recorded',
                );
            }
            throw error;
        }

        const nextRetryAt = new Date(failedAt.getTime() + computeNotifyRetryBackoffMs(nextAttempts));
        logger.error(
            'Binding request notification delivery failed transiently requestId=%s domain=%s userId=%d attempt=%d/%d nextRetryAt=%s error=%s',
            String(requestId),
            request.domainId,
            request.userId,
            nextAttempts,
            MAX_NOTIFY_ATTEMPTS,
            nextRetryAt.toISOString(),
            errorMessage,
        );
        const released = await dependencies.releaseClaim(requestId, claimedAt, {
            attempts: nextAttempts,
            nextRetryAt,
            error: errorMessage,
        });
        if (released.matchedCount !== 1) {
            throw new AggregateError(
                [error, new Error(`Failed to release binding notification claim: ${requestId}`)],
                'Binding request notification failed and its claim could not be released',
            );
        }
        throw error;
    }
}

export async function sweepPendingBindingNotifications(
    dependencies: Partial<BindingNotificationSweepDependencies> = {},
): Promise<number> {
    const deps: BindingNotificationSweepDependencies = {
        ...defaultSweepDependencies,
        ...dependencies,
    };
    const now = deps.now();
    const staleBefore = new Date(now.getTime() - NOTIFICATION_CLAIM_TTL_MS);
    const requests = await deps.findPending(now, staleBefore, NOTIFICATION_SWEEP_LIMIT);
    if (!requests.length) return 0;

    const adminRecipients = await deps.listAdminRecipients();
    if (!adminRecipients.length) {
        const error = new Error('No PRIV_EDIT_SYSTEM recipient exists for binding request notification');
        logger.error(
            'Binding notification sweep aborted: pending=%d error=%s',
            requests.length,
            error.message,
        );
        throw error;
    }

    let notified = 0;
    const errors: unknown[] = [];
    for (const request of requests) {
        try {
            if (await notifyBindingRequest(request._id, deps, { adminRecipients })) notified += 1;
        } catch (error) {
            errors.push(error);
            logger.error(
                'Binding notification delivery failed in sweep requestId=%s error=%s',
                String(request._id),
                formatNotificationError(error),
            );
        }
    }
    if (errors.length) throw new AggregateError(errors, 'One or more binding request notifications failed');
    return notified;
}
