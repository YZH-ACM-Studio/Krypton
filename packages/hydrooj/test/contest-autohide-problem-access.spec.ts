import { expect } from 'chai';
import { localizedErrorText } from '@hydrooj/framework';
import { createDraftConfig } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { readFileSync } from 'node:fs';
import { after as afterAll, before as beforeAll, beforeEach, describe, it } from 'node:test';
import { requirePublishedForStudent } from '../src/lib/set-publication';
import { legacyPaperVersion } from '../src/lib/legacy-paper-edit';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import type { Tdoc } from '../src/interface';
import { withStudentDirectory } from '../src/service/student-directory';
import { usesAcmScoring } from '../src/model/contest-participation';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {} };
const { PermissionError: RealPermissionError } = require('../src/error');
const { classifyPermissionErrorRoute } = require('../src/lib/permission-error-routing');
const { PERM: RealPerm, PRIV: RealPriv } = require('../src/model/builtin');

const PERM = {
    PERM_EDIT_PROBLEM: 1n,
    PERM_CREATE_PROBLEM: 2n,
    PERM_EDIT_CONTEST: 4n,
    PERM_EDIT_CONTEST_SELF: 8n,
};
const PRIV = { PRIV_EDIT_SYSTEM: 1 };

class TestPermissionError extends Error {
    name = 'PermissionError';
    status = 403;
}
class TestValidationError extends Error {
    name = 'ValidationError';
}
class UnexpectedProblemWrite extends Error {}

const calls = {
    contestAdds: [] as any[],
    contestDeletes: [] as any[],
    contestDels: [] as any[],
    contestEdits: [] as any[],
    documentSets: [] as any[],
    events: [] as string[],
    teamBatchClears: [] as any[],
    teamBatchPlans: [] as any[],
    teamBatchWrites: [] as any[],
    getListProjections: [] as any[],
    recalcClears: [] as any[],
    getLists: [] as any[],
    getListViewableAuthorized: [] as any[],
    problemViewReadFaces: [] as any[],
    maintains: [] as any[],
    publishes: [] as any[],
    modelDomains: [] as Array<{ model: string; domainId: string }>,
    managedAutoReveals: [] as any[],
    maintenanceEvents: [] as string[],
    problemEdits: [] as any[],
    permissionChecks: [] as bigint[],
    scheduleAdds: [] as any[],
    scheduleDeletes: [] as any[],
    selections: [] as any[],
    storageDeletes: [] as any[],
};
const problemDocs = new Map<number, any>();
let scheduleTasks: any[];
let nextScheduleId: number;
let failScheduleAdd: boolean;
let currentContest: any;
let otherContest: any;
let currentStatus: any;
let recalcError: Error | null;
let rejectConcurrentProblemEdits: boolean;
let activeProblemEdits: number;
let maxActiveProblemEdits: number;
let failProblemEditPid: number | null;
let failProblemEditOnce: boolean;
let allowCanonicalProblemEdit: boolean;
let failCanonicalProblemEditPid: number | null;
let contestGetError: Error | null;
let failTeamBatchWrite: Error | null;
let failContestDel: Error | null;

const contestStub: any = {
    requirePublishedForStudent,
    usesAcmScoring,
    RULES: { acm: { hidden: false, TEXT: 'ACM' }, oi: { hidden: false, TEXT: 'OI' } },
    async get(domainId: string, tid: string) {
        calls.modelDomains.push({ model: 'contest.get', domainId });
        if (contestGetError) throw contestGetError;
        const doc = tid === 'other' ? otherContest : currentContest;
        return doc ? { ...doc } : null;
    },
    async getStatus(domainId: string) {
        calls.modelDomains.push({ model: 'contest.getStatus', domainId });
        return currentStatus;
    },
    async getMultiClarification(domainId: string) {
        calls.modelDomains.push({ model: 'contest.getMultiClarification', domainId });
        return [];
    },
    isDone: () => true,
    isNotStarted: () => false,
    isClientRequired: () => false,
    isClientFinished: () => false,
    getParticipationMode: (tdoc: any) => tdoc.participationMode || 'individual',
    canShowSelfRecordForUser: async () => false,
    async edit(...args: any[]) {
        calls.events.push('contest.edit');
        calls.contestEdits.push(args);
        const doc = args[1] === 'other' ? otherContest : currentContest;
        return Object.assign(doc, args[2]);
    },
    async add(...args: any[]) {
        calls.events.push('contest.add');
        calls.contestAdds.push(args);
        currentContest = { docId: 'new-contest', domainId: args[0], pids: args[7], endAt: args[6], ...args[9] };
        return 'new-contest';
    },
    async recalcStatus() {
        calls.events.push('contest.recalcStatus');
        if (recalcError) throw recalcError;
        return undefined;
    },
    async del(...args: any[]) {
        calls.events.push('contest.del');
        calls.contestDeletes.push(args);
        calls.contestDels.push(args);
        if (failContestDel) throw failContestDel;
        if (args[1] === 'other') otherContest = null;
        else currentContest = null;
    },
};

const problemStub = {
    PROJECTION_CONTEST_LIST: ['domainId', 'docId', 'owner', 'title'],
    PROJECTION_PUBLIC: ['domainId', 'docId', 'owner', 'hidden'],
    assertProblemAclDomain(user: any, domainId: string) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== domainId) throw new TestPermissionError();
    },
    async getList(domainId: string, pids: number[], ...options: any[]) {
        calls.modelDomains.push({ model: 'problem.getList', domainId });
        calls.getLists.push({ domainId, pids: [...pids] });
        calls.getListProjections.push(options[2]);
        return Object.fromEntries(
            pids
                .map((pid) => problemDocs.get(pid))
                .filter(Boolean)
                .map((doc) => [doc.docId, doc]),
        );
    },
    async getListViewableAuthorized(domainId: string, pids: number[], _user: any, projection: string[]) {
        calls.modelDomains.push({ model: 'problem.getListViewableAuthorized', domainId });
        calls.getListViewableAuthorized.push({ domainId, pids: [...pids], projection: projection ? [...projection] : projection });
        return Object.fromEntries(
            pids
                .map((pid) => problemDocs.get(pid))
                .filter((doc) => doc && doc.hidden !== true)
                .map((doc) => [doc.docId, doc]),
        );
    },
    async get(domainId: string, pid: number, projection?: string[]) {
        calls.modelDomains.push({ model: 'problem.get', domainId });
        const problem = problemDocs.get(pid);
        if (!problem) return null;
        return Object.fromEntries((projection || problemStub.PROJECTION_PUBLIC).map((field) => [field, problem[field]]));
    },
    canMaintainProblem(user: any, pdoc: any) {
        calls.events.push(`maintain:${pdoc.docId}`);
        calls.maintains.push({ user, pdoc });
        return pdoc.allowed === true && !user._aclFencedPids.has(pdoc.docId);
    },
    canPublishProblem(user: any, pdoc: any) {
        calls.events.push(`publish:${pdoc.docId}`);
        calls.publishes.push({ user, pdoc });
        if (user._aclFencedPids.has(pdoc.docId)) return false;
        if (pdoc.pidNamespaceId && user._pidNamespaceManagerIds?.has(pdoc.pidNamespaceId)) return true;
        return pdoc.authoringMode === 'managed' ? pdoc.publishAllowed === true : pdoc.allowed === true;
    },
    async edit(...args: any[]) {
        calls.events.push(`problem.edit:${args[1]}`);
        calls.problemEdits.push(args);
        if (!allowCanonicalProblemEdit || failCanonicalProblemEditPid === args[1]) throw new UnexpectedProblemWrite();
        Object.assign(problemDocs.get(args[1]), args[2]);
    },
    async editAuthorized(...args: any[]) {
        calls.events.push(`problem.editAuthorized:${args[1]}`);
        calls.maintenanceEvents.push(`problem.editAuthorized:${args[1]}`);
        calls.problemEdits.push(args);
        activeProblemEdits += 1;
        maxActiveProblemEdits = Math.max(maxActiveProblemEdits, activeProblemEdits);
        if (failProblemEditPid === args[1]) {
            if (failProblemEditOnce) failProblemEditPid = null;
            activeProblemEdits -= 1;
            throw new TestPermissionError();
        }
        if (rejectConcurrentProblemEdits) {
            await new Promise((resolve) => setImmediate(resolve));
            const overlapped = activeProblemEdits > 1;
            activeProblemEdits -= 1;
            if (overlapped) throw new TestPermissionError();
        } else {
            activeProblemEdits -= 1;
        }
        Object.assign(problemDocs.get(args[1]), args[2]);
    },
    async autoRevealConfirmedManagedProgrammingProblem(input: any) {
        calls.events.push(`problem.autoReveal:${input.docId}`);
        calls.managedAutoReveals.push(input);
        return problemDocs.get(input.docId) || null;
    },
};

const userStub = {
    async getList(domainId: string) {
        calls.modelDomains.push({ model: 'user.getList', domainId });
        return {};
    },
};

const { contestMembershipUsesContainerFace } = require('../src/lib/contest-correction');

const problemAccessStub = {
    async assertProblemBankSelection(domainId: string, pids: number[], user: any, existingPids: number[]) {
        calls.selections.push({ domainId, pids: [...pids], user, existingPids: [...(existingPids || [])] });
    },
    problemViewReadFace(user: any, context: any) {
        calls.problemViewReadFaces.push({
            kind: context?.kind,
            owner: context?.tdoc?.owner,
            attend: context?.tsdoc?.attend ?? null,
        });
        if (context?.kind !== 'contest-membership') {
            throw new TypeError(`unexpected problem view context: ${context?.kind}`);
        }
        const { tdoc, tsdoc } = context;
        const canManageContest =
            tdoc.owner === user._id ||
            (tdoc.maintainer || []).includes(user._id) ||
            user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
            user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        return contestMembershipUsesContainerFace(tdoc, tsdoc, canManageContest) ? 'container' : 'direct-stable';
    },
};

const contestTeamBatchStub = {
    canManageTeamBatches() {
        return true;
    },
    async getBatch() {
        return { batchId: 'batch', status: 'open', revision: 1 };
    },
    async listBatches() {
        return [];
    },
    async writeCreatedContestPlannedBatch(...args: any[]) {
        calls.teamBatchWrites.push(args);
        if (failTeamBatchWrite) throw failTeamBatchWrite;
        return {};
    },
    async setContestPlannedBatch(...args: any[]) {
        calls.teamBatchPlans.push(args);
        return {};
    },
    async clearContestTeamBatchPointers(...args: any[]) {
        calls.teamBatchClears.push(args);
        return {};
    },
};

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}
class HandlerStub {}
const serverStub = {
    Handler: HandlerStub,
    param: noopDecorator,
    post: noopDecorator,
    Type: class {},
    Types: new Proxy({}, { get: () => () => ({}) }),
};
class ServiceStub {
    ctx: any;
    constructor(ctx: any) {
        this.ctx = ctx;
    }
}

