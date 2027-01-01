import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { it, type TestContext } from 'node:test';
import { ObjectId } from 'mongodb';
import { paperAward, STATUS, SubtaskType } from '@hydrooj/common';
import { sleep } from '@hydrooj/utils';
import type { Task } from '../src/interface';
import { parseConfig } from '../src/lib/testdataConfig';

const Module = require('node:module');
const original = Module._load;
const judgePath = require.resolve('../src/handler/judge');
const clock = { sleep };
const failures: unknown[][] = [];
const records = {
    async update(_domain: string, _id: ObjectId, fields: object, _push?: object, _unset?: object, _inc?: object, _opts?: { onlyIfUnjudged?: boolean }) {
        return { _id, ...fields };
    },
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
        if (request === '@hydrooj/utils') return clock;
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

function recordWrites(t: TestContext) {
    const state: { status?: number; score?: number; judgeAt?: Date } = {};
    const writes = t.mock.method(records, 'update', async (...args: Parameters<typeof records.update>) => {
        const [, _id, fields, , , , options] = args;
        if (options?.onlyIfUnjudged && state.judgeAt) return null;
        Object.assign(state, fields);
        return { _id, ...state };
    });
    return { state, writes };
}

for (const reset of [false, true]) {
    it(`checks the stored result on timeout during postJudge (teacher reset=${reset})`, { timeout: 2000 }, async (t) => {
        t.mock.method(clock, 'sleep', async () => {});
        const { state } = recordWrites(t);
        const handler = connection();
        const task = job();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
        post.mock.mockImplementationOnce(async () => {
            started.resolve();
            await release.promise;
        });
        const first = handler.newTask(task);
        await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED, score: 100 });
        await started.promise;
        try {
            const judged = state.judgeAt;
            if (reset) Object.assign(state, { judgeAt: null, status: STATUS.STATUS_WAITING, score: 0 });
            await handler.newTask({ ...job(), rid: task.rid });
            assert.equal(state.status, reset ? STATUS.STATUS_SYSTEM_ERROR : STATUS.STATUS_ACCEPTED);
            assert.equal(state.score, reset ? 0 : 100);
            assert.ok(state.judgeAt);
            if (!reset) assert.equal(state.judgeAt, judged);
            assert.equal(post.mock.callCount(), reset ? 2 : 1);
        } finally {
            release.resolve();
            await first;
        }
        assert.deepEqual(Object.keys(handler.tasks), []);
    });
}

it('lets a queued terminal write finish without racing it with a timeout', { timeout: 2000 }, async (t) => {
    t.mock.method(clock, 'sleep', async () => {});
    const handler = connection();
    const task = job();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const { state, writes } = recordWrites(t);
    const release = Promise.withResolvers<void>();
    writes.mock.mockImplementationOnce(async () => {
        await release.promise;
        return null;
    });
    const first = handler.newTask(task);
    await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED, score: 100 });
    try {
        await handler.newTask({ ...job(), rid: task.rid });
        assert.equal(post.mock.callCount(), 0);
    } finally {
        release.resolve();
        await first;
    }
    assert.equal(post.mock.callCount(), 1);
    assert.equal(state.status, STATUS.STATUS_ACCEPTED);
    assert.equal(state.score, 100);
});

it('drains delayed progress and end after timing out a run that never finished', { timeout: 2000 }, async (t) => {
    t.mock.method(clock, 'sleep', async () => {});
    const handler = connection();
    const task = job();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const { state } = recordWrites(t);
    const first = handler.newTask(task);
    await handler.newTask({ ...job(), rid: task.rid });
    await handler.message({ key: 'next', rid: String(task.rid), status: STATUS.STATUS_JUDGING });
    await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED, score: 100 });
    await first;
    assert.equal(state.status, STATUS.STATUS_SYSTEM_ERROR);
    assert.equal(state.score, 0);
    assert.equal(post.mock.callCount(), 1);
    assert.deepEqual(Object.keys(handler.tasks), []);
});

