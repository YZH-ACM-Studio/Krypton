import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';
import { param as realParam, Types as realTypes } from '@hydrooj/framework';
import type { ProblemDoc, RecordDoc } from '../src/interface';
import { loadContestListParticipantScope } from '../src/lib/contest-list-access';
import { resolveStaffSchoolScope } from '../src/lib/staff-school-scope';
import {
    withStudentDirectory,
    type StudentDirectory,
    type StudentDirectorySchool,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: { hash: {}, problemSearch: {} }, ui: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.module ||= { hash: {}, problemSearch: {} };
(global as any).Hydro.ui ||= {};

const { ContestNotFoundError } = require('../src/error') as typeof import('../src/error');

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeChainCursor<T>(
    rows: T[],
    tracker?: {
        limits?: number[];
        sorts?: Record<string, number>[];
        projects?: unknown[];
    },
) {
    let sortSpec: Record<string, number> | null = null;
    let limitVal = Number.POSITIVE_INFINITY;
    let skipVal = 0;

    function materialize(): T[] {
        const out = [...rows];
        if (sortSpec) {
            const entries = Object.entries(sortSpec);
            out.sort((left: any, right: any) => {
                for (const [key, dir] of entries) {
                    const a = left?.[key];
                    const b = right?.[key];
                    let cmp = 0;
                    if (a instanceof Date && b instanceof Date) cmp = a.getTime() - b.getTime();
                    else if (a instanceof ObjectId && b instanceof ObjectId) cmp = a.toHexString().localeCompare(b.toHexString());
                    else if (typeof a === 'number' && typeof b === 'number') cmp = a - b;
                    else if (typeof a === 'string' && typeof b === 'string') cmp = a.localeCompare(b);
                    if (cmp !== 0) return cmp * dir;
                }
                return 0;
            });
        }
        return out.slice(skipVal, skipVal + limitVal);
    }

    const api: any = {
        sort(spec: Record<string, number>) {
            sortSpec = spec;
            tracker?.sorts?.push(spec);
            return api;
        },
        limit(n: number) {
            limitVal = n;
            tracker?.limits?.push(n);
            return api;
        },
        skip(n: number) {
            skipVal = n;
            return api;
        },
        hint() {
            return api;
        },
        project(p: unknown) {
            tracker?.projects?.push(p);
            return api;
        },
        async next() {
            return materialize()[0] ?? null;
        },
        async toArray() {
            return materialize();
        },
    };
    return api;
}

describe('PERF-302 & PERF-303: problem-self-check single YAML parse, lightweight status view, bulkWrite reconciliation', () => {
    function loadSelfCheckHarness() {
        const problemConfigReal = require('../src/lib/problem-config') as typeof import('../src/lib/problem-config');
        const parseCounts = new Map<number, number>();
        let totalParseCalls = 0;
        let langConfigAccesses = 0;
        const userGetListCalls: Array<{ domainId: string; uids: number[] }> = [];
        const updateOneCalls: Array<{ filter: any; update: any }> = [];
        const bulkWriteCalls: Array<{ ops: any[]; options: any }> = [];

        const docsById = new Map<number, ProblemDoc>();
        const recordsById = new Map<string, RecordDoc>();

        const fakeDocumentModel = {
            TYPE_PROBLEM: 10,
            coll: {
                find(filter: any) {
                    const ids: number[] = filter?.docId?.$in || [];
                    const matched = ids.map((id) => docsById.get(id)).filter(Boolean) as ProblemDoc[];
                    return makeChainCursor(matched);
                },
                async updateOne(filter: any, update: any) {
                    updateOneCalls.push({ filter, update });
                    return { matchedCount: 1, modifiedCount: 1 };
                },
                async bulkWrite(ops: any[], options: any) {
                    bulkWriteCalls.push({ ops, options });
                    return { matchedCount: ops.length, modifiedCount: ops.length };
                },
            },
        };

        const fakeRecordModel = {
            async add(domainId: string, pid: number, uid: number, lang: string, code: string) {
                const rid = new ObjectId();
                recordsById.set(rid.toHexString(), {
                    _id: rid,
                    domainId,
                    pid,
                    uid,
                    lang,
                    code,
                    status: STATUS.STATUS_WAITING,
                    score: 0,
                    time: 0,
                    memory: 0,
                    judgeTexts: [],
                    compilerTexts: [],
                    testCases: [],
                    judger: null as any,
                    judgeAt: null as any,
                    rejudged: false,
                });
                return rid;
            },
            getMulti(_domainId: string, query: any) {
                const ids: ObjectId[] = query?._id?.$in || [];
                const matched = ids.map((id) => recordsById.get(id.toHexString())).filter(Boolean) as RecordDoc[];
                return makeChainCursor(matched);
            },
        };

        const fakeUserModel = {
            async getList(domainId: string, uids: number[]) {
                userGetListCalls.push({ domainId, uids: [...uids] });
                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
            },
        };

        const fakeSettingModel = {
            get langs() {
                langConfigAccesses += 1;
                return {
                    'cc.cc17o2': { display: 'C++17 (O2)', code_file: 'foo.cc', disabled: false, hidden: false, remote: false },
                };
            },
        };

        const fakeProblemAccess = {
            canEditProblemReferenceSolution: () => true,
            canRunProblemSelfCheck: () => true,
        };

        const selfCheckPath = require.resolve('../src/lib/problem-self-check.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === selfCheckPath) {
                if (request === './problem-config') {
                    return {
                        ...problemConfigReal,
                        parseProblemConfigObject(pdoc: any) {
                            totalParseCalls += 1;
                            if (typeof pdoc?.docId === 'number') {
                                parseCounts.set(pdoc.docId, (parseCounts.get(pdoc.docId) || 0) + 1);
                            }
                            return problemConfigReal.parseProblemConfigObject(pdoc);
                        },
                    };
                }
                if (request === '../model/document') return fakeDocumentModel;
                if (request === '../model/record') return { __esModule: true, default: fakeRecordModel };
                if (request === '../model/user') return { __esModule: true, default: fakeUserModel };
                if (request === '../model/setting') return fakeSettingModel;
                if (request === '../model/system') return { __esModule: true, default: { get: () => 131072 } };
                if (request === '../model/storage') return { __esModule: true, default: {} };
                if (request === '../model/problem-access') return fakeProblemAccess;
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[selfCheckPath];
            const mod = require(selfCheckPath) as typeof import('../src/lib/problem-self-check');
            return {
                mod,
                docsById,
                recordsById,
                parseCounts,
                getTotalParseCalls: () => totalParseCalls,
                resetCounts: () => {
                    parseCounts.clear();
                    totalParseCalls = 0;
                    langConfigAccesses = 0;
                    userGetListCalls.length = 0;
                    updateOneCalls.length = 0;
                    bulkWriteCalls.length = 0;
                },
                getLangConfigAccesses: () => langConfigAccesses,
                userGetListCalls,
                updateOneCalls,
                bulkWriteCalls,
            };
        } finally {
            Module._load = prevLoad;
        }
    }

    function makeDoc(overrides: Partial<ProblemDoc> = {}): ProblemDoc {
        return {
            _id: new ObjectId(),
            domainId: 'system',
            docType: 10,
            docId: 1001,
            pid: 'P1001',
            owner: 10,
            title: 'A+B',
            content: '```input1\n1 2\n```\n```output1\n3\n```\n',
            problemKind: 'programming',
            config: 'time: 1000ms\nmemory: 256m\nchecker_type: default\n',
            data: [
                { _id: '1', name: '1.in', size: 4, etag: 'in1', lastModified: new Date() },
                { _id: '2', name: '1.out', size: 2, etag: 'out1', lastModified: new Date() },
            ],
            tag: [],
            hidden: true,
            nSubmit: 0,
            nAccept: 0,
            referenceSolution: {
                lang: 'cc.cc17o2',
                code: 'int main() { return 0; }',
                updatedAt: new Date('2026-06-01T00:00:00Z'),
                updatedBy: 99,
            },
            ...overrides,
        } as ProblemDoc;
    }

    it('reuses pre-parsed rawConfig (including null) and parses YAML at most once across summaries, page view, status view, and run', async () => {
        const harness = loadSelfCheckHarness();
        const { mod } = harness;

        const progDoc = makeDoc({ docId: 1001 });
        const fnDoc = makeDoc({
            docId: 1002,
            problemKind: 'function',
            codeEvaluationStatus: 'ready',
            config: [
                'type: function',
                'time: 1000ms',
                'memory: 256m',
                'cases:',
                '  - input: 1.in',
                '    output: 1.out',
                'template:',
                '  lang: cc.cc17o2',
                '  source: |',
                '    int add(int a, int b) {',
                '      return a + b;',
                '    }',
                '  regions:',
                '    - id: r1',
                '      startLine: 1',
                '      endLine: 2',
            ].join('\n'),
        });

        // inspectProblemSelfCheckSupport with null or object must NOT re-parse YAML
        harness.resetCounts();
        assert.equal(mod.inspectProblemSelfCheckSupport(progDoc, null).supported, true);
        assert.equal(mod.inspectProblemSelfCheckSupport(progDoc, { type: 'remote_judge' }).supported, false);
        assert.equal(harness.getTotalParseCalls(), 0);
        assert.equal(mod.inspectProblemSelfCheckSupport(progDoc).supported, true);
        assert.equal(harness.getTotalParseCalls(), 1);

        // loadProblemSelfCheckSummariesByDocId parses YAML at most once per problem
        harness.docsById.set(1001, progDoc);
        harness.docsById.set(1002, fnDoc);
        harness.resetCounts();
        const summaries = await mod.loadProblemSelfCheckSummariesByDocId('system', [1001, 1002]);
        assert.equal(summaries['1001'].status, 'not_run');
        assert.equal(summaries['1002'].status, 'not_run');
        assert.equal(harness.parseCounts.get(1001), 1);
        assert.equal(harness.parseCounts.get(1002), 1);

        // buildProblemSelfCheckPageView parses YAML once
        harness.resetCounts();
        const pageView = await mod.buildProblemSelfCheckPageView(fnDoc, { langs: '' });
        assert.equal(pageView.supported, true);
        assert.equal(harness.parseCounts.get(1002), 1);

        // buildProblemSelfCheckStatusView skips langOptions & referenceSolution.updatedBy lookup and parses YAML once
        harness.resetCounts();
        const statusViewNoRun = await mod.buildProblemSelfCheckStatusView(progDoc, { langs: '' });
        assert.equal(statusViewNoRun.ok, true);
        assert.equal(statusViewNoRun.summary.status, 'not_run');
        assert.equal(harness.parseCounts.get(1001), 1);
        assert.equal(harness.getLangConfigAccesses(), 0, '/self-check/status must not touch setting.langs');
        assert.equal(harness.userGetListCalls.length, 0, '/self-check/status must not query user for referenceSolution.updatedBy');

        // With an existing run by uid=42 (different from referenceSolution.updatedBy=99), status view resolves only uid=42
        const fp = mod.computeSelfCheckFingerprints(progDoc);
        const progWithRun = makeDoc({
            docId: 1003,
            authorSelfCheck: {
                status: 'passed',
                runId: 'sc_run_1',
                runAt: new Date('2026-06-02T00:00:00Z'),
                runBy: 42,
                lang: 'cc.cc17o2',
                checkerMode: 'default',
                fingerprints: fp,
                testdata: { state: 'passed', status: STATUS.STATUS_ACCEPTED, score: 100, passedCount: 1, totalCount: 1 },
                samples: { state: 'passed', status: STATUS.STATUS_ACCEPTED, items: [] },
                updatedAt: new Date('2026-06-02T00:00:00Z'),
            },
        });
        harness.resetCounts();
        const statusViewWithRun = await mod.buildProblemSelfCheckStatusView(progWithRun, { langs: '' });
        assert.equal(statusViewWithRun.summary.lastRunByName, 'u42');
        assert.equal(harness.parseCounts.get(1003), 1);
        assert.equal(harness.getLangConfigAccesses(), 0);
        assert.deepEqual(harness.userGetListCalls, [{ domainId: 'system', uids: [42] }]);

        // runProblemSelfCheck parses YAML at most once (instead of 6-9x)
        harness.resetCounts();
        const runRes = await mod.runProblemSelfCheck({
            pdoc: progDoc,
            ddoc: { langs: '' },
            actor: { _id: 42 } as any,
            scope: 'all',
        });
        assert.equal(runRes.ok, true);
        assert.equal(runRes.summary.status, 'running');
        assert.equal(harness.parseCounts.get(1001), 1);
    });

    it('batches changed reconciled self-checks into a single bulkWrite with exact runId filter', async () => {
        const harness = loadSelfCheckHarness();
        const { mod } = harness;

        const ridDone1 = new ObjectId();
        const ridDone2 = new ObjectId();
        const ridPending3 = new ObjectId();

        const baseRecord = {
            domainId: 'system',
            uid: 10,
            lang: 'cc.cc17o2',
            code: 'int main(){}',
            time: 10,
            memory: 128,
            judgeTexts: [],
            compilerTexts: [],
            testCases: [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 100, time: 5, memory: 100, message: '' }],
            judger: null as any,
            judgeAt: new Date('2026-06-03T00:00:00Z'),
            rejudged: false,
        };
        harness.recordsById.set(ridDone1.toHexString(), { ...baseRecord, _id: ridDone1, pid: 2001, status: STATUS.STATUS_ACCEPTED, score: 100 });
        harness.recordsById.set(ridDone2.toHexString(), { ...baseRecord, _id: ridDone2, pid: 2002, status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
        harness.recordsById.set(ridPending3.toHexString(), { ...baseRecord, _id: ridPending3, pid: 2003, status: STATUS.STATUS_JUDGING, score: 0 });

        for (const [docId, rid, runId] of [
            [2001, ridDone1, 'sc_batch_1'],
            [2002, ridDone2, 'sc_batch_2'],
            [2003, ridPending3, 'sc_batch_3'],
        ] as const) {
            const pdoc = makeDoc({ docId });
            const fp = mod.computeSelfCheckFingerprints(pdoc);
            pdoc.authorSelfCheck = {
                status: 'running',
                runId,
                runAt: new Date('2026-06-02T00:00:00Z'),
                runBy: 10,
                lang: 'cc.cc17o2',
                checkerMode: 'default',
                fingerprints: fp,
                testdata: { state: 'running', rid, status: STATUS.STATUS_WAITING, totalCount: 1 },
                samples: { state: 'skipped', items: [] },
                updatedAt: new Date('2026-06-02T00:00:00Z'),
            };
            harness.docsById.set(docId, pdoc);
        }

        harness.resetCounts();
        const summaries = await mod.loadProblemSelfCheckSummariesByDocId('system', [2001, 2002, 2003]);
        assert.equal(summaries['2001'].testdataState, 'passed');
        assert.equal(summaries['2002'].testdataState, 'failed');
        assert.equal(summaries['2003'].testdataState, 'running');

        assert.equal(harness.updateOneCalls.length, 0, 'must not issue per-doc updateOne calls');
        assert.equal(harness.bulkWriteCalls.length, 1, 'must issue exactly one bulkWrite');
        assert.deepEqual(harness.bulkWriteCalls[0].options, { ordered: false });
        assert.equal(harness.bulkWriteCalls[0].ops.length, 2, 'only changed docs must be included in bulkWrite');
        assert.deepEqual(harness.bulkWriteCalls[0].ops[0].updateOne.filter, {
            domainId: 'system',
            docType: 10,
            docId: 2001,
            'authorSelfCheck.runId': 'sc_batch_1',
        });
        assert.equal(harness.bulkWriteCalls[0].ops[0].updateOne.update.$set.authorSelfCheck.testdata.state, 'passed');
        assert.deepEqual(harness.bulkWriteCalls[0].ops[1].updateOne.filter, {
            domainId: 'system',
            docType: 10,
            docId: 2002,
            'authorSelfCheck.runId': 'sc_batch_2',
        });
        assert.equal(harness.bulkWriteCalls[0].ops[1].updateOne.update.$set.authorSelfCheck.testdata.state, 'failed');

        // When no doc changes, bulkWrite must not be called
        harness.resetCounts();
        await mod.loadProblemSelfCheckSummariesByDocId('system', [2003]);
        assert.equal(harness.bulkWriteCalls.length, 0);
        assert.equal(harness.updateOneCalls.length, 0);
    });
});

describe('PERF-295: permits.listForProblems + ProblemReviewHandler batched author resolution', () => {
    it('deduplicates pids, short-circuits empty input, and exports listForProblems on permitsModel and publicPermitsModel', async () => {
        const findCalls: Array<{ filter: any; sort: any }> = [];
        const storedRows = [
            { _id: new ObjectId(), domainId: 'system', pid: 10, uid: 101, role: 'author', active: true, grantedAt: new Date('2026-06-02T00:00:00Z') },
            { _id: new ObjectId(), domainId: 'system', pid: 20, uid: 102, role: 'author', grantedAt: new Date('2026-06-01T00:00:00Z') },
        ];
        const fakePermitsColl = {
            find(filter: any) {
                const sorts: Record<string, number>[] = [];
                const cursor = makeChainCursor(
                    storedRows.filter((row) => row.domainId === filter.domainId && filter.pid.$in.includes(row.pid)),
                    { sorts },
                );
                const origToArray = cursor.toArray;
                cursor.toArray = async () => {
                    findCalls.push({ filter, sort: sorts[0] });
                    return origToArray();
                };
                return cursor;
            },
        };

        const modelPath = require.resolve('../../krypton-permits/src/model.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === modelPath) {
                if (request === './db') {
                    return {
                        permitsColl: fakePermitsColl,
                        permitSourcesColl: {},
                        aclMutationFencesColl: {},
                        contributionsColl: {},
                    };
                }
                if (request === './repository') return { mongoAclRepository: {} };
                if (request === './service') return { createAclService: () => ({}) };
                if (request === './contributions') return {};
                if (request === 'hydrooj') return { ObjectId };
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[modelPath];
            const permitsMod = require(modelPath) as {
                listForProblems(domainId: string, pids: number[]): Promise<Array<{ active?: boolean }>>;
                permitsModel: Record<string, unknown>;
                publicPermitsModel: Record<string, unknown>;
            };
            assert.equal(typeof permitsMod.listForProblems, 'function');
            assert.equal(permitsMod.permitsModel.listForProblems, permitsMod.listForProblems);
            assert.equal(permitsMod.publicPermitsModel.listForProblems, permitsMod.listForProblems);

            assert.deepEqual(await permitsMod.listForProblems('system', []), []);
            assert.deepEqual(await permitsMod.listForProblems('system', [0, -5, 1.5, Number.NaN]), []);
            assert.equal(findCalls.length, 0);

            const rows = await permitsMod.listForProblems('system', [10, 20, 10, -1]);
            assert.equal(findCalls.length, 1);
            assert.deepEqual(findCalls[0].filter, {
                domainId: 'system',
                pid: { $in: [10, 20] },
                active: { $ne: false },
            });
            assert.deepEqual(findCalls[0].sort, { grantedAt: -1 });
            assert.equal(rows.length, 2);
            assert.equal(rows[1].active, true, 'legacy active-less canonical row must be normalized');
        } finally {
            Module._load = prevLoad;
        }
    });

    it('batches permit and author user resolution in ProblemReviewHandler.get (1 listForProblems + 1 user.getList)', async () => {
        const listForProblemsCalls: Array<{ domainId: string; pids: number[] }> = [];
        const listForProblemCalls: unknown[] = [];
        const userGetListCalls: Array<{ domainId: string; uids: number[] }> = [];

        const reviewDocs = [
            { domainId: 'system', docId: 11, pid: 'P11', owner: 1, title: 'T1', authoringMode: 'managed', hidden: true },
            { domainId: 'system', docId: 12, pid: 'P12', owner: 1, title: 'T2', authoringMode: 'managed', hidden: true },
            { domainId: 'system', docId: 13, pid: 'P13', owner: 1, title: 'T3', authoringMode: 'managed', hidden: true },
            { domainId: 'system', docId: 14, pid: 'P14', owner: 1, title: 'T4', authoringMode: 'managed', hidden: true },
        ];
        const permitsRows = [
            { domainId: 'system', pid: 11, uid: 20, role: 'author', active: true },
            { domainId: 'system', pid: 11, uid: 10, role: 'author', active: true },
            { domainId: 'system', pid: 11, uid: 10, role: 'author', active: true },
            { domainId: 'system', pid: 12, uid: 10, role: 'author', active: true },
            { domainId: 'system', pid: 12, uid: 30, role: 'author', active: true },
            { domainId: 'system', pid: 12, uid: 99, role: 'verifier', active: true },
            // docId 13 has an author whose user profile is missing (uid 404)
            { domainId: 'system', pid: 13, uid: 404, role: 'author', active: true },
            // docId 14 has no author permits at all
        ];

        const prevPermits = (global as any).Hydro.model.permits;
        (global as any).Hydro.model.permits = {
            async listForProblems(domainId: string, pids: number[]) {
                listForProblemsCalls.push({ domainId, pids: [...pids] });
                return permitsRows;
            },
            async listForProblem(...args: unknown[]) {
                listForProblemCalls.push(args);
                return [];
            },
            async listPendingContributionsForProblems() {
                return [];
            },
        };

        class BaseHandler {}
        const noopDec = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const problemHandlerPath = require.resolve('../src/handler/problem.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on() {}, emit() {}, broadcast() {} } };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({ createIndex() {}, find: () => makeChainCursor([]) }) } };
            }
            if (parent?.filename === problemHandlerPath) {
                if (request === './problem-reference') {
                    return { __esModule: true, getVisibleReferencedProblems: async () => ({}), normalizeProblemDocIds: (v: any) => v };
                }
                if (request === '../service/server') {
                    return {
                        Handler: BaseHandler,
                        param: realParam,
                        post: noopDec,
                        query: noopDec,
                        route: noopDec,
                        Query: (_s: unknown, r: unknown) => r,
                        Types: realTypes,
                        requireSudo: (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_MANAGED_BANK: ['docId'],
                            refreshProblemAcl: async () => undefined,
                            assertProblemAclDomain() {},
                            buildProblemBankScope: () => ({}),
                            isProblemBankAdmin: () => true,
                            getMulti: () => makeChainCursor(reviewDocs),
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async getList(domainId: string, uids: number[]) {
                                userGetListCalls.push({ domainId, uids: [...uids] });
                                return Object.fromEntries(
                                    uids.map((uid) => [
                                        uid,
                                        uid === 404 ? { _id: 0, uname: 'Unknown User' } : { _id: uid, uname: `author-${uid}` },
                                    ]),
                                );
                            },
                        },
                    };
                }
                if (request === '../model/problem-pid-namespace') {
                    return {
                        canReviewPidNamespaceProblems: () => true,
                        canManagePidNamespaces: () => false,
                        listPidNamespaces: async () => [],
                        managedPidNamespaceIds: () => [],
                    };
                }
                if (request === '../model/managed-problem-authoring') {
                    return {
                        listKnowledgeMapsForProblemSelection: async () => [],
                        listKnowledgeMindmapOptions: async () => [],
                        listManagedTrainingOptions: async () => [],
                    };
                }
                if (request === '../model/problem-source-template') {
                    return { listManagedSourceTemplates: async () => [] };
                }
                if (request === '../lib/problem-self-check') {
                    return { loadProblemSelfCheckSummariesByDocId: async () => ({}) };
                }
                if (request === './contest') {
                    return { ContestDetailBaseHandler: BaseHandler, canBrowseAssignRestrictedContests: () => false };
                }
                if (request === '../model/builtin' || request === '../error') {
                    return prevLoad.call(this, request, parent, isMain);
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' || k === 'then' ? undefined : () => ({})) });
                }
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[problemHandlerPath];
            const { ProblemReviewHandler } = require(problemHandlerPath) as typeof import('../src/handler/problem');
            const handler = new (ProblemReviewHandler as any)();
            Object.assign(handler, {
                domain: { _id: 'system' },
                user: { _id: 1, hasPriv: () => true, hasPerm: () => true },
                response: { body: {} },
                ctx: { setting: { get: () => 20 } },
                translate: (s: string) => s,
                url: (name: string) => `/${name}`,
                paginate: async (cursor: any) => {
                    const docs = await cursor.toArray();
                    return [docs, 1, docs.length];
                },
            });

            await handler.get('system', 1, '', 20, 'all');

            assert.equal(listForProblemCalls.length, 0, 'must not call per-problem listForProblem');
            assert.deepEqual(listForProblemsCalls, [{ domainId: 'system', pids: [11, 12, 13, 14] }]);
            assert.deepEqual(userGetListCalls, [{ domainId: 'system', uids: [10, 20, 30, 404] }]);
            assert.deepEqual(handler.response.body.managedAuthorsByDocId, {
                11: [
                    { _id: 10, uname: 'author-10' },
                    { _id: 20, uname: 'author-20' },
                ],
                12: [
                    { _id: 10, uname: 'author-10' },
                    { _id: 30, uname: 'author-30' },
                ],
                13: [],
                14: [],
            });
        } finally {
            Module._load = prevLoad;
            (global as any).Hydro.model.permits = prevPermits;
        }
    });
});

describe('PERF-321: managed-problem-authoring indexed placement query and parallel training options', () => {
    function loadAuthoringHarness() {
        const docFindCalls: Array<{ filter: any; options: any }> = [];
        let trainingsData: any[] = [];
        let problemsData: any[] = [];
        let templatesData: any[] = [];
        let onTrainingFind: (() => Promise<void>) | null = null;
        let onTemplatesFetch: (() => Promise<void>) | null = null;

        const fakeDocument = {
            TYPE_PROBLEM: 10,
            TYPE_TRAINING: 40,
            coll: {
                find(filter: any, options?: any) {
                    docFindCalls.push({ filter, options });
                    let rows = filter.docType === 40 ? trainingsData : problemsData;
                    if (filter.docType === 40 && filter['dag.pids']?.$in) {
                        const wanted = filter['dag.pids'].$in;
                        rows = rows.filter((t) =>
                            (t.dag || []).some((ch: any) => (ch.pids || []).some((p: any) => wanted.includes(p))),
                        );
                    }
                    if (filter.docType === 10 && filter.docId?.$in) {
                        rows = rows.filter((p) => filter.docId.$in.includes(p.docId));
                    }
                    const cursor = makeChainCursor(rows);
                    if (filter.docType === 40) {
                        const origToArray = cursor.toArray;
                        cursor.toArray = async () => {
                            if (onTrainingFind) await onTrainingFind();
                            return origToArray();
                        };
                    }
                    return cursor;
                },
            },
        };

        const modPath = require.resolve('../src/model/managed-problem-authoring.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === modPath) {
                if (request === './document') return fakeDocument;
                if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
                if (request === './problem-source-template') {
                    return {
                        async listManagedSourceTemplates() {
                            if (onTemplatesFetch) await onTemplatesFetch();
                            return templatesData;
                        },
                        async getManagedSourceTemplate() {
                            return templatesData[0];
                        },
                    };
                }
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[modPath];
            const mod = require(modPath) as typeof import('../src/model/managed-problem-authoring');
            return {
                mod,
                docFindCalls,
                setData(d: { trainings?: any[]; problems?: any[]; templates?: any[] }) {
                    if (d.trainings !== undefined) trainingsData = d.trainings;
                    if (d.problems !== undefined) problemsData = d.problems;
                    if (d.templates !== undefined) templatesData = d.templates;
                },
                setHooks(h: { onTrainingFind?: (() => Promise<void>) | null; onTemplatesFetch?: (() => Promise<void>) | null }) {
                    onTrainingFind = h.onTrainingFind ?? null;
                    onTemplatesFetch = h.onTemplatesFetch ?? null;
                },
            };
        } finally {
            Module._load = prevLoad;
        }
    }

    it('uses dag.pids $in [pid, String(pid)] index filter in listManagedProblemTrainingPlacements', async () => {
        const harness = loadAuthoringHarness();
        const tid1 = new ObjectId('64b000000000000000000101');
        const tid2 = new ObjectId('64b000000000000000000102');
        const tid3 = new ObjectId('64b000000000000000000103');
        harness.setData({
            trainings: [
                { domainId: 'system', docId: tid1, title: 'A Training', dag: [{ _id: 1, title: 'Ch1', pids: [55] }] },
                { domainId: 'system', docId: tid2, title: 'B Training', dag: [{ _id: 2, title: 'Ch2', pids: ['55', 66] }] },
                { domainId: 'system', docId: tid3, title: 'C Unrelated', dag: [{ _id: 3, title: 'Ch3', pids: [99] }] },
            ],
        });

        const placements = await harness.mod.listManagedProblemTrainingPlacements('system', 55);
        assert.equal(harness.docFindCalls.length, 1);
        assert.deepEqual(harness.docFindCalls[0].filter['dag.pids'], { $in: [55, '55'] });
        assert.deepEqual(
            placements.map((p) => p.trainingId),
            [tid1.toHexString(), tid2.toHexString()],
        );
    });

    it('runs trainings and templates fetch concurrently, short-circuits on empty, and queries only referenced pids', async () => {
        const harness = loadAuthoringHarness();
        const tid = new ObjectId('64b000000000000000000201');
        harness.setData({
            trainings: [{ domainId: 'system', docId: tid, title: 'PAT 乙级训练', dag: [{ _id: 1, title: '基础', pids: [10, '20'] }] }],
            problems: [
                { domainId: 'system', docId: 10, tag: ['PAT乙级'] },
                { domainId: 'system', docId: 20, tag: ['模拟'] },
                { domainId: 'system', docId: 999, tag: ['无关'] },
            ],
            templates: [{ id: 'pat_basic', trainingAnchorTag: 'PAT乙级' }],
        });

        // Prove concurrency: both hooks must start before either resolves
        const trainingStarted = deferred<void>();
        const templatesStarted = deferred<void>();
        const releaseBoth = deferred<void>();
        harness.setHooks({
            onTrainingFind: async () => {
                trainingStarted.resolve();
                await releaseBoth.promise;
            },
            onTemplatesFetch: async () => {
                templatesStarted.resolve();
                await releaseBoth.promise;
            },
        });

        const work = harness.mod.listManagedTrainingOptions('system');
        await Promise.all([trainingStarted.promise, templatesStarted.promise]);
        releaseBoth.resolve();
        const options = await work;

        assert.deepEqual(options, [
            {
                id: tid.toHexString(),
                title: 'PAT 乙级训练',
                templates: ['pat_basic'],
                chapters: [{ id: 1, title: '基础' }],
            },
        ]);
        const problemQuery = harness.docFindCalls.find((c) => c.filter.docType === 10);
        assert.ok(problemQuery, 'must query referenced problems');
        assert.deepEqual(problemQuery.filter.docId, { $in: [10, 20] });
        assert.deepEqual(problemQuery.options, { projection: { docId: 1, tag: 1 } });

        // Short-circuit when sourceTemplates is empty: zero TYPE_PROBLEM queries
        harness.setHooks({});
        harness.docFindCalls.length = 0;
        harness.setData({ templates: [] });
        assert.deepEqual(await harness.mod.listManagedTrainingOptions('system'), []);
        assert.equal(harness.docFindCalls.filter((c) => c.filter.docType === 10).length, 0);

        // Short-circuit when trainings is empty: zero TYPE_PROBLEM queries
        harness.docFindCalls.length = 0;
        harness.setData({ trainings: [], templates: [{ id: 'pat_basic', trainingAnchorTag: 'PAT乙级' }] });
        assert.deepEqual(await harness.mod.listManagedTrainingOptions('system'), []);
        assert.equal(harness.docFindCalls.filter((c) => c.filter.docType === 10).length, 0);
    });
});

describe('PERF-328: UserModel.getListForRender empty short-circuit, dedup, and split queries', () => {
    function loadUserHarness() {
        const calls = {
            collFind: [] as any[],
            collVFind: [] as any[],
            domainUserMulti: [] as Array<{ domainId: string; uids: number[] }>,
            getByIdZero: 0,
        };
        const regularUsers = new Map<number, any>([
            [5, { _id: 5, uname: 'alice', mail: 'a@example.com' }],
            [-999, { _id: -999, uname: 'edge-regular', mail: 'r@example.com' }],
        ]);
        const virtualUsers = new Map<number, any>([
            [-1000, { _id: -1000, uname: 'vuser-1000', mail: '1000@vuser.local' }],
            [-1001, { _id: -1001, uname: 'vuser-1001', mail: '1001@vuser.local' }],
        ]);
        const domainUsers = [
            { _id: new ObjectId(), uid: 5, displayName: 'Alice Display', school: 'CAUC' },
            // Orphan domain user for missing user 999 must not crash Object.assign
            { _id: new ObjectId(), uid: 999, displayName: 'Orphan User' },
        ];

        const fakeColl = {
            find(filter: any) {
                calls.collFind.push(filter);
                const ids: number[] = filter?._id?.$in || [];
                const rows = ids.map((id) => (regularUsers.has(id) ? { ...regularUsers.get(id) } : null)).filter(Boolean);
                return makeChainCursor(rows);
            },
        };
        const fakeCollV = {
            find(filter: any) {
                calls.collVFind.push(filter);
                const ids: number[] = filter?._id?.$in || [];
                const rows = ids.map((id) => (virtualUsers.has(id) ? { ...virtualUsers.get(id) } : null)).filter(Boolean);
                return makeChainCursor(rows);
            },
        };
        const fakeDomain = {
            collUser: {},
            getDomainUserMulti(domainId: string, uids: number[]) {
                calls.domainUserMulti.push({ domainId, uids: [...uids] });
                return makeChainCursor(domainUsers.filter((d) => uids.includes(d.uid)).map((d) => ({ ...d })));
            },
        };

        const userModelPath = require.resolve('../src/model/user.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === userModelPath) {
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection(name: string) {
                                if (name === 'user') return fakeColl;
                                if (name === 'vuser') return fakeCollV;
                                return { find: () => makeChainCursor([]) };
                            },
                        },
                    };
                }
                if (request === './domain') return { __esModule: true, default: fakeDomain };
                if (request === '../service/bus') return { __esModule: true, default: { on() {}, parallel: async () => undefined } };
                if (request === './system') return { __esModule: true, default: { get: () => 0 } };
                if (request === './setting') return { __esModule: true, ACCOUNT_SETTINGS: [] };
                if (request === './token') return { __esModule: true, default: {} };
                if (request === '../pwhash') return { __esModule: true, default: {} };
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[userModelPath];
            const mod = require(userModelPath) as typeof import('../src/model/user');
            const UserModel = mod.default;
            UserModel.getById = (async (_domainId: string, uid: number) => {
                if (uid === 0) calls.getByIdZero += 1;
                return {
                    getFields: (mode: string) => (mode === 'private' ? ['_id', 'uname', 'mail', 'displayName', 'school'] : ['_id', 'uname', 'mail']),
                } as any;
            }) as any;
            return {
                UserModel,
                calls,
                reset() {
                    calls.collFind.length = 0;
                    calls.collVFind.length = 0;
                    calls.domainUserMulti.length = 0;
                    calls.getByIdZero = 0;
                },
            };
        } finally {
            Module._load = prevLoad;
        }
    }

    it('short-circuits empty uids and only queries needed collections with deduplicated split uids', async () => {
        const { UserModel, calls, reset } = loadUserHarness();

        // 1. Empty uids -> 0 DB calls
        const empty = await UserModel.getListForRender('system', [], true);
        assert.deepEqual(empty, {});
        assert.equal(calls.getByIdZero, 0);
        assert.equal(calls.collFind.length, 0);
        assert.equal(calls.collVFind.length, 0);
        assert.equal(calls.domainUserMulti.length, 0);

        // 2. Public regular-only uids with duplicates -> ONLY coll queried, deduped, no collV, no domain.user
        reset();
        const pub = await UserModel.getListForRender('system', [5, 5, 999], false);
        assert.deepEqual(calls.collFind, [{ _id: { $in: [5, 999] } }]);
        assert.equal(calls.collVFind.length, 0);
        assert.equal(calls.domainUserMulti.length, 0);
        assert.equal(pub[5].displayName, 'alice');
        assert.equal(pub[999].uname, 'Unknown User');

        // 3. Private regular-only -> queries coll + domain.user, skips collV, safely ignores orphan dudoc for 999
        reset();
        const priv = await UserModel.getListForRender('system', [5, 999], true);
        assert.deepEqual(calls.collFind, [{ _id: { $in: [5, 999] } }]);
        assert.equal(calls.collVFind.length, 0);
        assert.deepEqual(calls.domainUserMulti, [{ domainId: 'system', uids: [5, 999] }]);
        assert.equal(priv[5].displayName, 'Alice Display');
        assert.equal(priv[5].school, 'CAUC');
        assert.equal(priv[999].uname, 'Unknown User');

        // 4. Virtual-only -> ONLY collV queried, no coll, no domain.user, no getById('system', 0)
        reset();
        const virt = await UserModel.getListForRender('system', [-1000, -1000, -1001], true);
        assert.equal(calls.getByIdZero, 0);
        assert.equal(calls.collFind.length, 0);
        assert.equal(calls.domainUserMulti.length, 0);
        assert.deepEqual(calls.collVFind, [{ _id: { $in: [-1000, -1001] } }]);
        assert.equal(virt[-1000].uname, 'vuser-1000');
        assert.equal(virt[-1001].displayName, 'vuser-1001');

        // 5. Mixed boundary (-999 is regular, -1000 is virtual)
        reset();
        const mixed = await UserModel.getListForRender('system', [5, -999, -1000], ['displayName']);
        assert.deepEqual(calls.collFind, [{ _id: { $in: [5, -999] } }]);
        assert.deepEqual(calls.collVFind, [{ _id: { $in: [-1000] } }]);
        assert.deepEqual(calls.domainUserMulti, [{ domainId: 'system', uids: [5, -999] }]);
        assert.equal(mixed[-999].uname, 'edge-regular');
        assert.equal(mixed[-1000].uname, 'vuser-1000');
    });
});

