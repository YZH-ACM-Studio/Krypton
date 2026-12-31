import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { createDraftConfig, type SetConfig } from '@hydrooj/common';
import { legacyPaperVersion } from '../src/lib/legacy-paper-edit';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

const host = globalThis as unknown as {
    Hydro?: { model: Record<string, unknown>; module: Record<string, unknown> };
};
host.Hydro ||= { model: {}, module: {} };
const { PERM } = require('../src/model/builtin') as typeof import('../src/model/builtin');

const SCORE_MESSAGE = '只有考试和 OI/IOI 比赛能设置题目分数';
const KIND_MESSAGE = '这些题目不能加入当前类型的题目集：P6（单选题）';

interface ProblemRow {
    docId: number;
    pid: string;
    title: string;
    problemKind?: string;
    lockHidden?: boolean;
    publishDenied?: boolean;
}

interface ErrorView {
    field: string;
    text: string;
}

interface Editor {
    domain: { _id: string };
    user: {
        _id: number;
        _problemAclLoaded: boolean;
        _problemAclDomainId: string;
        timeZone: string;
        hasPerm: (perm: bigint) => boolean;
        hasPriv: (priv: number) => boolean;
        own: (doc: unknown) => boolean;
    };
    tdoc: {
        domainId: string;
        docId: string;
        owner: number;
        rule: string;
        pids: number[];
        beginAt: Date;
        endAt: Date;
        lockAt: Date | null;
        statusRecalcToken?: string;
        score: Record<string, number>;
        hintOverrides?: Record<number, 'on' | 'off'>;
        examPassScore?: number;
        examPaperQuotas?: { programming?: number };
        _code?: string;
        setConfig?: SetConfig;
        setPoints?: Record<number, { points: number; rawMax: number }>;
        setAudienceConfirmed?: boolean;
        participationMode?: 'individual' | 'team';
        autoHide?: boolean;
        autoHideProblemPids?: number[];
        autoHidePendingPids?: number[];
        unrankRosterEnabled?: boolean;
        unrankRosterUids?: number[];
    };
    response: { body: Record<string, unknown>; redirect?: string; template?: string };
    url: (name: string, params: { tid: string }) => string;
    checkPerm: (perm: bigint) => void;
    get: (domainId: string, tid?: string) => Promise<void>;
    postUpdate: (...args: unknown[]) => Promise<unknown>;
    postUpdateProblems: (...args: unknown[]) => Promise<unknown>;
}

const contestPath = require.resolve('../src/handler/contest.ts');
const kindGuardPath = require.resolve('../src/lib/container-problem-kinds.ts');
const problemRows = new Map<number, ProblemRow>();
const edits: unknown[][] = [];
const adds: unknown[][] = [];
const clearedTeamBatches: Array<[string, string]> = [];
const latchBeforeCalls: unknown[][] = [];
let vigilMediaError: Error | null = null;
let globalProcessWhitelist = '';
let linkedExamEvents: Array<{ _id: string | { toHexString(): string }; title: string }> = [];
let contestModule: {
    ContestEditHandler: new () => Editor;
    runContestScheduleTask: (task: unknown) => Promise<void>;
    contestCanUnrank: (doc: Editor['tdoc'], status: { attend?: number } | null, mode: 'browser' | 'client' | 'preview') => boolean;
};
let ContestManagementHandler: new () => Editor & {
    postSetScore: (domainId: string, pid: number, score: number, version?: string) => Promise<void>;
    postSetScores: (domainId: string, pids: number[], score: number, version?: string) => Promise<void>;
};
let currentEditorDoc: Editor['tdoc'] | null = null;
const recalcCalls: Array<{ kind: 'legacy' | 'configured'; pids?: readonly number[]; revision?: number }> = [];
let failRecalc = false;
let failHide: boolean | number = false;
let failUnhide: boolean | number = false;
const visibilityWrites: Array<{ pid: number; hidden: boolean }> = [];

function errorView(error: unknown): ErrorView {
    if (!error || typeof error !== 'object') return { field: '', text: '' };
    const named = error as { message?: unknown; params?: unknown };
    const params = Array.isArray(named.params) ? named.params : [];
    const field = typeof params[0] === 'string' ? params[0] : '';
    if (params.length >= 3) return { field, text: String(params[2]) };
    return { field, text: typeof named.message === 'string' ? named.message : '' };
}

function copyPayload(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    const source = value as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...source };
    if (source.score && typeof source.score === 'object') {
        copy.score = { ...(source.score as Record<string, unknown>) };
    }
    return copy;
}

function scoreValue(payload: unknown, pid: number): unknown {
    if (!payload || typeof payload !== 'object') return undefined;
    const score = (payload as { score?: unknown }).score;
    if (!score || typeof score !== 'object') return undefined;
    return (score as Record<string, unknown>)[String(pid)];
}

function readDocIds(query: unknown): number[] {
    if (!query || typeof query !== 'object') return [];
    const docId = (query as { docId?: unknown }).docId;
    if (!docId || typeof docId !== 'object') return [];
    const list = (docId as { $in?: unknown }).$in;
    if (!Array.isArray(list)) return [];
    return list.filter((id): id is number => typeof id === 'number');
}

function getMulti(_domainId: string, _docType: number, query?: unknown) {
    const rows = readDocIds(query).flatMap((docId) => {
        const row = problemRows.get(docId);
        return row ? [{ ...row }] : [];
    });
    const cursor = {
        project() {
            return cursor;
        },
        sort() {
            return cursor;
        },
        limit() {
            return cursor;
        },
        async toArray() {
            return rows;
        },
    };
    return cursor;
}

const documentStub = {
    __esModule: true as const,
    TYPE_PROBLEM: 10,
    TYPE_CONTEST: 30,
    getMulti,
    async set(_domainId: string, _docType: number, _tid: string, patch: Partial<Editor['tdoc']>) {
        if (currentEditorDoc) Object.assign(currentEditorDoc, patch);
    },
    coll: {
        async findOne() {
            return null;
        },
        async updateOne(
            query: { domainId: string; docType: number; docId: string; autoHidePendingPids: number[]; autoHideProblemPids: number[] },
            update: { $set: Partial<Editor['tdoc']> },
        ) {
            if (!currentEditorDoc || query.domainId !== currentEditorDoc.domainId || query.docType !== documentStub.TYPE_CONTEST
                || query.docId !== currentEditorDoc.docId || query.autoHidePendingPids.join() !== currentEditorDoc.autoHidePendingPids?.join()
                || query.autoHideProblemPids.join() !== currentEditorDoc.autoHideProblemPids?.join()) {
                return { matchedCount: 0 };
            }
            Object.assign(currentEditorDoc, update.$set);
            return { matchedCount: 1 };
        },
        async findOneAndUpdate(
            query: { domainId: string; docType: number; docId: string; statusRecalcToken: string },
            update: { $unset: { statusRecalcToken: string } },
        ) {
            if (!currentEditorDoc || query.domainId !== currentEditorDoc.domainId || query.docType !== documentStub.TYPE_CONTEST
                || query.docId !== currentEditorDoc.docId || !query.statusRecalcToken || query.statusRecalcToken !== currentEditorDoc.statusRecalcToken) {
                return null;
            }
            if (update.$unset.statusRecalcToken === '') delete currentEditorDoc.statusRecalcToken;
            return currentEditorDoc;
        },
    },
    default: undefined as unknown,
};
documentStub.default = documentStub;

function visibleRule() {
    return { hidden: false };
}

const contestStub = {
    __esModule: true as const,
    RULES: {
        acm: visibleRule(),
        oi: visibleRule(),
        ioi: visibleRule(),
        strictioi: visibleRule(),
        exam: visibleRule(),
        homework: visibleRule(),
        ledo: visibleRule(),
    },
    getParticipationMode(tdoc: { participationMode?: unknown } | null | undefined) {
        return tdoc?.participationMode === 'team' ? 'team' : 'individual';
    },
    isDone(doc: { endAt: Date }) {
        return doc.endAt.getTime() <= Date.now();
    },
    usesAcmScoring(doc: Editor['tdoc']) {
        return doc.setConfig ? doc.setConfig.settings.codePolicy === 'acm' : doc.rule === 'acm';
    },
    async get() {
        return currentEditorDoc;
    },
    async edit(...args: unknown[]) {
        edits.push(args.map((arg, index) => (index === 2 ? copyPayload(arg) : arg)));
        if (currentEditorDoc) Object.assign(currentEditorDoc, args[2]);
        return currentEditorDoc;
    },
    async add(...args: unknown[]) {
        adds.push(args.map((arg, index) => (index === 9 ? copyPayload(arg) : arg)));
        return 'new-contest';
    },
    async del() {
        return undefined;
    },
    async recalcStatus() {
        recalcCalls.push({ kind: 'legacy' });
        if (failRecalc) throw new Error('recalc fixture failure');
    },
    async recalcConfiguredSet(doc: Editor['tdoc'], pids: readonly number[] = doc.pids) {
        recalcCalls.push({ kind: 'configured', pids: [...pids], revision: doc.setConfig?.revision });
        if (failRecalc) throw new Error('recalc fixture failure');
        if (currentEditorDoc) delete currentEditorDoc.statusRecalcToken;
    },
    async countStatus() {
        return 0;
    },
    default: undefined as unknown,
};
contestStub.default = contestStub;

