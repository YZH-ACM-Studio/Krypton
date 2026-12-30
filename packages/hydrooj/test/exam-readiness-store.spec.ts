import { strict as assert } from 'node:assert';
import Module from 'node:module';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, type VigilSitting } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { decideReadiness, readinessForStudent } from '../src/model/exam-readiness';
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
            sid: 'seat-7', bindingEpoch: 4, bindingRevision: 3, expiresAt: new Date(Date.now() + 100000) };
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
        const service = new ReadinessRepository(db, facts, async () => null, schedule,
            (rows) => Promise.all(rows.map((entry) => facts(entry.target, entry.policyRev))));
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
        const decision = await service.withStudent({ ...owner, sid: 'seat-7' }, 'status', async () => (
            readinessForStudent(domainId, String(tid), 7, admitted.intent, 0)
        ));
        assert.equal(decision?.action, 'reconnect');
        assert.deepEqual(decision?.excepted, ['cameraFrame', 'recording']);
        assert.equal(decision?.mayResume, true);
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

it('bounds live control poll reads by group, isolates moved seats and always rechecks direct opens', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    try {
        const db = client.db('poll_readiness');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const domainId = 'school';
        const owners = Array.from({ length: 64 }, (_, i) => ({ domainId, tid, uid: i + 1, sid: `sess${i}`, sessionId: `v${i}` }));
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertMany(owners.map(({ uid, sid, sessionId }) => ({
            domainId, uid, sid, contestId: tid, active: true, machineId: `m${uid}`, vigilSessionId: sessionId,
            bindingEpoch: 1, bindingRevision: 3, expiresAt: new Date(Date.now() + 60000),
        })));
        await db.collection('exam.endpointSeatBindings').insertMany(owners.map(({ uid }) => ({
            domainId, schoolId, endpointId: `m${uid}`, revision: uid === 2 ? 4 : 3, status: 'active',
        })));
        const polls: number[] = [];
        let single = 0;
        const frame = (target: VigilSitting, policyRev: number) => ({
            schema: 1, target, bootId: 'b1', processId: 'p1', policyRev, sequence: 1, observedAt: new Date().toISOString(),
            validUntil: new Date(Date.now() + 6000).toISOString(), items: [],
        });
        const service = new ReadinessRepository(db, async (target, rev) => {
            single++;
            return frame(target, rev);
        }, async () => null, async () => { throw new Error('unexpected schedule'); }, async (requests) => {
            polls.push(requests.length);
            return requests.map(({ target, policyRev }) => target.uid === 3 ? null : frame(target, policyRev));
        });
        await service.policy({ domainId, tid, eventId, schoolId, actorUid: 90, expectedRevision: 0, required: ['recording'] });
        const commands: string[] = [];
        client.on('commandStarted', ({ commandName }) => {
            if (['find', 'aggregate'].includes(commandName)) commands.push(commandName);
        });
        const results = await Promise.allSettled(owners.map((owner) => service.withStudent(owner, 'status', async () => (
            readinessForStudent(domainId, tid.toHexString(), owner.uid, { roundId: null, roundNo: 1 }, 0)?.blocking
        ))));
        assert.deepEqual(polls, [63]);
        assert.equal(single, 0);
        assert.ok(commands.length <= 8, `readiness database round trips: ${commands.length}`);
        assert.equal(results[1].status, 'rejected');
        assert.equal(results[2].status, 'rejected');
        for (const i of [0, 4, 63]) assert.deepEqual(results[i], { status: 'fulfilled', value: ['recording'] });
        await assert.rejects(service.withStudent(owners[0], 'open', async () => {}));
        assert.equal(single, 1);
        await db.collection('vigil.client_sessions').updateOne({ uid: 1 }, { $set: { active: false } });
        await assert.rejects(service.withStudent(owners[0], 'status', async () => {}));
        assert.deepEqual(polls, [63]);
    } finally {
        await client.close();
        await server.stop();
    }
});

