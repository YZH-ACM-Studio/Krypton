import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV, STATUS } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { recordDateRange, resolveRecordUserIds } from '../src/lib/record-list-filter';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';

const Module = require('node:module');

(global as any).Hydro ||= {
    version: { node: process.version, hydrooj: 'test' },
    model: {},
    module: { hash: {} },
    ui: {},
    error: {},
    lib: {},
    service: {},
};

describe('record filters', () => {
    it('includes the full Beijing end day and rejects invalid or reversed dates', () => {
        const range = recordDateRange('2026-10-01', '2026-10-31');
        assert.equal(range.$gte.getTimestamp().toISOString(), '2026-09-30T16:00:00.000Z');
        assert.equal(range.$lt.getTimestamp().toISOString(), '2026-10-31T16:00:00.000Z');
        assert.equal(recordDateRange(), undefined);
        assert.throws(() => recordDateRange('2026-02-30'));
        assert.throws(() => recordDateRange('2026-11-01', '2026-10-31'));
    });

    it('searches all canonical bound students without truncating common names to 50', async () => {
        const directory = new InMemoryStudentDirectory({ students: Array.from({ length: 65 }, (_, index) => studentRecord({
            domainId: 'd', boundUserId: index + 2, studentId: `2400${index}`, realName: `张${index}`,
        })) });
        const search = (query: string) => directory.searchBoundStudents('d', query, 0);
        assert.equal((await resolveRecordUserIds('张', async () => null, search)).length, 65);
        assert.deepEqual(await resolveRecordUserIds('240010', async () => null, search), [12]);
        assert.deepEqual(await resolveRecordUserIds('张', async () => null), []);
        assert.deepEqual(await resolveRecordUserIds('42', async () => ({ _id: 42 }), search), [42]);
    });
});

