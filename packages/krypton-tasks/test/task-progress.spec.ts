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
    listSchools: async () => [],
    listUserGroups: async () => [],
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
    const ContestNotFoundError = class extends Error {};
    const hydro = {
        ...require('@hydrooj/framework'),
        ...require('@hydrooj/common'),
        db,
        ObjectId,
        ContestNotFoundError,
        ContestModel: {
            RULES: {
                oi: {
                    statusSort: { score: -1 },
                    stat: (_tdoc: unknown, journal: Array<{ score?: number }>) => ({
                        score: journal.length ? (journal[journal.length - 1].score ?? 0) : 0,
                    }),
                },
            },
            async get(targetDomain: string, docId: ObjectId) {
                const doc = await db.collection('document').findOne({ domainId: targetDomain, docType: 30, docId });
                if (!doc) throw new ContestNotFoundError('contest not found');
                return doc;
            },
        },
        ProblemModel: {
            assertProblemAclDomain: () => undefined,
        },
        TrainingModel: require('../../hydrooj/src/lib/training-kind'),
        listCanonicalProblemTagOptions: async () => [],
        listAttachableGroups: async () => [],
        describeGroupRefs: async () => [],
        DocumentModel: {
            TYPE_PROBLEM: 10,
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            coll: db.collection('document'),
            collStatus: db.collection('contest_status'),
        },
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
    instance.domain = { _id: domainId };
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

it('evaluates exam_finalized by paperFinalizedAt / setRoundClosedAt instead of journal length and ranks setConfig contests cleanly', async () => {
    const { createDraftConfig } = require('@hydrooj/common');
    const docsColl = client.db('task_progress').collection('document');
    const statusColl = client.db('task_progress').collection('contest_status');

    const legacyExamId = new ObjectId();
    const setExamId = new ObjectId();
    const setContestId = new ObjectId();

    const setExamCfg = createDraftConfig('exam');
    setExamCfg.publication = 'published';
    const setContestAcmCfg = createDraftConfig('contest');
    setContestAcmCfg.publication = 'published';
    setContestAcmCfg.settings.codePolicy = 'acm';

    await docsColl.insertMany([
        { _id: new ObjectId(), domainId, docType: 30, docId: legacyExamId, title: '传统期中考试', rule: 'exam' },
        { _id: new ObjectId(), domainId, docType: 30, docId: setExamId, title: '新题集考试', rule: 'exam', setConfig: setExamCfg },
        { _id: new ObjectId(), domainId, docType: 30, docId: setContestId, title: '新题集竞赛', rule: 'contest', setConfig: setContestAcmCfg },
    ]);

    const tLegacy = await task({
        title: 'Legacy Exam Task',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'ex', type: 'task', position: { x: 0, y: 1 }, presetId: 'exam_finalized', params: { contestId: legacyExamId } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'ex' }, { id: 'b', from: 'ex', to: 'e' }],
        },
    });
    const tSetExam = await task({
        title: 'SetConfig Exam Task',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'ex', type: 'task', position: { x: 0, y: 1 }, presetId: 'exam_finalized', params: { contestId: setExamId } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'ex' }, { id: 'b', from: 'ex', to: 'e' }],
        },
    });
    const tSetRank = await task({
        title: 'SetConfig Contest Rank Task',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'rk', type: 'task', position: { x: 0, y: 1 }, presetId: 'contest_rank_top_n', params: { contestId: setContestId, topN: 1 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'rk' }, { id: 'b', from: 'rk', to: 'e' }],
        },
    });

    await model.assignTask(domainId, tLegacy, uid, 1);
    await model.assignTask(domainId, tSetExam, uid, 1);
    await model.assignTask(domainId, tSetRank, uid, 1);

    // 1. In-progress legacy exam with journal entry but NO paperFinalizedAt must NOT complete.
    //    Open setConfig exam round without setRoundClosedAt must NOT complete.
    //    Unranked participant (uid 99) has higher score than uid, so uid must rank #1!
    await statusColl.insertMany([
        { domainId, docType: 30, docId: legacyExamId, uid, attend: 1, journal: [{ pid: 1, rid: new ObjectId() }] },
        { domainId, docType: 30, docId: setExamId, uid, attend: 1, setRoundId: new ObjectId(), journal: [{ pid: 1, rid: new ObjectId() }] },
        { domainId, docType: 30, docId: setContestId, uid: 99, attend: 1, unrank: true, score: 4, accept: 4, time: 10 },
        { domainId, docType: 30, docId: setContestId, uid, attend: 1, score: 3, accept: 3, time: 200 },
        { domainId, docType: 30, docId: setContestId, uid: uid + 1, attend: 1, score: 3, accept: 3, time: 300 },
    ]);

    const mine = handler('tasks_my');
    await mine.get({ domainId });
    const byTaskId = new Map<string, TaskAssignmentDoc>();
    for (const a of mine.response.body.assignments as TaskAssignmentDoc[]) {
        byTaskId.set(String(a.taskId), a);
    }

    assert.equal(byTaskId.get(String(tLegacy))?.progress.ex.completed, false, 'unfinalized legacy exam with journal must stay incomplete');
    assert.equal(byTaskId.get(String(tSetExam))?.progress.ex.completed, false, 'open setConfig exam round must stay incomplete');
    assert.equal(byTaskId.get(String(tSetRank))?.progress.rk.completed, true, 'uid should be rank #1 ignoring unrank participant without throwing');

    // 2. Finalize blank legacy exam with paperFinalizedAt, and close setConfig exam round with setRoundClosedAt (empty journal)
    await statusColl.updateOne(
        { domainId, docType: 30, docId: legacyExamId, uid },
        { $set: { journal: [], paperFinalizedAt: new Date() } },
    );
    await statusColl.updateOne(
        { domainId, docType: 30, docId: setExamId, uid },
        { $set: { journal: [], setRoundClosedAt: new Date() } },
    );

    const statsLegacy = handler('admin_tasks_stats', 1, true);
    await statsLegacy.get({ domainId }, tLegacy);
    assert.equal(statsLegacy.response.body.assignments[0].progress.ex.completed, true, 'blank finalized legacy exam must pass');

    const statsSetExam = handler('admin_tasks_stats', 1, true);
    await statsSetExam.get({ domainId }, tSetExam);
    assert.equal(statsSetExam.response.body.assignments[0].progress.ex.completed, true, 'closed setConfig exam round must pass');
});

