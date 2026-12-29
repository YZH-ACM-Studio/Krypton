import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, type Module as NodeModule } from 'node:module';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig, NO_NETWORK_WAIT, PERM, PRIV, STATUS, type SetConfig } from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import {
    ContestClientFinishedError,
    ContestClientRequiredError,
    ContestNotFoundError,
    ManagedProblemMetadataConflictError,
    PermissionError,
    ValidationError,
} from '../src/error';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory } from '../src/service/student-directory';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const Module = requireFromTest('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

function makePublishedConfig(overrides?: Partial<SetConfig['settings']>): SetConfig {
    const draft = createDraftConfig('exam');
    return {
        ...draft,
        publication: 'published',
        settings: {
            ...draft.settings,
            ...overrides,
        },
    };
}

function makeStudentUser(uid = 101) {
    return {
        _id: uid,
        uname: `stu${uid}`,
        group: [],
        timeZone: 'UTC',
        own: () => false,
        hasPerm: (...perms: bigint[]) =>
            perms.includes(PERM.PERM_ATTEND_CONTEST)
            || perms.includes(PERM.PERM_ATTEND_HOMEWORK)
            || perms.includes(PERM.PERM_SUBMIT_PROBLEM)
            || perms.includes(PERM.PERM_VIEW_PROBLEM),
        hasPriv: () => false,
    };
}

function loadIsolated<T>(
    targetRelativePath: string,
    resolver: (request: string, parent: NodeModule | null | undefined) => unknown,
    extraUncachePaths: string[] = [],
): { mod: T; restore: () => void } {
    const targetPath = requireFromTest.resolve(targetRelativePath);
    const uncacheIds = [targetPath, ...extraUncachePaths.map((p) => requireFromTest.resolve(p))];
    const saved = new Map<string, NodeModule | undefined>();
    for (const id of uncacheIds) {
        saved.set(id, requireFromTest.cache[id]);
        delete requireFromTest.cache[id];
    }
    const prevHydro = global.Hydro;
    if (!global.Hydro?.module?.hash) {
        global.Hydro = {
            ...(global.Hydro ?? { model: {}, ui: {} }),
            model: global.Hydro?.model ?? {},
            module: { ...(global.Hydro?.module ?? {}), hash: {} },
            ui: global.Hydro?.ui ?? {},
        } as unknown as typeof global.Hydro;
    }
    const origLoad = Module._load;
    Module._load = function patched(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        const hit = resolver(request, parent);
        if (hit !== undefined) return hit;
        if (request === '../service/bus' || request === './bus') {
            return { __esModule: true, default: { on() {}, parallel() {}, broadcast() {}, emit() {} }, parallelAllSettled: async () => [] };
        }
        if (request === '../service/db' || request === './db') {
            return { __esModule: true, default: { collection: () => ({ find: () => ({ toArray: async () => [] }) }) } };
        }
        return origLoad.call(this, request, parent, isMain);
    };
    let mod: T;
    try {
        mod = requireFromTest(targetPath) as T;
    } finally {
        Module._load = origLoad;
    }
    const restore = () => {
        for (const [id, entry] of saved.entries()) {
            if (entry) requireFromTest.cache[id] = entry;
            else delete requireFromTest.cache[id];
        }
        global.Hydro = prevHydro;
    };
    return { mod, restore };
}

function withCachedStub<T>(moduleRelativePath: string, exportsObj: unknown, fn: () => Promise<T>): Promise<T> {
    const id = requireFromTest.resolve(moduleRelativePath);
    const prev = requireFromTest.cache[id];
    requireFromTest.cache[id] = { id, filename: id, loaded: true, exports: exportsObj } as NodeModule;
    return fn().finally(() => {
        if (prev) requireFromTest.cache[id] = prev;
        else delete requireFromTest.cache[id];
    });
}

describe('CORE-01: personal extension past endAt preserves post-view access and client_required gate', () => {
    it('assertSetParticipation allows reading answers during personal extension with allowPostContestView=false and enforces client_required + isClientFinished', async () => {
        const now = Date.now();
        const tid = new ObjectId();
        let activeExtended = true;
        let hasClientSession = true;
        let clientFinished = false;

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                vigilguard: {
                    clientSessionKeyFromSession: () => 'sess-key',
                    isValidClientSessionForContest: async () => hasClientSession,
                },
            },
        } as unknown as typeof global.Hydro;

        const { mod, restore } = loadIsolated<typeof import('../src/lib/set-participation-access')>(
            '../src/lib/set-participation-access.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/set-participation-access.ts')) return undefined;
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent() {},
                        getStatus: async () => ({ attend: 1, ...(clientFinished ? { clientFinishedAt: new Date(now - 1000) } : {}) }),
                        isClientRequired: (doc: Tdoc) => doc.entryMode === 'client_required',
                        isClientFinished: (st: { clientFinishedAt?: Date } | null) => Boolean(st?.clientFinishedAt),
                        studentRecordHitsContestScope: async () => true,
                    };
                }
                if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
                if (request === './container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === './set-permissions') {
                    return {
                        assertSetCapability: async () => undefined,
                        isSetManager: () => false,
                    };
                }
                if (request === './teach-permissions') {
                    return { isActiveTeachCollaboratorForContestDoc: async () => false };
                }
                if (request === '../model/exam-control') {
                    return { hasActiveExtendedRoundForUser: async () => activeExtended };
                }
                return undefined;
            },
        );

        try {
            const tdoc = {
                domainId: 'test',
                docId: tid,
                owner: 1,
                rule: 'contest',
                beginAt: new Date(now - 3_600_000),
                endAt: new Date(now - 600_000), // ended 10m ago
                allowPostContestView: false,
                entryMode: 'client_required',
                setConfig: makePublishedConfig(),
            } as unknown as Tdoc;
            const handler = {
                domain: { _id: 'test' },
                user: makeStudentUser(101),
                session: { sessionId: 'sess-key' },
            } as any;

            await withCachedStub('../src/model/exam-control.ts', {
                hasActiveExtendedRoundForUser: async () => activeExtended,
            }, async () => {
                // (1) Valid client session during personal extension with allowPostContestView=false:
                // GET /paper/:tid/round/answers calls assertSetParticipation(h, tdoc, false, false) — MUST NOT 404!
                const ok = await mod.assertSetParticipation(handler, tdoc, false, false);
                expect(ok.hasClient).to.equal(true);
                expect(ok.clientOnlyView).to.equal(false);

                // (2) Ordinary browser during personal extension with allowClientOnlyView=true (control-status / paper view):
                // clientOnlyView MUST be true so set-answer.ts blocks /control-status and hides problems!
                hasClientSession = false;
                const browserView = await mod.assertSetParticipation(handler, tdoc, false, true);
                expect(browserView.clientOnlyView).to.equal(true);

                // (3) Ordinary browser during personal extension with allowClientOnlyView=false (round/answers):
                // MUST throw PermissionError (client_required), NOT allow reading answers!
                await assert.rejects(
                    () => mod.assertSetParticipation(handler, tdoc, false, false),
                    (err: unknown) => err instanceof PermissionError,
                );

                // (4) Client finished during personal extension MUST throw ContestClientFinishedError!
                hasClientSession = true;
                clientFinished = true;
                await assert.rejects(
                    () => mod.assertSetParticipation(handler, tdoc, false, false),
                    (err: unknown) => err instanceof ContestClientFinishedError,
                );

                // (5) Once extension is no longer active, allowPostContestView=false returns 404 ContestNotFoundError!
                clientFinished = false;
                activeExtended = false;
                await assert.rejects(
                    () => mod.assertSetParticipation(handler, tdoc, false, false),
                    (err: unknown) => err instanceof ContestNotFoundError,
                );
            });
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });

    it('legacy PaperBaseHandler._prepare rejects write requests without client session even past endAt and PaperLayoutHandler hides paper during active extended round', async () => {
        const now = Date.now();
        const tid = new ObjectId();
        let activeExtended = true;
        let clientFinished = false;

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                vigilguard: {
                    clientSessionKeyFromSession: () => '',
                    isValidClientSessionForContest: async () => false,
                    currentClientSession: async () => null,
                    effectiveContestAccess: async () => ({ ok: false, reason: 'client_only' }),
                },
            },
        } as unknown as typeof global.Hydro;

        const tdoc: any = {
            domainId: 'test',
            docId: tid,
            owner: 1,
            rule: 'exam',
            beginAt: new Date(now - 3_600_000),
            endAt: new Date(now - 600_000),
            entryMode: 'client_required',
            pids: [1001],
            title: 'Legacy Exam',
        };
        const tsdoc: any = {
            attend: 1,
            startAt: new Date(now - 3_000_000),
            effectiveDeadlineAt: new Date(now + 1_200_000),
            get clientFinishedAt() {
                return clientFinished ? new Date(now - 1000) : undefined;
            },
        };

        class FakeHandler {
            domain: any = { _id: 'test' };
            user: any = makeStudentUser(101);
            request: any = { method: 'post', params: { tid: tid.toHexString() }, body: {}, query: {} };
            response: any = { body: {} };
            session: any = {};
            args: any = {};
            url = (name: string) => `/${name}`;
        }
        const noopDec = () => () => undefined;
        const routes = new Map<string, any>();

        const { mod, restore } = loadIsolated<typeof import('../src/handler/paper')>(
            '../src/handler/paper.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/paper.ts')) return undefined;
                if (request === 'hydrooj') {
                    return {
                        localizeErrorParameter: (e: Error) => e,
                        localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                        Context: class {},
                        Handler: FakeHandler,
                        getProblemConfigErrorText: () => null,
                        NotFoundError: class extends Error {},
                        OplogModel: { log: async () => undefined },
                        PaperDraftModel: { getMulti: async () => [], getDraftsForUser: async () => [] },
                        param: noopDec,
                        parseProblemConfigObject: (p: any) => p.config ?? {},
                        parseStructuredRegionSubmission: () => ({}),
                        PERM,
                        PermissionError,
                        PRIV,
                        problemFingerprint: () => 'fp',
                        ProblemModel: {
                            get: async (_d: string, pid: number) => ({ docId: pid, domainId: 'test', title: `P${pid}`, config: {} }),
                        },
                        questionKindMap: {},
                        route: noopDec,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                        UserModel: {},
                        validateCompiledStructuredConfig: () => undefined,
                        validateStructuredCodeJudgeConfig: () => undefined,
                        ValidationError,
                    };
                }
                if (request === '../service/server') return { ConnectionHandler: class {}, subscribe: noopDec };
                if (request === '../model/contest') {
                    return {
                        get: async () => tdoc,
                        getStatus: async () => tsdoc,
                        attend: async () => undefined,
                        requirePublishedForStudent() {},
                        isDone: (d: any) => d.endAt.getTime() <= Date.now(),
                        isOngoing: () => false,
                        isClientRequired: (d: any) => d.entryMode === 'client_required',
                        isClientFinished: (s: any) => Boolean(s?.clientFinishedAt),
                        canShowScoreboardForUser: async () => false,
                        getMultiClarification: async () => [],
                        getParticipationMode: () => 'individual',
                    };
                }
                if (request === '../lib/teach-access') return { isActiveTeachCollaboratorForContestDoc: async () => false };
                if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === '../lib/course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => true,
                        getPostContestPracticeState: () => ({ open: false, eligible: false }),
                        hasActiveExtendedRound: async () => activeExtended,
                        isPostContestPracticeRule: () => false,
                        resolveCanUsePostContestPractice: async () => false,
                        resolveContestAfterDeadline: async () => ({ open: false, bufferEndAt: new Date(now + 1_200_000), blockingCount: 1, latestBlockingDeadline: new Date(now + 1_200_000) }),
                        resolvePostContestPracticeState: async () => ({ open: false, eligible: false }),
                    };
                }
                if (request === '../lib/set-student-state') {
                    return {
                        attachExamControlToWorkspace: (w: any, c: any) => (c ? { ...w, examControl: c } : w),
                        loadSetStudentState: async () => null,
                        loadStudentExamControlProjection: async () => null,
                        parseOptionalExpectedControlVersion: () => undefined,
                        setWorkspaceState: () => ({}),
                    };
                }
                if (request === '../lib/issued-workspace') {
                    return { workspaceEdition: async (_t: any, _u: any, _s: any, _r: any, pids: number[]) => ({ pids, views: new Map() }) };
                }
                if (request === '../lib/set-workspace') {
                    return {
                        buildSetWorkspace: (input: any) => ({ locked: null, problems: input.problems, action: { canSubmit: false }, urls: {} }),
                        scoreWorkspaceProblems: async (_m: any, _d: any, _t: any, rows: any[]) => rows,
                    };
                }
                if (request === '../lib/set-workspace-response') return { setWorkspaceResponse: (_t: any, b: any) => b };
                if (request === '../lib/workspace-files') {
                    return { projectAndAbsolutizeStudentPdict: async (_h: any, pdict: any) => pdict };
                }
                if (request === '../lib/set-publication') {
                    return { setPracticeLink: async () => null, storedSetConfigOrNull: () => null };
                }
                if (request === './contest') {
                    return {
                        bindContestWorkspacePaperBridge: () => undefined,
                        buildWorkspaceUrls: () => ({}),
                        canManageWorkspaceContainer: () => false,
                        ContestFileDownloadHandler: class {},
                        ContestPrintHandler: class {},
                        ContestProblemListHandler: class {},
                        ContestScoreboardHandler: class {},
                        hideAssignRestrictedContest: async () => undefined,
                        workspaceJournal: () => new Map(),
                        workspaceMessages: () => ({ announcements: [], clarifications: [] }),
                        workspaceProblemInput: (pid: number, pdoc: any) => ({ pid, pdoc }),
                        workspaceTeamOf: () => null,
                    };
                }
                if (request === './discussion') return { DiscussionDetailHandler: class {} };
                if (request === './problem') return { ProblemDetailHandler: class {}, ProblemSubmitHandler: class {} };
                if (request === './record') return { RecordDetailHandler: class {}, RecordListHandler: class {} };
                if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } } };
                if (request === '../model/exam-control') return { recordExamParticipantEntry: async () => undefined };
                if (request === '../lib/user-group-attach') {
                    return {
                        parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
                        assertGroupsAttachable: async (_d: string, _a: unknown, ids: ObjectId[]) => ids,
                        describeGroupRefs: async () => [],
                        listAttachableGroups: async () => [],
                    };
                }
                if (request === '../lib/stats-group-scope') {
                    return { parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)) };
                }
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ findStudentByUserId: async () => null, findStudentsByUserIds: async () => ({}) }) };
                }
                if (request === '../model/contest-team-gate') {
                    return {
                        withContestTeamBoundary: (_d: any, _t: any, fn: () => any) => fn(),
                        withContestTeamReadBoundary: (_d: any, _t: any, fn: () => any) => fn(),
                    };
                }
                if (request === '../lib/set-participant-boundary') {
                    return {
                        participantKey: (uid: number) => `u:${uid}`,
                        withSetParticipantBoundary: (_d: any, _t: any, _k: any, fn: () => any) => fn(),
                    };
                }
                if (request === '../model/contest-team'
                    || request === '../model/set-round'
                    || request === '../lib/set-participation-access' || request === '../lib/legacy-paper-start'
                    || request === '../lib/set-problem-fact'
                    || request === '../lib/contest-problem-status' || request === '../lib/exam-mode-record'
                    || request === '../lib/exam-load') {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            await mod.apply({
                Route: (name: string, _p: string, Cls: any) => routes.set(name, Cls),
                Connection: () => undefined,
                inject: async (_deps: string[], cb: any) => cb({ Route: () => undefined }),
            } as any);

            // (1) POST /paper/:tid/draft without client session past endAt MUST throw PermissionError!
            const DraftUpsert = routes.get('paper_draft_upsert');
            const postHandler = new DraftUpsert();
            postHandler.request.method = 'post';
            await assert.rejects(
                () => postHandler._prepare('test', tid),
                (err: unknown) => err instanceof PermissionError,
            );

            // (2) GET /paper/:tid without client session during active extended round:
            // clientOnlyView=true AND get() MUST NOT expose problems!
            const PaperLayout = routes.get('paper_layout');
            const getHandler = new PaperLayout();
            getHandler.request.method = 'get';
            await getHandler._prepare('test', tid);
            expect(getHandler.clientOnlyView).to.equal(true);
            await getHandler.get();
            expect(Object.keys(getHandler.response.body.workspaceProblems || {})).to.deep.equal([]);

            // (3) Client finished during active extended round MUST throw ContestClientFinishedError!
            clientFinished = true;
            const finHandler = new PaperLayout();
            finHandler.request.method = 'get';
            await assert.rejects(
                () => finHandler._prepare('test', tid),
                (err: unknown) => err instanceof ContestClientFinishedError,
            );

            // (4) After extension ends, ordinary browser GET /paper/:tid CAN view paper!
            clientFinished = false;
            activeExtended = false;
            const postEndHandler = new PaperLayout();
            postEndHandler.request.method = 'get';
            await postEndHandler._prepare('test', tid);
            await postEndHandler.get();
            expect(Object.keys(postEndHandler.response.body.workspaceProblems || {})).to.deep.equal(['1001']);
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });

    it('ContestDetailBaseHandler.prepare keeps client_required and isClientFinished active past endAt during personal extension', async () => {
        const now = Date.now();
        const tid = new ObjectId();
        let activeExtended = true;
        let clientFinished = false;

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                vigilguard: {
                    clientSessionKeyFromSession: () => '',
                    effectiveContestAccess: async () => ({ ok: false, reason: 'client_only' }),
                },
            },
        } as unknown as typeof global.Hydro;

        const tdoc: any = {
            domainId: 'test',
            docId: tid,
            owner: 1,
            rule: 'acm',
            beginAt: new Date(now - 3_600_000),
            endAt: new Date(now - 600_000),
            entryMode: 'client_required',
            pids: [1001],
        };
        const tsdoc: any = {
            attend: 1,
            get clientFinishedAt() {
                return clientFinished ? new Date(now - 1000) : undefined;
            },
        };

        class FakeHandler {
            domain: any = { _id: 'test' };
            user: any = makeStudentUser(101);
            request: any = { method: 'post', params: { tid: tid.toHexString() } };
            response: any = { body: {} };
            session: any = {};
            args: any = {};
            checkPerm() {}
        }
        const noopDec = () => () => undefined;

        const { mod, restore } = loadIsolated<typeof import('../src/handler/contest')>(
            '../src/handler/contest.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/contest.ts')) return undefined;
                if (request === '../context') return { Context: class {}, Service: class {} };
                if (request === '../service/server') {
                    return {
                        Handler: FakeHandler,
                        ConnectionHandler: class {},
                        param: noopDec,
                        post: noopDec,
                        query: noopDec,
                        route: noopDec,
                        subscribe: noopDec,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/contest') {
                    return {
                        get: async () => tdoc,
                        getStatus: async () => tsdoc,
                        requirePublishedForStudent() {},
                        isDone: (d: any) => d.endAt.getTime() <= Date.now(),
                        isClientRequired: (d: any) => d.entryMode === 'client_required',
                        isClientFinished: (s: any) => Boolean(s?.clientFinishedAt),
                        getParticipationMode: () => 'individual',
                        parentSchoolIdsFromUser: () => [],
                        contestVisibleByStaffSchoolScope: async () => false,
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canView: false }),
                        canDeleteTeachContainer: () => false,
                        canManageTeachContainer: () => false,
                        isActiveTeachCollaboratorForContestDoc: async () => false,
                        teachTypeForContestDoc: () => 'contest',
                    };
                }
                if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === '../lib/course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => true,
                        contestMembershipUsesContainerFace: () => true,
                        getPostContestPracticeState: () => ({ open: false, eligible: false }),
                        hasActiveExtendedRound: async () => activeExtended,
                        resolveCanUsePostContestPractice: async () => false,
                        resolveContestAfterDeadline: async () => ({ open: false, bufferEndAt: new Date(now + 600_000) }),
                    };
                }
                if (request === '../lib/set-publication') return { storedSetConfigOrNull: () => null };
                if (request === '../model/user') return { __esModule: true, default: {} };
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            // Non-clientOnlyView handler (like ProblemSubmitHandler) during personal extension past endAt:
            // MUST throw ContestClientRequiredError!
            const h1 = new (mod.ContestDetailBaseHandler as any)();
            await assert.rejects(
                () => h1.__prepare('test', tid),
                (err: unknown) => err instanceof ContestClientRequiredError,
            );

            // Client finished during personal extension MUST throw ContestClientFinishedError!
            clientFinished = true;
            const h2 = new (mod.ContestDetailBaseHandler as any)();
            await assert.rejects(
                () => h2.__prepare('test', tid),
                (err: unknown) => err instanceof ContestClientFinishedError,
            );

            // Once extension expires, client_required gate lifts cleanly!
            clientFinished = false;
            activeExtended = false;
            const h3 = new (mod.ContestDetailBaseHandler as any)();
            await h3.__prepare('test', tid);
            expect(h3.clientOnlyView).to.equal(false);
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });
});

