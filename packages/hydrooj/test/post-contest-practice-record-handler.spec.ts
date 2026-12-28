import { expect } from 'chai';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { capabilitiesForTeachPreset, createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS, type SetConfig } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import type { RecordDoc, Tdoc } from '../src/interface';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { setTeachCollaboratorCollectionForTest, type TeachCollaboratorDoc } from '../src/model/teach-collaborator';
import { registerStudentDirectory } from '../src/service/student-directory';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };

class TestPermissionError extends Error {
    name = 'PermissionError';
}

class TestNotFoundError extends Error {}

const PERM = {
    PERM_VIEW_RECORD: 1n,
    PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD: 2n,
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
    STATUS_CANCELED: 9,
    STATUS_IGNORED: 30,
    STATUS_WAITING: 20,
    STATUS_JUDGING: 21,
    STATUS_COMPILING: 22,
    STATUS_FETCHED: 23,
};

const tid = new ObjectId('687000000000000000000024');
const rid = new ObjectId('687000010000000000000024');
const beginAt = new Date('2026-07-23T00:00:00.000Z');
const endAt = new Date('2026-07-23T02:00:00.000Z');
const tdoc: Pick<Tdoc, 'domainId' | 'docId' | 'rule' | 'entryMode' | 'beginAt' | 'endAt' | 'pids' | '_code' | 'hintOverrides' | 'homeworkShowObjectiveVerdict'>
    & { setConfig?: SetConfig; duration?: number } = {
    domainId: 'd',
    docId: tid,
    rule: 'acm',
    entryMode: 'open',
    beginAt,
    endAt,
    pids: [7],
};
let virtualAttempt: { _id: ObjectId; uid: number; status: 'ended'; snapshot: { pids: number[] } } | null = null;
const hiddenProblem = {
    domainId: 'd',
    docId: 7,
    pid: 'H7',
    title: 'Hidden',
    hidden: true,
    difficulty: 7,
    problemKind: undefined as 'function' | 'single' | 'program_fill' | undefined,
    reference: undefined as { domainId: string; pid: number } | undefined,
    config: {},
};
const ordinaryRecord = {
    _id: rid,
    domainId: 'd',
    uid: 42,
    pid: 7,
    lang: 'cc.cc17',
    status: STATUS.STATUS_ACCEPTED,
    score: 100,
    time: 1,
    memory: 1,
    code: 'int main() {}',
    files: {},
    compilerTexts: [],
    judgeTexts: [],
    testCases: [],
    subtasks: {},
};

const calls = {
    recordQueries: [] as any[],
    rawProblems: [] as number[],
    viewableProblems: [] as number[],
    ongoingArgs: [] as any[][],
    studentQueries: [] as Array<{ domainId: string; uids: number[] }>,
    sent: [] as any[],
};
let currentRecord: any = ordinaryRecord;
let clientRequired = false;
let ongoing = false;
let viewableProblemAvailable = false;
let allowRecordDetails = true;
let allowRecordList = true;
let concealScore = false;
let listedProblems: Record<string, unknown> = {};
let inAudience = true;
let validClient = false;
let attended = true;
let beforeProjection: (() => Promise<void>) | undefined;
let beforeHintRead: (() => Promise<void>) | undefined;
let beforeRecordRead: (() => Promise<void>) | undefined;
let personalStart: Date | undefined;
let viewerProblemStatus: number | undefined;
const round = { _id: new ObjectId(), domainId: 'd', tid, participantKey: 'u:42', startedAt: beginAt, closedAt: null as Date | null };

function delayNextProjection() {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    beforeProjection = () => {
        beforeProjection = undefined;
        started.resolve();
        return resume.promise;
    };
    return { started: started.promise, resume: resume.resolve };
}

function cursor(rows: any[], beforeRead?: () => Promise<void>) {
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
            await beforeRead?.();
            return rows;
        },
    };
    return value;
}

