import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { TaskDoc, TaskGraph, TaskPointResult } from '../src/types';

const domain = 'assignment-test';
const graph: TaskGraph = {
    nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 } },
        { id: 'p', type: 'task', position: { x: 0, y: 1 }, presetId: 'test' },
        { id: 'e', type: 'end', position: { x: 0, y: 2 } },
    ],
    edges: [
        { id: 'a', from: 's', to: 'p' },
        { id: 'b', from: 'p', to: 'e' },
    ],
};
const passed = { completed: true, current: 1, target: 1 };
const failed = { completed: false, current: 0, target: 1 };
let check: (presetId: string) => Promise<TaskPointResult>;
let server: MongoMemoryServer;
let client: MongoClient;
let model: typeof import('../src/model').taskModel;
let collections: typeof import('../src/db');

function fixture(dbName: string) {
    const db = client.db(dbName);
    const Module = require('node:module');
    const original = Module._load;
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.includes('/krypton-tasks/src/')) {
                if (request === 'hydrooj') return { ...require('@hydrooj/framework'), db, ObjectId };
                if (request === '@hydrooj/krypton-userbind') return { userBindModel: {} };
                if (request === './presets') return { runChecker: (id: string) => check(id), isLivePreset: (id: string) => id === 'live', taskPointPresets: {} };
            }
            return original.call(this, request, parent, isMain);
        };
        delete require.cache[require.resolve('../src/db')];
        delete require.cache[require.resolve('../src/model')];
        return {
            collections: require('../src/db') as typeof collections,
            model: require('../src/model').taskModel as typeof model,
        };
    } finally {
        Module._load = original;
    }
}

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri()).connect();
    ({ collections, model } = fixture('task_claims'));
    await collections.ensureIndexes();
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(() => {
    check = async () => passed;
});

function task(extra: Partial<TaskDoc> = {}) {
    return model.createTask(domain, 1, { graph, countsAsStay: true, ...extra });
}

async function slowCheck(id: ObjectId) {
    const pending = Promise.withResolvers<TaskPointResult>();
    const started = Promise.withResolvers<void>();
    check = () => {
        started.resolve();
        return pending.promise;
    };
    const result = model.checkTaskCompletion(domain, id);
    await started.promise;
    return { result, finish: () => pending.resolve(passed) };
}

it('checks active duplicates before installing uniqueness alongside an old non-unique index', async () => {
    const legacy = fixture('task_upgrade');
    const { assignmentsColl } = legacy.collections;
    const taskId = await legacy.model.createTask(domain, 1, { graph });
    const oldIndex = await assignmentsColl.createIndex({ domainId: 1, taskId: 1, userId: 1 }, {
        partialFilterExpression: { status: { $in: ['pending', 'qualified', 'admitted', 'completed'] } },
    });
    const first = await legacy.model.assignTask(domain, taskId, 31, 0);
    const record = await legacy.model.getAssignment(domain, first);
    assert.ok(record);
    const second = new ObjectId();
    await assignmentsColl.insertOne({ ...record, _id: second, status: 'qualified' });
    await assert.rejects(legacy.collections.ensureIndexes(), new RegExp(String(taskId)));
    assert.equal(await assignmentsColl.countDocuments({ taskId }), 2);
    assert.ok(await assignmentsColl.indexExists(oldIndex));
    await assignmentsColl.updateOne({ _id: second }, { $set: { status: 'cancelled' } });
    await legacy.collections.ensureIndexes();
    assert.ok(await assignmentsColl.indexExists(oldIndex));
    for (const status of ['pending', 'qualified', 'admitted', 'completed'] as const) {
        await assert.rejects(assignmentsColl.insertOne({ ...record, _id: new ObjectId(), status }), { code: 11000 });
    }
    await assignmentsColl.insertOne({ ...record, _id: new ObjectId(), status: 'cancelled' });
});

