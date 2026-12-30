import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { ObjectId } from 'mongodb';
import { memberRounds, participantsFor, publishOpenedRound } from '../src/lib/vigil-round-projection';

it('uses one round query for active team members and never substitutes a personal round for a missing roster', () => {
    const tid = new ObjectId();
    const teamId = new ObjectId();
    const keys = participantsFor([37, 18, 37, 44], [{ teamId, memberUids: [18, 37, 9] }]);
    assert.deepEqual([...keys], [[`t:${teamId}`, [18, 37]]]);
    const shared = { participantKey: `t:${teamId}`, roundNo: 2, tid };
    const rounds = memberRounds(keys, [{ participantKey: 'u:44', roundNo: 3, tid }, shared]);
    assert.deepEqual(rounds.get(18), [shared]);
    assert.deepEqual(rounds.get(37), [shared]);
    assert.equal(rounds.has(9), false);
    assert.equal(rounds.has(44), false);
    assert.deepEqual([...participantsFor([37, 37, 18], null)], [['u:37', [37]], ['u:18', [18]]]);
    assert.throws(() => participantsFor([18], [{ teamId, memberUids: [18] }, { teamId: new ObjectId(), memberUids: [18] }]));
});

it('publishes a new round only to its active client session with the latest control version', async () => {
    const contestId = new ObjectId().toHexString();
    const identity = { domainId: 'lab', contestId, ojUserId: 42, expectedSessionId: 's2' };
    const base = new Date(Date.now() + 60000).toISOString();
    const control = {
        controlVersion: 4, roundNo: 2, paused: false, closeReason: null,
        effectiveDeadlineAt: new Date(Date.now() + 120000).toISOString(), baseDeadlineAt: base,
    };
    const applied = {
        ok: true as const, synced: true, sessionId: 's2', machineId: 'm1', controlVersion: 4, clientConfirmed: false as const,
        appliedPersonalEndAt: control.effectiveDeadlineAt, deliveryState: 'session_updated' as const,
    };
    await publishOpenedRound(identity, 2, control, async (message) => {
        assert.deepEqual(message, { ...identity, ...control, action: 'round_opened' });
        return applied;
    });
    await assert.rejects(publishOpenedRound(identity, 1, control, async () => assert.fail('stale projection')));
    await assert.rejects(publishOpenedRound(identity, 2, control, async () => ({ ...applied, sessionId: 's1' })));
    await assert.rejects(publishOpenedRound(identity, 2, control, async () => ({ ...applied, deliveryState: 'stale_ignored' })));
    await assert.rejects(publishOpenedRound(identity, 2, control, async () => { throw new Error('offline'); }), /offline/);
});
