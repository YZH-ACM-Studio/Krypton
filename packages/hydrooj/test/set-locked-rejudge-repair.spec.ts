import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BSON, ObjectId, type Document } from 'mongodb';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import { runSetRepairLockedScoresCommand } from '../src/commands/set-repair-locked-scores';
import {
    applyLockedRoundRepair,
    assertLockedRepairPlan,
    lockedRepairConfirmToken,
    planLockedRoundRepair,
    verifyLockedRoundRepair,
    type LockedRepairGates,
    type LockedRepairMutation,
    type LockedRepairPlan,
    type LockedRepairScope,
    type LockedRepairSnapshot,
    type LockedRepairStore,
} from '../src/lib/set-locked-rejudge-repair';
import { assertMigrationConnection, migrationHash } from '../src/lib/set-migrate-tool';

const URI = 'mongodb://127.0.0.1:27017/hydro_test';
const DB_NAME = 'hydro_test';
const CONN_FP = assertMigrationConnection(URI, DB_NAME);

function oid(hex: string): ObjectId {
    return new ObjectId(hex);
}

function clone<T>(value: T): T {
    return BSON.EJSON.deserialize(BSON.EJSON.serialize(value)) as T;
}

function createMemoryStore(initial: LockedRepairSnapshot, options?: { failCasOn?: string }): LockedRepairStore & { data: LockedRepairSnapshot; close(): Promise<void> } {
    const data = clone(initial);
    return {
        databaseName: DB_NAME,
        connectionFingerprint: CONN_FP,
        data,
        async snapshot(_scope: LockedRepairScope) {
            return clone(data);
        },
        async compareAndSwap(item: LockedRepairMutation) {
            if (options?.failCasOn === `${item.collection}:${item.id.toHexString()}`) return false;
            const list = data[item.collection];
            const index = list.findIndex((row) => row._id instanceof ObjectId && row._id.equals(item.id));
            if (index < 0) return false;
            if (migrationHash(list[index]) !== migrationHash(item.before)) return false;
            list[index] = clone(item.after);
            return true;
        },
        async close() {
            await Promise.resolve();
        },
    };
}

function problemDoc(docId: number, maxScore: number, extra: Document = {}): Document {
    return {
        _id: new ObjectId(),
        domainId: 'system',
        docType: 10,
        docId,
        problemKind: 'programming',
        config: `type: default\nsubtasks:\n  - score: ${maxScore}\n    cases:\n      - input: 1.in\n        output: 1.out\n`,
        ...extra,
    };
}

function ioiSetConfig(codePolicy: 'highest' | 'last' | 'acm' = 'highest') {
    const config = createDraftConfig('contest');
    return {
        ...config,
        publication: 'published' as const,
        revision: 1,
        settings: { ...config.settings, codePolicy },
    };
}