describe('CORE-04: legacy exam isOngoing/isDone honors examPaperPersonalEnd and ProblemSubmitHandler checks active extended round', () => {
    it('contest.isOngoing and contest.isDone use examPaperPersonalEnd for rule=exam with tsdoc', () => {
        const now = Date.now();
        const { mod, restore } = loadIsolated<typeof import('../src/model/contest')>(
            '../src/model/contest.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/contest.ts')) return undefined;
                if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
                if (request === '../service/bus') return { __esModule: true, default: { on() {}, parallel() {} }, parallelAllSettled: async () => [] };
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === './document' || request === './message' || request === './oplog'
                    || request === './problem' || request === './record' || request === './user'
                    || request === './contest-team-status' || request === './contest-team-gate'
                    || request === './contest-participation') {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );
        try {
            const tdoc = {
                domainId: 'test',
                docId: new ObjectId(),
                rule: 'exam',
                beginAt: new Date(now - 70 * 60_000),
                endAt: new Date(now + 170 * 60_000), // 4h window
                duration: 1, // 1h personal limit -> base D0 = now - 10m
            } as unknown as Tdoc;
            const extendedTsdoc = {
                attend: 1,
                startAt: new Date(now - 70 * 60_000),
                effectiveDeadlineAt: new Date(now + 20 * 60_000), // extended 30m -> now + 20m (< endAt)
            };
            const unextendedTsdoc = {
                attend: 1,
                startAt: new Date(now - 70 * 60_000),
            };

            expect(mod.isOngoing(tdoc, extendedTsdoc)).to.equal(true);
            expect(mod.isDone(tdoc, extendedTsdoc)).to.equal(false);
            expect(mod.isOngoing(tdoc, unextendedTsdoc)).to.equal(false);
            expect(mod.isDone(tdoc, unextendedTsdoc)).to.equal(true);

            // Extension past global endAt also stays ongoing for the extended student
            const endedExam = {
                ...tdoc,
                endAt: new Date(now - 10 * 60_000),
                duration: undefined,
            } as unknown as Tdoc;
            expect(mod.isDone(endedExam)).to.equal(true);
            expect(mod.isOngoing(endedExam, extendedTsdoc)).to.equal(true);
            expect(mod.isDone(endedExam, extendedTsdoc)).to.equal(false);
        } finally {
            restore();
        }
    });

    it('ProblemSubmitHandler.prepare checks hasActiveExtendedRoundForUser when !contest.isOngoing(tdoc, tsdoc) even before global endAt', async () => {
        const now = Date.now();
        const tid = new ObjectId();
        let extendedCheckCalls = 0;

        class FakeContestBase {
            domain: any = { _id: 'test' };
            user: any = makeStudentUser(101);
            request: any = { body: {}, query: {} };
            response: any = { body: {} };
            session: any = {};
            args: any = {};
            tdoc: any;
            tsdoc: any;
            pdoc: any;
            canSubmitLoadedProblem = true;
            staffSchoolContestView = false;
            virtualAttempt = null;
        }
        const noopDec = () => () => undefined;

        const { mod, restore } = loadIsolated<typeof import('../src/handler/problem')>(
            '../src/handler/problem.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/problem.ts')) return undefined;
                if (request === '../service/server') {
                    return {
                        Handler: FakeContestBase,
                        param: noopDec,
                        post: noopDec,
                        Query: noopDec,
                        query: noopDec,
                        route: noopDec,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: FakeContestBase,
                        canBrowseAssignRestrictedContests: () => false,
                    };
                }
                if (request === '../model/contest') {
                    return {
                        isDone: (d: any, s?: any) => (s ? true : d.endAt.getTime() <= Date.now()),
                        isOngoing: () => false,
                        isNotStarted: () => false,
                        homeworkStartRequired: () => false,
                    };
                }
                if (request === '../model/exam-control') {
                    return {
                        resolveContestAfterDeadlineState: async () => ({ open: false, bufferEndAt: new Date(now + 60_000), latestBlockingDeadline: null }),
                        hasActiveExtendedRoundForUser: async () => {
                            extendedCheckCalls += 1;
                            return true;
                        },
                    };
                }
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestPractice: () => false,
                        allowsPostContestSubmit: () => false,
                        allowsPostContestView: () => false,
                        canUsePostContestPractice: () => false,
                        getContestSubmissionScope: (_t: any, _s: any, id: any) => ({ postContestPractice: false, recordContestId: id }),
                    };
                }
                if (request === '../model/problem' || request === '../model/record' || request === '../model/user'
                    || request === '../model/system' || request === '../model/setting' || request === '../model/storage'
                    || request === '../model/solution' || request === '../model/token' || request === '../model/training'
                    || request === '../model/discussion' || request === '../model/domain' || request === '../model/document'
                    || request === '../model/oplog' || request === '../model/contest-team' || request === '../model/contest-team-gate'
                    || request === '../model/set-round' || request === '../model/virtual-contest' || request === '../model/manual-grade'
                    || request === '../model/practice-integrity' || request === '../model/practice-integrity-access'
                    || request === '../model/problem-access' || request === '../model/problem-lifecycle'
                    || request === '../model/problem-pid-namespace' || request === '../model/problem-source-template'
                    || request === '../model/managed-problem-authoring' || request === '../model/virtual-attribution'
                    || request === './problem-reference' || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    if (request === '../lib/set-student-state') {
                        return {
                            parseOptionalExpectedControlVersion: () => undefined,
                            legacyFormalEndAt: (d: Tdoc) => d.endAt,
                        };
                    }
                    if (request === '../model/record') {
                        return { __esModule: true, default: { STAT_QUERY: { time: 1 } } };
                    }
                    if (request === '../model/problem') {
                        return { __esModule: true, default: { STAT_QUERY: {} }, ProblemModel: { STAT_QUERY: {} } };
                    }
                    if (request === '../model/builtin' || request === '../lib/problem-tag-canonical') return undefined;
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            const h = new (mod.ProblemSubmitHandler as any)();
            h.canSubmitLoadedProblem = true;
            h.staffSchoolContestView = false;
            h.virtualAttempt = null;
            h.tdoc = {
                domainId: 'test',
                docId: tid,
                owner: 1,
                rule: 'exam',
                beginAt: new Date(now - 70 * 60_000),
                endAt: new Date(now + 170 * 60_000),
                duration: 1,
                pids: [1001],
            };
            h.tsdoc = {
                attend: 1,
                startAt: new Date(now - 70 * 60_000),
                effectiveDeadlineAt: new Date(now + 20 * 60_000),
            };
            h.pdoc = { domainId: 'test', docId: 1001, config: { type: 'default', langs: ['cpp'] } };
            h.assertContestSubmissionContext = async () => undefined;

            await withCachedStub('../src/model/exam-control.ts', {
                resolveContestAfterDeadlineState: async () => ({ open: false, bufferEndAt: new Date(now + 60_000), latestBlockingDeadline: null }),
                hasActiveExtendedRoundForUser: async () => {
                    extendedCheckCalls += 1;
                    return true;
                },
            }, async () => {
                await h.prepare('test', tid);
            });
            expect(extendedCheckCalls).to.equal(1);
        } finally {
            restore();
        }
    });
});