it('admits only one of two simultaneous claimants for the last place and allows a new claim after cancellation', async () => {
    const id = await task({ maxAssignments: 1 });
    const results = await Promise.allSettled([21, 22].map((uid) => model.assignTask(domain, id, uid, 0)));
    assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1);
    const loser = results.find((row) => row.status === 'rejected');
    assert.equal(loser?.reason.params[2], '该任务认领数已满');
    const rows = await model.getTaskAssignments(domain, id);
    assert.equal(rows.length, 1);
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 1);
    await model.cancelAssignment(domain, rows[0]._id, rows[0].userId);
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 0);
    const next = await model.assignTask(domain, id, rows[0].userId, 0);
    assert.ok(!next.equals(rows[0]._id));
    assert.equal((await model.listTasks(domain, { _id: id })).docs[0].currentAssignments, 1);
});

it('coalesces double clicks and keeps an administrator assignment locked', async () => {
    const id = await task({ maxAssignments: 5 });
    const claims = await Promise.all([0, 0, 99, 0].map((actor) => model.assignTask(domain, id, 21, actor)));
    assert.ok(claims.every((claim) => claim.equals(claims[0])));
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 1);
    assert.equal((await model.getAssignment(domain, claims[0]))?.canCancel, false);
    await assert.rejects(model.cancelAssignment(domain, claims[0], 21));
});

it('rechecks admission rules after waiting for a write and releases the task after a rejection', async () => {
    const id = await task();
    const stop = model.updateTask(domain, id, { isActive: false });
    const claim = model.assignTask(domain, id, 22, 0, '', (current) => {
        if (!current.isActive) throw new Error('closed');
    });
    await assert.rejects(claim, /closed/);
    await stop;
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 0);
    await model.assignTask(domain, id, 22, 9);
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 1);
});

it('uses live claims for capacity after an insert failure, lost acknowledgement or stale legacy count', async (t) => {
    const id = await task({ maxAssignments: 1 });
    const { assignmentsColl } = collections;
    await client.db('task_claims').collection('tasks.tasks').updateOne({ _id: id }, { $set: { currentAssignments: 99 } });
    const insert = assignmentsColl.insertOne.bind(assignmentsColl);
    const fail = t.mock.method(assignmentsColl, 'insertOne', async () => {
        throw new Error('insert failed');
    });
    await assert.rejects(model.assignTask(domain, id, 31, 0), /insert failed/);
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 0);
    fail.mock.mockImplementation(async (doc) => {
        await insert(doc);
        throw new Error('ack failed');
    });
    await assert.rejects(model.assignTask(domain, id, 31, 0), /ack failed/);
    fail.mock.restore();
    assert.equal((await model.getTask(domain, id))?.currentAssignments, 1);
    await model.assignTask(domain, id, 31, 0);
    await assert.rejects(model.assignTask(domain, id, 32, 0));
    assert.equal((await model.getTaskAssignments(domain, id)).length, 1);
});

it('drops an in-flight completion when cancellation, override or invalidation wins', async () => {
    const id = await task();
    for (const actor of [31, 32, 33]) {
        const aid = await model.assignTask(domain, id, actor, 0);
        const delayed = await slowCheck(aid);
        if (actor === 31) await model.cancelAssignment(domain, aid, actor);
        if (actor === 32) await model.overridePointCompletion(domain, aid, 'p', 44, '人工判定', false, id);
        if (actor === 33) await model.markUserAssignmentsStale(domain, actor);
        delayed.finish();
        const result = await delayed.result;
        const saved = await model.getAssignment(domain, aid);
        assert.ok(saved);
        assert.equal(saved.status, actor === 31 ? 'cancelled' : 'pending');
        assert.equal(result.conditionMet, false);
        assert.deepEqual(result.progress, saved.progress);
        if (actor === 32) assert.equal(saved.progress.p.overridden, true);
        else assert.equal(saved.progressUpdatedAt, null);
        assert.equal(await model.countStayEvents(domain, actor), 0);
    }
});

const withManual: TaskGraph = {
    nodes: [...graph.nodes, { id: 'm', type: 'task', position: { x: 1, y: 1 }, presetId: 'manual_confirm' }],
    edges: [graph.edges[0], { id: 'b', from: 'p', to: 'm' }, { id: 'c', from: 'm', to: 'e' }],
};