const genericModel = new Proxy(
    {},
    {
        get: () => async () => undefined,
    },
);
const documentStub = {
    TYPE_CONTEST: 30,
    async set(...args: any[]) {
        calls.documentSets.push(args);
        Object.assign(args[2] === 'other' ? otherContest : currentContest, args[3]);
    },
    coll: {
        async findOne(query: {
            domainId: string; docType: number; docId: { $ne: string }; pids: number; autoHide: boolean; endAt: { $gt: Date };
            $or?: Array<{ autoHideProblemPids: number | { $exists: boolean } }>;
        }) {
            const doc = query.docId.$ne === 'other' ? currentContest : otherContest;
            return doc && doc.domainId === query.domainId && query.docType === documentStub.TYPE_CONTEST
                && (!query.$or || !doc.autoHideProblemPids || doc.autoHideProblemPids.includes(query.pids))
                && doc.autoHide === query.autoHide && doc.endAt > query.endAt.$gt && doc.pids.includes(query.pids) ? doc : null;
        },
        async updateOne(query: {
            domainId: string; docType: number; docId: string;
            autoHidePendingPids: number[] | { $exists: false }; autoHideProblemPids: number[] | { $exists: false };
        }, change: { $set: Record<string, unknown> }) {
            const doc = query.docId === 'other' ? otherContest : currentContest;
            const same = (expected: number[] | { $exists: false }, actual: number[] | undefined) =>
                Array.isArray(expected) ? expected.join() === actual?.join() : actual === undefined;
            if (!doc || query.domainId !== doc.domainId || query.docType !== documentStub.TYPE_CONTEST
                || !same(query.autoHidePendingPids, doc.autoHidePendingPids)
                || !same(query.autoHideProblemPids, doc.autoHideProblemPids)) {
                return { matchedCount: 0 };
            }
            Object.assign(doc, change.$set);
            return { matchedCount: 1 };
        },
        async findOneAndUpdate(...args: any[]) {
            calls.recalcClears.push(args);
            if (args[0].statusRecalcToken === currentContest?.statusRecalcToken && args[1].$unset?.statusRecalcToken !== undefined) {
                delete currentContest.statusRecalcToken;
            }
            return { docId: 'contest' };
        },
    },
};
const scheduleStub = {
    async deleteMany(query: any) {
        calls.maintenanceEvents.push('schedule.deleteMany');
        calls.scheduleDeletes.push(query);
        scheduleTasks = scheduleTasks.filter((task) => {
            if (task.type !== query.type || task.subType !== query.subType || task.domainId !== query.domainId || task.tid !== query.tid) return true;
            if (query._id?.$ne !== undefined && task._id === query._id.$ne) return true;
            return false;
        });
    },
    async add(task: any) {
        calls.maintenanceEvents.push('schedule.add');
        calls.scheduleAdds.push(task);
        if (failScheduleAdd) throw new Error('schedule add failed');
        const _id = `schedule-${nextScheduleId++}`;
        scheduleTasks.push({ ...task, _id });
        return _id;
    },
};
const discussionStub = {
    getMulti: () => ({
        project: () => ({
            toArray: async () => [],
        }),
    }),
    del: async () => undefined,
};
const recordStub = {
    coll: { countDocuments: async () => 0 },
    updateMulti: async () => undefined,
};
const storageStub = {
    async del(...args: any[]) {
        calls.storageDeletes.push(args);
    },
};
const errors = new Proxy(
    {
        localizedErrorText,
        PermissionError: TestPermissionError,
        ValidationError: TestValidationError,
    },
    {
        get(target, key: string) {
            return target[key] || class extends Error {};
        },
    },
);

const contestPath = require.resolve('../src/handler/contest.ts');
const settingsPath = require.resolve('../src/handler/set-settings.ts');
const paperPath = require.resolve('../src/handler/paper.ts');
const examControlPath = require.resolve('../src/model/exam-control.ts');
let previousExamControlModule: NodeModule | undefined;
beforeAll(() => {
    previousExamControlModule = require.cache[examControlPath];
    require.cache[examControlPath] = {
        id: examControlPath,
        filename: examControlPath,
        loaded: true,
        exports: {
            __esModule: true,
            async latchContestFeedbackBeforeSettingsChange() { return undefined; },
            async latchContestFeedbackAfterSettingsChange() { return undefined; },
            async hasActiveExtendedRoundForUser() { return false; },
            async resolveContestAfterDeadlineState(_domainId: string, _tid: unknown, now = new Date(), preloadedTdoc?: { endAt?: Date }) {
                const endAt = preloadedTdoc?.endAt instanceof Date ? preloadedTdoc.endAt : now;
                return { open: now.getTime() >= endAt.getTime(), bufferEndAt: endAt, blockingCount: 0, latestBlockingDeadline: null };
            },
            async getParticipantControl() { return null; },
            computeEffectiveNetworkWait() {
                return { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null };
            },
            async recordExamParticipantEntry() { return undefined; },
        },
    } as unknown as NodeModule;
});
afterAll(() => {
    if (previousExamControlModule) require.cache[examControlPath] = previousExamControlModule;
    else delete require.cache[examControlPath];
});
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromContest = parent?.filename === contestPath;
    if (parent?.filename === settingsPath) {
        if (request === '../service/server') return serverStub;
        if (request === '../lib/set-publish-facts') return { loadSetPublishFacts: async () => { throw new Error('Unexpected publication'); } };
        if (request === '../lib/teach-access') return { assertTeachCapability: async () => ({ ...currentContest }) };
        if (request === '../model/contest') return contestStub;
        if (request === '../model/document') return documentStub;
        if (request === '../model/oplog' || request === '../model/setting') return genericModel;
        if (request === '../service/db') return { __esModule: true, default: { collection: () => ({ countDocuments: async () => 0 }) } };
    }
    const fromTeachAccess = parent?.filename.endsWith('/src/lib/teach-access.ts');
    if (fromTeachAccess && request === '../model/contest') return contestStub;
    if (fromTeachAccess && request === '../model/training') return genericModel;
    if (fromContest && request === '../context') return { Context: class {}, Service: ServiceStub };
    if (fromContest && request === '../error') return errors;
    if (fromContest && request === '../lib/set-participation-access') {
        return {
            assertSetPreviewWindow(tdoc: { setConfig?: unknown }) {
                if (tdoc.setConfig) throw new Error('Configured previews require the workspace integration fixture');
            },
        };
    }
    if (fromContest && request === '../lib/set-student-state') {
        return {
            loadSetStudentState: () => { throw new Error('Legacy fixture must not load a configured round'); },
            setWorkspaceState: () => { throw new Error('Legacy fixture must not render a configured round'); },
        };
    }
    if (fromContest && request === '../lib/set-basic-edit') {
        return {
            assertSetBasicEdit: async (tdoc: { setConfig?: unknown }) => {
                if (tdoc.setConfig) throw new Error('Configured edits require the set-basic-edit integration fixture');
            },
        };
    }
    if (fromContest && request === '../lib/course-exam-gate') {
        return {
            async assertCourseExamWatchGate() {
                return undefined;
            },
        };
    }
    if (fromContest && request === '../model/builtin') return { PERM, PRIV, STATUS: {} };
    if (fromContest && request === '../model/contest') return contestStub;
    if (fromContest && request === '../model/contest-team') return { countActiveTeams: async () => 0 };
    if (fromContest && request === '../model/contest-team-gate') return { withContestTeamBoundary: async (_d: unknown, _t: unknown, work: () => unknown) => work() };
    if (fromContest && request === '../model/problem') return problemStub;
    if (fromContest && request === '../model/problem-access') return problemAccessStub;
    if (fromContest && request === '../model/contest-team-batch') return contestTeamBatchStub;
    if (fromContest && request === '../model/document') return documentStub;
    if (fromContest && request === '../model/discussion') return discussionStub;
    if (fromContest && request === '../model/record') return { __esModule: true, default: recordStub };
    if (fromContest && request === '../model/schedule') return scheduleStub;
    if (fromContest && request === '../model/storage') return { __esModule: true, default: storageStub };
    if (fromContest && request === '../model/user') return userStub;
    if (fromContest && request === '../service/server') return serverStub;
    if (fromContest && request.startsWith('../model/')) return genericModel;
    return originalLoad.call(this, request, parent, isMain);
};

let contestModule: typeof import('../src/handler/contest');
let SettingsHandler: new () => { post: (domain: string, type: string, id: string) => Promise<void> };
try {
    delete require.cache[contestPath];
    contestModule = require(contestPath);
    void require(settingsPath).apply({ Route: (name: string, _path: string, ctor: typeof SettingsHandler) => {
        if (name === 'set_settings') SettingsHandler = ctor;
    } });
} finally {
    Module._load = originalLoad;
}

function makeUser() {
    return {
        _id: 42,
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        _aclFencedPids: new Set<number>(),
        _pidNamespaceManagerIds: new Set<string>(),
        timeZone: 'Asia/Shanghai',
        hasPerm: (perm: bigint) => [PERM.PERM_EDIT_PROBLEM, PERM.PERM_EDIT_CONTEST_SELF].includes(perm),
        hasPriv: () => false,
        own: () => true,
    } as any;
}

function makeSystemAdminViewer() {
    return {
        _id: 99,
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        _aclFencedPids: new Set<number>(),
        _pidNamespaceManagerIds: new Set<string>(),
        timeZone: 'Asia/Shanghai',
        hasPerm: () => false,
        hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
        own: () => false,
    } as any;
}

function makeHandler(snapshot?: typeof currentContest) {
    const handler = new (contestModule as any).ContestEditHandler();
    Object.assign(handler, {
        domain: { _id: 'system' },
        user: makeUser(),
        tdoc: snapshot ?? {
            domainId: 'system',
            docId: 'contest',
            owner: 42,
            rule: 'acm',
            pids: [11, 22],
            beginAt: new Date('2099-01-01T00:00:00Z'),
            endAt: new Date('2099-01-01T02:00:00Z'),
            lockAt: null,
        },
        response: { body: {} },
        url: () => '/contest/contest',
        checkPerm(perm: bigint) {
            calls.permissionChecks.push(perm);
            if (!this.user.hasPerm(perm)) throw new TestPermissionError();
        },
    });
    if (!snapshot) currentContest = handler.tdoc;
    return handler;
}

function makeDetailHandler(HandlerClass: any) {
    const handler = new HandlerClass();
    Object.assign(handler, {
        ctx: { parallel: async () => undefined },
        domain: { _id: 'system' },
        user: makeUser(),
        response: { body: {} },
        request: { ip: '127.0.0.1', json: false },
        url: () => '/target',
        back: () => undefined,
        checkPerm: () => undefined,
    });
    return handler;
}

async function update(handler: any, pids = '11,22', beginAtDate = '2099-01-01', autoHide = true) {
    return handler.postUpdate('forged-domain', 'contest', beginAtDate, '08:00', 2, 'Contest', 'Body', handler.tdoc.rule, pids, false, '', autoHide);
}

async function captureFailure(callback: () => Promise<unknown>) {
    try {
        await callback();
        return null;
    } catch (error) {
        return error as Error;
    }
}

beforeEach(() => {
    for (const value of Object.values(calls)) value.length = 0;
    problemDocs.clear();
    otherContest = null;
    currentContest = {
        domainId: 'system',
        docId: { toHexString: () => 'contest' },
        owner: 42,
        rule: 'acm',
        title: 'Contest',
        content: '',
        pids: [11],
        beginAt: new Date('2099-01-01T00:00:00Z'),
        endAt: new Date('2099-01-01T02:00:00Z'),
        assign: [],
        privateFiles: [],
        files: [],
        maintainer: [],
        score: {},
    };
    currentStatus = null;
    recalcError = null;
    rejectConcurrentProblemEdits = false;
    activeProblemEdits = 0;
    maxActiveProblemEdits = 0;
    failProblemEditPid = null;
    failProblemEditOnce = false;
    allowCanonicalProblemEdit = false;
    failCanonicalProblemEditPid = null;
    contestGetError = null;
    failTeamBatchWrite = null;
    failContestDel = null;
    scheduleTasks = [];
    nextScheduleId = 1;
    failScheduleAdd = false;
});

describe('contest create landing route', () => {
    it('opens the editor after creation so the exam seating entry remains visible', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        handler.url = (name: string, params: { tid: string }) => `${name}:${params.tid}`;

        await handler.postUpdate('forged-domain', null, '2099-01-01', '08:00', 2, 'Contest', 'Body', 'acm', '', false, '', false);

        expect(calls.events).to.include('contest.add');
        expect(handler.response.body).to.deep.equal({ tid: 'new-contest' });
        expect(handler.response.redirect).to.equal('contest_edit:new-contest');
    });

    it('keeps an ordinary edit on the contest detail route', async () => {
        const handler = makeHandler();
        handler.url = (name: string, params: { tid: string }) => `${name}:${params.tid}`;

        await update(handler, '11,22', '2099-01-01', false);

        expect(calls.events).to.include('contest.edit');
        expect(handler.response.redirect).to.equal('contest_detail:contest');
    });
});

function postUpdateArgs(
    tid: any,
    extras: {
        pids?: string;
        autoHide?: boolean;
        participationMode?: 'individual' | 'team' | null;
        plannedTeamBatchId?: any;
    } = {},
) {
    return [
        'forged-domain',
        tid,
        '2099-01-01',
        '08:00',
        2,
        'Contest',
        'Body',
        'acm',
        extras.pids ?? '',
        false,
        '',
        extras.autoHide ?? false,
        [],
        false,
        null,
        null,
        [],
        false,
        false,
        false,
        null,
        null,
        null,
        null,
        [],
        false,
        'open',
        'strict',
        false,
        false,
        'strict',
        '',
        '',
        '',
        false,
        null,
        false,
        null,
        null,
        true,
        false,
        true,
        null,
        '',
        'none',
        [],
        [],
        extras.participationMode ?? null,
        null,
        '',
        extras.plannedTeamBatchId ?? null,
    ];
}