const recordStub: any = {
    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
    RECORD_GENERATE: new ObjectId('000000000000000000000001'),
    RECORD_VERIFY: new ObjectId('000000000000000000000002'),
    PROJECTION_LIST: ['_id', 'domainId', 'uid', 'pid', 'contest', 'contestTeamId', 'setRoundId', 'setAcceptedAt', 'hackTarget', 'status', 'score', 'files', 'scoreCancellation'],
    getMulti(_domainId: string, query: any) {
        calls.recordQueries.push(query);
        if (recordStub.coll) return recordStub.coll.find({ domainId: _domainId, ...query });
        return cursor([currentRecord], beforeRecordRead);
    },
    async get() {
        const snapshot = currentRecord;
        await beforeRecordRead?.();
        return snapshot;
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
    requirePublishedForStudent(doc: Tdoc, manager: boolean) {
        if (!manager && doc.setConfig?.publication !== 'published') throw new TestNotFoundError('unpublished');
    },
    studentRecordHitsContestScope: async () => inAudience,
    isClientFinished: () => false,
    async get() {
        // A previously loaded contest does not see a later replacement of hintOverrides.
        return { ...tdoc };
    },
    async getStatus() {
        return { attend: attended ? 1 : 0, startAt: personalStart };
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
    async canShowRecordForUser(this: { user: ReturnType<typeof makeUser> }, doc: Tdoc, allowPerm?: boolean, scope?: 'list' | 'details') {
        if (!(scope === 'list' ? allowRecordList : allowRecordDetails)) return false;
        return !doc.setConfig?.settings.authorization || contestModel.canShowRecordForUser.call(this, doc, allowPerm, scope);
    },
    async canShowSelfRecordForUser() {
        return true;
    },
    async canShowScoreboardForUser() {
        return true;
    },
    canFilterRecordStatus() {
        return true;
    },
    async applyProjection(doc: Tdoc, rdoc: RecordDoc, actor: Parameters<typeof contestModel.applyProjection>[2]) {
        const [projected] = await contestStub.applyProjectionBatch(doc, [rdoc], actor);
        return projected;
    },
    async applyProjectionBatch(doc: Tdoc, records: RecordDoc[], actor: Parameters<typeof contestModel.applyProjection>[2]) {
        await beforeProjection?.();
        if (concealScore) return records.map((rdoc) => ({ ...rdoc, score: null, testCases: [] }));
        return doc.setConfig ? contestModel.applyProjectionBatch(doc, records, actor) : records;
    },
    isDone(doc: Tdoc, status?: { startAt?: Date }) {
        if (!doc.duration) return true;
        return doc.endAt <= new Date() || (!!status?.startAt && +status.startAt + doc.duration * 3_600_000 <= Date.now());
    },
    isClientRequired() {
        return clientRequired;
    },
    isOngoing(...args: any[]) {
        calls.ongoingArgs.push(args);
        return ongoing;
    },
};

const problemStub: any = {
    async getList() { return listedProblems; },
    PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title', 'hidden'],
    PROJECTION_PUBLIC: ['domainId', 'docId', 'pid', 'title', 'hidden'],
    PROJECTION_CONTEST_LIST: ['domainId', 'docId', 'pid', 'title'],
    default: {},
    async get(_domainId: string, pid: number, projection?: string[]) {
        calls.rawProblems.push(Number(pid));
        if (projection?.includes('reference') && projection.includes('config')) await beforeHintRead?.();
        if (_domainId === 'source' && pid === 71) {
            return { config: { cases: [{ hint: 'reference hint', hintTeacher: true }] } };
        }
        if (projection?.length === 1 && projection[0] === 'config') return { config: structuredClone(hiddenProblem.config) };
        return Number(pid) === 7 ? hiddenProblem : { ...hiddenProblem, docId: Number(pid) };
    },
    getMulti() {
        const value: any = {
            limit() {
                return value;
            },
            async toArray() {
                return [hiddenProblem];
            },
        };
        return value;
    },
    async getViewableAuthorized(_domainId: string, pid: number) {
        calls.viewableProblems.push(Number(pid));
        return viewableProblemAvailable ? hiddenProblem : null;
    },
    async getStatus() {
        return viewerProblemStatus === undefined ? null : { status: viewerProblemStatus };
    },
};

const userStub: any = {
    async getById(_domainId: string, uid: number) {
        return { _id: uid, uname: `u${uid}` };
    },
    async getByUname(_domainId: string, uname: string) {
        return uname === 'u42' ? { _id: 42, uname } : null;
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
    active = true;

    send(payload: unknown) {
        calls.sent.push(payload);
    }

    close() {}

    async renderHTML() {
        return '';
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
        ValidationError,
        ContestNotFoundError: TestNotFoundError,
        ProblemNotFoundError: TestNotFoundError,
        RecordNotFoundError: TestNotFoundError,
    },
    {
        get(target, key: string) {
            return target[key] || TestNotFoundError;
        },
    },
);

const recordHandlerPath = require.resolve('../src/handler/record.ts');
const participationPath = require.resolve('../src/lib/set-participation-access.ts');
const contestPath = require.resolve('../src/model/contest.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromRecordHandler = parent?.filename === recordHandlerPath;
    if (request === '../service/db' || request === './db') {
        return {
            __esModule: true,
            default: { collection: (name: string) => name === 'contest.rounds' ? { find: () => cursor([{ ...round }]) } : {} },
        };
    }
    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: {} };
    if (parent?.filename === contestPath) {
        if (request === './problem') return { __esModule: true, default: problemStub, ProblemModel: problemStub };
        if (request === './record') return { __esModule: true, default: recordStub };
        if (request === './document') return { TYPE_CONTEST: 30 };
        if (['./message', './oplog', './user'].includes(request)) return { __esModule: true, default: {} };
    }
    if (parent?.filename === participationPath) {
        if (request === '../model/contest') return contestStub;
        if (request === '../model/builtin') return { PERM, PRIV, STATUS };
        if (request === '../error') return errors;
        if (request === './container-visibility') return { decideContainerVisibility: async () => undefined };
        if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
        if (request === '../model/homework-access') {
 return { assertHomeworkAccess: async () => {
            if (!inAudience) throw new TestNotFoundError('homework audience');
        } };
}
    }
    if (fromRecordHandler && request === 'js-yaml') return { load: (value: unknown) => value };
    if (fromRecordHandler && request === '../error') return errors;
    if (fromRecordHandler && request === '../lib/issued-workspace') {
        return { ...originalLoad.call(this, request, parent, isMain), legacyWorkspacePaper: async () => null };
    }
    if (fromRecordHandler && request === '../lib/teach-access') return { canManageTeachContainer: (actor: ReturnType<typeof makeUser>) => actor.hasPerm() };
    if (fromRecordHandler && request === '../lib/set-problem-access') {
 return {
        currentSetProblemPids: async () => null,
        projectCurrentSetTdoc: async (doc: Tdoc) => doc,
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
                return null;
            },
        };
    }
    if (fromRecordHandler && request === '../lib/testdataConfig') {
        return {
            parseConfig: async (config: unknown) => config,
        };
    }
    if (fromRecordHandler && request === '../model/problem') return { default: problemStub, ...problemStub };
    if (fromRecordHandler && request === '../model/problem-access') {
        return {
            PROBLEM_ACL_INTERNAL_FIELDS: new Set(['aclMutationRevision', 'aclMutationLocks', 'aclWriteClaim']),
            async readContextViewableProblem(_domainId: string, user: any, context: any, adapters: any) {
                const face =
                    context.kind === 'record-detail'
                        ? !context.authorizedSetRecord && !context.contextualProblemAccess &&
                          !context.virtualAttemptId &&
                          (!context.tdoc || (!context.teamRecordAccess && !context.tsdoc?.attend))
                            ? 'direct-stable'
                            : 'container'
                        : context.kind === 'record-detail-connection'
                          ? !context.authorizedSetRecord && !context.contextualProblemAccess &&
                            !context.virtualAttemptId &&
                            (!context.contest || (!context.teamRecordAccess && user._id !== context.recordUid))
                              ? 'direct-stable'
                              : 'container'
                          : (() => {
                                throw new TypeError(context.kind);
                            })();
                if (face === 'container') return adapters.readContainer();
                const pdoc = await adapters.readDirectStable();
                calls.viewableProblems.push(Number(pdoc?.docId));
                return viewableProblemAvailable ? pdoc : null;
            },
        };
    }
    if (fromRecordHandler && request === '../model/record') return { __esModule: true, default: recordStub, ...recordStub };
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
            Time: { week: 7 * 24 * 60 * 60 * 1000, getObjectID: () => rid },
        };
    }
    if (fromRecordHandler && request === './contest') {
        return {
            ContestDetailBaseHandler: HandlerStub,
            async hideAssignRestrictedContest() {
                if (!inAudience) throw new TestNotFoundError('contest audience');
            },
            async assertHomeworkAccessOrHide() {
                if (!inAudience) throw new TestNotFoundError('homework audience');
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
                    return virtualAttempt;
                },
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let recordHandlerModule: typeof import('../src/handler/record');
let contestModel: typeof import('../src/model/contest');
try {
    delete require.cache[recordHandlerPath];
    recordHandlerModule = require(recordHandlerPath);
    contestModel = require(contestPath);
} finally {
    Module._load = originalLoad;
}

function makeUser(uid = 42, ...grants: bigint[]) {
    return {
        _id: uid,
        group: [],
        own: () => false,
        hasPerm: (perm?: bigint) => perm === PERM.PERM_ATTEND_CONTEST || perm === PERM.PERM_ATTEND_HOMEWORK
            || (perm !== undefined && grants.includes(perm)),
        hasPriv: () => false,
    };
}

function makeHandler(Ctor: any): any {
    const handler = new Ctor() as HandlerStub;
    handler.user = makeUser();
    handler.response = { body: {} };
    handler.args = {};
    (handler as any).domain = { _id: 'd' };
    (handler as any).session = {};
    (handler as any).translate = (value: string) => value;
    return handler as any;
}

class RecordingStudentDirectory extends InMemoryStudentDirectory {
    async findStudentsByUserIds(domainId: string, uids: number[]) {
        calls.studentQueries.push({ domainId, uids });
        return super.findStudentsByUserIds(domainId, uids);
    }
}
const student = studentRecord({ domainId: 'd', boundUserId: 42, studentId: '240000042', realName: '学生甲' });
registerStudentDirectory(new RecordingStudentDirectory({ students: [student] }));

beforeEach(() => {
    beforeProjection = undefined;
    beforeHintRead = undefined;
    beforeRecordRead = undefined;
    student.groupIds = [];
    round.closedAt = null;
    viewerProblemStatus = undefined;
    personalStart = undefined;
    delete tdoc.duration;
    delete tdoc.homeworkShowObjectiveVerdict;
    virtualAttempt = null;
    calls.recordQueries.length = 0;
    calls.rawProblems.length = 0;
    calls.viewableProblems.length = 0;
    calls.ongoingArgs.length = 0;
    calls.studentQueries.length = 0;
    calls.sent.length = 0;
    currentRecord = { ...ordinaryRecord };
    clientRequired = false;
    ongoing = false;
    viewableProblemAvailable = false;
    hiddenProblem.problemKind = undefined;
    hiddenProblem.reference = undefined;
    hiddenProblem.config = {};
    delete tdoc.setConfig;
    delete tdoc.hintOverrides;
    allowRecordDetails = true;
    allowRecordList = true;
    concealScore = false;
    listedProblems = {};
    inAudience = true;
    validClient = false;
    attended = true;
    delete tdoc._code;
    tdoc.rule = 'acm';
    tdoc.beginAt = beginAt;
    tdoc.endAt = endAt;
    (global.Hydro.model as unknown as Record<string, unknown>).vigilguard = {
        clientSessionKeyFromSession: () => 'test-session',
        isValidClientSessionForContest: async () => validClient,
    };
});

describe('configured record socket permissions', () => {
    async function listSocket() {
        const socket = makeHandler(recordHandlerModule.RecordMainConnectionHandler);
        socket.args.domainId = 'd';
        await socket.prepare('d', tid);
        socket.noTemplate = true;
        return socket;
    }

    function configureRecord(purpose: 'exam' | 'homework' = 'exam') {
        tdoc.setConfig = { ...createDraftConfig(purpose), publication: 'published' };
        tdoc.setConfig.settings.authorization = { defaults: { ...SET_DEFAULT_PERMISSIONS, records: 'details' }, groups: [] };
        tdoc.beginAt = new Date(Date.now() - 60_000);
        tdoc.endAt = new Date(Date.now() + 60_000);
        currentRecord = { ...ordinaryRecord, uid: 43, contest: tid };
    }

    function configureHints() {
        configureRecord();
        currentRecord.uid = 42;
        currentRecord.testCases = [3, 2, 1].map((id) => ({ id, subtaskId: 9, status: 2, message: 'private message' }));
        hiddenProblem.problemKind = 'program_fill';
        hiddenProblem.config = {
            type: 'program_fill', mode: 'compile',
            subtasks: [{ id: 9, cases: [
                { id: 3, hint: 'public text', hintPublic: true, videoUrl: 'old video' },
                { id: 1, hint: 'teacher text', hintTeacher: true, videoUrl: 'private video' },
                { id: 2, hint: 'private text', videoUrl: 'open video', videoPublic: true },
                { id: 4, hint: 'unreported case', hintPublic: true },
            ] }],
        };
    }

    it('orders the workspace history before paging and keeps score-only feedback projected', async () => {
        const mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        const client = await new MongoClient(mongo.getUri()).connect();
        try {
            const coll = client.db('workspace').collection('record');
            recordStub.coll = coll;
            const read = async (page: number) => {
                const handler = makeHandler(recordHandlerModule.RecordListHandler);
                handler.tsdoc = { attend: 1 };
                await handler.get('d', page, 7, tid, false, false, '42', undefined, undefined, false, false, false, false, '', '', true);
                return handler.response.body.rdocs as Array<Partial<RecordDoc> & { judging?: boolean; workspaceExcluded?: boolean }>;
            };
            const record = { ...ordinaryRecord, contest: tid };
            const rows = Array.from({ length: 21 }, (_, index) => ({
                ...record, _id: ObjectId.createFromTime(100 + index),
                ...(index === 1 ? {} : { setAcceptedAt: new Date(index ? 100_000 + index * 1000 + 100 : 121_300) }),
            }));
            await coll.insertMany([
                ...rows, { ...record, _id: new ObjectId(), uid: 43 }, { ...record, _id: new ObjectId(), domainId: 'other' },
                { ...record, _id: new ObjectId(), pid: 8 }, { ...record, _id: new ObjectId(), setPractice: { tid } },
            ]);
            tdoc.rule = 'homework';
            const first = await read(1);
            assert.equal(first.length, 20);
            assert.deepEqual(first[0]._id, rows[0]._id);
            assert.deepEqual(first[0].setAcceptedAt, rows[0].setAcceptedAt);
            assert.equal(first[0].code, undefined);
            assert.deepEqual((await read(2)).map((row) => row._id), [rows[1]._id]);

            configureHints();
            tdoc.setConfig!.settings.feedback.programFillChannel = 'objective';
            tdoc.setConfig!.settings.feedback.objective = { when: 'immediate', reveal: 'score' };
            await coll.updateMany({ contest: tid }, { $set: { setRoundId: round._id } });
            await coll.updateOne({ _id: rows[0]._id }, { $set: { status: STATUS.STATUS_CANCELED } });
            const [canceled, accepted] = await read(1);
            assert.equal(canceled.workspaceExcluded, true);
            assert.equal(canceled.status, undefined);
            assert.equal(accepted.status, undefined);
            assert.equal(accepted.judging, false);
            assert.equal(accepted.score, 100);
            assert.equal(accepted.workspaceExcluded, undefined);
            assert.equal(accepted.code, undefined);
        } finally {
            delete recordStub.coll;
            await client.close();
            await mongo.stop();
        }
    });

    it('limits workspace history ordering to the signed-in participant and a single problem', async () => {
        const read = async (pid: number | undefined, uid: string) => {
            const handler = makeHandler(recordHandlerModule.RecordListHandler);
            handler.user = makeUser(42, PERM.PERM_VIEW_RECORD);
            handler.tsdoc = { attend: 1 };
            await handler.get('d', 1, pid, tid, false, false, uid, undefined, undefined, false, false, false, false, '', '', true);
        };
        await assert.rejects(read(undefined, '42'), ValidationError);
        await assert.rejects(read(7, '43'), ValidationError);
        assert.equal(calls.recordQueries.length, 0);
    });

    function changeFeedback(reveal: 'full' | 'verdict' | 'none') {
        const next = structuredClone(tdoc.setConfig!);
        next.settings.feedback.code.reveal = reveal;
        next.revision++;
        tdoc.setConfig = next;
    }

    function grantWithGroup() {
        const id = new ObjectId();
        student.groupIds = [id];
        tdoc.setConfig!.settings.authorization = {
            defaults: { ...SET_DEFAULT_PERMISSIONS, problems: 'hidden' },
            groups: [{ ...SET_DEFAULT_PERMISSIONS, records: 'details', groupId: id.toHexString() }],
        };
    }

    async function detailSocket(noTemplate = true) {
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async () => undefined;
        const closed: number[] = [];
        socket.close = (code: number) => closed.push(code);
        await socket.prepare('d', rid, undefined, false, noTemplate);
        return { socket, closed };
    }

    async function readHintPage() {
        const page = makeHandler(recordHandlerModule.RecordDetailHandler);
        await page.prepare('d', rid);
        await page.get('d', rid);
        return page.response.body;
    }

    it('rebuilds the legacy ACM detail from the original record when the deadline passes during rendering', async (t) => {
        configureHints();
        delete tdoc.setConfig;
        t.mock.timers.enable({ apis: ['Date'], now: +tdoc.endAt - 1 });
        t.mock.method(contestStub, 'applyProjectionBatch', contestModel.applyProjectionBatch);
        const { socket } = await detailSocket(false);
        t.after(() => socket.cleanup());
        const renderings: string[] = [];
        socket.renderHTML = async (name: string, { rdoc }: { rdoc: RecordDoc }) => {
            const details = JSON.stringify({ score: rdoc.score, cases: rdoc.testCases.length });
            if (name === 'record_detail_status.html') {
                renderings.push(details);
                if (renderings.length === 1) t.mock.timers.tick(1);
            }
            return details;
        };
        await socket.sendUpdate(currentRecord);
        const released = JSON.stringify({ score: 100, cases: 3 });
        assert.deepEqual(renderings, [JSON.stringify({ cases: 0 }), released]);
        assert.deepEqual(calls.sent.map((payload) => payload.status_html), [released]);
        assert.equal(currentRecord.testCases.length, 3);
        assert.equal(currentRecord.score, 100);
    });

    it('resolves all three case hint settings by judge ID and leaves video permissions independent', async () => {
        configureHints();
        const inherited = { '9-3': { hint: 'public text', videoUrl: 'old video' }, '9-2': { videoUrl: 'open video' } };
        assert.deepEqual((await readHintPage()).testHints, inherited);
        tdoc.hintOverrides = { 8: 'on' };
        assert.deepEqual((await readHintPage()).testHints, inherited);
        tdoc.hintOverrides = { 7: 'on' };
        assert.deepEqual((await readHintPage()).testHints, { ...inherited, '9-1': { hint: 'teacher text' } });
        tdoc.hintOverrides = { 7: 'off' };
        assert.deepEqual((await readHintPage()).testHints, { '9-3': { videoUrl: 'old video' }, '9-2': { videoUrl: 'open video' } });
    });

    it('withholds case hints while judging, after details are projected away and when the problem is hidden', async () => {
        configureHints();
        tdoc.hintOverrides = { 7: 'on' };
        currentRecord.status = STATUS.STATUS_JUDGING;
        assert.deepEqual((await readHintPage()).testHints, {});
        currentRecord.status = STATUS.STATUS_ACCEPTED;
        concealScore = true;
        assert.deepEqual((await readHintPage()).testHints, {});
        concealScore = false;
        tdoc.setConfig!.settings.authorization!.defaults.problems = 'hidden';
        assert.deepEqual((await readHintPage()).testHints, {});
    });

    it('uses the referenced test cases and the local set problem ID for hint authorization', async () => {
        configureRecord('homework');
        hiddenProblem.problemKind = 'function';
        hiddenProblem.reference = { domainId: 'source', pid: 71 };
        currentRecord.testCases = [{ id: 1, status: 2 }];
        tdoc.hintOverrides = { 71: 'on' };
        assert.deepEqual((await readHintPage()).testHints, {});
        tdoc.hintOverrides = { 7: 'on' };
        assert.deepEqual((await readHintPage()).testHints, { '1-1': { hint: 'reference hint' } });
    });

    it('replaces the case hints on the record socket when judging ends or access changes', async () => {
        configureHints();
        tdoc.hintOverrides = { 7: 'on' };
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async (rdoc: unknown) => { await socket.sendUpdate(rdoc); };
        currentRecord.status = STATUS.STATUS_JUDGING;
        await socket.prepare('d', rid, undefined, false, true);
        assert.deepEqual(calls.sent.at(-1).testHints, {});
        currentRecord.status = STATUS.STATUS_ACCEPTED;
        await socket.sendUpdate(currentRecord);
        assert.deepEqual(calls.sent.at(-1).testHints['9-1'], { hint: 'teacher text' });
        concealScore = true;
        await socket.sendUpdate(currentRecord);
        assert.deepEqual(calls.sent.at(-1).testHints, {});
    });

    (['homework', 'exam'] as const).forEach((rule) => {
        it(`reloads legacy ${rule} hints, feedback and audience before each detail push`, async () => {
            configureHints();
            delete tdoc.setConfig;
            tdoc.rule = rule;
            tdoc.hintOverrides = { 7: 'on' };
            currentRecord.status = STATUS.STATUS_JUDGING;
            const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
            socket.onRecordChange = async (rdoc: unknown) => { await socket.sendUpdate(rdoc); };
            const closed: number[] = [];
            socket.close = (code: number) => closed.push(code);
            await socket.prepare('d', rid, undefined, false, true);
            assert.deepEqual(calls.sent.at(-1).testHints, {});

            currentRecord.status = STATUS.STATUS_ACCEPTED;
            tdoc.hintOverrides = { 7: 'off' };
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent.at(-1).testHints, { '9-3': { videoUrl: 'old video' }, '9-2': { videoUrl: 'open video' } });
            tdoc.hintOverrides = { 7: 'on' };
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent.at(-1).testHints['9-1'], { hint: 'teacher text' });
            concealScore = true;
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent.at(-1).testHints, {});

            inAudience = false;
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(closed, [4003]);
            assert.equal(calls.sent.length, 4);
            await socket.cleanup();
        });
    });

    (['disable text', 'hide verdict', 'hide problem'] as const).forEach((change) => {
        it(`rechecks the last detail push when teachers ${change} during a slow hint read`, async () => {
            configureHints();
            if (change !== 'hide problem') {
                delete tdoc.setConfig;
                tdoc.rule = 'homework';
            }
            tdoc.hintOverrides = { 7: 'on' };
            const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
            socket.onRecordChange = async () => undefined;
            await socket.prepare('d', rid, undefined, false, true);
            const started = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            beforeHintRead = () => {
                started.resolve();
                return resume.promise;
            };
            try {
                const pending = socket.sendUpdate(currentRecord);
                await started.promise;
                if (change === 'disable text') tdoc.hintOverrides = { 7: 'off' };
                if (change === 'hide verdict') tdoc.homeworkShowObjectiveVerdict = false;
                if (change === 'hide problem') {
                    tdoc.setConfig = structuredClone(tdoc.setConfig!);
                    tdoc.setConfig.settings.authorization!.defaults.problems = 'hidden';
                }
                resume.resolve();
                await pending;
                assert.equal(calls.sent.length, 1);
                assert.deepEqual(calls.sent[0].testHints, change === 'disable text'
                    ? { '9-3': { videoUrl: 'old video' }, '9-2': { videoUrl: 'open video' } } : {});
                if (change === 'hide verdict') assert.equal(calls.sent[0].rdoc.testCases, undefined);
            } finally {
                resume.resolve();
                await socket.cleanup();
            }
        });
    });

    it('applies the personal homework deadline to both HTTP and live compiled fill hints', async () => {
        configureHints();
        delete tdoc.setConfig;
        tdoc.rule = 'homework';
        tdoc.duration = 1;
        tdoc.beginAt = new Date(Date.now() - 7_200_000);
        personalStart = new Date(Date.now() - 60_000);
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async () => undefined;
        await socket.prepare('d', rid, undefined, false, true);
        try {
            assert.deepEqual((await readHintPage()).testHints, {});
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent.at(-1).testHints, {});
            personalStart = new Date(Date.now() - 3_700_000);
            const released = (await readHintPage()).testHints;
            assert.equal(released['9-3'].hint, 'public text');
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent.at(-1).testHints, released);
        } finally {
            await socket.cleanup();
        }
    });

    it('closes without stale hints when the policy changes again during the last detail push', async () => {
        configureHints();
        delete tdoc.setConfig;
        tdoc.rule = 'homework';
        tdoc.hintOverrides = { 7: 'on' };
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async () => undefined;
        const closed: number[] = [];
        socket.close = (code: number) => closed.push(code);
        await socket.prepare('d', rid, undefined, false, true);
        beforeHintRead = async () => {
            tdoc.hintOverrides = { 7: tdoc.hintOverrides?.[7] === 'on' ? 'off' : 'on' };
        };
        try {
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(calls.sent, []);
            assert.deepEqual(closed, [1013]);
        } finally {
            await socket.cleanup();
        }
    });

    it('requests a reconnect if full changes to verdict during hint lookup and then to none during reprojection', async () => {
        configureHints();
        const { socket, closed } = await detailSocket();
        beforeHintRead = async () => {
            changeFeedback('verdict');
            beforeProjection = async () => {
                beforeProjection = undefined;
                changeFeedback('none');
            };
        };
        try {
            await socket.sendUpdate(currentRecord);
            assert.equal(tdoc.setConfig!.settings.feedback.code.reveal, 'none');
            assert.deepEqual(calls.sent, []);
            assert.deepEqual(closed, [1013]);
        } finally {
            await socket.cleanup();
        }
    });

    it('removes hints when group membership no longer grants problem access during a hint read', async () => {
        configureHints();
        grantWithGroup();
        const { socket, closed } = await detailSocket();
        beforeHintRead = async () => { student.groupIds = []; };
        try {
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(closed, []);
            assert.equal(calls.sent.length, 1);
            assert.equal(calls.sent[0].rdoc.status, STATUS.STATUS_ACCEPTED);
            assert.deepEqual(calls.sent[0].testHints, {});
        } finally {
            await socket.cleanup();
        }
    });

    (['group', 'audience', 'deadline'] as const).forEach((revoke) => {
        it(`stops detail delivery after ${revoke} revocation during a hint read`, async (t) => {
            configureHints();
            currentRecord.uid = 43;
            if (revoke === 'group') grantWithGroup();
            if (revoke === 'deadline') {
                t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
                tdoc.setConfig!.settings.authorization!.defaults.afterEnd = false;
            }
            const { socket, closed } = await detailSocket();
            beforeHintRead = async () => {
                if (revoke === 'group') student.groupIds = [];
                if (revoke === 'audience') inAudience = false;
                if (revoke === 'deadline') t.mock.timers.tick(61_000);
            };
            try {
                await socket.sendUpdate(currentRecord);
                assert.deepEqual(calls.sent, []);
                assert.deepEqual(closed, [4003]);
            } finally {
                await socket.cleanup();
            }
        });
    });

    it('rechecks case release after a personal deadline changes during a legacy homework hint read', async () => {
        configureHints();
        delete tdoc.setConfig;
        tdoc.rule = 'homework';
        tdoc.duration = 1;
        tdoc.beginAt = new Date(Date.now() - 7_200_000);
        personalStart = new Date(Date.now() - 3_700_000);
        const { socket, closed } = await detailSocket();
        beforeHintRead = async () => { personalStart = new Date(Date.now() - 60_000); };
        try {
            await socket.sendUpdate(currentRecord);
            assert.deepEqual(closed, []);
            assert.deepEqual(calls.sent.map((item) => item.testHints), [{}]);
        } finally {
            await socket.cleanup();
        }
    });

    it('removes code when the viewer loses accepted status during a hint read', async () => {
        configureHints();
        delete tdoc.setConfig;
        currentRecord.uid = 43;
        viewableProblemAvailable = true;
        viewerProblemStatus = STATUS.STATUS_ACCEPTED;
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.user = makeUser(42, PERM.PERM_VIEW_RECORD, PERM.PERM_READ_RECORD_CODE_ACCEPT);
        socket.onRecordChange = async () => undefined;
        await socket.prepare('d', rid, undefined, false, true);
        assert.equal(socket.canViewCode, true);
        beforeHintRead = async () => { viewerProblemStatus = undefined; };
        try {
            await socket.sendUpdate(currentRecord);
            assert.equal(calls.sent.length, 1);
            assert.equal(calls.sent[0].rdoc.code, '');
            assert.deepEqual(calls.sent[0].rdoc.files, {});
        } finally {
            await socket.cleanup();
        }
    });

    (['detail', 'list'] as const).forEach((screen) => {
        async function updateSocket(noTemplate: boolean) {
            const { socket, closed } = screen === 'list'
                ? { socket: await listSocket(), closed: [] as number[] } : await detailSocket(noTemplate);
            socket.close = (code: number) => closed.push(code);
            socket.noTemplate = noTemplate;
            socket.throttleQueueClear = () => undefined;
            return {
                socket, closed,
                async send() {
                    if (screen === 'detail') return socket.sendUpdate(currentRecord);
                    await socket.onRecordChange(currentRecord);
                    await socket.queueClear();
                },
            };
        }

        it(`keeps HTTP and live ${screen} feedback aligned when a TA becomes a grades-only viewer`, async (t) => {
            configureRecord();
            changeFeedback('none');
            tdoc.setConfig!.settings.feedback.code.when = 'after_round';
            currentRecord.setRoundId = round._id;
            round.startedAt = tdoc.beginAt;
            round.participantKey = 'u:43';
            t.after(() => { round.participantKey = 'u:42'; });
            const collaborator: TeachCollaboratorDoc = {
                _id: new ObjectId(), domainId: 'd', docType: 30, docId: tid, uid: 42, active: true,
                preset: 'ta', capabilities: capabilitiesForTeachPreset('ta'), syncProblemVerify: false,
                source: 'direct', revision: 1, grantedBy: 1, grantedAt: beginAt, updatedBy: 1, updatedAt: beginAt,
            };
            type Collection = NonNullable<Parameters<typeof setTeachCollaboratorCollectionForTest>[0]>;
            const collaborators = {
                async findOne(query: Record<string, unknown>) {
                    return query.domainId === 'd' && query.docType === 30 && query.docId instanceof ObjectId
                        && query.docId.equals(tid) && query.uid === 42 && query.active === true ? collaborator : null;
                },
            };
            setTeachCollaboratorCollectionForTest(collaborators as Collection);
            t.after(() => setTeachCollaboratorCollectionForTest(null));
            const readPage = async () => {
                if (screen === 'detail') return (await readHintPage()).rdoc;
                const page = makeHandler(recordHandlerModule.RecordListHandler);
                await page.get('d', 1, undefined, tid);
                return page.response.body.rdocs[0];
            };
            const initial = await readPage();
            assert.equal(initial.score, 100);
            assert.equal(initial.status, STATUS.STATUS_ACCEPTED);
            const { socket, send, closed } = await updateSocket(true);
            t.after(() => socket.cleanup());
            await send();
            assert.equal(calls.sent.length, 1);
            assert.equal(calls.sent[0].rdoc.score, initial.score);
            assert.equal(calls.sent[0].rdoc.status, initial.status);
            if (screen === 'list') assert.equal(calls.sent[0].rdoc.code, undefined);
            else {
                assert.equal(calls.sent[0].rdoc.code, ordinaryRecord.code);
                collaborator.preset = 'custom';
                collaborator.capabilities = ['view_set', 'grade_manual'];
                await send();
                assert.equal(calls.sent[1].rdoc.score, initial.score);
                assert.equal(calls.sent[1].rdoc.code, '');
                assert.deepEqual(calls.sent[1].rdoc.files, {});
            }
            collaborator.preset = 'viewer';
            collaborator.capabilities = capabilitiesForTeachPreset('viewer');
            await send();
            if (screen === 'detail') {
                await assert.rejects(readPage, TestPermissionError);
                assert.deepEqual(closed, [4003]);
                assert.equal(calls.sent.length, 2);
            } else {
                const restricted = await readPage();
                assert.equal(restricted.score, undefined);
                assert.equal(restricted.status, undefined);
                assert.equal(calls.sent.length, 2);
                assert.equal(calls.sent[1].rdoc.score, undefined);
                assert.equal(calls.sent[1].rdoc.status, undefined);
            }
        });

        (['after_deadline', 'after_round'] as const).forEach((release) => {
            it(`refreshes ${screen} feedback when ${release} opens during HTML rendering`, async (t) => {
                configureHints();
                t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
                tdoc.setConfig!.settings.feedback.code.when = release;
                if (release === 'after_round') {
                    round.startedAt = tdoc.beginAt;
                    currentRecord.setRoundId = round._id;
                }
                const { socket, send } = await updateSocket(false);
                t.after(() => socket.cleanup());
                socket.renderHTML = async (_name: string, { rdoc }: { rdoc: RecordDoc }) => {
                    if (release === 'after_round') round.closedAt = new Date();
                    else if (Date.now() < +tdoc.endAt) t.mock.timers.tick(61_000);
                    return String(rdoc.status);
                };
                await send();
                assert.deepEqual(calls.sent.map((item) => item.html ?? item.status_html), [String(STATUS.STATUS_ACCEPTED)]);
            });
        });

        it(`reprojects a ${screen} update without test cases after a feedback change during projection`, async (t) => {
            configureRecord();
            const { socket, send } = await updateSocket(true);
            t.after(() => socket.cleanup());
            beforeProjection = async () => {
                beforeProjection = undefined;
                changeFeedback('none');
            };
            await send();
            assert.equal(calls.sent.length, 1);
            assert.equal(calls.sent[0].rdoc.status, undefined);
            assert.equal(calls.sent[0].rdoc.score, undefined);
        });

        it(`checks ${screen} access again after rendering the last HTML update`, async (t) => {
            configureRecord();
            grantWithGroup();
            const { socket, closed, send } = await updateSocket(false);
            t.after(() => socket.cleanup());
            socket.renderHTML = async () => {
                student.groupIds = [];
                return 'stale HTML';
            };
            await send();
            assert.deepEqual(calls.sent, []);
            assert.deepEqual(closed, [4003]);
        });
    });

    it('checks list membership again after a slow verdict projection', async () => {
        configureRecord();
        grantWithGroup();
        const socket = await listSocket();
        const closed: number[] = [];
        socket.close = (code: number) => closed.push(code);
        socket.throttleQueueClear = () => undefined;
        beforeProjection = async () => { student.groupIds = []; };
        try {
            await socket.onRecordChange(currentRecord);
            await socket.queueClear();
            assert.deepEqual(calls.sent, []);
            assert.deepEqual(closed, [4003]);
        } finally {
            await socket.cleanup();
        }
    });

    [false, true].forEach((racingEvent) => {
        it(`recovers a verdict missed before record subscriptions attach${racingEvent ? ' without overwriting a concurrent event' : ''}`, async () => {
            configureHints();
            const listeners = new Map<string, (handler: unknown) => Promise<void>>();
            await recordHandlerModule.apply({
                Route() {}, Connection() {},
                on(name: string, listener: (handler: unknown) => Promise<void>) { listeners.set(name, listener); },
            });
            const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
            socket.args.domainId = 'd';
            const final = currentRecord;
            currentRecord = { ...final, status: STATUS.STATUS_JUDGING, testCases: [] };
            const prepared = Promise.withResolvers<void>();
            const send = socket.sendUpdate.bind(socket);
            socket.sendUpdate = async (record: RecordDoc) => {
                await send(record);
                prepared.resolve();
            };
            try {
                await socket.prepare('d', rid, undefined, false, true);
                await prepared.promise;
                assert.equal(calls.sent.at(-1).rdoc.status, STATUS.STATUS_JUDGING);
                calls.sent.length = 0;
                // The framework installs subscriptions after prepare and before connection/active.
                currentRecord = final;
                const updates: Promise<void>[] = [];
                socket.throttleSend.cancel();
                socket.throttleSend = (doc: RecordDoc) => { updates.push(socket.sendUpdate(doc)); };
                if (racingEvent) {
                    beforeRecordRead = async () => {
                        beforeRecordRead = undefined;
                        currentRecord = { ...final, score: 70, status: 2 };
                        await socket.onRecordChange(currentRecord);
                    };
                }
                await listeners.get('connection/active')?.(socket);
                await Promise.all(updates);
                assert.deepEqual(calls.sent.map((item) => item.rdoc.status), [racingEvent ? 2 : STATUS.STATUS_ACCEPTED]);
                assert.equal(calls.sent[0].testHints['9-3'].hint, 'public text');
            } finally {
                await socket.cleanup();
            }
        });
    });

    it('drops a slow projection after a later legacy detail push has disabled hints', async () => {
        configureHints();
        delete tdoc.setConfig;
        tdoc.rule = 'homework';
        tdoc.hintOverrides = { 7: 'on' };
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async () => undefined;
        await socket.prepare('d', rid, undefined, false, true);
        const { started, resume } = delayNextProjection();
        try {
            const first = socket.sendUpdate(currentRecord);
            await started;
            tdoc.hintOverrides = { 7: 'off' };
            await socket.sendUpdate(currentRecord);
            resume();
            await first;
            assert.equal(calls.sent.length, 1);
            assert.deepEqual(calls.sent[0].testHints, { '9-3': { videoUrl: 'old video' }, '9-2': { videoUrl: 'open video' } });
        } finally {
            resume();
            await socket.cleanup();
        }
    });

    it('delivers only authorized case hint text to the live exam client', async () => {
        configureHints();
        tdoc.hintOverrides = { 7: 'on' };
        clientRequired = true;
        validClient = true;
        ongoing = true;
        const body = await readHintPage();
        assert.equal(body.examRecordCodeOnly, true);
        assert.deepEqual(body.testHints, { '9-3': { hint: 'public text' }, '9-1': { hint: 'teacher text' } });
        assert.doesNotMatch(JSON.stringify(body), /private|video|unreported case|testCases/);
        concealScore = true;
        assert.equal((await readHintPage()).testHints, undefined);
    });

    it('checks the record own set audience without a tid query for HTTP and WebSocket', async () => {
        for (const purpose of ['exam', 'homework'] as const) {
            configureRecord(purpose);
            inAudience = false;
            for (const Ctor of [recordHandlerModule.RecordDetailHandler, recordHandlerModule.RecordDetailConnectionHandler]) {
                const handler = makeHandler(Ctor);
                await assert.rejects(() => handler.prepare('d', rid), TestNotFoundError);
            }
        }
        assert.equal(calls.sent.length, 0);
    });

    it('requires a live bound client for a configured record, even without tid', async () => {
        configureRecord();
        clientRequired = true;
        for (const Ctor of [recordHandlerModule.RecordDetailHandler, recordHandlerModule.RecordDetailConnectionHandler]) {
            const handler = makeHandler(Ctor);
            await assert.rejects(() => handler.prepare('d', rid), TestPermissionError);
        }
    });

    it('requires invitation attendance before granting record list or detail access', async () => {
        configureRecord();
        tdoc._code = 'invitation';
        attended = false;
        for (const Ctor of [recordHandlerModule.RecordDetailHandler, recordHandlerModule.RecordDetailConnectionHandler]) {
            await assert.rejects(() => makeHandler(Ctor).prepare('d', rid), TestPermissionError);
        }
        await assert.rejects(() => makeHandler(recordHandlerModule.RecordListHandler).get('d', 1, undefined, tid), TestPermissionError);
        await assert.rejects(() => makeHandler(recordHandlerModule.RecordMainConnectionHandler).prepare('d', tid), TestPermissionError);
        attended = true;
        await makeHandler(recordHandlerModule.RecordDetailHandler).prepare('d', rid);
    });

    it('uses the authorized set for hidden problem details in HTTP and the live socket', async () => {
        configureRecord();
        const page = makeHandler(recordHandlerModule.RecordDetailHandler);
        await page.prepare('d', rid);
        await page.get('d', rid);
        assert.equal(page.response.body.pdoc.docId, hiddenProblem.docId);
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.onRecordChange = async (rdoc: unknown) => { await socket.sendUpdate(rdoc); };
        await socket.prepare('d', rid, undefined, false, true);
        assert.equal(calls.sent[0].rdoc.code, ordinaryRecord.code);
        assert.deepEqual(calls.viewableProblems, []);
    });

    it('excludes internal code receipts from record detail and live updates', async () => {
        configureRecord();
        currentRecord.setCodeOperation = { id: 'manual-id', hash: 'manual-hash' };
        const page = makeHandler(recordHandlerModule.RecordDetailHandler);
        await page.prepare('d', rid);
        await page.get('d', rid);
        const socket = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        socket.tdoc = tdoc;
        socket.noTemplate = true;
        await socket.sendUpdate(currentRecord);
        assert.equal(page.response.body.rdoc.setCodeOperation, undefined);
        assert.equal(calls.sent[0].rdoc.setCodeOperation, undefined);
        assert.equal(currentRecord.setCodeOperation.id, 'manual-id');
    });

    it('stops queued record updates after audience removal', async () => {
        configureRecord();
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        handler.tdoc = tdoc;
        handler.noTemplate = true;
        const closed: number[] = [];
        handler.close = (code: number) => closed.push(code);
        await handler.sendUpdate(currentRecord);
        inAudience = false;
        await handler.sendUpdate(currentRecord);
        assert.equal(calls.sent.length, 1);
        assert.deepEqual(closed, [4003]);
    });

    it('only exposes difficulty in a student record when enabled', async () => {
        configureRecord();
        for (const showDifficulty of [false, true]) {
            tdoc.setConfig!.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, showDifficulty };
            const page = makeHandler(recordHandlerModule.RecordDetailHandler);
            await page.prepare('d', rid);
            await page.get('d', rid);
            assert.equal(page.response.body.pdoc.difficulty, showDifficulty ? 7 : undefined);
        }
    });

    it('retains answers but removes question text and choices when problem viewing is disabled', async () => {
        configureRecord();
        hiddenProblem.problemKind = 'single';
        currentRecord.code = 'q1: A';
        for (const problems of ['hidden', 'view'] as const) {
            hiddenProblem.config = { type: 'objective', answers: { q1: ['A', 10, { kind: 'single', prompt: 'private prompt', choices: ['first', 'second'] }] } };
            tdoc.setConfig!.settings.authorization!.defaults.problems = problems;
            const page = makeHandler(recordHandlerModule.RecordDetailHandler);
            await page.prepare('d', rid);
            await page.get('d', rid);
            const response = page.response.body;
            assert.equal(response.rdoc.code, 'q1: A');
            assert.equal(response.pdoc.config.questions[0].prompt, problems === 'view' ? 'private prompt' : undefined);
            assert.equal(response.pdoc.config.questions[0].choices?.[0], problems === 'view' ? 'first' : undefined);
            assert.equal(response.pdoc.config.options?.q1?.[0], problems === 'view' ? 'first' : undefined);
            assert.equal(response.pdoc.title, problems === 'view' ? 'Hidden' : '题目不可见');
        }
    });

    it('preserves manager record viewing when student access and difficulty are disabled', async () => {
        configureRecord();
        tdoc.setConfig!.settings.authorization!.defaults.problems = 'hidden';
        inAudience = false;
        clientRequired = true;
        const page = makeHandler(recordHandlerModule.RecordDetailHandler);
        page.user.hasPriv = () => true;
        await page.prepare('d', rid);
        await page.get('d', rid);
        assert.equal(page.response.body.pdoc.difficulty, 7);
        assert.equal(page.response.body.pdoc.title, 'Hidden');
    });

    it('also strips hidden question content from record list problem metadata', async () => {
        configureRecord();
        tdoc.setConfig!.settings.authorization!.defaults.problems = 'hidden';
        listedProblems = { 7: { ...hiddenProblem, problemKind: 'single', config: {
            type: 'objective', questions: [{ key: 'q1', kind: 'single', score: 10, prompt: 'private prompt', choices: ['first'] }],
            options: { q1: ['first'] },
        } } };
        const page = makeHandler(recordHandlerModule.RecordListHandler);
        await page.get('d', 1, undefined, tid);
        assert.deepEqual(page.response.body.pdict[7].config, { type: 'objective', questions: [{ key: 'q1', kind: 'single', score: 10 }] });
        assert.equal(page.response.body.pdict[7].title, '题目不可见');
    });

    it('checks the same audience in HTTP record lists and list socket connections', async () => {
        configureRecord();
        inAudience = false;
        const page = makeHandler(recordHandlerModule.RecordListHandler);
        await assert.rejects(() => page.get('d', 1, undefined, tid), TestNotFoundError);
        const socket = makeHandler(recordHandlerModule.RecordMainConnectionHandler);
        await assert.rejects(() => socket.prepare('d', tid), TestNotFoundError);
    });

    it('checks audience, client and list permission again after an update was queued', async () => {
        const revocations = [
            () => { inAudience = false; },
            () => { clientRequired = true; },
            () => { allowRecordList = false; },
        ];
        for (const revoke of revocations) {
            configureRecord();
            inAudience = true;
            clientRequired = false;
            allowRecordList = true;
            const socket = await listSocket();
            socket.throttleQueueClear = () => undefined;
            const closed: number[] = [];
            socket.close = (code: number) => closed.push(code);
            await socket.onRecordChange(currentRecord);
            revoke();
            await socket.queueClear();
            assert.deepEqual(closed, [4003]);
        }
        assert.equal(calls.sent.length, 0);
    });

    it('projects queued list results with the latest feedback settings', async () => {
        configureRecord();
        const socket = await listSocket();
        socket.throttleQueueClear = () => undefined;
        await socket.onRecordChange(currentRecord);
        concealScore = true;
        await socket.queueClear();
        assert.equal(calls.sent[0].rdoc.score, null);
    });

    it('rechecks the current page on reconnect after two list policy changes without a new judge event', async (t) => {
        configureRecord();
        const original = await listSocket();
        t.after(() => original.cleanup());
        const closed: number[] = [];
        original.close = (code: number) => closed.push(code);
        original.throttleQueueClear = () => undefined;
        beforeProjection = async () => {
            changeFeedback('verdict');
            beforeProjection = async () => {
                changeFeedback('none');
                beforeProjection = undefined;
            };
        };
        await original.onRecordChange(currentRecord);
        await original.queueClear();
        assert.deepEqual(closed, [1013]);
        assert.deepEqual(calls.sent, []);

        const reconnected = await listSocket();
        t.after(() => reconnected.cleanup());
        reconnected.throttleQueueClear = () => undefined;
        await reconnected.message({ rids: [rid.toHexString()] });
        await reconnected.queueClear();
        assert.equal(calls.sent.length, 1);
        assert.equal(calls.sent[0].rdoc._id, rid);
        assert.equal(calls.sent[0].rdoc.score, undefined);
        assert.equal(calls.sent[0].rdoc.status, undefined);
    });

    it('keeps a terminal list event that arrives while a reconnect is reading the previous snapshot', async (t) => {
        configureRecord();
        const socket = await listSocket();
        t.after(() => socket.cleanup());
        socket.throttleQueueClear = () => undefined;
        const judged = currentRecord;
        currentRecord = { ...judged, status: STATUS.STATUS_JUDGING, score: 0 };
        beforeRecordRead = async () => {
            currentRecord = judged;
            await socket.onRecordChange(judged);
            await socket.queueClear();
        };
        await socket.message({ rids: [rid.toHexString()] });
        await socket.queueClear();
        assert.deepEqual(calls.sent.map(({ rdoc }) => rdoc.status), [STATUS.STATUS_ACCEPTED]);
    });

    it('sends the newest snapshot and other records queued while a list update is in flight', async () => {
        configureRecord();
        const socket = await listSocket();
        const batches: Promise<void>[] = [];
        socket.throttleQueueClear = () => batches.push(socket.queueClear());
        const { started, resume } = delayNextProjection();
        await socket.onRecordChange({ ...currentRecord, status: STATUS.STATUS_WAITING });
        await started;
        const other = new ObjectId();
        await socket.onRecordChange({ ...currentRecord, status: STATUS.STATUS_JUDGING });
        await socket.onRecordChange({ ...currentRecord, _id: other });
        await socket.onRecordChange(currentRecord);
        resume();
        await batches[0];
        await Promise.all(batches);
        assert.deepEqual(calls.sent.filter(({ rdoc }) => rid.equals(rdoc._id)).map(({ rdoc }) => rdoc.status),
            [STATUS.STATUS_WAITING, STATUS.STATUS_ACCEPTED]);
        assert.equal(calls.sent.filter(({ rdoc }) => other.equals(rdoc._id)).length, 1);
        assert.equal(socket.queue.size, 0);
    });

    it('keeps a final verdict received before the trailing throttle tick', async () => {
        configureRecord();
        const socket = await listSocket();
        const batches: Promise<void>[] = [];
        const clear = socket.queueClear.bind(socket);
        socket.queueClear = () => {
            const batch = clear();
            batches.push(batch);
            return batch;
        };
        const { started, resume } = delayNextProjection();
        await socket.onRecordChange({ ...currentRecord, status: STATUS.STATUS_WAITING });
        await started;
        await socket.onRecordChange(currentRecord);
        resume();
        await batches[0];
        socket.throttleQueueClear.flush();
        await Promise.all(batches);
        socket.throttleQueueClear.cancel();
        assert.deepEqual(calls.sent.map(({ rdoc }) => rdoc.status), [STATUS.STATUS_WAITING, STATUS.STATUS_ACCEPTED]);
    });

    it('rechecks detail permission at the final send, including an already queued update', async () => {
        tdoc.setConfig = { ...createDraftConfig('exam'), publication: 'published' };
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler);
        handler.args = { domainId: 'd' };
        handler.tdoc = tdoc;
        handler.pdoc = hiddenProblem;
        handler.noTemplate = true;
        handler.user = makeUser(42, PERM.PERM_READ_RECORD_CODE);
        const closed: number[] = [];
        handler.close = (code: number) => closed.push(code);
        const queuedRecord = { ...ordinaryRecord, uid: 43, contest: tid };
        await handler.sendUpdate(queuedRecord);
        assert.equal(calls.sent[0].rdoc.code, ordinaryRecord.code);
        allowRecordDetails = false;
        await handler.sendUpdate(queuedRecord);
        assert.equal(calls.sent.length, 1);
        assert.deepEqual(closed, [4003]);
    });

    it('never includes code or private diagnostics in a list socket update', async () => {
        const handler = makeHandler(recordHandlerModule.RecordMainConnectionHandler);
        handler.args = { domainId: 'd' };
        handler.tid = tid.toHexString();
        handler.tdoc = tdoc;
        handler.noTemplate = true;
        await handler.onRecordChange({
            ...ordinaryRecord, uid: 43, contest: tid,
            compilerTexts: ['private diagnostic'], files: { code: 'private source key' }, scoreCancellation: { reason: 'private reason' },
        });
        await handler.queueClear();
        assert.deepEqual(calls.sent, [{ rdoc: {
            _id: rid, domainId: 'd', uid: 43, pid: 7, contest: tid, status: STATUS.STATUS_ACCEPTED, score: 100,
        }, recordScoreAction: null }]);
    });
});

