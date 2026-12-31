import { AsyncLocalStorage } from 'node:async_hooks';
import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { parseVigilTask, resolveVigilLayers, validateVigilLayer, type VigilLayer } from '@hydrooj/common';
import { localizedErrorText, PermissionError, ValidationError } from '../src/error';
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

it('authorizes up to 1000 seats in one call, skips seat/profile lookups on pause/cancel, and scopes preflight machineIds (#100)', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seats = Array.from({ length: 500 }, (_, i) => ({
            machineId: `m${i + 1}`, seatId: `seat${i + 1}`, bindingRev: 1, roomId: 'r1', label: `教室 ${i + 1}`,
            sitting: { domainId, eventId, tid, uid: i + 1, machineId: `m${i + 1}`, bindingRev: 1, bindingEpoch: 1, sessionId: `s${i + 1}` },
        }));
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: false, live: true,
            legacyMs: 60000, seats, policy: { revision: 2, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: false, system: false },
        };
        const scopes: unknown[] = [];
        const db = client.db('runtime_scale_500');
        const profileColl = db.collection('vigil.runtimeProfiles');
        let profileQueries = 0;
        const origFind = profileColl.find.bind(profileColl);
        profileColl.find = ((...args: Parameters<typeof origFind>) => {
            profileQueries += 1;
            return origFind(...args);
        }) as typeof origFind;

        const expiresByOp = new Map<string, string>();
        const policyRevByOp = new Map<string, number>();
        let duringConfirmAllowed: number | null = null;
        const holder: { repo?: RuntimeRepository } = {};
        const repo = new RuntimeRepository(
            db,
            async (_d, _e, _u, _single, scope) => {
                scopes.push(scope ?? null);
                const s = structuredClone(current);
                if (scope?.skipSeats) s.seats = [];
                else if (scope?.machineIds) {
                    const allow = new Set(scope.machineIds);
                    s.seats = s.seats.filter((seat) => allow.has(seat.machineId));
                }
                return s;
            },
            async (path, data) => {
                const opId = String(data.operationId);
                if (typeof data.expiresAt === 'string') expiresByOp.set(opId, data.expiresAt);
                if (typeof data.policyRev === 'number') policyRevByOp.set(opId, data.policyRev);
                if (path === 'settings/control' && data.action === 'confirm') {
                    const authRes = await holder.repo!.authorize('settings', {
                        domainId, eventId, tid, operationId: opId, policyRev: 1, actorUid: 4,
                        action: 'confirm', targets: seats.map((s) => s.sitting),
                    });
                    duringConfirmAllowed = authRes.allowed.length;
                }
                return {
                    operationId: data.operationId, policyRev: policyRevByOp.get(opId) ?? 1, revision: data.action === 'confirm' ? 2 : 1,
                    state: data.action === 'confirm' ? 'confirmed' : path === 'preflight/submit' ? 'preflight' : 'preview',
                    cancelled: false,
                    previewUntil: new Date(Date.now() + 60000).toISOString(), expiresAt: expiresByOp.get(opId), batch: 0,
                    machines: current.seats.map(({ sitting }) => ({
                        target: sitting, requested: { jpegQuality: 65 }, source: { jpegQuality: 'event' }, actual: { jpegQuality: 75 },
                        denied: [], restart: [], lastVerified: {}, state: 'pending', batch: 0,
                    })),
                    seats: current.seats.map(({ machineId, seatId, bindingRev }) => ({ machineId, seatId, bindingRev, state: 'pending', items: {} })),
                };
            },
        );
        holder.repo = repo;
        await repo.indexes();
        const v = (await repo.read(domainId, eventId, 4)).version;
        const preview = await repo.run(domainId, eventId, 4, {
            action: 'preview', reason: '500机压测', version: v, layer: { scope: 'event', values: { jpegQuality: 65 } },
        });
        await repo.run(domainId, eventId, 4, {
            action: 'confirm', operationId: preview.operationId, revision: 1, confirmRestart: false, reason: '确认', version: v,
        });
        assert.equal(duringConfirmAllowed, 500);
        const res = await repo.authorize('settings', {
            domainId, eventId, tid, operationId: preview.operationId, policyRev: 1, actorUid: 4,
            action: 'apply', targets: seats.map((s) => s.sitting),
        });
        assert.equal(res.allowed.length, 500);

        profileQueries = 0;
        scopes.length = 0;
        const pauseRes = await repo.authorize('settings', {
            domainId, eventId, tid, operationId: preview.operationId, policyRev: 1, actorUid: 4,
            action: 'pause', targets: [seats[0].sitting],
        });
        assert.deepEqual(pauseRes.allowed, ['m1']);
        assert.equal(profileQueries, 0);
        assert.deepEqual(scopes[0], { skipSeats: true });

        // Preflight authorize passes machineIds subset and skips profiles
        const pre = await repo.run(domainId, eventId, 4, {
            action: 'check', reason: '自检', version: (await repo.read(domainId, eventId, 4)).version,
        });
        const preChunk = seats.slice(0, 64).map(({ machineId, seatId, bindingRev }) => ({ machineId, seatId, bindingRev }));
        profileQueries = 0;
        scopes.length = 0;
        const opDoc = await db.collection<{ _id: string; expiresAt: Date }>('vigil.runtimeOperations').findOne({ _id: pre.operationId });
        const preAuth = await repo.authorize('preflight', {
            domainId, eventId, operationId: pre.operationId, actorUid: 4, reason: '自检', policyRev: 2,
            expiresAt: opDoc!.expiresAt.toISOString(),
            targets: preChunk, steps: preflightSteps(), force: false, sourceVersions: preflightSources(preflightSteps()),
        });
        assert.equal(preAuth.allowed.length, 64);
        assert.equal(profileQueries, 0);
        assert.deepEqual(scopes[0], { machineIds: preChunk.map((t) => t.machineId) });

        // > 1000 still rejected
        const over = Array.from({ length: 1001 }, (_, i) => ({
            ...seats[0].sitting, machineId: `m${i + 1}`,
        }));
        await assert.rejects(repo.authorize('settings', {
            domainId, eventId, tid, operationId: preview.operationId, policyRev: 1, actorUid: 4, targets: over,
        }));
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('validates permanent layers against both record=false and record=true constraints (#31)', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: false, live: true,
            legacyMs: 60000, seats: [], policy: { revision: 1, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: true, system: true },
        };
        const repo = new RuntimeRepository(client.db('runtime_permanent_dual'), async () => structuredClone(current), async () => {
            throw new Error('unexpected remote call');
        });
        await repo.indexes();
        const readV = async () => (await repo.read(domainId, eventId, 4)).version;

        // (A) From non-recording exam, platform camera.maxKbps=1500 fails record=true cap (1000)
        const p1 = await repo.run(domainId, eventId, 4, {
            action: 'preview', reason: '全局高码率', version: await readV(),
            layer: { scope: 'platform', values: { screenshotSec: 45, 'camera.maxKbps': 1500 } },
        });
        assert.ok(p1.machines[0].denied.includes('camera.maxKbps:out_of_range:128:1000'));
        await assert.rejects(repo.run(domainId, eventId, 4, {
            action: 'confirm', operationId: p1.operationId, revision: 1, confirmRestart: false, reason: '确认', version: await readV(),
        }));

        // (B) From recording exam, narrowing platform bounds.camera.maxKbps={min:128,max:1000} without explicit value breaks record=false default (2000)
        current.record = true;
        const p2 = await repo.run(domainId, eventId, 4, {
            action: 'preview', reason: '限制码率上限', version: await readV(),
            layer: { scope: 'platform', values: {}, bounds: { 'camera.maxKbps': { min: 128, max: 1000 } } },
        });
        assert.ok(p2.machines[0].denied.includes('camera.maxKbps:out_of_range:128:1000'));
        const p3 = await repo.run(domainId, eventId, 4, {
            action: 'preview', reason: '限制码率并设默认值', version: await readV(),
            layer: { scope: 'platform', values: { 'camera.maxKbps': 1000 }, bounds: { 'camera.maxKbps': { min: 128, max: 1000 } } },
        });
        assert.deepEqual(p3.machines[0].denied, []);
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('allows resuming a paused rollout when unrelated seats change after pause while still validating eventRev (#77)', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seat = (i: number, occupied: boolean) => ({
            machineId: `m${i}`, seatId: `seat${i}`, bindingRev: 1, roomId: 'r1', label: `教室 ${i}`,
            ...(occupied ? {
                sitting: { domainId, eventId, tid, uid: i, machineId: `m${i}`, bindingRev: 1, bindingEpoch: 1, sessionId: `s${i}` },
            } : {}),
        });
        const current: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: true, live: true,
            legacyMs: 60000, seats: [seat(1, true), seat(2, true), seat(3, false)], policy: { revision: 2, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: false, system: false },
        };
        const expiresByOp = new Map<string, string>();
        const policyRevByOp = new Map<string, number>();
        const repo = new RuntimeRepository(client.db('runtime_resume_stale_view_version'), async () => structuredClone(current), async (path, data) => {
            const opId = String(data.operationId);
            if (typeof data.expiresAt === 'string') expiresByOp.set(opId, data.expiresAt);
            if (typeof data.policyRev === 'number') policyRevByOp.set(opId, data.policyRev);
            const revision = path === 'settings/preview' ? 1 : Number(data.revision) + 1;
            const state = path === 'settings/preview' ? 'preview' : data.action === 'pause' ? 'paused' : data.action === 'resume' ? 'running' : 'confirmed';
            return {
                operationId: data.operationId, policyRev: policyRevByOp.get(opId) ?? 1, revision, state,
                previewUntil: new Date(Date.now() + 60000).toISOString(), expiresAt: expiresByOp.get(opId), batch: 0,
                machines: [seat(1, true), seat(2, true)].map(({ sitting }) => ({
                    target: sitting, requested: { jpegQuality: 60 }, source: { jpegQuality: 'event' }, actual: { jpegQuality: 75 },
                    denied: [], restart: [], lastVerified: {}, state: 'pending', batch: 0,
                })),
            };
        });
        await repo.indexes();
        const staleVersion = (await repo.read(domainId, eventId, 4)).version;
        const preview = await repo.run(domainId, eventId, 4, {
            action: 'preview', reason: '分批调整', version: staleVersion, layer: { scope: 'event', values: { jpegQuality: 60 } },
        });
        await repo.run(domainId, eventId, 4, {
            action: 'confirm', operationId: preview.operationId, revision: 1, confirmRestart: false, reason: '确认', version: staleVersion,
        });
        await repo.run(domainId, eventId, 4, {
            action: 'pause', operationId: preview.operationId, revision: 2, confirmRestart: false, reason: '暂停', version: staleVersion,
        });
        // An unrelated unoccupied seat logs in, changing view.version from staleVersion
        current.seats[2] = seat(3, true);
        const newVersion = (await repo.read(domainId, eventId, 4)).version;
        assert.notEqual(newVersion, staleVersion);

        const resumed = await repo.run(domainId, eventId, 4, {
            action: 'resume', operationId: preview.operationId, revision: 3, confirmRestart: false, reason: '继续分批', version: staleVersion,
        });
        assert.equal(resumed.state, 'running');

        // Mutating eventRev still rejects resume via this.current(..., false)
        current.eventRev = 2;
        await assert.rejects(repo.run(domainId, eventId, 4, {
            action: 'resume', operationId: preview.operationId, revision: 4, confirmRestart: false, reason: '继续', version: staleVersion,
        }));
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('enforces assignedRooms, listedTargets, active client sessions and active classrooms in live scopedPreflightSeats (#W2-F3)', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    const Module = require('node:module') as {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const handlerPath = require.resolve('../src/handler/vigil-runtime-settings.ts');
    const originalLoad = Module._load;
    try {
        const db = client.db('runtime_scoped_preflight');
        const domainId = 'lab';
        const eventId = new ObjectId();
        const tid = new ObjectId();
        const schoolId = new ObjectId();
        const roomA = new ObjectId();
        const roomB = new ObjectId();
        const roomC = new ObjectId();
        const seat1 = new ObjectId();
        const seat2 = new ObjectId();
        const seat3 = new ObjectId();
        const targetRefId = new ObjectId();
        const futureStart = new Date(Date.now() + 60000);
        const futureEnd = new Date(Date.now() + 600000);

        await db.collection('exam.classrooms').insertMany([
            { _id: roomA, domainId, schoolId, name: '机房A', status: 'active' },
            { _id: roomB, domainId, schoolId, name: '机房B', status: 'active' },
            { _id: roomC, domainId, schoolId, name: '机房C', status: 'active' },
        ]);
        await db.collection('exam.endpointSeatBindings').insertMany([
            { _id: seat1, domainId, schoolId, classroomId: roomA, endpointId: 'm1', sourceSeatId: '01', revision: 1, status: 'active' },
            { _id: seat2, domainId, schoolId, classroomId: roomB, endpointId: 'm2', sourceSeatId: '02', revision: 1, status: 'active' },
            { _id: seat3, domainId, schoolId, classroomId: roomC, endpointId: 'm3', sourceSeatId: '03', revision: 1, status: 'active' },
        ]);

        const assignmentId = new ObjectId();
        let publishedRooms: ObjectId[] = [roomA, roomB];
        let targetEndpointIds: string[] = [];

        class StubHandler {}
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return {
                        Context: class {},
                        Handler: StubHandler,
                        OplogModel: { log: async () => undefined },
                        PermissionError,
                        ValidationError,
                        requireServiceToken: () => undefined,
                        UserModel: { getById: async () => ({ _id: 4, isVirtual: false, hasPriv: () => true }) },
                    };
                }
                if (request === '../service/db') return { __esModule: true, default: db };
                if (request === '../lib/teach-permissions') {
                    return { resolveTeachCapabilitiesForContestDoc: async () => ({ canAdjustClientPerformance: true }) };
                }
                if (request === '../model/contest') {
                    return {
                        get: async () => ({
                            domainId, docId: tid, vigilEnabled: true, liveEnabled: true, recordEnabled: true, screenshotIntervalMs: 60000,
                        }),
                    };
                }
                if (request === '../model/contest-team-gate') {
                    return { withContestTeamBoundary: async (_d: string, _t: ObjectId, w: () => Promise<unknown>) => w() };
                }
                if (request === '../model/exam-classroom') {
                    return { examClassroomColl: db.collection('exam.classrooms') };
                }
                if (request === '../model/exam-event') {
                    return {
                        examEventService: {
                            get: async () => ({
                                _id: eventId, domainId, schoolId, contestId: tid, ownerUid: 4,
                                type: 'krypton', lifecycle: 'scheduled', startAt: futureStart, endAt: futureEnd, revision: 1,
                            }),
                        },
                    };
                }
                if (request === '../model/exam-event-access') {
                    return { assertCanManageExamEvent: async () => undefined, isExamInfrastructureAdmin: () => false };
                }
                if (request === '../model/exam-network-config') {
                    return {
                        examEventNetworkConfigColl: db.collection('exam.eventNetworkConfigs'),
                        loadExamTargetRevisionByFrozenRef: async () => ({ endpointIds: [...targetEndpointIds] }),
                    };
                }
                if (request === '../model/exam-seat-assignment') {
                    return {
                        examSeatAssignmentService: {
                            getPublication: async () => (publishedRooms.length
                                ? { assignment: { assignmentId, revision: 1, fingerprint: 'fp' } }
                                : null),
                            getRevision: async () => ({
                                _id: assignmentId,
                                schoolId,
                                fingerprint: 'fp',
                                classrooms: publishedRooms.map((classroomId) => ({ classroomId })),
                            }),
                        },
                        isExamSeatAssignmentV2: () => true,
                    };
                }
                if (request === './exam-readiness') {
                    return {
                        readiness: {
                            readPolicy: async () => ({ revision: 2, required: [] }),
                            policy: async () => ({ revision: 2, required: [] }),
                        },
                    };
                }
                if (request === './vigil-integration') return { resolveRuntimeStudentWindow: async () => null };
                if (request === '../service/vigil-bridge') {
                    return { VigilHttpError: class extends Error {}, runtimeOnVigil: async () => ({}) };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        delete require.cache[handlerPath];
        const loadedHandler = require(handlerPath) as typeof import('../src/handler/vigil-runtime-settings');
        const liveSnapshot = loadedHandler.runtimeSnapshot;

        // Provide matching assignmentId in getRevision without keeping closure mutable twice
        const calls: Array<Record<string, unknown>> = [];
        const repo = new RuntimeRepository(db, liveSnapshot, async (_path, data) => {
            calls.push(data);
            return {
                operationId: data.operationId,
                policyRev: data.policyRev,
                cancelled: false,
                expiresAt: data.expiresAt,
                seats: (data.targets as Array<{ machineId: string; seatId: string; bindingRev: number }>).map((target) => ({
                    ...target,
                    state: 'pending',
                    items: {},
                })),
            };
        });
        await repo.indexes();

        const domainIdStr = domainId;
        const eventIdStr = eventId.toHexString();
        const tidStr = tid.toHexString();

        // Sanity check: issue preflight while roomA and roomB are both assigned
        const v0 = (await repo.read(domainIdStr, eventIdStr, 4)).version;
        await repo.run(domainIdStr, eventIdStr, 4, { action: 'check', reason: '分室自检', version: v0 });
        const order = calls.at(-1)!;
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, ['m1', 'm2']);

        // 1. Republish seat assignment removing roomA (event.revision and m1 binding unchanged)
        publishedRooms = [roomB];
        const snapRemoved = await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1'] });
        assert.deepEqual(snapRemoved?.seats, []);
        assert.deepEqual((await repo.authorize('preflight', {
            ...order,
            targets: [{ machineId: 'm1', seatId: seat1.toHexString(), bindingRev: 1 }],
        })).allowed, []);
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, ['m2']);

        // 2. Deactivate roomA while published: m1 excluded cleanly without failing healthy m2
        publishedRooms = [roomA, roomB];
        await db.collection('exam.classrooms').updateOne({ _id: roomA }, { $set: { status: 'disabled' } });
        const snapDeactivated = await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1', 'm2'] });
        assert.deepEqual(snapDeactivated?.seats.map((s) => s.machineId), ['m2']);
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, ['m2']);

        // 3a. Empty rooms, targets and sessions returns [] without Mongo $or error
        publishedRooms = [];
        const snapEmpty = await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1', 'm2'] });
        assert.deepEqual(snapEmpty?.seats, []);
        assert.deepEqual((await repo.authorize('preflight', order)).allowed, []);

        // 3b. Explicit listedTargets(event) authorizes m3 in active roomC with classroom · seat label
        targetEndpointIds = ['m3'];
        await db.collection('exam.eventNetworkConfigs').insertOne({
            domainId, eventId, revision: 1, target: { id: targetRefId, revision: 1, fingerprint: 'fp' },
        });
        const snapListed = await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m3'] });
        assert.deepEqual(snapListed?.seats, [{
            machineId: 'm3',
            roomId: roomC.toHexString(),
            seatId: seat3.toHexString(),
            label: '机房C · 03',
            bindingRev: 1,
        }]);
        const v1 = (await repo.read(domainIdStr, eventIdStr, 4)).version;
        await repo.run(domainIdStr, eventIdStr, 4, { action: 'check', machineId: 'm3', reason: '目标设备自检', version: v1 });
        const orderM3 = calls.at(-1)!;
        assert.deepEqual((await repo.authorize('preflight', orderM3)).allowed, ['m3']);

        // 3c. Active vigil.client_sessions authorizes m1 once roomA is active again; expired session does not
        targetEndpointIds = [];
        await db.collection('exam.eventNetworkConfigs').deleteMany({});
        await db.collection('exam.classrooms').updateOne({ _id: roomA }, { $set: { status: 'active' } });
        await db.collection('vigil.client_sessions').insertOne({
            domainId, contestId: tid, uid: 101, machineId: 'm1', vigilSessionId: 'ses-m1',
            bindingRevision: 1, bindingEpoch: 1, active: true, expiresAt: futureEnd,
        });
        const snapSession = await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1'] });
        assert.equal(snapSession?.seats.length, 1);
        assert.equal(snapSession?.seats[0].machineId, 'm1');
        assert.equal(snapSession?.seats[0].label, '机房A · 01');
        assert.deepEqual((await repo.authorize('preflight', {
            ...order,
            targets: [{ machineId: 'm1', seatId: seat1.toHexString(), bindingRev: 1 }],
        })).allowed, ['m1']);

        // Conflicting active client sessions for the same machine fail closed
        await db.collection('vigil.client_sessions').insertOne({
            domainId, contestId: tid, uid: 102, machineId: 'm1', vigilSessionId: 'ses-m1-conflict',
            bindingRevision: 1, bindingEpoch: 2, active: true, expiresAt: futureEnd,
        });
        await assert.rejects(liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1'] }));

        // Expired client session does not authorize
        await db.collection('vigil.client_sessions').deleteMany({});
        await db.collection('vigil.client_sessions').insertOne({
            domainId, contestId: tid, uid: 101, machineId: 'm1', vigilSessionId: 'ses-m1',
            bindingRevision: 1, bindingEpoch: 1, active: true, expiresAt: new Date(Date.now() - 1000),
        });
        assert.deepEqual((await liveSnapshot(domainIdStr, eventIdStr, 4, undefined, { machineIds: ['m1'] }))?.seats, []);

        assert.ok(tidStr);
    } finally {
        Module._load = originalLoad;
        delete require.cache[handlerPath];
        await client.close();
        await mongo.stop();
    }
});