const problemStub = {
    __esModule: true as const,
    PROJECTION_CONTEST_LIST: ['docId'],
    PROJECTION_PUBLIC: ['docId'],
    assertProblemAclDomain(user: { _problemAclLoaded?: boolean; _problemAclDomainId?: string }, domainId: string) {
        if (!user._problemAclLoaded || user._problemAclDomainId !== domainId) {
            const error = new Error('problem acl');
            error.name = 'PermissionError';
            throw error;
        }
    },
    async getList(_domainId: string, pids: number[]) {
        return Object.fromEntries(pids.flatMap((pid) => problemRows.has(pid) ? [[pid, { ...problemRows.get(pid), config: { maxScore: 100 } }]] : []));
    },
    async editAuthorized(_domainId: string, pid: number, patch: { hidden: boolean }) {
        if (failHide === true || failHide === pid) throw new Error('fixture hide failure');
        visibilityWrites.push({ pid, hidden: patch.hidden });
    },
    async edit(_domainId: string, pid: number, patch: { hidden: boolean }) {
        if (failUnhide === true || failUnhide === pid) throw new Error('fixture unhide failure');
        visibilityWrites.push({ pid, hidden: patch.hidden });
    },
    async get(_domainId: string, pid: number) {
        return problemRows.get(pid) ?? null;
    },
    canPublishProblem(_user: unknown, problem: ProblemRow) {
        return !problem.publishDenied;
    },
    default: undefined as unknown,
};
problemStub.default = problemStub;

const problemAccessStub = {
    __esModule: true as const,
    async assertProblemBankSelection() {
        return undefined;
    },
    problemViewReadFace() {
        return 'direct-stable';
    },
};

const contestTeamStub = {
    __esModule: true as const,
    async countActiveTeams() {
        return 0;
    },
    async getTeamByMember() {
        return null;
    },
    async listTeams() {
        return [];
    },
};

const contestTeamBatchStub = {
    __esModule: true as const,
    canManageTeamBatches() {
        return true;
    },
    async getBatch() {
        return null;
    },
    async listBatches() {
        return [];
    },
    async writeCreatedContestPlannedBatch() {
        return {};
    },
    async setContestPlannedBatch() {
        return {};
    },
    async clearContestTeamBatchPointers(domainId: string, tid: string) {
        clearedTeamBatches.push([domainId, tid]);
        for (const field of ['teamBatchId', 'teamBatchSnapshotHash', 'teamBatchSnapshotAt', 'teamBatchSnapshotCount']) {
            Reflect.deleteProperty(currentEditorDoc!, field);
        }
        return currentEditorDoc;
    },
};

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

const serverStub = {
    Handler: class HandlerStub {},
    param: noopDecorator,
    post: noopDecorator,
    Type: class TypeStub {},
    Types: new Proxy({}, { get: () => () => ({}) }),
};

const scheduleStub = {
    __esModule: true as const,
    async add() { return 'schedule-id'; },
    async deleteMany() {
        return undefined;
    },
    default: undefined as unknown,
};
scheduleStub.default = scheduleStub;

const recordStub = {
    __esModule: true as const,
    stat: async () => ({ total: 0, accepted: 0, participants: 0 }),
    coll: { countDocuments: async () => 0, aggregate: () => ({ toArray: async () => [] }) },
    updateMulti: async () => undefined,
    default: undefined as unknown,
};
recordStub.default = recordStub;

const storageStub = {
    __esModule: true as const,
    async del() {
        return undefined;
    },
    default: undefined as unknown,
};
storageStub.default = storageStub;

const userStub = {
    __esModule: true as const,
    async getById(_domainId: string, uid: number) {
        return { _id: uid };
    },
    async getList() {
        return {};
    },
    default: undefined as unknown,
};
userStub.default = userStub;

const discussionStub = {
    __esModule: true as const,
    getMulti: () => ({
        project: () => ({
            toArray: async () => [],
        }),
    }),
    del: async () => undefined,
};

const genericModel = new Proxy(
    {},
    {
        get: () => async () => undefined,
    },
);

function isFile(parent: NodeModule | null | undefined, filename: string): boolean {
    return parent?.filename === filename;
}

const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
    if (parent?.filename.endsWith('/lib/set-paper-edit.ts') && request === '../service/db') {
        return { collection: () => ({ find: () => ({ toArray: async () => [] }) }) };
    }
    if ((parent?.filename.endsWith('/lib/set-paper-edit.ts') || parent?.filename.endsWith('/lib/set-publish-facts.ts'))
        && request === '../model/problem') return problemStub;
    const fromContest = isFile(parent, contestPath);
    const fromKind = isFile(parent, kindGuardPath);
    if ((fromContest || fromKind) && (request === '../model/document' || request === './document')) return documentStub;
    if (request === '../service/student-directory'
        && (fromContest || parent?.filename.endsWith('/lib/user-group-attach.ts') || parent?.filename.endsWith('/lib/staff-school-scope.ts'))) {
        return { studentDirectory: () => ({ listUserGroups: async () => [], listSchools: async () => [], findStudentByUserId: async () => null }) };
    }
    if (!fromContest) return originalLoad.call(this, request, parent, isMain);
    if (request === '../model/builtin') return originalLoad.call(this, request, parent, isMain);
    if (request === '../context') return { Context: class ContextStub {}, Service: class ServiceStub {} };
    if (request === '../lib/teach-access') return { canManageTeachContainer: () => true };
    if (request === '../lib/set-problem-access') return { currentSetProblemPids: async () => null, projectCurrentSetTdoc: async (doc: unknown) => doc };
    if (request === '../lib/set-participation-access') return { assertSetPreviewWindow() {} };
    if (request === '../lib/set-student-state') return { loadSetStudentState: async () => null, setWorkspaceState: () => ({}) };
    if (request === '../lib/course-exam-gate') return { async assertCourseExamWatchGate() { return undefined; } };
    if (request === '../model/contest') return contestStub;
    if (request === '../model/exam-control') {
        return {
            __esModule: true,
            async latchContestFeedbackBeforeSettingsChange(...args: unknown[]) {
                latchBeforeCalls.push(args);
            },
            async latchContestFeedbackAfterSettingsChange() {
                return undefined;
            },
        };
    }
    if (request === '../model/exam-readiness-store') {
        return {
            __esModule: true,
            async assertVigilMediaChange() {
                if (vigilMediaError) throw vigilMediaError;
            },
        };
    }
    if (request === '../model/system') {
        return {
            __esModule: true,
            default: {
                get: () => globalProcessWhitelist,
            },
            get: () => globalProcessWhitelist,
        };
    }
    if (request === '../service/db') return { __esModule: true, default: {} };
    if (request === '../model/contest-team-gate') return { withContestTeamBoundary: async (_d: string, _t: unknown, work: () => unknown) => work() };
    if (request === '../model/contest-team') return contestTeamStub;
    if (request === '../model/problem') return problemStub;
    if (request === '../model/problem-access') return problemAccessStub;
    if (request === '../model/contest-team-batch') return contestTeamBatchStub;
    if (request === '../model/discussion') return discussionStub;
    if (request === '../model/record') return recordStub;
    if (request === '../model/schedule') return scheduleStub;
    if (request === '../model/storage') return storageStub;
    if (request === '../model/user') return userStub;
    if (request === '../service/server') return serverStub;
    if (request === '../model/exam-event') {
        return {
            __esModule: true,
            listActiveKryptonEventsForContest: async () => linkedExamEvents,
            examEventService: {
                listActiveKryptonEventsForContest: async () => linkedExamEvents,
            },
        };
    }
    if (request.startsWith('../model/')) return genericModel;
    return originalLoad.call(this, request, parent, isMain);
};

try {
    delete require.cache[contestPath];
    delete require.cache[kindGuardPath];
    contestModule = require(contestPath) as typeof contestModule;
    ({ ContestManagementHandler } = require(contestPath));
    require(kindGuardPath);
} finally {
    Module._load = originalLoad;
}

function makeEditor(rule: string, pids: number[]): Editor {
    const handler = new contestModule.ContestEditHandler();
    handler.domain = { _id: 'system' };
    handler.user = {
        _id: 42,
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        timeZone: 'Asia/Shanghai',
        hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_PROBLEM || perm === PERM.PERM_EDIT_CONTEST_SELF,
        hasPriv: () => false,
        own: () => true,
    };
    handler.tdoc = {
        domainId: 'system',
        docId: 'contest',
        owner: 42,
        rule,
        pids: [...pids],
        beginAt: new Date('2099-01-01T00:00:00Z'),
        endAt: new Date('2099-01-01T02:00:00Z'),
        lockAt: null,
        score: {},
    };
    handler.response = { body: {} };
    currentEditorDoc = handler.tdoc;
    handler.url = (name, params) => `${name}:${params.tid}`;
    handler.checkPerm = (perm) => {
        if (!handler.user.hasPerm(perm)) {
            const error = new Error('permission');
            error.name = 'PermissionError';
            throw error;
        }
    };
    return handler;
}

function manageScores(editor: Editor) {
    const response: Editor['response'] = { body: {} };
    return Object.assign(new ContestManagementHandler(), editor, {
        tdoc: { ...editor.tdoc },
        response,
        back(body?: Record<string, unknown>) {
            if (body) response.body = body;
        },
    });
}

function savePaper(handler: Editor, pids: number[], points = Object.fromEntries(pids.map((pid) => [pid, 100]))) {
    const edit = { revision: currentEditorDoc!.setConfig!.revision, points, excluded: [], target: null, quotas: null };
    return handler.postUpdateProblems('forged-domain', 'contest', pids.join(','), undefined, JSON.stringify(edit));
}

