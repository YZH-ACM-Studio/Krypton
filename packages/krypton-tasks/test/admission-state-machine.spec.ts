import { rejects } from 'node:assert/strict';
import { createRequire } from 'node:module';
import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';

const framework = require('../../../framework/framework');
const { STATUS } = require('@hydrooj/common');
const Module = require('module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

const domainId = 'system';
const taskId = new ObjectId();
const assignmentId = new ObjectId();
const contestId = new ObjectId();
const { ContestNotFoundError } = require('../../hydrooj/src/error');
const contest = {
    async get() {
        return { rule: 'oi' };
    },
    RULES: {
        oi: {
            statusSort: { score: -1 },
            stat(_doc: unknown, journal: { score: number }[]) {
                return { score: journal[0].score };
            },
        },
    },
};
const collStatus = {
    find: () => ({
        toArray: async () => [60, 60, 90].map((score, i) => ({ uid: 101 + i, journal: [{ score }] })),
    }),
};

let assignment: Record<string, any>;
let assignmentReads = 0;
let blockInitialReads = false;
let releaseAssignmentReads: (() => void) | null = null;
let bothAssignmentReads: Promise<void>;
let releaseConfirmClaim: (() => void) | null = null;
let confirmClaim: Promise<void>;
let auditFailures = 0;
let finalizeFailures = 0;
let taskCountsAsStay: boolean | undefined;
let taskMaxAssignments: number | null = null;
let taskCurrentAssignments = 0;
let taskCounterUpdates = 0;
const audits: Array<Record<string, any>> = [];
const stayEvents: Array<Record<string, any>> = [];

function sameId(left: unknown, right: unknown) {
    return left instanceof ObjectId && right instanceof ObjectId && (left as { equals(value: unknown): boolean }).equals(right);
}

function pathValue(doc: Record<string, any>, path: string) {
    return path
        .split('.')
        .reduce<unknown>((value, segment) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined), doc);
}

function matches(doc: Record<string, any>, query: Record<string, any>): boolean {
    return Object.entries(query).every(([key, expected]) => {
        if (key === '$or') return (expected as Array<Record<string, any>>).some((candidate) => matches(doc, candidate));
        const actual = pathValue(doc, key);
        if (expected === null) return actual == null;
        if (actual instanceof ObjectId || expected instanceof ObjectId) return sameId(actual, expected);
        return actual === expected;
    });
}