it('computes training_progress dynamically for ordinary and integrity sets, excludes courses, and filters AdminTasksEditHandler.get', async () => {
    const { createDraftConfig } = require('@hydrooj/common');
    const docsColl = client.db('task_progress').collection('document');
    const statusColl = client.db('task_progress').collection('contest_status');
    const integrityColl = client.db('task_progress').collection('practice.integrityRevisions');
    const completionColl = client.db('task_progress').collection('practice.contextualCompletions');

    const ordinarySetId = new ObjectId();
    const integritySetId = new ObjectId();
    const courseId = new ObjectId();
    const hwSetId = new ObjectId();
    const examSetId = new ObjectId();
    const legacyHwId = new ObjectId();

    const hwCfg = createDraftConfig('homework');
    const examCfg = createDraftConfig('exam');

    await docsColl.insertMany([
        {
            _id: new ObjectId(),
            domainId,
            docType: 40,
            docId: ordinarySetId,
            title: '基础题单',
            kind: 'problem_set',
            dag: [
                { _id: 1, title: '阶段一', pids: [1001, 1002], requireNids: [] },
                { _id: 2, title: '阶段二', pids: [1003], requireNids: [1] },
            ],
        },
        {
            _id: new ObjectId(),
            domainId,
            docType: 40,
            docId: integritySetId,
            title: '真实性题单',
            kind: 'problem_set',
            dag: [{ _id: 1, title: '唯一阶段', pids: [2001], requireNids: [] }],
        },
        {
            _id: new ObjectId(),
            domainId,
            docType: 40,
            docId: courseId,
            title: '不应出现的课程',
            kind: 'course',
            dag: [{ _id: 1, title: '第一章', pids: [1001], requireNids: [] }],
        },
        { _id: new ObjectId(), domainId, docType: 30, docId: hwSetId, title: '题集作业', rule: 'contest', setConfig: hwCfg },
        { _id: new ObjectId(), domainId, docType: 30, docId: examSetId, title: '题集考试', rule: 'homework', setConfig: examCfg },
        { _id: new ObjectId(), domainId, docType: 30, docId: legacyHwId, title: '旧版作业', rule: 'homework' },
    ]);

    const tOrdinary = await task({
        title: 'Ordinary ProblemSet',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'tr', type: 'task', position: { x: 0, y: 1 }, presetId: 'training_progress', params: { trainingId: ordinarySetId, stages: 1 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'tr' }, { id: 'b', from: 'tr', to: 'e' }],
        },
    });
    const tIntegrity = await task({
        title: 'Integrity ProblemSet',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'tr', type: 'task', position: { x: 0, y: 1 }, presetId: 'training_progress', params: { trainingId: integritySetId, stages: 1 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'tr' }, { id: 'b', from: 'tr', to: 'e' }],
        },
    });
    const tCourse = await task({
        title: 'Course Rejected',
        graph: {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'tr', type: 'task', position: { x: 0, y: 1 }, presetId: 'training_progress', params: { trainingId: courseId, stages: 1 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [{ id: 'a', from: 's', to: 'tr' }, { id: 'b', from: 'tr', to: 'e' }],
        },
    });

    await model.assignTask(domainId, tOrdinary, uid, 1);
    await model.assignTask(domainId, tIntegrity, uid, 1);
    await model.assignTask(domainId, tCourse, uid, 1);

    // Enrolled (no tsdoc.done field!), AC'd stage-1 problems [1001, 1002] AND raw AC on [2001]
    await statusColl.insertMany([
        { domainId, docType: 40, docId: ordinarySetId, uid, enroll: 1 },
        { domainId, docType: 40, docId: integritySetId, uid, enroll: 1 },
        { domainId, docType: 40, docId: courseId, uid, enroll: 1 },
        { domainId, docType: 10, docId: 1001, uid, status: STATUS.STATUS_ACCEPTED },
        { domainId, docType: 10, docId: 1002, uid, status: STATUS.STATUS_ACCEPTED },
        { domainId, docType: 10, docId: 2001, uid, status: STATUS.STATUS_ACCEPTED },
    ]);
    await integrityColl.insertOne({
        _id: new ObjectId(),
        domainId,
        containerKind: 'problemSet',
        containerId: integritySetId,
        revision: 1,
        state: 'published',
    });

    const sOrd = handler('admin_tasks_stats', 1, true);
    await sOrd.get({ domainId }, tOrdinary);
    assert.equal(sOrd.response.body.assignments[0].progress.tr.current, 1);
    assert.equal(sOrd.response.body.assignments[0].progress.tr.completed, true);

    const sInt = handler('admin_tasks_stats', 1, true);
    await sInt.get({ domainId }, tIntegrity);
    assert.equal(sInt.response.body.assignments[0].progress.tr.completed, false, 'integrity set ignores raw TYPE_PROBLEM AC');

    await completionColl.insertOne({
        _id: new ObjectId(),
        domainId,
        uid,
        containerKind: 'problemSet',
        containerId: integritySetId,
        scopeKind: 'stage',
        scopeId: 1,
        pid: 2001,
    });
    await model.markUserAssignmentsStale(domainId, uid);
    const sIntDone = handler('admin_tasks_stats', 1, true);
    await sIntDone.get({ domainId }, tIntegrity);
    assert.equal(sIntDone.response.body.assignments[0].progress.tr.completed, true, 'contextual completion completes integrity stage');

    const sCourse = handler('admin_tasks_stats', 1, true);
    await sCourse.get({ domainId }, tCourse);
    assert.equal(sCourse.response.body.assignments[0].progress.tr.completed, false);
    assert.equal(sCourse.response.body.assignments[0].progress.tr.details, 'Training 不存在');

    const edit = handler('admin_tasks_edit', 1, true);
    await edit.get({ domainId });
    assert.deepEqual(
        edit.response.body.trainings.map((t: any) => t.title).sort(),
        ['基础题单', '真实性题单'],
    );
    assert.deepEqual(
        edit.response.body.homeworks.map((h: any) => h.title).sort(),
        ['旧版作业', '题集作业'],
    );
});

