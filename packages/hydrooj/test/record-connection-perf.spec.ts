import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createDraftConfig, type SetConfig } from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import { useExamControlStore } from './helpers/exam-control-store';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {} };

class TestPermissionError extends Error {
    name = 'PermissionError';
}

class TestNotFoundError extends Error {}

const PERM = {
    PERM_VIEW_RECORD: 1n,
    PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD: 2n,
    PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD: 512n,
    PERM_EDIT_CONTEST: 4n,
    PERM_VIEW_PROBLEM: 8n,
    PERM_READ_RECORD_CODE: 16n,
    PERM_READ_RECORD_CODE_ACCEPT: 32n,
    PERM_REJUDGE: 64n,
    PERM_ATTEND_CONTEST: 128n,
    PERM_ATTEND_HOMEWORK: 256n,
};
const PRIV = {
    PRIV_EDIT_SYSTEM: 1,
    PRIV_MANAGE_ALL_DOMAIN: 2,
    PRIV_VIEW_JUDGE_STATISTICS: 3,
    PRIV_READ_RECORD_CODE: 4,
};
const STATUS = {
    STATUS_ACCEPTED: 1,
    STATUS_WRONG_ANSWER: 2,
    STATUS_WAITING: 20,
    STATUS_JUDGING: 21,
};

const tid = new ObjectId('687000000000000000000024');
const otherTid = new ObjectId('687000000000000000000025');
const teamId = new ObjectId('687000000000000000000030');
const otherTeamId = new ObjectId('687000000000000000000031');

const calls = {
    recordGetMulti: [] as any[],
    contestGet: 0,
    canFilterRecordStatus: 0,
    canShowRecordForUser: 0,
    canShowSelfRecordForUser: 0,
    applyProjection: 0,
    getTeam: 0,
    userGetById: 0,
    problemGet: 0,
    problemGetListProjections: [] as Array<string[] | undefined>,
    projectCurrentSetTdoc: 0,
    renderedArgs: [] as Array<Record<string, any>>,
    sent: [] as any[],
    closed: [] as Array<{ code: number; reason: string }>,
};

let canFilterStatus = true;
let allowRecordList = true;
let allowSelfRecord = true;
let currentTdoc: any;
let queriedRecords: any[] = [];
let storedProblems: Record<number, Record<string, any>> = {};

function cursor(rows: any[]) {
    const value: any = {
        sort() {
            return value;
        },
        project() {
            return value;
        },
        skip() {
            return value;
        },
        limit() {
            return value;
        },
        async toArray() {
            return rows;
        },
    };
    return value;
}

const recordStub: any = {
    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
    RECORD_GENERATE: new ObjectId('000000000000000000000001'),
    RECORD_VERIFY: new ObjectId('000000000000000000000002'),
    PROJECTION_LIST: ['_id', 'domainId', 'uid', 'pid', 'contest', 'contestTeamId', 'lang', 'status', 'score'],
    getMulti(_domainId: string, query: any) {
        calls.recordGetMulti.push(query);
        return cursor(queriedRecords);
    },
    async get() {
        return null;
    },
    collHistory: {
        find() {
            return cursor([]);
        },
        async findOne() {
            return null;
        },
    },
};

const contestStub: any = {
    requirePublishedForStudent() {
        return undefined;
    },
    studentRecordHitsContestScope: async () => true,
    isClientFinished: () => false,
    async get() {
        calls.contestGet++;
        return currentTdoc;
    },
    async getStatus() {
        return { attend: 1 };
    },
    getParticipationMode() {
        return 'individual';
    },
    canShowScoreboard() {
        return true;
    },
    canShowSelfRecord() {
        return true;
    },
    canShowRecord() {
        return true;
    },
    async canShowRecordForUser() {
        calls.canShowRecordForUser++;
        return allowRecordList;
    },
    async canShowSelfRecordForUser() {
        calls.canShowSelfRecordForUser++;
        return allowSelfRecord;
    },
    async canShowScoreboardForUser() {
        return true;
    },
    async canFilterRecordStatus() {
        calls.canFilterRecordStatus++;
        return canFilterStatus;
    },
    async applyProjection(_tdoc: unknown, rdoc: any) {
        calls.applyProjection++;
        return { ...rdoc, projected: true };
    },
    isDone() {
        return false;
    },
    isClientRequired() {
        return false;
    },
    isOngoing() {
        return true;
    },
};

