import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { parseVigilTask, resolveVigilLayers, validateVigilLayer, type VigilLayer } from '@hydrooj/common';
import { ReadinessRepository, assertVigilMediaChange } from '../src/model/exam-readiness-store';
import { preflightSources, preflightSteps, RuntimeRepository, type RuntimeSnapshot, type RuntimeCall } from '../src/model/vigil-runtime-settings';

it('keeps each layer sparse, restores inherited values and shows the original 1s interval', () => {
    const layers: VigilLayer[] = [
        { scope: 'eventMachine', key: 'm1', values: { jpegQuality: 55 } },
        { scope: 'room', key: 'r', values: { uploadKiBps: 256 } },
        { scope: 'platform', values: { jpegQuality: 70, screenshotSec: 45 } },
        { scope: 'eventRoom', key: 'r', values: { 'screen.fps': 10 } },
        { scope: 'machine', key: 'm1', values: { jpegQuality: 65 } },
        { scope: 'event', values: { uploadKiBps: 384, 'screen.fps': 12 } },
    ];
    const project = (machineId: string, n = 0) => resolveVigilLayers(layers.slice(n), { machineId, roomId: 'r' }, 1000, true);
    const one = project('m1');
    assert.equal(one.requested.jpegQuality, 55);
    assert.equal(one.source.jpegQuality, 'eventMachine');
    assert.equal(one.source.screenshotSec, 'legacyEvent');
    assert.equal(one.requested.screenshotSec, 1);
    assert.deepEqual(one.denied, ['screenshotSec:out_of_range:5:600']);
    assert.equal(one.requested.uploadKiBps, 384);
    assert.equal(one.requested['screen.fps'], 10);
    assert.equal(project('m2').requested.jpegQuality, 70);
    assert.equal(project('m1', 1).requested.jpegQuality, 65);
    const protectedDefaults = resolveVigilLayers([{
        scope: 'platform', values: {}, protection: { enter: 85, release: 65, sampleSec: 5, stableSec: 25 },
        bounds: { screenshotSec: { min: 5, max: 90 }, uploadKiBps: { min: 300, max: 512 } },
    }], { machineId: 'm2', roomId: 'r' }, 60000, true);
    assert.deepEqual(protectedDefaults.denied, ['screenshotSec:protection_out_of_range', 'uploadKiBps:protection_out_of_range']);
    const repaired = resolveVigilLayers([...layers.slice(0, -1), { scope: 'event', values: { screenshotSec: 6 } }],
        { machineId: 'm1', roomId: 'r' }, 1000, true);
    assert.deepEqual(repaired.denied, []);
    assert.throws(() => validateVigilLayer({ scope: 'event', values: { stop: 1 } }));
    assert.throws(() => validateVigilLayer({ scope: 'event', values: { 'screen.width': 301 } }));
    assert.throws(() => validateVigilLayer({ scope: 'machine', values: {} }));
    assert.throws(() => validateVigilLayer({ scope: 'event', values: {}, bounds: {} }));
    assert.throws(() => validateVigilLayer({ scope: 'platform', values: {}, bounds: { jpegQuality: { min: 80, max: 79 } } }));
    assert.throws(() => validateVigilLayer({ scope: 'platform', values: {}, protection: { enter: 65, release: 90, sampleSec: 1, stableSec: 5 } }));
});