describe('CORE-05: HomeworkEditHandler.postUpdate latches feedback before and after contest.edit', () => {
    it('invokes latchContestFeedbackBeforeSettingsChange before contest.edit and latchContestFeedbackAfterSettingsChange after', async () => {
        const tid = new ObjectId();
        const groupId = new ObjectId();
        const events: string[] = [];
        const existingHomework: any = {
            domainId: 'test',
            docId: tid,
            owner: 1,
            rule: 'homework',
            title: 'HW1',
            content: '',
            beginAt: new Date('2026-06-01T00:00:00.000Z'),
            endAt: new Date('2026-06-01T02:00:00.000Z'),
            pids: [1001],
            setConfig: makePublishedConfig(),
        };
        const savedHomework = { ...existingHomework, endAt: new Date('2026-06-01T04:00:00.000Z') };

        class FakeHandler {
            domain: any = { _id: 'test' };
            user: any = { _id: 1, timeZone: 'UTC', own: () => true, hasPerm: () => true, hasPriv: () => true };
            request: any = { body: {}, query: {} };
            response: any = {};
            url = () => '/hw';
        }
        const noopDec = () => () => undefined;
        const routes = new Map<string, any>();

        const { mod, restore } = loadIsolated<typeof import('../src/handler/homework')>(
            '../src/handler/homework.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/homework.ts')) return undefined;
                if (request === '../service/server') {
                    return {
                        Handler: FakeHandler,
                        param: noopDec,
                        post: noopDec,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/contest') {
                    return {
                        get: async () => existingHomework,
                        edit: async () => {
                            events.push('contest.edit');
                            return savedHomework;
                        },
                        recalcStatus: async () => undefined,
                    };
                }
                if (request === '../model/exam-control') {
                    return {
                        latchContestFeedbackBeforeSettingsChange: async () => {
                            events.push('latch.before');
                        },
                        latchContestFeedbackAfterSettingsChange: async () => {
                            events.push('latch.after');
                        },
                    };
                }
                if (request === '../lib/contest-edit-boundary') {
                    return { withContestEditBoundary: async (_d: any, _t: any, work: () => any) => work() };
                }
                if (request === '../model/contest-team-gate') {
                    return { withContestTeamBoundary: async (_d: any, _t: any, work: () => any) => work() };
                }
                if (request === '../model/problem') {
                    return { __esModule: true, default: { assertProblemAclDomain() {} } };
                }
                if (request === '../model/problem-access') {
                    return { assertProblemBankSelection: async () => undefined };
                }
                if (request === '../lib/container-problem-kinds') {
                    return { assertHomeworkProblemKinds: async () => undefined };
                }
                if (request === '../lib/set-basic-edit') {
                    return { assertSetBasicEdit: async () => undefined };
                }
                if (request === '../lib/set-publication') {
                    return { storedSetConfigOrNull: (d: any) => d?.setConfig ?? null, setPracticeLink: async () => null };
                }
                if (request === '../lib/user-group-attach') {
                    return {
                        parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
                        assertGroupsAttachable: async (_d: string, _a: unknown, ids: ObjectId[]) => ids,
                        describeGroupRefs: async () => [],
                        listAttachableGroups: async () => [],
                    };
                }
                if (request === '../lib/stats-group-scope') {
                    return { parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)) };
                }
                if (request === '../service/student-directory') {
                    return {
                        studentDirectory: () => ({
                            listUserGroups: async () => [{ _id: groupId, name: 'G1', archivedAt: null }],
                        }),
                    };
                }
                if (request === '../model/homework-access') {
                    return {
                        assertHomeworkManageOrHide: async () => undefined,
                        assertCanEditHomework: () => undefined,
                        canEditHomework: () => true,
                        canDeleteHomework: () => true,
                        canCreateHomework: () => true,
                        parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
                        storedParticipantGroupIds: () => [groupId],
                        assertHomeworkParticipantGroupsAllowed: async () => ({ participantScopeMode: 'groups', participantGroupIds: [groupId] }),
                    };
                }
                if (request === '../lib/set-student-state') {
                    return {
                        attachExamControlToWorkspace: (w: any) => w,
                        loadSetStudentState: async () => null,
                        loadStudentExamControlProjection: async () => null,
                        parseOptionalExpectedControlVersion: () => undefined,
                        setWorkspaceState: () => ({}),
                    };
                }
                if (request === './contest') {
                    return { ContestCodeHandler: class {}, ContestFileDownloadHandler: class {}, ContestScoreboardHandler: class {} };
                }
                if (request === '../model/document') {
                    return { TYPE_CONTEST: 30, coll: { findOneAndUpdate: async () => ({}) } };
                }
                if (request === '../model/builtin' || request === '../lib/problem-tag-canonical') return undefined;
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            await mod.apply({
                Route: (name: string, _p: string, Cls: any) => routes.set(name, Cls),
                inject: async (_d: string[], cb: any) => cb({ Route: () => undefined }),
            } as any);
            const EditCls = routes.get('homework_edit');
            const h = new EditCls();
            await withCachedStub('../src/model/exam-control.ts', {
                latchContestFeedbackBeforeSettingsChange: async () => {
                    events.push('latch.before');
                },
                latchContestFeedbackAfterSettingsChange: async () => {
                    events.push('latch.after');
                },
            }, async () => {
                await h.postUpdate(
                    'test',
                    tid,
                    '2026-06-01',
                    '00:00',
                    '2026-06-01',
                    '04:00',
                    0,
                    {},
                    'HW1',
                    '',
                    '1001',
                    false,
                    [],
                    undefined,
                    [],
                    'groups',
                    [groupId.toHexString()],
                    undefined,
                    0,
                    undefined,
                    undefined,
                    undefined,
                    false,
                    '2026-06-01',
                    '04:00',
                );
            });
            expect(events).to.deep.equal(['latch.before', 'contest.edit', 'latch.after']);
        } finally {
            restore();
        }
    });
});

