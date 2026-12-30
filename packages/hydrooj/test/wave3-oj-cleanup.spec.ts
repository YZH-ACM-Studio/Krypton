import assert from 'node:assert/strict';
import { createRequire, type Module as NodeModule } from 'node:module';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM, PRIV } from '@hydrooj/common';
import { param, route } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { ObjectId } from 'mongodb';
import {
    NotFoundError,
    PermissionError,
    ValidationError,
} from '../src/error';
import {
    buildProblemContainerSelectionScope,
    DENY_ALL_PROBLEMS,
    type ProblemAccessScopeUser,
} from '../src/lib/problem-access-scope';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
};

const hydroHost = globalThis as unknown as {
    Hydro?: { model?: Record<string, unknown>; ui?: Record<string, unknown>; module?: Record<string, unknown> };
    app?: Record<string, unknown>;
};

function loadIsolated<T>(
    targetPath: string,
    stubs: Record<string, unknown>,
    clearPaths: string[] = [],
): T {
    const resolvedTarget = requireFromTest.resolve(targetPath);
    const toClear = [resolvedTarget, ...clearPaths.map((p) => requireFromTest.resolve(p))];
    const prevLoad = Module._load;
    const prevCache = new Map<string, NodeModule | undefined>();
    for (const p of toClear) {
        prevCache.set(p, requireFromTest.cache[p]);
        delete requireFromTest.cache[p];
    }
    Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
        if (parent?.filename && toClear.includes(parent.filename) && Object.hasOwn(stubs, request)) {
            return stubs[request];
        }
        return prevLoad.call(this, request, parent, isMain);
    };
    try {
        return requireFromTest(resolvedTarget) as T;
    } finally {
        Module._load = prevLoad;
        for (const [p, entry] of prevCache.entries()) {
            if (entry) requireFromTest.cache[p] = entry;
            else delete requireFromTest.cache[p];
        }
    }
}

function makeScopeUser(overrides: Partial<ProblemAccessScopeUser> = {}): ProblemAccessScopeUser {
    return {
        _id: 42,
        hasPerm: () => false,
        hasPriv: () => false,
        _problemAclLoaded: true,
        _pidNamespaceAclLoaded: true,
        _problemAclDomainId: 'system',
        _pidNamespaceAclDomainId: 'system',
        _ownsLegacyProblems: false,
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _aclFencedPids: new Set<number>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        ...overrides,
    };
}