it('maps 409 verification_pending to distinct rollout guidance from target_changed (#53/#69)', async () => {
    const Module = require('node:module') as {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const handlerPath = require.resolve('../src/handler/vigil-runtime-settings.ts');
    const originalLoad = Module._load;
    const eventId = new ObjectId();

    class FakeVigilHttpError extends Error {
        constructor(
            readonly status: number,
            readonly detailReason: string,
            readonly detail = detailReason,
        ) {
            super(`Vigil HTTP ${status}: ${detailReason}`);
        }
    }

    let nextError: FakeVigilHttpError | null = null;
    class StubHandler {
        domain = { _id: 'system' };
        user = { _id: 4 };
        request: { params: Record<string, string>; body: Record<string, unknown> } = { params: {}, body: {} };
        response: { body: unknown } = { body: undefined };
    }

    Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        if (parent?.filename === handlerPath) {
            if (request === 'hydrooj') {
                return {
                    Context: class {},
                    Handler: StubHandler,
                    OplogModel: { log: async () => undefined },
                    PermissionError,
                    ValidationError,
                    requireServiceToken: () => undefined,
                    UserModel: { getById: async () => ({ _id: 4, isVirtual: false, hasPriv: () => true }) },
                    localizedErrorText: (strings: TemplateStringsArray, ...values: unknown[]) =>
                        String.raw({ raw: strings }, ...values),
                };
            }
            if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
            if (request === '../model/vigil-runtime-settings') {
                return {
                    RuntimeRepository: class {
                        async read() { return {}; }

                        async run() {
                            if (nextError) throw nextError;
                            return {};
                        }

                        async authorize() { return {}; }

                        async promote() { return {}; }

                        async indexes() { return undefined; }
                    },
                };
            }
            if (request === '../service/vigil-bridge') {
                return { VigilHttpError: FakeVigilHttpError, runtimeOnVigil: async () => ({}) };
            }
            if (request === '../error') {
                return { ValidationError, localizedErrorText };
            }
            if (request.startsWith('../') || request.startsWith('./')) return {};
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[handlerPath];
        const { VigilRuntimeHandler } = require(handlerPath) as typeof import('../src/handler/vigil-runtime-settings');
        const handler = new VigilRuntimeHandler(undefined as never, undefined as never);
        (handler as unknown as { request: { params: Record<string, string>; body: Record<string, unknown> } }).request = {
            params: { eventId: eventId.toHexString() },
            body: { action: 'resume', operationId: 'op-1', revision: 3 },
        };

        nextError = new FakeVigilHttpError(409, 'verification_pending');
        const pendingErr = await (handler.post() as Promise<unknown>).then(() => null, (e: unknown) => e);
        assert.ok(pendingErr instanceof ValidationError);
        const pendingText = String((pendingErr as { params?: unknown[] }).params?.[2] ?? pendingErr.message);
        assert.match(pendingText, /结束后续批次/);
        assert.doesNotMatch(pendingText, /设备、授权或任务状态已变化/);

        nextError = new FakeVigilHttpError(409, 'target_changed');
        const targetErr = await (handler.post() as Promise<unknown>).then(() => null, (e: unknown) => e);
        assert.ok(targetErr instanceof ValidationError);
        const targetText = String((targetErr as { params?: unknown[] }).params?.[2] ?? targetErr.message);
        assert.match(targetText, /设备、授权或任务状态已变化/);
    } finally {
        Module._load = originalLoad;
        delete require.cache[handlerPath];
    }
});

it('prevents split-brain profile writes when local confirm or remote promote races with cancel under non-reentrant boundary (#CR3-O3-02)', async () => {
    const mongo = await MongoMemoryServer.create();
    const client = await MongoClient.connect(mongo.getUri());
    try {
        const db = client.db('race_guard');
        const profilesColl = db.collection<{ _id: string; operationId: string }>('vigil.runtimeProfiles');
        const opsColl = db.collection<{ _id: string; phase: string }>('vigil.runtimeOperations');
        const domainId = 'lab';
        const eventId = new ObjectId().toHexString();
        const tid = new ObjectId().toHexString();
        const seat = {
            machineId: 'm1', seatId: 'seat1', bindingRev: 1, roomId: 'r1', label: '教室 1',
            sitting: { domainId, eventId, tid, uid: 1, machineId: 'm1', bindingRev: 1, bindingEpoch: 1, sessionId: 's1' },
        };
        const snapshot: RuntimeSnapshot = {
            domainId, eventId, tid, eventRev: 1, schoolId: 'school', endsAt: Date.now() + 600000, record: true, live: true,
            legacyMs: 60000, seats: [seat], policy: { revision: 2, required: [] },
            rights: { prepare: true, adjust: true, infrastructure: true, system: true },
        };

        const tails = new Map<string, Promise<void>>();
        const active = new AsyncLocalStorage<Set<string>>();
        let onBoundaryRelease: (() => Promise<void>) | null = null;
        const nonReentrantBoundary = async <T>(d: string, e: string, work: () => Promise<T>): Promise<T> => {
            const key = `${d}\0${e}`;
            const owned = active.getStore();
            if (owned?.has(key)) throw new Error(`reentrant_boundary:${key}`);
            const prev = tails.get(key) ?? Promise.resolve();
            let release!: () => void;
            tails.set(key, new Promise<void>((r) => { release = r; }));
            await prev;
            const next = new Set(owned);
            next.add(key);
            let result!: T;
            try {
                result = await active.run(next, work);
            } finally {
                release();
            }
            const hook = onBoundaryRelease;
            if (hook) {
                onBoundaryRelease = null;
                await hook();
            }
            return result;
        };

        const calls: { path: RuntimeCall; data: Record<string, unknown> }[] = [];
        let onSnapshot: (() => Promise<void>) | null = null;
        const repo = new RuntimeRepository(
            db,
            async () => {
                const hook = onSnapshot;
                if (hook) {
                    onSnapshot = null;
                    await hook();
                }
                return structuredClone(snapshot);
            },
            async (path, data) => {
                calls.push({ path, data });
                const preview = calls.find((entry) => entry.path === 'settings/preview' && entry.data.operationId === data.operationId)?.data;
                return {
                    operationId: data.operationId,
                    policyRev: preview?.policyRev ?? 1,
                    revision: path === 'settings/preview' ? 1 : 2,
                    state: path === 'settings/preview' ? 'preview' : data.action === 'cancel' ? 'cancelled' : 'confirmed',
                    previewUntil: new Date(Date.now() + 60000).toISOString(),
                    expiresAt: preview?.expiresAt ?? new Date(Date.now() + 60000).toISOString(),
                    batch: 0,
                    machines: [{
                        target: seat.sitting, requested: { jpegQuality: 55 }, source: { jpegQuality: 'eventMachine' }, actual: { jpegQuality: 60 },
                        denied: [], restart: [], lastVerified: {}, state: 'pending', batch: 0,
                    }],
                };
            },
            undefined,
            nonReentrantBoundary,
        );
        await repo.indexes();
        const act = async (body: Record<string, unknown>) => repo.run(domainId, eventId, 4, {
            reason: '并发取消竞争测试', version: (await repo.read(domainId, eventId, 4)).version, ...body,
        });

        // 1a) !op.remote confirm from 'preview': must NOT release boundary between 'confirming' and commit()
        const localPreview = await act({ action: 'preview', layer: { scope: 'platform', values: { jpegQuality: 65 } } });
        let cancelOutcome: PromiseSettledResult<unknown> | null = null;
        onBoundaryRelease = async () => {
            [cancelOutcome] = await Promise.allSettled([
                act({ action: 'cancel', operationId: localPreview.operationId, revision: 1 }),
            ]);
        };
        const confirmOutcome = await act({ action: 'confirm', operationId: localPreview.operationId, revision: 1, confirmRestart: false })
            .then((value) => ({ status: 'fulfilled' as const, value }), (reason) => ({ status: 'rejected' as const, reason }));
        assert.ok(cancelOutcome, 'expected cancel to run after first boundary release');
        const op1a = await opsColl.findOne({ _id: localPreview.operationId });
        const profilesAfter1a = await profilesColl.find({}).toArray();
        // No split-brain: confirm committed atomically and cancel was rejected
        assert.equal(confirmOutcome.status, 'fulfilled');
        assert.equal(cancelOutcome.status, 'rejected');
        assert.equal(op1a?.phase, 'active');
        assert.equal(profilesAfter1a.length, 1);

        // Reset profile so later checks isolate writes to zero
        await profilesColl.deleteMany({});

        // 1b) !op.remote op already in 'confirming' (e.g. crash-retry) raced by cancel before commit() writes profiles
        const retryPreview = await act({ action: 'preview', layer: { scope: 'platform', values: { jpegQuality: 70 } } });
        await opsColl.updateOne({ _id: retryPreview.operationId }, { $set: { phase: 'confirming' } });
        const unguardedRepo = new RuntimeRepository(
            db,
            async () => {
                const hook = onSnapshot;
                if (hook) {
                    onSnapshot = null;
                    await hook();
                }
                return structuredClone(snapshot);
            },
            async () => ({}),
        );
        const retryVersion = (await unguardedRepo.read(domainId, eventId, 4)).version;
        let snapshotCalls = 0;
        onSnapshot = async () => {
            snapshotCalls += 1;
            if (snapshotCalls === 1) {
                // Skip initial manage() read; arm for commit boundary reload
                onSnapshot = async () => {
                    await act({ action: 'cancel', operationId: retryPreview.operationId, revision: 1 });
                };
            }
        };
        await assert.rejects(
            unguardedRepo.run(domainId, eventId, 4, {
                action: 'confirm', operationId: retryPreview.operationId, revision: 1, confirmRestart: false, reason: '重试', version: retryVersion,
            }),
            (err: unknown) => err instanceof ValidationError,
        );
        assert.equal((await opsColl.findOne({ _id: retryPreview.operationId }))?.phase, 'cancelled');
        assert.equal(await profilesColl.countDocuments(), 0);

        // 2) op.remote promote vs cancel race + non-reentrant boundary compatibility (mirrors VerifiedSettings.post)
        const remotePreview = await act({ action: 'preview', layer: { scope: 'eventMachine', key: 'm1', values: { jpegQuality: 55 } } });
        const previewReq = calls.find((c) => c.path === 'settings/preview' && c.data.operationId === remotePreview.operationId)!.data;
        await act({ action: 'confirm', operationId: remotePreview.operationId, revision: 1, confirmRestart: false });
        const proof = {
            policyRev: previewReq.policyRev, operationId: remotePreview.operationId, tid, eventId, domainId, actorUid: 4, targets: [seat.sitting],
        };
        onSnapshot = async () => {
            await act({ action: 'cancel', operationId: remotePreview.operationId, revision: 1 });
        };
        const racedPromote = await repo.promote(proof);
        assert.equal(racedPromote.saved, false);
        assert.equal((await opsColl.findOne({ _id: remotePreview.operationId }))?.phase, 'cancelled');
        assert.equal(await profilesColl.countDocuments(), 0);

        // Also verify non-raced promote runs cleanly inside nonReentrantBoundary without self-deadlock (mirrors VerifiedSettings.post)
        const happyPreview = await act({ action: 'preview', layer: { scope: 'eventMachine', key: 'm1', values: { jpegQuality: 58 } } });
        const happyReq = calls.find((c) => c.path === 'settings/preview' && c.data.operationId === happyPreview.operationId)!.data;
        await act({ action: 'confirm', operationId: happyPreview.operationId, revision: 1, confirmRestart: false });
        const happyPromote = await nonReentrantBoundary(domainId, eventId, () => repo.promote({
            policyRev: happyReq.policyRev, operationId: happyPreview.operationId, tid, eventId, domainId, actorUid: 4, targets: [seat.sitting],
        }));
        assert.equal(happyPromote.saved, true);
        assert.equal(await profilesColl.countDocuments(), 1);
    } finally {
        await client.close();
        await mongo.stop();
    }
});