describe('contest team-batch pointer writes', () => {
    it('writes a created planned batch after contest.add and does not spread the field into add', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        handler.url = (name: string, params: { tid: string }) => `${name}:${params.tid}`;
        const plannedTeamBatchId = new ObjectId();

        await handler.postUpdate(
            ...postUpdateArgs(null, {
                participationMode: 'team',
                plannedTeamBatchId,
            }),
        );

        expect(calls.contestAdds).to.have.length(1);
        expect(calls.contestAdds[0][9]).not.to.have.property('plannedTeamBatchId');
        expect(calls.teamBatchWrites).to.deep.equal([['system', 'new-contest', plannedTeamBatchId, { user: handler.user }]]);
        expect(calls.teamBatchPlans).to.deep.equal([]);
        expect(calls.contestDels).to.deep.equal([]);
        expect(handler.response.body).to.deep.equal({ tid: 'new-contest' });
    });

    it('does not write a created planned pointer when create omits the batch', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;

        await handler.postUpdate(...postUpdateArgs(null, { participationMode: 'team' }));

        expect(calls.contestAdds).to.have.length(1);
        expect(calls.contestAdds[0][9]).not.to.have.property('plannedTeamBatchId');
        expect(calls.teamBatchWrites).to.deep.equal([]);
        expect(calls.teamBatchPlans).to.deep.equal([]);
        expect(calls.contestDels).to.deep.equal([]);
    });

    it('deletes the created contest and fails postUpdate when the planned-batch write fails', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        const plannedTeamBatchId = new ObjectId();
        const writeError = new Error('planned write failed');
        failTeamBatchWrite = writeError;

        const error = await captureFailure(() =>
            handler.postUpdate(
                ...postUpdateArgs(null, {
                    participationMode: 'team',
                    plannedTeamBatchId,
                }),
            ),
        );

        expect(error).to.equal(writeError);
        expect(calls.contestAdds).to.have.length(1);
        expect(calls.teamBatchWrites).to.deep.equal([['system', 'new-contest', plannedTeamBatchId, { user: handler.user }]]);
        expect(calls.contestDels).to.deep.equal([['system', 'new-contest']]);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.teamBatchPlans).to.deep.equal([]);
        expect(handler.response.body).to.deep.equal({});
        expect(handler.response.redirect).to.equal(undefined);
    });

    it('still throws the original planned-batch write error when orphan cleanup also fails', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        const plannedTeamBatchId = new ObjectId();
        const writeError = new Error('planned write failed');
        const cleanupError = new Error('cleanup failed');
        failTeamBatchWrite = writeError;
        failContestDel = cleanupError;

        const error = await captureFailure(() =>
            handler.postUpdate(
                ...postUpdateArgs(null, {
                    participationMode: 'team',
                    plannedTeamBatchId,
                }),
            ),
        );

        expect(error).to.equal(writeError);
        expect(error).not.to.equal(cleanupError);
        expect(calls.contestDels).to.deep.equal([['system', 'new-contest']]);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(handler.response.redirect).to.equal(undefined);
    });

    it('keeps the existing-contest planned-batch edit on setContestPlannedBatch', async () => {
        const handler = makeHandler();
        const plannedTeamBatchId = new ObjectId();

        await handler.postUpdate(
            ...postUpdateArgs('contest', {
                pids: '11,22',
                participationMode: 'team',
                plannedTeamBatchId,
            }),
        );

        expect(calls.contestAdds).to.deep.equal([]);
        expect(calls.teamBatchWrites).to.deep.equal([]);
        expect(calls.teamBatchPlans).to.deep.equal([['system', 'contest', plannedTeamBatchId, null, { user: handler.user }]]);
        expect(calls.teamBatchClears).to.deep.equal([]);
        expect(calls.contestDels).to.deep.equal([]);
    });

    it('clears finalized team-batch pointers through the contest-team boundary when switching to individual', async () => {
        const handler = makeHandler();
        const teamBatchId = new ObjectId();
        handler.tdoc.participationMode = 'team';
        handler.tdoc.teamBatchId = teamBatchId;
        handler.tdoc.teamBatchSnapshotHash = 'ab'.repeat(32);
        handler.tdoc.teamBatchSnapshotAt = new Date('2099-01-01T00:00:00Z');
        handler.tdoc.teamBatchSnapshotCount = 2;

        await handler.postUpdate(
            ...postUpdateArgs('contest', {
                pids: '11,22',
                participationMode: 'individual',
            }),
        );

        expect(calls.teamBatchClears).to.deep.equal([['system', 'contest', { user: handler.user }]]);
        expect(calls.documentSets).to.deep.equal([]);
        expect(calls.teamBatchPlans).to.deep.equal([]);
        expect(calls.teamBatchWrites).to.deep.equal([]);
        expect(calls.contestDels).to.deep.equal([]);
    });
});

describe('contest status recalculation ordering', () => {
    async function updateLock(handler: any, lock: number = null) {
        return handler.postUpdate(
            'forged-domain',
            'contest',
            '2099-01-01',
            '08:00',
            2,
            'Contest',
            'Body',
            'acm',
            '11,22',
            false,
            '',
            false,
            [],
            false,
            lock,
        );
    }

    it('persists the lock boundary before recalculating exactly once', async () => {
        const handler = makeHandler();
        handler.tdoc.unlocked = true;

        await updateLock(handler, 30);

        expect(calls.events).to.deep.equal(['contest.edit', 'contest.edit', 'contest.recalcStatus']);
        expect(calls.contestEdits[1][2].lockAt.toISOString()).to.equal('2099-01-01T01:30:00.000Z');
        expect(calls.contestEdits[1][2].unlocked).to.equal(false);
        expect(calls.recalcClears).to.have.length(1);
        expect(handler.response.redirect).to.equal('/contest/contest');
    });

    it('does not recalculate for equivalent date objects and unchanged scoring inputs', async () => {
        const handler = makeHandler();

        await updateLock(handler);

        expect(calls.events).to.deep.equal(['contest.edit', 'contest.edit']);
        expect(calls.contestEdits[1][2]).not.to.have.property('unlocked');
        expect(calls.recalcClears).to.deep.equal([]);
    });

    it('compares problem ids without mutating the loaded contest order', async () => {
        const handler = makeHandler();
        handler.tdoc.pids = [22, 11];

        await updateLock(handler);

        expect(handler.tdoc.pids).to.deep.equal([22, 11]);
        expect(calls.events).to.deep.equal(['contest.edit', 'contest.edit']);
    });

    it('fails the save response when recalculation fails after persistence', async () => {
        const handler = makeHandler();
        recalcError = new Error('recalc failed');

        const error = await captureFailure(() => updateLock(handler, 30));

        expect(error).to.equal(recalcError);
        expect(calls.events).to.deep.equal(['contest.edit', 'contest.edit', 'contest.recalcStatus']);
        expect(calls.recalcClears).to.deep.equal([]);
        expect(handler.response.redirect).to.equal(undefined);
    });

    it('retries a previously failed recalculation even when the submitted values are unchanged', async () => {
        const handler = makeHandler();
        handler.tdoc.statusRecalcToken = 'failed-request-token';

        await updateLock(handler);

        expect(calls.events).to.deep.equal(['contest.edit', 'contest.edit', 'contest.recalcStatus']);
        expect(calls.contestEdits[0][2].statusRecalcToken).to.be.a('string').and.not.equal('failed-request-token');
        expect(calls.contestEdits[1][2].statusRecalcToken).to.equal(calls.contestEdits[0][2].statusRecalcToken);
        expect(calls.recalcClears[0][0].statusRecalcToken).to.equal(calls.contestEdits[0][2].statusRecalcToken);
    });
});

