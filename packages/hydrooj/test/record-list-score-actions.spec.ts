import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { templateSourceHash } from '../src/lib/problem-config';

const Module = require('node:module');
const recordHandlerPath = require.resolve('../src/handler/record.ts');
const originalLoad = Module._load;

const PRETEST = new ObjectId('000000000000000000000000');
const GENERATE = new ObjectId('000000000000000000000001');
const VERIFY = new ObjectId('000000000000000000000002');

const loggerErrors: unknown[][] = [];
const problemMultiQueries: Array<{ domainId: string; pids: number[] }> = [];
const problemGetCalls: unknown[][] = [];
const recordCodeQueries: Array<{ domainId: string; rids: string[] }> = [];
const filterCalls: Array<{ domainId: string; count: number }> = [];
let lockedRecordIds = new Set<string>();
let storedProblems = new Map<string, any>();
let storedCodes = new Map<string, string>();
let cancelCalls = 0;

function makeCursor<T>(items: T[]) {
    return {
        project() {
            return this;
        },
        sort() {
            return this;
        },
        skip() {
            return this;
        },
        limit() {
            return this;
        },
        async toArray() {
            return items;
        },
    };
}

let listRecords: any[] = [];

const problemStub = {
    PROJECTION_LIST: ['domainId', 'docId', 'pid', 'title', 'hidden'],
    PROJECTION_CONTEST_LIST: ['domainId', 'docId', 'pid', 'title'],
    async get(...args: unknown[]) {
        problemGetCalls.push(args);
        return storedProblems.get(`${args[0]}/${args[1]}`) ?? null;
    },
    getMulti(domainId: string, query: { docId?: { $in?: number[] } }) {
        const pids = query.docId?.$in ?? [];
        problemMultiQueries.push({ domainId, pids: [...pids] });
        const docs = pids.map((pid) => storedProblems.get(`${domainId}/${pid}`)).filter(Boolean);
        return makeCursor(docs);
    },
    async getList() {
        return {};
    },
    async getListViewableAuthorized() {
        return {};
    },
    assertProblemReadyForUse(pdoc: any) {
        if (pdoc.codeEvaluationStatus && pdoc.codeEvaluationStatus !== 'ready') {
            throw new ValidationError('codeEvaluationStatus', null, 'draft');
        }
    },
};

const recordStub = {
    RECORD_PRETEST: PRETEST,
    RECORD_GENERATE: GENERATE,
    RECORD_VERIFY: VERIFY,
    PROJECTION_LIST: [
        '_id',
        'score',
        'time',
        'memory',
        'lang',
        'uid',
        'pid',
        'domainId',
        'contest',
        'setRoundId',
        'judgeAt',
        'status',
        'files',
        'hackTarget',
        'scoreCancellation',
    ],
    getMulti() {
        // Simulate MongoDB projection stripping `code`
        return makeCursor(
            listRecords.map((doc) => {
                const copy = { ...doc };
                delete copy.code;
                return copy;
            }),
        );
    },
    coll: {
        find(query: { domainId: string; _id?: { $in?: ObjectId[] } }) {
            const rids = (query._id?.$in ?? []).map((id) => id.toHexString());
            recordCodeQueries.push({ domainId: query.domainId, rids });
            const docs = rids
                .filter((id) => storedCodes.has(id))
                .map((id) => ({ _id: new ObjectId(id), code: storedCodes.get(id) }));
            return makeCursor(docs);
        },
    },
};

const rejudgeEligibilityStub = {
    async filterRejudgeRecords(domainId: string, rdocs: any[]) {
        filterCalls.push({ domainId, count: rdocs.length });
        const eligible = rdocs.filter((doc) => !lockedRecordIds.has(doc._id.toHexString()));
        return {
            eligible,
            skippedEndedContest: 0,
            skippedLockedLegacy: rdocs.length - eligible.length,
        };
    },
    async assertSingleRecordRejudgeAllowed(_domainId: string, rdoc: any) {
        if (lockedRecordIds.has(rdoc._id.toHexString())) {
            throw new ValidationError('rid', null, '该提交属于已锁定的历史轮次，不能直接重测');
        }
    },
};

