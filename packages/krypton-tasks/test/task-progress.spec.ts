import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { TaskAssignmentDoc, TaskDoc, TaskGraph } from '../src/types';

const domainId = 'task-progress';
const student = { _id: new ObjectId(), boundUserId: 7, schoolId: new ObjectId(), groupIds: [new ObjectId()], enrollmentYear: 2025 };
const uid = student.boundUserId;
const userBindModel = {
    findStudentByUserId: async (_domain: string, id: number) => id === uid ? student : null,
    findStudentsByStudentId: async (_domain: string, id: string) => id === 'S1' ? [student] : [],
    getStudent: async (_domain: string, id: ObjectId) => student._id.equals(id) ? student : null,
    getUserGroup: async () => ({ name: '竞赛组' }),
    findStudentsByUserIds: async () => ({ [uid]: student }),
};

const graph: TaskGraph = {
    nodes: [
        { id: 's', type: 'start', position: { x: 0, y: 0 } },
        {
            id: 'p', type: 'task', position: { x: 0, y: 1 }, presetId: 'pat_specific_exam',
            params: { level: 'advanced', season: 'winter', year: 2026, minScore: 60 },
        },
        { id: 'e', type: 'end', position: { x: 0, y: 2 } },
    ],
    edges: [{ id: 'a', from: 's', to: 'p' }, { id: 'b', from: 'p', to: 'e' }],
};

let server: MongoMemoryServer;
let client: MongoClient;
let model: typeof import('../src/model').taskModel;
let collections: typeof import('../src/db');
let assignmentWrites = 0;
let patReads = 0;
const routes: Record<string, new () => any> = {};
const events: Record<string, (...args: unknown[]) => Promise<void> | void> = {};

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri(), { monitorCommands: true }).connect();
    client.on('commandStarted', ({ command }) => {
        if (command.update === 'tasks.assignments') assignmentWrites++;
        if (command.find === 'tasks.score_pat') patReads++;
    });
    const db = client.db('task_progress');
    const Module = require('node:module');
    const original = Module._load;
    const hydro = {
        ...require('@hydrooj/framework'),
        ...require('@hydrooj/common'),
        db,
        ObjectId,
        DocumentModel: { TYPE_CONTEST: 30, collStatus: db.collection('contest_status') },
        UserModel: { getList: async () => ({ [uid]: { uname: 'tester' } }) },
        Handler: class {
            response = {};
            checkPriv() {}
            url(name: string) { return name; }
        },
        param: () => () => undefined,
        OplogModel: { log: async () => undefined },
    };
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.includes('/krypton-tasks/src/')) {
                if (request === 'hydrooj') return hydro;
                if (request === '@hydrooj/krypton-userbind') return { userBindModel };
            }
            return original.call(this, request, parent, isMain);
        };
        collections = require('../src/db');
        model = require('../src/model').taskModel;
        require('../src/handler').applyHandlers({
            Route(name: string, _path: string, ctor: new () => unknown) { routes[name] = ctor; },
        });
        require('../src/hooks').attachHooks({
            on(event: string, listener: typeof events[string]) { events[event] = listener; },
        });
    } finally {
        Module._load = original;
    }
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    for (const collection of await client.db('task_progress').collections()) await collection.deleteMany({});
    assignmentWrites = 0;
    patReads = 0;
});

function handler(route: string, userId = uid, admin = false) {
    const instance = new routes[route]();
    instance.user = { _id: userId, uname: 'tester', hasPerm: () => admin, hasPriv: () => admin };
    return instance;
}

function task(extra: Partial<TaskDoc> = {}) {
    return model.createTask(domainId, 1, { title: 'PAT', graph, ...extra });
}

it('keeps the oldest public task visible and claimable behind 500 other-school tasks, including admin pages past row 200', async () => {
    const first = await task({ tags: ['public'] });
    const template = await collections.tasksColl.findOne({ _id: first });
    assert.ok(template);
    const access = { type: 'school' as const, targetId: new ObjectId() };
    const restricted = Array.from({ length: 500 }, (_, index) => ({
        ...template, _id: new ObjectId(), title: `private-${index}`, tags: ['private'], access,
    }));
    await collections.tasksColl.insertMany(restricted);

    const center = handler('tasks_center');
    await center.get({ domainId });
    assert.equal(center.response.body.count, 1);
    assert.deepEqual(center.response.body.tagOptions, ['public']);
    assert.ok(first.equals(center.response.body.tasks[0]._id));

    const detail = handler('tasks_detail');
    await assert.rejects(detail.postClaim({ domainId }, restricted[0]._id), (error: any) => error.params[2] === '无权认领此任务');
    await assert.rejects(detail.get({ domainId }, restricted[0]._id), (error: Error) => error.name === 'NotFoundError');
    await detail.postClaim({ domainId }, first);
    assert.equal((await model.getTaskAssignments(domainId, first)).length, 1);

    const admin = handler('admin_tasks', 1, true);
    await admin.get({ domainId }, 21);
    assert.equal(admin.response.body.pageCount, 21);
    assert.equal(admin.response.body.tasks.length, 21);
    assert.ok(first.equals(admin.response.body.tasks.at(-1)._id));
    await admin.get({ domainId }, 21, 'pat', 'public');
    assert.equal(admin.response.body.page, 1);
    assert.equal(admin.response.body.count, 1);
    assert.equal(admin.response.body.tasks[0].currentAssignments, 1);
    const creator = handler('admin_tasks', uid);
    await creator.get({ domainId });
    assert.equal(creator.response.body.count, 0);
    assert.deepEqual(creator.response.body.tagOptions, []);
});