describe('contest autoHide canonical maintenance', () => {
    it('serializes multi-problem autoHide writes that refresh one request user ACL', async () => {
        rejectConcurrentProblemEdits = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });

        await update(makeHandler());

        expect(maxActiveProblemEdits).to.equal(1);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11, 22]);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([true, true]);
    });

    it('fails visibly at the exact persisted boundary when a later autoHide write is rejected', async () => {
        failProblemEditPid = 22;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });
        const handler = makeHandler();

        const error = await captureFailure(() => update(handler));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.contestEdits).to.have.length(1);
        expect(calls.contestEdits[0][2].autoHide).to.equal(true);
        expect(calls.contestEdits[0][2].autoHidePendingPids).to.deep.equal([11, 22]);
        expect(calls.maintenanceEvents.slice(0, 2)).to.deep.equal(['schedule.add', 'schedule.deleteMany']);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11, 22]);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([true, false]);
        expect(scheduleTasks).to.have.length(1);
        expect(scheduleTasks[0].operation).to.deep.equal(['unhide']);
        expect(scheduleTasks[0].interval).to.deep.equal([1, 'minute']);
        expect(activeProblemEdits).to.equal(0);
        expect(handler.response.redirect).to.equal(undefined);
    });

    it('retries only the unfinished hide after an ACM form save fails', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, allowed: false, hidden: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });
        problemDocs.set(33, { domainId: 'system', docId: 33, owner: 42, allowed: true, hidden: false });
        const firstHandler = makeHandler();
        firstHandler.tdoc.autoHide = true;
        firstHandler.tdoc.pids = [11];
        failProblemEditPid = 33;

        const firstError = await captureFailure(() => update(firstHandler, '11,22,33'));
        const persistedContest = { ...currentContest, docId: 'contest' };

        expect(firstError?.name).to.equal('PermissionError');
        expect(persistedContest.autoHidePendingPids).to.deep.equal([33]);
        expect(persistedContest.autoHideProblemPids).to.deep.equal([11, 22, 33]);
        expect([problemDocs.get(22)?.hidden, problemDocs.get(33)?.hidden]).to.deep.equal([true, false]);
        expect(scheduleTasks).to.have.length(1);

        for (const value of Object.values(calls)) value.length = 0;
        failProblemEditPid = null;
        problemDocs.get(22).allowed = false;
        const retryHandler = makeHandler(persistedContest);

        await update(retryHandler, '11,22,33');

        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([33]);
        expect(calls.publishes.map(({ pdoc }) => pdoc.docId)).to.deep.equal([33]);
        expect([problemDocs.get(22)?.hidden, problemDocs.get(33)?.hidden]).to.deep.equal([true, true]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([11, 22, 33]);
        expect(scheduleTasks).to.have.length(1);
        expect(retryHandler.response.redirect).to.equal('/contest/contest');
    });

    it('retains the complete tracked set when a later added problem fails, then unhides all of it after expiry', async () => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });
        problemDocs.set(33, { domainId: 'system', docId: 33, owner: 42, allowed: true, hidden: false });
        const firstHandler = makeHandler();
        firstHandler.tdoc.autoHide = true;
        firstHandler.tdoc.autoHideProblemPids = [11];
        firstHandler.tdoc.pids = [11];
        failProblemEditPid = 33;

        const firstError = await captureFailure(() => update(firstHandler, '11,22,33'));
        const persistedContest = { ...currentContest, docId: 'contest' };

        expect(firstError?.name).to.equal('PermissionError');
        expect(persistedContest.autoHidePendingPids).to.deep.equal([33]);
        expect(persistedContest.autoHideProblemPids).to.deep.equal([11, 22, 33]);

        for (const value of Object.values(calls)) value.length = 0;
        failProblemEditPid = null;
        const expiredHandler = makeHandler(persistedContest);

        await update(expiredHandler, '11,22,33', '2020-01-01');

        expect(calls.problemEdits.map((args) => [args[1], args[2]])).to.deep.equal([
            [11, { hidden: false }],
            [22, { hidden: false }],
            [33, { hidden: false }],
        ]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
    });

    it('serializes double-save recovery and refreshes the waiting request before clearing pending targets', async () => {
        failProblemEditPid = 22;
        failProblemEditOnce = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });
        const firstHandler = makeHandler();
        const secondHandler = makeHandler();

        const results = await Promise.allSettled([update(firstHandler), update(secondHandler)]);

        expect(results.map((result) => result.status)).to.deep.equal(['rejected', 'fulfilled']);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11, 22, 22]);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([true, true]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(scheduleTasks).to.have.length(1);
        expect(secondHandler.response.redirect).to.equal('/contest/contest');
    });

    it('rereads completed visibility work when an older prepared form enters after the first save has returned', async () => {
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: false });
        const first = makeHandler();
        const delayed = makeHandler({ ...first.tdoc });
        failProblemEditPid = 22;
        expect((await captureFailure(() => update(first)))?.name).to.equal('PermissionError');
        failProblemEditPid = null;
        problemDocs.get(11).allowed = false;
        await update(delayed);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11, 22, 22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
    });

    it('retries only unfinished releases and hides after an OI form replaces multiple problems', async () => {
        allowCanonicalProblemEdit = true;
        for (const pid of [11, 22, 33, 44]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: pid < 33 });
        const handler = makeHandler();
        Object.assign(handler.tdoc, { rule: 'oi', autoHide: true, autoHideProblemPids: [11, 22] });
        const save = () => update(handler, '33,44');
        failCanonicalProblemEditPid = 22;
        expect(await captureFailure(save)).to.be.instanceOf(UnexpectedProblemWrite);
        expect(currentContest.autoHidePendingPids).to.deep.equal([22, 33, 44]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([22, 33, 44]);
        problemDocs.get(11).allowed = false;
        failCanonicalProblemEditPid = null;
        failProblemEditPid = 44;
        handler.tdoc = { ...currentContest, docId: 'contest' };
        expect((await captureFailure(save))?.name).to.equal('PermissionError');
        expect(currentContest.autoHidePendingPids).to.deep.equal([44]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([33, 44]);
        problemDocs.get(22).allowed = false;
        problemDocs.get(33).allowed = false;
        failProblemEditPid = null;
        handler.tdoc = { ...currentContest, docId: 'contest' };
        await save();
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(calls.problemEdits.map((args) => [args[1], args[2].hidden])).to.deep.equal([
            [11, false], [22, false], [22, false], [33, true], [44, true], [44, true],
        ]);
        for (const schedule of calls.scheduleAdds) expect(schedule.pids).to.deep.equal([33, 44]);
    });

    it('resumes a pending competition paper only for the original and persisted versions without rewriting settings', async () => {
        const handler = makeHandler();
        Object.assign(currentContest, { docId: 'contest', pids: [11], autoHide: true, autoHideProblemPids: [11] });
        handler.tdoc = { ...currentContest };
        const original = legacyPaperVersion(handler.tdoc);
        handler.args = { legacyPaperVersion: original };
        for (const pid of [11, 22, 33]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: pid === 11 });
        failProblemEditPid = 33;
        const form = postUpdateArgs('contest', { pids: '11,22,33', autoHide: true });
        expect((await captureFailure(() => handler.postUpdate(...form, '', undefined, '', '', '', false, undefined, original)))?.name)
            .to.equal('PermissionError');
        const saved = legacyPaperVersion(currentContest);
        expect(saved).not.to.equal(original);
        const editor = makeHandler({ ...currentContest });
        await withStudentDirectory(new InMemoryStudentDirectory(), () => editor.get('system', 'contest'));
        expect(editor.response.body.legacyPaperRetryVersion).to.equal(original);
        const resume = (before = original, after = saved) => {
            const request = makeHandler({ ...currentContest });
            request.args = { legacyPaperVersion: before, savedPaperVersion: after };
            return request.postResumePaper('system', 'contest', before, after);
        };
        failProblemEditPid = null;
        problemDocs.get(22).allowed = false;
        currentContest.title = 'Other teacher changed this title';
        calls.problemEdits.length = 0;
        calls.contestEdits.length = 0;
        expect((await captureFailure(() => resume('1'.repeat(64))))?.name).to.equal('ValidationError');
        expect((await captureFailure(() => resume(original, '2'.repeat(64))))?.name).to.equal('ValidationError');
        expect(calls.problemEdits).to.deep.equal([]);
        await resume();
        expect(currentContest.title).to.equal('Other teacher changed this title');
        expect(calls.contestEdits.every((args) => !('pids' in args[2]) && !('title' in args[2]))).to.equal(true);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([33]);
        expect(currentContest.statusRecalcToken).to.equal(undefined);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect((await captureFailure(() => resume()))?.name).to.equal('ValidationError');
    });

    ['adding', 'extending'].forEach((action) => {
        it(`keeps a shared problem hidden when ${action} a second contest during an in-flight release`, async (t) => {
            allowCanonicalProblemEdit = true;
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
            Object.assign(currentContest, { docId: 'contest', autoHide: true, autoHideProblemPids: [11], endAt: new Date(0) });
            const handler = makeHandler({ ...currentContest });
            otherContest = {
                ...handler.tdoc, docId: 'other', autoHide: true,
                pids: action === 'adding' ? [] : [11], autoHideProblemPids: [],
                ...(action === 'extending' ? { endAt: new Date(0) } : {}),
            };
            handler.tdoc = { ...otherContest };
            let entered!: () => void;
            const writing = new Promise<void>((resolve) => { entered = resolve; });
            let resume!: () => void;
            const release = new Promise<void>((resolve) => { resume = resolve; });
            const edit = problemStub.edit;
            t.mock.method(problemStub, 'edit', async (...args: unknown[]) => {
                entered();
                await release;
                return edit(...args);
            });
            const expired = contestModule.runContestScheduleTask({ domainId: 'system', tid: 'contest', operation: ['unhide'] });
            await writing;
            const save = handler.postUpdate(...postUpdateArgs('other', { pids: '11', autoHide: true }));
            await new Promise<void>((resolve) => setImmediate(resolve));
            resume();
            await Promise.all([expired, save]);
            expect(problemDocs.get(11).hidden).to.equal(true);
            expect(currentContest.autoHideProblemPids).to.deep.equal([]);
            expect(otherContest.autoHideProblemPids).to.deep.equal([11]);
            expect(otherContest.autoHidePendingPids).to.deep.equal([]);
            expect(scheduleTasks.map((task) => task.tid)).to.deep.equal(['other']);
        });
    });

    it('releases a shared problem once when both active contests are deleted concurrently', async () => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        Object.assign(currentContest, { docId: 'contest', autoHide: true, autoHideProblemPids: [11] });
        otherContest = { ...currentContest, docId: 'other' };
        const remove = (doc: typeof currentContest) => {
            const handler = makeHandler({ ...doc });
            handler.user.hasPerm = (perm: bigint) => perm === RealPerm.PERM_EDIT_CONTEST_SELF || perm === PERM.PERM_EDIT_PROBLEM;
            scheduleTasks.push({ type: 'schedule', subType: 'contest', domainId: doc.domainId, tid: doc.docId, operation: ['unhide'] });
            return handler.postDelete('forged-domain', doc.docId);
        };
        await Promise.all([remove(currentContest), remove(otherContest)]);
        expect([currentContest, otherContest]).to.deep.equal([null, null]);
        expect(problemDocs.get(11).hidden).to.equal(false);
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11]);
        expect(scheduleTasks).to.deep.equal([]);
    });

    it('does not leave a shared problem hidden if a new team contest rolls back its initial binding', async (t) => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        Object.assign(currentContest, { docId: 'contest', autoHide: true, autoHideProblemPids: [11], endAt: new Date(0) });
        const handler = makeHandler({ ...currentContest });
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        t.mock.method(contestStub, 'add', async (domainId: string, _title: string, _content: string, _owner: number, _rule: string,
            _beginAt: Date, endAt: Date, pids: number[], _rated: boolean, options: Partial<Tdoc>) => {
            otherContest = { docId: 'other', domainId, pids, endAt, ...options };
            return 'other';
        });
        const failed = new Error('binding failed');
        t.mock.method(contestTeamBatchStub, 'writeCreatedContestPlannedBatch', async () => {
            await contestModule.runContestScheduleTask({ domainId: 'system', tid: 'contest', operation: ['unhide'] });
            throw failed;
        });
        const args = postUpdateArgs(null, { pids: '11', autoHide: true, participationMode: 'team', plannedTeamBatchId: new ObjectId() });
        expect(await captureFailure(() => handler.postUpdate(...args))).to.equal(failed);
        expect(otherContest).to.equal(null);
        expect(problemDocs.get(11).hidden).to.equal(false);
        expect(currentContest.autoHideProblemPids).to.deep.equal([]);
    });

    it('claims and acknowledges the hidden selection after a new team contest binds successfully', async () => {
        const handler = makeHandler();
        handler.tdoc = undefined;
        handler.user.hasPriv = (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM;
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: false });
        await handler.postUpdate(...postUpdateArgs(null, { pids: '11,22', autoHide: true, participationMode: 'team', plannedTeamBatchId: new ObjectId() }));
        expect(calls.teamBatchWrites).to.have.length(1);
        expect(currentContest.autoHideProblemPids).to.deep.equal([11, 22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(calls.problemEdits.map((args) => [args[1], args[2].hidden])).to.deep.equal([[11, true], [22, true]]);
        expect(scheduleTasks.map((task) => task.pids)).to.deep.equal([[11, 22]]);
    });

    it('continues deletion at the first unfinished release after a problem write fails', async () => {
        allowCanonicalProblemEdit = true;
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: true });
        const handler = makeHandler();
        Object.assign(handler.tdoc, { autoHide: true, autoHideProblemPids: [11, 22] });
        handler.user.hasPerm = (perm: bigint) => perm === RealPerm.PERM_EDIT_CONTEST_SELF || perm === PERM.PERM_EDIT_PROBLEM;
        const remove = () => handler.postDelete('forged-domain', 'contest');
        failCanonicalProblemEditPid = 22;
        expect(await captureFailure(remove)).to.be.instanceOf(UnexpectedProblemWrite);
        expect(currentContest.autoHideProblemPids).to.deep.equal([22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([22]);
        expect(calls.contestDels).to.have.length(0);
        problemDocs.get(11).allowed = false;
        failCanonicalProblemEditPid = null;
        await remove();
        expect(calls.problemEdits.map((args) => args[1])).to.deep.equal([11, 22, 22]);
        expect(calls.contestDels).to.have.length(1);
    });

    it('retires a stale task instead of releasing private problems after saving a disabled legacy form', async () => {
        const handler = makeHandler();
        const stale = { type: 'schedule', subType: 'contest', domainId: 'system', tid: 'contest', operation: ['unhide'], pids: [11] };
        scheduleTasks.push(stale);
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        await update(handler, '11,22', '2099-01-01', false);
        expect(scheduleTasks).to.deep.equal([]);
        await contestModule.runContestScheduleTask(stale);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('reclaims an expired auto-hide paper when settings extend it after the worker has released it', async () => {
        const docId = new ObjectId();
        Object.assign(currentContest, {
            docId, rule: 'contest', setConfig: createDraftConfig('contest'), pids: [11, 22], autoHide: true,
            beginAt: new Date('2020-01-01T00:00:00Z'), endAt: new Date('2020-01-01T02:00:00Z'),
            autoHideProblemPids: [], autoHidePendingPids: [],
        });
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: false });
        const { revision, settings } = currentContest.setConfig;
        const basic = { title: 'Contest', content: '', beginAt: '2099-01-01T00:00:00Z', endAt: '2099-01-01T02:00:00Z', maintainer: [], hidden: false };
        const handler = Object.assign(new SettingsHandler(), {
            domain: { _id: 'system' }, user: makeUser(), args: {}, response: {}, checkPriv() {},
            checkPerm(perm: bigint) { if (!this.user.hasPerm(perm)) throw new TestPermissionError(); },
            request: { body: { basic, settings, expectedRevision: revision } },
        });
        await handler.post('system', 'exam', String(docId));
        expect(calls.problemEdits.map((args) => [args[1], args[2].hidden])).to.deep.equal([[11, true], [22, true]]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([11, 22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(scheduleTasks.map((task) => task.pids)).to.deep.equal([[11, 22]]);
    });

    it('keeps a stale schedule on save failure and reschedules it from authoritative contest state before unhide', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: false });
        const oldEndAt = new Date('2099-01-01T02:00:00Z');
        scheduleTasks.push({
            _id: 'existing-schedule',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            executeAfter: oldEndAt,
        });
        failScheduleAdd = true;

        const error = await captureFailure(() => update(makeHandler(), '11,22', '2099-01-02'));

        expect(error?.message).to.equal('schedule add failed');
        expect(scheduleTasks.map((task) => task._id)).to.deep.equal(['existing-schedule']);
        expect(calls.scheduleDeletes).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);

        failScheduleAdd = false;
        await (contestModule as any).runContestScheduleTask(scheduleTasks[0]);

        expect(scheduleTasks).to.have.length(1);
        expect(scheduleTasks[0]._id).not.to.equal('existing-schedule');
        expect(scheduleTasks[0].executeAfter.getTime()).to.equal(currentContest.endAt.getTime());
        expect(scheduleTasks[0].executeAfter.getTime()).to.be.greaterThan(oldEndAt.getTime());
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('keeps the worker-created interval retry when contest loading fails before visibility work', async () => {
        const retry = {
            _id: 'worker-interval-retry',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            pids: [11, 22],
            executeAfter: new Date(Date.now() + 60_000),
            interval: [1, 'minute'],
        };
        scheduleTasks.push(retry);
        contestGetError = new Error('contest read failed');

        const error = await captureFailure(() =>
            (contestModule as any).runContestScheduleTask({
                ...retry,
                _id: 'popped-task',
                executeAfter: new Date(),
            }),
        );

        expect(error).to.equal(contestGetError);
        expect(scheduleTasks).to.deep.equal([retry]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('keeps the interval retry when authoritative stale-task rescheduling fails', async () => {
        const retry = {
            _id: 'worker-interval-retry',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            pids: [11, 22],
            executeAfter: new Date(Date.now() + 60_000),
            interval: [1, 'minute'],
        };
        scheduleTasks.push(retry);
        Object.assign(currentContest, {
            autoHide: true,
            autoHideProblemPids: [11, 22],
            endAt: new Date('2099-01-01T02:00:00Z'),
        });
        failScheduleAdd = true;

        const error = await captureFailure(() =>
            (contestModule as any).runContestScheduleTask({
                ...retry,
                _id: 'popped-task',
                executeAfter: new Date('2020-01-01T02:00:00Z'),
            }),
        );

        expect(error?.message).to.equal('schedule add failed');
        expect(scheduleTasks).to.deep.equal([retry]);
        expect(calls.scheduleDeletes).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('persists and retries the exact remaining problems when scheduled auto-unhide fails', async () => {
        allowCanonicalProblemEdit = true;
        failCanonicalProblemEditPid = 22;
        for (const pid of [11, 22, 33]) problemDocs.set(pid, { domainId: 'system', docId: pid, hidden: true });
        Object.assign(currentContest, {
            autoHide: true,
            autoHidePendingPids: [],
            endAt: new Date('2020-01-01T02:00:00Z'),
            pids: [11, 22, 33],
        });

        const firstError = await captureFailure(() =>
            (contestModule as any).runContestScheduleTask({
                type: 'schedule',
                subType: 'contest',
                domainId: 'system',
                tid: 'contest',
                operation: ['unhide'],
                executeAfter: new Date('2020-01-01T02:00:00Z'),
            }),
        );

        expect(firstError).to.be.instanceOf(UnexpectedProblemWrite);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden, problemDocs.get(33)?.hidden]).to.deep.equal([false, true, true]);
        expect(scheduleTasks).to.have.length(1);
        expect(scheduleTasks[0].pids).to.deep.equal([22, 33]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([22, 33]);

        failCanonicalProblemEditPid = null;
        const retryTask = scheduleTasks.shift();
        await (contestModule as any).runContestScheduleTask(retryTask);

        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden, problemDocs.get(33)?.hidden]).to.deep.equal([false, false, false]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(scheduleTasks).to.deep.equal([]);
    });

    it('retains an automatic interval retry and exact marker when recovery rescheduling also fails', async () => {
        allowCanonicalProblemEdit = true;
        failCanonicalProblemEditPid = 22;
        failScheduleAdd = true;
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, hidden: true });
        Object.assign(currentContest, {
            autoHide: true,
            autoHidePendingPids: [],
            autoHideProblemPids: [11, 22],
            endAt: new Date('2020-01-01T02:00:00Z'),
            pids: [11, 22],
        });
        const retry = {
            _id: 'worker-interval-retry',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            pids: [11, 22],
            executeAfter: new Date(Date.now() + 60_000),
            interval: [1, 'minute'],
        };
        scheduleTasks.push(retry);

        const error = await captureFailure(() =>
            (contestModule as any).runContestScheduleTask({
                ...retry,
                _id: 'popped-task',
                executeAfter: new Date('2020-01-01T02:00:00Z'),
            }),
        );

        expect(error).to.be.instanceOf(AggregateError);
        expect(scheduleTasks).to.deep.equal([retry]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([22]);
    });

    it('cleans the retained retry when its contest has already been deleted', async () => {
        const retry = {
            _id: 'worker-interval-retry',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            pids: [11, 22],
            executeAfter: new Date(Date.now() + 60_000),
            interval: [1, 'minute'],
        };
        scheduleTasks.push(retry);
        contestGetError = Object.assign(new Error('contest missing'), { name: 'ContestNotFoundError' });

        const error = await captureFailure(() =>
            (contestModule as any).runContestScheduleTask({
                ...retry,
                _id: 'claimed-task',
                executeAfter: new Date(),
            }),
        );

        expect(error).to.equal(null);
        expect(scheduleTasks).to.deep.equal([]);
        expect(calls.scheduleDeletes).to.have.length(1);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    async function assertExpiredAutoHideReactivation(ordering: 'worker-first' | 'edit-first') {
        allowCanonicalProblemEdit = true;
        for (const pid of [11, 22]) problemDocs.set(pid, { domainId: 'system', docId: pid, owner: 42, allowed: true, hidden: true });
        const expired = {
            autoHide: true,
            autoHidePendingPids: [],
            beginAt: new Date('2020-01-01T00:00:00Z'),
            endAt: new Date('2020-01-01T02:00:00Z'),
            pids: [11, 22],
        };
        Object.assign(currentContest, expired);
        const handler = makeHandler({ ...currentContest });
        const staleTask = {
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
            executeAfter: expired.endAt,
        };

        if (ordering === 'worker-first') await (contestModule as any).runContestScheduleTask(staleTask);
        await update(handler);
        if (ordering === 'edit-first') await (contestModule as any).runContestScheduleTask(staleTask);

        expect(calls.problemEdits.filter((args) => args[2]?.hidden === true).map((args) => args[1])).to.deep.equal([11, 22]);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([true, true]);
    }

    it('re-hides every selected problem when an expired autoHide contest is extended after its worker ran', () =>
        assertExpiredAutoHideReactivation('worker-first'));

    it('keeps every selected problem hidden when an expired autoHide contest is extended before its worker runs', () =>
        assertExpiredAutoHideReactivation('edit-first'));

    it('unhides removed problems and hides replacements before narrowing the tracked set', async () => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        problemDocs.set(33, { domainId: 'system', docId: 33, owner: 42, allowed: true, hidden: false });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];

        await update(handler, '22,33');

        expect(calls.problemEdits.map((args) => [args[1], args[2]])).to.deep.equal([
            [11, { hidden: false }],
            [33, { hidden: true }],
        ]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([22, 33]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
    });

    it('rejects removing an auto-hidden problem the actor cannot publish before any write', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, allowed: false, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];

        const error = await captureFailure(() => update(handler, '22'));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.scheduleAdds).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('rejects disabling autoHide without problem-edit permission before any write', async () => {
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];
        handler.user.hasPerm = (perm: bigint) => perm === PERM.PERM_EDIT_CONTEST_SELF;

        const error = await captureFailure(() => update(handler, '11,22', '2099-01-01', false));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.permissionChecks).to.deep.equal([PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_PROBLEM]);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.scheduleAdds).to.deep.equal([]);
        expect(calls.scheduleDeletes).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('rejects extending an active autoHide schedule without problem-edit permission', async () => {
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];
        handler.user.hasPerm = (perm: bigint) => perm === PERM.PERM_EDIT_CONTEST_SELF;

        const error = await captureFailure(() => update(handler, '11,22', '2099-01-02', true));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.permissionChecks).to.deep.equal([PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_PROBLEM]);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.scheduleAdds).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('loads namespace identity and allows its manager to extend the tracked hide schedule', async () => {
        problemDocs.set(11, {
            domainId: 'system',
            docId: 11,
            owner: 7,
            allowed: false,
            hidden: true,
            pidNamespaceId: 'course-os',
        });
        problemDocs.set(22, {
            domainId: 'system',
            docId: 22,
            owner: 7,
            allowed: false,
            hidden: true,
            pidNamespaceId: 'course-os',
        });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];
        handler.user._pidNamespaceManagerIds.add('course-os');

        await update(handler, '11,22', '2099-01-02', true);

        expect(calls.getListProjections).to.have.length(1);
        expect(calls.getListProjections[0]).to.include('pidNamespaceId');
        expect(calls.publishes.map(({ pdoc }) => pdoc.docId)).to.deep.equal([11, 22]);
        expect(handler.response.redirect).to.equal('/contest/contest');
    });

    it('canonically clears expired pending hides before deleting the schedule and marker', async () => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHidePendingPids = [11, 22];
        scheduleTasks.push({
            _id: 'expired-schedule',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
        });

        await update(handler, '11,22', '2020-01-01');

        expect(calls.problemEdits.map((args) => [args[1], args[2]])).to.deep.equal([
            [11, { hidden: false }],
            [22, { hidden: false }],
        ]);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([false, false]);
        expect(calls.contestEdits[0][2].autoHidePendingPids).to.deep.equal([11, 22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(scheduleTasks).to.deep.equal([]);
    });

    it('preserves the expired marker and schedule when canonical cleanup fails', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHidePendingPids = [11];
        scheduleTasks.push({
            _id: 'expired-schedule',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
        });

        const error = await captureFailure(() => update(handler, '11,22', '2020-01-01'));

        expect(error).to.be.instanceOf(UnexpectedProblemWrite);
        expect(calls.contestEdits).to.have.length(1);
        expect(calls.contestEdits[0][2].autoHidePendingPids).to.deep.equal([11, 22]);
        expect(calls.scheduleDeletes).to.deep.equal([]);
        expect(scheduleTasks.map((task) => task._id)).to.deep.equal(['expired-schedule']);
        expect(currentContest.autoHidePendingPids).to.deep.equal([11, 22]);
    });

    async function assertCompletedAutoHideCleanup(transition: 'expired' | 'disabled') {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHidePendingPids = [];
        scheduleTasks.push({
            _id: `${transition}-schedule`,
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
        });

        await update(handler, '11,22', transition === 'expired' ? '2020-01-01' : '2099-01-01', transition !== 'disabled');

        expect(calls.problemEdits.map((args) => [args[1], args[2]])).to.deep.equal([
            [11, { hidden: false }],
            [22, { hidden: false }],
        ]);
        expect(calls.contestEdits[0][2].autoHidePendingPids).to.deep.equal([11, 22]);
        expect(currentContest.autoHidePendingPids).to.deep.equal([]);
        expect(scheduleTasks).to.deep.equal([]);
    }

    it('canonically unhides a completed autoHide batch before deleting its schedule when expired', () => assertCompletedAutoHideCleanup('expired'));

    it('canonically unhides a completed autoHide batch before deleting its schedule when disabled', () => assertCompletedAutoHideCleanup('disabled'));

    it('treats an explicit empty tracked set as completed when an unprivileged owner edits ordinary fields after expiry', async () => {
        const handler = makeHandler();
        Object.assign(handler.tdoc, {
            autoHide: true,
            autoHidePendingPids: [],
            autoHideProblemPids: [],
            beginAt: new Date('2020-01-01T00:00:00Z'),
            endAt: new Date('2020-01-01T02:00:00Z'),
        });
        handler.user.hasPerm = (perm: bigint) => perm === PERM.PERM_EDIT_CONTEST_SELF;

        await update(handler, '11,22', '2020-01-01', true);

        expect(calls.permissionChecks).to.deep.equal([PERM.PERM_EDIT_CONTEST_SELF]);
        expect(calls.problemEdits).to.deep.equal([]);
        expect(currentContest.autoHideProblemPids).to.deep.equal([]);
        expect(handler.response.redirect).to.equal('/contest/contest');
    });

    it('publishes every tracked problem before deleting its contest and schedule', async () => {
        allowCanonicalProblemEdit = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true, hidden: true });
        scheduleTasks.push({
            _id: 'contest-unhide',
            type: 'schedule',
            subType: 'contest',
            domainId: 'system',
            tid: 'contest',
            operation: ['unhide'],
        });
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [11, 22];

        // canDeleteTeachContainer reads the real permission catalog outside the handler fixture.
        handler.user.hasPerm = (perm: bigint) => perm === RealPerm.PERM_EDIT_CONTEST_SELF || perm === PERM.PERM_EDIT_PROBLEM;
        await handler.postDelete('forged-domain', 'contest');

        expect(calls.events).to.deep.equal(['publish:11', 'publish:22', 'problem.edit:11', 'problem.edit:22', 'contest.del']);
        expect([problemDocs.get(11)?.hidden, problemDocs.get(22)?.hidden]).to.deep.equal([false, false]);
        expect(calls.contestDeletes).to.deep.equal([['system', 'contest']]);
        expect(scheduleTasks).to.deep.equal([]);
        expect(handler.response.redirect).to.equal('/contest/contest');
    });

    it('does not rewrite grandfathered problems when autoHide is already enabled and the selection is unchanged', async () => {
        const handler = makeHandler();
        handler.tdoc.autoHide = true;
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 7, allowed: false });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 8, allowed: false });

        await update(handler);

        expect(calls.getLists).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
        expect(calls.contestEdits).to.have.length(2);
    });

    it('rejects a grandfathered unauthorized target before any contest or problem write', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 7, allowed: false });
        const error = await captureFailure(() => update(makeHandler()));
        expect(error?.name).to.equal('PermissionError');
        expect(calls.selections[0].existingPids).to.deep.equal([11, 22]);
        expect(calls.getLists).to.deep.equal([{ domainId: 'system', pids: [11, 22] }]);
        expect(calls.events).to.deep.equal(['publish:11', 'publish:22']);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('gives missing and unauthorized autoHide targets the same error and zero writes', async () => {
        const run = async (second: any) => {
            for (const value of Object.values(calls)) value.length = 0;
            problemDocs.clear();
            problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true });
            if (second) problemDocs.set(22, second);
            return captureFailure(() => update(makeHandler()));
        };
        const missing = await run(null);
        const unauthorized = await run({ domainId: 'system', docId: 22, owner: 7, allowed: false });
        expect(missing?.name).to.equal('PermissionError');
        expect(unauthorized?.name).to.equal('PermissionError');
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('rejects managed maintainer autoHide before the contest is persisted', async () => {
        problemDocs.set(11, {
            domainId: 'system',
            docId: 11,
            owner: 7,
            allowed: true,
            authoringMode: 'managed',
            publishAllowed: false,
        });
        problemDocs.set(22, { domainId: 'system', docId: 22, owner: 42, allowed: true });

        const error = await captureFailure(() => update(makeHandler()));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.events).to.deep.equal(['publish:11', 'publish:22']);
        expect(calls.contestEdits).to.deep.equal([]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('retains locked ordinary problems and only requests a guarded reveal after unlock', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, hidden: true, lockHidden: true });
        allowCanonicalProblemEdit = true;
        await contestModule.autoUnhideContestProblem('system', 'contest-1', 11);
        expect(calls.problemEdits).to.deep.equal([]);
        expect(problemDocs.get(11).hidden).to.equal(true);

        problemDocs.get(11).lockHidden = false;
        await contestModule.autoUnhideContestProblem('system', 'contest-1', 11);
        expect(calls.problemEdits).to.deep.equal([['system', 11, { hidden: false }, { autoUnhide: true }]]);
        expect(problemDocs.get(11).hidden).to.equal(false);
    });

    it('routes a confirmed managed contest problem through the canonical auto-reveal service', async () => {
        problemDocs.set(11, {
            domainId: 'system',
            docId: 11,
            authoringMode: 'managed',
            managedAuthoring: { metadataStatus: 'confirmed' },
            hidden: true,
            structureLockedAt: new Date('2026-07-23T04:06:16.019Z'),
        });

        await contestModule.autoUnhideContestProblem('system', 'contest-1' as any, 11);

        expect(calls.managedAutoReveals).to.deep.equal([{ domainId: 'system', docId: 11, contestId: 'contest-1' }]);
        expect(calls.problemEdits).to.deep.equal([]);
    });

    it('fail-safe skips non-managed problems missing a published public mindmap node so subsequent contest problems still unhide', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, hidden: true, lockHidden: false });
        problemDocs.set(12, { domainId: 'system', docId: 12, hidden: true, lockHidden: false });
        currentContest = {
            docId: 'contest-fail-safe',
            domainId: 'system',
            pids: [11, 12],
            autoHide: true,
            endAt: new Date(Date.now() - 60_000),
            autoHidePendingPids: [11, 12],
            autoHideProblemPids: [11, 12],
        };
        allowCanonicalProblemEdit = true;
        const originalEdit = problemStub.edit;
        problemStub.edit = async (...args: any[]) => {
            calls.problemEdits.push(args);
            if (args[1] === 11) {
                const err = new Error('missing published public mindmap node');
                err.name = 'PUBLIC_MINDMAP_NODE_REQUIRED';
                throw err;
            }
            Object.assign(problemDocs.get(args[1]), args[2]);
        };
        try {
            await contestModule.runContestScheduleTask({
                domainId: 'system',
                tid: 'contest-fail-safe',
                operation: ['unhide'],
            });
            // Problem 11 stayed hidden without aborting; problem 12 unhid cleanly
            expect(problemDocs.get(11).hidden).to.equal(true);
            expect(problemDocs.get(12).hidden).to.equal(false);
            expect(calls.problemEdits.map((call) => call[1])).to.deep.equal([11, 12]);
        } finally {
            problemStub.edit = originalEdit;
        }
    });
});