describe('post-contest practice record handlers', () => {
    it('maps VP letter filters through its immutable paper instead of the formal contest pool', async () => {
        virtualAttempt = { _id: new ObjectId(), uid: 42, status: 'ended', snapshot: { pids: [8] } };
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        handler.tdoc = tdoc;
        await handler.get('d', 1, 'A', tid, false, true, '42');
        expect(calls.recordQueries[0].pid).to.equal(8);
        expect(calls.recordQueries[0].virtualAttemptId.equals(virtualAttempt._id)).to.equal(true);
    });

    it('applies authorized name and inclusive calendar filters before pagination', async () => {
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        handler.tdoc = tdoc;
        await handler.get('d', 2, undefined, tid, false, false, '学生甲', 'cc.cc17', 1, false, false, false, false, '2026-10-01', '2026-10-31');
        assert.equal(handler.response.body.pageSize, 20);
        const query = calls.recordQueries[0];
        expect(query.uid).to.equal(42);
        expect(query.lang).to.equal('cc.cc17');
        expect(query.status).to.equal(1);
        expect(query.$and[0]._id.$gte.getTimestamp().toISOString()).to.equal('2026-09-30T16:00:00.000Z');
        expect(query.$and[0]._id.$lt.getTimestamp().toISOString()).to.equal('2026-10-31T16:00:00.000Z');
    });

    it('keeps live record updates inside the selected user and date interval', async () => {
        const handler = makeHandler(recordHandlerModule.RecordMainConnectionHandler);
        handler.args.domainId = 'd';
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        await handler.prepare('d', tid, false, false, undefined, '学生甲', undefined, undefined, false, false, false, true, '2026-10-01', '2026-10-31');
        handler.throttleQueueClear = () => undefined;
        const within = ObjectId.createFromTime(Date.parse('2026-10-31T15:59:59Z') / 1000);
        await handler.onRecordChange({ ...ordinaryRecord, contest: tid, _id: ObjectId.createFromTime(Date.parse('2026-10-31T16:00:00Z') / 1000) });
        await handler.onRecordChange({ ...ordinaryRecord, contest: tid, _id: within, uid: 99 });
        expect([...handler.queue.keys()]).to.deep.equal([]);
        await handler.onRecordChange({ ...ordinaryRecord, contest: tid, _id: within });
        expect([...handler.queue.keys()]).to.deep.equal([within.toHexString()]);
    });

    it('queries only the current user ordinary records under an explicit practice scope', async () => {
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        handler.tsdoc = { attend: 1 };
        await handler.get('d', 1, 7, tid, true, false, '42', undefined, undefined, true);
        assert.equal(handler.response.body.pageSize, 10);

        expect(calls.recordQueries[0]).to.deep.equal({
            uid: 42,
            pid: 7,
            contest: { $exists: false },
            contestTeamId: { $exists: false },
            virtualAttemptId: { $exists: false },
            hackTarget: { $exists: false },
            input: { $exists: false },
            setPractice: { $exists: false },
            setPracticePretest: { $exists: false },
        });
        expect(handler.response.body.postContestPracticeActive).to.equal(true);
        expect(calls.viewableProblems).to.deep.equal([]);
    });

    it('keeps an ordinary tid list on immutable contest records', async () => {
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        handler.tsdoc = { attend: 1 };
        await handler.get('d', 1, 7, tid, false, false, '42', undefined, undefined, true);

        expect(calls.recordQueries[0]).to.deep.include({ contest: tid, uid: 42, pid: 7 });
        expect(handler.response.body.postContestPracticeActive).to.equal(false);
    });

    it('adds bound student identity to the ordinary record list only for a system admin', async () => {
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        await handler.get('d', 1, undefined, undefined, false, false, '42', undefined, undefined, true);
        expect(handler.response.body.studentDict).to.deep.equal({});
        expect(calls.studentQueries).to.deep.equal([]);

        const adminHandler = makeHandler(recordHandlerModule.RecordListHandler);
        adminHandler.user.hasPriv = (privilege: number) => privilege === PRIV.PRIV_EDIT_SYSTEM;
        await adminHandler.get('d', 1, undefined, undefined, false, false, '42', undefined, undefined, true);
        expect(adminHandler.response.body.studentDict).to.deep.equal({ 42: { studentId: '240000042', realName: '学生甲' } });
        expect(calls.studentQueries).to.deep.equal([{ domainId: 'd', uids: [42] }]);
    });

    it('rejects a forged problem outside the contest practice context', async () => {
        const handler = makeHandler(recordHandlerModule.RecordListHandler);
        handler.tsdoc = { attend: 1 };
        await assert.rejects(handler.get('d', 1, 8, tid, true, false, '42', undefined, undefined, true), TestPermissionError);
    });

    it('opens an owner hidden record through the validated practice context', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);
        handler.args = { tid, practice: true };
        handler.tdoc = tdoc;
        handler.tsdoc = { attend: 1 };

        await handler.prepare('d', rid, true);
        await handler.get('d', rid, false);

        expect(handler.response.body.postContestPracticeRecordAccess).to.equal(true);
        expect(handler.response.body.pdoc).to.equal(hiddenProblem);
        expect(calls.viewableProblems).to.deep.equal([]);
    });

    it('maps public function case hints to judge case ids without exposing private hints', async () => {
        tdoc.hintOverrides = { 7: 'on' };
        hiddenProblem.problemKind = 'function';
        hiddenProblem.config = {
            type: 'function',
            cases: [
                { input: 'a.in', output: 'a.out', hint: '检查零值。', hintPublic: true },
                { input: 'b.in', output: 'b.out', hint: 'private', hintPublic: false, hintTeacher: true },
                { input: 'c.in', output: 'c.out', hint: '检查最大值。', hintPublic: true },
            ],
        };
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);
        handler.args = { tid, practice: true };
        handler.tdoc = tdoc;
        handler.tsdoc = { attend: 1 };
        await handler.prepare('d', rid, true);
        await handler.get('d', rid, false);
        expect(handler.response.body.testHints).to.deep.equal({
            '1-1': { hint: '检查零值。' },
            '1-3': { hint: '检查最大值。' },
        });
    });

    it('shows public function hints while the homework is still open', async () => {
        const saved = { rule: tdoc.rule, endAt: tdoc.endAt };
        tdoc.rule = 'homework';
        tdoc.endAt = new Date('2027-01-01T00:00:00.000Z');
        hiddenProblem.problemKind = 'function';
        hiddenProblem.config = {
            type: 'function',
            cases: [
                { input: 'a.in', output: 'a.out', hint: '检查零值。', hintPublic: true },
                { input: 'b.in', output: 'b.out', hint: 'private', hintPublic: false },
            ],
        };
        try {
            const handler = makeHandler(recordHandlerModule.RecordDetailHandler);
            handler.args = { tid };
            handler.tdoc = tdoc;
            handler.tsdoc = { attend: 1 };
            currentRecord.contest = tid;
            currentRecord.testCases = [{ subtaskId: 1, id: 1, status: STATUS.STATUS_ACCEPTED }];
            await handler.prepare('d', rid, false);
            await handler.get('d', rid, false);
            expect(handler.response.body.testHints).to.deep.equal({
                '1-1': { hint: '检查零值。' },
            });
        } finally {
            tdoc.rule = saved.rule;
            tdoc.endAt = saved.endAt;
        }
    });

    it('rejects another user record even when the practice tid is valid', async () => {
        currentRecord = { ...ordinaryRecord, uid: 43 };
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);
        handler.args = { tid, practice: true };
        handler.tdoc = tdoc;
        handler.tsdoc = { attend: 1 };

        await assert.rejects(handler.prepare('d', rid, true), TestPermissionError);
    });

    it('rejects a nonparticipant hidden record practice context', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);
        handler.args = { tid, practice: true };
        handler.tdoc = tdoc;
        handler.tsdoc = { attend: 0 };

        await assert.rejects(handler.prepare('d', rid, true), TestPermissionError);
    });

    it('keeps the practice websocket on ordinary current-user records', async () => {
        const handler = makeHandler(recordHandlerModule.RecordMainConnectionHandler) as any;
        handler.args = { domainId: 'd' };
        await handler.prepare('d', tid, true, false, 7, '42', undefined, undefined, false, false, false, true);
        expect(handler.practice).to.equal(true);
        expect(handler.tid).to.equal(undefined);

        handler.throttleQueueClear = () => undefined;
        await handler.onRecordChange(currentRecord);
        await handler.queueClear();
        assert.deepEqual(calls.sent.map(({ rdoc }) => rdoc._id), [rid]);
    });

    it('opens the hidden record detail websocket only through the validated practice context', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler) as any;
        handler.args = { domainId: 'd', tid, practice: true };

        await handler.prepare('d', rid, tid, true, true);
        handler.throttleSend.cancel();
        clearTimeout(handler.disconnectTimeout);

        expect(handler.postContestPracticeRecordAccess).to.equal(true);
        expect(handler.pdoc).to.equal(hiddenProblem);
        expect(calls.viewableProblems).to.deep.equal([]);
    });

    it('declares distinct record-detail and record-detail-connection contexts', () => {
        const source = readFileSync(recordHandlerPath, 'utf8');
        expect(source).to.include("kind: 'record-detail' as const");
        expect(source).to.include("kind: 'record-detail-connection' as const");
        expect(source).to.include('readContextViewableProblem(');
        expect(source).to.include('readContainer: () => problem.get(');
        expect(source).not.to.include('loadManagedContainerPids');
        const detailIdx = source.indexOf("kind: 'record-detail' as const");
        const connectionIdx = source.indexOf("kind: 'record-detail-connection' as const");
        expect(connectionIdx).to.be.greaterThan(detailIdx);
        expect(source.slice(detailIdx, source.indexOf('};', detailIdx))).to.include('tsdoc: this.tsdoc');
        expect(source.slice(connectionIdx, source.indexOf('};', connectionIdx))).to.include('recordUid: rdoc.uid');
        expect(source.slice(connectionIdx, source.indexOf('};', connectionIdx))).to.include('contest: rdoc.contest');
    });
});