const problemStub: any = {
    async getList(_domainId: string, pids: number[], _canViewHidden?: boolean, _raw?: boolean, projection?: string[]) {
        calls.problemGetListProjections.push(projection ? [...projection] : undefined);
        const result: Record<number, any> = {};
        for (const pid of pids) {
            const stored = storedProblems[pid];
            if (!stored) continue;
            if (!projection) {
                result[pid] = { ...stored };
            } else {
                const picked: Record<string, any> = {};
                for (const field of projection) {
                    if (field in stored) picked[field] = stored[field];
                }
                result[pid] = picked;
            }
        }
        return result;
    },
    PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title', 'hidden', 'problemKind'],
    PROJECTION_PUBLIC: ['domainId', 'docId', 'pid', 'title', 'hidden', 'problemKind'],
    PROJECTION_CONTEST_LIST: ['domainId', 'docId', 'pid', 'title'],
    async get(_domainId: string, pid: number) {
        calls.problemGet++;
        return { domainId: 'd', docId: Number(pid), title: `P${pid}`, config: {} };
    },
    getMulti() {
        return cursor([]);
    },
    async getViewableAuthorized(_domainId: string, pid: number) {
        calls.problemGet++;
        return { domainId: 'd', docId: Number(pid), title: `P${pid}`, config: {} };
    },
    async getStatus() {
        return null;
    },
};

const userStub: any = {
    async getById(_domainId: string, uid: number) {
        calls.userGetById++;
        return { _id: uid, uname: `u${uid}` };
    },
    async getByUname() {
        return null;
    },
    async getByEmail() {
        return null;
    },
    async getList() {
        return {};
    },
};

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

class HandlerStub {
    args: any = {};
    response: any = { body: {} };
    user: any;
    tdoc?: any;
    tsdoc?: any;

    checkPerm(permission: bigint) {
        if (!this.user.hasPerm(permission)) throw new TestPermissionError(String(permission));
    }

    checkPriv() {
        throw new TestPermissionError('privilege');
    }
}

class ConnectionHandlerStub extends HandlerStub {
    send(payload: unknown) {
        calls.sent.push(payload);
    }

    close(code = 1000, reason = '') {
        calls.closed.push({ code, reason });
    }

    async renderHTML(_template: string, args: Record<string, any>) {
        calls.renderedArgs.push(args);
        return '<tr />';
    }
}

const serverStub = {
    ConnectionHandler: ConnectionHandlerStub,
    param: noopDecorator,
    subscribe: noopDecorator,
    Types: new Proxy({}, { get: () => () => ({}) }),
};

const errors = new Proxy(
    {
        PermissionError: TestPermissionError,
        ContestNotFoundError: TestNotFoundError,
        ProblemNotFoundError: TestNotFoundError,
        RecordNotFoundError: TestNotFoundError,
    },
    {
        get(target: Record<string, any>, key: string) {
            return target[key] || TestNotFoundError;
        },
    },
);

registerStudentDirectory(new InMemoryStudentDirectory());

