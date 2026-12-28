import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, it } from 'node:test';

const Module = require('module');
const handlerPath = require.resolve('../src/handler.ts');
const originalLoad = Module._load;

const groupId = new ObjectId();
const schoolId = new ObjectId();
const taskId = new ObjectId();
const pending = { _id: new ObjectId(), taskId, status: 'pending', progressUpdatedAt: null, userId: 7 };
const completed = { ...pending, status: 'completed' };
const previous = { ...completed, _id: new ObjectId(), taskId: new ObjectId() };
let reads = 0;
let checks: ObjectId[] = [];
let progressFailure: Error | null = null;
const queries: unknown[] = [];
const calls = {
    getTask: 0,
    assignmentFilter: null as unknown,
    groupArgs: null as any,
    oplog: null as any,
};

const taskModel = {
    assignTask: async (_domain: string, _tid: ObjectId, _uid: number) => new ObjectId(),
    async getUserAssignments() {
        reads++;
        return checks.length ? [previous, completed] : [previous, pending];
    },
    async checkTaskCompletion(domainId: string, id: ObjectId) {
        checks.push(id);
        if (progressFailure) throw progressFailure;
    },
    async getTask() {
        calls.getTask++;
        return { _id: new ObjectId(), title: '任务', graph: { nodes: [], edges: [] } };
    },
    async getTaskAssignments(_domainId: string, _tid: ObjectId, filter: unknown) {
        calls.assignmentFilter = filter;
        if (progressFailure) return [pending];
        return [{ ...previous, userId: 42 }, pending, { ...completed, _id: new ObjectId(), userId: 42 }];
    },
};

const userBindModel = {
    async listSchools() {
        return [{ _id: schoolId, name: '本校' }];
    },
    async listStudents() {
        return { docs: [42, 7, 55].map((boundUserId) => ({ boundUserId })) };
    },
    async createGroupFromBoundUsers(...args: any[]) {
        calls.groupArgs = args;
        const result = {
            group: { _id: groupId, schoolId },
            memberCount: 2,
        };
        await args[5](result);
        return result;
    },
};

class FakeForbiddenError extends Error {
    code = 403;
}

class FakeHandler {
    user: any;
    response: Record<string, any> = {};

    checkPriv(priv: number) {
        if (!this.user.hasPriv(priv)) throw new FakeForbiddenError('forbidden');
    }

    url(name: string, params: Record<string, any>) {
        if (name === 'admin_userbind_group_detail') return `/admin/userbind/groups/${params.groupId.toHexString()}`;
        return '/';
    }
}

const typeToken: any = () => typeToken;
const Types = new Proxy({}, { get: () => typeToken });
const param = () => () => undefined;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === handlerPath) {
        if (request === 'hydrooj') {
            return {
                Context: class {},
                DocumentModel: { TYPE_CONTEST: 30, TYPE_TRAINING: 40, coll: {} },
                ForbiddenError: FakeForbiddenError,
                Handler: FakeHandler,
                NotFoundError: class extends Error {},
                ObjectId,
                OplogModel: {
                    log: async (_handler: unknown, event: string, payload: unknown) => {
                        calls.oplog = { event, payload };
                    },
                },
                param,
                PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
                ProblemModel: {},
                requireAuthToken: async () => ({}),
                Types,
                localizedErrorText: (strings: TemplateStringsArray, ...values: unknown[]) =>
                    strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), ''),
                UserModel: {
                    getList: async () => ({
                        7: { _id: 7, uname: 'seven' },
                        42: { _id: 42, uname: 'forty-two' },
                        55: { _id: 55, uname: 'fifty-five' },
                    }),
                },
                ValidationError: class extends Error {},
            };
        }
        if (request === '@hydrooj/krypton-userbind') return { userBindModel };
        if (request === './auth') {
            return {
                canCreateTask: () => true,
                canManageAllTasks: () => false,
                canModifyTask: () => true,
            };
        }
        if (request === './db') {
            return {
                tasksColl: {
                    find(query: unknown) {
                        queries.push(query);
                        return { toArray: async () => [{ _id: taskId, title: '任务' }] };
                    },
                },
            };
        }
        if (request === './model') return { taskModel };
        if (request === './presets') return { presetSummaries: () => [] };
        if (request === './types') return { emptyTaskGraph: () => ({ nodes: [], edges: [] }) };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let AdminTasksStatsHandler: any;
let AdminTasksAssignHandler: new () => FakeHandler & {
    postBatch(args: { domainId: string }, tid: ObjectId, scope: string, targetId: string): Promise<void>;
};
let MyTasksHandler: new () => FakeHandler & { get(args: { domainId: string }): Promise<void> };
try {
    delete require.cache[handlerPath];
    ({ AdminTasksStatsHandler, AdminTasksAssignHandler } = require(handlerPath));
    require(handlerPath).applyHandlers({
        Route(name: string, path: string, ctor: typeof MyTasksHandler) {
            if (name === 'tasks_my') MyTasksHandler = ctor;
        },
    });
} finally {
    Module._load = originalLoad;
}

function handler(isAdmin: boolean) {
    const instance = Reflect.construct(AdminTasksStatsHandler, []) as FakeHandler;
    instance.user = { _id: 2, hasPriv: (priv: number) => isAdmin && priv === 1 };
    instance.response = {};
    return instance as any;
}

async function captureFailure(run: Promise<unknown>): Promise<any> {
    try {
        await run;
        return null;
    } catch (error) {
        return error;
    }
}