describe('live client-required record detail boundary', () => {
    beforeEach(() => {
        clientRequired = true;
        ongoing = true;
        currentRecord = {
            ...ordinaryRecord,
            contest: tid,
            files: { code: '42/private-storage-key#main.cpp' },
            compilerTexts: ['private compiler output'],
            judgeTexts: ['private judge output'],
            testCases: [{ status: STATUS.STATUS_ACCEPTED }],
        };
    });

    it('keeps a score-only judging socket open until the published progress finishes', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler) as any;
        handler.args = { domainId: 'd' };
        await handler.prepare('d', rid, undefined, false, true);
        handler.throttleSend.cancel();
        await handler.onRecordChange({ ...currentRecord, status: undefined, score: 0, judging: true });
        expect(handler.disconnectTimeout).to.equal(null);
        await handler.onRecordChange({ ...currentRecord, status: undefined, score: 60, judging: false });
        expect(handler.disconnectTimeout).not.to.equal(null);
        clearTimeout(handler.disconnectTimeout);
        handler.throttleSend.cancel();
    });

    it('returns the participant source and overall verdict without private diagnostics', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);

        await handler.prepare('d', rid);
        await handler.get('d', rid, false);

        expect(handler.response.body.examRecordCodeOnly).to.equal(true);
        expect(handler.response.body.rdoc).to.deep.equal({
            _id: rid,
            uid: 42,
            pid: 7,
            lang: 'cc.cc17',
            code: 'int main() {}',
            status: STATUS.STATUS_ACCEPTED, score: 100, time: 1, memory: 1,
        });
        expect(handler.response.body).not.to.have.property('allRevs');
        expect(handler.response.body).not.to.have.property('recordStudent');
        expect(JSON.stringify(handler.response.body)).not.to.include('private');
        expect(calls.ongoingArgs.at(-1)).to.deep.equal([tdoc]);
    });

    it('rejects historical revisions while the client-required contest is live', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailHandler);

        await handler.prepare('d', rid);
        await assert.rejects(handler.get('d', rid, false, new ObjectId()), TestPermissionError);
    });

    it('keeps the ordinary record detail after the contest ends or for a system admin', async () => {
        ongoing = false;
        const endedHandler = makeHandler(recordHandlerModule.RecordDetailHandler);
        await endedHandler.prepare('d', rid);
        await endedHandler.get('d', rid, false);
        expect(endedHandler.response.body.examRecordCodeOnly).to.equal(undefined);
        expect(endedHandler.response.body.rdoc.status).to.equal(STATUS.STATUS_ACCEPTED);

        ongoing = true;
        const adminHandler = makeHandler(recordHandlerModule.RecordDetailHandler);
        adminHandler.user.hasPriv = (privilege: number) => privilege === PRIV.PRIV_EDIT_SYSTEM;
        await adminHandler.prepare('d', rid);
        await adminHandler.get('d', rid, false);
        expect(adminHandler.response.body.examRecordCodeOnly).to.equal(undefined);
        expect(adminHandler.response.body.rdoc.compilerTexts).to.deep.equal(['private compiler output']);
        expect(adminHandler.response.body.recordStudent).to.deep.equal({ studentId: '240000042', realName: '学生甲' });
        expect(calls.studentQueries).to.deep.equal([{ domainId: 'd', uids: [42] }]);
    });

    it('pushes the overall verdict without diagnostics or storage keys through the detail websocket', async () => {
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler) as any;
        handler.args = { domainId: 'd' };

        await handler.prepare('d', rid, undefined, false, true);
        handler.throttleSend.cancel();
        clearTimeout(handler.disconnectTimeout);
        calls.sent.length = 0;
        await handler.sendUpdate(currentRecord);

        expect(calls.sent).to.deep.equal([
            {
                rdoc: {
                    _id: rid,
                    uid: 42,
                    pid: 7,
                    lang: 'cc.cc17',
                    code: 'int main() {}',
                    status: STATUS.STATUS_ACCEPTED, score: 100, time: 1, memory: 1,
                },
            },
        ]);
        expect(JSON.stringify(calls.sent)).not.to.include('private');
        expect(JSON.stringify(calls.sent)).not.to.include('testCases');
        expect(calls.ongoingArgs.at(-1)).to.deep.equal([tdoc]);
    });

    it('does not push source to a record viewer without code permission', async () => {
        viewableProblemAvailable = true;
        const handler = makeHandler(recordHandlerModule.RecordDetailConnectionHandler) as any;
        handler.user = makeUser(43, PERM.PERM_VIEW_RECORD);
        handler.args = { domainId: 'd' };

        await handler.prepare('d', rid, undefined, false, true);
        handler.throttleSend.cancel();
        clearTimeout(handler.disconnectTimeout);
        calls.sent.length = 0;
        await handler.sendUpdate(currentRecord);

        expect(handler.canViewCode).to.equal(false);
        expect(calls.sent).to.deep.equal([
            {
                rdoc: {
                    _id: rid,
                    uid: 42,
                    pid: 7,
                    lang: 'cc.cc17',
                    code: '',
                    status: STATUS.STATUS_ACCEPTED, score: 100, time: 1, memory: 1,
                },
            },
        ]);
    });
});