it('shares school, group, grade and active restrictions between searches and claims', async () => {
    const center = handler('tasks_center');
    const detail = handler('tasks_detail');
    const school = await task({ title: 'A', access: { type: 'school', targetId: student.schoolId } });
    const group = await task({ title: 'B', access: { type: 'user_group', targetId: student.groupIds[0] } });
    const grade = await task({ title: 'C', description: 'C++', tags: ['grade'], access: { type: 'grade', years: [2025, 2026] } });
    const other = await task({ access: { type: 'grade', years: [2024] } });
    const inactive = await task({ isActive: false });
    const closed = await task({ title: 'D', claimEndAt: new Date(0) });
    const upcoming = await task({ title: 'E', claimStartAt: new Date(Date.now() + 86400000) });
    await center.get({ domainId }, 1, '', '', true);
    assert.deepEqual(center.response.body.tasks.map((t: TaskDoc) => t.title), ['A', 'B', 'C', 'E', 'D']);
    await center.get({ domainId }, 1, 'c++', 'grade');
    assert.equal(center.response.body.count, 1);
    assert.ok(grade.equals(center.response.body.tasks[0]._id));

    for (const id of [school, group, grade]) await detail.postClaim({ domainId }, id);
    for (const id of [other, inactive, closed, upcoming]) await assert.rejects(detail.postClaim({ domainId }, id));
    const unbound = handler('tasks_center', 11);
    await unbound.get({ domainId });
    assert.equal(unbound.response.body.count, 2);
    const manager = handler('tasks_center', 1, true);
    await manager.get({ domainId }, 1, '', '', true);
    assert.equal(manager.response.body.count, 7);
});

it('sorts all matching tasks before pagination and only returns assignment state for the current page', async () => {
    const id = await task({ title: 'A' });
    await model.assignTask(domainId, id, uid, 0);
    for (let i = 0; i < 24; i++) await task({ title: `Z-${i}` });
    const center = handler('tasks_center');
    await center.get({ domainId });
    assert.equal(center.response.body.tasks.length, 24);
    assert.deepEqual(center.response.body.assignmentMap, {});
    await center.get({ domainId }, 2);
    assert.equal(center.response.body.tasks.length, 1);
    assert.equal(center.response.body.tasks[0].title, 'A');
    assert.equal(center.response.body.assignmentMap[String(id)].status, 'pending');
});

it('refreshes my tasks after recording, deleting and importing PAT scores without unfreezing a completed task', async () => {
    const id = await task();
    await model.assignTask(domainId, id, uid, 0);
    const mine = handler('tasks_my');
    const admin = handler('admin_tasks_scores', 1, true);
    async function read() {
        await mine.get({ domainId });
        const row: TaskAssignmentDoc = mine.response.body.assignments[0];
        return [row.status, row.progress.p.current, row.progress.p.target];
    }
    assert.deepEqual(await read(), ['pending', 0, 60]);
    await admin.postPat({ domainId }, 'S1', 'advanced', 2026, 'winter', 40);
    assert.deepEqual(await read(), ['pending', 40, 60]);
    const score = await collections.patScoreColl.findOne({ domainId });
    assert.ok(score);
    await admin.postPatDelete({ domainId }, score._id);
    assert.deepEqual(await read(), ['pending', 0, 60]);
    await admin.postPatImport({ domainId }, 'S1,advanced,2026,winter,50');
    assert.deepEqual(await read(), ['pending', 50, 60]);
    await handler('scores_api_pat').postUpsert({ domainId }, 'S1', 'advanced', 2026, 'winter', 90);
    assert.deepEqual(await read(), ['completed', 90, 60]);
    await admin.postPat({ domainId }, 'S1', 'advanced', 2026, 'winter', 0);
    assert.deepEqual(await read(), ['completed', 90, 60]);
});