it('enforces baseDeadlineAt as deadline hardStop without effectiveDeadlineAt in prepare and poll (T10A-01)', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri());
    try {
        const db = client.db('readiness_base_deadline');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const roundId = new ObjectId();
        const domainId = 'lab';
        const owner = { domainId, tid, uid: 7, sid: 'seat-8', sessionId: 'ses8' };
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertOne({
            domainId, uid: 7, contestId: tid, active: true, machineId: 'pc8', vigilSessionId: 'ses8',
            sid: 'seat-8', bindingEpoch: 4, bindingRevision: 3, expiresAt: new Date(Date.now() + 100000),
        });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'pc8', revision: 3, status: 'active' });
        await db.collection('contest.rounds').insertOne({
            _id: roundId, domainId, tid, participantKey: 'u:7', roundNo: 1, state: 'open',
            startedAt: new Date(Date.now() - 3700_000),
            baseDeadlineAt: new Date(Date.now() - 100_000),
        });
        await db.collection('contest.examControls').insertOne({
            domainId, tid, uid: 7, controlVersion: 1, paused: false,
            networkWait: { waiting: false },
            networkWindow: {
                clientConfirmed: false, switchPending: true, confirmedLockUntil: null,
                desiredHardEndAt: new Date(Date.now() + 60_000),
            },
        });
        const admissions = db.collection<{ _id: string; target: { machineId: string; [k: string]: unknown }; [k: string]: unknown }>('exam.readiness.admissions');
        await admissions.insertOne({
            _id: 'keep-pc7',
            domainId, tid, uid: 7,
            target: { domainId, eventId: eventId.toHexString(), tid: tid.toHexString(), uid: 7, machineId: 'pc7', sessionId: 'ses7', bindingRev: 3, bindingEpoch: 3 },
            intent: { roundId: roundId.toHexString(), roundNo: 1 },
            policyRev: 1, bootId: 'b1', processId: 'p1', approvals: [], updatedAt: new Date(),
        });
        const frame = (target: VigilSitting, policyRev: number) => ({
            schema: 1, target, bootId: 'b2', processId: 'p2', policyRev, sequence: 1,
            observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 10000).toISOString(), items: [],
        });
        const { settings } = createDraftConfig('exam');
        const service = new ReadinessRepository(
            db,
            async (target, rev) => frame(target, rev),
            async () => null,
            async () => ({ settings, endAt: new Date(Date.now() + 3600_000) }),
            async (rows) => rows.map(({ target, policyRev }) => frame(target, policyRev)),
        );
        await service.policy({ domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: [] });

        const scope = await service.prepare(owner);
        assert.ok(scope);
        assert.equal(scope.current.hardStop, 'deadline');
        assert.equal(decideReadiness(scope.current).mayResume, false);
        await service.admitResume(scope);
        assert.equal((await admissions.findOne({ _id: 'keep-pc7' }))?.target.machineId, 'pc7');

        const polled = await service.withStudent(owner, 'status', async () => (
            readinessForStudent(domainId, tid.toHexString(), 7, { roundId: roundId.toHexString(), roundNo: 1 }, 1)
        ));
        assert.equal(polled?.mayOpen, false);
        assert.equal(polled?.mayResume, false);
    } finally {
        await client.close();
        await server.stop();
    }
});

it('fails closed with ValidationError(target_changed) when ReadinessRepository.fetch receives HTTP 409 target_changed while tolerating 5xx (T10A-02)', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri());
    try {
        const db = client.db('readiness_409');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const domainId = 'lab';
        const owner = { domainId, tid, uid: 7, sid: 'seat-7', sessionId: 'ses7' };
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertOne({
            domainId, uid: 7, contestId: tid, active: true, machineId: 'pc7', vigilSessionId: 'ses7',
            sid: 'seat-7', bindingEpoch: 4, bindingRevision: 3, expiresAt: new Date(Date.now() + 100000),
        });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'pc7', revision: 3, status: 'active' });
        const { settings } = createDraftConfig('exam');
        class StubVigilHttpError extends Error {
            constructor(
                readonly status: number,
                readonly retryable: boolean,
                readonly detail?: string | null,
                readonly detailReason?: string | null,
            ) {
                super(`Vigil request failed with HTTP ${status}`);
                this.name = 'VigilHttpError';
            }
        }
        let nextError: Error = new StubVigilHttpError(409, false, 'target_changed', 'target_changed');
        const service = new ReadinessRepository(
            db,
            async () => { throw nextError; },
            async () => null,
            async () => ({ settings, endAt: new Date(Date.now() + 3600_000) }),
        );
        await service.policy({ domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: [] });

        await assert.rejects(
            service.prepare(owner),
            (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'target_changed',
        );

        nextError = new StubVigilHttpError(503, true, 'vigil_down', 'vigil_down');
        const degraded = await service.prepare(owner);
        assert.ok(degraded);
        assert.equal(degraded.current.frame, null);
    } finally {
        await client.close();
        await server.stop();
    }
});