it('binds self-checks, approvals, persistent profiles and rollout commits to the current actor, activity and machines', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seat = (i: number) => ({
            machineId: `m${i}`, seatId: `seat${i}`, bindingRev: 1, roomId: 'r', label: `教室 ${i}`,
            sitting: { domainId, eventId, tid, uid: i, machineId: `m${i}`, bindingRev: 1, bindingEpoch: 1, sessionId: `s${i}` },
        });
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: true, live: true,
            legacyMs: 60000, seats: [seat(1), seat(2)], policy: { revision: 2, required: ['cameraFrame'] },
            rights: { prepare: true, adjust: true, infrastructure: false, system: false },
        };
        const calls: { path: RuntimeCall; data: Record<string, unknown> }[] = [];
        const repo = new RuntimeRepository(client.db('runtime'), async (domain, event, actor) => {
            assert.equal(domain, domainId);
            assert.equal(event, eventId);
            assert.ok(actor === 4 || actor === 8);
            return structuredClone(current);
        }, async (path, data) => {
            calls.push({ path, data });
            const { operationId, policyRev } = data;
            if (path === 'settings/current') {
                return {
                    target: current.seats[0].sitting, requested: { jpegQuality: 45 }, source: { jpegQuality: 'machine' },
                    actual: { jpegQuality: 55 }, desiredRevision: 6, actualRevision: 5, state: 'applying',
                    denied: [], restart: [], trace: 'private',
                };
            }
            if (path === 'preflight/submit') {
                return { operationId, policyRev, cancelled: false, expiresAt: data.expiresAt,
                    seats: current.seats.map(({ machineId, bindingRev, seatId }, i) => ({
                        machineId, bindingRev, seatId, state: 'finished', items: { cameraFrame: {
                            item: 'cameraFrame', state: i ? 'passed' : 'failed', reason: i ? undefined : 'camera_no_frame',
                        } },
                    })) };
            }
            const scope = calls.find((entry) => entry.data.operationId === operationId && entry.path === 'settings/preview')!.data;
            const requiresRestart = JSON.stringify(scope.layers).includes('screen.fps');
            return {
                operationId, policyRev: scope.policyRev, revision: path === 'settings/preview' ? 1 : 2,
                state: path === 'settings/preview' ? 'preview' : data.action === 'cancel' ? 'cancelled' : 'confirmed',
                previewUntil: new Date(Date.now() + 60000).toISOString(), expiresAt: scope.expiresAt, batch: 0,
                machines: current.seats.filter((candidate) => Array.isArray(scope.targets)
                    && scope.targets.some((v) => v.machineId === candidate.machineId)).map(({ sitting }) => ({
                    target: sitting, requested: { jpegQuality: 55 }, source: { jpegQuality: 'eventMachine' }, actual: { jpegQuality: 60 },
                    denied: sitting?.machineId === 'm2' ? ['stream:unsupported_capability'] : [], restart: requiresRestart ? ['screen'] : [], lastVerified: {}, state: 'pending', batch: 0,
                })),
            };
        });
        await repo.indexes();
        const view = () => repo.read(domainId, eventId, 4);
        const action = async (body: Record<string, unknown>) => repo.run(domainId, eventId, 4, {
            reason: '考试前检查', version: (await view()).version, ...body,
        });
        const selected = { machineId: 'm1', expectedSessionId: 's1', bindingEpoch: 1 };
        const readDevice = () => action({ action: 'effective', ...selected });
        const effective = await readDevice();
        assert.equal(effective.machines.length, 1);
        assert.equal(effective.machines[0].actual.jpegQuality, 55);
        assert.equal(effective.machines[0].actualRevision, 5);
        assert.ok(!JSON.stringify(effective).includes('private'));
        assert.deepEqual(calls[0], { path: 'settings/current', data: { target: seat(1).sitting } });
        await assert.rejects(action({ action: 'effective', ...selected, bindingEpoch: 2 }));
        await assert.rejects(action({ action: 'effective', ...selected, expectedSessionId: 's2' }));
        await assert.rejects(action({ action: 'effective', ...selected, machineId: 'm2', expectedSessionId: 's2' }));
        current.rights.adjust = false;
        await assert.rejects(readDevice());
        assert.deepEqual(calls.map((c) => c.path), ['settings/current', 'settings/current']);
        calls.length = 0;
        current.rights.adjust = true;
        const check = await action({ action: 'check' });
        const order = calls.at(-1)!.data;
        assert.equal(check.seats[0].items.cameraFrame.state, 'failed');
        assert.equal(check.seats[1].items.cameraFrame.state, 'passed');
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, ['m1', 'm2']);
        const first = current.seats[0];
        const { machineId, bindingRev } = first;
        assert.ok(parseVigilTask({
            taskId: order.operationId, steps: order.steps, policyRev: 2, revision: 1, expiresAt: order.expiresAt,
            target: { machineId, bindingRev, domainId, eventId },
        }, Date.now()));
        current.seats[0].bindingRev++;
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, ['m2']);
        current.seats[0].bindingRev--;
        current.rights.prepare = false;
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, []);
        await assert.rejects(action({ action: 'check', machineId }));
        const permanent = { scope: 'machine', key: machineId, values: { jpegQuality: 60 } };
        const plan = (layer: unknown) => action({ action: 'preview', layer });
        const confirm = (operationId: string, confirmRestart = false) => action({ action: 'confirm', operationId, revision: 1, confirmRestart });
        await assert.rejects(plan(permanent));
        current.rights.infrastructure = true;
        await assert.rejects(plan({ scope: 'room', key: 'unrelated', values: {} }));
        await assert.rejects(plan({ scope: 'platform', values: {} }));
        const stored = await plan(permanent);
        assert.equal(calls.length, 1);
        assert.equal((await view()).layers.length, 0);
        await confirm(stored.operationId);
        assert.equal((await view()).layers[0].values.jpegQuality, 60);
        current.rights.infrastructure = false;
        const temp = { scope: 'eventMachine', key: machineId, values: { jpegQuality: 55, 'screen.fps': 5 } };
        const candidate = await plan(temp);
        assert.equal((await view()).settingsId, candidate.operationId);
        assert.equal((await repo.read(domainId, eventId, 8)).settingsId, undefined);
        await client.db('runtime').collection<{ _id: string }>('vigil.runtimeOperations').updateOne(
            { _id: candidate.operationId }, { $set: { 'edit.previewUntil': Date.now() - 1 } },
        );
        assert.equal((await view()).settingsId, undefined);
        await assert.rejects(confirm(candidate.operationId, true));
        assert.equal(calls.at(-1)?.path, 'settings/preview');
        await assert.rejects(confirm(candidate.operationId));
        assert.equal(calls.length, 2);
        await action({ action: 'cancel', operationId: candidate.operationId, revision: 1 });
        assert.equal((await view()).layers.length, 1);
        await assert.rejects(confirm(candidate.operationId, true));
        const next = await plan(temp);
        current.rights.adjust = false;
        await assert.rejects(confirm(next.operationId, true));
        current.rights.adjust = true;
        current.seats[0].sitting = { ...seat(1).sitting, sessionId: 'other' };
        await assert.rejects(confirm(next.operationId, true));
        current.seats[0] = seat(1);
        const approved = await plan(temp);
        const proof = { policyRev: calls.at(-1)!.data.policyRev, operationId: approved.operationId, tid, eventId, domainId,
            actorUid: 4, targets: [current.seats[0].sitting] };
        assert.deepEqual((await repo.authorize('settings', proof)).allowed, []);
        await assert.rejects(confirm(approved.operationId));
        await confirm(approved.operationId, true);
        assert.equal((await repo.read(domainId, eventId, 8)).settingsId, approved.operationId);
        assert.deepEqual((await repo.authorize('settings', proof)).allowed, ['m1']);
        assert.deepEqual((await repo.authorize('settings', { ...proof, targets: [seat(2).sitting] })).allowed, []);
        const beforePilot = await repo.baseline(current.seats[0].sitting!, 4);
        assert.equal(JSON.stringify(beforePilot).includes('screen.fps'), false);
        assert.equal((await view()).layers.length, 1);
        const verified = { ...proof, targets: [seat(1).sitting] };
        assert.equal((await repo.promote({ ...verified, targets: [seat(2).sitting] })).saved, false);
        current.rights.adjust = false;
        assert.equal((await repo.promote(verified)).saved, false);
        current.rights.adjust = true;
        assert.equal((await repo.promote(verified)).saved, true);
        assert.equal((await repo.promote(verified)).saved, true);
        assert.equal((await view()).layers.length, 2);
        assert.ok(JSON.stringify(await repo.baseline(current.seats[0].sitting!, 4)).includes('screen.fps'));
        const mixed = await plan({ scope: 'event', values: { 'screen.fps': 12 } });
        assert.equal(mixed.machines.length, 2);
        await assert.rejects(confirm(mixed.operationId, true));
        const partial = await action({ action: 'previewEligible', operationId: mixed.operationId });
        assert.equal(partial.limited, true);
        assert.deepEqual(partial.machines.map((m) => m.machineId), ['m1']);
        assert.equal(calls.at(-1)!.data.publishProfile, false);
        await assert.rejects(confirm(partial.operationId));
        await confirm(partial.operationId, true);
        const restricted = { ...proof, policyRev: 1, operationId: partial.operationId };
        assert.deepEqual((await repo.authorize('settings', restricted)).allowed, ['m1']);
        assert.deepEqual((await repo.authorize('settings', { ...restricted, targets: [seat(2).sitting] })).allowed, []);
        assert.equal((await repo.promote(restricted)).saved, false);
        assert.equal((await view()).layers.length, 2);
        const clear = await plan({ scope: 'eventMachine', key: machineId, values: {} });
        current.rights.system = true;
        const limit = await plan({ scope: 'platform', values: {}, bounds: { jpegQuality: { min: 60, max: 90 } } });
        await confirm(limit.operationId);
        await assert.rejects(confirm(clear.operationId, true));
        assert.deepEqual((await repo.authorize('settings', proof)).allowed, []);
        current.rights.adjust = false;
        current.rights.system = false;
        await assert.rejects(view());
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('blocks disabling required recordings, permits archives and rebinds policy after an intentional contest change', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('reverse');
        const eventId = new ObjectId();
        const schoolId = new ObjectId();
        const tid = new ObjectId();
        const domainId = 'lab';
        const events = db.collection('exam.events');
        await events.insertOne({ _id: eventId, domainId, type: 'krypton', schoolId, lifecycle: 'scheduled', contestId: tid });
        const gates = new ReadinessRepository(db, async () => null, async () => null, async () => assert.fail('no supplement'));
        const input = { domainId, eventId, tid, schoolId, actorUid: 4, expectedRevision: 0, required: ['recording' as const] };
        await gates.policy(input);
        const media = { vigilEnabled: true, liveEnabled: true, recordEnabled: true };
        await assertVigilMediaChange(db, domainId, tid, media);
        await assertVigilMediaChange(db, domainId, tid, { vigilEnabled: true, recordEnabled: true });
        await assert.rejects(assertVigilMediaChange(db, domainId, tid, { ...media, liveEnabled: false }));
        await assert.rejects(assertVigilMediaChange(db, domainId, tid, { ...media, recordEnabled: false }));
        await events.updateOne({ _id: eventId }, { $set: { lifecycle: 'archived' } });
        await assertVigilMediaChange(db, domainId, tid, { ...media, liveEnabled: false });
        const next = new ObjectId();
        await events.updateOne({ _id: eventId }, { $set: { lifecycle: 'draft', contestId: next } });
        const swapped = await gates.policy({ ...input, tid: next, required: [] });
        assert.ok(swapped.revision > 1);
        await assert.rejects(gates.policy({ ...input, tid: next }));
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('isolates per-machine and per-room overrides from unrelated seats while platform changes still invalidate all seats', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seat = (i: number, roomId = `r${i}`) => ({
            machineId: `m${i}`, seatId: `seat${i}`, bindingRev: 1, roomId, label: `教室 ${i}`,
            sitting: { domainId, eventId, tid, uid: i, machineId: `m${i}`, bindingRev: 1, bindingEpoch: 1, sessionId: `s${i}` },
        });
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: true, live: true,
            legacyMs: 60000, seats: [seat(1, 'roomA'), seat(2, 'roomB')], policy: { revision: 2, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: false, system: true },
        };
        const calls: { path: RuntimeCall; data: Record<string, unknown> }[] = [];
        const repo = new RuntimeRepository(client.db('runtime_isolated'), async () => structuredClone(current), async (path, data) => {
            calls.push({ path, data });
            const { operationId } = data;
            const scope = calls.find((entry) => entry.data.operationId === operationId && entry.path === 'settings/preview')!.data;
            return {
                operationId, policyRev: scope.policyRev, revision: path === 'settings/preview' ? 1 : 2,
                state: path === 'settings/preview' ? 'preview' : 'confirmed',
                previewUntil: new Date(Date.now() + 60000).toISOString(), expiresAt: scope.expiresAt, batch: 0,
                machines: current.seats.filter((candidate) => Array.isArray(scope.targets)
                    && scope.targets.some((v) => v.machineId === candidate.machineId)).map(({ sitting }) => ({
                    target: sitting, requested: { jpegQuality: 55 }, source: { jpegQuality: 'eventMachine' }, actual: { jpegQuality: 60 },
                    denied: [], restart: [], lastVerified: {}, state: 'pending', batch: 0,
                })),
            };
        });
        await repo.indexes();
        const act = async (body: Record<string, unknown>) => repo.run(domainId, eventId, 4, {
            reason: '分机房隔离测试', version: (await repo.read(domainId, eventId, 4)).version, ...body,
        });
        const apply = async (layer: VigilLayer, save = true) => {
            const p = await act({ action: 'preview', layer });
            const req = calls.at(-1)!.data;
            await act({ action: 'confirm', operationId: p.operationId, revision: 1, confirmRestart: false });
            const matchingSittings = current.seats
                .filter((s) => layer.scope === 'event' || (layer.scope === 'eventRoom' && s.roomId === layer.key) || (layer.scope === 'eventMachine' && s.machineId === layer.key))
                .map((s) => s.sitting!);
            const proof = {
                policyRev: req.policyRev, operationId: p.operationId, tid, eventId, domainId, actorUid: 4, targets: matchingSittings,
            };
            if (save && layer.scope !== 'platform') assert.equal((await repo.promote(proof)).saved, true);
            return proof;
        };

        // (a) eventMachine(m2) does not invalidate promoted eventMachine(m1)
        const op1Proof = await apply({ scope: 'eventMachine', key: 'm1', values: { jpegQuality: 55 } });
        assert.deepEqual((await repo.authorize('settings', op1Proof)).allowed, ['m1']);
        await apply({ scope: 'eventMachine', key: 'm2', values: { jpegQuality: 50 } });
        assert.deepEqual((await repo.authorize('settings', op1Proof)).allowed, ['m1']);

        // (b) eventRoom(roomB) promote does not invalidate rolling eventRoom(roomA) authorize or promote
        const opAProof = await apply({ scope: 'eventRoom', key: 'roomA', values: { screenshotSec: 30 } }, false);
        await apply({ scope: 'eventRoom', key: 'roomB', values: { screenshotSec: 45 } });
        assert.deepEqual((await repo.authorize('settings', opAProof)).allowed, ['m1']);
        assert.equal((await repo.promote(opAProof)).saved, true);

        // (c) eventMachine(m1) invalidates m1 in event rollout opE, while m2 remains authorized
        const opEProof = await apply({ scope: 'event', values: { jpegQuality: 60 } });
        await apply({ scope: 'eventMachine', key: 'm1', values: { jpegQuality: 45 } });
        assert.deepEqual((await repo.authorize('settings', { ...opEProof, targets: [seat(2, 'roomB').sitting] })).allowed, ['m2']);
        assert.deepEqual((await repo.authorize('settings', { ...opEProof, targets: [seat(1, 'roomA').sitting] })).allowed, []);
        assert.deepEqual((await repo.authorize('settings', opEProof)).allowed, ['m2']);

        // (d) platform bounds change still invalidates all seats
        await apply({ scope: 'platform', values: {}, bounds: { jpegQuality: { min: 60, max: 90 } } });
        assert.deepEqual((await repo.authorize('settings', op1Proof)).allowed, []);
        assert.deepEqual((await repo.authorize('settings', { ...opEProof, targets: [seat(2, 'roomB').sitting] })).allowed, []);
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('allows resume with confirmRestart: false on a rolling restart rollout while still requiring it on confirm', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seat = (i: number) => ({
            machineId: `m${i}`, seatId: `seat${i}`, bindingRev: 1, roomId: 'r1', label: `教室 ${i}`,
            sitting: { domainId, eventId, tid, uid: i, machineId: `m${i}`, bindingRev: 1, bindingEpoch: 1, sessionId: `s${i}` },
        });
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: true, live: true,
            legacyMs: 60000, seats: [seat(1), seat(2)], policy: { revision: 2, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: false, system: false },
        };
        const calls: { path: RuntimeCall; data: Record<string, unknown> }[] = [];
        const repo = new RuntimeRepository(client.db('runtime_resume_restart'), async () => structuredClone(current), async (path, data) => {
            calls.push({ path, data });
            const { operationId } = data;
            const scope = calls.find((entry) => entry.data.operationId === operationId && entry.path === 'settings/preview')!.data;
            const revision = path === 'settings/preview' ? 1 : Number(data.revision) + 1;
            const state = path === 'settings/preview' ? 'preview' : data.action === 'resume' ? 'running' : 'confirmed';
            return {
                operationId, policyRev: scope.policyRev, revision, state,
                previewUntil: new Date(Date.now() + 60000).toISOString(), expiresAt: scope.expiresAt, batch: 0,
                machines: current.seats.map(({ sitting }, index) => ({
                    target: sitting, requested: { 'screen.fps': 10 }, source: { 'screen.fps': 'event' }, actual: { 'screen.fps': 15 },
                    denied: [], restart: index === 0 ? ['screen'] : [], lastVerified: {}, state: index === 0 ? 'verified' : 'pending', batch: 0,
                })),
            };
        });
        await repo.indexes();
        const act = async (body: Record<string, unknown>) => repo.run(domainId, eventId, 4, {
            reason: '分批继续', version: (await repo.read(domainId, eventId, 4)).version, ...body,
        });
        const preview = await act({ action: 'preview', layer: { scope: 'event', values: { 'screen.fps': 10 } } });
        await assert.rejects(act({ action: 'confirm', operationId: preview.operationId, revision: 1, confirmRestart: false }));
        await act({ action: 'confirm', operationId: preview.operationId, revision: 1, confirmRestart: true });
        const resumed = await act({ action: 'resume', operationId: preview.operationId, revision: 2, confirmRestart: false });
        assert.equal(resumed.state, 'running');
        assert.equal(calls.at(-1)?.path, 'settings/control');
        assert.equal(calls.at(-1)?.data.action, 'resume');
        assert.equal(calls.at(-1)?.data.confirmRestart, false);
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('versions only the self-check whose input changed', () => {
    const steps = preflightSteps();
    const same = preflightSources(steps);
    const changed = preflightSources(steps.map((s) => s.item === 'cameraFrame' ? { ...s, timeoutMs: 8000 } : s));
    assert.notEqual(same.cameraFrame, changed.cameraFrame);
    assert.equal(same.build, changed.build);
    assert.equal(same.microphone, changed.microphone);
    assert.ok(Object.values(same).every((v) => Number.isSafeInteger(v) && v > 0));
});
