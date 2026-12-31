import { beforeEach, describe, it } from 'node:test';
import { Time } from '@hydrooj/utils/lib/utils';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig, type SetConfig } from '@hydrooj/common';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';
import { legacyPaperVersion } from '../src/lib/legacy-paper-edit';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

const hydroHost = globalThis as unknown as {
    Hydro?: { model: Record<string, unknown>; ui?: Record<string, unknown> };
};
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
if (!hydroHost.Hydro.model) hydroHost.Hydro.model = {};
if (!hydroHost.Hydro.ui) hydroHost.Hydro.ui = {};

const { PERM } = require('../src/model/builtin') as {
    PERM: { PERM_ATTEND_HOMEWORK: bigint };
};

const DOMAIN = 'system';
const UID = 42;
const homeworkId = new ObjectId('64b0000000000000000000b2');
/** Students only see homework assigned to one of their groups (student-sets-entry D3). */
const HOMEWORK_GROUP = new ObjectId('64b0000000000000000000c1');

registerStudentDirectory(
    new InMemoryStudentDirectory({
        groups: [{ _id: HOMEWORK_GROUP, domainId: DOMAIN, schoolId: new ObjectId('64b0000000000000000000d1'), name: '测试班', ownerUid: UID }],
        students: [studentRecord({ domainId: DOMAIN, boundUserId: UID, groupIds: [HOMEWORK_GROUP] })],
    }),
);
const hour = Time.hour;
const RANGE_MESSAGE = '个人限时必须大于 0，且不能超过开放时间';
const EXTENSION_MESSAGE = '个人限时和允许迟交不能同时打开';
const SCORE_MESSAGE = '题目分数无效';
const START_MESSAGE = '这份作业没有个人限时，不需要开始作答';

interface TimedDoc {
    rule?: string;
    duration?: number;
    beginAt: Date;
    endAt: Date;
}

interface StatusDoc {
    attend?: number;
    startAt?: Date | null;
    journal?: unknown[];
}

interface HomeworkDoc extends TimedDoc {
    hintOverrides?: Record<number, 'on' | 'off'>;
    domainId: string;
    docId: ObjectId;
    owner: number;
    rule: string;
    title: string;
    content: string;
    pids: number[];
    assign: string[];
    penaltySince: Date;
    duration?: number;
    participantScopeMode?: string;
    participantGroupIds?: ObjectId[];
    setConfig?: SetConfig;
    legacyDeadline?: { revision: number; late: unknown };
    setAudienceConfirmed?: boolean;
    score?: Record<number, number>;
    statusRecalcToken?: string;
}

interface ProblemRow {
    docId: number;
    pid: string;
    title: string;
}

interface ErrorView {
    name: string;
    field: string;
    text: string;
}

interface SaveInput {
    tid?: ObjectId;
    extensionDays?: number;
    content?: string;
    pids?: string;
    contestDuration?: number;
    problemScores?: string;
    beginAtDate?: string;
    beginAtTime?: string;
    penaltySinceDate?: string;
    penaltySinceTime?: string;
}

interface KindCall {
    domainId: string;
    type: string;
    next: number[];
    previous: number[];
}

interface StatusWrite {
    domainId: string;
    tid: unknown;
    uid: number;
    startAt: Date | null;
    issuedPaperPids?: number[];
    issuedStatements?: Record<number, string>;
}

interface TestUser {
    _id: number;
    group: string[];
    timeZone: string;
    hasPerm: (perm: bigint) => boolean;
    hasPriv: (priv: number) => boolean;
    own: (doc: { owner?: number }) => boolean;
}

interface HandlerBase {
    domain: { _id: string };
    user: TestUser;
    response: { body: Record<string, unknown>; template?: string; redirect?: string };
    request: { ip: string };
    paginate: (...args: unknown[]) => Promise<[unknown[], number, number]>;
    url: (name: string, args?: Record<string, unknown>) => string;
    back: () => void;
    checkPerm: (perm: bigint) => void;
    prepare: (domainId: string, tid: ObjectId) => Promise<void>;
    get: (domainId: string, tid: ObjectId, page?: number) => Promise<void>;
    postUpdate: (...args: unknown[]) => Promise<void>;
    postUpdateProblems: (...args: unknown[]) => Promise<void>;
    postStart?: () => Promise<void>;
}

interface ContestClock {
    isOngoing: (tdoc: TimedDoc, tsdoc?: StatusDoc | null) => boolean;
    isNotStarted: (tdoc: TimedDoc) => boolean;
    isDone: (tdoc: TimedDoc, tsdoc?: StatusDoc | null) => boolean;
    homeworkStartRequired?: (tdoc: TimedDoc, tsdoc?: StatusDoc | null) => boolean;
}

const contestPath = require.resolve('../src/model/contest.ts');
const homeworkPath = require.resolve('../src/handler/homework.ts');
const adds: unknown[][] = [];
const edits: unknown[][] = [];
const kindCalls: KindCall[] = [];
const callTrace: string[] = [];
const setCalls: StatusWrite[] = [];
const attendCalls: string[] = [];
const recalcIds: string[] = [];
const infoCalls: unknown[][] = [];
const permChecks: bigint[] = [];
const backCalls: string[] = [];
let currentHomework: HomeworkDoc;
let status: StatusDoc = { attend: 1, journal: [] };
let allowAttend = true;
let failRecalc = false;
let visibleProblems: ProblemRow[] = [{ docId: 3, pid: 'P3', title: 'Triple' }];

function errorView(error: unknown): ErrorView {
    if (!error || typeof error !== 'object') return { name: '', field: '', text: '' };
    const named = error as { name?: unknown; params?: unknown };
    const params = Array.isArray(named.params) ? named.params : [];
    const field = typeof params[0] === 'string' ? params[0] : '';
    const text = params.length >= 3 ? String(params[2]) : '';
    return {
        name: typeof named.name === 'string' ? named.name : '',
        field,
        text,
    };
}

function describeLog(value: unknown): string {
    if (value instanceof Date) return value.toISOString();
    if (value instanceof ObjectId) return value.toHexString();
    if (value && typeof value === 'object') {
        return JSON.stringify(value, (_key, item) => {
            if (item instanceof ObjectId) return item.toHexString();
            if (item instanceof Date) return item.toISOString();
            return item;
        });
    }
    return String(value);
}

function loggedText(): string {
    return infoCalls.map((args) => args.map((arg) => describeLog(arg)).join(' ')).join('\n');
}

function scoreAt(payload: unknown, pid: number): unknown {
    if (!payload || typeof payload !== 'object') return undefined;
    const score = (payload as { score?: unknown }).score;
    if (!score || typeof score !== 'object') return undefined;
    return (score as Record<string, unknown>)[String(pid)];
}

function idsOf(value: readonly number[] | undefined): number[] {
    return value ? [...value] : [];
}

function at(offset: number): Date {
    return new Date(Date.now() + offset);
}

function timedDoc(rule: string, duration: number | undefined, beginOffset: number, endOffset: number): TimedDoc {
    return {
        rule,
        duration,
        beginAt: at(beginOffset),
        endAt: at(endOffset),
    };
}