const recordHandlerPath = require.resolve('../src/handler/record.ts');
const participationPath = require.resolve('../src/lib/set-participation-access.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromRecordHandler = parent?.filename === recordHandlerPath;
    if (parent?.filename === participationPath) {
        if (request === '../model/contest') return contestStub;
        if (request === '../model/builtin') return { PERM, PRIV, STATUS };
        if (request === '../error') return errors;
        if (request === './container-visibility') return { decideContainerVisibility: async () => undefined };
        if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
        if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
    }
    if (fromRecordHandler && request === 'js-yaml') return { load: (value: unknown) => value };
    if (fromRecordHandler && request === '../error') return errors;
    if (fromRecordHandler && request === '../lib/teach-access') return { canManageTeachContainer: () => false };
    if (fromRecordHandler && request === '../lib/set-problem-access') {
        return {
            currentSetProblemPids: async () => null,
            projectCurrentSetTdoc: async (doc: Tdoc) => {
                calls.projectCurrentSetTdoc++;
                return doc;
            },
        };
    }
    if (fromRecordHandler && request === '../model/builtin') return { PERM, PRIV, STATUS, STATUS_TEXTS: {} };
    if (fromRecordHandler && request === '../model/contest') return contestStub;
    if (fromRecordHandler && request === '../model/contest-team') {
        return {
            async getTeamByMember() {
                return null;
            },
            async getTeam() {
                calls.getTeam++;
                return { teamId, memberUids: [42], active: true };
            },
        };
    }
    if (fromRecordHandler && request === '../lib/testdataConfig') return { parseConfig: async (config: unknown) => config };
    if (fromRecordHandler && request === '../model/problem') return { default: problemStub, ...problemStub };
    if (fromRecordHandler && request === '../model/problem-access') {
        return {
            PROBLEM_ACL_INTERNAL_FIELDS: new Set(),
            readContextViewableProblem: async () => null,
        };
    }
    if (fromRecordHandler && request === '../model/record') return { default: recordStub, ...recordStub };
    if (fromRecordHandler && request === '../model/setting') return { langs: { 'cc.cc17': { display: 'C++ 17' } } };
    if (fromRecordHandler && request === '../model/storage') return { default: {} };
    if (fromRecordHandler && request === '../model/system') return { get: () => 20, default: { get: () => 20 } };
    if (fromRecordHandler && request === '../model/task') return { default: { deleteMany: async () => undefined } };
    if (fromRecordHandler && request === '../model/user') return { default: userStub, ...userStub };
    if (fromRecordHandler && request === '../service/server') return serverStub;
    if (fromRecordHandler && request === '../utils') {
        return {
            buildProjection(keys: string[]) {
                return Object.fromEntries(keys.map((key) => [key, 1]));
            },
            Time: { week: 7 * 24 * 60 * 60 * 1000, getObjectID: () => new ObjectId() },
        };
    }
    if (fromRecordHandler && request === './contest') {
        return {
            ContestDetailBaseHandler: HandlerStub,
            async hideAssignRestrictedContest() {
                return undefined;
            },
            async assertHomeworkAccessOrHide() {
                return undefined;
            },
        };
    }
    if (fromRecordHandler && request === './judge') return { postJudge: async () => undefined };
    if (fromRecordHandler && request === '../model/record-score-cancellation') {
        return {
            auditRecordScorePermissionRejection: async () => undefined,
            cancelRecordScore: async () => ({ rdoc: {} }),
            async getRecordScoreAction() {
                return null;
            },
            recoverCanceledRecord: async () => ({ rdoc: {} }),
        };
    }
    if (fromRecordHandler && request === '../model/virtual-contest') {
        return {
            canManageVirtualContest: () => false,
            virtualContestService: {
                async getAttempt() {
                    return null;
                },
                async getOfficialAttempt() {
                    return null;
                },
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let RecordMainConnectionHandler: typeof import('../src/handler/record').RecordMainConnectionHandler;
try {
    delete require.cache[recordHandlerPath];
    ({ RecordMainConnectionHandler } = require(recordHandlerPath));
} finally {
    Module._load = originalLoad;
}

function makeSetConfig(): SetConfig {
    const cfg = createDraftConfig('contest');
    cfg.publication = 'published';
    return cfg;
}

function makeSocket(overrides: Record<string, unknown> = {}) {
    const Ctor = RecordMainConnectionHandler as unknown as new () => Record<string, any>;
    const socket = new Ctor();
    socket.args = { domainId: 'd' };
    socket.domain = { _id: 'd' };
    socket.session = {};
    socket.user = {
        _id: 42,
        group: [],
        own: () => false,
        hasPerm: (perm?: bigint) => perm === PERM.PERM_ATTEND_CONTEST || perm === PERM.PERM_ATTEND_HOMEWORK,
        hasPriv: () => false,
    };
    socket.tdoc = currentTdoc;
    socket.tid = tid.toHexString();
    socket.applyProjection = true;
    socket.noTemplate = true;
    socket.throttleQueueClear = () => undefined;
    Object.assign(socket, overrides);
    return socket;
}

function makeRecord(overrides: Record<string, unknown> = {}) {
    return {
        _id: new ObjectId(),
        domainId: 'd',
        uid: 42,
        pid: 7,
        contest: tid,
        lang: 'cc.cc17',
        status: STATUS.STATUS_ACCEPTED,
        score: 100,
        ...overrides,
    };
}

function resetCalls() {
    calls.recordGetMulti.length = 0;
    calls.contestGet = 0;
    calls.canFilterRecordStatus = 0;
    calls.canShowRecordForUser = 0;
    calls.canShowSelfRecordForUser = 0;
    calls.applyProjection = 0;
    calls.getTeam = 0;
    calls.userGetById = 0;
    calls.problemGet = 0;
    calls.problemGetListProjections.length = 0;
    calls.projectCurrentSetTdoc = 0;
    calls.renderedArgs.length = 0;
    calls.sent.length = 0;
    calls.closed.length = 0;
}

beforeEach(() => {
    resetCalls();
    canFilterStatus = true;
    allowRecordList = true;
    allowSelfRecord = true;
    queriedRecords = [];
    storedProblems = {};
    currentTdoc = {
        domainId: 'd',
        docId: tid,
        rule: 'contest',
        entryMode: 'open',
        beginAt: new Date('2026-07-23T00:00:00.000Z'),
        endAt: new Date('2026-07-23T02:00:00.000Z'),
        pids: [7, 8],
        setConfig: makeSetConfig(),
    };
});

describe('RecordMainConnectionHandler performance guards (PERF-004)', () => {
    useExamControlStore();
    it('caps message rids to 100 valid ObjectId strings and drops invalid or empty items cleanly', async () => {
        const socket = makeSocket();
        const validIds = Array.from({ length: 120 }, () => new ObjectId().toHexString());
        await socket.message({
            rids: ['', 'not-an-id', '123456789012', null, 42, validIds[0], validIds[0].toUpperCase(), ...validIds.slice(1)],
        });
        assert.equal(calls.recordGetMulti.length, 1);
        const queriedIds = calls.recordGetMulti[0]._id.$in as ObjectId[];
        // First 100 elements contain 5 invalid + 1 duplicate uppercase + 94 distinct valid ids
        expect(queriedIds.length).to.equal(94);
        expect(queriedIds.every((id) => id instanceof ObjectId)).to.equal(true);

        resetCalls();
        await socket.message({ rids: ['', 'bad', '123456789012', 123] });
        assert.equal(calls.recordGetMulti.length, 0);
    });

    it('rejects unrelated records with zero DB awaits in onRecordChange', async () => {
        const minId = ObjectId.createFromTime(Date.parse('2026-10-01T00:00:00Z') / 1000);
        const maxId = ObjectId.createFromTime(Date.parse('2026-10-02T00:00:00Z') / 1000);
        const inRangeId = ObjectId.createFromTime(Date.parse('2026-10-01T12:00:00Z') / 1000);
        const socket = makeSocket({
            pid: 7,
            uid: 42,
            lang: 'cc.cc17',
            status: STATUS.STATUS_ACCEPTED,
            teamId,
            dateRange: { $gte: minId, $lt: maxId },
        });

        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, setPractice: true }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, pid: 99 }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, uid: 99 }));
        await socket.onRecordChange(makeRecord({ _id: ObjectId.createFromTime(Date.parse('2026-09-30T00:00:00Z') / 1000), contestTeamId: teamId }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, domainId: 'other' }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, contest: otherTid }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: teamId, lang: 'py.py3' }));
        await socket.onRecordChange(makeRecord({ _id: inRangeId, contestTeamId: otherTeamId }));

        assert.equal(calls.contestGet, 0);
        assert.equal(calls.canFilterRecordStatus, 0);
        assert.equal(calls.getTeam, 0);
        assert.equal(calls.canShowRecordForUser, 0);
        assert.equal(calls.canShowSelfRecordForUser, 0);
        assert.equal(calls.userGetById, 0);
        assert.equal(calls.problemGet, 0);
    });

    it('still checks verdict filter revocation during throttled flush when status filter is set and closes socket with 4003', async () => {
        canFilterStatus = false;
        const socket = makeSocket({
            pid: 7,
            uid: 42,
            status: STATUS.STATUS_ACCEPTED,
        });

        await socket.onRecordChange(makeRecord({ status: STATUS.STATUS_WRONG_ANSWER }));

        assert.equal(calls.contestGet, 0);
        assert.equal(calls.canFilterRecordStatus, 0);
        assert.equal(socket.queue.size, 1);

        await socket.queueClear();

        assert.equal(calls.contestGet, 1);
        assert.equal(calls.canFilterRecordStatus, 1);
        assert.equal(calls.closed.length, 1);
        assert.equal(calls.closed[0].code, 4003);
        assert.equal(calls.sent.length, 0);
    });

    it('checks the contest before and after each live batch and projects each list row once', async () => {
        const socket = makeSocket({ noTemplate: true });

        await socket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 7 }));
        await socket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 8 }));
        await socket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 7 }));

        assert.equal(calls.contestGet, 0);
        assert.equal(calls.applyProjection, 0);
        assert.equal(calls.projectCurrentSetTdoc, 0);
        assert.equal(calls.userGetById, 0);
        assert.equal(calls.problemGet, 0);
        assert.equal(socket.queue.size, 3);

        await socket.queueClear();

        assert.equal(calls.contestGet, 2);
        assert.equal(calls.applyProjection, 3);
        assert.equal(calls.canShowSelfRecordForUser, 2);
        assert.equal(calls.projectCurrentSetTdoc, 0);
        assert.equal(calls.userGetById, 0);
        assert.equal(calls.problemGet, 0);
        assert.equal(calls.sent.length, 3);
        expect(calls.sent.every((payload) => payload.rdoc.projected === true)).to.equal(true);
    });

    it('projects problemKind in queueClear when needsTemplate=true so homework and legacy-exam objective/subjective verdicts stay concealed', async () => {
        storedProblems = {
            7: { domainId: 'd', docId: 7, pid: 'P7', title: 'Single Choice', problemKind: 'single' },
            8: { domainId: 'd', docId: 8, pid: 'P8', title: 'Subjective Essay', problemKind: 'subjective' },
            9: { domainId: 'd', docId: 9, pid: 'P9', title: 'Programming', problemKind: 'programming' },
        };

        // 1) Live homework (concealHomeworkObjectiveFromStudent === true) under needsTemplate === true
        currentTdoc = {
            domainId: 'd',
            docId: tid,
            rule: 'homework',
            entryMode: 'open',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            pids: [7, 8, 9],
            homeworkShowObjectiveVerdict: false,
        };
        const hwSocket = makeSocket({ noTemplate: false, applyProjection: false, tdoc: currentTdoc });
        await hwSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 7, status: STATUS.STATUS_ACCEPTED, score: 100 }));
        await hwSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 8, status: STATUS.STATUS_ACCEPTED, score: 85 }));
        await hwSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 9, status: STATUS.STATUS_ACCEPTED, score: 100 }));
        await hwSocket.queueClear();

        assert.equal(calls.problemGetListProjections.length, 1);
        expect(calls.problemGetListProjections[0]).to.include('problemKind');
        assert.equal(calls.renderedArgs.length, 3);

        const hwByPid = new Map(calls.renderedArgs.map((arg) => [arg.rdoc.pid, arg.rdoc]));
        // Objective/subjective records MUST be concealed (status=STATUS_WAITING=0, score stripped), NOT defaulted to 'programming'
        assert.equal(hwByPid.get(7)?.status, 0);
        assert.equal('score' in (hwByPid.get(7) || {}), false);
        assert.equal(hwByPid.get(8)?.status, 0);
        assert.equal('score' in (hwByPid.get(8) || {}), false);
        // Programming record still reveals verdict
        assert.equal(hwByPid.get(9)?.status, STATUS.STATUS_ACCEPTED);
        assert.equal(hwByPid.get(9)?.score, 100);

        // 2) Live legacy exam (rule === 'exam', !tdoc.setConfig) under needsTemplate === true
        resetCalls();
        currentTdoc = {
            domainId: 'd',
            docId: tid,
            rule: 'exam',
            entryMode: 'open',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            pids: [7, 8, 9],
            examShowVerdict: false,
        };
        const examSocket = makeSocket({ noTemplate: false, applyProjection: false, tdoc: currentTdoc });
        await examSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 7, status: STATUS.STATUS_ACCEPTED, score: 100 }));
        await examSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 8, status: STATUS.STATUS_WRONG_ANSWER, score: 20 }));
        await examSocket.onRecordChange(makeRecord({ _id: new ObjectId(), pid: 9, status: STATUS.STATUS_ACCEPTED, score: 100 }));
        await examSocket.queueClear();

        assert.equal(calls.problemGetListProjections.length, 1);
        expect(calls.problemGetListProjections[0]).to.include('problemKind');
        assert.equal(calls.renderedArgs.length, 3);

        const examByPid = new Map(calls.renderedArgs.map((arg) => [arg.rdoc.pid, arg.rdoc]));
        assert.equal(examByPid.get(7)?.status, 0);
        assert.equal('score' in (examByPid.get(7) || {}), false);
        assert.equal(examByPid.get(8)?.status, 0);
        assert.equal('score' in (examByPid.get(8) || {}), false);
        assert.equal(examByPid.get(9)?.status, STATUS.STATUS_ACCEPTED);
        assert.equal(examByPid.get(9)?.score, 100);
    });
});
