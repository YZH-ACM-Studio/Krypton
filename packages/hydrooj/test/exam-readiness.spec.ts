import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { ValidationError } from '../src/error';
import { type VigilCheck, type VigilSitting, type VigilFact } from '@hydrooj/common';
import {
    admissionFor, approveChecks, decideReadiness, readReadinessFrame, withReadiness, requireReady, readinessForStudent,
    type ReadinessContext, type ReadinessInput,
} from '../src/model/exam-readiness';

const now = Date.parse('2026-12-29T20:00:00.000Z');
const when = (offset: number) => new Date(now + offset).toISOString();
const target: VigilSitting = { domainId: 'school', eventId: 'a'.repeat(24), tid: 'b'.repeat(24), uid: 42, machineId: 'lab1', sessionId: 's1', bindingRev: 1, bindingEpoch: 1 };
const fact = (item: VigilCheck, passed = true): VigilFact => ({
    item, state: passed ? 'passed' : 'failed', measuredAt: when(-500), validUntil: when(30000), sourceRev: 3,
});
const frame = {
    schema: 1 as const, target, bootId: 'boot1', processId: 'gui1', policyRev: 3, sequence: 12,
    observedAt: when(-100), validUntil: when(5000), items: [fact('cameraFrame'), fact('recording')],
};
const base: ReadinessInput = {
    target, frame, policy: { revision: 3, required: ['cameraFrame', 'recording'] },
    admission: null, approvals: [], controlVersion: 2, intent: { roundId: null, roundNo: 1 }, now,
};
const active = { roundId: 'r1', roundNo: 1 };
const confirmed = admissionFor(base, active);
const failure = [fact('cameraFrame', false), fact('recording', false)];

it('limits failures to three of 500 machines and keeps warnings non-blocking by default', () => {
    let blocked = 0;
    for (let i = 1; i <= 500; i++) {
        const sitting = { ...target, uid: i, machineId: `m-${i}` };
        const input = { ...base, target: sitting, frame: { ...frame, target: sitting, items: i <= 3 ? failure : frame.items } };
        const decision = decideReadiness(input);
        if (!decision.mayOpen) blocked++;
        const warn = decideReadiness({ ...input, policy: { revision: 3, required: [] } });
        assert.equal(warn.mayOpen, true);
        assert.equal(warn.warnings.includes('cameraFrame'), i <= 3);
    }
    assert.equal(blocked, 3);
});

it('requires exact target, unexpired policy and unique items before use', () => {
    assert.deepEqual(readReadinessFrame(frame, target, 3), frame);
    for (const changed of [{ target: { ...target, uid: 17 } }, { target: { ...target, bindingRev: 2 } },
        { policyRev: 4 }, { items: [frame.items[0], frame.items[0]] }, { observedAt: 'yesterday' }, { sequence: 0 }]) {
        assert.throws(() => readReadinessFrame({ ...frame, ...changed }, target, 3));
    }
    for (const changed of [
        { validUntil: when(0) }, { observedAt: when(1000) }, { bootId: null }, { policyRev: 4 },
        { target: { ...target, sessionId: 'prior' } }, { items: [{ ...frame.items[0], validUntil: when(0) }, frame.items[1]] },
    ]) assert.equal(decideReadiness({ ...base, frame: { ...frame, ...changed } }).mayOpen, false);
});

it('a GUI restart, reload or stream interruption preserves this round; an OS reboot or switch rechecks it', () => {
    for (const [patch, action, allowed] of [
        [{}, 'reconnect', true], [{ processId: 'gui2' }, 'restartGui', true], [{ bootId: 'boot2' }, 'reboot', false],
        [{ bootId: null }, 'reboot', false],
    ] as const) {
        const status = decideReadiness({ ...base, intent: active, admission: confirmed, frame: { ...frame, ...patch, items: failure } });
        assert.equal(status.action, action);
        assert.equal(status.mayResume, allowed);
        assert.equal(status.warnings.includes('recording'), allowed);
    }
    const retake = decideReadiness({ ...base, admission: confirmed, intent: { roundId: null, roundNo: 2 }, frame: { ...frame, items: failure } });
    assert.equal(retake.mayOpen, false);
    const replacement = { ...target, machineId: 'spare', sessionId: 's2' };
    const switched = decideReadiness({ ...base, target: replacement, admission: confirmed, intent: active });
    assert.equal(switched.action, 'switch');
    assert.equal(switched.mayResume, false);
});