it('keeps the practice run identifier on a timed out replacement task', { timeout: 2000 }, async (t) => {
    t.mock.method(clock, 'sleep', async () => {});
    const handler = connection();
    const task = job();
    const write = t.mock.method(records, 'update', async () => null);
    const first = handler.newTask({ ...task, setPractice: { run: 'first' } });
    await handler.newTask({ ...job(), rid: task.rid, setPractice: { run: 'second' } });
    assert.deepEqual(write.mock.calls.at(-1)?.arguments[6], { judgeRun: 'second', onlyIfUnjudged: true });
    await handler.message({ key: 'end', rid: String(task.rid), nop: true });
    await first;
});

for (const reset of [false, true]) {
    it(`only marks an unjudged record when the failed run never sends end (reset=${reset})`, { timeout: 2000 }, async (t) => {
        t.mock.method(clock, 'sleep', async () => {});
        const handler = connection();
        const task = job();
        const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
        const { state, writes } = recordWrites(t);
        writes.mock.mockImplementationOnce(async () => { throw new Error('write failed'); });
        await assert.rejects(handler.newTask(task), /write failed/);
        assert.ok(state.judgeAt);
        if (reset) Object.assign(state, { judgeAt: null, status: STATUS.STATUS_WAITING, score: 45 });
        const judged = state.judgeAt;
        await handler.newTask({ ...job(), rid: task.rid });
        assert.equal(state.status, STATUS.STATUS_SYSTEM_ERROR);
        assert.equal(state.score, 0);
        assert.ok(state.judgeAt);
        if (!reset) assert.equal(state.judgeAt, judged);
        assert.equal(post.mock.callCount(), reset ? 2 : 1);
    });
}

it('keeps legacy cent truncation for results without subtask scores', async (t) => {
    const handler = connection();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    for (const score of [0.29, 0.299]) {
        const task = job();
        const result = handler.newTask(task);
        await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_WRONG_ANSWER, score });
        await result;
    }
    assert.deepEqual(post.mock.calls.map((call) => call.arguments[0].score), [0.29, 0.29]);
});

it('stores subtask totals at the same precision as the judge maximum before paper scaling', async (t) => {
    const handler = connection();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    for (const [first, second, maximum] of [[0.111, 0.222, 0.333], [0.001, 0.002, 0.003], [1e-13, 2e-13, 3e-13]]) {
        const cases = [first, second].map((score, id) => ({ score, input: `${id}.in`, output: `${id}.out` }));
        const { maxScore } = await parseConfig({ subtasks: [{ type: SubtaskType.sum, cases }] }, []);
        assert.equal(maxScore, maximum);
        for (const score of [first, maximum]) {
            const task = job();
            const result = handler.newTask(task);
            const status = score === maximum ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER;
            const subtasks = { 1: { type: SubtaskType.sum, status, score } };
            await handler.message({ key: 'end', rid: String(task.rid), status, score, subtasks });
            await result;
            const stored = post.mock.calls.at(-1).arguments[0].score;
            assert.equal(stored, score);
            assert.equal(paperAward({ rawMax: maxScore, points: 20 }, stored), score === maximum ? 20 : 6.67);
        }
    }
});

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

it('skips destructive record.reset on hackRejudge disconnect and avoids broadcasting/requeuing deleted records (#58:T04-B2)', async (t) => {
    const handler = connection();
    const reset = t.mock.method(records, 'reset');
    const add = t.mock.method(queue, 'add');
    const broadcast = t.mock.method(handler.ctx, 'broadcast');

    const hackTask = { ...job(), meta: { hackRejudge: 'hack-1.in' } };
    const pendingHack = handler.newTask(hackTask);
    await new Promise((r) => setImmediate(r));
    broadcast.mock.resetCalls();
    await handler.cleanup();
    await pendingHack;
    assert.equal(reset.mock.callCount(), 0, 'hackRejudge disconnect must not call destructive record.reset');
    assert.deepEqual(add.mock.calls.map((c) => c.arguments), [[hackTask]]);
    assert.equal(broadcast.mock.callCount(), 0);

    // Deleted record: records.reset returns null -> must neither broadcast null nor requeue
    const deletedHandler = connection();
    t.mock.method(records, 'reset', async () => null);
    const deletedAdd = t.mock.method(queue, 'add');
    const deletedBroadcast = t.mock.method(deletedHandler.ctx, 'broadcast');
    const deletedTask = job();
    const pendingDeleted = deletedHandler.newTask(deletedTask);
    await new Promise((r) => setImmediate(r));
    deletedBroadcast.mock.resetCalls();
    await deletedHandler.cleanup();
    await pendingDeleted;
    assert.equal(deletedBroadcast.mock.callCount(), 0);
    assert.equal(deletedAdd.mock.callCount(), 0);
});