it('rechecks a stale score before applying a manual decision to another point', async () => {
    const id = await task({ graph: withManual });
    const aid = await model.assignTask(domain, id, 51, 0);
    check = async (preset) => preset === 'test' ? passed : failed;
    assert.equal((await model.checkTaskCompletion(domain, aid)).progress.p.completed, true);
    check = async () => failed;
    await model.markUserAssignmentsStale(domain, 51);
    await model.overridePointCompletion(domain, aid, 'm', 44, '签到', true, id);
    const saved = await model.getAssignment(domain, aid);
    assert.equal(saved?.status, 'pending');
    assert.deepEqual(saved.progress.p, failed);
    assert.equal(saved.progress.m.overridden, true);
    assert.equal(await model.countStayEvents(domain, 51), 0);
    check = async () => passed;
    await model.checkTaskCompletion(domain, aid);
    assert.equal(await model.countStayEvents(domain, 51), 1);
});

it('refreshes live conditions before an override and skips unchanged list writes', async () => {
    const id = await task({
        graph: {
            nodes: [...withManual.nodes, { id: 'l', type: 'task', position: { x: 2, y: 1 }, presetId: 'live' }],
            edges: [...withManual.edges.slice(0, 2), { id: 'c', from: 'm', to: 'l' }, { id: 'd', from: 'l', to: 'e' }],
        },
    });
    const aid = await model.assignTask(domain, id, 55, 0);
    check = async (preset) => preset === 'manual_confirm' ? failed : passed;
    await model.checkTaskCompletion(domain, aid);
    const saved = await model.getAssignment(domain, aid);
    const calls: string[] = [];
    let eligible = true;
    check = async (preset) => {
        calls.push(preset);
        return eligible ? passed : failed;
    };
    await model.checkTaskCompletion(domain, aid, { liveOnly: true });
    assert.deepEqual(await model.getAssignment(domain, aid), saved);
    eligible = false;
    await model.overridePointCompletion(domain, aid, 'm', 44, '签到', true, id);
    assert.deepEqual(calls, ['live', 'live']);
    assert.equal((await model.getAssignment(domain, aid))?.status, 'pending');
    assert.equal(await model.countStayEvents(domain, 55), 0);
});

it('discards checks started before the task rules changed, keeping the cache for title edits', async () => {
    const changes: Partial<TaskDoc>[] = [
        { graph: { nodes: [], edges: [] } }, { countsAsStay: false }, { admissionMode: 'quota' }, { isActive: false },
        { startDate: new Date() }, { endDate: new Date() },
    ];
    for (const edit of changes) {
        const id = await task();
        const aid = await model.assignTask(domain, id, 52, 0);
        check = async () => failed;
        await model.checkTaskCompletion(domain, aid);
        await model.updateTask(domain, id, { graph, title: '仅改标题' });
        assert.ok((await model.getAssignment(domain, aid))?.progressUpdatedAt);
        const delayed = await slowCheck(aid);
        await model.updateTask(domain, id, edit);
        delayed.finish();
        assert.equal((await delayed.result).conditionMet, false);
        const saved = await model.getAssignment(domain, aid);
        assert.equal(saved?.status, 'pending');
        assert.equal(saved.progressUpdatedAt, null);
        assert.equal(await model.countStayEvents(domain, 52), 0);
    }
});

it('keeps the old rules if progress invalidation fails', async (t) => {
    const id = await task();
    const aid = await model.assignTask(domain, id, 56, 0);
    const failure = t.mock.method(collections.assignmentsColl, 'updateMany', async () => {
        throw new Error('invalidation failed');
    });
    await assert.rejects(model.updateTask(domain, id, { isActive: false }), /invalidation failed/);
    failure.mock.restore();
    assert.equal((await model.getTask(domain, id))?.isActive, true);
    assert.equal((await model.checkTaskCompletion(domain, aid)).conditionMet, true);
});

it('invalidates only pending tasks that use the new automatic or confirmed stay count', async () => {
    for (const user of [53, 54]) {
        const dependent = await task({
            countsAsStay: false,
            graph: { ...graph, nodes: graph.nodes.map((node) => node.type === 'task' ? { ...node, presetId: 'stay_count_total' } : node) },
        });
        const target = await model.assignTask(domain, dependent, user, 0);
        const other = await model.assignTask(domain, await task(), user, 0);
        check = async () => failed;
        await model.checkTaskCompletion(domain, target);
        await model.checkTaskCompletion(domain, other);
        check = async () => passed;
        const source = await task({ admissionMode: user === 53 ? 'auto' : 'quota' });
        const aid = await model.assignTask(domain, source, user, 0);
        await model.checkTaskCompletion(domain, aid);
        if (user === 54) {
            await model.admitAssignment(domain, source, aid, 44);
            assert.ok((await model.getAssignment(domain, target))?.progressUpdatedAt);
            await model.confirmAssignment(domain, source, aid, 44);
        }
        assert.equal((await model.getAssignment(domain, target))?.progressUpdatedAt, null);
        assert.ok((await model.getAssignment(domain, other))?.progressUpdatedAt);
        const count = await model.countStayEvents(domain, user);
        check = async () => count === 1 ? passed : failed;
        assert.equal((await model.checkTaskCompletion(domain, target)).conditionMet, true);
    }
});