it('binds exceptions to exact checks, round, seat, and policy; preserves the actual failure and independent hard stops', () => {
    const failed = { ...base, frame: { ...frame, items: failure } };
    const request = { actorUid: 8, items: ['cameraFrame' as const], reason: '现场已核对摄像头', confirmed: true, operationId: 'allow-1' };
    for (const patch of [{ confirmed: false }, { actorUid: 0 }, { reason: ' ' }, { items: ['cameraFrame', 'cameraFrame'] as VigilCheck[] }]) {
        assert.throws(() => approveChecks(failed, { ...request, ...patch }));
    }
    const exception = approveChecks(failed, request);
    const allowed = { ...failed, approvals: [exception] };
    assert.deepEqual(decideReadiness(allowed).blocking, ['recording']);
    const all = { ...failed, approvals: [exception, approveChecks(failed, { ...request, operationId: 'allow-2', items: ['recording'] })] };
    assert.equal(decideReadiness(all).mayOpen, true);
    for (const stop of ['paused', 'network', 'deadline', 'feedback', 'identity'] as const) {
        assert.equal(decideReadiness({ ...all, hardStop: stop }).mayOpen, false);
    }
    const admitted = admissionFor(all, active);
    const reboot = { ...all, frame: { ...frame, bootId: 'boot2', items: failure }, intent: active, admission: admitted };
    assert.equal(decideReadiness(reboot).mayResume, true);
    for (const changed of [{ machineId: 'other' }, { uid: 10 }, { bindingRev: 4 }, { bindingEpoch: 3 }]) {
        const sitting = { ...target, ...changed };
        assert.equal(decideReadiness({ ...reboot, target: sitting, frame: { ...reboot.frame, target: sitting } }).mayResume, false);
    }
    assert.equal(decideReadiness({ ...reboot, intent: { roundId: 'r2', roundNo: 2 } }).mayResume, false);
    assert.equal(decideReadiness({ ...reboot, policy: { ...base.policy, revision: 4 } }).mayResume, false);
});

it('checks the final local state inside the participant boundary and isolates concurrent requests', async () => {
    const good = { ...base, now: Date.now(), frame: { ...frame, observedAt: new Date(Date.now() - 1).toISOString(),
        validUntil: new Date(Date.now() + 60000).toISOString(), items: frame.items.map((f) => ({ ...f,
            measuredAt: new Date(Date.now() - 1000).toISOString(), validUntil: new Date(Date.now() + 60000).toISOString(),
        })) } };
    const context: ReadinessContext = { current: good, revalidate: async () => false, remember: async () => assert.fail() };
    await Promise.all([
        withReadiness(context, async () => {
            assert.ok(readinessForStudent(target.domainId, target.tid, target.uid, base.intent, 2)?.mayOpen);
            await assert.rejects(requireReady(target.domainId, target.tid, target.uid, base.intent, 2), (error) => error instanceof ValidationError && error.params[0] === 'target_changed');
        }),
        withReadiness(null, async () => {
            assert.equal(readinessForStudent(target.domainId, target.tid, target.uid, base.intent, 2), null);
        }),
    ]);
});

it('parses a second confirmation for the authenticated actor, never taking identity or extra keys from the form', () => {
    const { parseApproval } = require('../src/model/exam-readiness') as typeof import('../src/model/exam-readiness');
    const input = { target, intent: base.intent, operationId: 'manual-1', confirmed: true, items: ['recording'], reason: ' 本机人工核实 ',
        policyRev: 3, controlVersion: 2 };
    assert.deepEqual(parseApproval(input, 7), { ...input, actorUid: 7, reason: '本机人工核实' });
    for (const patch of [{ actorUid: 9 }, { confirmed: false }, { reason: ' ' }, { operationId: 3 }, { policyRev: 0 },
        { controlVersion: -1 }, { items: [] }, { items: ['networkLock'] }, { intent: { roundId: '', roundNo: 1 } }]) {
        assert.throws(() => parseApproval({ ...input, ...patch }, 7), ValidationError);
    }
});
