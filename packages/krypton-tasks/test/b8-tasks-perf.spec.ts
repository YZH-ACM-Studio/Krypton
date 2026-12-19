import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { TaskAssignmentDoc, TaskGraph } from '../src/types';

const domainId = 'b8-tasks-perf';
const schoolId = new ObjectId();
const groupId = new ObjectId();

let server: MongoMemoryServer;
let client: MongoClient;
let db: ReturnType<MongoClient['db']>;
let taskModel: typeof import('../src/model').taskModel;
let collections: typeof import('../src/db');
const routes: Record<string, new () => any> = {};

const commandCounts: Record<string, number> = {};
const collStatusProjections: Array<Record<string, unknown> | undefined> = [];
let contestGetCalls = 0;
let findStudentCalls = 0;
let findStudentsBatchCalls = 0;
let listStudentsImpl: (domain: string, filter: any) => Promise<{ docs: any[]; total?: number }> = async () => ({ docs: [], total: 0 });
let studentsByUid: Record<string, any> = {};
const contestsById = new Map<string, any>();

function resetCounters() {
    for (const k of Object.keys(commandCounts)) delete commandCounts[k];
    collStatusProjections.length = 0;
    contestGetCalls = 0;
    findStudentCalls = 0;
    findStudentsBatchCalls = 0;
}

function cmdCount(op: string, coll: string): number {
    return commandCounts[`${op}:${coll}`] || 0;
}

function makeObjectIdAtSeconds(seconds: number): ObjectId {
    return new ObjectId(`${seconds.toString(16).padStart(8, '0')}0000000000000001`);
}

function makeHandler(route: string, userId = 1, admin = true) {
    const Cls = routes[route];
    assert.ok(Cls, `missing route ${route}`);
    const instance = new Cls();
    instance.user = {
        _id: userId,
        uname: `u${userId}`,
        hasPerm: () => admin,
        hasPriv: () => admin,
    };
    instance.domain = { _id: domainId };
    return instance;
}

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri(), { monitorCommands: true }).connect();
    client.on('commandStarted', ({ commandName, command }) => {
        const target = command[commandName];
        if (typeof target === 'string') {
            const key = `${commandName}:${target}`;
            commandCounts[key] = (commandCounts[key] || 0) + 1;
            if (commandName === 'find' && target === 'document.status') {
                collStatusProjections.push(command.projection);
            }
        }
    });
    db = client.db('b8_tasks_perf');

    const Module = require('node:module');
    const original = Module._load;
    const framework = require('../../../framework/framework');
    const common = require('@hydrooj/common');

    class ContestNotFoundError extends Error {
        name = 'ContestNotFoundError';
    }

    const hydro = {
        ...framework,
        ...common,
        db,
        ObjectId,
        ContestNotFoundError,
        ContestModel: {
            async get(_domain: string, id: ObjectId) {
                contestGetCalls++;
                const found = contestsById.get(id.toHexString());
                if (!found) throw new ContestNotFoundError();
                return found;
            },
            RULES: {
                oi: {
                    statusSort: { score: -1, lastTime: 1 },
                    stat(_tdoc: any, journal: Array<{ score: number; rid: ObjectId }>) {
                        let score = 0;
                        let lastTime = 0;
                        for (const entry of journal) {
                            score = entry.score;
                            lastTime = entry.rid.getTimestamp().getTime();
                        }
                        return { score, lastTime };
                    },
                },
            },
        },
        DocumentModel: {
            TYPE_PROBLEM: 10,
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            coll: db.collection('document'),
            collStatus: db.collection('document.status'),
        },
        RecordModel: {
            coll: db.collection('record'),
        },
        UserModel: {
            async getById(_d: string, uid: number) {
                return { _id: uid, uname: `u${uid}` };
            },
            async getList(_d: string, uids: number[]) {
                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
            },
        },
        ProblemModel: {
            getMulti: () => ({ toArray: async () => [] }),
        },
        Handler: class {
            response: Record<string, any> = {};
            checkPriv() {}
            url(name: string) {
                return `/${name}`;
            }
        },
        param: () => () => undefined,
        OplogModel: { log: async () => undefined },
        assertGroupsAttachable: async () => undefined,
        describeGroupRefs: async () => [],
        listAttachableGroups: async () => [],
        parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
        listCanonicalProblemTagOptions: async () => [],
    };

    const userBindModel = {
        async findStudentByUserId(_d: string, uid: number) {
            findStudentCalls++;
            return studentsByUid[String(uid)] ?? null;
        },
        async findStudentsByUserIds(_d: string, uids: number[]) {
            findStudentsBatchCalls++;
            const out: Record<string, any> = {};
            for (const uid of uids) {
                const st = studentsByUid[String(uid)];
                if (st) out[String(uid)] = st;
            }
            return out;
        },
        async getUserGroup() {
            return { _id: groupId, schoolId, name: '集训队' };
        },
        async getSchool() {
            return { _id: schoolId, name: '测试学校' };
        },
        async listSchools() {
            return [{ _id: schoolId, name: '测试学校' }];
        },
        async listUserGroups() {
            return [{ _id: groupId, schoolId, name: '集训队' }];
        },
        async listStudents(domain: string, filter: any) {
            return listStudentsImpl(domain, filter);
        },
    };

    const srcPaths = [
        require.resolve('../src/db.ts'),
        require.resolve('../src/presets.ts'),
        require.resolve('../src/model.ts'),
        require.resolve('../src/handler.ts'),
    ];
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename.includes('/krypton-tasks/src/')) {
                if (request === 'hydrooj') return hydro;
                if (request === '@hydrooj/krypton-userbind') return { userBindModel };
            }
            return original.call(this, request, parent, isMain);
        };
        for (const p of srcPaths) delete require.cache[p];
        collections = require('../src/db');
        taskModel = require('../src/model').taskModel;
        require('../src/handler').applyHandlers({
            Route(name: string, _path: string, ctor: new () => unknown) {
                routes[name] = ctor;
            },
        });
    } finally {
        Module._load = original;
    }
    await collections.ensureIndexes();
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    for (const coll of await db.collections()) await coll.deleteMany({});
    contestsById.clear();
    studentsByUid = {};
    listStudentsImpl = async () => ({ docs: [], total: 0 });
    resetCounters();
});