/** Pre-change isOngoing. Personal-limit homework is the only intended difference. */
function legacyOngoing(tdoc: TimedDoc, tsdoc?: StatusDoc | null): boolean {
    const now = new Date();
    if (tsdoc && tdoc.duration && tsdoc.startAt <= new Date(Date.now() - Math.floor(tdoc.duration * hour))) return false;
    return tdoc.beginAt <= now && now < tdoc.endAt;
}

function openHomework(extra: Partial<HomeworkDoc> = {}): HomeworkDoc {
    const now = Date.now();
    return {
        domainId: DOMAIN,
        docId: homeworkId,
        owner: 99,
        rule: 'homework',
        title: '作业',
        content: '',
        pids: [3],
        assign: [],
        beginAt: new Date(now - hour),
        endAt: new Date(now + 4 * hour),
        penaltySince: new Date(now + 4 * hour),
        duration: 1.5,
        participantScopeMode: 'groups',
        participantGroupIds: [HOMEWORK_GROUP],
        ...extra,
    };
}

function clearWrites(): void {
    adds.length = 0;
    edits.length = 0;
    kindCalls.length = 0;
    callTrace.length = 0;
    setCalls.length = 0;
    attendCalls.length = 0;
    recalcIds.length = 0;
    infoCalls.length = 0;
    permChecks.length = 0;
    backCalls.length = 0;
}

class HomeworkLogger {
    info(...args: unknown[]) {
        infoCalls.push(args);
    }

    error() {
        return undefined;
    }

    warn() {
        return undefined;
    }
}

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

async function assertContainerProblemKinds(
    domainId: string,
    type: string,
    next: readonly number[],
    previous?: readonly number[],
) {
    kindCalls.push({
        domainId,
        type,
        next: [...next],
        previous: idsOf(previous),
    });
    callTrace.push('kind');
}

const kindGuardStub = {
    __esModule: true as const,
    assertContainerProblemKinds,
    default: undefined as unknown,
};
kindGuardStub.default = kindGuardStub;

const contestStub = {
    requirePublishedForStudent() {},
    canShowScoreboard() { return false; },
    async get(domainId: string) {
        attendCalls.push(`get:${domainId}`);
        return currentHomework;
    },
    async getStatus(domainId: string) {
        attendCalls.push(`status:${domainId}`);
        return status;
    },
    async add(...args: unknown[]) {
        adds.push(args);
        return homeworkId;
    },
    async edit(...args: unknown[]) {
        edits.push(args);
        currentHomework = { ...currentHomework, ...(args[2] as Partial<HomeworkDoc>) };
        return undefined;
    },
    async del() {
        return undefined;
    },
    async attend(domainId: string, tid: unknown, uid: number) {
        attendCalls.push(`${domainId}:${String(tid)}:${uid}`);
        status.attend = 1;
    },
    async setStatus(domainId: string, tid: unknown, uid: number, update: { startAt?: Date | null }) {
        const startAt = update.startAt instanceof Date ? update.startAt : null;
        setCalls.push({ domainId, tid, uid, startAt });
        if (update.startAt instanceof Date) status.startAt = update.startAt;
    },
    async recalcConfiguredSet(doc: HomeworkDoc) {
        recalcIds.push(`${doc.domainId}:${String(doc.docId)}`);
        if (failRecalc) throw new Error('fixture recalc failure');
        delete currentHomework.statusRecalcToken;
    },
    async canShowSelfRecordForUser() { return true; },
    async canShowScoreboardForUser() { return true; },
    async recalcStatus(domainId: string, id: unknown) {
        recalcIds.push(`${domainId}:${String(id)}`);
        if (failRecalc) throw new Error('fixture recalc failure');
        delete currentHomework.statusRecalcToken;
    },
    isOngoing(tdoc: TimedDoc, tsdoc?: StatusDoc | null) {
        return contestClock.isOngoing(tdoc, tsdoc);
    },
    isNotStarted(tdoc: TimedDoc) {
        return contestClock.isNotStarted(tdoc);
    },
    isDone(tdoc: TimedDoc, tsdoc?: StatusDoc | null) {
        return contestClock.isDone(tdoc, tsdoc);
    },
    canShowSelfRecord() {
        return true;
    },
    isExtended() {
        return false;
    },
};

const problemAccessStub = {
    async assertProblemBankSelection() {
        callTrace.push('bank');
    },
    async readContextViewableProblems() {
        return visibleProblems.map((row) => ({ ...row }));
    },
};

function cursor() {
    const value = {
        project() {
            return value;
        },
        sort() {
            return value;
        },
        async toArray() {
            return [];
        },
    };
    return value;
}

const defaultModel = new Proxy({}, { get: () => async () => undefined });

function contestLoadStub(request: string): unknown {
    if (request === '../context') return { Context: class ContextStub {}, Service: class ServiceStub {} };
    if (request === '../error') return new Proxy({}, { get: () => class extends Error {} });
    if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
    if (request === '../service/bus') return { __esModule: true, default: defaultModel, parallelAllSettled: async () => undefined };
    if (request === '../service/db') {
        return {
            __esModule: true,
            default: {
                collection: () => new Proxy({}, { get: () => async () => undefined }),
            },
        };
    }
    if (request === './builtin') {
        return {
            PERM: {},
            PRIV: {},
            STATUS: { STATUS_ACCEPTED: 1, STATUS_WRONG_ANSWER: 2, STATUS_COMPILE_ERROR: 7 },
            STATUS_SHORT_TEXTS: {},
        };
    }
    if (request === './contest-participation') {
        return {
            getParticipationMode: (tdoc: { participationMode?: string }) => (tdoc?.participationMode === 'team' ? 'team' : 'individual'),
            isTeamBatchFinalizationPending: () => false,
            normalizeParticipationConfig: (tdoc: unknown) => tdoc,
            planParticipationModeTransition: () => ({}),
            teamModeClearConfirmation: () => '',
        };
    }
    if (request === './contest-team-status') return defaultModel;
    if (request === './document') return { TYPE_CONTEST: 30 };
    if (request === './message' || request === './record') return { __esModule: true, default: defaultModel };
    if (request === './problem') {
        const problemStub = { getMultiStatus: () => ({ toArray: async () => [] }), getList: async () => ({}) };
        return { __esModule: true, default: problemStub, ProblemModel: problemStub };
    }
    if (request === './user') {
        return {
            __esModule: true,
            default: { async getListForRender() { return {}; } },
            User: class UserStub {},
        };
    }
    if (request === './oplog') return defaultModel;
    if (request === './contest-team') return {};
    if (request === './contest-team-gate') {
        return { withContestTeamBoundary: async (_domainId: string, _tid: unknown, work: () => unknown) => work() };
    }
    return null;
}