function postUpdateArgs(rule: string, pids: string, examScores = ''): unknown[] {
    return [
        'forged-domain',
        'contest',
        '2099-01-01',
        '08:00',
        2,
        'Contest',
        'Body',
        rule,
        pids,
        false,
        '',
        false,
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
        null,
        null,
        '',
        null,
        '',
        undefined,
        '',
        '',
        examScores,
    ];
}

async function save(rule: string, pids: string, examScores = '', previous: number[] = [5]): Promise<ErrorView> {
    const handler = makeEditor(rule, previous);
    try {
        await handler.postUpdate(...postUpdateArgs(rule, pids, examScores), false, undefined,
            rule === 'exam' ? legacyPaperVersion(handler.tdoc) : undefined);
        return { field: '', text: '' };
    } catch (error) {
        return errorView(error);
    }
}

function extractNamed(text: string, marker: string): string {
    const start = text.indexOf(marker);
    if (start < 0) throw new Error(`missing ${JSON.stringify(marker)}`);
    const brace = text.indexOf('{', start);
    if (brace < 0) throw new Error(`missing body for ${marker}`);
    let depth = 0;
    for (let i = brace; i < text.length; i++) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
            depth -= 1;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    throw new Error(`unclosed ${marker}`);
}

before(async () => {
    problemRows.set(6, { docId: 6, pid: 'P6', title: 'choice', problemKind: 'single' });
    const guard = require(kindGuardPath) as {
        assertContainerProblemKinds: (
            domainId: string,
            type: 'acm',
            nextPids: readonly number[],
            previousPids?: readonly number[],
        ) => Promise<void>;
    };
    let thrown: unknown = null;
    try {
        await guard.assertContainerProblemKinds('system', 'acm', [6], []);
    } catch (error) {
        thrown = error;
    }
    const view = errorView(thrown);
    if (view.text !== KIND_MESSAGE) {
        throw new Error(`kind guard stub is not wired: ${view.field} ${view.text}`);
    }
    problemRows.clear();
});

beforeEach(() => {
    edits.length = 0;
    adds.length = 0;
    clearedTeamBatches.length = 0;
    latchBeforeCalls.length = 0;
    vigilMediaError = null;
    globalProcessWhitelist = '';
    linkedExamEvents = [];
    problemRows.clear();
    recalcCalls.length = 0;
    failRecalc = false;
    failHide = false;
    failUnhide = false;
    visibilityWrites.length = 0;
});

