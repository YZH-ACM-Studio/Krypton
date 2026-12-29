import { deepStrictEqual, equal, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
    assertVigilTarget, parseVigilAction, parseVigilFact, parseVigilFacts, parseVigilFinishResult, parseVigilNotice,
    parseVigilReceipt, parseVigilTask, supportsVigilAction,
} from '../index';

const sample = JSON.parse(readFileSync(join(__dirname, 'fixtures/vigil-runtime-v1.json'), 'utf8'));
const { manifest, variants, receipt, payload: { task, ref } } = sample;
const now = Date.parse(sample.now);

describe('Vigil runtime v1 cross-process fixtures', () => {
    it('accepts the client manifest in any order without mixing planes, versions or missing modules', () => {
        const facts = parseVigilFacts(manifest);
        deepStrictEqual(facts, parseVigilFacts(variants.reordered));
        equal(supportsVigilAction(facts, ref), true);
        equal(supportsVigilAction(parseVigilFacts(variants.missing), ref), false);
        for (const delta of [{ plane: 'gui' }, { version: 2 }, { action: 'flush_evidence' }]) {
            equal(supportsVigilAction(facts, { ...ref, ...delta }), false);
        }
        equal(supportsVigilAction(facts, { ...ref, capability: 'vigil.evidence', action: 'flush_evidence' }), false);
        const cap = manifest.capabilities[0];
        for (const capabilities of [[cap, cap], [{ ...cap, actions: ['a', 'a'] }], [{ ...cap, limits: { size: 1.5 } }],
            [{ ...cap, available: 1 }], [{ ...cap, actions: ['run_preflight', 'start_exam'] }]]) {
            throws(() => parseVigilFacts({ ...manifest, capabilities }));
        }
        throws(() => parseVigilFacts({ ...manifest, applied: { camera: -1 } }));
        throws(() => parseVigilFacts({ ...manifest, connectionGen: 0 }));
    });

    it('matches authenticated targets exactly and keeps acknowledgments distinct', () => {
        deepStrictEqual(parseVigilAction(ref, now), ref);
        assertVigilTarget(task.target, ref.target);
        throws(() => assertVigilTarget(task.target, variants.changed), /target_changed/);
        const sitting = { ...task.target, tid: 't', sessionId: 's', uid: 1, bindingEpoch: 3 };
        const gui = { ...ref, target: sitting, plane: 'gui', capability: 'vigil.notice', action: 'deliver_notice' };
        deepStrictEqual(parseVigilAction(gui, now), gui);
        throws(() => assertVigilTarget(sitting, { ...sitting, bindingEpoch: 4 }), /target_changed/);
        throws(() => assertVigilTarget(sitting, task.target), /target_changed/);
        throws(() => parseVigilAction({ ...gui, target: task.target }, now));
        for (const delta of [{ plane: 'gui' }, { version: 2 }, { action: 'open_exam' }, { revision: true },
            { target: { ...task.target, uid: 1 } }, { extra: 1 }, { deadlineAt: sample.now }]) {
            throws(() => parseVigilAction({ ...ref, ...delta }, now));
        }
        deepStrictEqual(parseVigilReceipt(receipt), receipt);
        for (const delta of [{ at: '2026-02-29T00:00:00.000Z' }, { stage: 'ok' }, { bindingEpoch: 0 },
            { actualRevision: true }, { reason: '' }]) throws(() => parseVigilReceipt({ ...receipt, ...delta }));
    });

    it('bounds task work and rejects loops, instructions outside the template and stale requests', () => {
        deepStrictEqual(parseVigilTask(task, now), task);
        throws(() => parseVigilTask(task, Date.parse(variants.expired)), /expired/);
        const [check, prompt, retry] = task.steps;
        for (const steps of [[], [check, check], [prompt], [retry], [check, { ...retry, attempts: 3 }],
            [{ ...check, kind: 'open' }], [{ ...check, item: 'recording' }], [{ ...check, timeoutMs: 0 }],
            [{ ...check, attempts: 2 }], [{ ...check, text: 'x' }], [{ ...check, next: 'cam' }],
            [check, { ...prompt, text: 'x'.repeat(513) }], [check, { ...retry, when: 'always' }],
            [check, ...Array.from({ length: 31 }, (_, i) => ({ ...prompt, id: `p${i}` }))],
            Array.from({ length: 33 }, () => check)]) throws(() => parseVigilTask({ ...task, steps }, now));
        throws(() => parseVigilTask(variants.conflict, now, task), /conflict/);
        deepStrictEqual(parseVigilTask(task, now, task), task);
    });

    it('limits the lifetime and reply options on notices', () => {
        const notice = { noticeId: 'n', tid: 't', kind: 'choice', message: '请确认', audience: 'all',
            options: [{ id: 'y', label: '已准备' }, { id: 'n', label: '需要帮助' }], includeLater: true, expiresAt: task.expiresAt };
        deepStrictEqual(parseVigilNotice(notice, now), notice);
        for (const delta of [{ kind: 'info' }, { audience: 'one' }, { expiresAt: undefined }, { expiresAt: sample.now },
            { options: [] }, { options: [notice.options[0], notice.options[0]] }, { includeLater: 'yes' }]) {
            throws(() => parseVigilNotice({ ...notice, ...delta }, now));
        }
        for (const kind of ['info', 'confirm']) {
            const single = { noticeId: 'n', tid: 't', kind, message: '注意', audience: 'one', includeLater: false };
            deepStrictEqual(parseVigilNotice(single, now), single);
        }
    });

    it('only a confirmed hand-in allows a navigation result', () => {
        const result = { operationId: 'op', state: 'accepted', next: 'overview' };
        deepStrictEqual(parseVigilFinishResult(result), result);
        for (const state of ['pending', 'notDelivered', 'unknown', 'rejected']) {
            throws(() => parseVigilFinishResult({ ...result, state }));
            equal(parseVigilFinishResult({ operationId: 'op', state }).state, state);
        }
        throws(() => parseVigilFinishResult({ operationId: 'op', state: 'accepted' }));
    });
});

it('keeps expired and unknown facts distinct from a current pass', () => {
    const fact = sample.fact;
    deepStrictEqual(parseVigilFact(fact), fact);
    for (const state of ['unknown', 'expired', 'waiting', 'failed']) {
        equal(parseVigilFact({ ...fact, state }).state, state);
    }
    for (const delta of [{ state: 'yes' }, { item: 'openExam' }, { sourceRev: 0 }, { validUntil: sample.now },
        { measuredAt: 'yesterday' }, { extra: false }]) throws(() => parseVigilFact({ ...fact, ...delta }));
});
