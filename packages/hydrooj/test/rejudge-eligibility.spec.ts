import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, scoreboardRoundMaximum } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import {
    assertSingleRecordRejudgeAllowed,
    filterRejudgeRecords,
    type RejudgeContestInfo,
    type RejudgeFilterDeps,
    type RejudgeRecordCandidate,
    type RejudgeRoundInfo,
} from '../src/lib/rejudge-eligibility';

function makeDeps(contests: RejudgeContestInfo[], rounds: RejudgeRoundInfo[]): RejudgeFilterDeps {
    const contestMap = new Map(contests.map((c) => [c.docId.toHexString(), c]));
    const roundMap = new Map(rounds.map((r) => [r._id.toHexString(), r]));
    return {
        loadContests: async (_domainId, tids) => new Map(
            tids.map((id) => [id.toHexString(), contestMap.get(id.toHexString())] as const)
                .filter((pair): pair is readonly [string, RejudgeContestInfo] => Boolean(pair[1])),
        ),
        loadRounds: async (_domainId, rids) => new Map(
            rids.map((id) => [id.toHexString(), roundMap.get(id.toHexString())] as const)
                .filter((pair): pair is readonly [string, RejudgeRoundInfo] => Boolean(pair[1])),
        ),
    };
}

describe('rejudge eligibility filtering', () => {
    it('keeps public and active-contest records while skipping ended contests, locked legacy rounds, and unbound migrated records', async () => {
        const now = new Date('2026-12-06T03:00:00Z');
        const activeTid = new ObjectId();
        const lateActiveTid = new ObjectId();
        const endedTid = new ObjectId();
        const migratedEndedTid = new ObjectId();

        const activeConfig = createDraftConfig('contest');
        activeConfig.publication = 'published';
        const lateConfig = createDraftConfig('homework');
        lateConfig.publication = 'published';
        lateConfig.settings.late = { enabled: true, onTimeAt: new Date('2026-12-05T00:00:00Z'), rules: { 72: 0.8 } };
        const closedHistoryConfig = createDraftConfig('homework');
        closedHistoryConfig.publication = 'published';
        closedHistoryConfig.settings.late = {
            enabled: false,
            history: [{
                until: new Date('2026-12-05T12:00:00Z'),
                endAt: new Date('2026-12-08T00:00:00Z'),
                revision: 2,
                terms: { enabled: true, onTimeAt: new Date('2026-12-05T00:00:00Z'), rules: { 72: 0.8 } },
            }],
        };
        const migratedConfig = createDraftConfig('contest');
        migratedConfig.publication = 'published';

        const activeRoundId = new ObjectId();
        const lateRoundId = new ObjectId();
        const closedHistoryRoundId = new ObjectId();
        const lockedRoundId = new ObjectId();
        const unlockedEndedRoundId = new ObjectId();
        const closedHistoryTid = new ObjectId();

        const deps = makeDeps(
            [
                { docId: activeTid, rule: 'oi', endAt: new Date('2026-12-06T06:00:00Z'), setConfig: activeConfig },
                { docId: lateActiveTid, rule: 'homework', endAt: new Date('2026-12-08T00:00:00Z'), setConfig: lateConfig },
                { docId: closedHistoryTid, rule: 'homework', endAt: new Date('2026-12-08T00:00:00Z'), setConfig: closedHistoryConfig },
                { docId: endedTid, rule: 'ioi', endAt: new Date('2025-07-13T09:30:00Z') },
                { docId: migratedEndedTid, rule: 'ioi', endAt: new Date('2025-07-13T09:30:00Z'), setConfig: migratedConfig },
            ],
            [
                { _id: activeRoundId, legacy: { scoreLocked: false } },
                { _id: lateRoundId, legacy: { scoreLocked: false } },
                { _id: closedHistoryRoundId, legacy: { scoreLocked: false } },
                { _id: lockedRoundId, legacy: { scoreLocked: true } },
                { _id: unlockedEndedRoundId, legacy: { scoreLocked: false } },
            ],
        );

        const publicRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: null };
        const activeRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: activeTid, setRoundId: activeRoundId };
        const lateRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: lateActiveTid, setRoundId: lateRoundId };
        const closedHistoryRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: closedHistoryTid, setRoundId: closedHistoryRoundId };
        const endedLegacyRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: endedTid };
        const endedUnlockedRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: migratedEndedTid, setRoundId: unlockedEndedRoundId };
        const lockedBoundRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: migratedEndedTid, setRoundId: lockedRoundId };
        const unboundMigratedRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: migratedEndedTid };
        const orphanContestRec: RejudgeRecordCandidate = { _id: new ObjectId(), contest: new ObjectId() };

        const wholeProblem = await filterRejudgeRecords(
            'system',
            [publicRec, activeRec, lateRec, closedHistoryRec, endedLegacyRec, endedUnlockedRec, lockedBoundRec, unboundMigratedRec, orphanContestRec],
            { skipEndedContests: true, now },
            deps,
        );
        assert.deepEqual(
            wholeProblem.eligible.map((r) => r._id),
            [publicRec._id, activeRec._id, lateRec._id],
        );
        assert.equal(wholeProblem.skippedEndedContest, 3);
        assert.equal(wholeProblem.skippedLockedLegacy, 3);

        // Ops/single-record mode (skipEndedContests: false) allows ended unlocked records, but still blocks locked/unbound/orphan.
        const opsMode = await filterRejudgeRecords(
            'system',
            [endedLegacyRec, endedUnlockedRec, lockedBoundRec, unboundMigratedRec, orphanContestRec],
            { skipEndedContests: false, now },
            deps,
        );
        assert.deepEqual(
            opsMode.eligible.map((r) => r._id),
            [endedLegacyRec._id, endedUnlockedRec._id],
        );
        assert.equal(opsMode.skippedEndedContest, 0);
        assert.equal(opsMode.skippedLockedLegacy, 3);
    });

    it('rejects single-record rejudge on locked legacy rounds and unbound migrated records', async () => {
        const tid = new ObjectId();
        const lockedRoundId = new ObjectId();
        const unlockedRoundId = new ObjectId();
        const config = createDraftConfig('contest');
        config.publication = 'published';
        const deps = makeDeps(
            [{ docId: tid, rule: 'ioi', endAt: new Date('2025-07-13T09:30:00Z'), setConfig: config }],
            [
                { _id: lockedRoundId, legacy: { scoreLocked: true } },
                { _id: unlockedRoundId, legacy: { scoreLocked: false } },
            ],
        );

        await assertSingleRecordRejudgeAllowed('system', { _id: new ObjectId(), contest: null }, deps);
        await assertSingleRecordRejudgeAllowed('system', { _id: new ObjectId(), contest: tid, setRoundId: unlockedRoundId }, deps);
        await assert.rejects(
            assertSingleRecordRejudgeAllowed('system', { _id: new ObjectId(), contest: tid, setRoundId: lockedRoundId }, deps),
            ValidationError,
        );
        await assert.rejects(
            assertSingleRecordRejudgeAllowed('system', { _id: new ObjectId(), contest: tid }, deps),
            ValidationError,
        );
    });
});

