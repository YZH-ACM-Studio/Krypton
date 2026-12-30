import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
    finishSnapshot, FinishJournal, parseFinishIntent, parseFinishRequest, parseMirror, sameIntent,
    type FinishHooks, type FinishRecord, type FinishStore, type FinishTarget,
} from '../src/model/exam-finish-intent';

const target = {
    operationId: 'op-v1-381589104a40', domainId: 'school', sessionId: 's1', tid: 'b'.repeat(24), machineId: 'm1',
    uid: 202, bindingEpoch: 3, controlVersion: 7,
};
const intent = {
    ...target, action: 'handIn', roundId: 'c'.repeat(24), roundNo: 2, mode: 'regular',
    answerRev: 'answers1', paperRev: 'paper1', editRev: 'changes1',
} as const;
const { operationId } = target;
const closure = { closedAt: '2026-10-23T09:00:00.000Z', closeReason: 'student_hand_in' } as const;
const result = { operationId, state: 'accepted', next: 'overview' } as const;
const accepted = { result, closure };
const pending = { operationId, state: 'pending' } as const;
const snapshot = finishSnapshot(intent, ['end1', 'canHandIn']);
const { revision } = snapshot;

function run() {
    let row: FinishRecord | null = null;
    const store: FinishStore = {
        async read(id) { return row?._id === id ? row : null; },
        async insert(value) {
            if (row) return false;
            row = structuredClone(value);
            return true;
        },
        async replace(id, previous, value) {
            if (!row || row._id !== id || row.version !== previous) return false;
            row = structuredClone(value);
            return true;
        },
    };
    const calls: string[] = [];
    let written = false;
    const port: FinishHooks = {
        async preview() { calls.push('preview'); return snapshot; },
        async commit() {
            calls.push('write');
            written = true;
            return accepted;
        },
        async recover() { calls.push('recover'); return written ? accepted : null; },
        async mirror(request) {
            calls.push(request.phase);
            if (request.phase !== 'settle') return { result: pending, disposition: 'pending' };
            const response = request.result;
            return { result: response, disposition: response.state === 'accepted' ? 'continue' : 'rejected' };
        },
    };
    return { port, calls, journal: new FinishJournal(store), row: () => row, store };
}