describe('permission error domain-join routing', () => {
    const permissionError = new RealPermissionError(1n);

    it('keeps the raw permission bit unchanged while preparing display metadata', () => {
        expect(permissionError.params).to.deep.equal([1n]);
        expect(permissionError.msg()).to.equal("You don't have the required permission ({0}) in this domain.");
        expect(permissionError.params).to.deep.equal([1n]);
    });

    it('keeps an already joined administrator on the real error path', () => {
        const route = classifyPermissionErrorRoute({ _id: 2, _dudoc: { join: true }, hasPriv: () => true }, permissionError);
        expect(route).to.equal('error');
    });

    it('sends an ordinary unjoined user to the domain join flow', () => {
        const route = classifyPermissionErrorRoute({ _id: 7, _dudoc: { join: false }, hasPriv: () => false }, permissionError);
        expect(route).to.equal('domain_join');
    });

    it('keeps an unjoined all-domain manager on the real error path', () => {
        const checkedPrivileges: bigint[][] = [];
        const route = classifyPermissionErrorRoute(
            {
                _id: 2,
                _dudoc: { join: false },
                hasPriv: (...privileges: bigint[]) => {
                    checkedPrivileges.push(privileges);
                    return true;
                },
            },
            permissionError,
        );
        expect(route).to.equal('error');
        expect(checkedPrivileges).to.deep.equal([[RealPriv.PRIV_MANAGE_ALL_DOMAIN]]);
    });
});