describe('Wave 3 OJ cleanup', () => {
    describe('1. OVER-10 ProblemModel.get skips discarded schoolBank secondary query', () => {
        it('performs zero secondary schoolBank document.get and strips schoolBank when requestedSchoolBank is false, while preserving grantProblemSchoolBankView when requestedSchoolBank is true', async () => {
            const prevHydro = hydroHost.Hydro;
            const prevApp = hydroHost.app;
            const dbCollection = {
                find: () => ({ toArray: async () => [] }),
                findOne: async () => null,
            };
            hydroHost.Hydro = {
                model: {},
                ui: {},
                module: { hash: {} },
            };
            hydroHost.app = {
                get: (name: string) => (name === 'db' ? { collection: () => dbCollection } : undefined),
                on() {},
                parallel: async () => {},
            };

            const docGetCalls: Array<{ domainId: string; docType: number; pid: unknown; projection: unknown }> = [];
            const grantedViews: Array<{ domainId: string; docId: number; schoolBank: unknown }> = [];
            const sharedAt = new Date('2026-10-01T00:00:00.000Z');
            const storedProblem = {
                domainId: 'system',
                docType: 10,
                docId: 1001,
                pid: 'P1001',
                title: 'Hidden School Bank Problem',
                hidden: true,
                owner: 7,
                schoolBank: { sharedBy: 7, sharedAt },
            };

            const documentStub = {
                __esModule: true,
                TYPE_PROBLEM: 10,
                async get(domainId: string, docType: number, pid: unknown, projection?: unknown) {
                    docGetCalls.push({ domainId, docType, pid, projection });
                    return { ...storedProblem };
                },
                getMulti() {
                    return {
                        project() { return this; },
                        limit() { return this; },
                        toArray: async () => [{ ...storedProblem }],
                    };
                },
            };

            const realProblemAccessStub = {
                __esModule: true,
                PROBLEM_ACL_INTERNAL_FIELDS: new Set(['aclMutationRevision', 'aclMutationLocks', 'aclWriteClaim']),
                PROBLEM_SELF_CHECK_PRIVATE_FIELDS: new Set(['referenceSolution', 'authorSelfCheck']),
                openProblemSchoolBankViewScope: () => new Set<string>(),
                grantProblemSchoolBankView(_scope: Set<string>, domainId: string, pdoc: { docId: number; schoolBank?: unknown }) {
                    grantedViews.push({ domainId, docId: pdoc.docId, schoolBank: pdoc.schoolBank });
                },
            };

            try {
                const mod = loadIsolated<{ default: typeof import('../src/model/problem').default }>(
                    '../src/model/problem.ts',
                    {
                        './document': documentStub,
                        './domain': { __esModule: true, default: { get: async () => ({ _id: 'system', namespaces: {} }) } },
                        './problem-access': realProblemAccessStub,
                        '../service/db': { __esModule: true, default: { collection: () => dbCollection } },
                        '../service/bus': { __esModule: true, default: { on() {}, broadcast() {}, parallel: async () => {} } },
                        '../service/storage': { __esModule: true, default: {} },
                    },
                );
                const ProblemModel = mod.default;

                // requestedSchoolBank = false: only the single primary read, schoolBank stripped, zero grant calls.
                const withoutBank = await ProblemModel.get('system', 1001, ['docId', 'pid', 'title', 'hidden'] as never);
                assert.ok(withoutBank);
                assert.equal(docGetCalls.length, 1);
                assert.equal(Object.hasOwn(withoutBank, 'schoolBank'), false);
                assert.equal(grantedViews.length, 0);

                // requestedSchoolBank = true: single primary read, schoolBank kept, grantProblemSchoolBankView invoked once.
                docGetCalls.length = 0;
                const withBank = await ProblemModel.get('system', 1001, ['docId', 'pid', 'title', 'hidden', 'schoolBank'] as never);
                assert.ok(withBank);
                assert.equal(docGetCalls.length, 1);
                assert.deepEqual(withBank.schoolBank, { sharedBy: 7, sharedAt });
                assert.deepEqual(grantedViews, [{ domainId: 'system', docId: 1001, schoolBank: { sharedBy: 7, sharedAt } }]);
            } finally {
                hydroHost.Hydro = prevHydro;
                hydroHost.app = prevApp;
            }
        });
    });

    describe('2. OVER-10 ContextualCompletionService.ensureIndexes creates only contextualCompletionIdentity', () => {
        it('creates only the unique identity index and memoizes repeated ensureIndexes calls', async () => {
            const prevHydro = hydroHost.Hydro;
            hydroHost.Hydro = { model: {} };
            try {
                const mod = loadIsolated<typeof import('../src/model/contextual-completion')>(
                    '../src/model/contextual-completion.ts',
                    {
                        '../service/db': { __esModule: true, default: { collection: () => ({}) } },
                    },
                );
                const created: Array<{ key: Record<string, number>; options: Record<string, unknown> }> = [];
                const service = new mod.ContextualCompletionService({
                    completions: {
                        async createIndex(key: Record<string, number>, options: Record<string, unknown> = {}) {
                            created.push({ key, options });
                            return String(options.name || 'index');
                        },
                        find: (() => { throw new Error('unexpected find'); }) as never,
                        updateOne: (async () => { throw new Error('unexpected updateOne'); }) as never,
                        deleteMany: (async () => { throw new Error('unexpected deleteMany'); }) as never,
                    },
                });
                await service.ensureIndexes();
                await service.ensureIndexes();
                assert.deepEqual(created, [
                    {
                        key: { domainId: 1, uid: 1, containerKind: 1, containerId: 1, scopeKind: 1, scopeId: 1, pid: 1, revisionId: 1 },
                        options: { name: 'contextualCompletionIdentity', unique: true },
                    },
                ]);
            } finally {
                hydroHost.Hydro = prevHydro;
            }
        });
    });

    describe('3. OVER-15 teach-copy reuses DB-free problem-access-scope without booting service/db', () => {
        it('loads lib/problem-access-scope with global.app absent and preserves container selection semantics', () => {
            const prevApp = hydroHost.app;
            delete hydroHost.app;
            try {
                const scopeMod = loadIsolated<typeof import('../src/lib/problem-access-scope')>(
                    '../src/lib/problem-access-scope.ts',
                    {},
                );
                const teacher = makeScopeUser({
                    hasPerm: (...perms) => perms.some((p) => p === PERM.PERM_VIEW_PROBLEM_BANK || p === PERM.PERM_CREATE_PROBLEM),
                });
                assert.deepEqual(scopeMod.buildProblemContainerSelectionScope(teacher), buildProblemContainerSelectionScope(teacher));
                assert.deepEqual(
                    scopeMod.buildProblemContainerSelectionScope(makeScopeUser({ _problemAclLoaded: false })),
                    DENY_ALL_PROBLEMS,
                );
                assert.deepEqual(
                    scopeMod.buildProblemContainerSelectionScope(makeScopeUser({
                        hasPriv: (...privs) => privs.includes(PRIV.PRIV_EDIT_SYSTEM),
                        _aclFencedPids: new Set([103, 101]),
                    })),
                    { $and: [{ docId: { $nin: [101, 103] } }, { 'aclMutationLocks.uid': { $ne: 42 } }] },
                );
                // Contribution-only users can browse the bank but cannot hang contributed problems in containers.
                const contributorOnly = makeScopeUser({ _dataContributionPids: new Set([55]) });
                assert.deepEqual(scopeMod.buildProblemContainerSelectionScope(contributorOnly), DENY_ALL_PROBLEMS);
            } finally {
                hydroHost.app = prevApp;
            }
        });

        it('preserves teach-copy loadUsableDocIds filtering via the shared scope builder', async () => {
            const capturedQueries: Array<Record<string, unknown>> = [];
            const problemRows = [
                { docId: 101, hidden: false, owner: 7 },
                { docId: 102, hidden: true, owner: 7 },
                { docId: 103, hidden: true, owner: 7, schoolBank: { sharedBy: 7, sharedAt: new Date() } },
                { docId: 104, hidden: true, owner: 42 },
                { docId: 105, hidden: false, owner: 7, archivedAt: new Date() },
            ];
            const documentStub = {
                __esModule: true,
                TYPE_PROBLEM: 10,
                TYPE_CONTEST: 30,
                TYPE_TRAINING: 40,
                getMulti(_domainId: string, _docType: number, query: Record<string, unknown>) {
                    capturedQueries.push(query);
                    return {
                        async toArray() {
                            const queryText = JSON.stringify(query);
                            // Deny-all scope returns empty.
                            if (queryText.includes('"docId":{"$in":[]}')) return [];
                            // Simulate Mongo evaluation of teacher container selection + non-archived filter.
                            return problemRows.filter((row) => {
                                if (row.archivedAt) return false;
                                if (row.docId === 104) return true; // own legacy
                                if (row.hidden !== true) return true; // public
                                return Boolean(row.schoolBank?.sharedAt); // schoolBank shared
                            });
                        },
                    };
                },
            };

            const teachCopy = loadIsolated<typeof import('../src/lib/teach-copy')>(
                '../src/lib/teach-copy.ts',
                {
                    '../model/document': documentStub,
                    '../model/problem': { __esModule: true, default: {} },
                    '../model/training': { __esModule: true },
                    '../model/user': { __esModule: true, default: {} },
                    './teach-access': {
                        __esModule: true,
                        canCreateTeachType: () => true,
                        canManageTeachContainer: () => true,
                        loadTeachContainer: async () => null,
                    },
                },
            );

            const teacher = {
                ...makeScopeUser({
                    hasPerm: (...perms) => perms.some((p) => p === PERM.PERM_VIEW_PROBLEM_BANK || p === PERM.PERM_CREATE_PROBLEM),
                }),
                uname: 'teacher',
                timeZone: 'Asia/Shanghai',
                own: (doc: { owner: number }) => doc.owner === 42,
            };

            const usable = await teachCopy.loadUsableDocIds('system', teacher, [101, 102, 103, 104, 105]);
            assert.deepEqual([...usable].sort((a, b) => a - b), [101, 103, 104]);
            assert.deepEqual(capturedQueries[0], {
                $and: [
                    buildProblemContainerSelectionScope(teacher),
                    { docId: { $in: [101, 102, 103, 104, 105] } },
                    { archivedAt: { $exists: false } },
                ],
            });

            const unloaded = { ...teacher, _problemAclLoaded: false };
            const denied = await teachCopy.loadUsableDocIds('system', unloaded, [101, 103, 104]);
            assert.deepEqual([...denied], []);
            assert.deepEqual(capturedQueries[1], {
                $and: [
                    DENY_ALL_PROBLEMS,
                    { docId: { $in: [101, 103, 104] } },
                    { archivedAt: { $exists: false } },
                ],
            });
        });
    });

    describe('4. OVER-11 paper.ts avoids duplicate ensureExamModeAccess across _prepare/prepare -> get', () => {
        it('invokes ensureExamModeAccess once per request on ExamModeProblemDetailHandler, ExamModePrintHandler, and ExamModeProblemSubmitHandler while preserving direct get() fallback', async () => {
            const prevHydro = hydroHost.Hydro;
            const prevApp = hydroHost.app;
            const tid = new ObjectId('6500000000000000000000aa');
            let getStatusCalls = 0;
            let clientSessionCalls = 0;

            hydroHost.app = {
                get: (name: string) => (name === 'db' ? { collection: () => ({ findOne: async () => null }) } : undefined),
                on() {},
                parallel: async () => {},
            };

            const tdoc = {
                _id: tid,
                docId: tid,
                domainId: 'system',
                title: 'ACM Exam',
                rule: 'acm',
                owner: 2,
                pids: [1001],
                beginAt: new Date(Date.now() - 60_000),
                endAt: new Date(Date.now() + 60_000),
                allowPrint: true,
            };

            hydroHost.Hydro = {
                model: {
                    vigilguard: {
                        clientSessionKeyFromSession: (session: { sessionId: string }) => session.sessionId,
                        async currentClientSession() {
                            clientSessionCalls += 1;
                            return null;
                        },
                        async effectiveContestAccess() {
                            return { ok: true };
                        },
                    },
                },
                ui: {},
                module: { hash: {} },
            };

            class FakeBaseHandler {
                domain = { _id: 'system' };
                tdoc: Record<string, unknown> = tdoc;
                tsdoc: Record<string, unknown> | null = { attend: 1, startAt: new Date() };
                user = {
                    _id: 2,
                    uname: 'admin',
                    hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM || p === PRIV.PRIV_USER_PROFILE,
                    hasPerm: () => true,
                    own: () => true,
                };

                session: Record<string, unknown> = { sessionId: 'sess-key' };
                request: Record<string, unknown> = { params: { tid: tid.toHexString() }, query: {}, body: {}, method: 'get' };
                args: Record<string, unknown> = {};
                response: Record<string, unknown> = { body: { pdoc: { docId: 1001, content: 'hello' } }, template: '' };

                authoritativeDomainId() { return 'system'; }
                checkPriv() {}
                checkPerm() {}
                url(name: string, args?: { tid?: ObjectId }) { return `/${name}/${args?.tid?.toHexString() ?? ''}`; }
                async _prepare() { return Promise.resolve(); }
                async prepare() { return Promise.resolve(); }
                async get() { return Promise.resolve(); }
            }

            const routes = new Map<string, new () => FakeBaseHandler>();
            const root = resolve(__dirname, '..');
            const prevCache = new Map<string, NodeModule | undefined>();
            const stubEntries: Array<[string, unknown]> = [
                ['hydrooj', {
                    localizeErrorParameter: (e: unknown) => e,
                    localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    Context: class {},
                    Handler: FakeBaseHandler,
                    getProblemConfigErrorText: () => '',
                    NotFoundError,
                    OplogModel: { log: async () => {} },
                    PaperDraftModel: { getDraftsForUser: async () => [] },
                    param,
                    parseProblemConfigObject: () => ({}),
                    parseStructuredRegionSubmission: () => ({}),
                    PERM,
                    PermissionError,
                    PRIV,
                    problemFingerprint: () => 'fp',
                    ProblemModel: { get: async () => null },
                    questionKindMap: {},
                    route,
                    Types,
                    UserModel: { getListForRender: async () => ({}) },
                    validateCompiledStructuredConfig: () => {},
                    validateStructuredCodeJudgeConfig: () => {},
                    ValidationError,
                }],
                ['../service/server', {
                    Handler: FakeBaseHandler,
                    ConnectionHandler: FakeBaseHandler,
                    param,
                    route,
                    subscribe: () => () => {},
                    Types,
                }],
                ['../model/contest', {
                    get: async () => tdoc,
                    getMulti() {
                        const cursor = {
                            sort() { return cursor; },
                            limit() { return cursor; },
                            toArray: async () => [],
                        };
                        return cursor;
                    },
                    async getStatus() {
                        getStatusCalls += 1;
                        return { attend: 1, startAt: new Date() };
                    },
                    isNotStarted: () => false,
                    isDone: () => false,
                    isOngoing: () => true,
                    isClientRequired: () => false,
                    isClientFinished: () => false,
                    getParticipationMode: () => 'individual',
                    canShowScoreboardForUser: async () => true,
                    attend: async () => {},
                    setStatus: async () => {},
                }],
                ['../lib/course-exam-gate', {
                    assertCourseExamWatchGate: async () => {},
                }],
                ['../model/contest-participation', {
                    getParticipationMode: () => 'individual',
                    isTeamBatchFinalizationPending: () => false,
                }],
                ['../model/contest-team', {}],
                ['../model/contest-team-gate', {}],
                ['../model/contest-team-status', {}],
                ['../model/document', { TYPE_CONTEST: 30, TYPE_PROBLEM: 10 }],
                ['../model/discussion', {}],
                ['../model/record', {}],
                ['../model/problem', { default: { get: async () => null } }],
                ['../model/problem-set-access', {}],
                ['../model/set-round', {}],
                ['../model/user', { default: { getListForRender: async () => ({}) } }],
                ['../service/student-directory', { studentDirectory: () => ({ findStudentByUserId: async () => null }) }],
                ['../lib/container-visibility', { decideContainerVisibility: async () => {} }],
                ['./contest', {
                    bindContestWorkspacePaperBridge: () => {},
                    ContestDetailBaseHandler: FakeBaseHandler,
                    ContestFileDownloadHandler: FakeBaseHandler,
                    ContestPrintHandler: FakeBaseHandler,
                    ContestProblemListHandler: FakeBaseHandler,
                    ContestScoreboardHandler: FakeBaseHandler,
                    hideAssignRestrictedContest: async () => {},
                }],
                ['./discussion', { DiscussionDetailHandler: FakeBaseHandler }],
                ['./problem', { ProblemDetailHandler: FakeBaseHandler, ProblemSubmitHandler: FakeBaseHandler }],
                ['./record', { RecordDetailHandler: FakeBaseHandler, RecordListHandler: FakeBaseHandler }],
            ];

            const paperResolved = requireFromTest.resolve('../src/handler/paper.ts');
            prevCache.set(paperResolved, requireFromTest.cache[paperResolved]);
            delete requireFromTest.cache[paperResolved];

            const resolvedStubIds: string[] = [];
            for (const [id, exportsValue] of stubEntries) {
                const resolvedId = requireFromTest.resolve(id, {
                    paths: [resolve(root, 'src/handler'), resolve(root, 'src/model'), resolve(root, 'src/lib')],
                });
                prevCache.set(resolvedId, requireFromTest.cache[resolvedId]);
                resolvedStubIds.push(resolvedId);
                requireFromTest.cache[resolvedId] = {
                    id: resolvedId,
                    filename: resolvedId,
                    loaded: true,
                    exports: exportsValue,
                } as NodeModule;
            }

            try {
                const paperMod = requireFromTest(paperResolved) as {
                    apply: (ctx: {
                        Route: (name: string, _path: string, Cls: new () => FakeBaseHandler) => void;
                        Connection: (name: string, _path: string, Cls: new () => FakeBaseHandler) => void;
                        inject: (_deps: string[], fn: (c: { Route: (name: string, _path: string, Cls: new () => FakeBaseHandler) => void }) => void) => Promise<void>;
                    }) => Promise<void>;
                };
                const registerRoute = (name: string, _path: string, Cls: new () => FakeBaseHandler) => {
                    routes.set(name, Cls);
                };
                await paperMod.apply({
                    Route: registerRoute,
                    Connection: registerRoute,
                    async inject(_deps: string[], fn) {
                        fn({ Route: registerRoute });
                    },
                });

                // 1. ExamModeProblemDetailHandler: _prepare -> get calls ensureExamModeAccess once.
                const DetailCls = routes.get('exam_mode_problem_detail');
                assert.ok(DetailCls);
                const detail = new DetailCls();
                getStatusCalls = 0;
                clientSessionCalls = 0;
                await (detail as unknown as { _prepare: (d: string, p: number, t: ObjectId) => Promise<void> })._prepare('system', 1001, tid);
                await (detail as unknown as { get: (d: string, t: ObjectId) => Promise<void> }).get('system', tid);
                assert.equal(getStatusCalls, 1);
                assert.equal(clientSessionCalls, 1);
                assert.equal((detail.response.body as Record<string, unknown>).previewMode, true);

                // Direct get() without _prepare falls back cleanly and runs ensureExamModeAccess once.
                const detailDirect = new DetailCls();
                getStatusCalls = 0;
                clientSessionCalls = 0;
                await (detailDirect as unknown as { get: (d: string, t: ObjectId) => Promise<void> }).get('system', tid);
                assert.equal(getStatusCalls, 1);
                assert.equal(clientSessionCalls, 1);
                assert.equal((detailDirect.response.body as Record<string, unknown>).previewMode, true);

                // A replaced session must not reuse the previous page's access or selector state.
                const changed = new DetailCls();
                clientSessionCalls = 0;
                getStatusCalls = 0;
                await (changed as unknown as { _prepare: (d: string, p: number, t: ObjectId) => Promise<void> })._prepare('system', 1001, tid);
                changed.session = { sessionId: 'new-session' };
                await (changed as unknown as { get: (d: string, t: ObjectId) => Promise<void> }).get('system', tid);
                assert.equal(clientSessionCalls, 2);
                assert.equal(getStatusCalls, 2);
                assert.ok(!JSON.stringify(changed.response.body).includes('new-session'));

                // 2. ExamModePrintHandler: prepare -> get calls ensureExamModeAccess once.
                const PrintCls = routes.get('exam_mode_print');
                assert.ok(PrintCls);
                const printHandler = new PrintCls();
                getStatusCalls = 0;
                clientSessionCalls = 0;
                await (printHandler as unknown as { prepare: (a: { domainId?: string }, t: ObjectId) => Promise<void> }).prepare({ domainId: 'system' }, tid);
                await (printHandler as unknown as { get: () => Promise<void> }).get();
                assert.equal(getStatusCalls, 1);
                assert.equal(clientSessionCalls, 1);
                assert.equal((printHandler.response.body as Record<string, unknown>).previewMode, true);

                // 3. ExamModeProblemSubmitHandler: _prepare -> get calls ensureExamModeAccess once.
                const SubmitCls = routes.get('exam_mode_problem_submit');
                assert.ok(SubmitCls);
                const submitHandler = new SubmitCls();
                getStatusCalls = 0;
                clientSessionCalls = 0;
                await (submitHandler as unknown as { _prepare: (d: string, p: number, t: ObjectId) => Promise<void> })._prepare('system', 1001, tid);
                await (submitHandler as unknown as { get: () => Promise<void> }).get();
                assert.equal(getStatusCalls, 1);
                assert.equal(clientSessionCalls, 1);
                assert.equal((submitHandler.response.body as Record<string, unknown>).previewMode, true);
            } finally {
                for (const [id, prev] of prevCache.entries()) {
                    if (prev) requireFromTest.cache[id] = prev;
                    else delete requireFromTest.cache[id];
                }
                hydroHost.Hydro = prevHydro;
                hydroHost.app = prevApp;
            }
        });
    });
});