// Load the built-in host and run real objective submissions without starting a sandbox.
interface BuiltinConsumer {
    handle: (task: Task) => Promise<void>;
    destroyOnError: boolean;
}
async function builtinConsumers() {
    const path = require.resolve('../../hydrojudge/src/hosts/builtin');
    const sourceDir = dirname(dirname(path));
    const consumers = new Map<string, BuiltinConsumer>();
    const runtime = {
        JudgeResultCallbackContext: judge.JudgeResultCallbackContext,
        RecordModel: {
            async get() {
                return {
                    source: 'test/1', lang: '_', code: 'main: C', meta: {}, data: [],
                    config: { type: 'objective', answers: { main: ['C', 100, { kind: 'single', choices: ['A', 'B', 'C'] }] } },
                };
            },
        },
        TaskModel: {
            consume({ type }: Task, handle: BuiltinConsumer['handle'], destroyOnError = true) {
                consumers.set(type, { handle, destroyOnError });
            },
        },
        db: { collection: () => ({ updateOne: async () => undefined }) },
    };
    let host;
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.startsWith(sourceDir)) {
                if (request === 'hydrooj') return runtime;
                if (request.endsWith('/config')) return { getConfig: (key: string) => key === 'parallelism' ? 1 : undefined };
            }
            if (parent?.filename === path) {
                if (request === '@hydrooj/utils') return { fs: { ensureDir: async () => undefined } };
                if (request === '@hydrooj/utils/lib/sysinfo') return { async get() { return { mid: 'test' }; } };
                if (request === 'hydrooj/src/model/setting' || request === '../tracing') return {};
                if (request === '../info') return { compilerVersions: async () => ({}), stackSize: async () => 0 };
            }
            return original.call(this, request, parent, isMain);
        };
        host = require(path);
    } finally {
        Module._load = original;
        delete require.cache[path];
    }
    await host.apply({ inject() {}, on() {}, broadcast() {}, effect(register: () => void) { register(); } });
    return consumers;
}

for (const stage of ['next', 'end', 'postJudge']) {
    it(`finishes built-in writes and keeps accepting tasks after a failure in ${stage}`, { timeout: 2000 }, async (t) => {
        const consumers = await builtinConsumers();
        const { handle } = consumers.get('judge')!;
        const { state, writes } = recordWrites(t);
        const failure = new Error(stage);
        const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
        if (stage === 'postJudge') post.mock.mockImplementationOnce(async () => { throw failure; });
        else writes.mock.mockImplementationOnce(async () => { throw failure; }, stage === 'next' ? 1 : 2);
        const task = job();
        await assert.rejects(handle(task), failure);
        assert.equal(state.status, stage === 'postJudge' ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_SYSTEM_ERROR);
        assert.equal(state.score, stage === 'postJudge' ? 100 : 0);
        assert.equal(post.mock.callCount(), 1);
        assert.ok(failures.some((args) => args.includes(String(task.rid)) && args.includes(stage) && args.includes(failure)));
        assert.equal(consumers.get('judge')?.destroyOnError, false);
        assert.equal(consumers.get('generate')?.destroyOnError, false);
        await handle(job());
        assert.equal(post.mock.callCount(), 2);
        assert.equal(state.status, STATUS.STATUS_ACCEPTED);
    });
}

it('holds the built-in slot until postJudge finishes', { timeout: 2000 }, async (t) => {
    const { handle } = (await builtinConsumers()).get('judge')!;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {
        started.resolve();
        await release.promise;
    });
    let finished = false;
    const result = handle(job()).then(() => { finished = true; });
    await started.promise;
    await new Promise((resolve) => setImmediate(resolve));
    try {
        assert.equal(finished, false);
    } finally {
        release.resolve();
        await result;
    }
});