function makePatFixture() {
    const tid = oid('686f8bc96f4cd5823a49e388');
    const lockedRoundId = oid('6b70b82a6afed09d8796c901');
    const unlockedRoundId = oid('77d9379f1129aadc85d7d61b');
    const lockedStatusId = oid('6872073f94060e49b9d857e4');
    const unlockedStatusId = oid('687354c094060e49b90775da');
    const rPre = oid('68720c776f4cd5823a4a06b9');
    const rWin = oid('6873662d6f4cd5823a4a52df');
    const rUnlocked = oid('687359fe6f4cd5823a4a3b2b');
    const beginAt = new Date('2025-07-13T06:00:00.000Z');
    const endAt = new Date('2025-07-13T09:30:00.000Z');
    const preTime = new Date('2025-07-12T07:19:19.000Z');
    const winTime = new Date('2025-07-13T07:54:21.000Z');
    const judgeAt = new Date('2026-11-15T06:00:00.000Z');

    const contest: Document = {
        _id: new ObjectId(),
        domainId: 'system',
        docType: 30,
        docId: tid,
        title: 'PAT2025',
        rule: 'ioi',
        pids: [2469, 2470, 2471],
        beginAt,
        endAt,
        setConfig: ioiSetConfig('highest'),
    };
    const lockedRound: Document = {
        _id: lockedRoundId,
        domainId: 'system',
        tid,
        participantKey: 'u:172',
        roundNo: 1,
        state: 'closed',
        startedAt: beginAt,
        closedAt: endAt,
        paperPids: [2469, 2470, 2471],
        total: 144,
        passed: false,
        accept: 0,
        penaltySeconds: 0,
        scoreRevision: 1,
        detail: {
            2469: { pid: 2469, score: 44, status: STATUS.STATUS_WRONG_ANSWER, rid: rPre, acceptedAt: preTime },
            2470: { pid: 2470, score: 100, status: STATUS.STATUS_ACCEPTED, rid: rWin, acceptedAt: winTime },
        },
        legacy: {
            sourceRule: 'ioi',
            sourceStatusId: lockedStatusId,
            sourceScoreField: 'score',
            startedAtSource: 'contest.beginAt',
            missingRounds: 0,
            incompleteHistory: true,
            scoreLocked: true,
            incompleteReasons: ['record_before_current_window'],
        },
    };
    const unlockedRound: Document = {
        _id: unlockedRoundId,
        domainId: 'system',
        tid,
        participantKey: 'u:112',
        roundNo: 1,
        state: 'closed',
        startedAt: beginAt,
        closedAt: endAt,
        paperPids: [2469, 2470, 2471],
        total: 15,
        passed: false,
        accept: 0,
        penaltySeconds: 0,
        scoreRevision: 1,
        detail: {
            2469: { pid: 2469, score: 15, status: STATUS.STATUS_ACCEPTED, rid: rUnlocked, acceptedAt: winTime },
        },
        legacy: {
            sourceRule: 'ioi',
            sourceStatusId: unlockedStatusId,
            sourceScoreField: 'score',
            startedAtSource: 'contest.beginAt',
            missingRounds: 0,
            incompleteHistory: false,
            scoreLocked: false,
        },
    };
    const lockedStatus: Document = {
        _id: lockedStatusId,
        domainId: 'system',
        docType: 30,
        docId: tid,
        uid: 172,
        score: 144,
        accept: 0,
        time: 0,
        setRoundId: lockedRoundId,
        setRoundNo: 1,
        setRoundClosedAt: endAt,
        setScoreRevision: 1,
        detail: clone(lockedRound.detail),
        display: clone(lockedRound.detail),
        journal: [
            { rid: rPre, pid: 2469, status: STATUS.STATUS_WRONG_ANSWER, score: 44, subtasks: { 1: { score: 44, status: 2 } }, lang: 'cc.cc20' },
            { rid: rWin, pid: 2470, status: STATUS.STATUS_ACCEPTED, score: 100, subtasks: { 1: { score: 100, status: 1 } }, lang: 'cc.cc20' },
        ],
    };
    const unlockedStatus: Document = {
        _id: unlockedStatusId,
        domainId: 'system',
        docType: 30,
        docId: tid,
        uid: 112,
        score: 15,
        accept: 0,
        time: 0,
        setRoundId: unlockedRoundId,
        setRoundNo: 1,
        setRoundClosedAt: endAt,
        setScoreRevision: 1,
        detail: clone(unlockedRound.detail),
        display: clone(unlockedRound.detail),
        journal: [
            { rid: rUnlocked, pid: 2469, status: STATUS.STATUS_ACCEPTED, score: 15, subtasks: { 1: { score: 15, status: 1 } }, lang: 'cc.cc20' },
        ],
    };
    const snapshot: LockedRepairSnapshot = {
        document: [contest, problemDoc(2469, 15), problemDoc(2470, 20), problemDoc(2471, 25)],
        'document.status': [lockedStatus, unlockedStatus],
        record: [
            // Pre-window record is unbound (setRoundId absent), already rejudged to PAT scale (11/15)
            { _id: rPre, domainId: 'system', contest: tid, uid: 172, pid: 2469, status: STATUS.STATUS_WRONG_ANSWER, score: 11, judgeAt, subtasks: { 1: { score: 11, status: 2 } } },
            // In-window record is bound to lockedRoundId, already rejudged to PAT scale (20/20)
            { _id: rWin, domainId: 'system', contest: tid, uid: 172, pid: 2470, status: STATUS.STATUS_ACCEPTED, score: 20, judgeAt, setRoundId: lockedRoundId, setAcceptedAt: winTime, subtasks: { 1: { score: 20, status: 1 } } },
            // Unlocked participant record
            { _id: rUnlocked, domainId: 'system', contest: tid, uid: 112, pid: 2469, status: STATUS.STATUS_ACCEPTED, score: 15, judgeAt, setRoundId: unlockedRoundId, setAcceptedAt: winTime, subtasks: { 1: { score: 15, status: 1 } } },
        ],
        'contest.rounds': [lockedRound, unlockedRound],
        'contest.answers': [],
    };
    return { tid, lockedRoundId, unlockedRoundId, lockedStatusId, unlockedStatusId, rPre, rWin, snapshot };
}