function homeworkLoadStub(request: string): unknown {
    if (request === '@hydrooj/utils/lib/utils') return { sortFiles: (files: unknown[]) => files, Time, randomstring: () => 'homework-test-recalc-token' };
    if (request === '@hydrooj/utils') return { Logger: HomeworkLogger };
    if (request === '../model/contest') return contestStub;
    if (request === '../model/document') return { TYPE_CONTEST: 30, coll: { findOneAndUpdate: async () => ({}) } };
    if (request === '../model/discussion') return { getMulti: () => cursor() };
    if (request === '../model/problem') {
        return {
            PROJECTION_CONTEST_LIST: ['docId', 'title'],
            assertProblemAclDomain() {
                return undefined;
            },
            async getList(_domain: string, pids: number[]) {
                return Object.fromEntries(visibleProblems.filter((row) => pids.includes(row.docId))
                    .map((row) => [row.docId, { ...row, config: { maxScore: 100 } }]));
            },
        };
    }
    if (request === '../model/problem-access') return problemAccessStub;
    if (request === '../model/record') return { async getList() { return {}; } };
    if (request === '../model/storage') return {};
    if (request === '../model/system') return { get: () => 1024 };
    if (request === '../model/training') {
        return {
            async get() {
                return null;
            },
            async attachContestToCourseChapter() {
                return true;
            },
        };
    }
    if (request === '../model/user') {
        return {
            async getList() {
                return {};
            },
            async listGroup() {
                return [];
            },
        };
    }
    if (request === '../lib/course-access') {
        return {
            canManageCourse(user: TestUser, doc: { owner?: number }, _perm: unknown) {
                return user.own(doc) || user.hasPriv(0);
            },
            async assertCourseAccessible() {
                return undefined;
            },
        };
    }
    if (request === '../service/server') {
        return {
            Handler: class HandlerStub {},
            param: noopDecorator,
            post: noopDecorator,
            Types: new Proxy({}, { get: () => () => ({}) }),
        };
    }
    if (request === './contest') {
        return {
            ContestCodeHandler: class ContestCodeHandler {},
            ContestFileDownloadHandler: class ContestFileDownloadHandler {},
            ContestScoreboardHandler: class ContestScoreboardHandler {},
        };
    }
    return null;
}

const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
    if (parent?.filename.endsWith('/lib/legacy-paper-start.ts')) {
        if (request === '../model/record') return { default: { coll: { findOne: async () => null } } };
        if (request === '../model/paper-draft') return { coll: { findOne: async () => null } };
        if (request === './issued-paper') {
            return { captureIssuedStatements: async (doc: HomeworkDoc, pids: number[]) => {
                expect(doc.domainId).to.equal(DOMAIN);
                expect(pids).to.deep.equal(doc.pids);
                return Object.fromEntries(pids.map((pid) => [pid, `issued-${pid}`]));
            } };
        }
        if (request === '../model/document') {
            return {
                TYPE_CONTEST: 30,
                get: async () => currentHomework,
                collStatus: {
                    async updateOne(filter: Record<string, unknown>, { $set }: {
                        $set: Pick<StatusWrite, 'startAt' | 'issuedStatements' | 'issuedPaperPids'>;
                    }) {
                        expect(filter).to.deep.include({
                            domainId: DOMAIN, docType: 30, docId: homeworkId, uid: UID, attend: 1,
                            issuedStatements: { $exists: false }, issuedPaperPids: { $exists: false },
                        });
                        expect(filter[$set.issuedStatements ? '$nor' : '$or']).to.deep.include({ 'journal.0': { $exists: true } });
                        if (!status.attend || (status.startAt ?? null) !== filter.startAt || Boolean(status.journal?.length) === Boolean($set.issuedStatements)) {
                            return { matchedCount: 0 };
                        }
                        setCalls.push({ domainId: DOMAIN, tid: homeworkId, uid: UID, ...$set });
                        status.startAt = $set.startAt;
                        return { matchedCount: 1 };
                    },
                    async findOne() { return { startAt: status.startAt }; },
                },
            };
        }
    }
    if (request === '../model/document') return { TYPE_CONTEST: 30, coll: { findOneAndUpdate: async () => ({}) } };
    if (parent?.filename.endsWith('/lib/set-paper-edit.ts') && request === '../service/db') {
        return { collection: () => ({ find: () => ({ toArray: async () => [] }) }) };
    }
    if ((parent?.filename.endsWith('/lib/set-publish-facts.ts') || parent?.filename.endsWith('/lib/set-paper-edit.ts'))
        && request === '../model/problem') {
        return { getList: async (_domain: string, pids: number[]) => Object.fromEntries(visibleProblems
            .filter((row) => pids.includes(row.docId)).map((row) => [row.docId, { ...row, config: { maxScore: 100 } }])) };
    }
    // Kept for the whole file so a dynamic require of the kind guard still hits the stub.
    if (request.includes('container-problem-kinds')) return kindGuardStub;
    if (parent?.filename === contestPath) {
        const stub = contestLoadStub(request);
        if (stub) return stub;
    }
    if (parent?.filename === homeworkPath) {
        if (request === '../model/oplog') return { add: async () => undefined };
        if (request === '../model/exam-control') {
            return {
                async latchContestFeedbackBeforeSettingsChange() { return undefined; },
                async latchContestFeedbackAfterSettingsChange() { return undefined; },
                async recordExamParticipantEntry() { return undefined; },
                async assertParticipantCanOpenRound() { return undefined; },
                async assertParticipantCanWrite() { return undefined; },
                async hasActiveExtendedRoundForUser() { return false; },
                async resolveContestAfterDeadlineState(_d: string, _t: ObjectId, now = new Date()) {
                    return { open: false, bufferEndAt: now, blockingCount: 0, latestBlockingDeadline: null };
                },
                async getParticipantControl() {
                    return {
                        firstEnteredAt: null,
                        paused: false,
                        pausedAt: null,
                        pausedBy: null,
                        controlVersion: 0,
                        networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null },
                        roundFeedbackFacts: {},
                    };
                },
                computeEffectiveNetworkWait(control: any) {
                    return control?.networkWait ?? { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null };
                },
            };
        }
        if (request === '../lib/set-student-state') {
            return {
                loadSetStudentState: async () => null,
                setWorkspaceState: () => ({}),
                loadStudentExamControlProjection: async () => null,
                attachExamControlToWorkspace: (ws: unknown, ec: unknown) => (ec ? { ...(ws as object), examControl: ec } : ws),
                parseOptionalExpectedControlVersion: () => undefined,
            };
        }
        const stub = homeworkLoadStub(request);
        if (stub) return stub;
    }
    return originalLoad.call(this, request, parent, isMain);
};

let contestClock: ContestClock;
delete require.cache[contestPath];
contestClock = require(contestPath) as ContestClock;

interface HomeworkModule {
    apply: (ctx: {
        Route: (name: string, path: string, HandlerClass: new () => HandlerBase) => void;
        inject: (deps: string[], callback: (ctx: { Route: () => void }) => unknown) => unknown;
    }) => Promise<void>;
}

delete require.cache[homeworkPath];
const homeworkModule = require(homeworkPath) as HomeworkModule;
const routes: Record<string, new () => HandlerBase> = {};
void homeworkModule.apply({
    Route(name, _path, HandlerClass) {
        routes[name] = HandlerClass;
    },
    async inject(_deps, callback) {
        return callback({
            Route() {
                return undefined;
            },
        });
    },
});