describe('contest handler scores and kind guard', { concurrency: false }, () => {
    it('rejects an old full exam form after another editor adds a question and turns its hints off', async () => {
        const handler = makeEditor('exam', [5]);
        const version = legacyPaperVersion(handler.tdoc);
        const args = postUpdateArgs('exam', '5');
        currentEditorDoc = { ...handler.tdoc, pids: [5, 6], score: { 5: 40, 6: 60 }, hintOverrides: { 6: 'off' } };
        for (const expected of [version, undefined]) {
            const conflict = await handler.postUpdate(...args, false, undefined, expected).then(() => null, errorView);
            expect(conflict?.field).to.equal('legacyPaperVersion');
        }
        expect(edits).to.have.length(0);
        expect(recalcCalls).to.have.length(0);
        expect(currentEditorDoc.pids).to.deep.equal([5, 6]);
        expect(currentEditorDoc.hintOverrides).to.deep.equal({ 6: 'off' });
    });

    it('binds full exam settings to the paper returned by the edit page', async () => {
        const handler = makeEditor('exam', [5]);
        await handler.get('system', 'contest');
        const version = handler.response.body.legacyPaperVersion;
        expect(version).to.equal(legacyPaperVersion(handler.tdoc));
        handler.tdoc.hintOverrides = { 5: 'off' };
        const saveSettings = (expected: unknown) => handler.postUpdate(...postUpdateArgs('exam', '5', '{"5":30}'), false, undefined, expected);
        expect((await saveSettings(version).then(() => null, errorView))?.field).to.equal('legacyPaperVersion');
        expect(edits).to.have.length(0);
        await handler.get('system', 'contest');
        await saveSettings(handler.response.body.legacyPaperVersion);
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 30 });
        expect(currentEditorDoc?.hintOverrides).to.deep.equal({ 5: 'off' });
    });

    it('edits legacy exam hints without touching the schedule or replaying a stale paper', async () => {
        const handler = makeEditor('exam', [5]);
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        handler.tdoc.beginAt = new Date('2099-01-01T01:00:12.345Z');
        const stale = { ...handler.tdoc };
        const version = legacyPaperVersion(stale);
        const compose = (base: unknown, score: number, hints: string) => handler.postUpdateProblems(
            'system', 'contest', '5', undefined, JSON.stringify({ version: base, scores: { 5: score }, quotas: null }), hints,
        );
        await compose(version, 100, '{"5":"off"}');
        expect(edits.map((edit) => edit[2])).to.deep.equal([{ hintOverrides: { 5: 'off' } }]);
        expect(handler.tdoc.beginAt.toISOString()).to.equal('2099-01-01T01:00:12.345Z');
        expect(recalcCalls).to.have.length(0);
        expect(handler.response.body.legacyPaperVersion).to.equal(legacyPaperVersion(handler.tdoc)).and.not.equal(version);
        handler.tdoc = stale;
        const conflict = await compose(version, 30, '{}').then(() => null, errorView);
        expect(conflict?.field).to.equal('paperEdit');
        expect(edits).to.have.length(1);
        expect(currentEditorDoc?.hintOverrides).to.deep.equal({ 5: 'off' });
        await compose(handler.response.body.legacyPaperVersion, 30, '{"5":"off"}');
        expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 30 });
        expect(currentEditorDoc?.hintOverrides).to.deep.equal({ 5: 'off' });
    });

    it('retains exam quota and pass-score checks on the legacy paper-only path', async () => {
        const handler = makeEditor('exam', [5]);
        handler.tdoc.examPassScore = 50;
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        const version = legacyPaperVersion(handler.tdoc);
        const saveExam = (score: number, count: number) => handler.postUpdateProblems('system', 'contest', '5', undefined,
            JSON.stringify({ version, scores: { 5: score }, quotas: { programming: count } }), '{}');
        expect((await saveExam(40, 1).then(() => null, errorView))?.field).to.equal('examPassScore');
        expect((await saveExam(100, 2).then(() => null, errorView))?.field).to.equal('examPaperQuotas');
        const stale = await handler.postUpdate(...postUpdateArgs('exam', '5'), false, '{}').then(() => null, errorView);
        expect(stale?.field).to.equal('hintOverrides');
        expect(edits).to.have.length(0);
        await saveExam(100, 1);
        expect(edits.map((edit) => edit[2])).to.deep.equal([{ examPaperQuotas: { programming: 1 } }]);
    });

    for (const rule of ['contest', 'exam'] as const) {
        for (const scheduled of [false, true]) {
            it(`preserves configured ${rule} visibility and dates during audience edits (scheduled=${scheduled})`, async () => {
                const handler = makeEditor(rule, [5]);
                handler.tdoc.setConfig = createDraftConfig(rule);
                Object.assign(handler.tdoc, { hidden: true });
                if (scheduled) {
                    handler.tdoc.beginAt = new Date('2099-01-01T00:00:12.123Z');
                    handler.tdoc.endAt = new Date('2099-01-01T02:00:23.234Z');
                } else {
                    Reflect.deleteProperty(handler.tdoc, 'beginAt');
                    Reflect.deleteProperty(handler.tdoc, 'endAt');
                }
                const args = postUpdateArgs(rule, '42');
                args[10] = 'invite';
                await handler.postUpdate(...args, true);
                expect(handler.tdoc).to.have.property('_code', 'invite');
                expect(handler.tdoc).to.have.property('hidden', true);
                expect(handler.tdoc.pids).to.deep.equal([5]);
                expect(edits.map((edit) => edit[2])).to.deep.equal([{
                    _code: 'invite',
                    participantScopeMode: 'none',
                    participantSchoolIds: [],
                    participantGroupIds: [],
                    participationMode: 'individual',
                    setAudienceConfirmed: true,
                }]);
                expect(recalcCalls).to.deep.equal([]);
            });
        }
    }

    it('clears the finalized batch once before allowing new teams from the students tab', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        handler.tdoc.setConfig.settings.codePolicy = 'acm';
        Object.assign(handler.tdoc, {
            participationMode: 'team', participationRevision: 4, teamBatchId: '64b0000000000000000000c1',
            teamBatchSnapshotHash: 'ab'.repeat(32), teamBatchSnapshotAt: new Date(), teamBatchSnapshotCount: 3,
        });
        const args = postUpdateArgs('contest', '5');
        args[47] = 'individual';
        args[48] = 4;
        args[49] = 'clear-teams';
        await handler.postUpdate(...args, true);
        expect(edits[0][3]).to.include({ expectedParticipationRevision: 4, teamModeClearConfirmation: 'clear-teams' });
        expect(currentEditorDoc?.participationMode).to.equal('individual');
        expect(clearedTeamBatches).to.deep.equal([['system', 'contest']]);
        args[47] = 'team';
        args[48] = 5;
        args[49] = '';
        await handler.postUpdate(...args, true);
        expect(currentEditorDoc?.participationMode).to.equal('team');
        for (const field of ['teamBatchId', 'teamBatchSnapshotHash', 'teamBatchSnapshotAt', 'teamBatchSnapshotCount']) {
            expect(currentEditorDoc).not.to.have.property(field);
        }
        expect(clearedTeamBatches).to.have.length(1);
    });

    it('offers self-unrank by configured scoring while preserving entry and roster gates', () => {
        const doc = makeEditor('contest', []).tdoc;
        doc.setConfig = { ...createDraftConfig('contest'), publication: 'published' };
        expect(contestModule.contestCanUnrank(doc, null, 'browser')).to.equal(true);
        doc.setConfig.settings.codePolicy = 'acm';
        expect(contestModule.contestCanUnrank(doc, null, 'browser')).to.equal(true);
        expect(contestModule.contestCanUnrank(doc, { attend: 1 }, 'browser')).to.equal(false);
        expect(contestModule.contestCanUnrank(doc, null, 'client')).to.equal(false);
        expect(contestModule.contestCanUnrank({ ...doc, participationMode: 'team' }, null, 'browser')).to.equal(false);
        expect(contestModule.contestCanUnrank({ ...doc, unrankRosterEnabled: true, unrankRosterUids: [1] }, null, 'browser')).to.equal(false);
        expect(contestModule.contestCanUnrank({ ...doc, endAt: new Date(0) }, null, 'browser')).to.equal(false);
        const legacy = { ...doc, rule: 'ledo' };
        delete legacy.setConfig;
        expect(contestModule.contestCanUnrank(legacy, null, 'browser')).to.equal(false);
    });

    it('saves only paper fields for an undated configured draft', async () => {
        const handler = makeEditor('contest', []);
        handler.tdoc.setConfig = createDraftConfig('contest');
        Reflect.deleteProperty(handler.tdoc, 'beginAt');
        Reflect.deleteProperty(handler.tdoc, 'endAt');
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        await savePaper(handler, [5], { 5: 25 });
        expect(Object.keys(edits[0][2] as object).sort()).to.deep.equal(['pids', 'score', 'setConfig', 'setPoints', 'setTargetScore', 'statusRecalcToken']);
        expect(currentEditorDoc).not.to.have.property('beginAt');
        expect(currentEditorDoc).not.to.have.property('endAt');
        expect(currentEditorDoc?.setPoints?.[5]).to.deep.equal({ points: 25, rawMax: 100 });
    });

    it('removes scored ACM draft problems when the composer omits weights', async () => {
        const handler = makeEditor('contest', [5, 6]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        handler.tdoc.setConfig.settings.codePolicy = 'acm';
        handler.tdoc.score = { 5: 100, 6: 100 };
        await handler.postUpdateProblems('system', 'contest', '5');
        expect(currentEditorDoc?.pids).to.deep.equal([5]);
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 100 });
        await handler.postUpdateProblems('system', 'contest', '');
        expect(currentEditorDoc?.pids).to.deep.equal([]);
        expect(currentEditorDoc?.score).to.deep.equal({});
    });

    it('keeps active auto-hide authorization and recovers unfinished paper visibility changes', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [5];
        for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
        handler.user.hasPerm = (permission) => permission === PERM.PERM_EDIT_CONTEST_SELF;
        let denied: unknown;
        try {
            await savePaper(handler, [5, 6]);
        } catch (error) { denied = error; }
        expect((denied as Error).name).to.equal('PermissionError');
        expect(edits).to.have.length(0);
        handler.user.hasPerm = () => true;
        failHide = true;
        let failed: unknown;
        try {
            await savePaper(handler, [5, 6]);
        } catch (error) { failed = error; }
        expect((failed as Error).message).to.equal('fixture hide failure');
        expect(currentEditorDoc?.autoHidePendingPids).to.deep.equal([6]);
        failHide = false;
        await savePaper(handler, [5, 6]);
        expect(visibilityWrites).to.deep.equal([{ pid: 6, hidden: true }]);
        expect(currentEditorDoc?.autoHidePendingPids).to.deep.equal([]);
        await savePaper(handler, [6]);
        expect(visibilityWrites[1]).to.deep.equal({ pid: 5, hidden: false });
        expect(currentEditorDoc?.autoHideProblemPids).to.deep.equal([6]);
    });

    it('recovers inactive auto-hide without publishing newly selected hidden problems', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        handler.tdoc.autoHide = false;
        handler.tdoc.autoHideProblemPids = [5];
        for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
        failUnhide = true;
        let failed: unknown;
        try {
            await savePaper(handler, [5, 6]);
        } catch (error) { failed = error; }
        expect((failed as Error).message).to.equal('fixture unhide failure');
        expect(currentEditorDoc?.autoHideProblemPids).to.deep.equal([5]);
        failUnhide = false;
        await savePaper(handler, [5, 6]);
        expect(visibilityWrites).to.deep.equal([{ pid: 5, hidden: false }]);
        expect(currentEditorDoc?.autoHideProblemPids).to.deep.equal([]);
    });

    it('edits a published contest preset and keeps its strategy in setConfig', async () => {
        const handler = makeEditor('contest', [5]);
        const config = createDraftConfig('contest');
        config.publication = 'published';
        config.settings.personalLimit.hours = 1;
        config.settings.retake.passScore = 40;
        handler.tdoc.setConfig = config;
        handler.tdoc.setAudienceConfirmed = true;
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        await savePaper(handler, [5], { 5: 50 });
        expect(currentEditorDoc?.setPoints?.[5]?.points).to.equal(50);
        const writes = edits.map((args) => args[2] as Record<string, unknown>);
        for (const write of writes) {
            for (const key of ['duration', 'examPassScore', 'examAttemptLimit', 'examPaperQuotas', 'examShowVerdict', 'keepScoreboardHidden']) {
                expect(write, key).not.to.have.property(key);
            }
        }
        expect(config.settings.retake.passScore).to.equal(40);
    });

    it('rejects a published score edit that puts the pass line above the actual paper', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = { ...createDraftConfig('contest'), publication: 'published' };
        handler.tdoc.setConfig.settings.retake.passScore = 40;
        handler.tdoc.setAudienceConfirmed = true;
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        let thrown: unknown;
        try {
            await savePaper(handler, [5], { 5: 30 });
        } catch (error) { thrown = error; }
        expect(errorView(thrown).field).to.equal('problemScores');
        expect(edits).to.have.length(0);
    });

    it('directs legacy bulk changes on a configured paper to the versioned composer', async () => {
        const handler = Object.assign(new ContestManagementHandler(), makeEditor('contest', [5]));
        handler.tdoc.setConfig = { ...createDraftConfig('contest'), publication: 'published' };
        handler.tdoc.setConfig.settings.retake.passScore = 40;
        handler.tdoc.setAudienceConfirmed = true;
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        let thrown: unknown;
        try {
            await handler.postSetScores('forged-domain', [5], 30);
        } catch (error) { thrown = error; }
        expect(errorView(thrown).field).to.equal('problemScores');
        expect(edits).to.have.length(0);
    });

    it('persists score revision and recalc marker together, and retries the entire paper after failure', async () => {
        const handler = makeEditor('contest', [5, 6]);
        for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
        handler.tdoc.setConfig = createDraftConfig('contest');
        const revision = handler.tdoc.setConfig.revision;
        failRecalc = true;
        let thrown: unknown;
        try {
            await savePaper(handler, [5, 6], { 5: 30, 6: 100 });
        } catch (error) { thrown = error; }
        expect((thrown as Error).message).to.equal('recalc fixture failure');
        expect(currentEditorDoc?.setPoints?.[5]?.points).to.equal(30);
        expect(currentEditorDoc?.setConfig?.revision).to.equal(revision + 1);
        expect(currentEditorDoc?.statusRecalcToken).to.be.a('string');
        expect(recalcCalls).to.deep.equal([{ kind: 'configured', pids: [5], revision: revision + 1 }]);
        failRecalc = false;
        await savePaper(handler, [5, 6], { 5: 30, 6: 100 });
        expect(recalcCalls[1]).to.deep.equal({ kind: 'configured', pids: [5, 6], revision: revision + 1 });
        expect(currentEditorDoc?.statusRecalcToken).to.equal(undefined);
        expect(currentEditorDoc?.setConfig?.revision).to.equal(revision + 1);
    });

    it('recalculates legacy scores through the legacy status path', async () => {
        const handler = manageScores(makeEditor('exam', [5]));
        await handler.postSetScores('forged-domain', [5], 30, legacyPaperVersion(handler.tdoc));
        expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
        expect(currentEditorDoc?.score[5]).to.equal(30);
        expect(currentEditorDoc).not.to.have.property('setConfig');
    });

    it('binds legacy management scores to the displayed paper and returns a new version after each save', async () => {
        const editor = makeEditor('oi', [5, 6]);
        const manage = manageScores(editor);
        await manage.get('system', 'contest');
        const version = legacyPaperVersion(editor.tdoc);
        expect(manage.response.body.legacyPaperVersion).to.equal(version);
        await manage.postSetScore('system', 5, 10, version);
        const saved = legacyPaperVersion(editor.tdoc);
        expect(manage.response.body.legacyPaperVersion).to.equal(saved).and.not.equal(version);
        await manage.postSetScore('system', 6, 25, saved);
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 10, 6: 25 });
        expect(manage.response.body.legacyPaperVersion).to.equal(legacyPaperVersion(editor.tdoc)).and.not.equal(saved);
    });

    it('returns the legacy OI version for edits and resumes the next save from the committed paper', async () => {
        const editor = makeEditor('oi', [5]);
        editor.user.hasPerm = () => true;
        await editor.get('system', 'contest');
        const original = legacyPaperVersion(editor.tdoc);
        expect(editor.response.body.legacyPaperVersion).to.equal(original);
        const submit = (expected: unknown, points: number) => editor.postUpdate(
            ...postUpdateArgs('oi', '5', JSON.stringify({ 5: points })), false, undefined, expected,
        );
        await submit(original, 30);
        const first = editor.response.body.legacyPaperVersion;
        expect(first).to.equal(legacyPaperVersion(editor.tdoc)).and.not.equal(original);
        await submit(first, 40);
        expect(editor.response.body.legacyPaperVersion).to.equal(legacyPaperVersion(editor.tdoc)).and.not.equal(first);
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 40 });
    });

    it('rechecks a prepared legacy OI form after management changed a score before the write boundary', async () => {
        const editor = makeEditor('oi', [5]);
        const prepared = { ...editor.tdoc };
        const version = legacyPaperVersion(prepared);
        await manageScores(editor).postSetScore('system', 5, 45, version);
        Object.assign(editor, { tdoc: prepared, args: { legacyPaperVersion: version } });
        const failure = await editor.postUpdate(...postUpdateArgs('oi', '5', '{"5":30}'), false, undefined, version).then(() => null, errorView);
        expect(failure?.field).to.equal('legacyPaperVersion');
        expect(currentEditorDoc?.score).to.deep.equal({ 5: 45 });
        expect(edits).to.have.length(1);
    });

    it('does not confirm a legacy OI version after the recalculation token has changed', async (t) => {
        const editor = makeEditor('oi', [5]);
        const version = legacyPaperVersion(editor.tdoc);
        t.mock.method(documentStub.coll, 'findOneAndUpdate', async () => {
            editor.tdoc.statusRecalcToken = 'newer-save';
            return null;
        });
        const failure = await editor.postUpdate(...postUpdateArgs('oi', '5', '{"5":30}'), false, undefined, version).then(() => null, errorView);
        expect(failure?.text).to.include('刷新');
        expect(editor.response.body.legacyPaperVersion).to.equal(undefined);
        expect(editor.tdoc.statusRecalcToken).to.equal('newer-save');
        expect(editor.tdoc.score).to.deep.equal({ 5: 30 });
    });

    for (const batch of [false, true]) {
        it(`rejects stale and unversioned legacy management ${batch ? 'batch' : 'single'} scores after a composer save`, async () => {
            const editor = makeEditor('exam', [5, 6]);
            const manage = manageScores(editor);
            const version = legacyPaperVersion(manage.tdoc);
            for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
            await editor.postUpdateProblems('system', 'contest', '5,6', undefined,
                JSON.stringify({ version, scores: { 5: 35, 6: 65 }, quotas: null }), '{}');
            const submit = (expected?: string) => batch
                ? manage.postSetScores('system', [5, 6], 20, expected)
                : manage.postSetScore('system', 5, 20, expected);
            for (const expected of [version, undefined]) {
                const failure = await submit(expected).then(() => null, errorView);
                expect(failure?.field).to.equal('legacyPaperVersion');
                expect(failure?.text).to.include('刷新');
            }
            expect(editor.tdoc.score).to.deep.equal({ 5: 35, 6: 65 });
            expect(edits).to.have.length(1);
            expect(recalcCalls).to.have.length(1);
            await submit(legacyPaperVersion(editor.tdoc));
            expect(editor.tdoc.score).to.deep.equal({ 5: 20, 6: batch ? 20 : 65 });
        });
    }

    for (const versioned of [true, false]) {
        it(`reschedules an unchanged mixed-score legacy draw with a ${versioned ? 'versioned' : 'pre-version'} settings form`, async () => {
            const editor = makeEditor('exam', [5, 6]);
            editor.tdoc.score = { 5: 100, 6: 50 };
            editor.tdoc.examPaperQuotas = { programming: 1 };
            for (const pid of editor.tdoc.pids) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Q', problemKind: 'programming' });
            await editor.get('system', 'contest');
            const version = editor.response.body.legacyPaperVersion;
            const args = postUpdateArgs('exam', '5,6', versioned ? JSON.stringify(editor.tdoc.score) : '');
            args[4] = 3;
            args[51] = JSON.stringify(editor.tdoc.examPaperQuotas);
            await editor.postUpdate(...args, false, undefined, versioned ? version : undefined);
            expect(editor.tdoc.endAt.toISOString()).to.equal('2099-01-01T03:00:00.000Z');
            expect(legacyPaperVersion(editor.tdoc)).to.equal(version);
            expect(editor.tdoc.score).to.deep.equal({ 5: 100, 6: 50 });
            expect(editor.tdoc.examPaperQuotas).to.deep.equal({ programming: 1 });
            expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
        });
    }

    it('requires uniform drawn scores when changing a legacy paper, pass line or publication', async () => {
        const editor = makeEditor('exam', [5, 6]);
        editor.tdoc.score = { 5: 100, 6: 50 };
        editor.tdoc.examPaperQuotas = { programming: 1 };
        for (const pid of [5, 6, 7]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Q', problemKind: 'programming' });
        const version = legacyPaperVersion(editor.tdoc);
        const cases = [
            { change: 'score', scores: { 5: 90, 6: 50 } },
            { change: 'pool', pids: '5,6,7', scores: { 5: 100, 6: 50, 7: 100 } },
            { change: 'order', pids: '6,5' },
            { change: 'quota', quota: 2 },
            { change: 'pass line', pass: '40' },
            { change: 'cleared pass line', previousPass: 40 },
            { change: 'publication', hidden: true },
        ];
        for (const item of cases) {
            Object.assign(editor.tdoc, { hidden: item.hidden ?? false });
            editor.tdoc.examPassScore = item.previousPass;
            const args = postUpdateArgs('exam', item.pids ?? '5,6', JSON.stringify(item.scores ?? editor.tdoc.score));
            args[4] = 3;
            args[51] = JSON.stringify({ programming: item.quota ?? 1 });
            args[53] = item.pass ?? '';
            const failure = await editor.postUpdate(...args, false, undefined, version).then(() => null, errorView);
            expect(failure?.field, item.change).to.equal('problemScores');
            expect(edits, item.change).to.have.length(0);
        }
        expect(recalcCalls).to.have.length(0);
    });

    it('checks uniform drawn scores and the pass line in legacy management and the composer', async () => {
        const editor = makeEditor('exam', [5, 6, 7]);
        editor.tdoc.examPaperQuotas = { programming: 1 };
        for (const pid of [5, 6, 7]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Q', problemKind: pid === 7 ? 'single' : 'programming' });
        const manage = manageScores(editor);
        const version = legacyPaperVersion(editor.tdoc);
        const single = await manage.postSetScore('system', 5, 40, version).then(() => null, errorView);
        expect(single?.field).to.equal('problemScores');
        const mixed = await editor.postUpdateProblems('system', 'contest', '5,6,7', undefined,
            JSON.stringify({ version, scores: { 5: 40, 6: 50, 7: 5 }, quotas: { programming: 1 } }), '{}').then(() => null, errorView);
        expect(mixed?.field).to.equal('problemScores');
        editor.tdoc.examPassScore = 50;
        const batch = await manage.postSetScores('system', [5, 6], 40, version).then(() => null, errorView);
        expect(batch?.field).to.equal('examPassScore');
        expect(edits).to.have.length(0);
        await manage.postSetScores('system', [5, 6], 50, version);
        expect(editor.tdoc.score).to.deep.equal({ 5: 50, 6: 50, 7: 100 });
    });

    it('retries legacy management recalculation only for the already saved scores without rewriting the paper', async () => {
        const editor = makeEditor('exam', [5]);
        const manage = manageScores(editor);
        const version = legacyPaperVersion(manage.tdoc);
        failRecalc = true;
        const failure = await manage.postSetScore('system', 5, 40, version).then(() => null, (error: Error) => error);
        expect(failure?.message).to.equal('recalc fixture failure');
        expect(editor.tdoc.statusRecalcToken).to.be.a('string');
        failRecalc = false;
        expect((await manage.postSetScore('system', 5, 30, version).then(() => null, errorView))?.field).to.equal('legacyPaperVersion');
        await manage.postSetScore('system', 5, 40, version);
        expect(edits).to.have.length(1);
        expect(recalcCalls).to.have.length(2);
        expect(editor.tdoc.statusRecalcToken).to.equal(undefined);
        expect(manage.response.body.legacyPaperVersion).to.equal(legacyPaperVersion(editor.tdoc));
    });

    it('rejects a pending legacy management replay when another teacher changed only the hints', async () => {
        const editor = makeEditor('exam', [5]);
        const manage = manageScores(editor);
        const version = legacyPaperVersion(editor.tdoc);
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        failRecalc = true;
        const failure = await manage.postSetScore('system', 5, 40, version).then(() => null, (error: Error) => error);
        expect(failure?.message).to.equal('recalc fixture failure');
        failRecalc = false;
        await editor.postUpdateProblems('system', 'contest', '5', undefined,
            JSON.stringify({ version: legacyPaperVersion(editor.tdoc), scores: { 5: 40 }, quotas: null }), '{"5":"off"}');
        const replay = await manage.postSetScore('system', 5, 40, version).then(() => null, errorView);
        expect(replay?.field).to.equal('legacyPaperVersion');
        expect(recalcCalls).to.have.length(1);
        expect(editor.tdoc.statusRecalcToken).to.be.a('string');
        await manage.postSetScore('system', 5, 40, legacyPaperVersion(editor.tdoc));
        expect(editor.tdoc.statusRecalcToken).to.equal(undefined);
        expect(editor.tdoc.hintOverrides).to.deep.equal({ 5: 'off' });
        expect(edits).to.have.length(2);
    });

    it('rejects invalid audience before persisting scores or advancing revision', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        const args = postUpdateArgs('contest', '5', '{"5":50}');
        args[44] = 'schools';
        args[45] = ['bad-school-id'];
        let thrown: unknown;
        try {
            await handler.postUpdate(...args);
        } catch (error) { thrown = error; }
        expect(thrown).to.be.instanceOf(Error);
        expect(edits).to.have.length(0);
        expect(recalcCalls).to.have.length(0);
    });

    it('preserves advanced lockAt and rejects an editor whose management access was removed', async () => {
        const handler = makeEditor('contest', [5]);
        handler.tdoc.setConfig = createDraftConfig('contest');
        handler.tdoc.lockAt = new Date('2099-01-01T01:00:00Z');
        await handler.postUpdate(...postUpdateArgs('contest', '5'));
        expect(edits.every((entry) => !('lockAt' in (entry[2] as object)))).to.equal(true);
        expect(currentEditorDoc?.lockAt).to.deep.equal(new Date('2099-01-01T01:00:00Z'));
        edits.length = 0;
        handler.user.own = () => false;
        handler.tdoc.owner = 999;
        if (currentEditorDoc) currentEditorDoc.owner = 999;
        let thrown: unknown;
        try {
            await handler.postUpdate(...postUpdateArgs('contest', '5'));
        } catch (error) { thrown = error; }
        expect((thrown as Error).name).to.equal('PermissionError');
        expect(edits).to.have.length(0);
    });

    it('uses configured scoring capabilities when editing a migrated acm container', async () => {
        const handler = makeEditor('acm', [5]);
        handler.tdoc.setConfig = { ...createDraftConfig('contest'), publication: 'published' };
        handler.tdoc.setAudienceConfirmed = true;
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        problemRows.set(6, { docId: 6, pid: 'P6', title: 'Choice', problemKind: 'single' });
        await savePaper(handler, [5, 6], { 5: 50, 6: 10 });
        expect(currentEditorDoc?.setPoints?.[6]?.points).to.equal(10);
        edits.length = 0;
        handler.tdoc.setConfig.settings.codePolicy = 'acm';
        let thrown: unknown;
        try {
            await handler.postUpdate(...postUpdateArgs('acm', '5,6'));
        } catch (error) { thrown = error; }
        expect(errorView(thrown).field).to.equal('setConfig');
        expect(edits).to.have.length(0);
    });

    for (const rule of ['oi', 'ioi', 'strictioi', 'exam'] as const) {
        it(`writes score 30 for problem 5 when rule is ${rule}`, async () => {
            const view = await save(rule, '5', '{"5":30}');
            expect([view.text, scoreValue(edits[0]?.[2], 5)]).to.deep.equal(['', 30]);
            expect(adds.length).to.equal(0);
        });
    }

    for (const rule of ['oi', 'ioi', 'strictioi', 'exam'] as const) {
        it(`writes score 1 for problem 5 when rule is ${rule}`, async () => {
            const view = await save(rule, '5', '{"5":1}');
            expect([view.text, scoreValue(edits[0]?.[2], 5)]).to.deep.equal(['', 1]);
            expect(adds.length).to.equal(0);
        });
    }

    it('rejects exam scores on an acm contest', async () => {
        const view = await save('acm', '5', '{"5":30}');
        expect([view.field, view.text, edits.length, adds.length]).to.deep.equal(['examScores', SCORE_MESSAGE, 0, 0]);
    });

    for (const rule of ['ledo', 'homework'] as const) {
        it(`rejects exam scores on a ${rule} contest`, async () => {
            const view = await save(rule, '5', '{"5":30}');
            expect([view.field, view.text, edits.length, adds.length]).to.deep.equal(['examScores', SCORE_MESSAGE, 0, 0]);
        });
    }

    it('rejects a newly added single choice problem in an acm contest', async () => {
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'code', problemKind: 'programming' });
        problemRows.set(6, { docId: 6, pid: 'P6', title: 'choice', problemKind: 'single' });
        const view = await save('acm', '5,6', '', [5]);
        expect([view.field, view.text, edits.length, adds.length]).to.deep.equal(['pids', KIND_MESSAGE, 0, 0]);
    });

    it('keeps an existing incompatible problem when nothing new is added', async () => {
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'choice', problemKind: 'single' });
        const view = await save('acm', '5', '', [5]);
        const payload = edits[0]?.[2] as { pids?: unknown } | undefined;
        expect(view.text).to.equal('');
        expect(payload?.pids).to.deep.equal([5]);
    });

    it('calls the kind guard from postUpdate after bank selection', () => {
        const source = readFileSync(resolve(__dirname, '../src/handler/contest.ts'), 'utf8');
        const postUpdate = extractNamed(extractNamed(source, 'export class ContestEditHandler'), 'async postUpdate(');
        const bank = postUpdate.indexOf('assertProblemBankSelection(');
        const guard = postUpdate.indexOf('assertContainerProblemKinds(');
        expect(bank >= 0).to.equal(true);
        expect(guard > bank).to.equal(true);
        expect(postUpdate.includes('teachTypeOfContestRule(rule)')).to.equal(true);
        expect(postUpdate.includes('this.tdoc?.pids ?? []')).to.equal(true);
    });

    it('returns the stored invitation code on the edit payload', async () => {
        const handler = makeEditor('acm', [5]);
        handler.tdoc._code = 'abc123';
        await handler.get('forged-domain', 'contest');
        expect(handler.response.body.inviteCode).to.equal('abc123');
        expect(handler.response.body.tdoc).to.equal(handler.tdoc);
        expect(handler.response.body.page_name).to.equal('contest_edit');
    });

    it('returns an empty invitation code when the contest has none', async () => {
        const handler = makeEditor('acm', [5]);
        await handler.get('forged-domain', 'contest');
        expect(handler.response.body.inviteCode).to.equal('');
    });

    it('returns an empty invitation code when creating a contest', async () => {
        const handler = makeEditor('acm', [5]);
        handler.tdoc._code = 'abc123';
        await handler.get('forged-domain');
        expect(handler.response.body.inviteCode).to.equal('');
        expect(handler.response.body.page_name).to.equal('contest_create');
    });

    it('blocks switching to team mode when post-deadline practice is active and preserves legacy exam deadline invariants', async () => {
        const handler = makeEditor('exam', [5]);
        handler.user.hasPriv = () => true;
        handler.tdoc.setConfig = createDraftConfig('exam');
        handler.tdoc.setConfig.settings.late = { enabled: false, practice: true };
        const switchArgs = postUpdateArgs('exam', '5');
        switchArgs[47] = 'team';
        switchArgs[48] = 0;
        let teamErr: unknown;
        try {
            await handler.postUpdate(...switchArgs);
        } catch (error) { teamErr = error; }
        expect(errorView(teamErr).field).to.equal('participationMode');
        expect(edits).to.have.length(0);

        const legacyExam = makeEditor('exam', [5]);
        (legacyExam.tdoc as any).legacyDeadline = {
            revision: 2,
            late: { enabled: true, onTimeAt: new Date('2099-01-01T01:00:00Z'), rules: { 0: 0.8 } },
        };
        const outOfRange = postUpdateArgs('exam', '5');
        outOfRange[2] = '2099-01-01';
        outOfRange[3] = '09:30';
        let windowErr: unknown;
        try {
            await legacyExam.postUpdate(...outOfRange);
        } catch (error) { windowErr = error; }
        expect(errorView(windowErr).field).to.equal('duration');

        const practiceExam = makeEditor('exam', [5]);
        (practiceExam.tdoc as any).legacyDeadline = {
            revision: 2,
            late: { enabled: false, practice: true },
        };
        const syncArgs = postUpdateArgs('exam', '5');
        syncArgs[21] = true;
        syncArgs[22] = true;
        syncArgs[23] = false;
        await practiceExam.postUpdate(...syncArgs);
        const submitEdit = edits.map((call) => call[2] as Record<string, unknown>).find((patch) => 'allowPostContestSubmit' in patch);
        expect(submitEdit?.allowPostContestSubmit).to.equal(true);

        edits.length = 0;
        const switchRule = makeEditor('exam', [5]);
        (switchRule.tdoc as any).legacyDeadline = { revision: 2, late: { enabled: false, practice: true } };
        await switchRule.postUpdate(...postUpdateArgs('oi', '5'), false, undefined, legacyPaperVersion(switchRule.tdoc));
        const unsetCall = edits.map((call) => call[3] as { unset?: Record<string, unknown> } | undefined).find((opts) => opts?.unset);
        expect(unsetCall?.unset?.legacyDeadline).to.equal(1);
    });

    it('never writes or wipes legacy maintainer[] during ContestEditHandler.postUpdate (even if forged)', async () => {
        const handler = makeEditor('acm', [5]);
        (handler.tdoc as Record<string, unknown>).maintainer = [77];
        const forgedArgs = postUpdateArgs('acm', '5');
        forgedArgs[16] = [999];
        await handler.postUpdate(...forgedArgs);
        expect(edits.length).to.be.greaterThan(0);
        for (const call of edits) {
            expect(call[2]).to.not.have.property('maintainer');
        }
    });
});

