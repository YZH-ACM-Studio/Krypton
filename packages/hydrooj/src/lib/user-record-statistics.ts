import type { Collection, Document, ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common/status';

interface UserStatisticsScope {
    domainId: string;
    uid: number;
}

export interface UserRecordStatistics {
    _id: UserStatisticsScope;
    nSubmit: number;
    nAccept: number;
}

export function userRecordStatisticsPipeline(excludedContests: readonly ObjectId[], scope?: UserStatisticsScope): Document[] {
    return [
        {
            $match: {
                ...(scope ? { domainId: scope.domainId } : {}),
                uid: { $gte: 0, ...(scope ? { $eq: scope.uid } : {}) },
                contest: { $nin: excludedContests },
                status: { $ne: STATUS.STATUS_CANCELED },
            },
        },
        {
            $group: {
                _id: { domainId: '$domainId', pid: '$pid', uid: '$uid' },
                nSubmit: { $sum: 1 },
                nAccept: { $max: { $cond: [{ $eq: ['$status', STATUS.STATUS_ACCEPTED] }, 1, 0] } },
            },
        },
        {
            $group: {
                _id: { domainId: '$_id.domainId', uid: '$_id.uid' },
                nSubmit: { $sum: '$nSubmit' },
                nAccept: { $sum: '$nAccept' },
            },
        },
    ];
}

export async function getUserRecordStatistics(
    collection: Pick<Collection, 'aggregate'>,
    excludedContests: readonly ObjectId[],
    scope: UserStatisticsScope,
): Promise<Pick<UserRecordStatistics, 'nSubmit' | 'nAccept'>> {
    const statistics = await collection.aggregate<UserRecordStatistics>(
        userRecordStatisticsPipeline(excludedContests, scope),
        { maxTimeMS: 5000 },
    ).next();
    // An empty aggregation means this user has no counted submissions; query errors propagate.
    return statistics ? { nSubmit: statistics.nSubmit, nAccept: statistics.nAccept } : { nSubmit: 0, nAccept: 0 };
}

function isStatisticCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * DomainUserSetting declares default 0 for rp/rank, but User's `||` fallback drops 0 to undefined
 * until the rating script writes domain.user. Project absent values explicitly and fail fast on
 * corrupted types instead of hiding invalid data as 0 or unranked.
 */
export function normalizeStoredRp(value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    throw new TypeError('profile_statistics_rp_invalid');
}

export function normalizeStoredRank(value: unknown): number | null {
    if (value === undefined || value === null || value === 0) return null;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    throw new TypeError('profile_statistics_rank_invalid');
}

/** A new account has no stored RP. The profile contract still requires a finite number, and an absent or zero rank stays unranked. */
export function profileStatisticsPayload(
    counts: Pick<UserRecordStatistics, 'nSubmit' | 'nAccept'>,
    rating: { rp?: unknown; rank?: unknown },
): { nSubmit: number; nAccept: number; rp: number; rank: number | null } {
    if (!isStatisticCount(counts.nSubmit) || !isStatisticCount(counts.nAccept) || counts.nAccept > counts.nSubmit) {
        throw new TypeError('profile_statistics_counts_invalid');
    }
    return {
        nSubmit: counts.nSubmit,
        nAccept: counts.nAccept,
        rp: normalizeStoredRp(rating.rp),
        rank: normalizeStoredRank(rating.rank),
    };
}
