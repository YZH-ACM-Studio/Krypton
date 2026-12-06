import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeStoredRank, normalizeStoredRp, profileStatisticsPayload } from '../src/lib/user-record-statistics';

describe('profile statistics payload', () => {
    it('sends RP 0 and an unranked mark when a new account has neither field', () => {
        assert.deepEqual(profileStatisticsPayload({ nSubmit: 0, nAccept: 0 }, {}), {
            nSubmit: 0,
            nAccept: 0,
            rp: 0,
            rank: null,
        });
        assert.deepEqual(profileStatisticsPayload({ nSubmit: 0, nAccept: 0 }, { rp: null, rank: null }), {
            nSubmit: 0,
            nAccept: 0,
            rp: 0,
            rank: null,
        });
    });

    it('keeps a stored rating and positive rank', () => {
        assert.deepEqual(profileStatisticsPayload({ nSubmit: 3, nAccept: 1 }, { rp: 255.52, rank: 12 }), {
            nSubmit: 3,
            nAccept: 1,
            rp: 255.52,
            rank: 12,
        });
    });

    it('normalizes legacy zero rank and missing rank to unranked null', () => {
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4, rank: 0 }).rank, null);
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4, rank: null }).rank, null);
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4 }).rank, null);
        assert.equal(normalizeStoredRank(0), null);
        assert.equal(normalizeStoredRp(undefined), 0);
    });

    it('fails fast on malformed rp instead of masking corruption as 0', () => {
        for (const badRp of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '42', {}]) {
            assert.throws(
                () => profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: badRp, rank: 1 }),
                /profile_statistics_rp_invalid/,
            );
        }
    });

    it('fails fast on malformed rank instead of masking corruption as unranked', () => {
        for (const badRank of [-1, 1.5, Number.NaN, '1', {}]) {
            assert.throws(
                () => profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4, rank: badRank }),
                /profile_statistics_rank_invalid/,
            );
        }
    });

    it('fails fast on malformed submission counts', () => {
        assert.throws(
            () => profileStatisticsPayload({ nSubmit: 1, nAccept: 2 }, { rp: 0, rank: null }),
            /profile_statistics_counts_invalid/,
        );
        assert.throws(
            () => profileStatisticsPayload({ nSubmit: -1, nAccept: 0 }, { rp: 0, rank: null }),
            /profile_statistics_counts_invalid/,
        );
    });
});