describe('one explicit exam finish operation', () => {
    it('requires the exact binding, round and revision fields for every retry and service read', () => {
        assert.deepEqual(parseFinishIntent(intent), intent);
        const leave = { ...target, action: 'leave' };
        assert.deepEqual(parseFinishIntent(leave), leave);
        for (const bad of [
            { ...leave, roundId: undefined }, { ...intent, mode: null }, { ...intent, roundNo: 0 },
            { ...intent, controlVersion: 1.5 }, { ...intent, uid: true }, { ...intent, bindingEpoch: 0 },
            { ...intent, operationId: ' ' }, { ...intent, editRev: 'A'.repeat(129) }, { ...intent, body: 'text' },
            { ...intent, machineId: undefined }, { ...intent, action: 'end' },
        ]) assert.throws(() => parseFinishIntent(bad));
        const req = { phase: 'confirm', operationId, revision, attempt: 0, editRev: 'changes1', bindingEpoch: 3, sessionTag: 'd'.repeat(64) };
        assert.deepEqual(parseFinishRequest(req), req);
        for (const delta of [
            { uid: 20 }, { controlVersion: 99 }, { attempt: 2 }, { sessionId: 'other' },
            { phase: 'fence' }, { bindingEpoch: -1 }, { editRev: '' }, { phase: 'status' },
        ]) assert.throws(() => parseFinishRequest({ ...req, ...delta }));
        assert.ok(sameIntent(intent, Object.fromEntries(Object.entries(intent).reverse())));
        for (const change of [{ uid: 1 }, { sessionId: 's2' }, { bindingEpoch: 4 }, { editRev: 'changes2' }]) {
            assert.ok(!sameIntent(intent, { ...intent, ...change }));
        }
        assert.throws(() => parseMirror({ result, disposition: 'ended' }, operationId));
        assert.throws(() => parseMirror({ result: { ...result, operationId: 'old' }, disposition: 'continue' }, operationId));
        assert.deepEqual(parseMirror({ result, disposition: 'continue' }, operationId), { result, disposition: 'continue' });
    });

    it('coalesces three simultaneous confirmations including a lost response after the formal write', async () => {
        const { port, calls, journal } = run();
        const commit = port.commit;
        port.commit = async (request) => {
            await commit(request);
            throw new Error('after the formal CAS');
        };
        const values = await Promise.all([0, 1, 2].map(() => journal.confirm(target, revision, 0, port)));
        assert.ok(values.some((v) => v.state === 'accepted'));
        assert.ok(values.every((v) => ['pending', 'accepted'].includes(v.state)));
        assert.deepEqual(await journal.status(target, revision, port), result);
        assert.deepEqual(await journal.confirm(target, revision, 0, port), result);
        assert.deepEqual(await journal.lookup(intent, port.recover), accepted);
        assert.equal((await journal.lookup({ ...intent, roundNo: 3 }, port.recover)).result.state, 'unknown');
        assert.equal(calls.filter((c) => c === 'write').length, 1);
        assert.equal(calls.filter((c) => c === 'settle').length, 1);
        assert.equal(calls.filter((c) => c === 'recover').length, 1);
        for (const key of ['uid', 'sessionId', 'domainId', 'bindingEpoch', 'tid', 'machineId'] as const) {
            const mismatch: FinishTarget = { ...target, [key]: 'wrong' };
            await assert.rejects(journal.status(mismatch, revision, port));
        }
    });

    it('distinguishes unknown from explicitly fenced non-delivery and blocks a late original', async () => {
        const { journal, port, calls } = run();
        assert.equal((await journal.status(target, revision, port)).state, 'unknown');
        assert.equal((await journal.confirm(target, revision, 1, port)).state, 'unknown');
        assert.equal((await journal.fence(target, revision, port)).state, 'notDelivered');
        assert.equal((await journal.confirm(target, revision, 0, port)).state, 'notDelivered');
        assert.ok(!calls.includes('begin'));
        assert.deepEqual(await journal.confirm(target, revision, 1, port), result);
        assert.deepEqual(await journal.confirm(target, revision, 1, port), result);
        assert.equal(calls.filter((c) => c === 'write').length, 1);
    });

    it('rejects all changes before an allowed retry, including paper, control and edit changes', async () => {
        for (const changed of [
            { roundId: 'new' }, { answerRev: 'new' }, { paperRev: 'new' }, { editRev: 'new' }, { controlVersion: 9 },
            { roundNo: 3 }, { mode: 'supplement' as const }, { bindingEpoch: 4 }, { uid: 102 }, {},
        ]) {
            const { journal, port, calls } = run();
            await journal.fence(target, revision, port);
            port.preview = async () => finishSnapshot({ ...intent, ...changed }, Object.keys(changed).length ? ['end1', 'canHandIn'] : ['end2']);
            assert.equal((await journal.confirm(target, revision, 1, port)).state, 'rejected');
            assert.ok(!calls.includes('write'));
            assert.equal((await journal.confirm(target, revision, 0, port)).state, 'rejected');
        }
    });

    it('persists an interrupted S begin as a rejection and never repeats a write while a result is unknown', async () => {
        const env = run();
        env.port.mirror = async () => { throw new Error('ack lost'); };
        const unresolved = await env.journal.confirm(target, revision, 0, env.port);
        assert.ok(['pending', 'rejected'].includes(unresolved.state));
        assert.equal((await env.journal.lookup(intent, env.port.recover)).result.state, 'rejected');
        assert.ok(!env.calls.includes('write'));
        const { journal, port, calls } = run();
        const mirror = port.mirror;
        port.mirror = async (request) => {
            if (request.phase === 'settle') throw new Error('response lost');
            return mirror(request);
        };
        assert.equal((await journal.confirm(target, revision, 0, port)).state, 'pending');
        assert.deepEqual(await journal.lookup(intent, port.recover), accepted);
        port.mirror = mirror;
        assert.deepEqual(await journal.status(target, revision, port), result);
        assert.equal(calls.filter((c) => c === 'write').length, 1);
    });

    it('recovers a durable pending record after restart using only a matching formal closure', async () => {
        const { journal, port, row, calls } = run();
        const commit = port.commit;
        const recover = port.recover;
        port.commit = async (current) => {
            await commit(current);
            throw new Error('interrupted');
        };
        port.recover = async () => { throw new Error('storage unavailable'); };
        await assert.rejects(journal.confirm(target, revision, 0, port), /storage unavailable/);
        assert.equal(row()?.status, 'pending');
        port.recover = recover;
        assert.deepEqual(await journal.lookup(intent, port.recover), accepted);
        assert.equal(calls.filter((c) => c === 'write').length, 1);
        assert.deepEqual(await journal.status(target, revision, port), result);
    });
});