describe('PERF-179: batch progress cache, projected contestUserRank, bounded concurrency, and postRecheckAll', () => {
    it('evaluates 500 students on a 500-attendee contest_rank_top_n task with 1 projected collStatus read and no redundant reload', async () => {
        const contestId = new ObjectId();
        contestsById.set(contestId.toHexString(), { _id: contestId, rule: 'oi', title: '选拔赛' });

        // 500 contest attendees: uid 1..10 tied at 300 (rank 1), uid 11..20 tied at 250 (rank 11),
        // uid 21..500 descending below 250. Each status carries a huge `detail` blob to verify projection strips it.
        const statusDocs = Array.from({ length: 500 }, (_, i) => {
            const uid = i + 1;
            const finalScore = uid <= 10 ? 300 : uid <= 20 ? 250 : 240 - Math.floor((uid - 21) / 5);
            return {
                domainId,
                docType: 30,
                docId: contestId,
                uid,
                attend: 1,
                detail: { hugeBlob: 'x'.repeat(2048) },
                // Deliberately unsorted timestamps to verify sortJournalByTime picks the latest entry!
                journal: [
                    { rid: makeObjectIdAtSeconds(1_700_000_200), score: finalScore },
                    { rid: makeObjectIdAtSeconds(1_700_000_100), score: 10 },
                    { rid: makeObjectIdAtSeconds(1_700_000_150), score: 50 },
                ],
            };
        });
        await db.collection('document.status').insertMany(statusDocs);

        const graph: TaskGraph = {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'rank', type: 'task', position: { x: 0, y: 1 }, presetId: 'contest_rank_top_n', params: { contestId, topN: 15 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [
                { id: 'e1', from: 's', to: 'rank' },
                { id: 'e2', from: 'rank', to: 'e' },
            ],
        };
        const tid = await taskModel.createTask(domainId, 1, { title: '排名任务', graph });
        const uids = Array.from({ length: 500 }, (_, i) => i + 1);
        await taskModel.assignTasksBatch(domainId, tid, uids, 1);

        resetCounters();
        const stats = makeHandler('admin_tasks_stats', 1, true);
        const start = performance.now();
        await stats.get({ domainId }, tid);
        const elapsedMs = performance.now() - start;

        assert.equal(cmdCount('find', 'document.status'), 1, 'contest ranking table must be queried ONCE per batch');
        assert.deepEqual(collStatusProjections, [{ uid: 1, journal: 1 }]);
        assert.equal(contestGetCalls, 1, 'ContestModel.get must be called ONCE per batch');
        assert.equal(cmdCount('find', 'tasks.assignments'), 1, 'must not perform a redundant load() after batch check');
        assert.ok(cmdCount('find', 'tasks.tasks') <= 2, `expected <=2 task reads, got ${cmdCount('find', 'tasks.tasks')}`);

        const byUid = new Map<number, TaskAssignmentDoc>(
            (stats.response.body.assignments as TaskAssignmentDoc[]).map((a) => [a.userId, a]),
        );
        // uid 1..10 share rank 1 (<=15 -> completed), uid 11..20 share rank 11 (<=15 -> completed), uid 21+ get rank 21 (>15 -> pending)
        assert.equal(byUid.get(1)?.status, 'completed');
        assert.equal(byUid.get(10)?.status, 'completed');
        assert.equal(byUid.get(11)?.status, 'completed');
        assert.equal(byUid.get(20)?.status, 'completed');
        assert.equal(byUid.get(21)?.status, 'pending');
        assert.match(byUid.get(11)?.progress.rank.details || '', /第 11\/500 名/);
        assert.match(byUid.get(21)?.progress.rank.details || '', /第 21\/500 名/);
        assert.ok(elapsedMs < 5000, `500-student stats took too long: ${elapsedMs.toFixed(0)}ms`);

        // postRecheckAll must skip the 20 completed assignments (without pendingStayAward),
        // still settle a completed assignment WITH pendingStayAward, and still query collStatus only ONCE.
        await collections.assignmentsColl.updateOne(
            { domainId, taskId: tid, userId: 1 },
            { $set: { pendingStayAward: true } },
        );
        resetCounters();
        await stats.postRecheckAll({ domainId }, tid);

        assert.equal(cmdCount('find', 'document.status'), 1, 'postRecheckAll must share contest rank cache across batch');
        assert.equal(await taskModel.countStayEvents(domainId, 1), 1, 'pendingStayAward on completed assignment must be delivered');
        const settled = await collections.assignmentsColl.findOne({ domainId, taskId: tid, userId: 1 });
        assert.equal(settled?.pendingStayAward, undefined);
        // Unchanged completed assignments (uid 2..20) were skipped with 0 writes; pending unchanged assignments skipped writes too.
        assert.equal(cmdCount('update', 'tasks.assignments'), 1, 'only the pendingStayAward unset write should run');
    });

    it('preloads student mappings once per batch across student-based presets', async () => {
        const graph: TaskGraph = {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'g', type: 'task', position: { x: 0, y: 1 }, presetId: 'group_membership', params: { scope: 'user_group', targetId: groupId } },
                { id: 'y', type: 'task', position: { x: 0, y: 2 }, presetId: 'enrollment_year', params: { years: [2025] } },
                { id: 'e', type: 'end', position: { x: 0, y: 3 } },
            ],
            edges: [
                { id: 'e1', from: 's', to: 'g' },
                { id: 'e2', from: 'g', to: 'y' },
                { id: 'e3', from: 'y', to: 'e' },
            ],
        };
        const tid = await taskModel.createTask(domainId, 1, { title: '条件任务', graph });
        const uids = Array.from({ length: 30 }, (_, i) => 100 + i);
        for (const uid of uids) {
            studentsByUid[String(uid)] = {
                _id: new ObjectId(),
                boundUserId: uid,
                schoolId,
                groupIds: uid % 2 === 0 ? [groupId] : [],
                enrollmentYear: 2025,
            };
        }
        await taskModel.assignTasksBatch(domainId, tid, uids, 1);

        resetCounters();
        const stats = makeHandler('admin_tasks_stats', 1, true);
        await stats.get({ domainId }, tid);

        assert.equal(findStudentCalls, 0, 'batch check must preload students instead of N individual findStudentByUserId calls');
        assert.ok(findStudentsBatchCalls >= 1);
        const rows = stats.response.body.assignments as TaskAssignmentDoc[];
        assert.equal(rows.filter((a) => a.status === 'completed').length, 15);
    });
});