describe('legacy paper retry', { concurrency: false }, () => {
    function prepareAutoHidePaper(from: number[], to: number[]) {
        const handler = makeEditor('exam', from);
        handler.tdoc.autoHide = true;
        handler.tdoc.autoHideProblemPids = [...from];
        for (const pid of [...from, ...to]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
        const version = legacyPaperVersion(handler.tdoc);
        const saveAgain = () => handler.postUpdateProblems('system', 'contest', to.join(','), undefined,
            JSON.stringify({ version, scores: Object.fromEntries(to.map((pid) => [pid, 100])), quotas: null }), '{}');
        return { handler, saveAgain };
    }

    it('resumes a mixed paper edit after each failure without requiring rights to completed problems', async (t) => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 6, 9], [9, 7, 8]);
        const scheduled: number[][] = [];
        t.mock.method(scheduleStub, 'add', async (task: { pids: number[] }) => {
            scheduled.push(task.pids);
            return 'schedule-id';
        });
        failUnhide = 6;
        expect((await saveAgain().then(() => null, errorView))?.text).to.equal('fixture unhide failure');
        expect(visibilityWrites).to.deep.equal([{ pid: 5, hidden: false }]);
        problemRows.get(5)!.publishDenied = true;
        failUnhide = false;
        failHide = 8;
        expect((await saveAgain().then(() => null, errorView))?.text).to.equal('fixture hide failure');
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([9, 7, 8]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([8]);
        expect(recalcCalls).to.have.length(0);
        problemRows.get(6)!.publishDenied = true;
        problemRows.get(7)!.publishDenied = true;
        failHide = false;
        await saveAgain();
        expect(visibilityWrites).to.deep.equal([
            { pid: 5, hidden: false }, { pid: 6, hidden: false }, { pid: 7, hidden: true }, { pid: 8, hidden: true },
        ]);
        expect(scheduled.length).to.be.greaterThan(0);
        for (const targets of scheduled) expect(targets).to.deep.equal([9, 7, 8]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([]);
        expect(handler.tdoc.statusRecalcToken).to.equal(undefined);
        expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
    });

    it('excludes released problems from a stale worker task even when the next removal failed', async () => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 6, 9], [9]);
        failUnhide = 6;
        expect((await saveAgain().then(() => null, errorView))?.text).to.equal('fixture unhide failure');
        failUnhide = false;
        handler.tdoc.endAt = new Date(0);
        await contestModule.runContestScheduleTask({ domainId: 'system', tid: 'contest', operation: ['unhide'], pids: [5, 6, 9] });
        expect(visibilityWrites.map(({ pid }) => pid)).to.deep.equal([5, 6, 9]);
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([]);
        await saveAgain();
        expect(visibilityWrites).to.have.length(3);
        expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
    });

    it('resumes older paper removals recorded only in the tracked set', async () => {
        const { handler, saveAgain } = prepareAutoHidePaper([6, 9], [9]);
        handler.tdoc.pids = [9];
        handler.tdoc.autoHidePendingPids = [];
        handler.tdoc.statusRecalcToken = 'pending-recalculation';
        await saveAgain();
        expect(visibilityWrites).to.deep.equal([{ pid: 6, hidden: false }]);
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([9]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([]);
        expect(edits.some((edit) => Object.hasOwn(edit[2] as object, 'pids'))).to.equal(false);
        expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
    });

    it('retries only unfinished releases after expiry and respects a newly locked problem', async () => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 6, 9], [9]);
        handler.tdoc.endAt = new Date(0);
        failUnhide = 6;
        expect((await saveAgain().then(() => null, errorView))?.text).to.equal('fixture unhide failure');
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([6, 9]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([6, 9]);
        failUnhide = false;
        problemRows.get(6)!.lockHidden = true;
        await saveAgain();
        expect(visibilityWrites.map(({ pid }) => pid)).to.deep.equal([5, 9]);
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([]);
    });

    it('leaves a removed problem hidden when another exam claims it before the retry', async (t) => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 6, 9], [9]);
        failUnhide = 6;
        expect((await saveAgain().then(() => null, errorView))?.text).to.equal('fixture unhide failure');
        failUnhide = false;
        t.mock.method(documentStub.coll, 'findOne', async (query: {
            domainId: string; docType: number; docId: { $ne: string }; pids: number; autoHide: boolean; endAt: { $gt: Date };
        }) => {
            expect(query.domainId).to.equal('system');
            expect(query.docType).to.equal(documentStub.TYPE_CONTEST);
            expect(query.docId.$ne).to.equal('contest');
            expect(query.autoHide).to.equal(true);
            expect(query.endAt.$gt).to.be.instanceOf(Date);
            return query.pids === 6 ? { docId: 'other-exam' } : null;
        });
        await saveAgain();
        expect(visibilityWrites).to.deep.equal([{ pid: 5, hidden: false }]);
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([9]);
        expect(handler.tdoc.autoHidePendingPids).to.deep.equal([]);
    });

    it('stops paper recovery when the acknowledgement of one release no longer matches', async (t) => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 6, 9], [9]);
        t.mock.method(documentStub.coll, 'updateOne', async () => ({ matchedCount: 0 }));
        expect((await saveAgain().then(() => null, errorView))?.field).to.equal('autoHide');
        expect(visibilityWrites).to.deep.equal([{ pid: 5, hidden: false }]);
        expect(recalcCalls).to.have.length(0);
        expect(handler.response.body.legacyPaperVersion).to.equal(undefined);
    });

    it('keeps an untracked retained problem outside the automatic release scope', async () => {
        const { handler, saveAgain } = prepareAutoHidePaper([5, 9], [9, 7]);
        handler.tdoc.autoHideProblemPids = [5];
        problemRows.get(9)!.publishDenied = true;
        await saveAgain();
        expect(handler.tdoc.autoHideProblemPids).to.deep.equal([7]);
        handler.tdoc.endAt = new Date(0);
        await contestModule.runContestScheduleTask({ domainId: 'system', tid: 'contest', operation: ['unhide'], pids: [5, 9] });
        expect(visibilityWrites).to.deep.equal([
            { pid: 5, hidden: false }, { pid: 7, hidden: true }, { pid: 7, hidden: false },
        ]);
    });

    it('requires acknowledgement of the same recalculation before reporting success', async (t) => {
        const handler = makeEditor('exam', [5]);
        const version = legacyPaperVersion(handler.tdoc);
        t.mock.method(documentStub.coll, 'findOneAndUpdate', async () => null);
        const result = handler.postUpdateProblems('system', 'contest', '5', undefined,
            JSON.stringify({ version, scores: { 5: 30 }, quotas: null }), '{}');
        expect((await result.then(() => null, errorView))?.field).to.equal('paperEdit');
        expect(handler.response.body.legacyPaperVersion).to.equal(undefined);
    });

    [true, false].forEach((adding) => {
        it(`finishes pending ${adding ? 'hide' : 'unhide'} and recalculation on an exact replay`, async () => {
            const from = adding ? [5] : [5, 6];
            const to = adding ? [5, 6] : [5];
            const handler = makeEditor('exam', from);
            handler.tdoc.autoHide = true;
            handler.tdoc.autoHideProblemPids = [...from];
            for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
            const original = legacyPaperVersion(handler.tdoc);
            const replayPaperSave = (version = original, hints = '{}') => handler.postUpdateProblems(
                'system', 'contest', to.join(','), undefined,
                JSON.stringify({ version, scores: Object.fromEntries(to.map((pid) => [pid, 100])), quotas: null }), hints,
            );
            failHide = adding;
            failUnhide = !adding;
            const error = await replayPaperSave().then(() => null, (e: Error) => e);
            expect(error?.message).to.equal(adding ? 'fixture hide failure' : 'fixture unhide failure');
            expect(handler.tdoc.pids).to.deep.equal(to);
            expect(handler.tdoc.statusRecalcToken).to.be.a('string');
            expect(recalcCalls).to.have.length(0);
            const written = legacyPaperVersion(handler.tdoc);
            expect(written).not.to.equal(original);
            failHide = false;
            failUnhide = false;
            expect((await replayPaperSave(original, '{"5":"off"}').then(() => null, errorView))?.field).to.equal('paperEdit');
            handler.user.hasPerm = (permission) => permission === PERM.PERM_EDIT_CONTEST_SELF;
            expect((await replayPaperSave(written).then(() => null, (e: Error) => e))?.name).to.equal('PermissionError');
            expect(visibilityWrites).to.have.length(0);
            expect(recalcCalls).to.have.length(0);
            handler.user.hasPerm = () => true;
            await replayPaperSave(adding ? original : written);
            expect(visibilityWrites).to.deep.equal([{ pid: 6, hidden: adding }]);
            expect(handler.tdoc.autoHideProblemPids).to.deep.equal(to);
            expect(handler.tdoc.autoHidePendingPids).to.deep.equal([]);
            expect(handler.tdoc.statusRecalcToken).to.equal(undefined);
            expect(recalcCalls).to.deep.equal([{ kind: 'legacy' }]);
            expect(handler.response.body.legacyPaperVersion).to.equal(written);
            expect(edits.filter((edit) => Object.hasOwn(edit[2] as object, 'pids'))).to.have.length(1);
            await replayPaperSave(written);
            expect(visibilityWrites).to.have.length(1);
            expect(recalcCalls).to.have.length(1);
        });
    });

    it('does not repeat finished visibility work when retrying a failed recalculation', async () => {
        const handler = makeEditor('exam', [5]);
        handler.tdoc.autoHide = true;
        for (const pid of [5, 6]) problemRows.set(pid, { docId: pid, pid: `P${pid}`, title: 'Code', problemKind: 'programming' });
        const version = legacyPaperVersion(handler.tdoc);
        const retrySave = () => handler.postUpdateProblems('system', 'contest', '5,6', undefined,
            JSON.stringify({ version, scores: { 5: 50, 6: 50 }, quotas: null }), '{}');
        failRecalc = true;
        expect((await retrySave().then(() => null, (e: Error) => e))?.message).to.equal('recalc fixture failure');
        expect(visibilityWrites).to.have.length(1);
        failRecalc = false;
        await retrySave();
        expect(recalcCalls).to.have.length(2);
        expect(visibilityWrites).to.have.length(1);
        expect(handler.tdoc.statusRecalcToken).to.equal(undefined);
    });
});