it('does not re-run local() via requireReady outside write boundaries in withStudent(open|resource) while still rejecting unready students (T10-C-04)', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    try {
        const db = client.db('readiness_no_double_local');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const roundId = new ObjectId();
        const domainId = 'lab';
        const owner = { domainId, tid, uid: 7, sid: 'seat-7', sessionId: 'ses7' };
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertOne({
            domainId, uid: 7, contestId: tid, active: true, machineId: 'pc7', vigilSessionId: 'ses7',
            sid: 'seat-7', bindingEpoch: 4, bindingRevision: 3, expiresAt: new Date(Date.now() + 100000),
        });
        await db.collection('exam.endpointSeatBindings').insertOne({ domainId, schoolId, endpointId: 'pc7', revision: 3, status: 'active' });
        await db.collection('contest.rounds').insertOne({
            _id: roundId, domainId, tid, participantKey: 'u:7', roundNo: 1, state: 'open',
            startedAt: new Date(Date.now() - 10000), baseDeadlineAt: new Date(Date.now() + 600000),
        });
        const frame = (target: VigilSitting, policyRev: number) => ({
            schema: 1, target, bootId: 'b1', processId: 'p1', policyRev, sequence: 1,
            observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 10000).toISOString(), items: [],
        });
        const { settings } = createDraftConfig('exam');
        const service = new ReadinessRepository(
            db,
            async (target, rev) => frame(target, rev),
            async () => null,
            async () => ({ settings, endAt: new Date(Date.now() + 3600_000) }),
        );

        let sessionFinds = 0;
        let counting = false;
        client.on('commandStarted', ({ commandName, command }) => {
            if (counting && commandName === 'find' && command?.find === 'vigil.client_sessions') {
                sessionFinds += 1;
            }
        });

        // 1. Unmanaged contest (no policy)
        sessionFinds = 0;
        counting = true;
        await service.withStudent(owner, 'open', async () => { counting = false; });
        assert.equal(sessionFinds, 1);

        // 2. Managed contest (ready after policy + admission)
        await service.policy({ domainId, tid, eventId, schoolId, actorUid: 3, expectedRevision: 0, required: [] });
        const prepared = await service.prepare(owner);
        assert.ok(prepared);
        const { admissionFor } = require('../src/model/exam-readiness') as typeof import('../src/model/exam-readiness');
        await prepared.remember(admissionFor(prepared.current, { roundId: roundId.toHexString(), roundNo: 1 }));

        const checkModeOnce = async (mode: 'open' | 'resource') => {
            sessionFinds = 0;
            counting = true;
            await service.withStudent(owner, mode, async () => { counting = false; });
            assert.equal(sessionFinds, 1, `mode=${mode} queried vigil.client_sessions ${sessionFinds} times`);
        };
        await checkModeOnce('open');
        await checkModeOnce('resource');

        // 3. Managed contest unready student still rejects (spec lock exam-readiness-store.spec.ts:203)
        await db.collection('contest.examControls').insertOne({ domainId, tid, uid: 7, paused: true, controlVersion: 1 });
        await assert.rejects(service.withStudent(owner, 'open', async () => {}));
        await assert.rejects(service.withStudent(owner, 'resource', async () => {}));
    } finally {
        await client.close();
        await server.stop();
    }
});