function makeUser(student: boolean): TestUser {
    return {
        _id: UID,
        group: [],
        timeZone: 'UTC',
        hasPerm: () => !student,
        hasPriv: () => false,
        own: () => !student,
    };
}

function bindHandler(handler: HandlerBase, student: boolean): HandlerBase {
    handler.domain = { _id: DOMAIN };
    handler.user = makeUser(student);
    handler.response = { body: {} };
    handler.request = { ip: '127.0.0.1' };
    handler.paginate = async () => [[], 1, 0];
    handler.url = () => '/target';
    handler.back = () => {
        backCalls.push('back');
    };
    handler.checkPerm = (perm: bigint) => {
        permChecks.push(perm);
        if (perm === PERM.PERM_ATTEND_HOMEWORK && !allowAttend) {
            const error = new Error('permission');
            error.name = 'PermissionError';
            throw error;
        }
    };
    return handler;
}

function makeEditor(): HandlerBase {
    const HomeworkEditHandler = routes.homework_edit;
    return bindHandler(new HomeworkEditHandler(), false);
}

function makeDetail(): HandlerBase {
    const HomeworkDetailHandler = routes.homework_detail;
    return bindHandler(new HomeworkDetailHandler(), true);
}

function saveArgs(input: SaveInput): unknown[] {
    return [
        'forged-domain',
        input.tid,
        input.beginAtDate ?? '2026-07-13',
        input.beginAtTime ?? '00:00',
        input.penaltySinceDate ?? '2026-07-13',
        input.penaltySinceTime ?? '02:00',
        input.extensionDays ?? 0,
        { 1: 0.9 },
        '作业',
        input.content,
        input.pids ?? '',
        false,
        [],
        [],
        [],
        'groups',
        [HOMEWORK_GROUP.toHexString()],
        undefined,
        0,
        input.contestDuration,
        input.problemScores,
    ];
}

async function trySave(input: SaveInput): Promise<ErrorView> {
    const handler = makeEditor();
    try {
        const args = saveArgs(input);
        if (input.tid && !currentHomework.setConfig) args[28] = legacyPaperVersion(currentHomework);
        await handler.postUpdate(...args);
        return { name: '', field: '', text: '' };
    } catch (error) {
        return errorView(error);
    }
}

async function readDetail(): Promise<Record<string, unknown>> {
    const handler = makeDetail();
    await handler.prepare('forged-domain', homeworkId);
    await handler.get('forged-domain', homeworkId, 1);
    return handler.response.body;
}

async function tryStart(): Promise<ErrorView> {
    const handler = makeDetail();
    await handler.prepare('forged-domain', homeworkId);
    expect(typeof handler.postStart, 'HomeworkDetailHandler.postStart').to.equal('function');
    try {
        await handler.postStart();
        return { name: '', field: '', text: '' };
    } catch (error) {
        return errorView(error);
    }
}

beforeEach(() => {
    clearWrites();
    allowAttend = true;
    failRecalc = false;
    visibleProblems = [{ docId: 3, pid: 'P3', title: 'Triple' }];
    currentHomework = openHomework();
    status = { attend: 1, journal: [] };
});

function savePaperPoints(points: Record<number, number>) {
    const edit = { revision: currentHomework.setConfig!.revision, points, excluded: [], target: null, quotas: null };
    return makeEditor().postUpdateProblems('forged-domain', homeworkId, Object.keys(points).join(','), undefined, JSON.stringify(edit));
}