function vigilPostUpdateArgs(overrides: {
    tid?: string | null;
    rule?: string;
    pids?: string;
    vigilEnabled?: boolean;
    entryMode?: 'open' | 'client_required';
    screenshotIntervalMs?: number | null;
    clientLoginBlockBeforeMinutes?: number | null;
    clientLoginBlockAfterMinutes?: number | null;
    liveEnabled?: boolean;
    recordEnabled?: boolean;
    cameraEnabled?: boolean;
    vigilProcessWhitelist?: string;
    reviewProcessStarts?: boolean;
} = {}): unknown[] {
    return [
        'forged-domain',
        overrides.tid === undefined ? 'contest' : overrides.tid,
        '2099-01-01',
        '08:00',
        2,
        'Contest',
        'Body',
        overrides.rule ?? 'acm',
        overrides.pids ?? '5',
        false,
        '',
        false,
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
        overrides.vigilEnabled ?? false,
        overrides.entryMode ?? 'open',
        'strict',
        false,
        false,
        'strict',
        '',
        '',
        '',
        false,
        overrides.screenshotIntervalMs ?? null,
        undefined,
        overrides.clientLoginBlockBeforeMinutes ?? null,
        overrides.clientLoginBlockAfterMinutes ?? null,
        overrides.liveEnabled ?? true,
        overrides.recordEnabled ?? false,
        overrides.cameraEnabled ?? true,
        null,
        overrides.vigilProcessWhitelist ?? '',
        overrides.reviewProcessStarts ?? false,
        'none',
        [],
        [],
        null,
        null,
        '',
        null,
        '',
        undefined,
        '',
        '',
        '',
        false,
        undefined,
        undefined,
    ];
}