describe('scoreboardRoundMaximum', () => {
    const rawMap = new Map<number, number>([[2469, 15], [2470, 20], [2471, 20]]);
    const rawMaximum = (pid: number) => rawMap.get(pid);

    it('omits bogus current denominator for a locked legacy round whose frozen score exceeds current problem scale', () => {
        assert.equal(
            scoreboardRoundMaximum(
                {},
                {
                    paperPids: [2469, 2470, 2471],
                    total: 300,
                    detail: { 2469: { score: 100 }, 2470: { score: 100 }, 2471: { score: 100 } },
                    legacy: { scoreLocked: true },
                },
                rawMaximum,
            ),
            undefined,
        );

        // Even when total <= sum(currentMax), a single problem cell exceeding its current maxScore flags stale scale.
        assert.equal(
            scoreboardRoundMaximum(
                {},
                {
                    paperPids: [2469, 2470, 2471],
                    total: 44,
                    detail: { 2469: { score: 44 } },
                    legacy: { scoreLocked: true },
                },
                rawMaximum,
            ),
            undefined,
        );
    });

    it('preserves stored maxPoints on locked rounds and normal denominators on unlocked or scale-consistent rounds', () => {
        assert.equal(
            scoreboardRoundMaximum(
                {},
                {
                    paperPids: [2469, 2470, 2471],
                    maxPoints: 300,
                    total: 300,
                    detail: { 2469: { score: 100 } },
                    legacy: { scoreLocked: true },
                },
                rawMaximum,
            ),
            300,
        );
        assert.equal(
            scoreboardRoundMaximum(
                {},
                {
                    paperPids: [2469, 2470, 2471],
                    total: 55,
                    detail: { 2469: { score: 15 }, 2470: { score: 20 }, 2471: { score: 20 } },
                    legacy: { scoreLocked: true },
                },
                rawMaximum,
            ),
            55,
        );
        assert.equal(
            scoreboardRoundMaximum(
                {},
                {
                    paperPids: [2469, 2470, 2471],
                    total: 55,
                    detail: { 2469: { score: 15 } },
                    legacy: { scoreLocked: false },
                },
                rawMaximum,
            ),
            55,
        );
    });
});
