import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';
import type { Task } from '../src/interface';

const Module = require('node:module');
const original = Module._load;
const judgePath = require.resolve('../src/handler/judge');
const failures: unknown[][] = [];
const records = {
    async update(_domain: string, _id: ObjectId, fields: object) { return { _id, ...fields }; },
    async reset() { return {}; },
};
const queue = {
    async add() { return new ObjectId(); },
    consume(_query: object, _handle: unknown, destroyOnError: boolean) {
        return { destroyOnError, destroy() {} };
    },
};
const decorator = () => () => undefined;
let judge: typeof import('../src/handler/judge');
try {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename !== judgePath) return original.call(this, request, parent, isMain);
        if (request === '../model/builtin') return { STATUS };
        if (request === '../model/record') return records;
        if (request === '../model/task') return queue;
        if (request === '../service/bus') return { broadcast() {} };
        if (request === '../service/server') return { Handler: class {}, ConnectionHandler: class {}, post: decorator, subscribe: decorator, Types: {} };
        if (request === '../logger') {
            return {
                Logger: class {
                    error(...args: unknown[]) { failures.push(args); }
                    debug() {}
                    info() {}
                    warn() {}
                },
            };
        }
        if (request.startsWith('../')) return {};
        return original.call(this, request, parent, isMain);
    };
    judge = require(judgePath);
} finally {
    Module._load = original;
}

function connection() {
    const handler = Reflect.construct(judge.JudgeConnectionHandler, []);
    return Object.assign(handler, {
        tasks: {}, ctx: { broadcast() {} }, send() {}, user: { _id: 2 }, request: { ip: 'localhost' },
        concurrency: 1, query: {},
    }) as InstanceType<typeof judge.JudgeConnectionHandler>;
}
function job(): Task {
    return { _id: new ObjectId(), priority: 0, type: 'judge', rid: new ObjectId(), domainId: 'test' };
}

for (const stage of ['progress', 'end', 'postJudge']) {
    it(`releases the connection slot after failure in ${stage} and accepts the next task`, { timeout: 2000 }, async (t) => {
        const handler = connection();
        await handler.message({ key: 'start' });
        const first = job();
        const failure = new Error(stage);
        const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
        if (stage === 'postJudge') post.mock.mockImplementationOnce(async () => { throw failure; });
        else t.mock.method(records, 'update').mock.mockImplementationOnce(async () => { throw failure; }, stage === 'end' ? 1 : 0);
        const result = handler.newTask(first);
        if (stage !== 'progress') await handler.message({ key: 'end', rid: String(first.rid), status: STATUS.STATUS_ACCEPTED });
        await assert.rejects(result, failure);
        assert.deepEqual(Object.keys(handler.tasks), []);
        assert.equal(Reflect.get(handler.consumer!, 'destroyOnError'), false);
        assert.ok(failures.some((args) => args.includes(String(first.rid)) && args.includes(stage === 'progress' ? 'next' : stage) && args.includes(failure)));

        const second = job();
        const following = handler.newTask(second);
        await handler.message({ key: 'end', rid: String(second.rid), status: STATUS.STATUS_ACCEPTED });
        await following;
        assert.equal(post.mock.callCount(), 2);
        assert.equal(Reflect.get(post.mock.calls[0].arguments[0], 'status'),
            stage === 'postJudge' ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_SYSTEM_ERROR);
        assert.deepEqual(Object.keys(handler.tasks), []);
    });
}

it('returns unsent work to the queue when dispatch fails', async (t) => {
    const handler = connection();
    const add = t.mock.method(queue, 'add');
    const task = job();
    t.mock.method(handler, 'send', () => { throw new Error('socket closed'); });
    await assert.rejects(handler.newTask(task), /socket closed/);
    assert.deepEqual(add.mock.calls.map((call) => call.arguments), [[task]]);
    assert.deepEqual(Object.keys(handler.tasks), []);
});

it('returns a waiting task on disconnect without sending it to a closed socket', { timeout: 3000 }, async (t) => {
    const handler = connection();
    const send = t.mock.method(handler, 'send');
    const add = t.mock.method(queue, 'add');
    const first = job();
    const second = { ...job(), rid: first.rid };
    const a = handler.newTask(first);
    const b = handler.newTask(second);
    await handler.cleanup();
    await Promise.all([a, b]);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(add.mock.calls.map((call) => call.arguments), [[first], [second]]);
});

it('discards the old end after a failed progress write before sending the same record again', { timeout: 3000 }, async (t) => {
    const handler = connection();
    const send = t.mock.method(handler, 'send');
    const task = job();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    t.mock.method(records, 'update').mock.mockImplementationOnce(async () => { throw new Error('write failed'); });
    await assert.rejects(handler.newTask(task), /write failed/);
    const next = handler.newTask({ ...job(), rid: task.rid });
    await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED });
    assert.equal(send.mock.callCount(), 1);
    await t.waitFor(() => assert.equal(send.mock.callCount(), 2), { timeout: 2500 });
    await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_WRONG_ANSWER });
    await next;
    assert.deepEqual(post.mock.calls.map((call) => Reflect.get(call.arguments[0], 'status')), [STATUS.STATUS_SYSTEM_ERROR, STATUS.STATUS_WRONG_ANSWER]);
});

it('requeues an interrupted task exactly once and waits for the last write', { timeout: 2000 }, async (t) => {
    const handler = connection();
    const reset = t.mock.method(records, 'reset');
    const add = t.mock.method(queue, 'add');
    const pending = handler.newTask(job());
    await handler.cleanup();
    await pending;
    assert.equal(reset.mock.callCount(), 1);
    assert.equal(add.mock.callCount(), 1);
    assert.deepEqual(Object.keys(handler.tasks), []);
});

it('does not requeue or regrade a terminal message during disconnect', { timeout: 2000 }, async (t) => {
    const handler = connection();
    const task = job();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const reset = t.mock.method(records, 'reset');
    const pending = handler.newTask(task);
    const message = { key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED };
    await Promise.all([handler.message(message), handler.message(message), handler.cleanup(), pending]);
    assert.equal(post.mock.callCount(), 1);
    assert.equal(reset.mock.callCount(), 0);
});