describe('CORE-10 & CORE-11: teach-participants single status query, minimal projections, and computeEffectiveNetworkWait', () => {
    it('reuses one document.status query on legacy problem drilldown, omits full journal when not filtering by problem, projects contest.rounds, and applies computeEffectiveNetworkWait', async () => {
        const now = new Date('2026-06-01T12:05:00.000Z');
        const tidLegacy = new ObjectId();
        const tidConfigured = new ObjectId();
        const statusCalls: Array<{ query: Record<string, unknown>; projection: unknown }> = [];
        const roundProjections: unknown[] = [];

        const legacyDoc: any = {
            domainId: 'test',
            docId: tidLegacy,
            owner: 1,
            rule: 'acm',
            beginAt: new Date('2026-06-01T10:00:00.000Z'),
            endAt: new Date('2026-06-01T12:00:00.000Z'),
            pids: [1001],
        };
        const legacyExamDoc: any = {
            ...legacyDoc,
            rule: 'exam',
            endAt: new Date('2026-06-01T12:00:00.000Z'),
        };
        const configuredDoc: any = {
            domainId: 'test',
            docId: tidConfigured,
            owner: 1,
            rule: 'contest',
            beginAt: new Date('2026-06-01T10:00:00.000Z'),
            endAt: new Date('2026-06-01T12:00:00.000Z'),
            pids: [1001],
            setConfig: makePublishedConfig(),
        };
        let activeDoc: any = legacyDoc;

        const statusRows = [
            {
                uid: 101,
                attend: 1,
                startAt: new Date('2026-06-01T10:00:00.000Z'),
                journal: [{ rid: new ObjectId(), pid: 1001, status: STATUS.STATUS_ACCEPTED, score: 100 }],
            },
        ];
        const roundRows = [
            {
                _id: new ObjectId(),
                domainId: 'test',
                tid: tidConfigured,
                participantKey: 'u:101',
                roundNo: 1,
                state: 'open',
                startedAt: new Date('2026-06-01T10:00:00.000Z'),
                baseDeadlineAt: new Date('2026-06-01T12:00:00.000Z'),
                effectiveDeadlineAt: new Date('2026-06-01T12:30:00.000Z'),
            },
            {
                _id: new ObjectId(),
                domainId: 'test',
                tid: tidConfigured,
                participantKey: 'u:102',
                roundNo: 1,
                state: 'open',
                startedAt: new Date('2026-06-01T10:00:00.000Z'),
                baseDeadlineAt: new Date('2026-06-01T12:00:00.000Z'),
                effectiveDeadlineAt: new Date('2026-06-01T12:00:00.000Z'),
            },
        ];

        const examCtrlIso = loadIsolated<typeof import('../src/model/exam-control')>(
            '../src/model/exam-control.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/exam-control.ts')) return undefined;
                if (request === './teach-collaborator' || request === './set-round' || request === './contest'
                    || request === './contest-participation' || request === './document' || request === './exam-network-execution') {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );
        const { computeEffectiveNetworkWait } = examCtrlIso.mod;

        const { mod, restore } = loadIsolated<typeof import('../src/lib/teach-participants')>(
            '../src/lib/teach-participants.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/lib/teach-participants.ts')) return undefined;
                if (request === './teach-access') {
                    return {
                        assertTeachView: async () => ({
                            doc: activeDoc,
                            access: { canViewGrades: true, canViewRoster: true, canManageExamAnswers: true, canEditContent: true },
                        }),
                        assertTeachCapability: async () => activeDoc,
                    };
                }
                if (request === '../model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        TYPE_TRAINING: 40,
                        getMultiStatus: (_d: string, _t: number, query: Record<string, unknown>) => {
                            const call = { query, projection: null as unknown };
                            statusCalls.push(call);
                            const cursor = {
                                project(proj: unknown) {
                                    call.projection = proj;
                                    return cursor;
                                },
                                toArray: async () => statusRows,
                            };
                            return cursor;
                        },
                    };
                }
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => ({
                                find: () => {
                                    let proj: unknown = null;
                                    const cursor = {
                                        project(p: unknown) {
                                            proj = p;
                                            return cursor;
                                        },
                                        toArray: async () => {
                                            if (name === 'contest.rounds') roundProjections.push(proj);
                                            return roundRows;
                                        },
                                    };
                                    return cursor;
                                },
                            }),
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            defaultUser: { uname: 'unknown' },
                            getMulti: () => ({ toArray: async () => [{ _id: 101, uname: 's101' }, { _id: 102, uname: 's102' }] }),
                        },
                        collV: null,
                    };
                }
                if (request === '../model/exam-control') {
                    return { computeEffectiveNetworkWait };
                }
                return undefined;
            },
        );

        const directory = new InMemoryStudentDirectory({
            students: [
                studentRecord({ domainId: 'test', boundUserId: 101, studentId: 'S101', realName: 'Alice' }),
                studentRecord({ domainId: 'test', boundUserId: 102, studentId: 'S102', realName: 'Bob' }),
            ],
        });
        const actor = { _id: 1, own: () => true, hasPerm: () => true, hasPriv: () => true };

        try {
            await withCachedStub('../src/model/exam-control.ts', { computeEffectiveNetworkWait }, () =>
                withCachedStub('../src/service/db.ts', {
                    __esModule: true,
                    default: {
                        collection: (name: string) => ({
                            find: () => {
                                let proj: unknown = null;
                                const cursor = {
                                    project(p: unknown) {
                                        proj = p;
                                        return cursor;
                                    },
                                    toArray: async () => {
                                        if (name === 'contest.rounds') roundProjections.push(proj);
                                        return roundRows;
                                    },
                                };
                                return cursor;
                            },
                        }),
                    },
                }, () => withStudentDirectory(directory, async () => {
                // (1) Legacy ACM problem drilldown: single document.status query!
                activeDoc = legacyDoc;
                statusCalls.length = 0;
                const drill = await mod.loadTeachExamRoster(
                    'test',
                    actor,
                    'acm',
                    tidLegacy,
                    { pid: 1001, problemStatus: 'accepted' },
                    {
                        now,
                        resolvePublishedSeatRoster: async () => ({ status: 'none' } as any),
                        listParticipantControls: async () => new Map(),
                    },
                );
                expect(statusCalls).to.have.lengthOf(1);
                expect(drill.items.map((i) => i.uid)).to.deep.equal([101]);

                // (2) Legacy ACM non-drilldown: must NOT pull full `journal: 1`!
                statusCalls.length = 0;
                await mod.loadTeachExamRoster(
                    'test',
                    actor,
                    'acm',
                    tidLegacy,
                    {},
                    {
                        now,
                        resolvePublishedSeatRoster: async () => ({ status: 'none' } as any),
                        listParticipantControls: async () => new Map(),
                    },
                );
                expect(statusCalls).to.have.lengthOf(1);
                expect((statusCalls[0].projection as Record<string, unknown>)?.journal).to.not.equal(1);

                // (3) Legacy exam non-drilldown: omits `journal` completely!
                activeDoc = legacyExamDoc;
                statusCalls.length = 0;
                await mod.loadTeachExamRoster(
                    'test',
                    actor,
                    'exam',
                    tidLegacy,
                    {},
                    {
                        now,
                        resolvePublishedSeatRoster: async () => ({ status: 'none' } as any),
                        listParticipantControls: async () => new Map(),
                    },
                );
                expect(statusCalls).to.have.lengthOf(1);
                expect((statusCalls[0].projection as Record<string, unknown>)).to.not.have.property('journal');

                // (4) Configured set: loadContestRoundsDefault projects minimal fields,
                // AND CORE-11 projects effective networkWait via computeEffectiveNetworkWait!
                activeDoc = configuredDoc;
                roundProjections.length = 0;
                const controls = new Map<number, any>([
                    [101, {
                        firstEnteredAt: new Date('2026-06-01T10:00:00.000Z'),
                        paused: false,
                        pausedAt: null,
                        pausedBy: null,
                        controlVersion: 2,
                        // Stored waiting=false at 11:50 (< 12:00 confirmedLockUntil),
                        // but at now=12:05 with effectiveDeadline=12:30, student IS waiting!
                        networkWait: { ...NO_NETWORK_WAIT, waiting: false, confirmedLockUntil: new Date('2026-06-01T12:00:00.000Z') },
                        networkWindow: {
                            endpointId: 'm1',
                            confirmedLockUntil: new Date('2026-06-01T12:00:00.000Z'),
                            desiredHardEndAt: new Date('2026-06-01T12:30:00.000Z'),
                            clientConfirmed: true,
                            executionStatus: 'applied',
                        },
                        roundFeedbackFacts: {},
                    }],
                    [102, {
                        firstEnteredAt: new Date('2026-06-01T10:00:00.000Z'),
                        paused: false,
                        pausedAt: null,
                        pausedBy: null,
                        controlVersion: 1,
                        // Stored waiting=true, but at now=12:05 >= effectiveDeadline=12:00, wait MUST clear!
                        networkWait: { waiting: true, reason: 'extend_lock_expired_pending', obscurePaper: true, confirmedLockUntil: null },
                        roundFeedbackFacts: {},
                    }],
                ]);
                const roster = await mod.loadTeachExamRoster(
                    'test',
                    actor,
                    'exam',
                    tidConfigured,
                    {},
                    {
                        now,
                        resolvePublishedSeatRoster: async () => ({ status: 'none' } as any),
                        listParticipantControls: async () => controls,
                    },
                );
                expect(roundProjections).to.have.lengthOf(1);
                expect(roundProjections[0]).to.be.an('object');
                expect(roundProjections[0]).to.not.have.property('detail');
                expect(roundProjections[0]).to.not.have.property('paperPids');
                expect(roundProjections[0]).to.not.have.property('issuedStatements');

                const item101 = roster.items.find((i) => i.uid === 101)!;
                expect(item101.networkWait.waiting).to.equal(true);
                expect(item101.networkWait.reason).to.equal('extend_lock_expired_pending');
                expect(item101.networkWait.obscurePaper).to.equal(true);

                const item102 = roster.items.find((i) => i.uid === 102)!;
                expect(item102.networkWait.waiting).to.equal(false);
                expect(item102.networkWait.reason).to.equal('none');
                expect(item102.networkWait.obscurePaper).to.equal(false);
            })));
        } finally {
            restore();
            examCtrlIso.restore();
        }
    });
});