describe('PERF-180: TaskDetailHandler.get honors progress cache, liveOnly, frozen qualified/admitted states, and pendingStayAward', () => {
    it('skips non-live record queries when progressUpdatedAt is set and avoids redundant getAssignment reads', async () => {
        const uid = 77;
        const graph: TaskGraph = {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'ac', type: 'task', position: { x: 0, y: 1 }, presetId: 'ac_count', params: { count: 2 } },
                { id: 'sc', type: 'task', position: { x: 0, y: 2 }, presetId: 'total_score', params: { score: 200 } },
                { id: 'e', type: 'end', position: { x: 0, y: 3 } },
            ],
            edges: [
                { id: 'e1', from: 's', to: 'ac' },
                { id: 'e2', from: 'ac', to: 'sc' },
                { id: 'e3', from: 'sc', to: 'e' },
            ],
        };
        const tid = await taskModel.createTask(domainId, 1, { title: '刷题任务', graph });
        await db.collection('record').insertOne({ _id: new ObjectId(), domainId, uid, pid: 1001, status: STATUS.STATUS_ACCEPTED, score: 100 });
        await taskModel.assignTask(domainId, tid, uid, 0);

        // First open computes initial progress (progressUpdatedAt was null).
        const detail = makeHandler('tasks_detail', uid, false);
        resetCounters();
        await detail.get({ domainId }, tid);
        assert.equal(detail.response.body.progress.ac.current, 1);
        assert.equal(detail.response.body.assignment.status, 'pending');
        assert.ok(detail.response.body.assignment.progressUpdatedAt);
        // Should not perform a trailing getAssignment findOne after checkTaskCompletion returned assignment.
        assert.equal(cmdCount('find', 'tasks.assignments'), 2, 'only initial getUserAssignments + checkTaskCompletion load, no trailing getAssignment');

        // Second open with cached progressUpdatedAt and no live presets: 0 record queries, 0 writes, 1 assignment read.
        resetCounters();
        await detail.get({ domainId }, tid);
        assert.equal(cmdCount('distinct', 'record'), 0);
        assert.equal(cmdCount('find', 'record'), 0);
        assert.equal(cmdCount('update', 'tasks.assignments'), 0);
        assert.equal(cmdCount('find', 'tasks.assignments'), 1);
        assert.equal(detail.response.body.progress.ac.current, 1);
    });

    it('uses liveOnly on cached pending tasks with live presets without re-running non-live record checks', async () => {
        const uid = 78;
        studentsByUid[String(uid)] = { _id: new ObjectId(), boundUserId: uid, schoolId, groupIds: [], enrollmentYear: 2025 };
        const graph: TaskGraph = {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'ac', type: 'task', position: { x: 0, y: 1 }, presetId: 'ac_count', params: { count: 1 } },
                { id: 'grp', type: 'task', position: { x: 0, y: 2 }, presetId: 'group_membership', params: { scope: 'user_group', targetId: groupId } },
                { id: 'e', type: 'end', position: { x: 0, y: 3 } },
            ],
            edges: [
                { id: 'e1', from: 's', to: 'ac' },
                { id: 'e2', from: 'ac', to: 'grp' },
                { id: 'e3', from: 'grp', to: 'e' },
            ],
        };
        const tid = await taskModel.createTask(domainId, 1, { title: '混合任务', graph });
        await db.collection('record').insertOne({ _id: new ObjectId(), domainId, uid, pid: 1001, status: STATUS.STATUS_ACCEPTED, score: 100 });
        await taskModel.assignTask(domainId, tid, uid, 0);

        const detail = makeHandler('tasks_detail', uid, false);
        await detail.get({ domainId }, tid);
        assert.equal(detail.response.body.progress.ac.completed, true);
        assert.equal(detail.response.body.progress.grp.completed, false);

        // Add student to group; detail GET should recheck ONLY live preset (0 record distinct queries!) and complete the task.
        studentsByUid[String(uid)].groupIds.push(groupId);
        resetCounters();
        await detail.get({ domainId }, tid);
        assert.equal(cmdCount('distinct', 'record'), 0, 'non-live ac_count must be reused via liveOnly: true');
        assert.equal(detail.response.body.assignment.status, 'completed');
        assert.equal(detail.response.body.progress.grp.completed, true);
    });

    it('never overwrites frozen progress or progressRevision for qualified/admitted quota candidates, and settles pendingStayAward on completed', async () => {
        const uid = 79;
        const graph: TaskGraph = {
            nodes: [
                { id: 's', type: 'start', position: { x: 0, y: 0 } },
                { id: 'ac', type: 'task', position: { x: 0, y: 1 }, presetId: 'ac_count', params: { count: 1 } },
                { id: 'e', type: 'end', position: { x: 0, y: 2 } },
            ],
            edges: [
                { id: 'e1', from: 's', to: 'ac' },
                { id: 'e2', from: 'ac', to: 'e' },
            ],
        };
        const tid = await taskModel.createTask(domainId, 1, { title: '配额任务', graph, admissionMode: 'quota', quota: 5, countsAsStay: true });
        await db.collection('record').insertOne({ _id: new ObjectId(), domainId, uid, pid: 1001, status: STATUS.STATUS_ACCEPTED, score: 100 });
        const aid = await taskModel.assignTask(domainId, tid, uid, 0);
        await taskModel.checkTaskCompletion(domainId, aid);

        // Remove the record so a stray recompute would mutate progress!
        await db.collection('record').deleteMany({});
        const beforeQualified = await taskModel.getAssignment(domainId, aid);
        assert.equal(beforeQualified?.status, 'qualified');

        const detail = makeHandler('tasks_detail', uid, false);
        resetCounters();
        await detail.get({ domainId }, tid);
        assert.equal(cmdCount('distinct', 'record'), 0);
        assert.equal(cmdCount('update', 'tasks.assignments'), 0);
        const afterQualified = await taskModel.getAssignment(domainId, aid);
        assert.equal(afterQualified?.progressRevision, beforeQualified?.progressRevision);
        assert.deepEqual(afterQualified?.progress, beforeQualified?.progress);

        // Same invariant in admitted state
        await taskModel.admitAssignment(domainId, tid, aid, 1);
        const beforeAdmitted = await taskModel.getAssignment(domainId, aid);
        resetCounters();
        await detail.get({ domainId }, tid);
        assert.equal(cmdCount('distinct', 'record'), 0);
        assert.equal(cmdCount('update', 'tasks.assignments'), 0);
        const afterAdmitted = await taskModel.getAssignment(domainId, aid);
        assert.equal(afterAdmitted?.progressRevision, beforeAdmitted?.progressRevision);

        // Completed with pendingStayAward must settle stay award cleanly on detail view.
        await collections.assignmentsColl.updateOne(
            { _id: aid },
            { $set: { status: 'completed', completedAt: new Date(), pendingStayAward: true } },
        );
        await detail.get({ domainId }, tid);
        assert.equal(await taskModel.countStayEvents(domainId, uid), 1);
        assert.equal(detail.response.body.assignment.pendingStayAward, undefined);
    });
});