it('filters AdminTasksStatsHandler CSV export by validated status query param', async () => {
    const tid = await task({ title: 'Stats CSV Filter', admissionMode: 'quota', quota: 2 });
    const aPending = await model.assignTask(domainId, tid, uid, 1);
    const aQualified = await model.assignTask(domainId, tid, uid + 1, 1);
    const aAdmitted = await model.assignTask(domainId, tid, uid + 2, 1);
    await collections.assignmentsColl.updateOne({ _id: aPending }, { $set: { status: 'pending', progressUpdatedAt: new Date() } });
    await collections.assignmentsColl.updateOne({ _id: aQualified }, { $set: { status: 'qualified', progressUpdatedAt: new Date() } });
    await collections.assignmentsColl.updateOne({ _id: aAdmitted }, { $set: { status: 'admitted', progressUpdatedAt: new Date() } });

    const statsAdmitted = handler('admin_tasks_stats', 1, true);
    await statsAdmitted.get({ domainId }, tid, 'csv', 'admitted');
    assert.equal(statsAdmitted.response.body.includes(`"${uid + 2}"`), true);
    assert.equal(statsAdmitted.response.body.includes(`"${uid + 1}"`), false);
    assert.equal(statsAdmitted.response.body.includes(`"${uid}"`), false);

    const statsQualified = handler('admin_tasks_stats', 1, true);
    await statsQualified.get({ domainId }, tid, 'csv', 'qualified');
    assert.equal(statsQualified.response.body.includes(`"${uid + 1}"`), true);
    assert.equal(statsQualified.response.body.includes(`"${uid + 2}"`), false);

    const statsInvalid = handler('admin_tasks_stats', 1, true);
    await assert.rejects(
        () => statsInvalid.get({ domainId }, tid, 'csv', 'bogus'),
        (err: any) => err?.name === 'ValidationError',
    );
});