const assignmentsColl = {
    async distinct(_key: string, query: Record<string, any>) {
        return matches(assignment, query) ? [taskId] : [];
    },
    async countDocuments() {
        return taskCurrentAssignments;
    },
    async findOne(query: Record<string, any>) {
        if (!matches(assignment, query)) return null;
        const snapshot = { ...assignment };
        assignmentReads++;
        if (blockInitialReads && assignmentReads <= 2) {
            if (assignmentReads === 2) releaseAssignmentReads?.();
            await bothAssignmentReads;
        }
        return snapshot;
    },
    async updateOne(query: Record<string, any>, update: { $set?: Record<string, any>; $unset?: Record<string, string> }) {
        const transition = update.$set?.admissionTransition as Record<string, any> | undefined;
        if (blockInitialReads && (transition?.operation === 'unadmit' || update.$set?.status === 'cancelled')) await confirmClaim;
        if (!matches(assignment, query)) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        if (query['admissionTransition.state'] === 'pending' && finalizeFailures > 0) {
            finalizeFailures--;
            throw new Error('finalize failed');
        }
        Object.assign(assignment, update.$set);
        for (const key of Object.keys(update.$unset ?? {})) delete assignment[key];
        if (transition?.operation === 'confirm' && transition.state === 'pending') releaseConfirmClaim?.();
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
};

const tasksColl = {
    async findOne(query: Record<string, any>) {
        if (query.domainId !== domainId || !sameId(query._id, taskId)) return null;
        return {
            _id: taskId,
            domainId,
            admissionMode: 'quota',
            isActive: true,
            graph: {
                nodes: [
                    { id: 's', type: 'start' },
                    { id: 'rank', type: 'task', presetId: 'contest_rank', params: { contestId, rank: 1 } },
                    { id: 'e', type: 'end' },
                ],
                edges: [
                    { from: 's', to: 'rank' },
                    { from: 'rank', to: 'e' },
                ],
            },
            maxAssignments: taskMaxAssignments,
            ...(taskCountsAsStay === undefined ? {} : { countsAsStay: taskCountsAsStay }),
        };
    },
    async updateOne() {
        taskCounterUpdates++;
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
};

const auditColl = {
    async insertOne(doc: Record<string, any>) {
        if (auditFailures > 0) {
            auditFailures--;
            throw new Error('audit insert failed');
        }
        if (audits.some((audit) => sameId(audit._id, doc._id))) throw Object.assign(new Error('duplicate audit'), { code: 11000 });
        audits.push(doc);
        return { acknowledged: true, insertedId: doc._id };
    },
    async findOne(query: Record<string, any>) {
        return audits.find((audit) => matches(audit, query)) || null;
    },
};

const stayEventsColl = {
    async updateOne(query: Record<string, any>, update: { $setOnInsert: Record<string, any> }, options: { upsert: boolean }) {
        expect(options.upsert).to.equal(true);
        if (!stayEvents.some((event) => matches(event, query))) stayEvents.push(update.$setOnInsert);
        return { acknowledged: true };
    },
};

const inertCollection = {
    async findOne() {
        return null;
    },
};

const modelPath = require.resolve('../src/model.ts');
const presetsPath = require.resolve('../src/presets.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === modelPath || parent?.filename === presetsPath) {
        if (request === 'hydrooj') return { ...framework, STATUS, ObjectId, ContestNotFoundError, ContestModel: contest, DocumentModel: { collStatus } };
        if (request === '@hydrooj/krypton-userbind') return { userBindModel: {} };
        if (request === './db') {
            return {
                assignmentsColl,
                auditColl,
                tasksColl,
                stayEventsColl,
                gpltScoreColl: inertCollection,
                settingsColl: inertCollection,
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let taskModel: typeof import('../src/model.ts').taskModel;
let TaskAssignmentTransitionError: typeof import('../src/model.ts').TaskAssignmentTransitionError;
try {
    delete require.cache[modelPath];
    ({ taskModel, TaskAssignmentTransitionError } = require(modelPath));
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    assignment = {
        _id: assignmentId,
        domainId,
        taskId,
        userId: 101,
        status: 'admitted',
        admittedBy: 7,
    };
    assignmentReads = 0;
    blockInitialReads = false;
    bothAssignmentReads = new Promise((resolve) => {
        releaseAssignmentReads = resolve;
    });
    confirmClaim = new Promise((resolve) => {
        releaseConfirmClaim = resolve;
    });
    auditFailures = 0;
    finalizeFailures = 0;
    taskCountsAsStay = undefined;
    taskMaxAssignments = null;
    taskCurrentAssignments = 0;
    taskCounterUpdates = 0;
    audits.length = 0;
    stayEvents.length = 0;
});

describe('contest rank rechecks', () => {
    beforeEach(() => {
        assignment.status = 'pending';
        assignment.progress = { rank: { current: 3, target: 1, completed: false } };
    });

    it('preserves prior progress when the contest read fails', async (t) => {
        const failure = new Error('contest read failed');
        t.mock.method(contest, 'get', async () => {
            throw failure;
        });
        const before = { ...assignment };
        await rejects(taskModel.checkTaskCompletion(domainId, assignmentId), (error) => error === failure);
        expect(assignment).to.deep.equal(before);
    });

    it('never qualifies a user when a competitor score fails', async (t) => {
        const failure = new framework.ValidationError('journal');
        const { stat } = contest.RULES.oi;
        t.mock.method(contest.RULES.oi, 'stat', (...args: Parameters<typeof stat>) => {
            if (args[1][0].score === 90) throw failure;
            return stat(...args);
        });
        const before = { ...assignment };
        await rejects(taskModel.checkTaskCompletion(domainId, assignmentId), (error) => error === failure);
        expect(assignment).to.deep.equal(before);
    });

    it('keeps a deleted contest distinct from a failed lookup', async (t) => {
        t.mock.method(contest, 'get', async () => {
            throw new ContestNotFoundError(domainId, contestId);
        });
        const result = await taskModel.checkTaskCompletion(domainId, assignmentId);
        expect(result.progress.rank.details).to.equal('比赛不存在');
        expect(assignment.status).to.equal('pending');
    });

    it('reports an unsupported rule without inventing a rank', async (t) => {
        t.mock.method(contest, 'get', async () => ({ rule: 'contest' }));
        const result = await taskModel.checkTaskCompletion(domainId, assignmentId);
        expect(result.progress.rank.details).to.equal('校验错误: 该赛制不支持比赛排名任务点');
        expect(assignment.status).to.equal('pending');
    });

    it('counts strictly better competitors and shares tied ranks', async () => {
        await taskModel.checkTaskCompletion(domainId, assignmentId);
        expect(assignment.progress.rank.current).to.equal(2);
        expect(assignment.status).to.equal('pending');
    });
});

describe('task admission state-machine CAS', () => {
    it('does not let an unadmit race overwrite a completed confirmation', async () => {
        blockInitialReads = true;
        const [confirmed, unadmitted] = await Promise.allSettled([
            taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认'),
            taskModel.unadmitAssignment(domainId, taskId, assignmentId, 3, '撤销'),
        ]);

        expect(confirmed.status).to.equal('fulfilled');
        expect(unadmitted.status).to.equal('rejected');
        if (unadmitted.status !== 'rejected') throw new Error('Expected unadmit to lose the CAS race');
        expect(unadmitted.reason).to.be.instanceOf(TaskAssignmentTransitionError);
        expect(unadmitted.reason.reason).to.equal('assignment_state_changed');
        expect(assignment.status).to.equal('completed');
        expect(audits.map((audit) => audit.eventType)).to.deep.equal(['confirm']);
    });

    it('does not let a self-cancel race overwrite a completed confirmation', async () => {
        blockInitialReads = true;
        assignment.canCancel = true;
        const [confirmed, cancelled] = await Promise.allSettled([
            taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认'),
            taskModel.cancelAssignment(domainId, assignmentId, assignment.userId),
        ]);

        expect(confirmed.status).to.equal('fulfilled');
        expect(cancelled.status).to.equal('rejected');
        if (cancelled.status !== 'rejected') throw new Error('Expected cancel to lose the CAS race');
        expect(cancelled.reason).to.be.instanceOf(framework.ValidationError);
        expect(cancelled.reason.params[2]).to.equal('任务状态已变化，请刷新后重试');
        expect(assignment.status).to.equal('completed');
        expect(taskCounterUpdates).to.equal(0);
        expect(audits.map((audit) => audit.eventType)).to.deep.equal(['confirm']);
    });

    it('normalizes a legacy task without countsAsStay across admit, unadmit, and confirm', async () => {
        assignment.status = 'qualified';

        await taskModel.admitAssignment(domainId, taskId, assignmentId, 2, '录取');
        expect(assignment.status).to.equal('admitted');
        expect(assignment.admissionTransition.countsAsStay).to.equal(false);

        await taskModel.unadmitAssignment(domainId, taskId, assignmentId, 2, '撤销');
        expect(assignment.status).to.equal('qualified');

        await taskModel.admitAssignment(domainId, taskId, assignmentId, 2, '再次录取');
        await taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认');

        expect(assignment.status).to.equal('completed');
        expect(stayEvents).to.have.lengthOf(0);
        expect(audits.map((audit) => audit.eventType)).to.deep.equal(['admit', 'unadmit', 'admit', 'confirm']);
    });

    it('does not award a stay or finish a failed confirmation when an administrator tries to revoke it', async () => {
        taskCountsAsStay = true;
        auditFailures = 1;

        await rejects(taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认'), /audit insert failed/);
        expect(stayEvents).to.have.lengthOf(0);
        await rejects(taskModel.unadmitAssignment(domainId, taskId, assignmentId, 3, '撤销'), TaskAssignmentTransitionError);
        expect(assignment.status).to.equal('admitted');
        expect(assignment.admissionTransition.state).to.equal('pending');
        expect(stayEvents).to.have.lengthOf(0);
        expect(audits).to.have.lengthOf(0);

        taskCountsAsStay = false;
        await taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认');

        expect(assignment.status).to.equal('completed');
        expect(assignment.admissionTransition.state).to.equal('complete');
        expect(assignment.pendingStayAward).to.equal(undefined);
        expect(stayEvents).to.have.lengthOf(1);
        expect(stayEvents[0].createdAt).to.equal(assignment.completedAt);
        expect(audits.map((audit) => audit.eventType)).to.deep.equal(['confirm']);
    });

    it('does not duplicate durable effects when final status persistence is retried', async () => {
        taskCountsAsStay = true;
        finalizeFailures = 1;

        await rejects(taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认'), /finalize failed/);
        await rejects(taskModel.unadmitAssignment(domainId, taskId, assignmentId, 3), TaskAssignmentTransitionError);
        expect(assignment.status).to.equal('admitted');
        expect(assignment.admissionTransition.state).to.equal('pending');
        expect(stayEvents).to.have.lengthOf(0);
        expect(audits).to.have.lengthOf(1);

        await taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认');

        expect(assignment.status).to.equal('completed');
        expect(stayEvents).to.have.lengthOf(1);
        expect(audits).to.have.lengthOf(1);

        await taskModel.confirmAssignment(domainId, taskId, assignmentId, 2, '确认');
        expect(stayEvents).to.have.lengthOf(1);
        expect(audits).to.have.lengthOf(1);
    });

    it('rejects an assignment id scoped through a different route task', async () => {
        const otherTaskId = new ObjectId();
        let observed: unknown;

        try {
            await taskModel.confirmAssignment(domainId, otherTaskId, assignmentId, 2, '');
        } catch (error) {
            observed = error;
        }

        expect(observed).to.be.instanceOf(TaskAssignmentTransitionError);
        expect((observed as Error).message).to.equal('任务分配不存在或不属于当前任务');
        expect(assignment.status).to.equal('admitted');
        expect(audits).to.have.lengthOf(0);
    });
});

describe('task assignment user-facing errors', () => {
    it('rejects a full task with a localized validation error', async () => {
        taskMaxAssignments = 1;
        taskCurrentAssignments = 1;

        let observed: unknown;
        try {
            await taskModel.assignTask(domainId, taskId, 999, 0);
        } catch (error) {
            observed = error;
        }

        expect(observed).to.be.instanceOf(framework.ValidationError);
        expect((observed as { params: unknown[] }).params[2]).to.equal('该任务认领数已满');
        expect(taskCounterUpdates).to.equal(0);
    });

    it('forbids cancelling an admin-assigned task', async () => {
        assignment.canCancel = false;

        let observed: unknown;
        try {
            await taskModel.cancelAssignment(domainId, assignmentId, assignment.userId);
        } catch (error) {
            observed = error;
        }

        expect(observed).to.be.instanceOf(framework.ForbiddenError);
        expect((observed as { params: unknown[] }).params[0]).to.equal('该任务由管理员分配，无法取消');
        expect(assignment.status).to.equal('admitted');
        expect(taskCounterUpdates).to.equal(0);
    });

    it('rejects cancelling a completed assignment', async () => {
        assignment.canCancel = true;
        assignment.status = 'completed';

        let observed: unknown;
        try {
            await taskModel.cancelAssignment(domainId, assignmentId, assignment.userId);
        } catch (error) {
            observed = error;
        }

        expect(observed).to.be.instanceOf(framework.ValidationError);
        expect((observed as { params: unknown[] }).params[2]).to.equal('该状态的任务无法取消');
        expect(assignment.status).to.equal('completed');
        expect(taskCounterUpdates).to.equal(0);
    });
});