it('batches document.status reads across a 64-student legacy contest readiness poll batch (T10-C-02)', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri(), { monitorCommands: true });
    try {
        const db = client.db('poll_legacy_batch');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const domainId = 'school';
        const owners = Array.from({ length: 64 }, (_, i) => ({ domainId, tid, uid: i + 1, sid: `sess${i}`, sessionId: `v${i}` }));
        await db.collection('exam.events').insertOne({ _id: eventId, schoolId, domainId, type: 'krypton', lifecycle: 'scheduled', contestId: tid, revision: 1 });
        await db.collection('vigil.client_sessions').insertMany(owners.map(({ uid, sid, sessionId }) => ({
            domainId, uid, sid, contestId: tid, active: true, machineId: `m${uid}`, vigilSessionId: sessionId,
            bindingEpoch: 1, bindingRevision: 3, expiresAt: new Date(Date.now() + 60000),
        })));
        await db.collection('exam.endpointSeatBindings').insertMany(owners.map(({ uid }) => ({
            domainId, schoolId, endpointId: `m${uid}`, revision: 3, status: 'active',
        })));
        await db.collection('document.status').insertMany(owners.map(({ uid }) => ({
            domainId, docType: 30, docId: tid, uid, attend: 1, startAt: new Date(Date.now() - 10000),
        })));

        // 1. Repository pollSnapshot exposes batch uids + statuses slot so legacy callback does <= 9 commands total
        const frame = (target: VigilSitting, policyRev: number) => ({
            schema: 1, target, bootId: 'b1', processId: 'p1', policyRev, sequence: 1, observedAt: new Date().toISOString(),
            validUntil: new Date(Date.now() + 6000).toISOString(), items: [],
        });
        const repo = new ReadinessRepository(
            db,
            async (target, rev) => frame(target, rev),
            async (domain, id, uid, reads) => {
                let row: { startAt?: Date } | null | undefined;
                if (reads?.uids?.length) {
                    reads.statuses ??= (async () => {
                        const rows = await db.collection<{ uid: number; startAt?: Date }>('document.status')
                            .find({ domainId: domain, docType: 30, docId: id, uid: { $in: reads.uids } })
                            .toArray();
                        return new Map(rows.map((r) => [r.uid, r]));
                    })();
                    row = (await reads.statuses).get(uid) as { startAt?: Date } | undefined;
                } else {
                    row = await db.collection<{ startAt?: Date }>('document.status').findOne({ domainId: domain, docType: 30, docId: id, uid });
                }
                return { roundId: row?.startAt ? `legacy.${row.startAt.getTime()}.0` : null, roundNo: 1 };
            },
            async () => { throw new Error('unexpected schedule'); },
            async (requests) => requests.map(({ target, policyRev }) => frame(target, policyRev)),
        );
        await repo.policy({ domainId, tid, eventId, schoolId, actorUid: 90, expectedRevision: 0, required: ['recording'] });

        const commands: string[] = [];
        client.on('commandStarted', ({ commandName }) => {
            if (['find', 'aggregate'].includes(commandName)) commands.push(commandName);
        });
        const pollResults = await Promise.all(owners.map((owner) => repo.withStudent(owner, 'status', async () => (
            readinessForStudent(domainId, tid.toHexString(), owner.uid, { roundId: `legacy.${Date.now()}.0`, roundNo: 1 }, 0)
        ))));
        assert.equal(pollResults.length, 64);
        assert.ok(commands.length <= 9, `expected <= 9 commands for 64 legacy students, got ${commands.length}`);

        // 2. Real handler/exam-readiness.ts `readiness` instance uses contest.getMultiStatus once instead of 64 contest.getStatus calls
        const loaded = Module as unknown as { _load: (id: string, parent: NodeModule, main: boolean) => unknown };
        const origLoad = loaded._load;
        const readinessHandlerPath = require.resolve('../src/handler/exam-readiness');
        const savedHandler = require.cache[readinessHandlerPath];
        let getCalls = 0;
        let getMultiStatusCalls = 0;
        let getStatusCalls = 0;
        const startAt = new Date(Date.now() - 10000);
        const statusDocs = owners.map(({ uid }) => ({ docId: tid, uid, attend: 1, startAt }));
        loaded._load = function inject(id: string, parent: NodeModule, main: boolean) {
            if (parent?.filename === readinessHandlerPath) {
                if (id === '../service/db') return { __esModule: true, default: db };
                if (id === '../service/server') return { Handler: class {} };
                if (id === '../lib/teach-access') return { assertTeachAccess: async () => ({ access: {} }) };
                if (id === '../lib/teach-route') return { teachDomainId: () => domainId, teachRouteId: () => tid, teachRouteType: () => 'exam' };
                if (id === '../service/vigil-bridge') {
                    return {
                        readinessOnVigil: async (target: VigilSitting, rev: number) => frame(target, rev),
                        readinessPollOnVigil: async (reqs: Array<{ target: VigilSitting; policyRev: number }>) => reqs.map((r) => frame(r.target, r.policyRev)),
                    };
                }
                if (id === '../model/contest') {
                    return {
                        get: async () => {
                            getCalls += 1;
                            return { _id: tid, docId: tid, domainId, rule: 'exam', endAt: new Date(Date.now() + 600000) };
                        },
                        getMultiStatus: (_d: string, query: { docId: ObjectId; uid: { $in: number[] } }) => {
                            getMultiStatusCalls += 1;
                            const wanted = new Set(query.uid.$in);
                            return { toArray: async () => statusDocs.filter((r) => wanted.has(r.uid)) };
                        },
                        getStatus: async (_d: string, _tid: ObjectId, uid: number) => {
                            getStatusCalls += 1;
                            return statusDocs.find((r) => r.uid === uid) ?? null;
                        },
                    };
                }
            }
            return origLoad.call(this, id, parent, main);
        };
        try {
            delete require.cache[readinessHandlerPath];
            const { readiness } = require(readinessHandlerPath) as typeof import('../src/handler/exam-readiness');
            const out = await Promise.all(owners.map((owner) => readiness.withStudent(owner, 'status', async () => (
                readinessForStudent(domainId, tid.toHexString(), owner.uid, { roundId: `legacy.${startAt.getTime()}.0`, roundNo: 1 }, 0)
            ))));
            assert.equal(out.length, 64);
            assert.equal(getCalls, 1);
            assert.equal(getMultiStatusCalls, 1);
            assert.equal(getStatusCalls, 0);
        } finally {
            loaded._load = origLoad;
            if (savedHandler) require.cache[readinessHandlerPath] = savedHandler;
            else delete require.cache[readinessHandlerPath];
        }
    } finally {
        await client.close();
        await server.stop();
    }
});