const cancellationPath = require.resolve('../src/model/record-score-cancellation.ts');
let cancellationReal: typeof import('../src/model/record-score-cancellation');

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === cancellationPath) {
        if (request === './record') return { __esModule: true, default: recordStub };
        if (request === './document') return { TYPE_PROBLEM: 10, collStatus: {} };
        if (request === './contest') return {};
        if (request === './oplog') return {};
        if (request === '../lib/rejudge-eligibility') return rejudgeEligibilityStub;
    }
    if (parent?.filename === recordHandlerPath) {
        if (request === '../lib/rejudge-eligibility') return rejudgeEligibilityStub;
        if (request === '../model/problem') return { __esModule: true, default: problemStub };
        if (request === '../model/record') return { __esModule: true, default: recordStub };
        if (request === '../model/record-score-cancellation') {
            return {
                ...cancellationReal,
                async cancelRecordScore() {
                    cancelCalls += 1;
                    return { rdoc: {} };
                },
            };
        }
        if (request === '../logger') {
            return {
                Logger: class {
                    info() {}
                    warn() {}
                    error(...args: unknown[]) {
                        loggerErrors.push(args);
                    }
                },
            };
        }
        if (request === '../model/builtin') {
            return {
                PERM: {
                    PERM_VIEW_RECORD: 1n,
                    PERM_REJUDGE: 2n,
                    PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD: 4n,
                    PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD: 8n,
                    PERM_EDIT_CONTEST: 16n,
                },
                PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_MANAGE_ALL_DOMAIN: 2 },
                STATUS,
                STATUS_TEXTS: {},
            };
        }
        if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
        if (request === '../model/setting') return { langs: {} };
        if (request === '../model/storage') return { __esModule: true, default: {} };
        if (request === '../model/user') return { __esModule: true, default: { getList: async () => ({}) } };
        if (request === '../model/contest') return {};
        if (request === '../model/contest-team') return {};
        if (request === '../model/problem-access') return { PROBLEM_ACL_INTERNAL_FIELDS: [] };
        if (request === '../model/virtual-contest') return { canManageVirtualContest: () => false, virtualContestService: {} };
        if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
        if (request === '../service/server') {
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            return {
                Handler: class {},
                ConnectionHandler: class {},
                param: noop,
                subscribe: noop,
                Types: new Proxy({}, { get: () => () => ({}) }),
            };
        }
        if (request === './contest') {
            return {
                ContestDetailBaseHandler: class {
                    checkPerm() {}
                    checkPriv() {}
                    back() {}
                },
                hideAssignRestrictedContest: async () => undefined,
                assertHomeworkAccessOrHide: async () => undefined,
            };
        }
        if (request === '../utils') {
            return {
                buildProjection: (fields: string[]) => Object.fromEntries(fields.map((f) => [f, 1])),
                Time: { week: 7 * 86400 * 1000, getObjectID: () => new ObjectId() },
            };
        }
        if (request === '../lib/contest-correction') return { canAccessPostContestPracticeRecord: () => false, canUsePostContestPractice: () => false };
        if (request === '../lib/homework-objective-verdict') return { concealHomeworkObjectiveFromStudent: () => false, concealObjectiveRecord: (r: any) => r, loadHomeworkProblemKinds: async () => new Map() };
        if (request === '../lib/teach-access') return { canManageTeachContainer: () => false };
        if (request === '../lib/exam-paper') return { studentContestProblemPids: () => [] };
        if (request === '../lib/set-problem-access') return { currentSetProblemPids: async () => [], projectCurrentSetTdoc: async (t: any) => t };
        if (request === '../lib/set-participation-access') return { assertSetParticipation: async () => undefined };
        if (request === '../lib/set-permissions') return { canUseSetCapability: () => false, isSetManager: () => false };
        if (request === '../lib/exam-live-record') return { projectLiveExamRecord: (_t: any, r: any) => r };
        if (request === '../lib/virtual-contest') return { canViewVirtualContestRecord: () => false, isVirtualAttemptOpen: () => false };
        if (request === '../lib/contest-problem-status') return { buildPersonalPracticeRecordQuery: () => ({}) };
        if (request === '../lib/exam-mode-record') return { buildExamModeRecordCodePayload: (x: any) => x, shouldUseLiveClientRecordCodeOnly: () => false };
        if (request === '../lib/record-judge-presentation') return { formatRecordJudgeMessages: (r: any) => r };
        if (request === '../lib/record-connection-scope') return { matchesRecordConnectionScope: () => false, RECORD_PRETEST_CONTEST_ID: PRETEST.toHexString() };
        if (request === '../lib/record-list-filter') return { recordDateRange: () => null, resolveRecordUserIds: async () => null };
        if (request === '../lib/testdataConfig') return { parseConfig: async (c: any) => c };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let recordHandler: typeof import('../src/handler/record');