describe('RecordListHandler tid+all exclusion & allDomain multi-domain pdict (#28:T04-D04, #58:T04-B5)', () => {
    function loadRecordListHandler() {
        const recordPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;
        const tid = new ObjectId('68a000000000000000000001');
        const ridSys = new ObjectId('68a000000000000000000011');
        const ridCs = new ObjectId('68a000000000000000000012');
        const contestDoc = {
            _id: tid,
            docId: tid,
            domainId: 'system',
            rule: 'oi',
            owner: 1,
            title: '比赛 A',
            pids: [1001],
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
        };
        const rdocs = [
            { _id: ridSys, domainId: 'system', pid: 1001, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc' },
            { _id: ridCs, domainId: 'cs101', pid: 1001, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc' },
        ];
        const problemsByDomain: Record<string, Record<number, { docId: number; title: string }>> = {
            system: { 1001: { docId: 1001, title: '主域题目' } },
            cs101: { 1001: { docId: 1001, title: 'CS101 题目' } },
        };
        const RECORD_PRETEST = new ObjectId('000000000000000000000000');
        const RECORD_GENERATE = new ObjectId('000000000000000000000001');
        const RECORD_VERIFY = new ObjectId('000000000000000000000002');
        const problemCalls: Array<{ domainId: string; pids: number[] }> = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/contest') {
                    return {
                        get: async () => contestDoc,
                        getStatus: async () => ({ attend: 1 }),
                        getParticipationMode: () => 'individual',
                        canShowRecordForUser: async () => true,
                        canShowSelfRecordForUser: async () => true,
                        canShowScoreboardForUser: async () => true,
                        canFilterRecordStatus: async () => true,
                        applyProjectionBatch: async (_t: unknown, rs: unknown[]) => rs,
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST,
                            RECORD_GENERATE,
                            RECORD_VERIFY,
                            PROJECTION_LIST: ['_id', 'domainId', 'pid', 'uid', 'status', 'score', 'lang'],
                            getMulti: () => ({
                                sort: () => ({
                                    project: () => ({
                                        skip: () => ({
                                            limit: () => ({
                                                toArray: async () => rdocs.map((r) => ({ ...r })),
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_LIST: ['docId', 'title'],
                            PROJECTION_CONTEST_LIST: ['docId', 'title'],
                            getList: async (d: string, pids: number[]) => {
                                problemCalls.push({ domainId: d, pids });
                                const dict: Record<number, { docId: number; title: string }> = {};
                                for (const pid of pids) {
                                    if (problemsByDomain[d]?.[pid]) dict[pid] = problemsByDomain[d][pid];
                                }
                                return dict;
                            },
                            getListViewableAuthorized: async (d: string, pids: number[]) => {
                                problemCalls.push({ domainId: d, pids });
                                const dict: Record<number, { docId: number; title: string }> = {};
                                for (const pid of pids) {
                                    if (problemsByDomain[d]?.[pid]) dict[pid] = problemsByDomain[d][pid];
                                }
                                return dict;
                            },
                        },
                    };
                }
                if (request === '../model/user') {
                    return { __esModule: true, default: { getList: async () => ({ 7: { _id: 7, uname: 'u7' } }) } };
                }
                if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
                if (request === '../model/builtin') return { PERM, PRIV, STATUS, STATUS_TEXTS: {} };
                if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                if (request === '../context') return { Context: class {} };
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                }
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {},
                        Handler: class {
                            domain = { _id: 'system' };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, any>; template?: string } = {};
                            checkPerm() {}
                            checkPriv() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        param: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {
                            domain = { _id: 'system' };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, any>; template?: string } = {};
                            checkPerm() {}
                            checkPriv() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (request === '../lib/record-list-filter') {
                    return originalLoad.call(this, request, parent, isMain);
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        canManageTeachContainer: () => false,
                        resolveTeachCapabilitiesForContestDoc: async () => ({
                            canView: true,
                            canViewGrades: true,
                            canViewCode: true,
                            canGrade: false,
                            canRejudgeRecords: true,
                            canViewRoster: false,
                        }),
                    };
                }
                if (request === '../lib/homework-objective-verdict') {
                    return {
                        concealHomeworkObjectiveFromStudent: () => false,
                        concealObjectiveRecord: (r: unknown) => r,
                        loadHomeworkProblemKinds: async () => new Map(),
                    };
                }
                if (request === '../model/record-score-cancellation') {
                    return { getRecordScoreAction: async () => null, buildRecordScoreAction: () => null };
                }
                if (request === '../lib/rejudge-eligibility') {
                    return { filterRejudgeRecords: async (_d: string, rs: unknown[]) => ({ eligible: rs, skippedLockedLegacy: 0 }) };
                }
                if (request === '../lib/set-problem-access') {
                    return { currentSetProblemPids: async () => null, legacyProblemTitles: async () => ({}), projectCurrentSetTdoc: async (t: unknown) => t };
                }
                if (request === '../lib/issued-workspace') {
                    return { legacyWorkspacePaper: async () => null, issuedProblemOrder: () => [] };
                }
                if (request === '../lib/set-permissions') {
                    return { isSetManager: () => true, canUseSetCapability: async () => true };
                }
                if (request === '../model/exam-control') {
                    return { resolveContestAfterDeadlineState: async () => ({ open: false }) };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let mod: typeof import('../src/handler/record');
        try {
            delete require.cache[recordPath];
            mod = require(recordPath);
        } finally {
            Module._load = originalLoad;
            delete require.cache[recordPath];
        }
        return { mod, tid, problemCalls, rdocs };
    }

    it('rejects tid combined with all or allDomain instead of returning cross-contest rows under tdoc (#28:T04-D04)', async () => {
        const { mod, tid } = loadRecordListHandler();
        const admin = { _id: 2, hasPerm: () => true, hasPriv: () => true, own: () => true };
        const handler = new (mod.RecordListHandler as any)();
        handler.user = admin;
        await assert.rejects(() => handler.get('system', 1, undefined, tid, false, false, undefined, undefined, undefined, false, true, false), ValidationError);
        await assert.rejects(() => handler.get('system', 1, undefined, tid, false, false, undefined, undefined, undefined, false, false, true), ValidationError);
    });

    it('loads pdict grouped by rdoc.domainId when allDomain=1 without overwriting local domain titles (#58:T04-B5)', async () => {
        const { mod, problemCalls } = loadRecordListHandler();
        const handler = new (mod.RecordListHandler as any)();
        handler.user = { _id: 2, hasPerm: () => true, hasPriv: () => true, own: () => false };
        await handler.get('system', 1, undefined, undefined, false, false, undefined, undefined, undefined, false, false, true);
        assert.deepEqual(
            problemCalls.map((c) => c.domainId).sort(),
            ['cs101', 'system'],
        );
        assert.equal(handler.response.body.pdict['1001']?.title, '主域题目');
        assert.equal(handler.response.body.pdictByDomain?.cs101?.['1001']?.title, 'CS101 题目');
        assert.equal(handler.response.body.pdictByDomain?.system?.['1001']?.title, '主域题目');
    });

    it('isolates per-domain mutable ACL state across concurrent allDomain=1 lookups (#P49-04)', async () => {
        const accessPath = require.resolve('../src/model/problem-access.ts');
        const originalLoad = Module._load;
        const fakeDb = {
            collection: () => ({
                find: () => ({ project: () => ({ toArray: async () => [] }) }),
                findOne: async () => null,
            }),
            count: async () => 0,
        };
        let accessMod: typeof import('../src/model/problem-access');
        Module._load = function loadAccess(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request.endsWith('/service/db') || request === './db') return { __esModule: true, default: fakeDb };
            if (request.endsWith('/service/bus') || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, emit: () => undefined } };
            }
            if (parent?.filename.endsWith('/model/problem-access.ts') && (request === './document' || request === './oplog')) {
                return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[accessPath];
            accessMod = require(accessPath);
        } finally {
            Module._load = originalLoad;
            delete require.cache[accessPath];
        }

        const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const previousModel = (global as any).Hydro.model;
        (global as any).Hydro.model = {
            ...previousModel,
            permits: {
                loadAclForUser: async () => {
                    await delay(2);
                    return {
                        permitPids: new Set(),
                        authoredPids: new Set(),
                        maintainedPids: new Set(),
                        dataContributionPids: new Set(),
                        tagContributionPids: new Set(),
                        fencedPids: new Set(),
                        ownsLegacyProblems: false,
                    };
                },
            },
            pidNamespaces: {
                loadAclForUser: async () => ({
                    authorNamespaceIds: new Set(),
                    managerNamespaceIds: new Set(),
                    editAllNamespaceIds: new Set(),
                }),
            },
            problemShareGrant: {
                loadActiveGrantedPidsForUser: async () => new Set(),
            },
        };

        const docsByDomain: Record<string, any[]> = {
            system: [{ domainId: 'system', docId: 1001, title: '主域题目', hidden: false }],
            cs101: [{ domainId: 'cs101', docId: 1001, title: 'CS101 题目', hidden: false }],
            bio202: [{ domainId: 'bio202', docId: 1001, title: 'BIO202 题目', hidden: false }],
        };
        const recordPath = require.resolve('../src/handler/record.ts');
        const rids = [
            new ObjectId('68a000000000000000000021'),
            new ObjectId('68a000000000000000000022'),
            new ObjectId('68a000000000000000000023'),
        ];
        const rdocs = [
            { _id: rids[0], domainId: 'system', pid: 1001, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc' },
            { _id: rids[1], domainId: 'cs101', pid: 1001, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc' },
            { _id: rids[2], domainId: 'bio202', pid: 1001, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 100, lang: 'cc' },
        ];
        const { PERM: REAL_PERM, PRIV: REAL_PRIV } = require('../src/model/builtin');
        const passedUsers: any[] = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_LIST: ['docId', 'title'],
                            PROJECTION_CONTEST_LIST: ['docId', 'title'],
                            getList: async () => ({}),
                            getListViewableAuthorized: async (dId: string, pids: number[], userArg: any) => {
                                passedUsers.push(userArg);
                                const docs = await accessMod.readStableViewableProblems(dId, userArg, pids, async () => {
                                    await delay(5);
                                    return (docsByDomain[dId] || []).map((doc) => ({ ...doc }));
                                });
                                return Object.fromEntries(docs.map((doc) => [doc.docId, doc]));
                            },
                        },
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                            RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                            RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                            PROJECTION_LIST: ['_id', 'domainId', 'pid', 'uid', 'status', 'score', 'lang'],
                            getMulti: () => ({
                                sort: () => ({
                                    project: () => ({
                                        skip: () => ({
                                            limit: () => ({
                                                toArray: async () => rdocs.map((r) => ({ ...r })),
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                        },
                    };
                }
                if (request === '../model/user') {
                    return { __esModule: true, default: { getList: async () => ({ 7: { _id: 7, uname: 'u7' } }) } };
                }
                if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
                if (request === '../model/builtin') return { PERM: REAL_PERM, PRIV: REAL_PRIV, STATUS, STATUS_TEXTS: {} };
                if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                if (request === '../context') return { Context: class {} };
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                }
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {
                            domain = { _id: 'system' };
                            args: Record<string, unknown> = { domainId: 'system' };
                            disposed = false;
                            allDomain = true;
                            sent: unknown[] = [];
                            send(p: unknown) { this.sent.push(p); }
                            async renderHTML(_tpl: string, ctx: any) { return JSON.stringify(ctx.pdoc ?? null); }
                        },
                        Handler: class {
                            domain = { _id: 'system' };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, any>; template?: string } = {};
                            checkPerm() {}
                            checkPriv() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        param: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {
                            domain = { _id: 'system' };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, any>; template?: string } = {};
                            checkPerm() {}
                            checkPriv() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (request === '../lib/record-list-filter') {
                    return originalLoad.call(this, request, parent, isMain);
                }
                if (request === '../lib/homework-objective-verdict') {
                    return {
                        concealHomeworkObjectiveFromStudent: () => false,
                        concealObjectiveRecord: (r: unknown) => r,
                        loadHomeworkProblemKinds: async () => new Map(),
                    };
                }
                if (request === '../model/record-score-cancellation') {
                    return { getRecordScoreAction: async () => null, buildRecordScoreAction: () => null };
                }
                if (request === '../lib/rejudge-eligibility') {
                    return { filterRejudgeRecords: async (_d: string, rs: unknown[]) => ({ eligible: rs, skippedLockedLegacy: 0 }) };
                }
                if (request === '../lib/set-problem-access') {
                    return { currentSetProblemPids: async () => null, legacyProblemTitles: async () => ({}), projectCurrentSetTdoc: async (t: unknown) => t };
                }
                if (request === '../model/contest') {
                    return {
                        get: async () => null,
                        getStatus: async () => null,
                        getParticipationMode: () => 'individual',
                        canShowRecordForUser: async () => true,
                        canShowSelfRecordForUser: async () => true,
                        canShowScoreboardForUser: async () => true,
                        canFilterRecordStatus: async () => true,
                        applyProjectionBatch: async (_t: unknown, rs: unknown[]) => rs,
                    };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let mod: typeof import('../src/handler/record');
        try {
            delete require.cache[recordPath];
            mod = require(recordPath);
        } finally {
            Module._load = originalLoad;
            delete require.cache[recordPath];
        }

        class FakeUser {
            _id = 2;
            perm: bigint = PERM.PERM_ALL;
            scope: bigint = PERM.PERM_ALL;
            priv: number = PRIV.PRIV_ALL;
            _problemAclLoaded = true;
            _problemAclDomainId = 'system';
            _pidNamespaceAclLoaded = true;
            _pidNamespaceAclDomainId = 'system';
            hasPerm(...perms: bigint[]) { return perms.some((p) => (this.perm & this.scope & p) === p); }
            hasPriv(...privs: number[]) { return privs.some((p) => (this.priv & p) === p); }
            own() { return false; }
        }

        try {
            const handler = new (mod.RecordListHandler as any)();
            const actor = new FakeUser();
            handler.user = actor;
            await handler.get('system', 1, undefined, undefined, false, false, undefined, undefined, undefined, false, false, true);
            assert.equal(handler.response.body.pdictByDomain?.system?.['1001']?.title, '主域题目');
            assert.equal(handler.response.body.pdictByDomain?.cs101?.['1001']?.title, 'CS101 题目');
            assert.equal(handler.response.body.pdictByDomain?.bio202?.['1001']?.title, 'BIO202 题目');
            assert.equal(actor._problemAclDomainId, 'system');
            assert.equal(actor._pidNamespaceAclDomainId, 'system');
            assert.equal(passedUsers.includes(actor), false);

            passedUsers.length = 0;
            const conn = new (mod.RecordMainConnectionHandler as any)();
            const wsActor = new FakeUser();
            conn.user = wsActor;
            conn.readListPolicy = async (batch: unknown[]) => ({
                activeTdoc: null,
                eligible: batch,
                canViewSet: undefined,
                isSetConfigLive: false,
                project: false,
                afterDeadlineOpen: undefined,
                window: undefined,
                canSeeActiveRecords: true,
                canRejudge: true,
            });
            await conn.sendListBatch(rdocs);
            assert.deepEqual(
                conn.sent.map((item: { html: string }) => JSON.parse(item.html)?.title),
                ['主域题目', 'CS101 题目', 'BIO202 题目'],
            );
            assert.equal(wsActor._problemAclDomainId, 'system');
            assert.equal(wsActor._pidNamespaceAclDomainId, 'system');
            assert.equal(passedUsers.includes(wsActor), false);
        } finally {
            (global as any).Hydro.model = previousModel;
        }
    });
});