describe('CORE-12: legacy non-exam formal submission runs assertParticipantCanWrite inside withSetParticipantBoundary', () => {
    it('RecordModel.add checks assertParticipantCanWrite inside withSetParticipantBoundary for legacy acm/oi/homework before insertOne', async () => {
        const tid = new ObjectId();
        let insideBoundary = false;
        let waiting = false;
        let insertedCount = 0;
        const events: string[] = [];

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                contest: {
                    resolveTeamSubmissionCapability: async () => ({ mode: 'individual', contestId: tid, vigilSessionCheck: 'not_applicable' }),
                },
            },
        } as unknown as typeof global.Hydro;

        const { mod, restore } = loadIsolated<typeof import('../src/model/record')>(
            '../src/model/record.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/record.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: () => ({
                                insertOne: async (doc: any) => {
                                    events.push(`insertOne:boundary=${insideBoundary}`);
                                    insertedCount += 1;
                                    return { insertedId: doc._id };
                                },
                            }),
                        },
                    };
                }
                if (request === '../service/bus') return { __esModule: true, default: { broadcast() {}, on() {} } };
                if (request === './problem') {
                    return {
                        __esModule: true,
                        default: {
                            claimStructureLockForSubmission: async () => ({ docId: 1001, domainId: 'test', config: { type: 'default' } }),
                        },
                    };
                }
                if (request === './set-round') {
                    return {
                        participantKey: (uid: number) => `u:${uid}`,
                        bindCodeSubmitToRound: async () => null, // legacy acm/oi returns null
                    };
                }
                if (request === '../lib/set-participant-boundary') {
                    return {
                        withSetParticipantBoundary: async (_d: any, _t: any, _k: any, work: () => Promise<any>) => {
                            insideBoundary = true;
                            events.push('boundary.enter');
                            try {
                                return await work();
                            } finally {
                                insideBoundary = false;
                                events.push('boundary.exit');
                            }
                        },
                    };
                }
                if (request === './contest') {
                    return {
                        get: async () => ({
                            domainId: 'test',
                            docId: tid,
                            rule: 'acm',
                            beginAt: new Date(Date.now() - 60_000),
                            endAt: new Date(Date.now() + 3_600_000),
                        }),
                        getStatus: async () => ({ attend: 1 }),
                    };
                }
                if (request === './exam-control') {
                    return {
                        assertParticipantCanWrite: async () => {
                            events.push(`assertCanWrite:boundary=${insideBoundary}`);
                            if (waiting) throw new ValidationError('examControl', null, 'exam_control_network_wait' as any);
                            return { mode: 'resume_current', control: {} };
                        },
                    };
                }
                if (request === './system') return { __esModule: true, default: { get: () => 128 * 1024 } };
                if (request === './task' || request === './user' || request === './document' || request === './setting') {
                    return { __esModule: true, default: {} };
                }
                return undefined;
            },
        );

        const prevBus = global.bus;
        global.bus = { broadcast() {} } as unknown as typeof global.bus;
        try {
            const RecordModel = mod.default;
            const roundStub = {
                participantKey: (uid: number) => `u:${uid}`,
                bindCodeSubmitToRound: async () => null,
            };
            const contestStub = {
                get: async () => ({
                    domainId: 'test',
                    docId: tid,
                    rule: 'acm',
                    beginAt: new Date(Date.now() - 60_000),
                    endAt: new Date(Date.now() + 3_600_000),
                }),
                getStatus: async () => ({ attend: 1 }),
            };
            const examControlStub = {
                assertParticipantCanWrite: async () => {
                    events.push(`assertCanWrite:boundary=${insideBoundary}`);
                    if (waiting) throw new ValidationError('examControl', null, 'exam_control_network_wait' as any);
                    return { mode: 'resume_current', control: {} };
                },
            };
            await withCachedStub('../src/model/set-round.ts', roundStub, () =>
                withCachedStub('../src/model/contest.ts', contestStub, () =>
                    withCachedStub('../src/model/exam-control.ts', examControlStub, async () => {
                        waiting = true;
                        await assert.rejects(
                            () => RecordModel.add('test', 1001, 101, 'cpp', 'int main(){}', false, { contest: tid, type: 'judge' }),
                            (err: any) => err instanceof ValidationError && err.params[2] === 'exam_control_network_wait',
                        );
                        expect(insertedCount).to.equal(0);
                        expect(events).to.deep.equal(['boundary.enter', 'assertCanWrite:boundary=true', 'boundary.exit']);

                        events.length = 0;
                        waiting = false;
                        await RecordModel.add('test', 1001, 101, 'cpp', 'int main(){}', false, { contest: tid, type: 'judge' });
                        expect(insertedCount).to.equal(1);
                        expect(events).to.deep.equal([
                            'boundary.enter',
                            'assertCanWrite:boundary=true',
                            'insertOne:boundary=true',
                            'boundary.exit',
                        ]);
                    }),
                ),
            );
        } finally {
            global.bus = prevBus;
            restore();
            global.Hydro = prevHydro;
        }
    });
});

describe('CORE-13 (#2 & #3): obscured homework clears tdoc.pids and student-sets-load endedResult honors roundEffectiveEnd', () => {
    it('#2: HomeworkDetailHandler.get clears response.body.tdoc.pids when hwExamControl.obscurePaper is true', async () => {
        const tid = new ObjectId();
        const tdoc: any = {
            domainId: 'test',
            docId: tid,
            docType: 30,
            owner: 1,
            rule: 'homework',
            title: 'Legacy HW',
            content: 'hello',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            pids: [1001, 1002],
        };
        const tsdoc = { attend: 1, startAt: new Date(Date.now() - 30_000) };

        class FakeHandler {
            domain: any = { _id: 'test' };
            user: any = makeStudentUser(101);
            request: any = { body: {}, query: {} };
            response: any = {};
            tdoc = tdoc;
            paginate = async () => [[], 1, 0];
            url = (n: string) => `/${n}`;
        }
        const noopDec = () => () => undefined;
        const routes = new Map<string, any>();

        const { mod, restore } = loadIsolated<typeof import('../src/handler/homework')>(
            '../src/handler/homework.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/homework.ts')) return undefined;
                if (request === '../service/server') {
                    return { Handler: FakeHandler, param: noopDec, post: noopDec, Types: new Proxy({}, { get: () => () => ({}) }) };
                }
                if (request === '../model/contest') {
                    return {
                        getStatus: async () => tsdoc,
                        isNotStarted: () => false,
                        isDone: () => false,
                        isClientRequired: () => false,
                        canShowScoreboardForUser: async () => false,
                    };
                }
                if (request === '../model/discussion') return { getMulti: () => ({}) };
                if (request === '../model/problem') {
                    return { __esModule: true, default: { getMulti: () => ({ toArray: async () => [] }), getList: async () => ({}) } };
                }
                if (request === '../model/problem-access') {
                    return { readContextViewableProblems: async () => [] };
                }
                if (request === '../model/user') return { __esModule: true, default: { getList: async () => ({}) } };
                if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } } };
                if (request === '../model/exam-control') return { recordExamParticipantEntry: async () => undefined };
                if (request === '../lib/set-student-state') {
                    return {
                        loadStudentExamControlProjection: async () => ({
                            obscurePaper: true,
                            paused: false,
                            networkWait: { waiting: true, reason: 'switch_machine_lock_pending', obscurePaper: true, confirmedLockUntil: null },
                        }),
                        attachExamControlToWorkspace: (w: any, c: any) => ({ ...w, examControl: c }),
                        loadSetStudentState: async () => null,
                        parseOptionalExpectedControlVersion: () => undefined,
                        setWorkspaceState: () => ({}),
                    };
                }
                if (request === '../lib/set-publication') return { storedSetConfigOrNull: () => null, setPracticeLink: async () => null };
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => true,
                        getPostContestPracticeState: () => ({ open: false, eligible: false }),
                        hasActiveExtendedRound: async () => false,
                        resolveContestAfterDeadline: async () => ({ open: false, bufferEndAt: tdoc.endAt }),
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        canDeleteTeachContainer: () => false,
                        isActiveTeachCollaboratorForContestDoc: async () => false,
                        resolveTeachCapabilities: async () => ({ canEditContent: false }),
                    };
                }
                if (request === '../lib/set-workspace') {
                    return { buildSetWorkspace: () => ({ locked: null, urls: {} }), scoreWorkspaceProblems: async () => [] };
                }
                if (request === '../lib/workspace-files') return { projectAndAbsolutizeStudentPdict: async () => ({}) };
                if (request === '../lib/issued-workspace') return { workspaceEdition: async () => ({ pids: [], views: new Map() }) };
                if (request === '../lib/user-group-attach') {
                    return {
                        parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
                        assertGroupsAttachable: async (_d: string, _a: unknown, ids: ObjectId[]) => ids,
                        describeGroupRefs: async () => [],
                        listAttachableGroups: async () => [],
                    };
                }
                if (request === '../lib/stats-group-scope') {
                    return { parseGroupIdList: (_f: string, ids: string[]) => ids.map((id) => new ObjectId(id)) };
                }
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ findStudentByUserId: async () => null, findStudentsByUserIds: async () => ({}) }) };
                }
                if (request === './contest') {
                    return { ContestCodeHandler: class {}, ContestFileDownloadHandler: class {}, ContestScoreboardHandler: class {} };
                }
                if (request === '../model/builtin' || request === '../lib/problem-tag-canonical') return undefined;
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            await mod.apply({
                Route: (name: string, _p: string, Cls: any) => routes.set(name, Cls),
                inject: async (_d: string[], cb: any) => cb({ Route: () => undefined }),
            } as any);
            const DetailCls = routes.get('homework_detail');
            const h = new DetailCls();
            h.tdoc = tdoc;
            await withCachedStub('../src/model/exam-control.ts', {
                recordExamParticipantEntry: async () => undefined,
            }, async () => {
                await h.get('test', tid, 1);
            });
            expect(h.response.body.pdict).to.deep.equal({});
            expect(h.response.body.tdoc.pids).to.deep.equal([]);
            // Original tdoc.pids must not be mutated
            expect(tdoc.pids).to.deep.equal([1001, 1002]);
        } finally {
            restore();
        }
    });

    it('#3: student-sets-load endedResult keeps an open extended round hidden under feedback.when=after_round until effectiveDeadline', async () => {
        const now = new Date('2026-06-01T12:05:00.000Z');
        const tid = new ObjectId();
        const cfg = makePublishedConfig();
        cfg.settings.feedback.objective = { reveal: 'score', when: 'after_round' };
        cfg.settings.feedback.code = { reveal: 'full', when: 'after_round', afterDeadline: 'same' };
        const tdoc: any = {
            _id: new ObjectId(),
            domainId: 'test',
            docId: tid,
            title: 'Extended Exam',
            rule: 'contest',
            beginAt: new Date('2026-06-01T10:00:00.000Z'),
            endAt: new Date('2026-06-01T12:00:00.000Z'),
            setConfig: cfg,
            pids: [1001],
        };
        const openExtendedRound: any = {
            _id: new ObjectId(),
            domainId: 'test',
            tid,
            participantKey: 'u:101',
            roundNo: 1,
            state: 'open',
            startedAt: new Date('2026-06-01T10:00:00.000Z'),
            closedAt: null,
            baseDeadlineAt: new Date('2026-06-01T12:00:00.000Z'),
            effectiveDeadlineAt: new Date('2026-06-01T12:30:00.000Z'),
            paperPids: [1001],
            total: 85,
            accept: 1,
            scoreDirty: false,
        };

        const { mod, restore } = loadIsolated<typeof import('../src/lib/student-sets-load')>(
            '../src/lib/student-sets-load.ts',
            (request, parent) => {
                if (parent?.filename?.endsWith('/set-round-score-visible.ts')) {
                    if (request === '../model/problem') {
                        return { __esModule: true, default: { getMulti: () => ({ toArray: async () => [{ docId: 1001, problemKind: 'single', config: { type: 'objective' } }] }) } };
                    }
                    return undefined;
                }
                if (!parent?.filename?.endsWith('/lib/student-sets-load.ts')) return undefined;
                if (request === './container-visibility') {
                    return {
                        contestViewerClass: () => 'all',
                        loadTeacherContainerScope: async () => ({}),
                        teacherContestFilter: () => ({}),
                    };
                }
                if (request === './practice-list') {
                    return { loadPracticeList: async () => ({ total: 0, rows: [], page: 1, pageCount: 1 }) };
                }
                if (request === './set-permissions') {
                    return { createSetPermissionReader: () => async () => null };
                }
                if (request === '../model/contest') {
                    return {
                        RULES: { exam: {}, acm: {}, homework: {} },
                        count: async () => 1,
                        getMulti: (_d: string, filter: any) => {
                            const isOpenQuery = Boolean(filter?.endAt?.$gt);
                            const rows = isOpenQuery ? [] : [tdoc];
                            const cursor = {
                                project: () => cursor,
                                sort: () => cursor,
                                skip: () => cursor,
                                limit: () => cursor,
                                toArray: async () => rows,
                            };
                            return cursor;
                        },
                    };
                }
                if (request === '../model/contest-team-batch') {
                    return {
                        batchColl: { countDocuments: async () => 0 },
                        getMultiBatch: () => ({ project: () => ({ toArray: async () => [] }), toArray: async () => [] }),
                        getPendingInvitesForUser: () => ({ toArray: async () => [] }),
                        getTeamByMember: async () => null,
                    };
                }
                if (request === '../model/set-round') {
                    return {
                        listRounds: async () => [openExtendedRound],
                        listSubmittedPids: async () => new Map(),
                        participantKey: (u: number) => `u:${u}`,
                    };
                }
                if (request === '../handler/contest') return { canBrowseAssignRestrictedContests: () => false };
                if (request === '../model/user') return { __esModule: true, default: { listGroup: async () => [] } };
                return undefined;
            },
            ['../src/lib/set-round-score-visible.ts'],
        );

        try {
            const res = await mod.loadStudentSets(
                'test',
                makeStudentUser(101),
                { tab: 'ended' },
                { contest: (id) => `/c/${id}`, homework: (id) => `/h/${id}`, practice: (id) => `/p/${id}`, team: (id) => `/t/${id}` },
                now,
            );
            assert.ok('ended' in res && res.ended);
            expect(res.ended.rows).to.have.lengthOf(1);
            // Student's round is extended to 12:30, so at 12:05 score MUST remain hidden!
            expect(res.ended.rows[0].result).to.deep.equal({ kind: 'hidden' });

            // After 12:30, the round is effectively closed and the score is revealed!
            const afterExtension = await mod.loadStudentSets(
                'test',
                makeStudentUser(101),
                { tab: 'ended' },
                { contest: (id) => `/c/${id}`, homework: (id) => `/h/${id}`, practice: (id) => `/p/${id}`, team: (id) => `/t/${id}` },
                new Date('2026-06-01T12:31:00.000Z'),
            );
            assert.ok('ended' in afterExtension && afterExtension.ended);
            expect(afterExtension.ended.rows[0].result).to.deep.equal({ kind: 'score', score: 85 });
        } finally {
            restore();
        }
    });
});