try {
    (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
    delete require.cache[cancellationPath];
    cancellationReal = require(cancellationPath);
    delete require.cache[recordHandlerPath];
    recordHandler = require(recordHandlerPath);
} finally {
    Module._load = originalLoad;
}

const structuredSource = 'int add(int a, int b) {\n    return a + b;\n}';
const regionId = 'r_abcdefghijkl1';
const structuredTemplate = {
    lang: 'cc.cc17',
    source: structuredSource,
    sourceHash: templateSourceHash(structuredSource),
    publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 2, endLine: 3 }],
    regions: [{ id: regionId, startLine: 1, endLine: 2 }],
};

beforeEach(() => {
    loggerErrors.length = 0;
    problemMultiQueries.length = 0;
    problemGetCalls.length = 0;
    recordCodeQueries.length = 0;
    filterCalls.length = 0;
    lockedRecordIds = new Set();
    storedProblems = new Map();
    storedCodes = new Map();
    listRecords = [];
    cancelCalls = 0;
});

describe('F10 record list score action batch preflight and cancel gate', () => {
    it('batches distinct pids, fetches code on demand only for program_fill/function under PROJECTION_LIST, and emits 0 logger errors', async () => {
        const normalRid1 = new ObjectId();
        const normalRid2 = new ObjectId();
        const funcValidRid = new ObjectId();
        const funcBadLangRid = new ObjectId();
        const fillValidRid = new ObjectId();
        const lockedRid = new ObjectId();

        storedProblems.set('d/100', {
            domainId: 'd',
            docId: 100,
            problemKind: 'programming',
            config: { type: 'default' },
        });
        storedProblems.set('d/200', {
            domainId: 'd',
            docId: 200,
            problemKind: 'function',
            codeEvaluationStatus: 'ready',
            config: {
                type: 'function',
                langs: ['cc.cc17'],
                template: structuredTemplate,
                cases: [{ input: '1.in', output: '1.out' }],
            },
            data: [{ name: '1.in' }, { name: '1.out' }],
        });
        storedProblems.set('d/300', {
            domainId: 'd',
            docId: 300,
            problemKind: 'program_fill',
            codeEvaluationStatus: 'ready',
            config: {
                type: 'program_fill',
                mode: 'text',
                template: {
                    source: structuredSource,
                    sourceHash: templateSourceHash(structuredSource),
                    publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 2, endLine: 3 }],
                    regions: [{ id: regionId, startLine: 1, endLine: 2 }],
                },
            },
        });

        storedCodes.set(funcValidRid.toHexString(), JSON.stringify({ [regionId]: 'return a + b;' }));
        storedCodes.set(funcBadLangRid.toHexString(), JSON.stringify({ [regionId]: 'return a + b;' }));
        storedCodes.set(fillValidRid.toHexString(), JSON.stringify({ [regionId]: 'return a + b;' }));
        storedCodes.set(normalRid1.toHexString(), 'int main(){}');
        storedCodes.set(normalRid2.toHexString(), 'int main(){}');
        lockedRecordIds.add(lockedRid.toHexString());

        const judgeAt = new Date('2026-12-01T00:00:00.000Z');
        listRecords = [
            { _id: normalRid1, domainId: 'd', pid: 100, uid: 10, lang: 'cc.cc17', status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt, code: 'int main(){}' },
            { _id: normalRid2, domainId: 'd', pid: 100, uid: 11, lang: 'cc.cc17', status: STATUS.STATUS_WRONG_ANSWER, score: 0, judgeAt, code: 'int main(){}' },
            { _id: funcValidRid, domainId: 'd', pid: 200, uid: 12, lang: 'cc.cc17', status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt, code: storedCodes.get(funcValidRid.toHexString()) },
            { _id: funcBadLangRid, domainId: 'd', pid: 200, uid: 13, lang: 'py.py3', status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt, code: storedCodes.get(funcBadLangRid.toHexString()) },
            { _id: fillValidRid, domainId: 'd', pid: 300, uid: 14, lang: '_', status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt, code: storedCodes.get(fillValidRid.toHexString()) },
            { _id: lockedRid, domainId: 'd', pid: 100, uid: 15, lang: 'cc.cc17', contest: new ObjectId(), setRoundId: new ObjectId(), status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt },
        ];

        const handler = new (recordHandler as any).RecordListHandler();
        handler.user = {
            _id: 2,
            hasPerm: (perm: bigint) => perm === 1n || perm === 2n,
            hasPriv: () => false,
            own: () => false,
        };
        handler.response = { body: {} };
        handler.args = {};
        handler.translate = (v: string) => v;

        await handler.get('d', 1);

        // 1. Single batched problem.getMulti for deduplicated pids [100, 200, 300], 0 O(N) problem.get calls
        assert.equal(problemGetCalls.length, 0);
        assert.equal(problemMultiQueries.length, 1);
        assert.deepEqual([...problemMultiQueries[0].pids].sort((a, b) => a - b), [100, 200, 300]);

        // 2. On-demand code fetch ONLY for program_fill / function records (never normal programming records)
        assert.equal(recordCodeQueries.length, 1);
        assert.deepEqual(
            [...recordCodeQueries[0].rids].sort(),
            [funcValidRid.toHexString(), funcBadLangRid.toHexString(), fillValidRid.toHexString()].sort(),
        );

        // 3. Actions computed accurately: normal + valid structured allowed; bad lang + locked round withheld
        const actions = handler.response.body.recordScoreActions;
        assert.equal(actions[normalRid1.toHexString()]?.kind, 'cancel');
        assert.equal(actions[normalRid2.toHexString()]?.kind, 'cancel');
        assert.equal(actions[funcValidRid.toHexString()]?.kind, 'cancel');
        assert.equal(actions[fillValidRid.toHexString()]?.kind, 'cancel');
        assert.equal(actions[funcBadLangRid.toHexString()], undefined);
        assert.equal(actions[lockedRid.toHexString()], undefined);

        // 4. Zero logger.error calls under PROJECTION_LIST
        assert.equal(loggerErrors.length, 0);
        // 5. Response rdocs never leak `code`
        for (const row of handler.response.body.rdocs) {
            assert.equal(row.code, undefined);
        }
    });

    it('rejects RecordDetailHandler.postCancel before cancelRecordScore on locked legacy rounds', async () => {
        const lockedRid = new ObjectId();
        lockedRecordIds.add(lockedRid.toHexString());
        const handler = new (recordHandler as any).RecordDetailHandler();
        handler.user = { _id: 2, hasPerm: () => true, hasPriv: () => false };
        handler.rdoc = { _id: lockedRid, domainId: 'd', contest: new ObjectId(), setRoundId: new ObjectId() };
        handler.request = { json: true };
        handler.response = { body: {} };

        await assert.rejects(
            () => handler.postCancel('d', STATUS.STATUS_ACCEPTED, '2026-12-01T00:00:00.000Z', 'locked', lockedRid),
            ValidationError,
        );
        assert.equal(cancelCalls, 0);
    });
});
