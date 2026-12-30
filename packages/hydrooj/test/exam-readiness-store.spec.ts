import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, type VigilSitting } from '@hydrooj/common';
import { decideReadiness } from '../src/model/exam-readiness';
import { ReadinessRepository } from '../src/model/exam-readiness-store';

it('rechecks authority, seat, control and policy before an immutable exception and binds it to the issued paper', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri());
    try {
        const db = client.db('readiness_test');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const domainId = 'lab';
        const owner = { domainId, tid, uid: 7, sessionId: 'ses7' };
        const identity = { domainId, uid: 7, contestId: tid, active: true, machineId: 'pc7', vigilSessionId: 'ses7',
            bindingEpoch: 4, bindingRevision: 3, expiresAt: new Date(Date.now() + 100000) };
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertOne({ ...identity });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'pc7', revision: 3, status: 'active' });
        const facts = async (target: VigilSitting, policyRev: number) => ({
            schema: 1, target, bootId: 'boot1', processId: 'process1', policyRev, sequence: 3, observedAt: new Date().toISOString(),
            validUntil: new Date(Date.now() + 10000).toISOString(), items: [],
        });
        const { settings } = createDraftConfig('exam');
        settings.personalLimit.hours = 1;
        const schedule = async () => ({ settings, endAt: new Date(Date.now() + 2 * 3600_000) });
        const service = new ReadinessRepository(db, facts, async () => null, schedule);
        await service.indexes();
        const candidateId = new ObjectId();
        const copy = { ...identity, uid: 8, machineId: 'pc8', vigilSessionId: 'ses8', sid: 'private' };
        await db.collection('vigil.client_sessions').insertMany([
            { ...copy, domainId: 'other' }, { ...copy, active: false }, { ...copy, contestId: new ObjectId() },
            { ...copy, expiresAt: new Date(0) }, { ...copy, bindingEpoch: undefined },
            { ...copy, _id: candidateId },
        ]);
        const rows = await service.activeCandidates(domainId, tid);
        assert.equal(rows.nextBefore, null);
        assert.deepEqual(rows.items, [
            { uid: 8, machineId: 'pc8', sessionId: 'ses8', bindingEpoch: 4 },
            { uid: 7, machineId: 'pc7', sessionId: 'ses7', bindingEpoch: 4 },
        ]);
        assert.deepEqual((await service.activeCandidates(domainId, tid, candidateId)).items, rows.items.slice(1));
        assert.deepEqual((await service.activeCandidates(domainId, tid, undefined, 7)).items, rows.items.slice(1));
        const policy = { domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: ['cameraFrame' as const, 'recording' as const] };
        const changed = await service.policy(policy);
        assert.equal(changed.revision, 1);
        await assert.rejects(service.policy(policy));
        const scope = await service.prepare(owner);
        assert.ok(scope);
        assert.deepEqual(decideReadiness(scope.current).blocking, ['cameraFrame', 'recording']);
        const command = { operationId: 'waive1', actorUid: 3, confirmed: true, reason: '已安排现场监考', items: ['cameraFrame' as const],
            target: scope.current.target, intent: scope.current.intent, policyRev: 1, controlVersion: 0 };
        let allowed = false;
        const auth = async () => { if (!allowed) throw new Error('permission_changed'); };
        await assert.rejects(service.approve(scope, command, auth), /permission_changed/);
        assert.equal(await db.collection('exam.readiness.approvals').countDocuments(), 0);
        allowed = true;
        const first = await service.approve(scope, command, auth);
        assert.equal(first.actorUid, 3);
        assert.equal((await service.approve(scope, command, auth)).operationId, first.operationId);
        assert.equal(await db.collection('exam.readiness.approvals').countDocuments(), 1);
        await assert.rejects(service.approve(scope, { ...command, reason: '其他' }, auth));
        const next = await service.prepare(owner);
        assert.ok(next);
        assert.deepEqual(decideReadiness(next.current).blocking, ['recording']);
        const second = { ...command, operationId: 'waive2', items: ['recording' as const] };
        await db.collection('contest.examControls').insertOne({ domainId, tid, uid: 7, controlVersion: 1 });
        assert.equal(await next.revalidate(), false);
        await assert.rejects(service.approve(next, second, auth));
        await db.collection('contest.examControls').updateOne({ uid: 7 }, { $set: { controlVersion: 0 } });
        await service.approve(next, second, auth);
        const accepted = await service.prepare(owner);
        assert.ok(accepted);
        assert.equal(decideReadiness(accepted.current).mayOpen, true);
        const concurrent = await service.prepare(owner);
        assert.ok(concurrent);
        const roundId = new ObjectId();
        await db.collection('contest.rounds').insertOne({ _id: roundId, domainId, tid, participantKey: 'u:7', roundNo: 1, state: 'open' });
        const { admissionFor } = require('../src/model/exam-readiness') as typeof import('../src/model/exam-readiness');
        const admitted = admissionFor(accepted.current, { roundId: String(roundId), roundNo: 1 });
        await Promise.all([accepted.remember(admitted), concurrent.remember(admitted)]);
        assert.ok(await accepted.revalidate());
        assert.equal((await db.collection('exam.readiness.admissions').countDocuments()), 1);
        const resumed = await service.prepare(owner);
        assert.ok(resumed);
        assert.equal(decideReadiness(resumed.current).action, 'reconnect');
        const rounds = db.collection('contest.rounds');
        await rounds.updateOne({ _id: roundId }, { $set: {
            state: 'closed', closeReason: 'student_hand_in', startedAt: new Date(Date.now() - 3700_000), supplementPids: [11],
        } });
        const retake = { roundId: null, roundNo: 2 };
        const nextRound = await service.prepare(owner);
        assert.deepEqual(nextRound.current.intent, retake);
        assert.equal(decideReadiness(nextRound.current).mayOpen, false);
        await rounds.updateOne({ _id: roundId }, { $set: { effectiveDeadlineAt: new Date(Date.now() + 200000) } });
        assert.equal(await nextRound.revalidate(), false);
        assert.deepEqual((await service.prepare(owner)).current.intent, admitted.intent);
        await rounds.updateOne({ _id: roundId }, { $set: { 'legacy.scoreLocked': true } });
        assert.deepEqual((await service.prepare(owner)).current.intent, retake);
        await rounds.updateOne({ _id: roundId }, {
            $set: { state: 'open' }, $unset: { legacy: 1, supplementPids: 1, closeReason: 1, effectiveDeadlineAt: 1 },
        });
        await db.collection('vigil.client_sessions').updateOne({ uid: 7 }, { $set: { machineId: 'pc8' } });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'pc8', revision: 3, status: 'active' });
        const switching = new ReadinessRepository(db, async (target, revision) => ({
            ...await facts(target, revision),
            items: ['cameraFrame', 'recording'].map((item) => ({
                item, state: 'passed', measuredAt: new Date(Date.now() - 50).toISOString(),
                validUntil: new Date(Date.now() + 10000).toISOString(), sourceRev: revision,
            })),
        }), async () => null, schedule);
        const control = db.collection('contest.examControls');
        for (const condition of [
            { paused: true },
            { paused: false, networkWait: { waiting: true, reason: 'switch_machine_lock_pending' } },
            { paused: false, networkWait: { waiting: false }, networkWindow: {
                clientConfirmed: false, switchPending: true, confirmedLockUntil: null, desiredHardEndAt: new Date(Date.now() + 60000),
            } },
        ]) {
            await control.updateOne({ uid: 7 }, { $set: condition });
            const waiting = await switching.prepare(owner);
            assert.ok(waiting);
            assert.equal(decideReadiness(waiting.current).mayResume, false);
            await switching.admitResume(waiting);
            assert.equal((await db.collection('exam.readiness.admissions').findOne({}))?.target.machineId, 'pc7');
        }
        await control.deleteOne({ uid: 7 });
        const after = await service.prepare(owner);
        assert.ok(after);
        assert.equal(decideReadiness(after.current).mayResume, false);
        const live = await switching.prepare(owner);
        assert.ok(live);
        await switching.admitResume(live);
        assert.equal((await db.collection('exam.readiness.admissions').findOne({}))?.target.machineId, 'pc8');
        await db.collection('vigil.client_sessions').updateOne({ uid: 7 }, { $set: { machineId: 'pc7' } });
        const updated = await service.policy({ ...policy, expectedRevision: 1, required: ['recording'] });
        assert.equal(updated.revision, 2);
        assert.equal(await resumed.revalidate(), false);
        await db.collection('exam.endpointSeatBindings').updateOne({ endpointId: 'pc7' }, { $set: { revision: 4 } });
        await assert.rejects(service.prepare(owner));
    } finally {
        await client.close();
        await server.stop();
    }
});
