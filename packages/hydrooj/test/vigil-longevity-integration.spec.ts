import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { VigilSitting } from '@hydrooj/common';
import { requireReady, readinessForStudent } from '../src/model/exam-readiness';
import { releaseSupplement } from '../src/model/vigil-supplement';
import { ReadinessRepository } from '../src/model/exam-readiness-store';
import {
    discoverRuntimeTarget, parseBaselineRequest, RuntimeRepository, runtimeDeadline,
} from '../src/model/vigil-runtime-settings';

it('binds the server heartbeat to the active school, machine and epoch before loading a single saved profile', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('admission');
        const contestId = new ObjectId();
        const schoolId = new ObjectId();
        const eventId = new ObjectId();
        const domainId = 'lab';
        const ownerUid = 7;
        const input = {
            tid: contestId.toHexString(), domainId, uid: 84, sessionId: 'gui-1',
            bindingEpoch: 3, bindingRev: 2, machineId: 'east-2',
        };
        const target = { ...input, eventId: eventId.toHexString() };
        const discovery = (params: unknown = input) => discoverRuntimeTarget(db, params);
        const event = { domainId, ownerUid, type: 'krypton', lifecycle: 'scheduled', schoolId, contestId };
        const bound = {
            domainId, contestId, machineId: input.machineId, bindingRevision: 2, bindingEpoch: 3,
            uid: input.uid, vigilSessionId: input.sessionId, active: true, expiresAt: new Date(Date.now() + 60000),
        };
        await db.collection('exam.endpointSeatBindings').insertOne({
            domainId, endpointId: input.machineId, status: 'active', schoolId, revision: 2,
        });
        await db.collection('exam.events').insertMany([
            { ...event, lifecycle: 'draft' }, { ...event, schoolId: new ObjectId() }, { ...event, lifecycle: 'archived' },
        ]);
        await db.collection('vigil.client_sessions').insertOne({ ...bound, expiresAt: new Date(0) });
        assert.deepEqual(await discovery(), { state: 'pending' });
        await db.collection('vigil.client_sessions').insertOne(bound);
        assert.deepEqual(await discovery(), { state: 'unmanaged' });
        await db.collection('exam.events').insertOne({ ...event, _id: eventId });
        assert.deepEqual(await discovery(), { state: 'active', target, ownerUid });
        for (const mismatch of [{ bindingEpoch: 4 }, { uid: 85 }, { sessionId: 'gui-2' }, { bindingRev: 1 }, { machineId: 'west' }]) {
            assert.deepEqual(await discovery({ ...input, ...mismatch }), { state: 'pending' });
        }
        await assert.rejects(discovery(target));
        await assert.rejects(discovery({ ...input, resetTransfer: true }));
        await assert.rejects(discovery({ ...input, tid: 'invalid' }));
        await db.collection('exam.events').insertOne({ ...event });
        await assert.rejects(discovery());
        await db.collection('exam.endpointSeatBindings').updateOne({ endpointId: input.machineId }, { $inc: { revision: 1 } });
        await assert.rejects(discovery());
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('restores default transfer settings with a signed-off single-seat plan and bounds renewal to the active personal window', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('runtime');
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const owner = 7;
        const target = { domainId, tid, eventId, uid: 84, sessionId: 's2', machineId: 'm1', bindingEpoch: 2, bindingRev: 3 };
        assert.deepEqual(parseBaselineRequest(target), { sitting: target, resetTransfer: false });
        assert.deepEqual(parseBaselineRequest({ ...target, resetTransfer: true }), { sitting: target, resetTransfer: true });
        assert.throws(() => parseBaselineRequest({ ...target, resetTransfer: 'true' }));
        assert.throws(() => parseBaselineRequest({ ...target, uidHint: 11 }));
        const now = Date.now();
        const personal = now + 180000;
        const original = now - 1000;
        const active = { roundState: 'open', canEnterAfterContestEnd: true, effectiveDeadlineAt: new Date(personal).toISOString() };
        assert.equal(runtimeDeadline(original, active, now), personal);
        assert.equal(runtimeDeadline(original, { ...active, roundState: 'closed' }, now), original);
        assert.equal(runtimeDeadline(original, { ...active, canEnterAfterContestEnd: false }, now), original);
        assert.equal(runtimeDeadline(original, active, personal), original);
        let endsAt = personal;
        let current = target;
        const calls: VigilSitting[] = [];
        const repo = new RuntimeRepository(db, async (domain, event, actor, single) => {
            assert.deepEqual([domain, event, actor], [domainId, eventId, owner]);
            assert.ok(single);
            calls.push(single);
            return {
                domainId, tid, eventId, eventRev: 1, schoolId: 'school', endsAt, record: true, live: true,
                legacyMs: 60000, policy: { revision: 1, required: [] },
                seats: [{ ...current, sitting: current, roomId: 'r', seatId: 'seat', label: '机房 1' }],
                rights: { prepare: true, adjust: false, infrastructure: false, system: false },
            };
        }, async () => assert.fail('baseline callback must be local'));
        await repo.indexes();
        assert.equal(await repo.baseline(target, owner), null);
        const plan = await repo.baseline(target, owner, true);
        assert.ok(plan);
        assert.deepEqual(plan.layers, []);
        assert.equal(plan.expiresAt, active.effectiveDeadlineAt);
        const request = { ...plan, targets: [target], action: 'apply' };
        const authorized = async () => (await repo.authorize('settings', request)).allowed;
        assert.deepEqual(await authorized(), ['m1']);
        assert.deepEqual(calls, [target, target, target]);
        endsAt -= 60000;
        assert.deepEqual(await authorized(), []);
        endsAt = personal;
        current = { ...target, bindingEpoch: 3 };
        assert.deepEqual(await authorized(), []);
        await assert.rejects(repo.baseline(target, owner, true));
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('requires an issued round on direct reads, rechecks team identity and never carries a grant to a different device', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('routing');
        const domainId = 'lab';
        const [tid, teamId, eventId, schoolId, roundId] = Array.from({ length: 5 }, () => new ObjectId());
        const owner = { domainId, tid, uid: 8, sid: 'sid-8', sessionId: 'exam-8' };
        const row = {
            domainId, contestId: tid, uid: 8, sid: 'sid-8', vigilSessionId: 'exam-8', machineId: 'machine8',
            bindingRevision: 1, bindingEpoch: 4, active: true, expiresAt: new Date(Date.now() + 60000),
            participationMode: 'team', teamId,
        };
        const sessions = db.collection('vigil.client_sessions');
        await sessions.insertOne({ ...row });
        await db.collection('exam.events').insertOne({ _id: eventId, domainId, schoolId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('exam.endpointSeatBindings').insertMany(['machine8', 'spare'].map((endpointId) => ({
            domainId, schoolId, endpointId, status: 'active', revision: 1,
        })));
        let frameCalls = 0;
        const gate = new ReadinessRepository(db, async (target, policyRev) => {
            frameCalls++;
            return {
                schema: 1, target, bootId: 'boot', processId: 'gui', policyRev, sequence: 1, observedAt: new Date().toISOString(),
                validUntil: new Date(Date.now() + 12000).toISOString(), items: [],
            };
        }, async () => null, async () => assert.fail('no supplement'));
        const read = () => gate.withStudent(owner, 'resource', async () => 'paper');
        await assert.rejects(read());
        const open = { roundId: roundId.toHexString(), roundNo: 1 };
        const round = { _id: roundId, participantKey: `t:${teamId}`, domainId, tid, state: 'open', roundNo: 1 };
        await db.collection('contest.rounds').insertOne(round);
        assert.equal(await read(), 'paper');
        const verify = () => requireReady(domainId, tid.toHexString(), owner.uid, open);
        await gate.withStudent(owner, 'resource', async () => {
            await gate.policy({ domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: ['recording'] });
            await assert.rejects(verify());
        });
        assert.equal(frameCalls, 0);
        const projection = () => readinessForStudent(domainId, tid.toHexString(), 8, open, 0);
        await gate.withStudent(owner, 'workspace', async () => {
            assert.deepEqual(projection()?.blocking, ['recording']);
            await assert.rejects(verify());
        });
        await assert.rejects(read());
        await assert.rejects(gate.withStudent(owner, 'open', async () => 'never'));
        const scope = await gate.prepare(owner);
        assert.ok(scope);
        await gate.approve(scope, {
            operationId: 'exception', actorUid: 3, confirmed: true, reason: '本机人工监考', target: scope.current.target,
            items: ['recording'], intent: open, controlVersion: 0, policyRev: 1,
        }, async () => {});
        await gate.withStudent(owner, 'workspace', async () => assert.equal(projection()?.mayResume, true));
        assert.equal(await read(), 'paper');
        await gate.withStudent(owner, 'resource', async () => {
            await assert.rejects(requireReady(domainId, tid.toHexString(), owner.uid, { ...open, roundNo: 2 }));
            await sessions.updateOne({ sid: owner.sid }, { $set: { machineId: 'spare', bindingEpoch: 5 } });
            await assert.rejects(verify());
        });
        await assert.rejects(read());
        await gate.withStudent(owner, 'finish', async () => {
            await assert.rejects(verify());
        });
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('opens only a new supplement after a voluntary hand-in, preserving the original answers, control and closure proof', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('supplement');
        const domainId = 'school';
        const tid = new ObjectId();
        const uid = 27;
        const round = {
            domainId, tid, _id: new ObjectId(), roundNo: 2, state: 'closed' as const, closeReason: 'student_hand_in' as const,
            finishOperationId: 'first', closedAt: new Date(Date.now() - 1000), supplementPids: [22],
        };
        const stamp = {
            domainId, docType: 30, docId: tid, uid, attend: 1, clientFinishedReason: 'student_submit', clientFinishedAt: new Date(),
            clientFinishedOperationId: 'first', clientFinishedSessionId: 'vigil-1', score: 42, journal: [{ pid: 8 }],
        };
        const statuses = db.collection('document.status');
        const controls = db.collection('contest.examControls');
        const control = { domainId, tid, uid, controlVersion: 4, paused: true };
        await controls.insertOne({ ...control });
        await statuses.insertOne({ ...stamp });
        const batch = { _id: new ObjectId(), actorUid: 4 };
        const apply = (patch: Partial<typeof round> = {}) => releaseSupplement(db, { ...round, ...patch }, batch, uid);
        assert.equal(await apply({ supplementPids: [] }), false);
        assert.equal(await apply({ finishOperationId: 'other' }), false);
        assert.equal(await releaseSupplement(db, { ...round, closeReason: 'admin_force_hand_in' }, batch, uid), false);
        assert.equal(await apply(), true);
        assert.equal(await apply(), false);
        const status = await statuses.findOne({ uid });
        assert.equal(status?.clientFinishedAt, undefined);
        assert.equal(status?.score, 42);
        assert.deepEqual(status?.journal, stamp.journal);
        const updated = await controls.findOne({ uid });
        assert.equal(updated?.paused, true);
        assert.equal(updated?.controlVersion, 5);
        assert.deepEqual(updated?.finishRevocation, {
            operationId: `supplement.${batch._id}.${uid}`, roundId: String(round._id), roundNo: 2,
            controlVersion: 5, sessionId: 'vigil-1', closeReason: 'student_hand_in', closedAt: round.closedAt.toISOString(),
        });
        // Simulate a process loss between recording the proof and clearing the old flag.
        await statuses.updateOne({ uid }, { $set: stamp });
        assert.equal(await apply(), true);
        assert.equal((await controls.findOne({ uid }))?.controlVersion, 5);
        await statuses.updateOne({ uid }, { $set: { ...stamp, clientFinishedOperationId: 'second', clientFinishedSessionId: 'vigil-2' } });
        assert.equal(await apply(), false);
        assert.equal((await statuses.findOne({ uid }))?.clientFinishedSessionId, 'vigil-2');
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('runs only one vigil.client_sessions lookup before next() in withStudent(open|resource) while rejecting unready sittings', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri(), { monitorCommands: true });
    try {
        const db = client.db('with_student_budget');
        const domainId = 'lab';
        const [tid, eventId, schoolId, roundId] = Array.from({ length: 4 }, () => new ObjectId());
        const owner = { domainId, tid, uid: 18, sid: 'sid-18', sessionId: 'exam-18' };
        await db.collection('vigil.client_sessions').insertOne({
            domainId, contestId: tid, uid: 18, sid: 'sid-18', vigilSessionId: 'exam-18', machineId: 'm18',
            bindingRevision: 1, bindingEpoch: 2, active: true, expiresAt: new Date(Date.now() + 60000),
        });
        await db.collection('exam.events').insertOne({ _id: eventId, domainId, schoolId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'm18', status: 'active', revision: 1 });
        await db.collection('contest.rounds').insertOne({ _id: roundId, participantKey: 'u:18', domainId, tid, state: 'open', roundNo: 1 });
        const gate = new ReadinessRepository(db, async (target, policyRev) => ({
            schema: 1, target, bootId: 'boot', processId: 'gui', policyRev, sequence: 1, observedAt: new Date().toISOString(),
            validUntil: new Date(Date.now() + 12000).toISOString(), items: [],
        }), async () => null, async () => assert.fail('no supplement'));
        await gate.policy({ domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: ['recording'] });
        const scope = await gate.prepare(owner);
        assert.ok(scope);
        await gate.approve(scope, {
            operationId: 'exc-18', actorUid: 3, confirmed: true, reason: '现场已核对录像', target: scope.current.target,
            items: ['recording'], intent: { roundId: roundId.toHexString(), roundNo: 1 }, controlVersion: 0, policyRev: 1,
        }, async () => {});

        let sessionFinds = 0;
        let counting = false;
        client.on('commandStarted', ({ commandName, command }) => {
            if (counting && commandName === 'find' && command?.find === 'vigil.client_sessions') sessionFinds += 1;
        });

        const checkModeOnce = async (mode: 'resource' | 'open') => {
            sessionFinds = 0;
            counting = true;
            assert.equal(await gate.withStudent(owner, mode, async () => {
                counting = false;
                return 'ok';
            }), 'ok');
            assert.equal(sessionFinds, 1, `mode=${mode} queried vigil.client_sessions ${sessionFinds} times`);
        };
        await checkModeOnce('resource');
        await checkModeOnce('open');

        await db.collection('contest.examControls').insertOne({ domainId, tid, uid: 18, paused: true, controlVersion: 1 });
        await assert.rejects(gate.withStudent(owner, 'open', async () => 'blocked'));
        await assert.rejects(gate.withStudent(owner, 'resource', async () => 'blocked'));
    } finally {
        await client.close();
        await mongo.stop();
    }
});