it('finishes a built-in no-op rejudge without counting the score again', { timeout: 2000 }, async (t) => {
    const { handle } = (await builtinConsumers()).get('judge')!;
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const { JudgeTask } = require('../../hydrojudge/src/task');
    t.mock.method(JudgeTask.prototype, 'doSubmission', async function rejudge(this: InstanceType<typeof JudgeTask>) {
        this.next({ status: STATUS.STATUS_ACCEPTED });
        this.end({ nop: true });
    });
    await handle(job());
    assert.equal(post.mock.callCount(), 0);
});

it('expires stale draining entries after TTL so a dropped daemon task does not block rejudge forever', { timeout: 2000 }, async (t) => {
    let now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const sleepCalls = t.mock.method(clock, 'sleep', async () => {});
    const handler = connection();
    const task = job();
    const post = t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const { state, writes } = recordWrites(t);
    writes.mock.mockImplementationOnce(async () => { throw new Error('write failed'); });
    await assert.rejects(handler.newTask(task), /write failed/);

    // Advance past the drain TTL without ever receiving a daemon end message.
    now += judge.JudgeConnectionHandler.DRAIN_TTL_MS + 1;
    Object.assign(state, { judgeAt: null, status: STATUS.STATUS_WAITING, score: 0 });
    const rejudge = handler.newTask({ ...job(), rid: task.rid });
    await handler.message({ key: 'end', rid: String(task.rid), status: STATUS.STATUS_ACCEPTED, score: 100 });
    await rejudge;

    // Must dispatch immediately without sleeping/waiting 300s.
    assert.equal(sleepCalls.mock.callCount(), 0);
    assert.equal(state.status, STATUS.STATUS_ACCEPTED);
    assert.equal(state.score, 100);
    assert.equal(post.mock.callCount(), 2);
    await handler.cleanup();
});

it('caps draining map size by evicting oldest entries and clears draining state on cleanup', { timeout: 2000 }, async (t) => {
    const now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const handler = connection();
    const draining = Reflect.get(handler, 'draining') as Map<string, number>;
    const markDraining = Reflect.get(handler, 'markDraining') as (rid: string, ts?: number) => void;
    const cap = judge.JudgeConnectionHandler.DRAIN_MAX_SIZE;

    for (let i = 0; i < cap + 5; i++) {
        markDraining.call(handler, `rid-${i}`, now + i);
    }
    assert.equal(draining.size, cap);
    assert.equal(draining.has('rid-0'), false);
    assert.equal(draining.has('rid-4'), false);
    assert.equal(draining.has('rid-5'), true);
    assert.equal(draining.has(`rid-${cap + 4}`), true);

    await handler.cleanup();
    assert.equal(draining.size, 0);
});

it('ignores non-finite addProgress while persisting finite incremental progress (#51:T04-A-05)', { timeout: 2000 }, async (t) => {
    t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const incCalls: unknown[] = [];
    t.mock.method(records, 'update', async (...args: Parameters<typeof records.update>) => {
        const [, _id, fields, , , inc] = args;
        incCalls.push(inc);
        return { _id, ...fields };
    });
    const ctx = new judge.JudgeResultCallbackContext({ broadcast() {} } as any, job());
    await ctx.next({ addProgress: Number.POSITIVE_INFINITY });
    await ctx.next({ addProgress: Number.NaN });
    await ctx.next({ addProgress: 50 });
    await ctx.end({ status: STATUS.STATUS_ACCEPTED, score: 100 });
    await ctx;
    assert.deepEqual(incCalls.slice(0, 3), [{}, {}, { progress: 50 }]);
});