describe('homework personal limit', { concurrency: false }, () => {
    it('rejects an old full homework form after another editor changes its paper and hints', async () => {
        const handler = makeEditor();
        const version = legacyPaperVersion(currentHomework);
        const args = saveArgs({ tid: homeworkId, pids: '3', problemScores: '{"3":20}' });
        currentHomework = { ...currentHomework, pids: [3, 4], score: { 3: 40, 4: 60 }, hintOverrides: { 4: 'off' } };
        for (const expected of [version, undefined]) {
            args[28] = expected;
            const conflict = await handler.postUpdate(...args).then(() => null, errorView);
            expect(conflict?.field).to.equal('legacyPaperVersion');
        }
        expect(edits).to.have.length(0);
        expect(recalcIds).to.have.length(0);
        expect(currentHomework.pids).to.deep.equal([3, 4]);
        expect(currentHomework.hintOverrides).to.deep.equal({ 4: 'off' });
    });

    it('binds full homework settings to the paper returned by the edit page', async () => {
        const handler = makeEditor();
        await handler.get(DOMAIN, homeworkId);
        const args = saveArgs({ tid: homeworkId, pids: '3', problemScores: '{"3":20}' });
        args[28] = handler.response.body.legacyPaperVersion;
        expect(args[28]).to.equal(legacyPaperVersion(currentHomework));
        currentHomework.score = { 3: 40 };
        const conflict = await handler.postUpdate(...args).then(() => null, errorView);
        expect(conflict?.field).to.equal('legacyPaperVersion');
        expect(edits).to.have.length(0);
        await handler.get(DOMAIN, homeworkId);
        args[28] = handler.response.body.legacyPaperVersion;
        await handler.postUpdate(...args);
        expect(currentHomework.score).to.deep.equal({ 3: 20 });
    });

    it('keeps legacy deadlines exact and rejects a second teacher overwriting a newer hint choice', async () => {
        const editor = makeEditor();
        const { beginAt, endAt, penaltySince } = currentHomework;
        const version = legacyPaperVersion(currentHomework);
        const save = (base: unknown, score: number, hints: string) => editor.postUpdateProblems(
            DOMAIN, homeworkId, '3', undefined, JSON.stringify({ version: base, scores: { 3: score }, quotas: null }), hints,
        );
        await save(version, 100, '{"3":"off"}');
        expect(edits.map((edit) => edit[2])).to.deep.equal([{ hintOverrides: { 3: 'off' } }]);
        expect(currentHomework).to.include({ beginAt, endAt, penaltySince });
        expect(recalcIds).to.have.length(0);
        const latest = editor.response.body.legacyPaperVersion;
        expect(latest).to.equal(legacyPaperVersion(currentHomework)).and.not.equal(version);
        const conflict = await save(version, 25, '{}').then(() => null, errorView);
        expect(conflict?.field).to.equal('paperEdit');
        expect(currentHomework.hintOverrides).to.deep.equal({ 3: 'off' });
        expect(edits).to.have.length(1);
        await save(latest, 25, '{}');
        expect(currentHomework.hintOverrides).to.deep.equal({});
        expect(currentHomework.score).to.deep.equal({ 3: 25 });
        expect(recalcIds).to.have.length(1);
    });

    [false, true].forEach((scheduled) => {
        it(`edits only the configured homework audience (scheduled=${scheduled})`, async () => {
            currentHomework.setConfig = createDraftConfig('homework');
            Reflect.deleteProperty(currentHomework, 'penaltySince');
            if (scheduled) {
                currentHomework.beginAt = new Date('2026-07-13T00:00:12.123Z');
                currentHomework.endAt = new Date('2026-07-13T02:00:23.234Z');
            } else {
                Reflect.deleteProperty(currentHomework, 'beginAt');
                Reflect.deleteProperty(currentHomework, 'endAt');
            }
            await makeEditor().postUpdate(...saveArgs({ tid: homeworkId, pids: '3' }));
            expect(edits.map((edit) => edit[2])).to.deep.equal([{
                participantScopeMode: 'groups',
                participantGroupIds: [HOMEWORK_GROUP],
                setAudienceConfirmed: true,
            }]);
            expect(recalcIds).to.deep.equal([]);
        });
    });

    it('saves a draft homework paper without confirming synthetic edit dates', async () => {
        currentHomework.setConfig = createDraftConfig('homework');
        Reflect.deleteProperty(currentHomework, 'beginAt');
        Reflect.deleteProperty(currentHomework, 'endAt');
        Reflect.deleteProperty(currentHomework, 'penaltySince');
        await savePaperPoints({ 3: 25 });
        expect(Object.keys(edits[0][2] as object).sort()).to.deep.equal(['pids', 'score', 'setConfig', 'setPoints', 'setTargetScore', 'statusRecalcToken']);
        expect(currentHomework).not.to.have.property('beginAt');
        expect(recalcIds).to.deep.equal([`${DOMAIN}:${String(homeworkId)}`]);
    });

    it('retries a failed homework recalculation without changing the score revision twice', async () => {
        currentHomework.setConfig = createDraftConfig('homework');
        const revision = currentHomework.setConfig.revision;
        failRecalc = true;
        let failed: unknown;
        try {
            await savePaperPoints({ 3: 40 });
        } catch (error) { failed = error; }
        expect((failed as Error).message).to.equal('fixture recalc failure');
        expect(currentHomework.statusRecalcToken).to.be.a('string');
        expect(currentHomework.setConfig.revision).to.equal(revision + 1);
        failRecalc = false;
        await savePaperPoints({ 3: 40 });
        expect(recalcIds).to.have.length(2);
        expect(currentHomework.statusRecalcToken).to.equal(undefined);
        expect(currentHomework.setConfig.revision).to.equal(revision + 1);
    });

    it('edits a configured homework with one final deadline and independent late and personal settings', async () => {
        const config = { ...createDraftConfig('homework'), publication: 'published' as const };
        config.settings.personalLimit.hours = 1;
        config.settings.late = { enabled: true, onTimeAt: new Date('2026-07-13T02:00:00Z'), rules: { 1: 0.9 } };
        currentHomework.setConfig = config;
        currentHomework.setAudienceConfirmed = true;
        const args = saveArgs({ tid: homeworkId, pids: '3' });
        args[4] = undefined;
        args[5] = undefined;
        args[6] = undefined;
        args[7] = undefined;
        args[21] = undefined;
        args[22] = false;
        args[23] = '2026-07-13';
        args[24] = '04:00';
        await makeEditor().postUpdate(...args);
        const changed = edits[0]?.[2] as Record<string, unknown>;
        expect(changed.endAt).to.deep.equal(new Date('2026-07-13T04:00:00Z'));
        for (const key of ['duration', 'penaltySince', 'penaltyRules', 'homeworkShowObjectiveVerdict']) expect(changed).not.to.have.property(key);
        edits.length = 0;
        args[24] = '01:00';
        let thrown: unknown;
        try {
            await makeEditor().postUpdate(...args);
        } catch (error) { thrown = error; }
        expect(errorView(thrown).field).to.equal('setConfig');
        expect(edits).to.have.length(0);
    });

    it('closes an unstarted personal homework and keeps every other ongoing case', () => {
        const unstarted = timedDoc('homework', 1, -hour, 3 * hour);
        const started = timedDoc('homework', 1, -hour, 3 * hour);
        const acm = timedDoc('acm', 1, -hour, 3 * hour);
        expect([
            typeof contestClock.homeworkStartRequired,
            contestClock.isOngoing(unstarted, { attend: 1 }),
            contestClock.isOngoing(started, { attend: 1, startAt: new Date() }),
            contestClock.isOngoing(acm, { attend: 1 }),
            contestClock.isOngoing(unstarted),
        ]).to.deep.equal(['function', false, true, true, true]);
        const required = contestClock.homeworkStartRequired;
        expect(required(unstarted, { attend: 1 })).to.equal(true);
        expect(required(unstarted, { attend: 1, startAt: null })).to.equal(true);
        expect(required(unstarted, { attend: 1, startAt: new Date() })).to.equal(false);
        expect(required(unstarted)).to.equal(true);
        expect(required(timedDoc('homework', 0, -hour, hour), { attend: 1 })).to.equal(false);
        expect(required(timedDoc('homework', undefined, -hour, hour), { attend: 1 })).to.equal(false);
        expect(required(timedDoc('acm', 1, -hour, hour), { attend: 1 })).to.equal(false);
    });

    it('keeps acm duration and started homework on the previous ongoing rules', () => {
        const samples: Array<{ tdoc: TimedDoc; tsdoc?: StatusDoc }> = [
            { tdoc: timedDoc('acm', 1, -hour, 2 * hour) },
            { tdoc: timedDoc('acm', 1, -hour, 2 * hour), tsdoc: { attend: 1 } },
            { tdoc: timedDoc('acm', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: new Date() } },
            { tdoc: timedDoc('acm', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: at(-2 * hour) } },
            { tdoc: timedDoc('acm', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: null } },
            { tdoc: timedDoc('homework', 1, -hour, 2 * hour) },
            { tdoc: timedDoc('homework', undefined, -hour, 2 * hour), tsdoc: { attend: 1 } },
            { tdoc: timedDoc('homework', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: new Date() } },
            { tdoc: timedDoc('homework', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: null } },
            { tdoc: timedDoc('homework', 1, -3 * hour, -hour), tsdoc: { attend: 1, startAt: new Date() } },
            { tdoc: timedDoc('homework', 1, -hour, 2 * hour), tsdoc: { attend: 1, startAt: at(-2 * hour) } },
        ];
        expect(samples.map((sample) => contestClock.isOngoing(sample.tdoc, sample.tsdoc))).to.deep.equal(
            samples.map((sample) => legacyOngoing(sample.tdoc, sample.tsdoc)),
        );
    });

    it('rejects a personal limit that is also an extension', async () => {
        const view = await trySave({
            extensionDays: 1,
            contestDuration: 1.5,
            content: '说明',
            pids: '3,4',
            penaltySinceDate: '2026-07-20',
            penaltySinceTime: '23:59',
        });
        expect([view.name, view.field, view.text, adds.length, edits.length]).to.deep.equal([
            'ValidationError',
            'contestDuration',
            EXTENSION_MESSAGE,
            0,
            0,
        ]);
    });

    it('rejects a personal limit that is outside the open window', async () => {
        for (const contestDuration of [0, -1, 3]) {
            clearWrites();
            const view = await trySave({ contestDuration, extensionDays: 0, content: '说明', pids: '' });
            expect([contestDuration, view.field, view.text, adds.length]).to.deep.equal([
                contestDuration,
                'contestDuration',
                RANGE_MESSAGE,
                0,
            ]);
        }
    });

    it('stores a personal limit equal to the open window', async () => {
        const view = await trySave({ contestDuration: 2, extensionDays: 0, content: '说明', pids: '' });
        const extra = adds[0]?.[9] as { duration?: unknown } | undefined;
        expect([view.text, adds[0]?.[0], adds[0]?.[2], adds[0]?.[7], extra?.duration]).to.deep.equal([
            '',
            DOMAIN,
            '说明',
            [],
            2,
        ]);
    });

    it('creates an empty homework when content is omitted', async () => {
        const view = await trySave({ content: undefined, pids: '', extensionDays: 0 });
        const extra = adds[0]?.[9] as { duration?: unknown } | undefined;
        expect([view.text, adds[0]?.[2], adds[0]?.[7], extra?.duration]).to.deep.equal(['', '', [], null]);
    });

    it('writes scores for the selected problems and rejects a score outside them', async () => {
        const saved = await trySave({
            content: '说明',
            pids: '3,4',
            extensionDays: 0,
            problemScores: '{"3":5}',
        });
        expect([saved.text, scoreAt(adds[0]?.[9], 3)]).to.deep.equal(['', 5]);
        clearWrites();
        const rejected = await trySave({
            content: '说明',
            pids: '3,4',
            extensionDays: 0,
            problemScores: '{"9":5}',
        });
        expect([rejected.field, rejected.text, adds.length, edits.length]).to.deep.equal([
            'problemScores',
            SCORE_MESSAGE,
            0,
            0,
        ]);
    });

    it('rejects problem scores that cannot be parsed', async () => {
        for (const problemScores of ['{', '{"3":0}', '{"3":1.5}']) {
            clearWrites();
            const view = await trySave({
                content: '说明',
                pids: '3,4',
                extensionDays: 0,
                problemScores,
            });
            expect([problemScores, view.field, view.text, adds.length]).to.deep.equal([
                problemScores,
                'problemScores',
                SCORE_MESSAGE,
                0,
            ]);
        }
    });

    it('recalculates status when edited scores change', async () => {
        currentHomework = openHomework({
            owner: UID,
            pids: [3, 4],
            beginAt: new Date('2026-07-13T00:00:00.000Z'),
            endAt: new Date('2026-07-13T02:00:00.000Z'),
            penaltySince: new Date('2026-07-13T02:00:00.000Z'),
            duration: undefined,
        });
        (currentHomework as HomeworkDoc & { score?: Record<string, number> }).score = { 3: 100, 4: 100 };
        const view = await trySave({
            tid: homeworkId,
            content: '说明',
            pids: '3,4',
            extensionDays: 0,
            problemScores: '{"3":5}',
        });
        expect([
            view.text,
            edits[0]?.[0],
            scoreAt(edits[0]?.[2], 3),
            recalcIds.length > 0,
        ]).to.deep.equal(['', DOMAIN, 5, true]);
    });

    it('checks homework problem kinds after bank selection', async () => {
        const created = await trySave({ content: '说明', pids: '3,4', extensionDays: 0 });
        const createdTrace = [...callTrace];
        const createdKind = kindCalls[0];
        expect(created.text).to.equal('');
        expect(createdTrace).to.deep.equal(['bank', 'kind']);
        expect(createdKind).to.deep.equal({
            domainId: DOMAIN,
            type: 'homework',
            next: [3, 4],
            previous: [],
        });
        clearWrites();
        currentHomework = openHomework({
            owner: UID,
            pids: [3],
            beginAt: new Date('2026-07-13T00:00:00.000Z'),
            endAt: new Date('2026-07-13T02:00:00.000Z'),
            penaltySince: new Date('2026-07-13T02:00:00.000Z'),
        });
        const edited = await trySave({ tid: homeworkId, content: '说明', pids: '3,4', extensionDays: 0 });
        const editedKind = kindCalls[0];
        expect(edited.text).to.equal('');
        expect(editedKind).to.deep.equal({
            domainId: DOMAIN,
            type: 'homework',
            next: [3, 4],
            previous: [3],
        });
    });

    it('hides problems until a student starts a personal homework', async () => {
        const body = await readDetail();
        expect([body.homeworkStart, setCalls.length, body.pdict, body.psdict, body.rdict]).to.deep.equal([
            { required: true, durationMinutes: 90, startAt: null, personalEndAt: null },
            0,
            {},
            {},
            {},
        ]);
    });

    it('reports the earlier of the personal limit and the close time', async () => {
        const now = Date.now();
        const startAt = new Date(now - 30 * 60 * 1000);
        const endAt = new Date(now + 10 * 60 * 1000);
        currentHomework = openHomework({
            duration: 2,
            beginAt: new Date(now - 2 * hour),
            endAt,
            penaltySince: endAt,
        });
        status = { attend: 1, startAt, journal: [] };
        const body = await readDetail();
        const pdict = body.pdict as Record<string, { docId?: number }> | undefined;
        expect(body.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: 120,
            startAt: startAt.toISOString(),
            personalEndAt: endAt.toISOString(),
        });
        expect(pdict?.[3]?.docId).to.equal(3);
        expect(setCalls.length).to.equal(0);
    });

    it('still writes startAt on get when the homework has no personal limit', async () => {
        currentHomework = openHomework({ duration: undefined });
        const body = await readDetail();
        const started = setCalls[0]?.startAt;
        expect(body.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: null,
            startAt: started instanceof Date ? started.toISOString() : null,
            personalEndAt: null,
        });
        expect(setCalls.length).to.equal(1);
        expect(started instanceof Date).to.equal(true);
        expect(setCalls[0]?.domainId).to.equal(DOMAIN);
        expect(setCalls[0]?.issuedStatements).to.deep.equal({ 3: 'issued-3' });
    });

    it('issues the browser homework when only a previous untimed visit was recorded', async () => {
        currentHomework = openHomework({ duration: undefined });
        const visit = at(-2 * hour);
        status = { attend: 1, startAt: visit, journal: [] };
        const body = await readDetail();
        expect(setCalls).to.have.length(1);
        expect(setCalls[0].issuedPaperPids).to.deep.equal([3]);
        expect(setCalls[0].issuedStatements).to.deep.equal({ 3: 'issued-3' });
        expect(status.startAt!.getTime()).to.be.at.least(currentHomework.beginAt.getTime());
        expect(body.homeworkStart).to.have.property('startAt', status.startAt!.toISOString());
    });

    it('retains the same issued edition when concurrent starts race for one homework clock', async () => {
        currentHomework = openHomework({ pids: [12, 3] });
        const views = await Promise.all([tryStart(), tryStart()]);
        expect(views.map((view) => view.text)).to.deep.equal(['', '']);
        expect(setCalls.length).to.equal(1);
        expect(setCalls[0].issuedStatements).to.deep.equal({ 3: 'issued-3', 12: 'issued-12' });
        expect(setCalls[0].issuedPaperPids).to.deep.equal([12, 3]);
        expect(status.startAt).to.equal(setCalls[0].startAt);
    });

    it('does not attribute a current edition to earlier untimed submissions without a clock', async () => {
        currentHomework = openHomework({ duration: undefined });
        status = { attend: 1, journal: [{ pid: 3, rid: new ObjectId(), status: 1, score: 100 }] };
        await readDetail();
        expect(setCalls.length).to.equal(1);
        expect(setCalls[0].issuedStatements).to.equal(undefined);
        expect(setCalls[0].issuedPaperPids).to.equal(undefined);
        expect(status.startAt).to.equal(setCalls[0].startAt);
    });

    it('starts a personal attempt once and leaves the clock on the next start', async () => {
        const first = await tryStart();
        const started = setCalls[0]?.startAt;
        expect(first.text).to.equal('');
        expect(setCalls.length).to.equal(1);
        expect(started instanceof Date).to.equal(true);
        expect(setCalls[0]?.domainId).to.equal(DOMAIN);
        expect(setCalls[0]?.uid).to.equal(UID);
        expect(setCalls[0]?.issuedStatements).to.deep.equal({ 3: 'issued-3' });
        expect(String(setCalls[0]?.tid)).to.equal(homeworkId.toHexString());
        expect(attendCalls.some((call) => call.startsWith(`${DOMAIN}:`))).to.equal(false);
        expect(backCalls.length).to.equal(1);
        expect(loggedText().includes(DOMAIN)).to.equal(true);
        expect(loggedText().includes(String(UID))).to.equal(true);
        expect(loggedText().includes(homeworkId.toHexString())).to.equal(true);
        const handler = makeDetail();
        await handler.prepare('forged-domain', homeworkId);
        await handler.get('forged-domain', homeworkId, 1);
        const personalEnd = new Date(Math.min((started as Date).getTime() + 1.5 * hour, currentHomework.endAt.getTime()));
        expect(handler.response.body.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: 90,
            startAt: (started as Date).toISOString(),
            personalEndAt: personalEnd.toISOString(),
        });
        const pdict = handler.response.body.pdict as Record<string, { docId?: number }>;
        expect(pdict[3]?.docId).to.equal(3);
        const again = await tryStart();
        expect(again.text).to.equal('');
        expect(setCalls.length).to.equal(1);
        expect(status.startAt instanceof Date && status.startAt.getTime() === (started as Date).getTime()).to.equal(true);
    });

    it('rejects start when the homework is not open or has no personal limit', async () => {
        currentHomework = openHomework({ beginAt: at(hour), endAt: at(2 * hour) });
        const notStarted = await tryStart();
        expect([notStarted.name, setCalls.length]).to.deep.equal(['HomeworkNotLiveError', 0]);

        clearWrites();
        currentHomework = openHomework({ beginAt: at(-2 * hour), endAt: at(-hour) });
        const ended = await tryStart();
        expect([ended.name, setCalls.length]).to.deep.equal(['HomeworkNotLiveError', 0]);

        for (const duration of [undefined, 0]) {
            clearWrites();
            currentHomework = openHomework({ duration });
            const view = await tryStart();
            expect([duration ?? null, view.field, view.text, setCalls.length, attendCalls.some((call) => call.includes(`:${UID}`))]).to.deep.equal([
                duration ?? null,
                'operation',
                START_MESSAGE,
                0,
                false,
            ]);
        }
    });

    it('attends before starting when the student has not attended', async () => {
        status = { journal: [] };
        const view = await tryStart();
        expect(view.text).to.equal('');
        expect(attendCalls.includes(`${DOMAIN}:${homeworkId.toHexString()}:${UID}`)).to.equal(true);
        expect(setCalls.length).to.equal(1);
        const attendAt = attendCalls.indexOf(`${DOMAIN}:${homeworkId.toHexString()}:${UID}`);
        expect(attendAt >= 0).to.equal(true);
    });

    it('requires attend permission before starting', async () => {
        allowAttend = false;
        const view = await tryStart();
        expect([view.name, permChecks, setCalls.length, attendCalls.some((call) => call.includes(`:${UID}`))]).to.deep.equal([
            'PermissionError',
            [PERM.PERM_ATTEND_HOMEWORK],
            0,
            false,
        ]);
    });

    it('does not close the window for a non-positive personal limit', () => {
        const required = contestClock.homeworkStartRequired;
        for (const duration of [-1, Number.NaN]) {
            const doc = timedDoc('homework', duration, -hour, hour);
            expect(required(doc, { attend: 1 }), `required ${duration}`).to.equal(false);
            expect(contestClock.isOngoing(doc, { attend: 1 }), `ongoing ${duration}`).to.equal(true);
        }
    });

    it('stores a fractional personal limit unchanged', async () => {
        const view = await trySave({ contestDuration: 1.5, extensionDays: 0, content: '说明', pids: '' });
        const extra = adds[0]?.[9] as { duration?: unknown } | undefined;
        expect([view.text, extra?.duration]).to.deep.equal(['', 1.5]);
    });

    it('writes the personal limit when an existing homework is saved', async () => {
        currentHomework = openHomework({
            owner: UID,
            pids: [3],
            beginAt: new Date('2026-07-13T00:00:00.000Z'),
            endAt: new Date('2026-07-13T02:00:00.000Z'),
            penaltySince: new Date('2026-07-13T02:00:00.000Z'),
            duration: 2,
        });
        const view = await trySave({
            tid: homeworkId,
            content: '说明',
            pids: '3',
            extensionDays: 0,
            contestDuration: 1.5,
        });
        const payload = edits[0]?.[2] as { duration?: unknown } | undefined;
        expect([view.text, edits[0]?.[0], payload?.duration]).to.deep.equal(['', DOMAIN, 1.5]);
    });

    it('rejects start when the stored limit is not a positive number', async () => {
        currentHomework = openHomework({ duration: Number.NaN });
        const view = await tryStart();
        expect([view.field, view.text, setCalls.length]).to.deep.equal(['operation', START_MESSAGE, 0]);
    });

    it('does not ask for a start outside the open window', async () => {
        currentHomework = openHomework({
            beginAt: at(hour),
            endAt: at(2 * hour),
            penaltySince: at(2 * hour),
        });
        const upcoming = await readDetail();
        expect(upcoming.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: 90,
            startAt: null,
            personalEndAt: null,
        });

        clearWrites();
        const endAt = at(-hour);
        currentHomework = openHomework({
            beginAt: at(-2 * hour),
            endAt,
            penaltySince: endAt,
        });
        const ended = await readDetail();
        const pdict = ended.pdict as Record<string, { docId?: number }> | undefined;
        expect(ended.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: 90,
            startAt: null,
            personalEndAt: null,
        });
        expect(pdict?.[3]?.docId).to.equal(3);
        expect(setCalls.length).to.equal(0);
    });

    it('still writes startAt on get when the personal limit is zero', async () => {
        currentHomework = openHomework({ duration: 0 });
        const body = await readDetail();
        const started = setCalls[0]?.startAt;
        expect(body.homeworkStart).to.deep.equal({
            required: false,
            durationMinutes: null,
            startAt: started instanceof Date ? started.toISOString() : null,
            personalEndAt: null,
        });
        expect(setCalls.length).to.equal(1);
    });

    it('uses the updated beginAt when moving homework open time earlier, preserves explicit deadlines, and wraps TypeError as ValidationError', async () => {
        currentHomework = openHomework({
            owner: UID,
            pids: [3],
            beginAt: new Date('2026-07-13T00:00:00.000Z'),
            endAt: new Date('2026-07-13T02:00:00.000Z'),
            penaltySince: new Date('2026-07-13T02:00:00.000Z'),
        });
        const movedView = await trySave({
            tid: homeworkId,
            beginAtDate: '2026-07-10',
            beginAtTime: '00:00',
            penaltySinceDate: '2026-07-13',
            penaltySinceTime: '02:00',
            extensionDays: 2,
            content: '说明',
            pids: '3',
        });
        expect(movedView.text).to.equal('');
        const firstPayload = edits[0]?.[2] as { beginAt?: Date; endAt?: Date; penaltySince?: Date };
        expect(firstPayload.beginAt).to.deep.equal(new Date('2026-07-10T00:00:00.000Z'));
        expect(firstPayload.endAt).to.deep.equal(new Date('2026-07-15T02:00:00.000Z'));

        edits.length = 0;
        currentHomework = {
            ...currentHomework,
            beginAt: new Date('2026-07-10T00:00:00.000Z'),
            endAt: new Date('2026-07-15T02:00:00.000Z'),
            penaltySince: new Date('2026-07-13T02:00:00.000Z'),
        };
        const clearedView = await trySave({
            tid: homeworkId,
            beginAtDate: '2026-07-10',
            beginAtTime: '00:00',
            penaltySinceDate: '2026-07-13',
            penaltySinceTime: '02:00',
            extensionDays: 0,
            content: '说明',
            pids: '3',
        });
        expect(clearedView.text).to.equal('');
        const secondPayload = edits[0]?.[2] as { endAt?: Date; penaltySince?: Date };
        expect(secondPayload.penaltySince).to.deep.equal(new Date('2026-07-13T02:00:00.000Z'));
        expect(secondPayload.endAt).to.deep.equal(new Date('2026-07-13T02:00:00.000Z'));

        edits.length = 0;
        const badOrderView = await trySave({
            tid: homeworkId,
            beginAtDate: '2026-07-15',
            beginAtTime: '00:00',
            penaltySinceDate: '2026-07-13',
            penaltySinceTime: '02:00',
            extensionDays: 0,
            content: '说明',
            pids: '3',
        });
        expect(badOrderView.name).to.equal('ValidationError');
        expect(edits).to.have.length(0);
    });
});