it('commits at most one completion and one award even when both checks pass', async () => {
    const id = await task();
    const aid = await model.assignTask(domain, id, 41, 0);
    const delayed = await slowCheck(aid);
    check = async () => passed;
    await model.checkTaskCompletion(domain, aid);
    const saved = await model.getAssignment(domain, aid);
    delayed.finish();
    assert.equal((await delayed.result).conditionMet, true);
    assert.deepEqual(await model.getAssignment(domain, aid), saved);
    assert.equal(await model.countStayEvents(domain, 41), 1);
    await assert.rejects(model.overridePointCompletion(domain, aid, 'p', 44, '', false, id));
});

it('never awards for a failed assignment write or for an override on a different task', async (t) => {
    const id = await task();
    const aid = await model.assignTask(domain, id, 42, 0);
    await assert.rejects(model.overridePointCompletion(domain, aid, 'p', 44, '', true, new ObjectId()));
    const fail = t.mock.method(collections.assignmentsColl, 'updateOne', async () => {
        throw new Error('assignment write failed');
    });
    await assert.rejects(model.checkTaskCompletion(domain, aid), /assignment write failed/);
    fail.mock.restore();
    assert.equal((await model.getAssignment(domain, aid))?.status, 'pending');
    assert.equal(await model.countStayEvents(domain, 42), 0);
});

it('resumes an automatic or manual completion award at the original time after an interrupted write', async (t) => {
    for (const user of [43, 44]) {
        const id = await task();
        const aid = await model.assignTask(domain, id, user, 0);
        const fail = t.mock.method(collections.stayEventsColl, 'updateOne', async () => {
            throw new Error('award failed');
        });
        await assert.rejects(user === 43
            ? model.checkTaskCompletion(domain, aid)
            : model.overridePointCompletion(domain, aid, 'p', 44, '', true, id), /award failed/);
        fail.mock.restore();
        const current = await model.getAssignment(domain, aid);
        assert.equal(current?.status, 'completed');
        assert.equal(current.pendingStayAward, true);
        await model.updateTask(domain, id, { countsAsStay: false });
        await Promise.all([model.checkTaskCompletion(domain, aid), model.checkTaskCompletion(domain, aid)]);
        const [event] = await model.listStayEvents(domain, { userId: user });
        assert.equal(event.source, `task:${aid}`);
        assert.deepEqual(event.createdAt, current.completedAt);
        assert.equal(await model.countStayEvents(domain, user), 1);
        assert.equal((await model.getAssignment(domain, aid))?.pendingStayAward, undefined);
        await model.deleteStayEvent(domain, event._id);
        await model.checkTaskCompletion(domain, aid);
        assert.equal(await model.countStayEvents(domain, user), 0);
    }
});

it('retries the same event if acknowledgement fails after the award was inserted', async (t) => {
    const id = await task();
    const aid = await model.assignTask(domain, id, 45, 0);
    const { assignmentsColl } = collections;
    const updateOne = assignmentsColl.updateOne.bind(assignmentsColl);
    const fail = t.mock.method(assignmentsColl, 'updateOne', async (match, update) => {
        if (update.$unset?.pendingStayAward !== undefined) throw new Error('award ack failed');
        return updateOne(match, update);
    });
    await assert.rejects(model.checkTaskCompletion(domain, aid), /award ack failed/);
    fail.mock.restore();
    const previous = await model.listStayEvents(domain, { userId: 45 });
    assert.equal(previous.length, 1);
    assert.equal((await model.getAssignment(domain, aid))?.pendingStayAward, true);
    await model.checkTaskCompletion(domain, aid);
    assert.deepEqual(await model.listStayEvents(domain, { userId: 45 }), previous);
    assert.equal((await model.getAssignment(domain, aid))?.pendingStayAward, undefined);
});