it('persists validated judgeMaxScore only on end, unsets stale judgeMaxScore when absent on end, and sanitizes subtasks safely', { timeout: 2000 }, async (t) => {
    t.mock.method(judge.JudgeResultCallbackContext, 'postJudge', async () => {});
    const updateCalls: Array<{ $set: Record<string, unknown>; $unset: Record<string, unknown> }> = [];
    t.mock.method(records, 'update', async (...args: Parameters<typeof records.update>) => {
        const [, _id, fields, , unset] = args;
        updateCalls.push({
            $set: (fields ?? {}) as Record<string, unknown>,
            $unset: (unset ?? {}) as Record<string, unknown>,
        });
        return { _id, ...fields };
    });
    const third = 100 / 3;

    // 1. next() must NEVER write judgeMaxScore even when positive; end() with valid > 0 persists it and does NOT unset it
    const ctx = new judge.JudgeResultCallbackContext({ broadcast() {} } as any, job());
    await ctx.next({
        judgeMaxScore: 20,
        subtasks: {
            1: { type: SubtaskType.sum, score: 10, maxScore: Number.NaN, status: STATUS.STATUS_WRONG_ANSWER },
        },
    });
    await ctx.next({
        judgeMaxScore: 0,
        subtasks: {
            1: { type: SubtaskType.sum, score: third, maxScore: third, status: STATUS.STATUS_ACCEPTED },
        },
    });
    const pollutedSubtasks = JSON.parse(
        '{"__proto__":{"score":100,"maxScore":100,"status":1},"constructor":{"score":100,"status":1},"prototype":{"score":100,"status":1},"1":{"type":"sum","score":10,"maxScore":10,"status":1},"2":{"type":"sum","score":33.333333333333336,"maxScore":33.333333333333336,"status":1},"3":null,"4":[1,2,3],"5":"bad"}',
    );
    await ctx.end({
        status: STATUS.STATUS_ACCEPTED,
        score: 25,
        judgeMaxScore: 25.000000000000004,
        subtasks: pollutedSubtasks,
    });
    await ctx;
    assert.equal('judgeMaxScore' in updateCalls[0].$set, false);
    assert.equal('maxScore' in (updateCalls[0].$set.subtasks as Record<number, Record<string, unknown>>)[1], false);
    assert.equal('judgeMaxScore' in updateCalls[1].$set, false);
    assert.equal((updateCalls[1].$set.subtasks as Record<number, { score: number; maxScore?: number }>)[1].maxScore, third);
    assert.equal((updateCalls[1].$set.subtasks as Record<number, { score: number; maxScore?: number }>)[1].score, third);
    assert.equal(updateCalls[2].$set.judgeMaxScore, 25);
    assert.equal('judgeMaxScore' in updateCalls[2].$unset, false);
    const savedSubtasks = updateCalls[2].$set.subtasks as Record<string, { maxScore?: number }>;
    assert.deepEqual(Object.keys(savedSubtasks).sort(), ['1', '2']);
    assert.equal(Object.getPrototypeOf(savedSubtasks), Object.prototype);
    assert.equal(savedSubtasks['1'].maxScore, 10);
    assert.equal(savedSubtasks['2'].maxScore, third);

    // 2. end() without valid judgeMaxScore (SE / vjudge stripped / failed hackRejudge) & static end() MUST $unset judgeMaxScore
    const seCtx = new judge.JudgeResultCallbackContext({ broadcast() {} } as any, job());
    await seCtx.end({ status: STATUS.STATUS_SYSTEM_ERROR, score: 0, subtasks: ['invalid'] as unknown as Record<number, any> });
    await seCtx;
    assert.equal('judgeMaxScore' in updateCalls[3].$set, false);
    assert.equal('subtasks' in updateCalls[3].$set, false);
    assert.equal(updateCalls[3].$unset.judgeMaxScore, '');

    const prevApp = (global as any).app;
    (global as any).app = { broadcast() {} };
    try {
        await judge.JudgeResultCallbackContext.end('system', new ObjectId(), { status: STATUS.STATUS_SYSTEM_ERROR, score: 0 });
    } finally {
        if (prevApp === undefined) delete (global as any).app;
        else (global as any).app = prevApp;
    }
    assert.equal('judgeMaxScore' in updateCalls[4].$set, false);
    assert.equal(updateCalls[4].$unset.judgeMaxScore, '');

    // 3. Passing hackRejudge calls end(undefined) and MUST NOT write/unset existing record
    const noopCtx = new judge.JudgeResultCallbackContext({ broadcast() {} } as any, { ...job(), meta: { hackRejudge: true } });
    await noopCtx.end(undefined);
    await noopCtx;
    assert.equal(updateCalls.length, 5);
});