describe('PERF-300: resolveStaffSchoolScope & loadContestListParticipantScope parallel fetch without duplicate student lookup', () => {
    const schoolId = new ObjectId('66c1000000000000000000aa');
    const groupId = new ObjectId('66c1000000000000000000bb');

    it('runs listSchools and findStudentByUserId concurrently in resolveStaffSchoolScope and respects student: null', async () => {
        let studentCalls = 0;
        let schoolCalls = 0;
        const schoolsStarted = deferred<void>();
        const studentStarted = deferred<void>();
        const release = deferred<void>();

        const schools: StudentDirectorySchool[] = [{ _id: schoolId, domainId: 'system', name: 'CAUC', staffUids: [7] }];
        const directory = {
            async listSchools() {
                schoolCalls += 1;
                schoolsStarted.resolve();
                await release.promise;
                return schools;
            },
            async findStudentByUserId() {
                studentCalls += 1;
                studentStarted.resolve();
                await release.promise;
                return null;
            },
        } as unknown as StudentDirectory;

        await withStudentDirectory(directory, async () => {
            const p = resolveStaffSchoolScope('system', { _id: 7 });
            await Promise.all([schoolsStarted.promise, studentStarted.promise]);
            release.resolve();
            const res = await p;
            assert.deepEqual(res.map((id) => id.toHexString()), [schoolId.toHexString()]);
            assert.equal(schoolCalls, 1);
            assert.equal(studentCalls, 1);

            // Explicit student: null must skip findStudentByUserId completely
            studentCalls = 0;
            schoolCalls = 0;
            const resWithNull = await resolveStaffSchoolScope('system', { _id: 7 }, { student: null });
            assert.deepEqual(resWithNull.map((id) => id.toHexString()), [schoolId.toHexString()]);
            assert.equal(schoolCalls, 1);
            assert.equal(studentCalls, 0);
        });
    });

    it('runs findStudentByUserId and listSchools in parallel inside loadContestListParticipantScope with zero duplicate student calls', async () => {
        const studentDoc: StudentDirectoryStudent = {
            _id: new ObjectId(),
            domainId: 'system',
            schoolId,
            studentId: '20260001',
            realName: 'Alice',
            groupIds: [groupId],
            boundUserId: 8,
            boundAt: new Date(),
        };
        const schools: StudentDirectorySchool[] = [{ _id: schoolId, domainId: 'system', name: 'CAUC', staffUids: [] }];

        let studentCalls = 0;
        let schoolCalls = 0;
        const schoolsStarted = deferred<void>();
        const studentStarted = deferred<void>();
        const release = deferred<void>();

        const directory = {
            async listSchools() {
                schoolCalls += 1;
                schoolsStarted.resolve();
                await release.promise;
                return schools;
            },
            async findStudentByUserId(_domainId: string, uid: number) {
                studentCalls += 1;
                studentStarted.resolve();
                await release.promise;
                return uid === 8 ? studentDoc : null;
            },
        } as unknown as StudentDirectory;

        await withStudentDirectory(directory, async () => {
            const p = loadContestListParticipantScope('system', 8);
            await Promise.all([schoolsStarted.promise, studentStarted.promise]);
            release.resolve();
            const scope = await p;
            assert.deepEqual(scope.groupIds, [groupId]);
            assert.deepEqual(scope.schoolIds.map((id) => id.toHexString()), [schoolId.toHexString()]);
            assert.equal(studentCalls, 1, 'findStudentByUserId must be called once, not twice');
            assert.equal(schoolCalls, 1, 'listSchools must be called once');

            // Also verify null student still calls findStudentByUserId only once
            studentCalls = 0;
            schoolCalls = 0;
            const emptyScope = await loadContestListParticipantScope('system', 9);
            assert.deepEqual(emptyScope, { groupIds: [], schoolIds: [] });
            assert.equal(studentCalls, 1);
            assert.equal(schoolCalls, 1);
        });
    });
});