describe('CORE-15: handlers call single-source-of-truth imports without typeof fallback copies', () => {
    it('paper.ts, homework.ts, and problem.ts have no typeof fallback wrappers around set-student-state imports', () => {
        for (const rel of ['src/handler/paper.ts', 'src/handler/homework.ts', 'src/handler/problem.ts']) {
            const src = readFileSync(resolve(process.cwd(), 'packages/hydrooj', rel), 'utf8');
            expect(src, `${rel} parseOptionalExpectedControlVersion`).to.not.match(/typeof\s+parseOptionalExpectedControlVersion\s*===\s*'function'/);
            expect(src, `${rel} loadStudentExamControlProjection`).to.not.match(/typeof\s+loadStudentExamControlProjection\s*===\s*'function'/);
            expect(src, `${rel} attachExamControlToWorkspace`).to.not.match(/typeof\s+attachExamControlToWorkspace\s*===\s*'function'/);
            expect(src, `${rel} legacyFormalEndAt`).to.not.match(/typeof\s+legacyFormalEndAt\s*===\s*'function'/);
        }
    });
});

describe('PLG-01: v3 public-only mindmap isolation on authoring, tagger, and problem edit handlers', () => {
    const publicMapId = new ObjectId('67a000000000000000000001');
    const publicRootId = new ObjectId('67a000000000000000000002');
    const draftMapId = new ObjectId('67a000000000000000000003');
    const draftRootId = new ObjectId('67a000000000000000000004');
    const teacherMapId = new ObjectId('67a000000000000000000005');
    const teacherRootId = new ObjectId('67a000000000000000000006');
    const publicLeaf1 = new ObjectId('67a000000000000000000011');
    const publicLeaf2 = new ObjectId('67a000000000000000000012');
    const draftLeaf1 = new ObjectId('67a000000000000000000021');
    const teacherLeaf1 = new ObjectId('67a000000000000000000022');
    const staleNodeId = new ObjectId('67a000000000000000000099');
    const stamp = new Date('2026-06-01T00:00:00.000Z');

    const publicMapConfig: {
        _id: ObjectId;
        kind: 'public';
        publicVisibility: 'public' | 'teachers_only' | 'draft';
        title: string;
        rootNodeId: ObjectId;
        order: number;
        ownerUid: number | null;
        updatedAt: Date;
    } = {
        _id: publicMapId,
        kind: 'public',
        publicVisibility: 'public',
        title: '算法公共图谱',
        rootNodeId: publicRootId,
        order: 0,
        ownerUid: null,
        updatedAt: stamp,
    };
    const draftMapConfig: {
        _id: ObjectId;
        kind: 'public';
        publicVisibility: 'public' | 'teachers_only' | 'draft';
        title: string;
        rootNodeId: ObjectId;
        order: number;
        ownerUid: number | null;
        updatedAt: Date;
    } = {
        _id: draftMapId,
        kind: 'public',
        publicVisibility: 'draft',
        title: '草稿公共图谱',
        rootNodeId: draftRootId,
        order: 1,
        ownerUid: null,
        updatedAt: stamp,
    };
    const teacherMapConfig = {
        _id: teacherMapId,
        kind: 'teacher' as const,
        domainId: 'test',
        ownerUid: 7,
        title: '教师私有图谱',
        rootNodeId: teacherRootId,
        order: 0,
        updatedAt: stamp,
    };
    const allMaps = [publicMapConfig, draftMapConfig, teacherMapConfig];
    const allNodes = [
        { _id: publicRootId, mapId: publicMapId, parentId: null, topic: '算法公共图谱', tags: [], order: 0, updatedAt: stamp },
        { _id: publicLeaf1, mapId: publicMapId, parentId: publicRootId, topic: '二分', tags: ['二分'], order: 1, updatedAt: stamp },
        { _id: publicLeaf2, mapId: publicMapId, parentId: publicRootId, topic: '贪心', tags: ['贪心'], order: 2, updatedAt: stamp },
        { _id: draftRootId, mapId: draftMapId, parentId: null, topic: '草稿公共图谱', tags: [], order: 0, updatedAt: stamp },
        { _id: draftLeaf1, mapId: draftMapId, parentId: draftRootId, topic: '草稿考点', tags: ['草稿标签'], order: 1, updatedAt: stamp },
        { _id: teacherRootId, mapId: teacherMapId, parentId: null, topic: '教师私有图谱', tags: [], problemDocIds: [], order: 0, updatedAt: stamp },
        { _id: teacherLeaf1, mapId: teacherMapId, parentId: teacherRootId, topic: '私有考点', tags: [], problemDocIds: [], order: 1, updatedAt: stamp },
    ];

    const collaborator99 = { _id: 99, hasPriv: () => false };
    const admin1 = { _id: 1, hasPriv: (...p: number[]) => p.includes(PRIV.PRIV_EDIT_SYSTEM) };

    function makeMindmapService() {
        const mapById = new Map(allMaps.map((m) => [m._id.toHexString(), m]));
        const nodeById = new Map(allNodes.map((n) => [n._id.toHexString(), n]));
        const isPublicManager = (actor: any) =>
            Boolean(actor && (actor.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPriv?.(PRIV.PRIV_MANAGE_PUBLIC_MINDMAP)));
        const pathOf = (node: any) => {
            const path: any[] = [];
            let cur: any = node;
            while (cur) {
                path.push(cur);
                cur = cur.parentId ? nodeById.get(cur.parentId.toHexString()) : null;
            }
            return path.reverse();
        };
        return {
            listPublicMindmaps: async (opts: any = {}) => {
                const vis = opts.visibilities as string[] | undefined;
                return allMaps.filter((m) => m.kind === 'public' && (!vis || vis.includes(m.publicVisibility)));
            },
            listPublishedPublicNodeOptions: async (opts: any = {}) => {
                const includeDraft = opts.includeDraft === true && isPublicManager(opts.actor);
                const allowedVis = opts.onlyPublic ? ['public'] : includeDraft ? ['public', 'teachers_only', 'draft'] : ['public', 'teachers_only'];
                const out: any[] = [];
                for (const node of allNodes) {
                    const m = mapById.get(node.mapId.toHexString());
                    if (!m || m.kind !== 'public' || !allowedVis.includes(m.publicVisibility)) continue;
                    const p = pathOf(node);
                    const depth = p.length - 1;
                    out.push({
                        id: node._id.toHexString(),
                        mapId: m._id.toHexString(),
                        mapTitle: m.title,
                        publicVisibility: m.publicVisibility,
                        ownerUid: m.ownerUid,
                        parentId: node.parentId ? node.parentId.toHexString() : null,
                        topic: node.topic,
                        label: p.map((x) => x.topic).join(' / '),
                        tags: [...node.tags],
                        depth,
                        order: node.order,
                    });
                }
                return out;
            },
            getPublicMindmapSnapshot: async (id: any, opts: any = {}) => {
                const m = mapById.get(String(id));
                if (!m || m.kind !== 'public') return null;
                if (m.publicVisibility === 'draft' && !isPublicManager(opts.actor)) return null;
                return { config: m, nodes: allNodes.filter((n) => n.mapId.equals(m._id)) };
            },
            hasPublishedPublicMindmapNode: async (nodeIds: unknown) => {
                if (!Array.isArray(nodeIds)) return false;
                return nodeIds.some((raw) => {
                    const node = nodeById.get(String(raw));
                    const m = node ? mapById.get(node.mapId.toHexString()) : null;
                    return Boolean(m && m.kind === 'public' && (m.publicVisibility === 'public' || m.publicVisibility === 'teachers_only'));
                });
            },
            materializeKnowledgeMindmapTags: async (nodeIds: string[], opts: any = {}) => {
                const tags: string[] = [];
                const kept: ObjectId[] = [];
                const keptMapIds = new Set<string>();
                const nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }> = [];
                const pathVersion: Array<{ id: string; mapId: string; parentId: string | null; topic: string; updatedAt: string }> = [];
                for (const rawId of nodeIds) {
                    const id = String(rawId);
                    const node = nodeById.get(id);
                    if (!node) {
                        const err = new Error(`node ${id} missing`);
                        err.name = 'MindmapConflictError';
                        throw err;
                    }
                    const m = mapById.get(node.mapId.toHexString());
                    if (!m || m.kind !== 'public') {
                        const err = new Error(`node ${id} teacher-map-forbidden`);
                        err.name = 'MindmapConflictError';
                        throw err;
                    }
                    if (opts.requirePublished === true && m.publicVisibility === 'draft') {
                        const err = new Error(`node ${id} map-not-published`);
                        err.name = 'MindmapConflictError';
                        throw err;
                    }
                    if (m.publicVisibility === 'draft' && opts.actor !== undefined && !isPublicManager(opts.actor)) {
                        if (opts.filterUnauthorized) continue;
                        const err = new Error(`node ${id} unauthorized draft`);
                        err.name = 'MindmapConflictError';
                        throw err;
                    }
                    const p = pathOf(node);
                    kept.push(new ObjectId(id));
                    keptMapIds.add(m._id.toHexString());
                    nodePaths.push({
                        id,
                        mapId: m._id.toHexString(),
                        mapTitle: m.title,
                        label: p.map((x) => x.topic).join(' / '),
                    });
                    for (const part of p) {
                        if (opts.includePathVersion && !pathVersion.some((v) => v.id === part._id.toHexString())) {
                            pathVersion.push({
                                id: part._id.toHexString(),
                                mapId: m._id.toHexString(),
                                parentId: part.parentId ? part.parentId.toHexString() : null,
                                topic: part.topic,
                                updatedAt: part.updatedAt.toISOString(),
                            });
                        }
                        for (const tag of part.tags) {
                            if (!tags.includes(tag)) tags.push(tag);
                        }
                    }
                }
                return {
                    mapIds: [...keptMapIds].sort().map((id) => new ObjectId(id)),
                    nodeIds: kept,
                    nodePaths,
                    tags,
                    ...(opts.includePathVersion ? { pathVersion } : {}),
                };
            },
        };
    }

    it('managed-problem-authoring rejects teacher/unauthorized-draft nodes in materialize/preview/canonicalize under v3 public-only model', async () => {
        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                mindmap: makeMindmapService(),
            },
        } as unknown as typeof global.Hydro;

        const { mod, restore } = loadIsolated<typeof import('../src/model/managed-problem-authoring')>(
            '../src/model/managed-problem-authoring.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/managed-problem-authoring.ts')) return undefined;
                if (request === './problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => [],
                        getManagedSourceTemplate: async () => { throw new Error('unused'); },
                    };
                }
                if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
                if (request === './document') return { TYPE_PROBLEM: 10, TYPE_TRAINING: 40, coll: {} };
                return undefined;
            },
        );

        try {
            // (1) Partition compatibility projection: v3 ProblemDoc only holds public mindmap nodes, never private teacher nodes
            const part99 = await mod.partitionKnowledgeNodeIdsForActor(
                publicMapId,
                [publicLeaf1.toHexString(), staleNodeId.toHexString()],
                collaborator99,
            );
            expect(part99.visibleNodeIds).to.deep.equal([publicLeaf1.toHexString(), staleNodeId.toHexString()].sort());
            expect(part99.preservedPrivateNodeIds).to.deep.equal([]);

            // (2) materializeKnowledgeMindmapTags accepts published public nodes and rejects unauthorized draft & teacher map nodes
            const mat = await mod.materializeKnowledgeMindmapTags([publicLeaf2.toHexString()], {
                required: true,
                requirePublished: true,
                actor: collaborator99,
            });
            expect(mat.nodeIds.map(String)).to.deep.equal([publicLeaf2.toHexString()]);
            expect(mat.mapIds.map(String)).to.deep.equal([publicMapId.toHexString()]);
            expect(mat.tags).to.deep.equal(['贪心']);

            // Collaborator 99 trying to inject an unauthorized draft public map node MUST be rejected
            await assert.rejects(
                () => mod.materializeKnowledgeMindmapTags([publicLeaf2.toHexString(), draftLeaf1.toHexString()], {
                    required: true,
                    actor: collaborator99,
                }),
                (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
            );

            // Even system admin cannot mount a teacher personal mindmap node onto ProblemDoc.knowledgeNodeIds
            await assert.rejects(
                () => mod.materializeKnowledgeMindmapTags([teacherLeaf1.toHexString()], {
                    required: true,
                    actor: admin1,
                }),
                (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
            );

            // Admin can materialize draft node when requirePublished is false, but requirePublished: true rejects draft
            const matAdminDraft = await mod.materializeKnowledgeMindmapTags([draftLeaf1.toHexString()], {
                required: true,
                requirePublished: false,
                actor: admin1,
            });
            expect(matAdminDraft.tags).to.deep.equal(['草稿标签']);
            await assert.rejects(
                () => mod.materializeKnowledgeMindmapTags([draftLeaf1.toHexString()], {
                    required: true,
                    requirePublished: true,
                    actor: admin1,
                }),
                (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
            );

            // (3) previewProgrammingTagNormalization updates public node selection and rejects unauthorized draft nodes
            const preview99 = await mod.previewProgrammingTagNormalization({
                domainId: 'test',
                docId: 500,
                currentTags: ['二分'],
                currentKnowledgeMapId: publicMapId,
                currentKnowledgeNodeIds: [publicLeaf1],
                targetKnowledgeMapId: publicMapId,
                selectedNodeIds: [publicLeaf2.toHexString()],
                actor: collaborator99,
            });
            expect(preview99.selectedNodeIds.map(String)).to.deep.equal([publicLeaf2.toHexString()]);
            expect(preview99.nextTags).to.deep.equal(['贪心']);
            expect(preview99.removedTags).to.deep.equal(['二分']);

            // (4) canonicalizeManagedDraftMindmapPatch canonicalizes public nodes and rejects draft/teacher nodes for collaborator
            const patch: any = {
                managedAuthoring: {
                    metadataStatus: 'draft',
                    selectedMindmapNodeIds: [publicLeaf2],
                },
            };
            const canonicalized = await mod.canonicalizeManagedDraftMindmapPatch(
                {
                    authoringMode: 'managed',
                    knowledgeMapId: publicMapId,
                    managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [publicLeaf1] } as any,
                },
                patch,
                collaborator99,
            );
            expect(canonicalized).to.deep.equal([publicLeaf2.toHexString()]);

            await assert.rejects(
                () => mod.canonicalizeManagedDraftMindmapPatch(
                    {
                        authoringMode: 'managed',
                        knowledgeMapId: publicMapId,
                        managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [publicLeaf1] } as any,
                    },
                    { managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [publicLeaf2, draftLeaf1] } as any },
                    collaborator99,
                ),
                (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
            );

            await assert.rejects(
                () => mod.canonicalizeManagedDraftMindmapPatch(
                    {
                        authoringMode: 'managed',
                        knowledgeMapId: publicMapId,
                        managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [publicLeaf1] } as any,
                    },
                    { managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [teacherLeaf1] } as any },
                    admin1,
                ),
                (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
            );
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });

    it('tagger GET exposes canonical public knowledgeNodeIds and POST /api/tagger/apply enforces expectedKnowledgeNodeIds CAS', async () => {
        const prevHydro = global.Hydro;
        const mindmapSvc = makeMindmapService();
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                mindmap: mindmapSvc,
            },
        } as unknown as typeof global.Hydro;

        const storedProblem = {
            domainId: 'system',
            docId: 500,
            pid: 'P500',
            owner: 7,
            title: 'Test Problem',
            tag: ['二分'],
            content: 'desc',
            knowledgeMapId: publicMapId,
            knowledgeNodeIds: [publicLeaf1],
            structureRevision: 1,
        };
        let appliedPayload: any = null;

        class FakeHandler {
            user: any = { _id: 99, uname: 'worker99', hasPriv: () => false, _problemAclDomainId: 'system' };
            response: any = {};
        }
        const noopDec = () => () => undefined;
        const routes = new Map<string, any>();

        const { mod, restore } = loadIsolated<typeof import('../src/handler/tagger')>(
            '../src/handler/tagger.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/tagger.ts')) return undefined;
                if (request === 'hydrooj') {
                    return {
                        Context: class {},
                        Handler: FakeHandler,
                        OplogModel: { log: async () => undefined },
                        param: noopDec,
                        PERM,
                        PermissionError,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../lib/auth-token') return { requireAuthToken: async () => ({ doc: { domainId: 'system' } }) };
                if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                if (request === '../model/document') {
                    return {
                        TYPE_PROBLEM: 10,
                        coll: { aggregate: () => ({ toArray: async () => [storedProblem] }) },
                    };
                }
                if (request === '../model/managed-problem-authoring') {
                    return { withProgrammingTagNormalizationBatch: async (_d: string, fn: () => any) => fn() };
                }
                if (request === '../model/system') {
                    return { __esModule: true, default: { get: (k: string) => (k === 'serviceToken.tagger.domain' ? 'system' : {}) } };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            refreshProblemAcl: async (u: any) => { u._problemAclDomainId = 'system'; },
                            assertProblemAclDomain: () => undefined,
                            canBrowseProblemBank: () => true,
                            buildProblemBankScope: () => ({}),
                            canEditProblemTags: () => true,
                            get: async () => storedProblem,
                            getMulti: () => {
                                const cursor = {
                                    sort: () => cursor,
                                    skip: () => cursor,
                                    limit: () => cursor,
                                    toArray: async () => [storedProblem],
                                };
                                return cursor;
                            },
                            previewProgrammingTagNormalization: async (_input: any) => ({
                                knowledgeMapId: publicMapId,
                                knowledgeMapIds: [publicMapId],
                                knowledgeMapTitle: publicMapConfig.title,
                                sourceTags: [],
                                selectedNodeIds: [publicLeaf2],
                                nextTags: ['贪心'],
                                retainedTags: [],
                                addedTags: ['贪心'],
                                removedTags: ['二分'],
                                fingerprint: 'fp-merged',
                            }),
                            applyProgrammingTagNormalization: async (input: any) => {
                                appliedPayload = input;
                                return {
                                    preview: {
                                        knowledgeMapId: publicMapId,
                                        selectedNodeIds: [publicLeaf2],
                                        nextTags: ['贪心'],
                                    },
                                };
                            },
                        },
                    };
                }
                return undefined;
            },
        );

        try {
            await mod.apply({ Route: (name: string, _p: string, Cls: any) => routes.set(name, Cls) } as any);

            const ProblemsCls = routes.get('tagger_problems');
            const pHandler = new ProblemsCls();
            await pHandler.prepare();
            await pHandler.get();
            expect(pHandler.response.body.problems[0].knowledgeNodeIds).to.deep.equal([publicLeaf1.toHexString()]);

            const ApplyCls = routes.get('tagger_apply');
            const aHandler = new ApplyCls();
            await aHandler.prepare();
            await aHandler.post({}, [{
                docId: 500,
                expectedTag: ['二分'],
                knowledgeMapId: publicMapId.toHexString(),
                knowledgeNodeIds: [publicLeaf2.toHexString()],
                expectedKnowledgeMapId: publicMapId.toHexString(),
                expectedKnowledgeNodeIds: [publicLeaf1.toHexString()],
            }]);
            expect(aHandler.response.body.results).to.deep.equal([{ docId: 500, ok: true }]);
            expect(appliedPayload.previewFingerprint).to.equal('fp-merged');

            // Stale expectedKnowledgeNodeIds must fail closed with canonical_conflict
            await aHandler.post({}, [{
                docId: 500,
                expectedTag: ['二分'],
                knowledgeMapId: publicMapId.toHexString(),
                knowledgeNodeIds: [publicLeaf2.toHexString()],
                expectedKnowledgeMapId: publicMapId.toHexString(),
                expectedKnowledgeNodeIds: [publicLeaf2.toHexString()],
            }]);
            expect(aHandler.response.body.results).to.deep.equal([{ docId: 500, ok: false, error: 'canonical_conflict' }]);
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });

    it('ProblemEditHandler GET/POST and tag handlers enforce v3 public mindmap & virtual-account contracts', async () => {
        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                mindmap: makeMindmapService(),
            },
        } as unknown as typeof global.Hydro;

        const authoringIso = loadIsolated<typeof import('../src/model/managed-problem-authoring')>(
            '../src/model/managed-problem-authoring.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/managed-problem-authoring.ts')) return undefined;
                if (request === './problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => [],
                        getManagedSourceTemplate: async () => { throw new Error('unused'); },
                    };
                }
                if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
                if (request === './document') return { TYPE_PROBLEM: 10, TYPE_TRAINING: 40, coll: {} };
                return undefined;
            },
        );

        let savedMetadataCall: any = null;
        let lastPreviewFingerprint = '';
        const structuredPdoc: any = {
            domainId: 'test',
            docId: 600,
            pid: 'P600',
            owner: 7,
            title: 'Single Choice Problem',
            content: 'Pick one',
            problemKind: 'single',
            tag: ['二分'],
            knowledgeMapId: publicMapId,
            knowledgeNodeIds: [publicLeaf1],
            structureRevision: 1,
            config: {
                type: 'objective',
                questions: [{ id: 'q1', kind: 'single', options: ['A', 'B'], answer: 'A', score: 10 }],
            },
        };
        const programmingPdoc: any = {
            domainId: 'test',
            docId: 601,
            pid: 'P601',
            owner: 7,
            title: 'Public Node Programming',
            content: 'Solve it',
            problemKind: 'programming',
            tag: ['二分'],
            knowledgeMapId: publicMapId,
            knowledgeNodeIds: [publicLeaf1],
            structureRevision: 1,
            config: '',
        };

        class FakeContestBase {
            domain: any = { _id: 'test', langs: '' };

            user: any = {
                _id: 99,
                uname: 'collab99',
                hasPerm: () => true,
                hasPriv: () => false,
                own: () => false,
            };

            request: any = { body: {}, query: {} };
            response: any = { body: {} };
            session: any = {};
            args: any = {};
            ctx: any = { i18n: { langs: () => ['zh'] }, setting: { get: () => 0 } };
            pdoc: any;
            canEditLoadedProblem = true;
            url = (_n: string, params: any) => `/p/${params?.pid || 600}`;
            translate = (s: string) => s;
        }
        const noopDec = () => () => undefined;

        const problemHandlerIso = loadIsolated<typeof import('../src/handler/problem')>(
            '../src/handler/problem.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/problem.ts')) return undefined;
                if (request === '../service/server') {
                    return {
                        Handler: FakeContestBase,
                        param: noopDec,
                        post: noopDec,
                        Query: noopDec,
                        query: noopDec,
                        route: noopDec,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === './contest') {
                    return { ContestDetailBaseHandler: FakeContestBase, canBrowseAssignRestrictedContests: () => false };
                }
                if (request === '../model/managed-problem-authoring') return authoringIso.mod;
                if (request === '../model/problem-source-template') {
                    return {
                        listManagedSourceTemplates: async () => [],
                        listSourceTemplateViews: async () => [],
                        mutateSourceTemplate: async () => ({}),
                    };
                }
                if (request === '../model/virtual-account') {
                    return {
                        getVirtualAccountByUid: async () => null,
                        getVirtualAccountsByUids: async () => new Map(),
                        isVirtualAccountDoc: () => false,
                        listVirtualAccounts: async () => [],
                        parseVirtualAccountUid: () => null,
                        toVirtualAccountSummary: (v: any) => v,
                    };
                }
                if (request === '../model/problem-school-bank') {
                    return {
                        canToggleProblemSchoolBank: () => false,
                        getProblemSchoolBank: async () => null,
                        listSchoolBankDocIds: async () => new Set(),
                    };
                }
                if (request === '../model/problem') {
                    const pModel = {
                        STAT_QUERY: {},
                        PROJECTION_MANAGED_EDITOR: ['docId', 'pid', 'title', 'content', 'tag', 'problemKind', 'knowledgeMapId', 'knowledgeNodeIds', 'managedAuthoring', 'authoringMode', 'structureRevision'],
                        canEditProblemContent: () => true,
                        canEditProblemData: () => false,
                        canEditProblemTags: () => true,
                        canEditProblemMetadata: () => true,
                        canManageProblemCollaborators: () => false,
                        canManageProblemContributions: () => false,
                        canMaintainProblem: () => true,
                        canDeleteProblem: () => false,
                        canEditManagedFormalTitle: () => false,
                        isProblemBankAdmin: () => false,
                        listActiveDataWriteContainers: async () => [],
                        activeDataWriteContainerFacts: () => [],
                        activeDataWriteContainerFingerprint: () => '',
                        canSubmitProblem: () => true,
                        canManageProblemMaintainers: () => false,
                        canPublishProblem: () => false,
                        canArchiveProblem: () => false,
                        canCloneProblem: () => false,
                        getCapabilityAuthorized: async (_d: string, pid: number) =>
                            (pid === 600 ? structuredPdoc : programmingPdoc),
                        assertProgrammingTagNormalizationUnlocked: async () => undefined,
                        saveStructuredProblemMetadata: async (input: any) => {
                            savedMetadataCall = input;
                            return { ...structuredPdoc, ...input.metadata };
                        },
                        applyProgrammingTagNormalization: async (input: any) => {
                            const preview = await authoringIso.mod.previewProgrammingTagNormalization({
                                domainId: input.domainId,
                                docId: input.pid,
                                problemKind: 'programming',
                                structureRevision: programmingPdoc.structureRevision,
                                currentTags: programmingPdoc.tag,
                                currentKnowledgeMapId: programmingPdoc.knowledgeMapId,
                                currentKnowledgeNodeIds: programmingPdoc.knowledgeNodeIds,
                                targetKnowledgeMapId: input.targetKnowledgeMapId,
                                selectedNodeIds: input.selectedNodeIds,
                                actor: input.user,
                            });
                            expect(preview.fingerprint).to.equal(input.previewFingerprint);
                            return {
                                pdoc: { ...programmingPdoc, knowledgeNodeIds: preview.selectedNodeIds, tag: preview.nextTags },
                                preview,
                            };
                        },
                    };
                    return { __esModule: true, default: pModel, ProblemModel: pModel };
                }
                if (request === '../model/problem-access') {
                    return {
                        canEditProblemReferenceSolution: () => false,
                        canRunProblemSelfCheck: () => false,
                        canViewProblemData: () => false,
                        canViewProblemSelfCheck: () => false,
                    };
                }
                if (request === '../model/problem-lifecycle') {
                    return {
                        structuredProblemConfigForEditor: (_k: string, c: any) => ({ main: c }),
                        structuredProblemUsesTestdata: () => false,
                        findActiveDataWriteContainers: async () => [],
                    };
                }
                if (request === '../model/record') return { __esModule: true, default: { STAT_QUERY: { time: 1 } } };
                if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } }, langs: {} };
                if (request === '../lib/set-student-state') {
                    return { parseOptionalExpectedControlVersion: () => undefined };
                }
                if (request === '../model/builtin' || request === '../lib/problem-tag-canonical' || request === '../lib/teach-fields') return undefined;
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/') || request === './problem-reference') {
                    return new Proxy({}, {
                        get: (_t, k) => {
                            if (k === '__esModule') return true;
                            if (k === 'getProblemForCapability') return async () => null;
                            return () => ({});
                        },
                    });
                }
                return undefined;
            },
        );

        try {
            const editStructured = new (problemHandlerIso.mod.ProblemEditHandler as any)();
            editStructured.pdoc = structuredPdoc;
            editStructured.canEditLoadedProblem = true;
            const pModel = requireFromTest('../src/model/problem.ts');
            await withCachedStub('../src/model/problem-access.ts', {
                canEditProblemReferenceSolution: () => false,
                canRunProblemSelfCheck: () => false,
                canViewProblemData: () => false,
                canViewProblemSelfCheck: () => false,
            }, async () => {
                // (1a) Dedicated structured problem GET projects canonical public node + virtualOwner/schoolBank fields
                editStructured.response.body = { pdoc: structuredPdoc };
                await editStructured.get();
                expect(editStructured.response.body.pdoc.knowledgeNodeIds.map(String)).to.deep.equal([publicLeaf1.toHexString()]);
                expect(editStructured.response.body.virtualOwner).to.equal(null);
                expect(editStructured.response.body.hasPublishedPublicNode).to.equal(true);

                // (1b) Programming problem GET projects canonical public node and mode='converted'
                const editProg = new (problemHandlerIso.mod.ProblemEditHandler as any)();
                editProg.pdoc = programmingPdoc;
                editProg.canEditLoadedProblem = false;
                editProg.response.body = { pdoc: programmingPdoc };
                await editProg.get();
                expect(editProg.response.body.pdoc.knowledgeNodeIds.map(String)).to.deep.equal([publicLeaf1.toHexString()]);
                expect(editProg.response.body.programmingTagState.mode).to.equal('converted');
                expect(editProg.response.body.programmingTagState.selectedNodeIds).to.deep.equal([publicLeaf1.toHexString()]);

                // (2) Structured problem metadataOnly POST: saves valid public node, rejects unauthorized draft/teacher nodes
                editStructured.request.body = {
                    metadataOnly: 'true',
                    title: 'Single Choice Problem',
                    knowledgeMapId: publicMapId.toHexString(),
                    knowledgeNodeIds: publicLeaf2.toHexString(),
                };
                await editStructured.post(
                    'test',
                    600,
                    'Single Choice Problem',
                    undefined,
                    undefined,
                    false,
                    undefined,
                    publicMapId.toHexString(),
                    [publicLeaf2.toHexString()],
                    0,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    true,
                );
                expect(savedMetadataCall).to.not.equal(null);
                expect(savedMetadataCall.metadata.knowledgeNodeIds.map(String)).to.deep.equal([publicLeaf2.toHexString()]);
                expect(savedMetadataCall.metadata.tag).to.deep.equal(['贪心']);

                await assert.rejects(
                    () => editStructured.post(
                        'test',
                        600,
                        'Single Choice Problem',
                        undefined,
                        undefined,
                        false,
                        undefined,
                        draftMapId.toHexString(),
                        [draftLeaf1.toHexString()],
                        0,
                        undefined,
                        undefined,
                        undefined,
                        undefined,
                        true,
                    ),
                    (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
                );

                // (2b) Even a site admin editing a public structured problem MUST be rejected if mixing a draft node (requirePublished: true)
                const prevUser = editStructured.user;
                editStructured.user = admin1;
                try {
                    await assert.rejects(
                        () => editStructured.post(
                            'test',
                            600,
                            'Single Choice Problem',
                            undefined,
                            undefined,
                            false,
                            undefined,
                            publicMapId.toHexString(),
                            [publicLeaf1.toHexString(), draftLeaf1.toHexString()],
                            0,
                            undefined,
                            undefined,
                            undefined,
                            undefined,
                            true,
                        ),
                        (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
                    );
                } finally {
                    editStructured.user = prevUser;
                }

                // (3) Programming tag preview & apply: updates [publicLeaf1] -> [publicLeaf2] and rejects unauthorized draft node
                const previewHandler = new (problemHandlerIso.mod.ProblemProgrammingTagPreviewHandler as any)();
                previewHandler.pdoc = programmingPdoc;
                previewHandler.request.body = {
                    knowledgeMapId: publicMapId.toHexString(),
                    knowledgeNodeIds: publicLeaf2.toHexString(),
                };
                await previewHandler.post('test', 601, publicMapId.toHexString(), [publicLeaf2.toHexString()]);
                expect(previewHandler.response.body.preview.selectedNodeIds).to.deep.equal([publicLeaf2.toHexString()]);
                expect(previewHandler.response.body.preview.nextTags).to.deep.equal(['贪心']);
                lastPreviewFingerprint = previewHandler.response.body.preview.fingerprint;

                await assert.rejects(
                    () => previewHandler.post('test', 601, draftMapId.toHexString(), [draftLeaf1.toHexString()]),
                    (err: unknown) => err instanceof ManagedProblemMetadataConflictError,
                );

                const applyHandler = new (problemHandlerIso.mod.ProblemProgrammingTagApplyHandler as any)();
                applyHandler.pdoc = programmingPdoc;
                applyHandler.request.body = {
                    knowledgeMapId: publicMapId.toHexString(),
                    knowledgeNodeIds: publicLeaf2.toHexString(),
                    intent: 'normalize',
                    confirmed: 'true',
                    previewFingerprint: lastPreviewFingerprint,
                };
                await applyHandler.post('test', 601, publicMapId.toHexString(), [publicLeaf2.toHexString()], 'normalize', true, lastPreviewFingerprint);
                expect(applyHandler.response.body.programmingTagState.selectedNodeIds).to.deep.equal([publicLeaf2.toHexString()]);
                void pModel;
            });
            void lastPreviewFingerprint;
        } finally {
            problemHandlerIso.restore();
            authoringIso.restore();
            global.Hydro = prevHydro;
        }
    });
});