it('refreshes attendance and group membership on student and teacher lists while reusing unchanged score checks', async () => {
    const group = new ObjectId();
    const id = await task({
        graph: {
            nodes: [
                ...graph.nodes,
                { id: 'attend', type: 'task', position: { x: 1, y: 1 }, presetId: 'contest_participate', params: { count: 1 } },
                { id: 'group', type: 'task', position: { x: 1, y: 2 }, presetId: 'group_membership', params: { targetId: group } },
            ],
            edges: [
                { id: 'a', from: 's', to: 'p' },
                { id: 'b', from: 'p', to: 'attend' },
                { id: 'c', from: 'attend', to: 'group' },
                { id: 'd', from: 'group', to: 'e' },
            ],
        },
    });
    await model.assignTask(domainId, id, uid, 0);
    await handler('admin_tasks_scores', 1, true).postPat({ domainId }, 'S1', 'advanced', 2026, 'winter', 75);
    const mine = handler('tasks_my');
    await mine.get({ domainId });
    assert.equal(mine.response.body.assignments[0].progress.attend.current, 0);
    assert.equal(mine.response.body.assignments[0].progress.group.current, 0);
    assert.equal(patReads, 1);
    const initialWrites = assignmentWrites;
    await mine.get({ domainId });
    assert.equal(assignmentWrites, initialWrites);

    await client.db('task_progress').collection('contest_status').insertOne({ domainId, uid, docType: 30, docId: new ObjectId(), attend: 1 });
    await mine.get({ domainId });
    assert.equal(mine.response.body.assignments[0].progress.attend.current, 1);
    assert.equal(mine.response.body.assignments[0].status, 'pending');

    const stats = handler('admin_tasks_stats', 1, true);
    student.groupIds.push(group);
    try {
        await stats.get({ domainId }, id);
        assert.equal(stats.response.body.assignments[0].status, 'completed');
        assert.equal(stats.response.body.assignments[0].progress.group.current, 1);
    } finally {
        student.groupIds.pop();
    }
    await mine.get({ domainId });
    assert.equal(mine.response.body.assignments[0].status, 'completed');
    assert.equal(patReads, 1);
});

it('invalidates only the bound user after each GPLT and CSP write, including partial imports and token APIs', async () => {
    const taskId = await task();
    const target = await model.assignTask(domainId, taskId, uid, 0);
    const other = await model.assignTask(domainId, taskId, uid + 1, 0);
    const admin = handler('admin_tasks_scores', 1, true);
    const { assignmentsColl, gpltScoreColl, cspScoreColl } = collections;
    async function verify(write: () => Promise<void>) {
        await assignmentsColl.updateMany({}, { $set: { progressUpdatedAt: new Date() } });
        await write();
        assert.equal((await model.getAssignment(domainId, target))?.progressUpdatedAt, null);
        assert.ok((await model.getAssignment(domainId, other))?.progressUpdatedAt);
    }
    await verify(() => admin.postGplt({ domainId }, 'S1', 'school', 2026, 60, 3));
    await verify(() => admin.postGpltImport({ domainId }, 'S1,school,2026,80\nmissing,school,2026,91'));
    const gplt = await gpltScoreColl.findOne({ domainId });
    assert.equal(gplt?.rank, 3);
    assert.equal(gplt.score, 80);
    await verify(() => handler('scores_api_gplt').postUpsert({ domainId }, 'S1', 'school', 2026, 91, 1));
    await verify(() => admin.postGpltDelete({ domainId }, gplt._id));
    await verify(() => admin.postCsp({ domainId }, 'S1', 31, 60));
    await verify(() => admin.postCspImport({ domainId }, 'S1,31,80'));
    const csp = await cspScoreColl.findOne({ domainId });
    assert.equal(csp?.score, 80);
    await verify(() => handler('scores_api_csp').postUpsert({ domainId }, 'S1', 31, 91));
    await verify(() => admin.postCspDelete({ domainId }, csp._id));
});

it('ignores 20 judge progress messages, waits for the committed result and still invalidates on rejudge and cancellation', async () => {
    const row = { domainId, uid, _id: new ObjectId(), status: STATUS.STATUS_ACCEPTED };
    const change = events['record/change'];
    for (let i = 0; i < 20; i++) await change(row, null, null, { key: 'next' });
    await change({ ...row, status: STATUS.STATUS_JUDGING });
    await change(row, null, null, { key: 'end' });
    assert.equal(assignmentWrites, 0);
    await events['record/judge'](row);
    assert.equal(assignmentWrites, 1);
    await change({ ...row, status: STATUS.STATUS_WAITING });
    await change({ ...row, status: STATUS.STATUS_CANCELED });
    await change(row);
    assert.equal(assignmentWrites, 4);
});

it('reports the affected student if a score write succeeds but marking progress stale fails', async (t) => {
    const failure = new Error('assignment update failed');
    const log = t.mock.method(console, 'error', () => undefined);
    t.mock.method(model, 'markUserAssignmentsStale', async () => { throw failure; });
    const admin = handler('admin_tasks_scores', 1, true);
    await assert.rejects(admin.postPat({ domainId }, 'S1', 'advanced', 2026, 'winter', 88), failure);
    assert.equal((await collections.patScoreColl.findOne({ domainId }))?.score, 88);
    assert.deepEqual(log.mock.calls[0].arguments.slice(1), [{ domainId, uid, studentDocId: student._id }, failure]);
});

it('reports invalidation failures with the event, domain, user and record', async (t) => {
    const failure = new Error('database write failed');
    const log = t.mock.method(console, 'error', () => undefined);
    t.mock.method(model, 'markUserAssignmentsStale', async () => { throw failure; });
    const rid = new ObjectId();
    await assert.rejects(async () => events['record/judge']({ domainId, uid, _id: rid }), failure);
    assert.deepEqual(log.mock.calls[0].arguments.slice(1), [{ event: 'record/judge', domainId, uid, rid }, failure]);
});