describe('contest detail authoritative domain', () => {
    const tid = { toHexString: () => 'contest' } as any;

    it('keeps detail owner/problem reads in the handler domain when the method domain is forged', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true });
        const handler = makeDetailHandler((contestModule as any).ContestDetailHandler);
        handler.user.hasPerm = (perm: bigint) => perm === RealPerm.PERM_EDIT_CONTEST_SELF;

        await handler.__prepare('forged-domain', tid);
        await handler.get('forged-domain', tid);

        expect(handler.teachAccess.role).to.equal('owner');
        expect(handler.response.body.canManageContest).to.equal(true);
        expect(calls.modelDomains.map((call) => call.model)).to.include.members([
            'contest.get',
            'contest.getStatus',
            'user.getList',
            'problem.getList',
        ]);
        expect(calls.modelDomains.filter((call) => call.domainId !== 'system')).to.deep.equal([]);
        expect(handler.response.body.tdoc).to.deep.equal(currentContest);
    });

    it('keeps problem-list problem/user/clarification reads in the handler domain for exam-mode reuse', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true });
        const handler = makeDetailHandler((contestModule as any).ContestProblemListHandler);
        handler.liveStatsEnabled = false;

        await handler.__prepare('forged-domain', tid);
        await handler.get('forged-domain', tid);

        expect(calls.modelDomains.map((call) => call.model)).to.include.members(['problem.getList', 'user.getList', 'contest.getMultiClarification']);
        expect(calls.modelDomains.filter((call) => call.domainId !== 'system')).to.deep.equal([]);
        expect(handler.response.body.pdict).to.be.an('object');
    });

    it('contains no inherited contest handler model path that consumes a raw method domain', () => {
        const source = readFileSync(contestPath, 'utf8');
        const sections = [
            ['export class ContestDetailHandler', 'export class ContestPrintHandler'],
            ['export class ContestPrintHandler', 'interface ContestLiveStat'],
            ['export class ContestProblemListHandler', 'export class ContestEditHandler'],
            ['export class ContestManagementHandler', 'class ContestClarificationHandler'],
            ['class ContestClarificationHandler', 'export class ContestFileDownloadHandler'],
            ['export class ContestFileDownloadHandler', 'export class ContestUserHandler'],
            ['export class ContestUserHandler', 'export class ContestBalloonHandler'],
            ['export class ContestBalloonHandler', 'interface BuiltinInput'],
            ['export class ContestScoreboardHandler', 'class ScoreboardService'],
        ];
        for (const [start, end] of sections) {
            const body = source.slice(source.indexOf(start), source.indexOf(end));
            expect(body, start).not.to.match(/async\s+\w+\s*\(\s*(?:\{\s*)?domainId\b/);
            expect(body, start).not.to.match(/(?:contest|problem|user|discussion|record)\.\w+\(\s*_domainId\b/);
            if (/(?:contest|problem|user|discussion|record)\.\w+\(\s*domainId\b/.test(body)) {
                expect(body, start).to.include('const domainId = this.authoritativeDomainId()');
            }
        }
    });

    it('keeps exam-mode contest subclasses from forwarding a raw method domain', () => {
        const source = readFileSync(paperPath, 'utf8');
        const sections = [
            ['class ExamModeProblemListHandler', 'class ExamModeAnnouncementsHandler'],
            ['class ExamModeAnnouncementsHandler', 'class ExamModeProblemDetailHandler'],
            ['class ExamModeProblemDetailHandler', 'class ExamModeScoreboardHandler'],
            ['class ExamModeScoreboardHandler', 'class ExamModePrintHandler'],
            ['class ExamModePrintHandler', 'class ExamModeRecordDetailHandler'],
        ];
        for (const [start, end] of sections) {
            const body = source.slice(source.indexOf(start), source.indexOf(end));
            expect(body, start).not.to.match(/async\s+\w+\s*\(\s*(?:\{\s*)?domainId\b/);
            expect(body, start).not.to.match(/ensureExamModeAccess\(this,\s*_?domainId\b/);
        }
        expect(source).to.include('function bounceExamOverview');
        expect(source).to.include('!canManageContest && (contest.isNotStarted(this.tdoc) || (!tsdoc?.attend && !contest.isDone(this.tdoc)))');
        const ranking = source.slice(source.indexOf('class ExamModeScoreboardHandler'), source.indexOf('class ExamModePrintHandler'));
        expect(ranking).to.include('!(await contest.canShowScoreboardForUser.call(this, this.tdoc, true))');
        const printBody = source.slice(source.indexOf('class ExamModePrintHandler'), source.indexOf('class ExamModeProblemSubmitHandler'));
        expect(printBody).to.include('!this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !tsdoc?.attend');
        expect(printBody).not.to.include('isAdminBypass');
    });
});

describe('contest hidden problem table reads', () => {
    const tid = { toHexString: () => 'contest' } as any;

    function contestSourceSection(start: string, end: string) {
        const source = readFileSync(contestPath, 'utf8');
        return source.slice(source.indexOf(start), source.indexOf(end));
    }

    it('routes ContestProblemListHandler through contest-membership after the live/attend gates', () => {
        const listBody = contestSourceSection('export class ContestProblemListHandler', 'export class ContestEditHandler');
        expect(listBody).to.include("kind: 'contest-membership'");
        expect(listBody).to.include('problemViewReadFace(');
        expect(listBody).to.include('readContestProblemTable(');
        expect(listBody).to.include('canManageContest = this.canManageLoadedContest()');
        expect(listBody).to.include('if (contest.isNotStarted(this.tdoc) && !canManageContest) throw new ContestNotLiveError');
        expect(listBody).to.include('!this.tsdoc?.attend && !this.staffSchoolContestView && !contest.isDone(this.tdoc) && !canManageContest');
        expect(listBody).not.to.match(/const canViewAllContestProblems/);
        expect(listBody).not.to.include('PRIV.PRIV_EDIT_SYSTEM');
        expect(listBody).not.to.match(/async GET\(/);
    });

    it('keeps the detail table closed for an attendee until the contest starts', async (t) => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, hidden: true, title: 'Hidden' });
        currentStatus = { attend: 1 };
        t.mock.method(contestStub, 'isDone', () => false);
        t.mock.method(contestStub, 'isNotStarted', () => currentContest.beginAt > new Date());
        const detail = makeDetailHandler(contestModule.ContestDetailHandler);
        detail.user = { ...makeSystemAdminViewer(), hasPriv: () => false };
        await detail.__prepare('system', tid);
        await detail.get('system', tid);
        expect(detail.response.body.canManageContest).to.equal(false);
        expect(detail.response.body.pids).to.deep.equal([]);
        expect(detail.response.body.pdict).to.deep.equal({});
        expect(calls.getLists).to.have.length(0);
        expect(calls.getListViewableAuthorized).to.have.length(0);

        currentContest.beginAt = new Date(Date.now() - 1000);
        await detail.__prepare('system', tid);
        await detail.get('system', tid);
        expect(detail.response.body.canManageContest).to.equal(false);
        expect(detail.response.body.pids).to.deep.equal([11]);
        expect(detail.response.body.pdict[11]?.title).to.equal('Hidden');
        expect(calls.getLists).to.have.length(1);
        expect(calls.problemViewReadFaces).to.deep.equal([]);
    });

    it('uses the resolved system admin role for hidden problems on both list and detail', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true, title: 'Hidden' });
        currentStatus = null;

        const listHandler = makeDetailHandler((contestModule as any).ContestProblemListHandler);
        listHandler.liveStatsEnabled = false;
        listHandler.user = makeSystemAdminViewer();
        await listHandler.__prepare('forged-domain', tid);
        await listHandler.get('forged-domain', tid);

        expect(calls.problemViewReadFaces).to.deep.equal([{ kind: 'contest-membership', owner: 42, attend: null }]);
        expect(calls.getLists).to.have.length(1);
        expect(calls.getListViewableAuthorized).to.have.length(0);
        expect(listHandler.response.body.pdict[11]?.title).to.equal('Hidden');
        expect(listHandler.response.body.visiblePids).to.deep.equal([11]);

        calls.getLists.length = 0;
        calls.getListViewableAuthorized.length = 0;
        calls.problemViewReadFaces.length = 0;
        calls.modelDomains.length = 0;

        const detailHandler = makeDetailHandler((contestModule as any).ContestDetailHandler);
        detailHandler.user = makeSystemAdminViewer();
        await detailHandler.__prepare('forged-domain', tid);
        await detailHandler.get('forged-domain', tid);

        expect(detailHandler.teachAccess.role).to.equal('admin');
        expect(calls.problemViewReadFaces).to.deep.equal([]);
        expect(calls.getLists).to.have.length(1);
        expect(calls.getListViewableAuthorized).to.have.length(0);
        expect(detailHandler.response.body.canManageContest).to.equal(true);
        expect(detailHandler.response.body.pdict[11]?.title).to.equal('Hidden');
        expect(detailHandler.response.body.pids).to.deep.equal([11]);
    });

    it('still hides hidden contest problems from an ordinary outsider on both faces', async () => {
        problemDocs.set(11, { domainId: 'system', docId: 11, owner: 42, allowed: true, hidden: true, title: 'Hidden' });
        currentStatus = null;
        const outsider = {
            ...makeSystemAdminViewer(),
            hasPriv: () => false,
        };

        const listHandler = makeDetailHandler((contestModule as any).ContestProblemListHandler);
        listHandler.liveStatsEnabled = false;
        listHandler.user = outsider;
        await listHandler.__prepare('forged-domain', tid);
        await listHandler.get('forged-domain', tid);
        expect(calls.problemViewReadFaces[0]?.kind).to.equal('contest-membership');
        expect(calls.getListViewableAuthorized).to.have.length(1);
        expect(calls.getLists).to.have.length(0);
        expect(listHandler.response.body.pdict).to.deep.equal({});
        expect(listHandler.response.body.visiblePids).to.deep.equal([]);

        calls.getLists.length = 0;
        calls.getListViewableAuthorized.length = 0;

        const detailHandler = makeDetailHandler((contestModule as any).ContestDetailHandler);
        detailHandler.user = outsider;
        await detailHandler.__prepare('forged-domain', tid);
        await detailHandler.get('forged-domain', tid);
        expect(calls.getListViewableAuthorized).to.have.length(1);
        expect(calls.getLists).to.have.length(0);
        expect(detailHandler.response.body.pdict).to.deep.equal({});
        expect(detailHandler.response.body.pids).to.deep.equal([]);
    });
});

