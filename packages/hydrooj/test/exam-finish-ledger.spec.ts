import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { finishSnapshot, FinishJournal, mongoFinishStore, type FinishHooks, type FinishRecord } from '../src/model/exam-finish-intent';

it('a delayed original cannot take a reserved retry or resubmit an already closed session', async () => {
    const server = await MongoMemoryServer.create();
    const client = await MongoClient.connect(server.getUri());
    try {
        const rows = client.db('finish').collection<FinishRecord>('contest.finishIntents');
        function journal() { return new FinishJournal(mongoFinishStore(rows)); }
        const target = {
            operationId: 'student-exit-1', uid: 32, domainId: 'school', tid: 'e'.repeat(24), sessionId: 's2', bindingEpoch: 2,
            machineId: 'desk1', controlVersion: 3, action: 'member',
        } as const;
        const snapshot = finishSnapshot(target, 123);
        const { revision } = snapshot;
        const result = { operationId: target.operationId, state: 'accepted', next: 'exit' } as const;
        let writes = 0;
        const hooks: FinishHooks = {
            async preview() { return snapshot; },
            async commit() { writes++; return { result }; },
            async recover() { return null; },
            async mirror(request) {
                if (request.phase === 'settle') return { result: request.result, disposition: 'ended' };
                return { result: { operationId: target.operationId, state: 'pending' }, disposition: 'pending' };
            },
        };
        await journal().fence(target, revision, hooks);
        const reserved = await rows.findOne({ _id: target.operationId });
        assert.ok(reserved);
        const store = mongoFinishStore(rows);
        assert.equal(await store.insert({ ...reserved, status: 'pending' }), false);
        assert.equal((await journal().confirm(target, revision, 0, hooks)).state, 'notDelivered');
        const responses = await Promise.all(Array.from({ length: 15 }, () => journal().confirm(target, revision, 1, hooks)));
        assert.equal(responses.filter((r) => r.state === 'accepted').length, 1);
        assert.equal(writes, 1);
        assert.ok(!await store.replace(reserved._id, reserved.version, reserved));
        assert.deepEqual(await journal().status(target, revision, hooks), result);
        assert.equal(await rows.countDocuments({ status: 'accepted', synchronized: true }), 1);
    } finally {
        await client.close();
        await server.stop();
    }
});