describe('contest Vigil & buffer pre-write validation (#60 & #72)', { concurrency: false }, () => {
    const seedProblems = () => {
        problemRows.set(5, { docId: 5, pid: 'P5', title: 'Code', problemKind: 'programming' });
        problemRows.set(6, { docId: 6, pid: 'P6', title: 'Code2', problemKind: 'programming' });
    };

    it('rejects invalid screenshotIntervalMs and reviewProcessStarts whitelist before any DB mutation on create and edit', async () => {
        for (const isCreate of [true, false]) {
            edits.length = 0;
            adds.length = 0;
            latchBeforeCalls.length = 0;
            visibilityWrites.length = 0;
            seedProblems();
            const handler = makeEditor('acm', [5]);
            handler.user.hasPerm = () => true;
            handler.user.hasPriv = () => true;
            if (isCreate) {
                (handler as unknown as { tdoc: undefined }).tdoc = undefined;
                currentEditorDoc = null;
            }
            const shotErr = await handler.postUpdate(...vigilPostUpdateArgs({
                tid: isCreate ? null : 'contest',
                pids: '5,6',
                vigilEnabled: true,
                screenshotIntervalMs: 5500,
            })).then(() => null, errorView);
            expect(shotErr?.field).to.equal('screenshotIntervalMs');
            expect(adds).to.have.length(0);
            expect(edits).to.have.length(0);
            expect(latchBeforeCalls).to.have.length(0);
            expect(visibilityWrites).to.have.length(0);

            const whitelistErr = await handler.postUpdate(...vigilPostUpdateArgs({
                tid: isCreate ? null : 'contest',
                pids: '5,6',
                vigilEnabled: true,
                reviewProcessStarts: true,
                vigilProcessWhitelist: '',
            })).then(() => null, errorView);
            expect(whitelistErr?.field).to.equal('vigilProcessWhitelist');
            expect(adds).to.have.length(0);
            expect(edits).to.have.length(0);
            expect(latchBeforeCalls).to.have.length(0);
            expect(visibilityWrites).to.have.length(0);
        }
    });

    it('runs assertVigilMediaChange before latch or write #1 when disabling recordEnabled on a published contest', async () => {
        seedProblems();
        const handler = makeEditor('acm', [5]);
        (handler as unknown as { ctx?: { db: unknown } }).ctx = { db: {} };
        (handler.tdoc as Record<string, unknown>).recordEnabled = true;
        (handler.tdoc as Record<string, unknown>).vigilEnabled = true;
        vigilMediaError = new Error('assert_vigil_media_rejected');
        const err = await handler.postUpdate(...vigilPostUpdateArgs({
            tid: 'contest',
            pids: '5,6',
            vigilEnabled: true,
            liveEnabled: true,
            recordEnabled: false,
        })).then(() => null, (e: Error) => e);
        expect(err?.message).to.equal('assert_vigil_media_rejected');
        expect(edits).to.have.length(0);
        expect(latchBeforeCalls).to.have.length(0);
        expect(visibilityWrites).to.have.length(0);
        expect(handler.tdoc.statusRecalcToken).to.equal(undefined);
    });

    it('rejects clientLoginBlockBeforeMinutes / AfterMinutes > 525600 and Date overflows before any DB write', async () => {
        for (const [field, afterMin, beforeMin] of [
            ['clientLoginBlockAfterMinutes', 525_601, null],
            ['clientLoginBlockAfterMinutes', 200_000_000_000, null],
            ['clientLoginBlockBeforeMinutes', null, 200_000_000_000],
        ] as const) {
            edits.length = 0;
            latchBeforeCalls.length = 0;
            seedProblems();
            const handler = makeEditor('acm', [5]);
            const err = await handler.postUpdate(...vigilPostUpdateArgs({
                tid: 'contest',
                pids: '5,6',
                vigilEnabled: true,
                entryMode: 'client_required',
                clientLoginBlockAfterMinutes: afterMin,
                clientLoginBlockBeforeMinutes: beforeMin,
            })).then(() => null, errorView);
            expect(err?.field).to.equal(field);
            expect(edits).to.have.length(0);
            expect(adds).to.have.length(0);
            expect(latchBeforeCalls).to.have.length(0);
        }

        // Near-max Date overflow on configured set even when buffer <= 525600
        edits.length = 0;
        latchBeforeCalls.length = 0;
        seedProblems();
        const setHandler = makeEditor('contest', [5]);
        setHandler.tdoc.setConfig = createDraftConfig('contest');
        setHandler.tdoc.beginAt = new Date(8_640_000_000_000_000 - 120_000);
        setHandler.tdoc.endAt = new Date(8_640_000_000_000_000 - 60_000);
        const overflowErr = await setHandler.postUpdate(...vigilPostUpdateArgs({
            tid: 'contest',
            rule: 'contest',
            pids: '5',
            vigilEnabled: true,
            entryMode: 'client_required',
            clientLoginBlockAfterMinutes: 30,
        })).then(() => null, errorView);
        expect(overflowErr?.field).to.equal('clientLoginBlockAfterMinutes');
        expect(edits).to.have.length(0);
        expect(latchBeforeCalls).to.have.length(0);
    });

    it('rejects changing an unrankRoster-enabled legacy ioi/acm contest to an unsupported rule (CR3-O2-02)', async () => {
        for (const sourceRule of ['ioi', 'acm'] as const) {
            for (const targetRule of ['oi', 'exam'] as const) {
                edits.length = 0;
                const handler = makeEditor(sourceRule, [5]);
                handler.tdoc.participationMode = 'individual';
                handler.tdoc.unrankRosterEnabled = true;
                handler.tdoc.unrankRosterUids = [101];

                const err = await handler.postUpdate(...vigilPostUpdateArgs({ tid: 'contest', rule: targetRule, pids: '5' })).then(() => null, errorView);
                expect(err, `${sourceRule} -> ${targetRule}`).to.deep.equal({
                    field: 'rule',
                    text: '这场比赛已打开指定打星名单，请先关闭后再修改赛制或参赛方式。',
                });
                expect(edits).to.have.length(0);
            }

            edits.length = 0;
            const sameRule = makeEditor(sourceRule, [5]);
            sameRule.tdoc.participationMode = 'individual';
            sameRule.tdoc.unrankRosterEnabled = true;
            sameRule.tdoc.unrankRosterUids = [101];
            await sameRule.postUpdate(...vigilPostUpdateArgs({ tid: 'contest', rule: sourceRule, pids: '5' }));
            expect(edits.length).to.be.greaterThan(0);
            expect((edits[0][2] as Record<string, unknown>).rule).to.equal(sourceRule);
        }
    });

    it('exposes parsed vigilGlobalProcessWhitelist and vigilLinkedExamEvents on ContestEditHandler.get (#40/#108/#67)', async () => {
        globalProcessWhitelist = 'Code.exe\npython.exe, msedge.exe';
        linkedExamEvents = [{ _id: { toHexString: () => '66b800000000000000000101' }, title: '期末机考' }];
        const handler = makeEditor('acm', [5]);
        await handler.get('system', 'contest');
        expect(handler.response.body.vigilGlobalProcessWhitelist).to.deep.equal(['Code.exe', 'python.exe', 'msedge.exe']);
        expect(handler.response.body.vigilLinkedExamEvents).to.deep.equal([
            { id: '66b800000000000000000101', title: '期末机考' },
        ]);
    });
});