describe('PERF-294: ProblemMainHandler.get quick/pjax bypasses and 200-capped contestOptions with selectedContest append', () => {
    function loadProblemMainHarness(contests: any[]) {
        const counts = {
            listGroup: 0,
            resolveParticipantScope: 0,
            contestGetMulti: 0,
            contestLimits: [] as number[],
            userGetList: 0,
            listPendingContributions: 0,
            listManagedTrainingOptions: 0,
            listPidNamespaces: 0,
            listManagedSourceTemplates: 0,
        };

        const prevPermits = (global as any).Hydro.model.permits;
        (global as any).Hydro.model.permits = {
            async listPendingContributionsForProblems() {
                counts.listPendingContributions += 1;
                return [];
            },
        };

        const pdocs = [
            {
                domainId: 'system',
                docId: 101,
                pid: 'P101',
                owner: 50,
                title: 'Sample',
                authoringMode: 'managed',
                hidden: true,
                structureRevision: 1,
                managedAuthoring: { metadataStatus: 'draft', pendingTrainingPlacement: { trainingId: new ObjectId(), chapterId: 1 } },
            },
        ];

        class BaseHandler {}
        const noopDec = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const problemHandlerPath = require.resolve('../src/handler/problem.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on() {}, emit() {}, broadcast() {} } };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({ createIndex() {}, find: () => makeChainCursor([]) }) } };
            }
            if (parent?.filename === problemHandlerPath) {
                if (request === './problem-reference') {
                    return { __esModule: true, getVisibleReferencedProblems: async () => ({}), normalizeProblemDocIds: (v: any) => v };
                }
                if (request === '../service/server') {
                    return {
                        Handler: BaseHandler,
                        param: realParam,
                        post: noopDec,
                        query: noopDec,
                        route: noopDec,
                        Query: (_s: unknown, r: unknown) => r,
                        Types: realTypes,
                        requireSudo: (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: BaseHandler,
                        canBrowseAssignRestrictedContests: () => false,
                    };
                }
                if (request === '../model/contest') {
                    const contestApi = {
                        parentSchoolIdsFromUser: () => [],
                        async resolveContestListParticipantScope() {
                            counts.resolveParticipantScope += 1;
                            return { groupIds: [], schoolIds: [] };
                        },
                        listAccessQuery: () => ({}),
                        getMulti(_domainId: string, query: any) {
                            counts.contestGetMulti += 1;
                            const matched = query?.docId
                                ? contests.filter((c) => c.docId.equals(query.docId))
                                : contests;
                            return makeChainCursor(matched, { limits: counts.contestLimits });
                        },
                    };
                    return { __esModule: true, ...contestApi, default: contestApi };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async listGroup() {
                                counts.listGroup += 1;
                                return [];
                            },
                            async getList(_d: string, uids: number[]) {
                                counts.userGetList += 1;
                                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
                            },
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_MANAGED_BANK: ['docId', 'owner'],
                            refreshProblemAcl: async () => undefined,
                            assertProblemAclDomain() {},
                            canBrowseProblemBank: () => true,
                            buildProblemBankScope: () => ({}),
                            isProblemBankAdmin: () => true,
                            getMulti: () => makeChainCursor(pdocs),
                            getListStatus: async () => ({}),
                            canOpenProblemWorkspace: () => true,
                            canArchiveProblem: () => true,
                            canCloneProblem: () => true,
                            canPublishProblem: () => true,
                            canManageProblemContributions: () => true,
                            canCreateManagedProgrammingDraft: () => true,
                            canImportProblems: () => true,
                        },
                    };
                }
                if (request === '../model/problem-pid-namespace') {
                    return {
                        canReviewPidNamespaceProblems: () => true,
                        canManagePidNamespaces: () => true,
                        async listPidNamespaces() {
                            counts.listPidNamespaces += 1;
                            return [];
                        },
                    };
                }
                if (request === '../model/managed-problem-authoring') {
                    return {
                        async listManagedTrainingOptions() {
                            counts.listManagedTrainingOptions += 1;
                            return [];
                        },
                    };
                }
                if (request === '../model/problem-source-template') {
                    return {
                        async listManagedSourceTemplates() {
                            counts.listManagedSourceTemplates += 1;
                            return [];
                        },
                    };
                }
                if (request === '../model/virtual-account') {
                    return {
                        getVirtualAccountsByUids: async () => new Map(),
                        listVirtualAccounts: async () => [],
                        parseVirtualAccountUid: () => null,
                        toVirtualAccountSummary: (v: any) => v,
                        isVirtualAccountDoc: () => false,
                    };
                }
                if (request === '../lib/container-visibility') {
                    return {
                        contestViewerClass: () => 'admin',
                        loadTeacherContainerScope: async () => ({}),
                        teacherContestFilter: () => ({}),
                    };
                }
                if (request === '../model/builtin' || request === '../error') {
                    return prevLoad.call(this, request, parent, isMain);
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' || k === 'then' ? undefined : () => ({})) });
                }
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[problemHandlerPath];
            const { ProblemMainHandler } = require(problemHandlerPath) as typeof import('../src/handler/problem');
            function makeHandler() {
                const handler = new (ProblemMainHandler as any)();
                Object.assign(handler, {
                    domain: { _id: 'system', namespaces: {} },
                    user: { _id: 1, hasPriv: () => true, hasPerm: () => true },
                    request: { json: false },
                    response: { body: {} },
                    UiContext: {},
                    ctx: { setting: { get: () => 50 }, parallel: async () => undefined },
                    translate: (s: string) => s,
                    renderTitle: (s: string) => `Title:${s}`,
                    renderHTML: async (tpl: string) => `<${tpl}/>`,
                    url: (name: string) => `/${name}`,
                    paginate: async (cursor: any) => {
                        const docs = await cursor.toArray();
                        return [docs, 1, docs.length];
                    },
                });
                return handler;
            }
            return {
                makeHandler,
                counts,
                resetCounts() {
                    counts.listGroup = 0;
                    counts.resolveParticipantScope = 0;
                    counts.contestGetMulti = 0;
                    counts.contestLimits.length = 0;
                    counts.userGetList = 0;
                    counts.listPendingContributions = 0;
                    counts.listManagedTrainingOptions = 0;
                    counts.listPidNamespaces = 0;
                    counts.listManagedSourceTemplates = 0;
                },
                restore() {
                    (global as any).Hydro.model.permits = prevPermits;
                },
            };
        } finally {
            Module._load = prevLoad;
        }
    }

    it('skips contestAccessFilter on quick/pjax without contestId, short-circuits pjax early, and caps contestOptions at 200 while keeping selectedContest', async () => {
        const contests = Array.from({ length: 205 }, (_, i) => ({
            docId: new ObjectId((i + 1).toString(16).padStart(24, '0')),
            title: `Contest ${i + 1}`,
            beginAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000),
            pids: [101],
        }));
        const oldestContest = contests[0]; // rank #205 when sorted beginAt: -1 (outside top 200)
        const newestContest = contests[204]; // rank #1 when sorted beginAt: -1 (inside top 200)
        const missingContestId = new ObjectId('ffffffffffffffffffffffff');

        const harness = loadProblemMainHarness(contests);
        try {
            // 1. quick=true, contestId=null -> skips contestAccessFilter completely
            harness.resetCounts();
            const quickHandler = harness.makeHandler();
            await quickHandler.get('system', 1, '', 50, false, true);
            assert.equal(harness.counts.listGroup, 0);
            assert.equal(harness.counts.resolveParticipantScope, 0);
            assert.equal(harness.counts.contestGetMulti, 0);
            assert.deepEqual(quickHandler.response.body.contestOptions, []);

            // 2. pjax=true, contestId=null -> skips contestAccessFilter AND returns early before ownerDict/pending/trainings/namespaces/contestOptions
            harness.resetCounts();
            const pjaxHandler = harness.makeHandler();
            await pjaxHandler.get('system', 1, '', 50, true, false);
            assert.equal(harness.counts.listGroup, 0);
            assert.equal(harness.counts.resolveParticipantScope, 0);
            assert.equal(harness.counts.contestGetMulti, 0);
            assert.equal(harness.counts.userGetList, 0);
            assert.equal(harness.counts.listPendingContributions, 0);
            assert.equal(harness.counts.listManagedTrainingOptions, 0);
            assert.equal(harness.counts.listPidNamespaces, 0);
            assert.equal(harness.counts.listManagedSourceTemplates, 0);
            assert.equal(pjaxHandler.response.body.fragments.length, 3);

            // 3. pjax=true WITH contestId -> enforces contest access filter & still returns early before full-page metadata
            harness.resetCounts();
            const pjaxMissing = harness.makeHandler();
            await assert.rejects(
                () => pjaxMissing.get('system', 1, '', 50, true, false, 'default', '', '', 0, 'all', 'active', 'all', '', missingContestId),
                ContestNotFoundError,
            );

            harness.resetCounts();
            const pjaxWithContest = harness.makeHandler();
            await pjaxWithContest.get('system', 1, '', 50, true, false, 'default', '', '', 0, 'all', 'active', 'all', '', oldestContest.docId);
            assert.equal(harness.counts.contestGetMulti, 1, 'only selectedContest lookup runs in pjax');
            assert.equal(harness.counts.userGetList, 0);
            assert.equal(harness.counts.listPidNamespaces, 0);

            // 4. Full page with selected contest outside top 200 -> capped at 200 + selectedContest appended
            harness.resetCounts();
            const fullOldest = harness.makeHandler();
            await fullOldest.get('system', 1, '', 50, false, false, 'default', '', '', 0, 'all', 'active', 'all', '', oldestContest.docId);
            assert.ok(harness.counts.contestLimits.includes(200), 'contestOptions query must apply .limit(200)');
            assert.equal(fullOldest.response.body.contestOptions.length, 201);
            assert.equal(fullOldest.response.body.contestOptions[0].id, newestContest.docId.toHexString());
            assert.equal(fullOldest.response.body.contestOptions[200].id, oldestContest.docId.toHexString());

            // 5. Full page with selected contest already inside top 200 -> exactly 200, no duplicate
            harness.resetCounts();
            const fullNewest = harness.makeHandler();
            await fullNewest.get('system', 1, '', 50, false, false, 'default', '', '', 0, 'all', 'active', 'all', '', newestContest.docId);
            assert.equal(fullNewest.response.body.contestOptions.length, 200);
            assert.equal(
                fullNewest.response.body.contestOptions.filter((o: any) => o.id === newestContest.docId.toHexString()).length,
                1,
            );
        } finally {
            harness.restore();
        }
    });
});

