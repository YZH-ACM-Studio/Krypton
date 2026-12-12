import { createRequire } from 'node:module';
import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';

const framework = require('../../../framework/framework');
const Module = require('module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

const PRIV_EDIT_SYSTEM = 1;
const groupId = new ObjectId();
const schoolId = new ObjectId();
const calls = {
    admitArgs: null as any,
    assignmentFilter: null as unknown,
    confirmArgs: null as any,
    createArgs: null as any,
    groups: new Set<string>(),
    studentMemberships: 0,
    userMemberships: 0,
    oplog: [] as Array<{ event: string; payload: any }>,
    unadmitArgs: null as any,
};
let assignmentUserIds = [7, 42, 7];
let rejectCrossSchool = false;
let confirmFailure: Error | null = null;

class TaskAssignmentTransitionError extends Error {
    constructor(
        readonly reason: string,
        message: string,
    ) {
        super(message);
    }
}

const taskModel = {
    async admitAssignment(...args: any[]) {
        calls.admitArgs = args;
    },
    async getTask() {
        return { _id: new ObjectId(), title: '任务', graph: { nodes: [], edges: [] } };
    },
    async getTaskAssignments(_domainId: string, _tid: unknown, filter: unknown) {
        calls.assignmentFilter = filter;
        return assignmentUserIds.map((userId) => ({ userId }));
    },
    async confirmAssignment(...args: any[]) {
        calls.confirmArgs = args;
        if (confirmFailure) throw confirmFailure;
    },
    async unadmitAssignment(...args: any[]) {
        calls.unadmitArgs = args;
    },
};

const userBindModel = {
    async createGroupFromBoundUsers(
        _domainId: string,
        name: string,
        _createdBy: number,
        targets: Array<{ userId: number; username: string }>,
        context: { taskId: string },
        recordSuccess: (result: any) => Promise<void>,
    ) {
        calls.createArgs = { name, targets, context };
        if (rejectCrossSchool) throw new framework.ValidationError('users', null, '任务成员属于多个学校');
        if (calls.groups.has(name)) throw new framework.ValidationError('name', null, 'Group name already exists in this school');
        calls.groups.add(name);
        calls.studentMemberships = targets.length;
        calls.userMemberships = targets.length;
        const result = { group: { _id: groupId, schoolId }, memberCount: targets.length };
        await recordSuccess(result);
        return result;
    },
};

const hydroojStub = {
    ...framework,
    Context: class {},
    DocumentModel: { TYPE_CONTEST: 30, TYPE_TRAINING: 40, coll: {} },
    Handler: framework.Handler,
    ObjectId,
    OplogModel: {
        async log(_handler: unknown, event: string, payload: any) {
            calls.oplog.push({ event, payload });
        },
    },
    PRIV: { PRIV_EDIT_SYSTEM, PRIV_USER_PROFILE: 2 },
    ProblemModel: {},
    requireAuthToken: async () => ({}),
    UserModel: {
        async getList() {
            return {
                7: { _id: 7, uname: 'seven' },
                42: { _id: 42, uname: 'forty-two' },
            };
        },
    },
};

const handlerPath = require.resolve('../src/handler.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === handlerPath) {
        if (request === 'hydrooj') return hydroojStub;
        if (request === '@hydrooj/krypton-userbind') return { userBindModel };
        if (request === './auth') {
            return {
                canCreateTask: () => true,
                canManageAllTasks: () => false,
                canModifyTask: () => true,
            };
        }
        if (request === './db') return { cspScoreColl: {}, gpltScoreColl: {}, patScoreColl: {} };
        if (request === './model') return { taskModel, TaskAssignmentTransitionError };
        if (request === './presets') return { presetSummaries: () => [] };
        if (request === './types') return { emptyTaskGraph: () => ({ nodes: [], edges: [] }) };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let applyHandlers: (ctx: any) => void;
try {
    delete require.cache[handlerPath];
    ({ applyHandlers } = require(handlerPath));
} finally {
    Module._load = originalLoad;
}

const routes = new Map<string, any>();
applyHandlers({
    Route(name: string, _path: string, HandlerClass: any) {
        routes.set(name, HandlerClass);
    },
});

function adminUser() {
    return {
        _id: 2,
        hasPriv: (priv: number) => priv === PRIV_EDIT_SYSTEM,
        hasPerm: () => false,
    };
}

async function dispatchRoute(
    routeName: string,
    routeSuffix: string,
    body: Record<string, any>,
    referer = '',
    extraHeaders: Record<string, string> = {},
) {
    const tid = new ObjectId();
    const request = {
        method: 'post',
        host: 'example.test',
        hostname: 'example.test',
        ip: '127.0.0.1',
        headers: { ...extraHeaders, ...(referer ? { referer } : {}) },
        cookies: {},
        body,
        files: {},
        query: {},
        querystring: '',
        path: `/admin/tasks/${tid.toHexString()}/${routeSuffix}`,
        originalPath: `/admin/tasks/${tid.toHexString()}/${routeSuffix}`,
        params: { tid },
        referer,
        json: false,
        websocket: false,
    };
    const response = {
        body: undefined as any,
        type: '',
        status: 200,
        template: undefined as string | undefined,
        redirect: undefined as string | undefined,
        attachment() {},
        addHeader() {},
    };
    const koaContext: any = {
        method: 'POST',
        params: { tid },
        request,
        session: {},
        holdFiles: [],
        HydroContext: {
            args: { domainId: 'system', tid, ...body },
            request,
            response,
            UiContext: {},
        },
    };
    const service: any = {
        activeHandlers: new Map(),
        ctx: {
            async parallel(event: string, handler: any) {
                if (event === 'handler/create') {
                    handler.user = adminUser();
                    handler.domain = { _id: 'system' };
                    handler.checkPriv = (...privileges: number[]) => {
                        if (!privileges.every((privilege) => handler.user.hasPriv(privilege))) {
                            throw new framework.ForbiddenError('Missing privilege');
                        }
                    };
                    handler.url = (name: string, params: Record<string, any>) =>
                        name === 'admin_userbind_group_detail' ? `/admin/userbind/groups/${params.groupId.toHexString()}` : '/';
                    handler.onerror = async (error: any) => {
                        response.status = error.code || 500;
                        response.body = {
                            error: {
                                name: error.name,
                                params: error.params,
                                message: error.message,
                                stack: error.stack,
                            },
                        };
                    };
                }
            },
            async serial() {
                return undefined;
            },
        },
    };
    const savedContext = {
        plugin() {
            return {
                ctx: { server: { renderers: {} } },
                async dispose() {
                    return undefined;
                },
            };
        },
    };
    const HandlerClass = routes.get(routeName);
    await (framework.WebService.prototype as any).handleHttp.call(service, koaContext, HandlerClass, () => {}, savedContext);
    return response;
}

async function dispatch(body: Record<string, any>, referer = '') {
    return dispatchRoute('admin_tasks_stats', 'stats', body, referer);
}

async function dispatchCandidates(body: Record<string, any>, acceptJson = false) {
    return dispatchRoute('admin_tasks_candidates', 'candidates', body, '', acceptJson ? { accept: 'application/json' } : {});
}

beforeEach(() => {
    calls.admitArgs = null;
    calls.assignmentFilter = null;
    calls.confirmArgs = null;
    calls.createArgs = null;
    calls.groups.clear();
    calls.studentMemberships = 0;
    calls.userMemberships = 0;
    calls.oplog.length = 0;
    calls.unadmitArgs = null;
    assignmentUserIds = [7, 42, 7];
    rejectCrossSchool = false;
    confirmFailure = null;
});

describe('task candidate admission HTTP route', () => {
    it('rejects a malformed selection before writing any candidate', async () => {
        const aids = `${new ObjectId()},invalid ${new ObjectId()}`;
        for (const operation of ['admit', 'unadmit', 'confirm']) {
            const response = await dispatchCandidates({ operation, aids, note: '' }, true);
            expect(response.status).to.equal(403);
            expect(response.body.error.params).to.deep.equal(['aids', null, '分配记录 ID 无效']);
        }
        expect(calls.admitArgs).to.equal(null);
        expect(calls.unadmitArgs).to.equal(null);
        expect(calls.confirmArgs).to.equal(null);
        expect(calls.oplog).to.have.lengthOf(0);
    });

    it('counts each selected assignment once across separators and letter case', async () => {
        const id = 'abcdef0123456789abcdef01';
        const other = new ObjectId();
        const aids = ` ${id}, ${id.toUpperCase()}\n${other}, `;
        const response = await dispatchCandidates({ operation: 'confirm', aids, note: '' }, true);
        expect(response.body).to.deep.equal({ success: true, ok: 2, errors: [] });
        expect(calls.confirmArgs[2].equals(other)).to.equal(true);
        expect(calls.oplog[0].payload).to.deep.include({ count: 2, errors: 0 });
    });

    it('dispatches operation=confirm to the confirmation write exactly once', async () => {
        const aid = new ObjectId();
        const response = await dispatchCandidates({ operation: 'confirm', aids: aid.toHexString(), note: '现场确认' });

        expect(response.status, JSON.stringify(response.body, null, 2)).to.equal(200);
        expect(calls.confirmArgs).to.not.equal(null);
        expect(calls.confirmArgs[0]).to.equal('system');
        expect(calls.confirmArgs[2].toHexString()).to.equal(aid.toHexString());
        expect(calls.confirmArgs[3]).to.equal(2);
        expect(calls.confirmArgs[4]).to.equal('现场确认');
        expect(calls.oplog).to.have.lengthOf(1);
    });

    it('keeps the admit and unadmit form operations dispatchable', async () => {
        const admittedAid = new ObjectId();
        const unadmittedAid = new ObjectId();

        const admitted = await dispatchCandidates({ operation: 'admit', aids: admittedAid.toHexString(), note: '' });
        const unadmitted = await dispatchCandidates({ operation: 'unadmit', aids: unadmittedAid.toHexString(), note: '' });

        expect(admitted.status, JSON.stringify(admitted.body, null, 2)).to.equal(200);
        expect(unadmitted.status, JSON.stringify(unadmitted.body, null, 2)).to.equal(200);
        expect(calls.admitArgs[2].toHexString()).to.equal(admittedAid.toHexString());
        expect(calls.unadmitArgs[2].toHexString()).to.equal(unadmittedAid.toHexString());
        expect(calls.oplog).to.have.lengthOf(2);
    });

    it('surfaces a rejected confirmation instead of silently redirecting', async () => {
        const aid = new ObjectId();
        confirmFailure = new TaskAssignmentTransitionError('assignment_state_changed', '只能确认状态为 admitted 的分配（当前 qualified）');

        const response = await dispatchCandidates({ operation: 'confirm', aids: aid.toHexString(), note: '' });

        expect(response.status).to.equal(403);
        expect(response.redirect).to.equal(undefined);
        expect(response.body.error.name).to.equal('ValidationError');
        expect(response.body.error.params[2]).to.equal('候选池批量操作完成 0 项，失败 1 项：只能确认状态为 admitted 的分配（当前 qualified）');
        expect(calls.oplog).to.have.lengthOf(1);
        expect(calls.oplog[0].payload).to.deep.include({ count: 0, errors: 1 });
        expect(calls.oplog[0].payload.failureReasons).to.deep.equal({ assignment_state_changed: 1 });
    });

    it('keeps HTML batch failure reasons as scalar strings without residual placeholders', async () => {
        const aid = new ObjectId();
        confirmFailure = new TaskAssignmentTransitionError('assignment_state_changed', '候选状态已变化 {0} 次，请刷新');

        const response = await dispatchCandidates({ operation: 'confirm', aids: aid.toHexString(), note: '' });

        expect(response.status).to.equal(403);
        expect(response.body.error.name).to.equal('ValidationError');
        expect(response.body.error.params[2]).to.equal('候选池批量操作完成 0 项，失败 1 项：候选状态已变化 [0] 次，请刷新');
        expect(response.body.error.params[2]).to.not.match(/\{\d+\}/);
    });

    it('rethrows an unexpected write failure without exposing it as a row conflict', async () => {
        const aid = new ObjectId();
        confirmFailure = new Error('unexpected database failure');

        const response = await dispatchCandidates({ operation: 'confirm', aids: aid.toHexString(), note: '' });

        expect(response.status).to.equal(500);
        expect(response.redirect).to.equal(undefined);
        expect(calls.oplog).to.have.lengthOf(0);
    });

    it('returns a conflict envelope for a rejected JSON batch', async () => {
        const aid = new ObjectId();
        confirmFailure = new TaskAssignmentTransitionError('assignment_state_changed', '候选状态已变化，请刷新候选池后重试');

        const response = await dispatchCandidates({ operation: 'confirm', aids: aid.toHexString(), note: '' }, true);

        expect(response.status).to.equal(409);
        expect(response.body).to.deep.equal({
            success: false,
            ok: 0,
            errors: [
                {
                    aid: aid.toHexString(),
                    code: 'assignment_state_changed',
                    reason: '候选状态已变化，请刷新候选池后重试',
                },
            ],
        });
    });
});

describe('P1.6 task group export HTTP route', () => {
    it('dispatches export_group to postExportGroup exactly once', async () => {
        const response = await dispatch({ operation: 'export_group', name: '任务组' });

        expect(response.status, JSON.stringify(response.body, null, 2)).to.equal(200);
        expect(calls.assignmentFilter).to.deep.equal({ status: { $ne: 'cancelled' } });
        expect(calls.createArgs.targets).to.deep.equal([
            { userId: 7, username: 'seven' },
            { userId: 42, username: 'forty-two' },
        ]);
        expect(calls.groups.size).to.equal(1);
        expect(calls.oplog).to.have.lengthOf(1);
        expect(response.redirect).to.equal(`/admin/userbind/groups/${groupId.toHexString()}`);
    });

    it('rejects a cross-origin POST before the operation reads assignments', async () => {
        const response = await dispatch({ operation: 'export_group', name: '任务组' }, 'https://evil.example/attack');

        expect(response.status).to.equal(403);
        expect(response.body.error.name).to.equal('CsrfTokenError');
        expect(calls.assignmentFilter).to.equal(null);
        expect(calls.groups.size).to.equal(0);
    });

    it('rejects a repeated group name without creating a second group', async () => {
        const first = await dispatch({ operation: 'export_group', name: '任务组' });
        const second = await dispatch({ operation: 'export_group', name: '任务组' });

        expect(first.status, JSON.stringify(first.body, null, 2)).to.equal(200);
        expect(second.status).to.equal(403);
        expect(second.body.error.name).to.equal('ValidationError');
        expect(calls.groups.size).to.equal(1);
        expect(calls.oplog).to.have.lengthOf(1);
    });

    it('ignores forged UID fields and leaves zero writes when assignment members are cross-school', async () => {
        rejectCrossSchool = true;
        const response = await dispatch({ operation: 'export_group', name: '任务组', userIds: '999,1000' });

        expect(response.status).to.equal(403);
        expect(calls.createArgs.targets).to.deep.equal([
            { userId: 7, username: 'seven' },
            { userId: 42, username: 'forty-two' },
        ]);
        expect(calls.groups.size).to.equal(0);
        expect(calls.studentMemberships).to.equal(0);
        expect(calls.userMemberships).to.equal(0);
        expect(calls.oplog).to.have.lengthOf(0);
    });
});