beforeEach(() => {
    reads = 0;
    checks = [];
    queries.length = 0;
    progressFailure = null;
    calls.getTask = 0;
    calls.assignmentFilter = null;
    calls.groupArgs = null;
    calls.oplog = null;
});

describe('task progress reads', () => {
    it('only reloads after checking pending progress and batches task lookups', async () => {
        const instance = new MyTasksHandler();
        instance.user = { _id: 7, hasPriv: () => true };
        await instance.get({ domainId: 'school' });
        expect(checks).to.deep.equal([pending._id]);
        expect(reads).to.equal(2);
        expect(queries).to.deep.equal([{ domainId: 'school', _id: { $in: [previous.taskId, taskId] } }]);
        expect(instance.response.body.tasks[taskId.toHexString()].title).to.equal('任务');
        expect(instance.response.body.assignments).to.deep.equal([previous, completed]);
        await instance.get({ domainId: 'school' });
        expect(reads).to.equal(3);
    });

    it('stops the student page and CSV export on progress failures', async (t) => {
        const log = t.mock.method(console, 'error', () => undefined);
        progressFailure = new Error('checker failed');
        const instance = new MyTasksHandler();
        instance.user = { _id: 7, hasPriv: () => true };
        expect(await captureFailure(instance.get({ domainId: 'school' }))).to.equal(progressFailure);
        expect(await captureFailure(handler(true).get({ domainId: 'school' }, taskId, 'csv'))).to.equal(progressFailure);
        expect(checks).to.deep.equal([pending._id, pending._id]);
        expect(log.mock.calls.map((call) => call.arguments[1])).to.deep.equal([
            { domainId: 'school', assignmentId: pending._id },
            { domainId: 'school', assignmentId: pending._id },
        ]);
    });
});

describe('task batch writes', () => {
    it('stops on a failed assignment and records how many succeeded', async (t) => {
        const log = t.mock.method(console, 'error', () => undefined);
        const error = new Error('assignment failed');
        const assign = t.mock.method(taskModel, 'assignTask', async (_domain, _tid, uid) => {
            if (uid === 7) throw error;
            return new ObjectId();
        });
        const instance = new AdminTasksAssignHandler();
        instance.user = { _id: 2, hasPriv: (priv: number) => priv === 1 };
        const job = instance.postBatch({ domainId: 'school' }, taskId, 'school', schoolId.toHexString());
        expect(await captureFailure(job)).to.equal(error);
        expect(assign.mock.calls.map((call) => call.arguments[2])).to.deep.equal([42, 7]);
        expect(log.mock.calls[0].arguments[2]).to.equal(error);
        expect(calls.oplog).to.deep.equal({
            event: 'tasks.assign_batch_failed',
            payload: { taskId, scope: 'school', count: 1, total: 3, failedTarget: 7 },
        });
        expect(instance.response.redirect).to.equal(undefined);
    });

    it('reports the failed recheck and retains the success audit on retry', async (t) => {
        const log = t.mock.method(console, 'error', () => undefined);
        const error = new Error('recheck failed');
        const check = t.mock.method(taskModel, 'checkTaskCompletion', async (_domain, id) => {
            if (id === pending._id) throw error;
        });
        const instance = handler(true);
        const run = () => instance.postRecheckAll({ domainId: 'school' }, taskId);
        expect(await captureFailure(run())).to.equal(error);
        expect(check.mock.callCount()).to.equal(2);
        expect(log.mock.calls[0].arguments[2]).to.equal(error);
        expect(check.mock.calls[0].arguments).to.deep.equal(['school', previous._id, { force: true }]);
        expect(calls.oplog).to.deep.equal({
            event: 'tasks.recheckAll_failed',
            payload: { tid: taskId.toHexString(), count: 1, total: 3, failedTarget: pending._id },
        });
        expect(instance.response.redirect).to.equal(undefined);
        check.mock.restore();
        await run();
        expect(calls.oplog).to.deep.equal({ event: 'tasks.recheckAll', payload: { tid: taskId.toHexString(), count: 3 } });
    });
});

describe('P1.6 task group export route', () => {
    it('rejects a task manager without PRIV_EDIT_SYSTEM before reading or writing', async () => {
        const error = await captureFailure(handler(false).postExportGroup({ domainId: 'system' }, new ObjectId(), '任务组'));

        expect(error).to.be.instanceOf(FakeForbiddenError);
        expect(calls.getTask).to.equal(0);
        expect(calls.groupArgs).to.equal(null);
    });

    it('derives and deduplicates members from non-cancelled assignments', async () => {
        const instance = handler(true);
        const tid = new ObjectId();
        await instance.postExportGroup({ domainId: 'system' }, tid, '任务组');

        expect(calls.assignmentFilter).to.deep.equal({ status: { $ne: 'cancelled' } });
        expect(calls.groupArgs[0]).to.equal('system');
        expect(calls.groupArgs[1]).to.equal('任务组');
        expect(calls.groupArgs[2]).to.equal(2);
        expect(calls.groupArgs[3]).to.deep.equal([
            { userId: 42, username: 'forty-two' },
            { userId: 7, username: 'seven' },
        ]);
        expect(calls.groupArgs[4]).to.deep.equal({ taskId: tid.toHexString() });
        expect(calls.groupArgs[5]).to.be.a('function');
        expect(calls.oplog).to.deep.equal({
            event: 'tasks.export_user_group',
            payload: {
                taskId: tid.toHexString(),
                groupId: groupId.toHexString(),
                schoolId: schoolId.toHexString(),
                memberCount: 2,
            },
        });
        expect(instance.response.redirect).to.equal(`/admin/userbind/groups/${groupId.toHexString()}`);
    });
});