describe('P1 T06-C-02 & T06-D-03: liveStats freeze/status filter & ghost scoreboard view gate', () => {
    function loadIsolatedContestHandler(options: {
        tdoc: Record<string, unknown>;
        aggregateRows?: (match: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
        isLocked?: (tdoc: Record<string, unknown>) => boolean;
        isDone?: (tdoc: Record<string, unknown>) => boolean;
        canShowScoreboardForUser?: (this: any, tdoc: Record<string, unknown>, allowPermOverride?: boolean) => Promise<boolean>;
    }) {
        (global as any).Hydro ||= {};
        (global as any).Hydro.model ||= {};
        (global as any).Hydro.module ||= {};
        (global as any).Hydro.module.hash ||= {};
        (global as any).Hydro.ui ||= {};
        (global as any).Hydro.error ||= {};
        (global as any).Hydro.locales ||= {};
        const modPath = require.resolve('../src/handler/contest.ts');
        const prevCache = require.cache[modPath];
        const prevLoad = Module._load;
        const registeredViews: Record<string, {
            id: string;
            name: string;
            checker?: () => boolean;
            display: (args: Record<string, unknown>) => Promise<void>;
            supportedRules: string[];
        }> = {};
        const aggregateMatches: Array<Record<string, unknown>> = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/bus' || request === '../service/db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}), ranked: async (d: unknown[]) => d.map((x, i) => [i + 1, x]) } };
            }
            if (parent?.filename === modPath) {
                if (request === '../context') {
                    return {
                        Context: class {},
                        Service: class {
                            ctx: unknown;
                            constructor(ctx: unknown) { this.ctx = ctx; }
                        },
                    };
                }
                if (request === '../service/server') {
                    return {
                        Handler: class {},
                        param: () => () => undefined,
                        post: () => () => undefined,
                        Type: class {},
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/builtin') {
                    return { PERM: RealPerm, PRIV: RealPriv, STATUS: { STATUS_ACCEPTED: 1, STATUS_CANCELED: 9, STATUS_IGNORED: 30 } };
                }
                if (request === '../model/contest') {
                    return {
                        RULES: { acm: { hidden: false, TEXT: 'ACM', features: ['scoreboard'] }, exam: { hidden: false, TEXT: 'Exam' } },
                        usesAcmScoring: () => true,
                        get: async () => ({ ...options.tdoc }),
                        getStatus: async () => ({ attend: 1 }),
                        getMultiClarification: async () => [],
                        isDone: (doc: Record<string, unknown>) => (options.isDone ? options.isDone(doc) : false),
                        isNotStarted: () => false,
                        isOngoing: () => true,
                        isLocked: (doc: Record<string, unknown>) => options.isLocked ? options.isLocked(doc) : Boolean(doc.lockAt && !doc.unlocked),
                        isClientRequired: () => false,
                        isClientFinished: () => false,
                        getParticipationMode: (doc: Record<string, unknown>) => doc.participationMode || 'individual',
                        canShowSelfRecordForUser: async () => false,
                        canShowScoreboardForUser(doc: Record<string, unknown>, allowPermOverride?: boolean) {
                            return options.canShowScoreboardForUser
                                ? options.canShowScoreboardForUser.call(this, doc, allowPermOverride)
                                : Promise.resolve(true);
                        },
                        getScoreboard: async () => [options.tdoc, [[{ type: 'rank', value: '#' }, { type: 'user', value: 'U' }]], {}, {}],
                    };
                }
                if (request === '../model/problem') {
                    return {
                        PROJECTION_CONTEST_LIST: ['docId', 'title'],
                        async getList(_d: string, pids: number[]) {
                            return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `P${pid}` }]));
                        },
                        async getListViewableAuthorized(_d: string, pids: number[]) {
                            return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `P${pid}` }]));
                        },
                    };
                }
                if (request === '../model/user') {
                    return { __esModule: true, default: { getList: async () => ({}), listGroup: async () => [] } };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {
                                aggregate(pipeline: Array<Record<string, unknown>>) {
                                    const matchStage = pipeline.find((s) => '$match' in s) as { $match: Record<string, unknown> } | undefined;
                                    const match = matchStage?.$match ?? {};
                                    aggregateMatches.push(match);
                                    return {
                                        toArray: async () => (options.aggregateRows ? options.aggregateRows(match) : []),
                                    };
                                },
                            },
                            getMulti() {
                                return {
                                    project() { return this; },
                                    sort() { return this; },
                                    toArray: async () => [],
                                };
                            },
                            getList: async () => ({}),
                        },
                    };
                }
                if (request === '../model/contest-team') return { countActiveTeams: async () => 0 };
                if (request === '../model/exam-control') {
                    return {
                        resolveContestAfterDeadlineState: async () => ({ open: false, bufferEndAt: new Date(), blockingCount: 0, latestBlockingDeadline: null }),
                        hasActiveExtendedRoundForUser: async () => false,
                        getParticipantControl: async () => null,
                        computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false }),
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        resolveTeachCapabilitiesForContestDoc: async (_d: string, actor: { _id: number; own: (doc: unknown) => boolean; hasPriv: (p: number) => boolean }) => {
                            const isOwner = actor.own(options.tdoc) || actor.hasPriv(RealPriv.PRIV_EDIT_SYSTEM);
                            return {
                                role: isOwner ? 'owner' : 'none',
                                canView: isOwner,
                                canViewGrades: isOwner,
                                canViewRoster: isOwner,
                                canOperateRuntime: isOwner,
                                canEditContent: isOwner,
                            };
                        },
                        isActiveTeachCollaboratorForContestDoc: async () => false,
                        canManageTeachContainer: (actor: { own: (doc: unknown) => boolean; hasPriv: (p: number) => boolean }, _type: string, doc: unknown) =>
                            actor.own(doc) || actor.hasPriv(RealPriv.PRIV_EDIT_SYSTEM),
                    };
                }
                if (request === '../lib/container-visibility') {
                    return { decideContainerVisibility: async () => 'allow' };
                }
                if (request === '../lib/course-exam-gate') {
                    return { assertCourseExamWatchGate: async () => undefined };
                }
                if (request.startsWith('../model/')) return genericModel;
            }
            return prevLoad.call(this, request, parent, isMain);
        };

        let mod: typeof import('../src/handler/contest');
        let scoreboardService: { getAvailableViews: (rule: string, handler?: unknown) => Record<string, string> } | undefined;
        try {
            delete require.cache[modPath];
            mod = require(modPath);
            const fakeScoreboard = {
                addView(id: string, name: string, _args: unknown, opts: { checker?: () => boolean; display: (args: Record<string, unknown>) => Promise<void>; supportedRules: string[] }) {
                    registeredViews[id] = { id, name, ...opts };
                },
                getAvailableViews(rule: string, handler?: { tdoc?: Record<string, unknown> }) {
                    return Object.fromEntries(
                        Object.values(registeredViews)
                            .filter((v) => (v.supportedRules.includes(rule) || v.supportedRules.includes('*')) && (!v.checker || !handler || v.checker.call(handler)))
                            .map((v) => [v.id, v.name]),
                    );
                },
            };
            scoreboardService = fakeScoreboard;
            void mod.apply({
                Route: () => undefined,
                worker: { addHandler: () => undefined },
                plugin: () => undefined,
                inject: async (_deps: string[], cb: (arg: { Route: () => void; scoreboard: typeof fakeScoreboard }) => Promise<void> | void) => {
                    await cb({ Route: () => undefined, scoreboard: fakeScoreboard });
                },
            } as never);
        } finally {
            Module._load = prevLoad;
            if (prevCache) require.cache[modPath] = prevCache;
            else delete require.cache[modPath];
        }
        return { mod, aggregateMatches, registeredViews, scoreboardService: scoreboardService! };
    }

    it('T06-C-02: getContestLiveStats excludes STATUS_CANCELED/IGNORED, freezes at lockAt for students, uses separate cache key, and coalesces concurrent misses', async () => {
        const tid = new ObjectId();
        const lockAt = new Date('2026-10-11T12:00:00.000Z');
        const beforeLockRid = ObjectId.createFromTime(Math.floor((lockAt.getTime() - 60_000) / 1000));
        const afterLockRid = ObjectId.createFromTime(Math.floor((lockAt.getTime() + 60_000) / 1000));
        const records = [
            { _id: beforeLockRid, pid: 11, uid: 201, status: 9 },
            { _id: beforeLockRid, pid: 11, uid: 202, status: 30 },
            { _id: afterLockRid, pid: 11, uid: 203, status: 1 },
        ];
        const tdoc = {
            domainId: 'system',
            docId: tid,
            owner: 42,
            rule: 'acm',
            pids: [11],
            beginAt: new Date('2026-10-11T10:00:00.000Z'),
            lockAt,
            endAt: new Date('2026-10-11T15:00:00.000Z'),
        };
        let resolveFirstAgg!: () => void;
        const firstAggGate = new Promise<void>((resolve) => { resolveFirstAgg = resolve; });
        let aggCalls = 0;

        const { mod, aggregateMatches } = loadIsolatedContestHandler({
            tdoc,
            aggregateRows: async (match) => {
                aggCalls += 1;
                if (aggCalls === 1) await firstAggGate;
                const excluded = new Set<number>((match.status as { $nin?: number[] } | undefined)?.$nin ?? []);
                const ltId = (match._id as { $lt?: ObjectId } | undefined)?.$lt;
                const filtered = records.filter((r) => {
                    if (excluded.has(r.status)) return false;
                    if (ltId && r._id.toHexString() >= ltId.toHexString()) return false;
                    return true;
                });
                const acUsers = new Set(filtered.filter((r) => r.status === 1).map((r) => r.uid)).size;
                const triedUsers = new Set(filtered.map((r) => r.uid)).size;
                return triedUsers ? [{ _id: 11, triedUsers, acUsers, totalSubmits: filtered.length, acSubmits: acUsers }] : [];
            },
        });

        const makeListHandler = (uid: number, isOwner: boolean) => {
            const h = new (mod.ContestProblemListHandler as unknown as new () => any)();
            h.domain = { _id: 'system' };
            h.user = {
                _id: uid,
                hasPerm: () => false,
                hasPriv: () => false,
                own: () => isOwner,
            };
            h.tdoc = tdoc;
            h.tsdoc = { attend: 1, startAt: lockAt };
            h.teachAccess = { canView: isOwner, canViewGrades: isOwner, canOperateRuntime: isOwner, canEditContent: isOwner, role: isOwner ? 'owner' : 'none' };
            h.request = { json: false, ip: '127.0.0.1' };
            h.response = { body: {} };
            h.url = () => '/contest';
            return h;
        };

        // Concurrent student requests must coalesce into 1 aggregate query & exclude canceled/ignored + post-lockAt AC
        const s1 = makeListHandler(101, false);
        const s2 = makeListHandler(102, false);
        const p1 = s1.get('system', tid);
        const p2 = s2.get('system', tid);
        await new Promise((r) => setTimeout(r, 10));
        resolveFirstAgg();
        await Promise.all([p1, p2]);

        expect(aggCalls).to.equal(1);
        expect(aggregateMatches[0].status).to.deep.equal({ $nin: [9, 30] });
        expect((aggregateMatches[0]._id as { $lt?: ObjectId })?.$lt?.toHexString()).to.equal(
            ObjectId.createFromTime(Math.floor(lockAt.getTime() / 1000)).toHexString(),
        );
        expect(s1.response.body.liveStats).to.deep.equal({});
        expect(s2.response.body.liveStats).to.deep.equal({});

        // Manager gets a separate cache key (no _id cutoff) and sees the post-lockAt AC
        const mgr = makeListHandler(42, true);
        await mgr.get('system', tid);
        expect(aggCalls).to.equal(2);
        expect(aggregateMatches[1]).not.to.have.property('_id');
        expect(mgr.response.body.liveStats['11']).to.deep.equal({
            acUsers: 1,
            triedUsers: 1,
            acSubmits: 1,
            totalSubmits: 1,
        });
    });

    it('CR3-O2-01: hides liveStats when scoreboard is hidden for student while allowing privileged viewers and ongoing frozen contests', async () => {
        const makeListHandler = (mod: typeof import('../src/handler/contest'), tdoc: Record<string, unknown>, opts: { uid: number; isOwner?: boolean; canViewHiddenScoreboard?: boolean }) => {
            const h = new (mod.ContestProblemListHandler as unknown as new () => any)();
            h.domain = { _id: 'system' };
            h.user = {
                _id: opts.uid,
                hasPerm: (perm: bigint) => Boolean(opts.canViewHiddenScoreboard && perm === RealPerm.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD),
                hasPriv: () => false,
                own: () => Boolean(opts.isOwner),
            };
            h.tdoc = tdoc;
            h.tsdoc = { attend: 1, startAt: new Date(Date.now() - 3600_000) };
            h.teachAccess = {
                canView: Boolean(opts.isOwner),
                canViewGrades: Boolean(opts.isOwner),
                canOperateRuntime: Boolean(opts.isOwner),
                canEditContent: Boolean(opts.isOwner),
                role: opts.isOwner ? 'owner' : 'none',
            };
            h.request = { json: false, ip: '127.0.0.1' };
            h.response = { body: {} };
            h.url = () => '/contest';
            return h;
        };

        // 1. Legacy ACM with keepScoreboardHidden: true after endAt (both without and with lockAt)
        for (const lockAt of [undefined, new Date(Date.now() - 7200_000)]) {
            const tid = new ObjectId();
            const tdoc: Record<string, unknown> = {
                domainId: 'system',
                docId: tid,
                owner: 42,
                rule: 'acm',
                keepScoreboardHidden: true,
                pids: [11],
                beginAt: new Date(Date.now() - 10_800_000),
                endAt: new Date(Date.now() - 3600_000),
                ...(lockAt ? { lockAt } : {}),
            };
            let aggCalls = 0;
            const { mod } = loadIsolatedContestHandler({
                tdoc,
                isDone: () => true,
                canShowScoreboardForUser(this: { user: { own: (d: unknown, allow?: boolean) => boolean; hasPerm: (p: bigint) => boolean } }, doc, allowPermOverride = true) {
                    if (allowPermOverride && (this.user.own(doc, true) || this.user.hasPerm(RealPerm.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD))) {
                        return Promise.resolve(true);
                    }
                    return Promise.resolve(false);
                },
                aggregateRows: async () => {
                    aggCalls += 1;
                    return [{ _id: 11, triedUsers: 1, acUsers: 1, totalSubmits: 1, acSubmits: 1 }];
                },
            });

            const student = makeListHandler(mod, tdoc, { uid: 101 });
            await student.get('system', tid);
            expect(student.response.body.liveStats).to.equal(undefined);
            expect(student.response.body.liveStatsParticipantUnit).to.equal(undefined);
            expect(aggCalls).to.equal(0);

            const owner = makeListHandler(mod, tdoc, { uid: 42, isOwner: true });
            await owner.get('system', tid);
            expect(owner.response.body.liveStats['11']).to.deep.equal({
                acUsers: 1, triedUsers: 1, acSubmits: 1, totalSubmits: 1,
            });
            expect(owner.response.body.liveStatsParticipantUnit).to.equal('user');

            const hiddenViewer = makeListHandler(mod, tdoc, { uid: 102, canViewHiddenScoreboard: true });
            await hiddenViewer.get('system', tid);
            expect(hiddenViewer.response.body.liveStats['11']).to.deep.equal({
                acUsers: 1, triedUsers: 1, acSubmits: 1, totalSubmits: 1,
            });
        }

        // 2. Legacy ACM with keepScoreboardHidden: true and lockAt DURING ongoing contest preserves frozen liveStats
        const ongoingTid = new ObjectId();
        const ongoingLockAt = new Date(Date.now() - 1800_000);
        const ongoingDoc = {
            domainId: 'system',
            docId: ongoingTid,
            owner: 42,
            rule: 'acm',
            keepScoreboardHidden: true,
            pids: [11],
            beginAt: new Date(Date.now() - 7200_000),
            lockAt: ongoingLockAt,
            endAt: new Date(Date.now() + 3600_000),
        };
        const { mod: ongoingMod, aggregateMatches: ongoingMatches } = loadIsolatedContestHandler({
            tdoc: ongoingDoc,
            isDone: () => false,
            canShowScoreboardForUser: async () => true,
            aggregateRows: async () => [{ _id: 11, triedUsers: 1, acUsers: 0, totalSubmits: 1, acSubmits: 0 }],
        });
        const frozenStudent = makeListHandler(ongoingMod, ongoingDoc, { uid: 101 });
        await frozenStudent.get('system', ongoingTid);
        expect(frozenStudent.response.body.liveStats['11']).to.deep.equal({
            acUsers: 0, triedUsers: 1, acSubmits: 0, totalSubmits: 1,
        });
        expect((ongoingMatches[0]._id as { $lt?: ObjectId })?.$lt?.toHexString()).to.equal(
            ObjectId.createFromTime(Math.floor(ongoingLockAt.getTime() / 1000)).toHexString(),
        );

        // 3. When canShowScoreboardForUser returns false for a non-privileged viewer (even before endAt, e.g. restricted viewer), liveStats is omitted while owner still sees it
        const deniedTid = new ObjectId();
        const deniedDoc = {
            domainId: 'system',
            docId: deniedTid,
            owner: 42,
            rule: 'acm',
            keepScoreboardHidden: true,
            pids: [11],
            beginAt: new Date(Date.now() - 3600_000),
            endAt: new Date(Date.now() + 3600_000),
        };
        let deniedAggCalls = 0;
        const { mod: deniedMod } = loadIsolatedContestHandler({
            tdoc: deniedDoc,
            canShowScoreboardForUser(this: { user: { own: (d: unknown, allow?: boolean) => boolean } }, doc, allowPermOverride = true) {
                return Promise.resolve(Boolean(allowPermOverride && this.user.own(doc, true)));
            },
            aggregateRows: async () => {
                deniedAggCalls += 1;
                return [{ _id: 11, triedUsers: 1, acUsers: 1, totalSubmits: 1, acSubmits: 1 }];
            },
        });
        const deniedStudent = makeListHandler(deniedMod, deniedDoc, { uid: 101 });
        await deniedStudent.get('system', deniedTid);
        expect(deniedStudent.response.body.liveStats).to.equal(undefined);
        expect(deniedStudent.response.body.liveStatsParticipantUnit).to.equal(undefined);
        expect(deniedAggCalls).to.equal(0);
        const deniedOwner = makeListHandler(deniedMod, deniedDoc, { uid: 42, isOwner: true });
        await deniedOwner.get('system', deniedTid);
        expect(deniedOwner.response.body.liveStats['11']).to.deep.equal({
            acUsers: 1, triedUsers: 1, acSubmits: 1, totalSubmits: 1,
        });
    });

    it('T06-D-03: filters ghost out of availableViews for draw-on exams, locked contests, and non-privileged setConfig viewers', async () => {
        const tid = new ObjectId();
        const cfg = createDraftConfig('contest');
        cfg.publication = 'published';
        const makeMockHandler = (tdoc: Record<string, unknown>, isManager: boolean) => ({
            tdoc,
            user: {
                _id: isManager ? 42 : 101,
                hasPerm: () => false,
                hasPriv: () => false,
                own: () => isManager,
            },
            teachAccess: {
                role: isManager ? 'owner' : 'none',
                canView: isManager,
                canViewGrades: isManager,
                canViewRoster: isManager,
            },
        });

        const drawExam = {
            domainId: 'system', docId: tid, owner: 42, rule: 'exam', examPaperQuotas: { programming: 1 }, pids: [11],
        };
        const { scoreboardService } = loadIsolatedContestHandler({ tdoc: drawExam });
        expect(scoreboardService.getAvailableViews('exam', makeMockHandler(drawExam, true))).not.to.have.property('ghost');

        const configuredContest = {
            domainId: 'system', docId: tid, owner: 42, rule: 'contest', setConfig: cfg, pids: [11],
        };
        expect(scoreboardService.getAvailableViews('contest', makeMockHandler(configuredContest, false))).not.to.have.property('ghost');
        expect(scoreboardService.getAvailableViews('contest', makeMockHandler(configuredContest, true))).to.have.property('ghost');

        const lockedAcm = {
            domainId: 'system', docId: tid, owner: 42, rule: 'acm', lockAt: new Date(Date.now() - 60_000), pids: [11],
        };
        expect(scoreboardService.getAvailableViews('acm', makeMockHandler(lockedAcm, false))).not.to.have.property('ghost');
        expect(scoreboardService.getAvailableViews('acm', makeMockHandler(lockedAcm, true))).to.have.property('ghost');

        const openAcm = {
            domainId: 'system', docId: tid, owner: 42, rule: 'acm', pids: [11],
        };
        expect(scoreboardService.getAvailableViews('acm', makeMockHandler(openAcm, false))).to.have.property('ghost');
    });
});