describe('PERF-181: batched bulk assignment and full student pagination without silent 5000 truncation', () => {
    const emptyGraph: TaskGraph = {
        nodes: [
            { id: 's', type: 'start', position: { x: 0, y: 0 } },
            { id: 'e', type: 'end', position: { x: 0, y: 1 } },
        ],
        edges: [{ id: 'e1', from: 's', to: 'e' }],
    };

    it('bulk-assigns 2,000 students in one task write with batched queries/writes, upgrades self-claims, and enforces maxAssignments atomically', async () => {
        const tid = await taskModel.createTask(domainId, 1, { title: '大班任务', graph: emptyGraph, maxAssignments: 2000 });
        // Pre-create 10 self-claims (canCancel: true) and 5 admin assignments (canCancel: false)
        for (let uid = 1; uid <= 10; uid++) await taskModel.assignTask(domainId, tid, uid, 0, '自认领');
        for (let uid = 11; uid <= 15; uid++) await taskModel.assignTask(domainId, tid, uid, 2, '已锁定');

        const uids = Array.from({ length: 2000 }, (_, i) => i + 1);
        resetCounters();
        const start = performance.now();
        const res = await taskModel.assignTasksBatch(domainId, tid, uids, 9, '批量下发');
        const elapsedMs = performance.now() - start;

        assert.equal(res.total, 2000);
        assert.equal(res.created, 1985);
        assert.equal(res.upgraded, 10);
        assert.equal(res.unchanged, 5);
        assert.equal(cmdCount('find', 'tasks.tasks'), 1, 'must read task once');
        assert.equal(cmdCount('find', 'tasks.assignments'), 1, 'must read existing assignments in 1 $in query');
        assert.equal(cmdCount('aggregate', 'tasks.assignments') + cmdCount('count', 'tasks.assignments'), 1, 'must check quota once');
        assert.ok(cmdCount('insert', 'tasks.assignments') <= 2, 'must batch inserts');
        assert.equal(cmdCount('update', 'tasks.assignments'), 1, 'must batch upgrades in 1 bulkWrite');
        assert.ok(elapsedMs < 3000, `batch assign of 2000 students took too long: ${elapsedMs.toFixed(0)}ms`);

        const upgradedRow = await collections.assignmentsColl.findOne({ domainId, taskId: tid, userId: 1 });
        assert.equal(upgradedRow?.canCancel, false);
        assert.equal(upgradedRow?.assignedBy, 9);
        assert.equal(upgradedRow?.note, '批量下发');

        // Quota overflow fails atomically with 0 new inserts and 0 upgrades!
        const smallTid = await taskModel.createTask(domainId, 1, { title: '限额任务', graph: emptyGraph, maxAssignments: 3 });
        await taskModel.assignTask(domainId, smallTid, 1, 0); // self-claim (occupies 1 of 3)
        await taskModel.assignTask(domainId, smallTid, 2, 0); // self-claim (occupies 2 of 3)
        // Batch contains uid 1 (upgrade) + uid 3, 4 (2 new -> total would be 4 > 3)
        await assert.rejects(
            taskModel.assignTasksBatch(domainId, smallTid, [1, 3, 4], 9),
            (err: any) => err?.name === 'ValidationError' && err.params[2] === '该任务认领数已满',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: smallTid }), 2);
        assert.equal((await collections.assignmentsColl.findOne({ domainId, taskId: smallTid, userId: 1 }))?.canCancel, true);
    });

    it('paginates listStudents beyond 5,000 students in postBatch and fails explicitly if backend truncates short of total', async () => {
        const tid = await taskModel.createTask(domainId, 1, { title: '全校任务', graph: emptyGraph });
        const allStudents = Array.from({ length: 5250 }, (_, i) => ({ boundUserId: i + 1 }));
        let pageCalls = 0;
        listStudentsImpl = async (_domain, filter) => {
            pageCalls++;
            const skip = filter.skip || 0;
            const limit = filter.limit || 100;
            return {
                docs: allStudents.slice(skip, skip + limit),
                total: allStudents.length,
            };
        };

        const assign = makeHandler('admin_tasks_assign', 1, true);
        await assign.postBatch({ domainId }, tid, 'school', schoolId.toHexString(), 0, '全校通知');

        assert.equal(pageCalls, 6, '5250 students with pageSize=1000 must paginate across 6 pages');
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid }), 5250);

        // If a capped backend reports total > docs returned and then returns empty docs, fail closed with ValidationError!
        const tid2 = await taskModel.createTask(domainId, 1, { title: '截断检测', graph: emptyGraph });
        listStudentsImpl = async (_domain, filter) => ({
            docs: (filter.skip || 0) === 0 ? [{ boundUserId: 1 }, { boundUserId: 2 }] : [],
            total: 6000,
        });
        await assert.rejects(
            assign.postBatch({ domainId }, tid2, 'school', schoolId.toHexString(), 0, ''),
            (err: any) => err?.name === 'ValidationError',
        );
        assert.equal(await collections.assignmentsColl.countDocuments({ domainId, taskId: tid2 }), 0);
    });
});