it('keeps the quota path qualified until an administrator confirms and awards once on repeated confirmation', async () => {
    const id = await task({ admissionMode: 'quota', quota: 1 });
    const aid = await model.assignTask(domain, id, 46, 0);
    await model.checkTaskCompletion(domain, aid);
    await model.overridePointCompletion(domain, aid, 'p', 44, '保留资格', false, id);
    assert.equal((await model.getAssignment(domain, aid))?.status, 'qualified');
    await model.admitAssignment(domain, id, aid, 44);
    assert.equal(await model.countStayEvents(domain, 46), 0);
    await model.confirmAssignment(domain, id, aid, 44);
    await model.confirmAssignment(domain, id, aid, 44);
    assert.equal((await model.getAssignment(domain, aid))?.status, 'completed');
    assert.equal(await model.countStayEvents(domain, 46), 1);
});

it('retries a pending quota award with the original confirmation and does not recreate a removed award', async (t) => {
    const id = await task({ admissionMode: 'quota', quota: 1 });
    const aid = await model.assignTask(domain, id, 47, 0);
    await model.checkTaskCompletion(domain, aid);
    await model.admitAssignment(domain, id, aid, 44);
    const fail = t.mock.method(collections.stayEventsColl, 'updateOne', async () => {
        throw new Error('award failed');
    });
    await assert.rejects(model.confirmAssignment(domain, id, aid, 44), /award failed/);
    fail.mock.restore();
    const saved = await model.getAssignment(domain, aid);
    assert.equal(saved?.status, 'completed');
    assert.equal(saved.pendingStayAward, true);
    assert.equal(await model.countStayEvents(domain, 47), 0);
    await model.confirmAssignment(domain, id, aid, 44);
    assert.equal((await model.getAssignment(domain, aid))?.pendingStayAward, undefined);
    const events = await model.listStayEvents(domain, { userId: 47 });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].createdAt, saved.confirmedAt);
    assert.equal(await collections.auditColl.countDocuments({ assignmentId: aid, eventType: 'confirm' }), 1);
    await model.deleteStayEvent(domain, events[0]._id);
    await model.confirmAssignment(domain, id, aid, 44);
    assert.equal(await model.countStayEvents(domain, 47), 0);
});

it('delivers the quota award after a lost confirmation acknowledgement', async (t) => {
    const id = await task({ admissionMode: 'quota', quota: 1 });
    const aid = await model.assignTask(domain, id, 48, 0);
    await model.checkTaskCompletion(domain, aid);
    await model.admitAssignment(domain, id, aid, 44);
    const { assignmentsColl } = collections;
    const updateOne = assignmentsColl.updateOne.bind(assignmentsColl);
    t.mock.method(assignmentsColl, 'updateOne', async (match, update) => {
        const result = await updateOne(match, update);
        if (update.$set?.status === 'completed') throw new Error('confirmation ack failed');
        return result;
    });
    await model.confirmAssignment(domain, id, aid, 44);
    const saved = await model.getAssignment(domain, aid);
    assert.equal(saved?.status, 'completed');
    assert.equal(saved.pendingStayAward, undefined);
    assert.equal(await model.countStayEvents(domain, 48), 1);
});

it('ensures unique (domainId, operationId) index on tasks.assignGroupOps', async () => {
    const tid = await task();
    const now = new Date();
    const base = {
        _id: new ObjectId(),
        domainId: domain,
        operationId: 'op-unique-index-1',
        requestFingerprint: 'fp-1',
        taskId: tid,
        selectedUids: [101, 102],
        groupName: '唯一索引测试组',
        schoolId: new ObjectId(),
        stage: 'pending' as const,
        plannedGroupId: new ObjectId(),
        createdGroupId: null,
        createdGroupMemberCount: null,
        assignedSummary: null,
        errorReason: null,
        errorCode: null,
        actorUid: 2,
        createdAt: now,
        updatedAt: now,
    };
    await collections.assignGroupOpsColl.insertOne(base);
    await assert.rejects(
        collections.assignGroupOpsColl.insertOne({ ...base, _id: new ObjectId() }),
        { code: 11000 },
    );
});