describe('legacy paper retry', { concurrency: false }, () => {
    it('retries a failed homework score update only when every submitted paper field still matches', async () => {
        const editor = makeEditor();
        const version = legacyPaperVersion(currentHomework);
        const save = (score = 25, hints = '{"3":"off"}') => editor.postUpdateProblems(
            DOMAIN, homeworkId, '3', undefined, JSON.stringify({ version, scores: { 3: score }, quotas: null }), hints,
        );
        failRecalc = true;
        expect((await save().then(() => null, (error: Error) => error))?.message).to.equal('fixture recalc failure');
        expect(currentHomework.statusRecalcToken).to.be.a('string');
        const written = legacyPaperVersion(currentHomework);
        expect(written).not.to.equal(version);
        failRecalc = false;
        expect((await save(30).then(() => null, errorView))?.field).to.equal('paperEdit');
        expect((await save(25, '{}').then(() => null, errorView))?.field).to.equal('paperEdit');
        expect(recalcIds).to.have.length(1);
        await save();
        expect(recalcIds).to.have.length(2);
        expect(currentHomework.statusRecalcToken).to.equal(undefined);
        expect(editor.response.body.legacyPaperVersion).to.equal(written);
        expect(edits).to.have.length(1);
        expect((await save().then(() => null, errorView))?.field).to.equal('paperEdit');
        expect(recalcIds).to.have.length(2);
    });

    it('keeps legacy paper retry available when a teacher edits just the hints', async () => {
        const editor = makeEditor();
        currentHomework.statusRecalcToken = 'pending';
        const save = () => editor.postUpdateProblems(DOMAIN, homeworkId, '3', undefined,
            JSON.stringify({ version: legacyPaperVersion(currentHomework), scores: { 3: 100 }, quotas: null }), '{"3":"off"}');
        await save();
        expect(currentHomework.statusRecalcToken).to.equal('pending');
        expect(editor.response.body.legacyPaperPending).to.equal(true);
        expect(recalcIds).to.have.length(0);
        await save();
        expect(currentHomework.statusRecalcToken).to.equal(undefined);
        expect(editor.response.body.legacyPaperPending).not.to.equal(true);
        expect(recalcIds).to.have.length(1);
    });

    it('rejects HomeworkDetailHandler.postStart after formalEnd for both setConfig and legacyDeadline while keeping active late windows open (CR3-O2-04)', async () => {
        const scheduledEnd = new Date(Date.now() + 4 * hour);
        const onTimeAt = new Date(Date.now() - 30 * 60 * 1000);
        const closedAt = new Date(Date.now() - 10 * 60 * 1000);
        const closedLate = {
            enabled: false as const,
            history: [{
                until: closedAt,
                endAt: scheduledEnd,
                revision: 1,
                terms: { enabled: true as const, onTimeAt, rules: { 1: 0.9 } },
            }],
        };

        // 1. Configured homework with closed late window (direct postStart guard)
        const closedCfg = createDraftConfig('homework');
        closedCfg.publication = 'published';
        closedCfg.settings.late = closedLate;
        const cfgHandler = makeDetail() as ReturnType<typeof makeDetail> & { tdoc?: HomeworkDoc };
        cfgHandler.tdoc = { ...openHomework(), duration: 1, beginAt: new Date(Date.now() - 2 * hour), endAt: scheduledEnd, setConfig: closedCfg };
        const cfgErr = await cfgHandler.postStart!().then(() => null, errorView);
        expect(cfgErr?.name).to.equal('HomeworkNotLiveError');
        expect(setCalls).to.have.length(0);

        // 2. Legacy homework with early-closed legacyDeadline (through prepare + postStart)
        currentHomework = { ...openHomework(), duration: 1, beginAt: new Date(Date.now() - 2 * hour), endAt: scheduledEnd, legacyDeadline: { revision: 2, late: closedLate } };
        expect((await tryStart()).name).to.equal('HomeworkNotLiveError');
        expect(setCalls).to.have.length(0);

        // 3. Active late window remains startable
        currentHomework = {
            ...openHomework(),
            duration: 1,
            beginAt: new Date(Date.now() - 2 * hour),
            endAt: scheduledEnd,
            legacyDeadline: { revision: 3, late: { enabled: true, onTimeAt, rules: { 1: 0.9 } } },
        };
        expect((await tryStart()).name).to.equal('');
        expect(setCalls).to.have.length(1);
    });
});