describe('T03-C-05 & T03-C-06: lightweight download/self-check-status _prepare and batched postGetLinks', () => {
    function loadDetailPerfHarness() {
        const counts = {
            solutionCount: 0,
            discussionCount: 0,
            problemGetStatus: 0,
            userGetById: 0,
            userGetList: 0,
            permitsListForProblem: 0,
            materializeMindmap: 0,
            getVirtualAccountByUid: 0,
            compileProgrammingStatement: 0,
            getAntiAiMarkerClientView: 0,
            resolveInheritedPracticeEnforcement: 0,
            storageSignLink: 0,
            storageSignLinks: [] as Array<{ targets: Array<{ path: string; filename?: string }>; noExpire: boolean; endpoint?: string }>,
        };

        const samplePdoc: any = {
            domainId: 'system',
            docId: 77,
            pid: 'P77',
            owner: 42,
            title: 'Perf Problem',
            statementFormat: 'structured-v1',
            programmingStatement: {
                schemaVersion: 1,
                locale: 'zh-CN',
                background: { state: 'absent', content: '' },
                description: { state: 'present', content: 'body' },
                input: { state: 'absent', content: '' },
                output: { state: 'absent', content: '' },
                examples: { state: 'absent', items: [] },
                hints: { state: 'absent', content: '' },
            },
            content: 'desc',
            config: { type: 'default' },
            data: Array.from({ length: 12 }, (_, idx) => ({ name: `${idx + 1}.in`, size: 10 })),
            additional_file: [{ name: 'diagram.png', size: 6 }],
            knowledgeNodeIds: ['node-1'],
            tag: [],
            hidden: false,
        };

        const prevPermits = (global as any).Hydro.model.permits;
        (global as any).Hydro.model.permits = {
            async listForProblem() {
                counts.permitsListForProblem += 1;
                return [];
            },
            async listCompletedDataContributorUids() {
                return [];
            },
            async listPendingContributionsForProblems() {
                return [];
            },
        };

        class BaseHandler {}
        const noopDec = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const problemHandlerPath = require.resolve('../src/handler/problem.ts');
        const prevLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on() {}, emit() {}, broadcast() {} }, parallelAllSettled: async (x: any) => x };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({ createIndex() {}, find: () => makeChainCursor([]) }) } };
            }
            if (parent?.filename === problemHandlerPath) {
                if (request === './problem-reference') {
                    return { __esModule: true, getVisibleReferencedProblems: async () => ({}), normalizeProblemDocIds: (v: any) => v };
                }
                if (request === '../service/server') {
                    return {
                        Handler: BaseHandler,
                        param: realParam,
                        post: noopDec,
                        query: noopDec,
                        route: noopDec,
                        Query: (_s: unknown, r: unknown) => r,
                        Types: realTypes,
                        requireSudo: (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                    };
                }
                if (request === './contest') {
                    return { ContestDetailBaseHandler: BaseHandler, canBrowseAssignRestrictedContests: () => false };
                }
                if (request === '../model/solution') {
                    return {
                        __esModule: true,
                        default: {
                            async count() {
                                counts.solutionCount += 1;
                                return 3;
                            },
                        },
                    };
                }
                if (request === '../model/discussion') {
                    return {
                        __esModule: true,
                        async count() {
                            counts.discussionCount += 1;
                            return 4;
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_PUBLIC: ['domainId', 'docId', 'pid', 'content', 'config', 'data', 'additional_file'],
                            PROJECTION_MANAGED_EDITOR: ['domainId', 'docId', 'pid', 'content', 'config', 'data', 'additional_file'],
                            assertProblemAclDomain() {},
                            canSubmitProblem: () => true,
                            canEditProblemContent: () => false,
                            canEditProblemData: () => false,
                            canEditProblemTags: () => false,
                            canEditProblemMetadata: () => false,
                            canManageProblemCollaborators: () => false,
                            canManageProblemContributions: () => false,
                            canArchiveProblem: () => false,
                            canViewProblemData: () => true,
                            canViewProblemSelfCheck: () => true,
                            async getViewableAuthorized() {
                                return { ...samplePdoc };
                            },
                            async getCapabilityAuthorized() {
                                return { ...samplePdoc };
                            },
                            async getViewDataAuthorized() {
                                return { ...samplePdoc };
                            },
                            async getSelfCheckAuthorized() {
                                return { ...samplePdoc };
                            },
                            async getStatus() {
                                counts.problemGetStatus += 1;
                                return null;
                            },
                            async getAntiAiMarkerClientView() {
                                counts.getAntiAiMarkerClientView += 1;
                                return { schemaVersion: 1, markers: [] };
                            },
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async getById(_d: string, uid: number) {
                                counts.userGetById += 1;
                                return { _id: uid, uname: `u${uid}` };
                            },
                            async getList(_d: string, uids: number[]) {
                                counts.userGetList += 1;
                                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
                            },
                        },
                    };
                }
                if (request === '../model/managed-problem-authoring') {
                    return {
                        async materializeKnowledgeMindmapTags() {
                            counts.materializeMindmap += 1;
                            return { mapIds: [], mapTitle: '', nodeIds: [], nodePaths: [], tags: [] };
                        },
                    };
                }
                if (request === '../model/virtual-account') {
                    return {
                        async getVirtualAccountByUid() {
                            counts.getVirtualAccountByUid += 1;
                            return null;
                        },
                        toVirtualAccountSummary: (v: any) => v,
                        isVirtualAccountDoc: () => false,
                    };
                }
                if (request === '../lib/programming-statement') {
                    return {
                        compileProgrammingStatement() {
                            counts.compileProgrammingStatement += 1;
                            return 'desc';
                        },
                        programmingStatementClientView: () => ({ schemaVersion: 1 }),
                        emptyProgrammingStatement: () => ({}),
                        previewLegacyProgrammingStatement: () => ({}),
                        programmingStatementFormError: () => null,
                        programmingStatementLimits: () => ({}),
                        ProgrammingStatementValidationError: class extends Error {},
                    };
                }
                if (request === '../model/practice-integrity-access') {
                    return {
                        async resolveInheritedPracticeEnforcement() {
                            counts.resolveInheritedPracticeEnforcement += 1;
                            return { prohibitExternalCodeInjection: false, removeIndependentSubmitForm: false };
                        },
                    };
                }
                if (request === '../lib/problem-self-check') {
                    return {
                        buildProblemSelfCheckStatusView: async () => ({ ok: true, summary: { status: 'not_run' } }),
                    };
                }
                if (request === '../model/storage') {
                    return {
                        __esModule: true,
                        default: {
                            async getMeta() {
                                return { size: 10 };
                            },
                            async signDownloadLink() {
                                counts.storageSignLink += 1;
                                return '/signed-single';
                            },
                            async signDownloadLinks(targets: Array<{ path: string; filename?: string }>, noExpire = false, endpoint?: string) {
                                counts.storageSignLinks.push({ targets, noExpire, endpoint });
                                return targets.map((t) => `/signed-batch/${t.filename}`);
                            },
                        },
                    };
                }
                if (request === '../model/oplog') {
                    return { __esModule: true, log: async () => undefined };
                }
                if (request === '../model/contest') {
                    return { __esModule: true, isDone: () => true };
                }
                if (request === '../model/setting') {
                    return {
                        __esModule: true,
                        langs: { cpp: { disabled: false, remote: false, hidden: false } },
                        SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } },
                    };
                }
                if (request === '../model/builtin' || request === '../error') {
                    return prevLoad.call(this, request, parent, isMain);
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' || k === 'then' ? undefined : () => ({})) });
                }
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[problemHandlerPath];
            const mod = require(problemHandlerPath) as typeof import('../src/handler/problem');
            function makeInst(Cls: any) {
                const h = new Cls();
                Object.assign(h, {
                    domain: { _id: 'system', langs: '' },
                    user: { _id: 99, hasPriv: () => true, hasPerm: () => true, own: () => false },
                    request: { json: false, method: 'get', query: {}, body: {} },
                    response: { body: {} },
                    UiContext: {},
                    args: {},
                    ctx: { setting: { get: () => 20 }, parallel: async () => undefined },
                    translate: (s: string) => s,
                    url: (n: string) => `/${n}`,
                    checkPerm() {},
                    checkPriv() {},
                });
                return h;
            }
            return {
                mod,
                samplePdoc,
                counts,
                makeInst,
                resetCounts() {
                    for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
                        if (Array.isArray(counts[key])) (counts[key] as unknown[]).length = 0;
                        else (counts[key] as number) = 0;
                    }
                },
                restore() {
                    (global as any).Hydro.model.permits = prevPermits;
                },
            };
        } finally {
            Module._load = prevLoad;
        }
    }

    it('skips detail-only hydration on ProblemFileDownloadHandler and ProblemSelfCheckStatusHandler', async () => {
        const harness = loadDetailPerfHarness();
        try {
            harness.resetCounts();
            const dlHandler = harness.makeInst(harness.mod.ProblemFileDownloadHandler);
            await dlHandler._prepare('system', 77);
            await dlHandler.get({}, 'testdata', '1.in', false, undefined as any);
            assert.equal(dlHandler.response.redirect, '/signed-single');
            assert.equal(harness.counts.solutionCount, 0);
            assert.equal(harness.counts.discussionCount, 0);
            assert.equal(harness.counts.problemGetStatus, 0);
            assert.equal(harness.counts.userGetById, 0);
            assert.equal(harness.counts.permitsListForProblem, 0);
            assert.equal(harness.counts.materializeMindmap, 0);
            assert.equal(harness.counts.getVirtualAccountByUid, 0);
            assert.equal(harness.counts.compileProgrammingStatement, 0);
            assert.equal(harness.counts.getAntiAiMarkerClientView, 0);
            assert.equal(harness.counts.resolveInheritedPracticeEnforcement, 0);

            harness.resetCounts();
            const statusHandler = harness.makeInst(harness.mod.ProblemSelfCheckStatusHandler);
            await statusHandler._prepare('system', 77);
            await statusHandler.prepare();
            await statusHandler.get();
            assert.deepEqual(statusHandler.response.body, { ok: true, summary: { status: 'not_run' } });
            assert.equal(harness.counts.solutionCount, 0);
            assert.equal(harness.counts.discussionCount, 0);
            assert.equal(harness.counts.problemGetStatus, 0);
            assert.equal(harness.counts.userGetById, 0);
            assert.equal(harness.counts.permitsListForProblem, 0);
            assert.equal(harness.counts.materializeMindmap, 0);
            assert.equal(harness.counts.getVirtualAccountByUid, 0);
            assert.equal(harness.counts.compileProgrammingStatement, 0);
            assert.equal(harness.counts.getAntiAiMarkerClientView, 0);
            assert.equal(harness.counts.resolveInheritedPracticeEnforcement, 0);
        } finally {
            harness.restore();
        }
    });

    it('uses batched storage.signDownloadLinks once in ProblemFilesHandler.postGetLinks with zero singular signDownloadLink calls', async () => {
        const harness = loadDetailPerfHarness();
        try {
            harness.resetCounts();
            const filesHandler = harness.makeInst(harness.mod.ProblemFilesHandler);
            filesHandler.pdoc = { ...harness.samplePdoc };
            const names = harness.samplePdoc.data.map((d: any) => d.name);
            await filesHandler.postGetLinks('system', new Set(names), 'testdata');
            assert.equal(harness.counts.storageSignLink, 0, 'singular signDownloadLink must not be called in bulk link signing');
            assert.equal(harness.counts.storageSignLinks.length, 1);
            assert.equal(harness.counts.storageSignLinks[0].targets.length, 12);
            assert.deepEqual(Object.keys(filesHandler.response.body.links), names);
        } finally {
            harness.restore();
        }
    });
});