function gatesFor(plan: LockedRepairPlan): LockedRepairGates {
    return {
        fingerprint: plan.fingerprint,
        backupConfirmed: plan.fingerprint,
        confirm: lockedRepairConfirmToken(plan.databaseName, plan.fingerprint),
        serviceStopped: true,
    };
}

describe('set-locked-rejudge-repair', () => {
    it('repairs record_before_current_window locked rounds cleanly, preserves scoreLocked, omits unattempted detail, and is idempotent', async () => {
        const { tid, lockedRoundId, unlockedRoundId, lockedStatusId, rPre, rWin, snapshot } = makePatFixture();
        const scope: LockedRepairScope = { domainId: 'system', tids: [tid] };
        const now = new Date('2026-12-06T04:00:00.000Z');
        const store = createMemoryStore(snapshot);

        const plan = await planLockedRoundRepair(await store.snapshot(scope), scope, store, now);
        assert.deepEqual(plan.diagnostics, []);
        assert.equal(plan.unchangedLockedRounds, 0);
        assert.equal(plan.mutations.length, 2);
        assert.deepEqual(plan.participants, [{
            tid: tid.toHexString(),
            participantKey: 'u:172',
            roundId: lockedRoundId.toHexString(),
            beforeTotal: 144,
            afterTotal: 31,
            paperMax: 60,
            repairedPids: [2469, 2470],
        }]);

        const applied = await applyLockedRoundRepair(store, plan, gatesFor(plan));
        assert.deepEqual(applied, { written: 2, kept: 0 });

        const repairedRound = store.data['contest.rounds'].find((r) => r._id.equals(lockedRoundId))!;
        assert.equal(repairedRound.total, 31);
        assert.equal(repairedRound.legacy.scoreLocked, true);
        assert.deepEqual(repairedRound.legacy.incompleteReasons, ['record_before_current_window']);
        assert.deepEqual(Object.keys(repairedRound.detail).sort(), ['2469', '2470']);
        assert.equal(repairedRound.detail[2469].score, 11);
        assert.equal(repairedRound.detail[2469].rid.toHexString(), rPre.toHexString());
        assert.equal(repairedRound.detail[2470].score, 20);
        assert.equal(repairedRound.detail[2470].rid.toHexString(), rWin.toHexString());
        assert.equal(repairedRound.detail[2471], undefined);

        const repairedStatus = store.data['document.status'].find((s) => s._id.equals(lockedStatusId))!;
        assert.equal(repairedStatus.score, 31);
        assert.deepEqual(Object.keys(repairedStatus.detail).sort(), ['2469', '2470']);
        assert.deepEqual(Object.keys(repairedStatus.display).sort(), ['2469', '2470']);
        assert.equal(repairedStatus.journal[0].score, 11);
        assert.equal(repairedStatus.journal[1].score, 20);
        assert.deepEqual(repairedStatus.journal[0].subtasks, { 1: { score: 11, status: 2 } });

        // Unlocked round untouched
        const untouched = store.data['contest.rounds'].find((r) => r._id.equals(unlockedRoundId))!;
        assert.equal(untouched.total, 15);

        // Verify passes and re-planning after apply is idempotent (0 mutations)
        const verified = await verifyLockedRoundRepair(store, plan);
        assert.deepEqual(verified, { targets: 2, participants: 1 });

        const secondPlan = await planLockedRoundRepair(await store.snapshot(scope), scope, store, new Date('2026-12-06T05:00:00.000Z'));
        assert.deepEqual(secondPlan.diagnostics, []);
        assert.equal(secondPlan.mutations.length, 0);
        assert.equal(secondPlan.participants.length, 0);
        assert.equal(secondPlan.unchangedLockedRounds, 1);
    });

    it('handles record_outside_paper locked rounds while ignoring removed-problem records and keeping outside journal intact', async () => {
        const { tid, lockedRoundId, lockedStatusId, snapshot } = makePatFixture();
        const outsideRid = oid('6898356dbfd7f1255f209999');
        const round = snapshot['contest.rounds'].find((r) => r._id.equals(lockedRoundId))!;
        round.legacy.incompleteReasons = ['record_outside_paper'];
        const status = snapshot['document.status'].find((s) => s._id.equals(lockedStatusId))!;
        status.journal.push({ rid: outsideRid, pid: 9999, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc.cc20' });
        snapshot.record.push({
            _id: outsideRid, domainId: 'system', contest: tid, uid: 172, pid: 9999,
            status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: new Date('2025-08-10T06:10:00.000Z'),
        });

        const scope: LockedRepairScope = { domainId: 'system', tids: [tid] };
        const store = createMemoryStore(snapshot);
        const plan = await planLockedRoundRepair(await store.snapshot(scope), scope, store, new Date('2026-12-06T04:00:00.000Z'));
        assert.deepEqual(plan.diagnostics, []);
        assert.equal(plan.participants[0].afterTotal, 31);
        await applyLockedRoundRepair(store, plan, gatesFor(plan));
        const repairedStatus = store.data['document.status'].find((s) => s._id.equals(lockedStatusId))!;
        const outsideEntry = repairedStatus.journal.find((j: Document) => j.pid === 9999);
        assert.equal(outsideEntry.score, 100);
    });

    it('respects contest.score weights and codePolicy=last', async () => {
        const { tid, lockedRoundId, rWin, snapshot } = makePatFixture();
        const contest = snapshot.document.find((d) => d.docType === 30)!;
        contest.score = { 2469: 200, 2470: 50, 2471: 100 };
        contest.setConfig = ioiSetConfig('last');
        const laterRid = oid('687366996f4cd5823a4a52ff');
        const laterTime = new Date('2025-07-13T08:00:00.000Z');
        snapshot.record.push({
            _id: laterRid, domainId: 'system', contest: tid, uid: 172, pid: 2470,
            status: STATUS.STATUS_WRONG_ANSWER, score: 10, judgeAt: new Date('2026-11-15T06:05:00.000Z'),
            setRoundId: lockedRoundId, setAcceptedAt: laterTime,
        });
        const scope: LockedRepairScope = { domainId: 'system', tids: [tid] };
        const store = createMemoryStore(snapshot);
        const plan = await planLockedRoundRepair(await store.snapshot(scope), scope, store, new Date('2026-12-06T04:00:00.000Z'));
        assert.deepEqual(plan.diagnostics, []);
        // 2469: 11 * 2.0 = 22; 2470 (last = laterRid): 10 * 0.5 = 5; total = 27
        // paperMax: 15*2 + 20*0.5 + 25*1 = 65
        assert.equal(plan.participants[0].afterTotal, 27);
        assert.equal(plan.participants[0].paperMax, 65);
        assert.notEqual(rWin.toHexString(), laterRid.toHexString());
    });

    it('enforces confirmation gates, fingerprint integrity, protected-row checks, and CAS checks', async () => {
        const { tid, unlockedRoundId, lockedRoundId, snapshot } = makePatFixture();
        const scope: LockedRepairScope = { domainId: 'system', tids: [tid] };
        const store = createMemoryStore(snapshot);
        const plan = await planLockedRoundRepair(await store.snapshot(scope), scope, store, new Date('2026-12-06T04:00:00.000Z'));

        await assert.rejects(
            () => applyLockedRoundRepair(store, plan, { ...gatesFor(plan), serviceStopped: false }),
            /set_locked_repair_confirmation_required/,
        );
        await assert.rejects(
            () => applyLockedRoundRepair(store, plan, { ...gatesFor(plan), confirm: 'wrong' }),
            /set_locked_repair_confirmation_required/,
        );
        await assert.rejects(
            () => applyLockedRoundRepair(store, plan, { ...gatesFor(plan), backupConfirmed: 'wrong' }),
            /set_locked_repair_confirmation_required/,
        );

        const tampered = clone(plan);
        tampered.participants[0].afterTotal = 999;
        assert.throws(() => assertLockedRepairPlan(tampered), /set_locked_repair_fingerprint_invalid/);

        // Mutating an unlocked round violates protected hash
        const driftedNonTarget = createMemoryStore(snapshot);
        driftedNonTarget.data['contest.rounds'].find((r) => r._id.equals(unlockedRoundId))!.total = 99;
        await assert.rejects(
            () => applyLockedRoundRepair(driftedNonTarget, plan, gatesFor(plan)),
            /set_locked_repair_non_target_changed/,
        );

        // Mutating a target locked round before apply fails target check
        const driftedTarget = createMemoryStore(snapshot);
        driftedTarget.data['contest.rounds'].find((r) => r._id.equals(lockedRoundId))!.total = 143;
        await assert.rejects(
            () => applyLockedRoundRepair(driftedTarget, plan, gatesFor(plan)),
            /set_locked_repair_target_changed/,
        );

        // Simulated concurrent CAS failure fails closed
        const casFailStore = createMemoryStore(snapshot, { failCasOn: `contest.rounds:${lockedRoundId.toHexString()}` });
        await assert.rejects(
            () => applyLockedRoundRepair(casFailStore, plan, gatesFor(plan)),
            /set_locked_repair_cas_failed/,
        );
    });

    it('fails closed with diagnostics on unsafe states (open round, active contest, setPoints, ACM, pending record, un-rejudged score > rawMax, missing journal record, answers present)', async () => {
        const now = new Date('2026-12-06T04:00:00.000Z');
        const checkDiag = async (mutate: (snap: LockedRepairSnapshot) => void, expectedCode: RegExp, customNow = now) => {
            const { tid, snapshot } = makePatFixture();
            mutate(snapshot);
            const scope: LockedRepairScope = { domainId: 'system', tids: [tid] };
            const plan = await planLockedRoundRepair(snapshot, scope, { databaseName: DB_NAME, connectionFingerprint: CONN_FP }, customNow);
            assert.ok(plan.diagnostics.some((d) => expectedCode.test(d.code)), `expected ${expectedCode} in ${JSON.stringify(plan.diagnostics)}`);
            assert.throws(() => assertLockedRepairPlan(plan), /set_locked_repair_plan_has_diagnostics/);
        };

        await checkDiag((snap) => {
            snap['contest.rounds'][0].state = 'open';
        }, /set_locked_repair_round_not_closed/);

        await checkDiag(() => {}, /set_locked_repair_contest_not_ended/, new Date('2025-07-13T07:00:00.000Z'));

        await checkDiag((snap) => {
            snap.document.find((d) => d.docType === 30)!.setPoints = { 2469: { points: 15, rawMax: 15 } };
        }, /set_locked_repair_set_points_present/);

        await checkDiag((snap) => {
            snap.document.find((d) => d.docType === 30)!.setConfig = ioiSetConfig('acm');
        }, /set_locked_repair_acm_unsupported/);

        await checkDiag((snap) => {
            snap.record[0].status = STATUS.STATUS_JUDGING;
        }, /set_locked_repair_pending_record/);

        await checkDiag((snap) => {
            snap.record[0].score = 100; // exceeds 2469 current maxScore=15
        }, /set_locked_repair_record_exceeds_current_max:2469/);

        await checkDiag((snap) => {
            snap['document.status'][0].journal.push({ rid: new ObjectId(), pid: 2469, status: STATUS.STATUS_ACCEPTED, score: 15 });
        }, /set_locked_repair_journal_record_missing/);

        await checkDiag((snap) => {
            snap['contest.answers'].push({ _id: new ObjectId(), domainId: 'system', roundId: snap['contest.rounds'][0]._id, pid: 2469 });
        }, /set_locked_repair_answers_present/);
    });

    it('runs full CLI plan -> apply -> verify workflow and records audit events', async () => {
        const { tid, snapshot } = makePatFixture();
        const store = createMemoryStore(snapshot);
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'set-locked-repair-cli-'));
        const report = path.join(dir, 'plan.ejson');
        const deps = {
            connect: async () => store,
            now: () => new Date('2026-12-06T04:00:00.000Z'),
        };
        try {
            const planned = await runSetRepairLockedScoresCommand('plan', report, {
                uri: URI, database: DB_NAME, domain: 'system', tids: tid.toHexString(),
            }, deps);
            assert.equal(planned.ok, true);
            assert.equal(planned.targets, 2);

            await assert.rejects(
                () => runSetRepairLockedScoresCommand('apply', report, {
                    uri: URI, database: DB_NAME,
                    fingerprint: planned.fingerprint,
                    backupConfirmed: planned.fingerprint,
                    confirm: lockedRepairConfirmToken(DB_NAME, planned.fingerprint),
                    serviceStopped: true,
                }, deps),
                /set_locked_repair_actor_required/,
            );

            const applied = await runSetRepairLockedScoresCommand('apply', report, {
                uri: URI, database: DB_NAME, actor: '2',
                fingerprint: planned.fingerprint,
                backupConfirmed: planned.fingerprint,
                confirm: lockedRepairConfirmToken(DB_NAME, planned.fingerprint),
                serviceStopped: true,
            }, deps);
            assert.equal(applied.ok, true);
            assert.ok('result' in applied);
            assert.deepEqual(applied.result, { written: 2, kept: 0 });

            const verified = await runSetRepairLockedScoresCommand('verify', report, {
                uri: URI, database: DB_NAME,
            }, deps);
            assert.equal(verified.ok, true);
            assert.ok('result' in verified);
            assert.deepEqual(verified.result, { targets: 2, participants: 1 });

            const events = (await fs.readFile(`${report}.events.jsonl`, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
            assert.equal(events.length, 3);
            assert.deepEqual(events.map((e) => `${e.stage}:${e.phase}`), ['apply:started', 'apply:complete', 'verify:complete']);

            // Rejects planning if source mutates between the two read-only stability snapshots
            let snapCalls = 0;
            const unstableDeps = {
                connect: async () => ({
                    ...store,
                    async snapshot(scope: LockedRepairScope) {
                        snapCalls += 1;
                        const s = await store.snapshot(scope);
                        if (snapCalls === 2) s['contest.rounds'][0].total = 9999;
                        return s;
                    },
                    async close() {
                        await Promise.resolve();
                    },
                }),
                now: () => new Date('2026-12-06T04:00:00.000Z'),
            };
            await assert.rejects(
                () => runSetRepairLockedScoresCommand('plan', path.join(dir, 'unstable.ejson'), {
                    uri: URI, database: DB_NAME, domain: 'system', tids: tid.toHexString(),
                }, unstableDeps),
                /set_locked_repair_source_changed_during_plan/,
            );
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});
