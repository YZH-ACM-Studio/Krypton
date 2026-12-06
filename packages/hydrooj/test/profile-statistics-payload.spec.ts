import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { profileStatisticsPayload } from '../src/lib/user-record-statistics';

describe('profile statistics payload', () => {
    it('sends RP 0 and an unranked mark when a new account has neither field', () => {
        assert.deepEqual(profileStatisticsPayload({ nSubmit: 0, nAccept: 0 }, {}), {
            nSubmit: 0,
            nAccept: 0,
            rp: 0,
            rank: null,
        });
    });

    it('keeps a stored rating and rank', () => {
        assert.deepEqual(profileStatisticsPayload({ nSubmit: 3, nAccept: 1 }, { rp: 255.52, rank: 12 }), {
            nSubmit: 3,
            nAccept: 1,
            rp: 255.52,
            rank: 12,
        });
    });

    it('does not turn a missing or invalid rank into rank 0', () => {
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4, rank: null }).rank, null);
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4, rank: -1 }).rank, null);
        assert.equal(profileStatisticsPayload({ nSubmit: 1, nAccept: 0 }, { rp: 4 }).rank, null);
    });
});
