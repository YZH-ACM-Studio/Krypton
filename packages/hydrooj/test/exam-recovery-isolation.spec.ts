import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { parseRecoveryRequest, type RecoveryScope } from '../src/lib/exam-recovery-contract';
import {
    readRecovery, writeRecovery, type RecoveryRow, type RecoveryStore, ensureRecoveryIndexes,
} from '../src/model/exam-recovery-draft';

function fixture() {
    const tid = new ObjectId();
    const target = { roundId: 'round-1', mode: 'regular' as const, paperRev: 'p1', controlVersion: 0, sessionId: 'vigil1', bindingEpoch: 1 };
    const surface = { problemKind: 'programming', config: { type: 'default' }, problemRev: 'v1', answerRev: 'c0' };
    let current = 'vigil1';
    const scope: RecoveryScope = {
        ...target, domainId: 'school', tid, uid: 40, maxCode: 2048, deadline: new Date(Date.now() + 60000),
        problems: new Map([[1, surface], [2, { ...surface }]]),
        recheck: async () => {
            if (current !== scope.sessionId) throw new Error('target_changed');
        },
    };
    const rows = new Map<number, RecoveryRow>();
    let writes = 0;
    let afterRead: () => void = () => {};
    const store: RecoveryStore = {
        async load(filter, pids) {
            const items = [...rows.values()].filter((item) => item.uid === filter.uid && item.domainId === filter.domainId
                && item.tid.equals(filter.tid) && item.roundId === filter.roundId && pids.includes(item.pid));
            afterRead();
            return items;
        },
        async save(row, expected) {
            if ((rows.get(row.pid)?.revision ?? 0) !== expected) return false;
            writes++;
            rows.set(row.pid, row);
            return true;
        },
    };
    const item = { pid: 1, operationId: 'draft_put_1', expectedRev: 0, problemRev: 'v1', baseAnswerRev: 'c0',
        kind: 'program', language: 'cc', body: 'work in progress', action: 'put' };
    const save = (items: unknown[] = [item]) => writeRecovery(scope, parseRecoveryRequest({ ...target, items }), store);
    return { store, rows, scope, target, item, save, surface, writes: () => writes, changeMachine() { current = 'vigil2'; },
        afterRead(fn: () => void) { afterRead = fn; } };
}

describe('private recovery copies', () => {
    it('bounds complete target lookups for a full workspace flush while retaining post-read validation', async () => {
        const f = fixture();
        let checks = 0;
        f.scope.recheck = async () => { checks++; };
        const inputs = Array.from({ length: 32 }, (_, i) => {
            f.scope.problems.set(i + 1, f.surface);
            return { ...f.item, pid: i + 1, operationId: `draft_save_${i}` };
        });
        assert.equal((await f.save(inputs)).filter((r) => r.status === 'saved').length, 32);
        assert.ok(checks >= 2 && checks <= 3, `${checks} complete checks for a single flush`);
    });

    it('checks the deadline and target before every per-problem CAS even when the batch has already been validated', async () => {
        for (const mutate of ['deadline', 'sessionId'] as const) {
            const f = fixture();
            const save = f.store.save;
            f.store.save = async (row, expected) => {
                const result = await save(row, expected);
                if (mutate === 'deadline') f.scope.deadline = new Date(0);
                else f.scope.sessionId = 'vigil2';
                return result;
            };
            await assert.rejects(f.save([f.item, { ...f.item, pid: 2, operationId: 'draft_put_2' }]));
            assert.equal(f.writes(), 1);
        }
    });

    it('replays once, rejects conflicting bodies, and keeps a tombstone after explicit discard', async () => {
        const f = fixture();
        const a = await f.save();
        assert.equal(a[0].revision, 1);
        assert.deepEqual(await f.save(), a);
        assert.equal(f.writes(), 1);
        assert.equal((await f.save([{ ...f.item, body: 'different' }]))[0].status, 'draft_conflict');
        const discard = { pid: 1, expectedRev: 1, action: 'discard', operationId: 'discard_1', problemRev: 'v1', baseAnswerRev: 'c0' };
        assert.equal((await f.save([discard]))[0].revision, 2);
        assert.equal((await f.save())[0].status, 'draft_conflict');
        assert.doesNotMatch(JSON.stringify([...f.rows]), /work in progress/);
        const discarded = await readRecovery(f.scope, f.store, 1);
        assert.equal(discarded.items[0].revision, 2);
        assert.equal(discarded.items[0].body, undefined);
    });

    it('the server rechecks the binding after reads, keeps drafts private, and lets the same student recover on a new device', async () => {
        const f = fixture();
        await f.save();
        for (const scope of [{ uid: 41 }, { domainId: 'other' }, { tid: new ObjectId() }, { roundId: 'other' }]) {
            assert.doesNotMatch(JSON.stringify(await readRecovery({ ...f.scope, ...scope }, f.store, 1)), /work in progress/);
        }
        f.afterRead(() => f.changeMachine());
        await assert.rejects(f.save([{ ...f.item, expectedRev: 1, operationId: 'draft_put_2' }]), /target_changed/);
        assert.equal(f.writes(), 1);
        f.scope.sessionId = 'vigil2';
        assert.equal((await readRecovery(f.scope, f.store, 1)).items[0].body, f.item.body);
        assert.doesNotMatch(JSON.stringify(await readRecovery(f.scope, f.store)), /work in progress/);
    });

    it('does not revive obsolete edits after official answers change or silently replace a concurrent edit', async () => {
        const f = fixture();
        await f.save();
        f.surface.answerRev = 'c1';
        const stale = await readRecovery(f.scope, f.store, 1);
        assert.equal(stale.items[0].status, 'draft_conflict');
        const mixed = await f.save([{ ...f.item, operationId: 'older_save', expectedRev: 1 },
            { ...f.item, pid: 2, operationId: 'fresh_save' }]);
        assert.deepEqual(mixed.map((item) => item.status), ['draft_conflict', 'saved']);
        const result = await Promise.all([1, 2].map((n) => f.save([{ ...f.item, pid: 2, expectedRev: 1, operationId: `race_op_${n}` }])));
        assert.deepEqual(result.map(([v]) => v.status).sort(), ['draft_conflict', 'saved']);
        assert.equal(f.writes(), 3);
    });

    it('a changed paper, closed round, stale control, original locked pid or unissued problem cannot write', async () => {
        const f = fixture();
        await assert.rejects(f.save([f.item, { ...f.item, pid: 3, operationId: 'missing_pid' }]));
        f.scope.problems.delete(1);
        await assert.rejects(f.save());
        f.scope.problems.set(1, f.surface);
        for (const change of [{ roundId: 'other' }, { paperRev: 'later' }, { mode: 'supplement' }, { bindingEpoch: 2 },
            { controlVersion: 3 }, { sessionId: 'other' }]) {
            await assert.rejects(writeRecovery(f.scope, parseRecoveryRequest({ ...f.target, ...change, items: [f.item] }), f.store));
        }
        f.scope.deadline = new Date(0);
        await assert.rejects(f.save());
        assert.equal(f.writes(), 0);
    });

    it('detects a collision before requesting a unique index', async () => {
        let created = 0;
        await assert.rejects(ensureRecoveryIndexes(async () => true, async () => { created++; }), /recovery_identity_conflict/);
        assert.equal(created, 0);
        await ensureRecoveryIndexes(async () => false, async () => { created++; });
        assert.equal(created, 1);
    });
});
