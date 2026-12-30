import { after, beforeEach, describe, it, mock } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import {
    createDraftConfig,
    NO_NETWORK_WAIT,
    PERM,
    PRIV,
    SET_EXPERIENCE_DEFAULTS,
    type NetworkWaitState,
    type OfficialAnswer,
} from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import type { ParticipantControlView } from '../src/model/exam-control';
import type { RoundDoc } from '../src/model/set-round';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

const hydroHost = globalThis as unknown as {
    app?: { on: () => void; broadcast: () => void; get: (k: string) => unknown; inject: () => void };
    Hydro?: {
        model?: Record<string, unknown>;
        ui?: Record<string, unknown>;
        error?: Record<string, unknown>;
        lib?: Record<string, unknown>;
        service?: Record<string, unknown>;
        module?: Record<string, unknown>;
        script?: Record<string, unknown>;
        handler?: Record<string, unknown>;
    };
};
const prevApp = hydroHost.app;
const prevHydro = hydroHost.Hydro;
hydroHost.app = hydroHost.app ?? {
    on: () => {},
    broadcast: () => {},
    inject: () => {},
    get: (key: string) => (key === 'db' ? { collection: () => ({}) } : undefined),
};

interface MockStatusDoc {
    examAttemptsUsed?: number;
    attend?: number;
    startAt?: Date | null;
    paperFinalizedAt?: Date;
    closeReason?: 'timeout' | 'student_hand_in' | 'admin_force_hand_in';
    effectiveDeadlineAt?: Date | null;
    clientFinishedAt?: Date;
    examPaperPids?: number[];
    journal?: Array<{ pid: number; status: number; score: number }>;
}

const DOMAIN = 'system';
const UID = 42;
const TID = new ObjectId('66c000000000000000000042');
const RID = new ObjectId('66c000000000000000000999');

let currentTdoc: Tdoc;
let currentTsdoc: MockStatusDoc | null = null;
let currentRounds: RoundDoc[] = [];
let currentAnswers: OfficialAnswer[] = [];
let currentControl: ParticipantControlView;
let hasClientSession = true;
let afterDeadlineOpen = false;
let recordAddCalls: Array<{ pid: number; args: Record<string, unknown> }> = [];
let writeAssertCalls: Array<Record<string, unknown>> = [];
let writeAssertError: Error | null = null;

function makeDefaultControl(patch: Partial<ParticipantControlView> = {}): ParticipantControlView {
    return {
        firstEnteredAt: new Date('2026-10-18T09:00:00.000Z'),
        paused: false,
        pausedAt: null,
        pausedBy: null,
        controlVersion: 0,
        networkWait: { ...NO_NETWORK_WAIT },
        vigilSync: null,
        roundFeedbackFacts: {},
        ...patch,
    };
}

function makeConfiguredTdoc(patch: Partial<Tdoc> = {}): Tdoc {
    const config = createDraftConfig('exam');
    config.publication = 'published';
    config.settings.earlyHandIn = true;
    config.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, autoSaveBeforeEnd: true };
    return {
        _id: TID,
        docId: TID,
        domainId: DOMAIN,
        docType: 30,
        owner: 1,
        maintainer: [],
        title: '高数机考',
        content: '考试说明',
        rule: 'exam',
        pids: [101, 102],
        duration: 0,
        attend: 1,
        beginAt: new Date('2026-10-18T09:00:00.000Z'),
        endAt: new Date('2026-10-18T10:00:00.000Z'),
        setConfig: config,
        paperVersion: 3,
        ...patch,
    } as Tdoc;
}

function makeLegacyExamTdoc(patch: Partial<Tdoc> = {}): Tdoc {
    return {
        _id: TID,
        docId: TID,
        domainId: DOMAIN,
        docType: 30,
        owner: 1,
        maintainer: [],
        title: '旧版试卷',
        content: '说明',
        rule: 'exam',
        pids: [101, 102],
        duration: 1,
        attend: 1,
        beginAt: new Date('2026-10-18T09:00:00.000Z'),
        endAt: new Date('2026-10-18T10:00:00.000Z'),
        ...patch,
    } as Tdoc;
}

function makeLegacyAcmTdoc(patch: Partial<Tdoc> = {}): Tdoc {
    return {
        _id: TID,
        docId: TID,
        domainId: DOMAIN,
        docType: 30,
        owner: 1,
        maintainer: [],
        title: 'ACM 机考',
        content: '说明',
        rule: 'acm',
        pids: [101, 102],
        duration: 0,
        attend: 1,
        beginAt: new Date('2026-10-18T09:00:00.000Z'),
        endAt: new Date('2026-10-18T10:00:00.000Z'),
        ...patch,
    } as Tdoc;
}

function makeStudentUser(uid = UID) {
    return {
        _id: uid,
        uname: `stu${uid}`,
        group: [],
        hasPerm: (p: bigint) =>
            p === PERM.PERM_ATTEND_CONTEST
            || p === PERM.PERM_ATTEND_HOMEWORK
            || p === PERM.PERM_VIEW_CONTEST
            || p === PERM.PERM_VIEW_HOMEWORK
            || p === PERM.PERM_VIEW_PROBLEM
            || p === PERM.PERM_SUBMIT_PROBLEM,
        hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
        own: () => false,
    };
}

class StubExamControlActionError extends Error {
    readonly controlCode: string;
    constructor(controlCode: string) {
        super(controlCode);
        this.controlCode = controlCode;
    }
}

const examControlPath = require.resolve('../src/model/exam-control.ts');
const setAnswerPath = require.resolve('../src/handler/set-answer.ts');
const setStudentStatePath = require.resolve('../src/lib/set-student-state.ts');
const problemHandlerPath = require.resolve('../src/handler/problem.ts');
const containerVisibilityPath = require.resolve('../src/lib/container-visibility.ts');
const courseExamGatePath = require.resolve('../src/lib/course-exam-gate.ts');
const teachPermissionsPath = require.resolve('../src/lib/teach-permissions.ts');
const homeworkAccessPath = require.resolve('../src/model/homework-access.ts');

const savedCache = new Map<string, NodeModule | undefined>();
for (const path of [
    examControlPath,
    setAnswerPath,
    setStudentStatePath,
    problemHandlerPath,
    containerVisibilityPath,
    courseExamGatePath,
    teachPermissionsPath,
    homeworkAccessPath,
]) {
    savedCache.set(path, require.cache[path]);
    delete require.cache[path];
}

hydroHost.Hydro = {
    ui: { nodes: {} },
    error: {},
    lib: {},
    service: {},
    module: { hash: {} },
    script: {},
    handler: {},
    model: {
        vigilguard: {
            clientSessionKeyFromSession: (session: { sessionId?: string } | undefined) => session?.sessionId || '',
            isValidClientSessionForContest: async () => hasClientSession,
            currentClientSession: async () => (hasClientSession ? { contestId: TID, domainId: DOMAIN, uid: UID } : null),
            effectiveContestAccess: async () => ({ ok: true }),
        },
    },
};

let settleCalls = 0;
let listControlStatusCalls = 0;
let participantBoundaryCalls = 0;

const originalLoad = Module._load;
const realExamControl = originalLoad.call(Module, '../src/model/exam-control', module, false) as typeof import('../src/model/exam-control');

const examControlStub = {
    ExamControlActionError: StubExamControlActionError,
    computeEffectiveNetworkWait: realExamControl.computeEffectiveNetworkWait,
    getParticipantControl: async () => currentControl,
    resolveContestAfterDeadlineState: async (_d: string, _tid: ObjectId, _now: Date, doc: Tdoc) => ({
        open: afterDeadlineOpen,
        bufferEndAt: doc.endAt,
        blockingCount: afterDeadlineOpen ? 0 : 1,
        latestBlockingDeadline: null,
    }),
    hasActiveExtendedRoundForUser: async (doc: Tdoc, _uid: number, now: Date) => {
        if (doc.setConfig) {
            return currentRounds.some((r) => r.state === 'open' && r.effectiveDeadlineAt && now < r.effectiveDeadlineAt);
        }
        return Boolean(currentTsdoc?.effectiveDeadlineAt && !currentTsdoc.paperFinalizedAt && now < currentTsdoc.effectiveDeadlineAt);
    },
    assertParticipantCanOpenRound: async () => currentControl,
    assertParticipantCanWrite: async (_d: string, _tid: ObjectId, _uid: number, input: Record<string, unknown>) => {
        writeAssertCalls.push(input);
        if (writeAssertError) throw writeAssertError;
        if (input.expectedControlVersion !== undefined && input.expectedControlVersion !== currentControl.controlVersion) {
            throw new StubExamControlActionError('exam_control_stale_version');
        }
        if (currentControl.networkWait.waiting) throw new StubExamControlActionError('exam_control_network_wait');
        if (currentControl.paused) throw new StubExamControlActionError('exam_control_paused');
        return { mode: 'resume_current', control: currentControl };
    },
    assertParticipantCanPretestInContest: async () => {},
    isRoundActiveAt: (_s: unknown, formalEnd: Date, round: RoundDoc | null, now: Date) => {
        if (!round || round.state !== 'open') return false;
        const end = round.effectiveDeadlineAt ?? formalEnd;
        return now < end;
    },
};

require.cache[examControlPath] = {
    id: examControlPath,
    filename: examControlPath,
    loaded: true,
    exports: examControlStub,
} as NodeModule;
require.cache[containerVisibilityPath] = {
    id: containerVisibilityPath,
    filename: containerVisibilityPath,
    loaded: true,
    exports: { decideContainerVisibility: async () => {} },
} as NodeModule;
require.cache[courseExamGatePath] = {
    id: courseExamGatePath,
    filename: courseExamGatePath,
    loaded: true,
    exports: { assertCourseExamWatchGate: async () => {} },
} as NodeModule;
require.cache[teachPermissionsPath] = {
    id: teachPermissionsPath,
    filename: teachPermissionsPath,
    loaded: true,
    exports: { isActiveTeachCollaboratorForContestDoc: async () => false },
} as NodeModule;
require.cache[homeworkAccessPath] = {
    id: homeworkAccessPath,
    filename: homeworkAccessPath,
    loaded: true,
    exports: { assertHomeworkAccess: async () => {} },
} as NodeModule;

const contestStub = {
    get: async () => currentTdoc,
    getStatus: async () => currentTsdoc,
    attend: async () => {},
    updateStatus: async () => {},
    persistSetParticipantStatus: async () => {},
    requirePublishedForStudent: () => {},
    isClientRequired: (doc: Tdoc) => (doc as { entryMode?: string }).entryMode === 'client_required',
    isClientFinished: (st: MockStatusDoc | null) => Boolean(st?.clientFinishedAt),
    isNotStarted: (doc: Tdoc) => Date.now() < doc.beginAt.getTime(),
    isDone: (doc: Tdoc) => Date.now() >= doc.endAt.getTime(),
    isOngoing: (doc: Tdoc) => Date.now() >= doc.beginAt.getTime() && Date.now() < doc.endAt.getTime(),
    canShowSelfRecordForUser: async () => true,
    studentRecordHitsContestScope: async () => true,
    getParticipationMode: () => 'individual',
};

Module._load = function load(request: string, parent: NodeModule | null | undefined, main: boolean) {
    const parentFile = parent?.filename || '';
    if (request === '../model/exam-control' || request === './exam-control') return examControlStub;
    if (request === '../service/bus' || request === './bus') {
        return { __esModule: true, default: { on: () => {}, broadcast: () => {}, parallel: async () => {} } };
    }
    if (parentFile.endsWith('/problem.ts') && request === '../model/set-round') {
        return {
            participantKey: (uid: number) => `u:${uid}`,
            settleParticipantRounds: async () => currentRounds,
            isActiveSupplementRound: (
                round: { state?: string; closeReason?: string; supplementPids?: number[]; effectiveDeadlineAt?: Date | null },
                _settings: unknown,
                finalEnd: Date,
                now: Date,
            ) => (
                round.state === 'closed'
                && round.closeReason === 'student_hand_in'
                && Array.isArray(round.supplementPids)
                && round.supplementPids.length > 0
                && now.getTime() < (round.effectiveDeadlineAt ?? finalEnd).getTime()
            ),
        };
    }
    if (parentFile.endsWith('/set-answer.ts') || parentFile.endsWith('/set-student-state.ts') || parentFile.endsWith('/set-participation-access.ts')) {
        if (request === '../model/contest') return contestStub;
        if (request === '../model/set-round') {
            return {
                participantKey: (uid: number) => `u:${uid}`,
                settleParticipantRounds: async () => {
                    settleCalls += 1;
                    return currentRounds;
                },
                listRoundsForControlStatus: async () => {
                    listControlStatusCalls += 1;
                    return currentRounds;
                },
                getOfficialAnswers: async () => currentAnswers,
                readParticipantRound: async () => currentRounds[currentRounds.length - 1] ?? null,
                saveOfficialKind: async () => {
                    if (writeAssertError) throw writeAssertError;
                    return { accepted: true, changed: [], unchanged: [], versions: {} };
                },
                wasOfficialSaveAccepted: async () => false,
                openOrResumeRound: async () => currentRounds[0],
                handInRound: async () => {},
                projectParticipantStatus: async () => ({}),
            };
        }
        if (request === '../model/problem') {
            return {
                __esModule: true,
                default: {
                    getList: async (_d: string, pids: number[]) => Object.fromEntries(
                        pids.map((pid) => [pid, { docId: pid, problemKind: 'single', config: { maxScore: 100, type: 'objective', answers: { q1: ['SECRET', 100] } } }]),
                    ),
                },
            };
        }
        if (request === '../model/record') {
            return {
                __esModule: true,
                default: {
                    coll: {
                        find: () => ({ project() { return this; }, toArray: async () => [] }),
                    },
                },
            };
        }
        if (request === '../lib/container-visibility' || request === './container-visibility') {
            return { decideContainerVisibility: async () => 'allow' };
        }
        if (request === '../lib/course-exam-gate' || request === './course-exam-gate') {
            return { assertCourseExamWatchGate: async () => {} };
        }
        if (request === '../lib/teach-permissions' || request === './teach-permissions') {
            return { isActiveTeachCollaboratorForContestDoc: async () => false };
        }
        if (request === '../lib/set-permissions' || request === './set-permissions') {
            return {
                assertSetCapability: async () => {},
                isSetManager: () => false,
                createSetPermissionReader: () => async () => null,
            };
        }
        if (request === '../model/homework-access') {
            return { assertHomeworkAccess: async () => {} };
        }
        if (request === '../model/contest-participation') {
            return { getParticipationMode: () => 'individual', isTeamBatchFinalizationPending: () => false };
        }
        if (request === '../model/contest-team-gate') {
            return { withContestTeamReadBoundary: async (_d: string, _tid: ObjectId, fn: () => Promise<unknown>) => fn() };
        }
        if (request === '../lib/contest-edit-boundary') {
            return { withContestEditReadBoundary: async (_d: string, _tid: ObjectId, fn: () => Promise<unknown>) => fn() };
        }
        if (request === '../lib/set-participant-boundary' || request === './set-participant-boundary') {
            return {
                participantKey: (uid: number) => `u:${uid}`,
                withSetParticipantBoundary: async (_d: string, _tid: ObjectId, _key: string, fn: () => Promise<unknown>) => {
                    participantBoundaryCalls += 1;
                    return fn();
                },
            };
        }
        if (request === '../service/server') {
            return {
                Handler: class StubHandler {
                    resolveErrorTransport(err: unknown) {
                        return { error: { message: err instanceof Error ? err.message : String(err) }, traceId: 't-1' };
                    }
                },
            };
        }
    }
    if (parentFile.endsWith('/handler/problem.ts')) {
        if (request === '../model/contest') return contestStub;
        if (request === '../model/record') {
            return {
                __esModule: true,
                default: {
                    STAT_QUERY: { time: 1 },
                    add: async (d: string, pid: number, uid: number, _lang: string, _code: string, _addTask: boolean, args: Record<string, unknown>) => {
                        // Mirror CORE-12: legacy non-exam contest writes enforce assertParticipantCanWrite atomically inside record.add
                        if (
                            args.contest
                            && args.type !== 'pretest'
                            && !args.bypassLegacyControlCheck
                            && !currentTdoc.setConfig
                            && currentTdoc.rule !== 'exam'
                        ) {
                            await examControlStub.assertParticipantCanWrite(d, args.contest as ObjectId, uid, {
                                expectedControlVersion: args.expectedControlVersion,
                            });
                        }
                        recordAddCalls.push({ pid, args });
                        return RID;
                    },
                },
            };
        }
        if (request === '../model/problem') {
            return { __esModule: true, default: { inc: async () => {}, get: async () => null } };
        }
        if (request === '../model/domain') {
            return { __esModule: true, default: { incUserInDomain: async () => {} } };
        }
        if (request === '../model/system') {
            return { __esModule: true, default: { get: () => 128 * 1024 } };
        }
        if (request === '../model/setting') {
            return {
                langs: { cpp: { display: 'C++', isBinary: false } },
                SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } },
            };
        }
        if (request === '../lib/teach-access') {
            return { isActiveTeachCollaboratorForContestDoc: async () => false };
        }
        if (request === '../lib/set-permissions') {
            return { assertSetCapability: async () => {} };
        }
    }
    return originalLoad.call(this, request, parent, main);
};

let studentStateMod: typeof import('../src/lib/set-student-state');
let setAnswerMod: typeof import('../src/handler/set-answer');
let problemHandlerMod: typeof import('../src/handler/problem');
try {
    studentStateMod = require('../src/lib/set-student-state.ts');
    setAnswerMod = require('../src/handler/set-answer.ts');
    problemHandlerMod = require('../src/handler/problem.ts');
} finally {
    Module._load = originalLoad;
}

after(() => {
    hydroHost.app = prevApp;
    hydroHost.Hydro = prevHydro;
    for (const [path, prev] of savedCache.entries()) {
        if (prev) require.cache[path] = prev;
        else delete require.cache[path];
    }
});

beforeEach(() => {
    currentTdoc = makeConfiguredTdoc();
    currentTsdoc = { attend: 1, startAt: new Date('2026-10-18T09:05:00.000Z') };
    currentRounds = [{
        _id: new ObjectId('66c000000000000000000101'),
        domainId: DOMAIN,
        tid: TID,
        participantKey: `u:${UID}`,
        roundNo: 1,
        state: 'open',
        startedAt: new Date('2026-10-18T09:05:00.000Z'),
        closedAt: null,
        effectiveDeadlineAt: new Date('2026-10-18T10:00:00.000Z'),
        paperPids: [101, 102],
        total: 0,
        passed: false,
        detail: {},
    }];
    currentAnswers = [{
        pid: 101,
        body: { q1: 'A' },
        acceptedAt: new Date('2026-10-18T09:10:00.000Z'),
        version: 2,
        operationId: 'op-1',
        rawScore: 0,
        status: 0,
        judgeResult: {},
    }];
    currentControl = makeDefaultControl({ controlVersion: 2 });
    hasClientSession = true;
    afterDeadlineOpen = false;
    recordAddCalls = [];
    writeAssertCalls = [];
    writeAssertError = null;
});

async function withFixedTime<T>(nowIso: string, fn: () => Promise<T>): Promise<T> {
    mock.timers.enable({ apis: ['Date'], now: Date.parse(nowIso) });
    try {
        return await fn();
    } finally {
        mock.timers.reset();
    }
}

async function getRegisteredRoutes() {
    const routes = new Map<string, { path: string; HandlerClass: any }>();
    await setAnswerMod.apply({
        Route(name, path, HandlerClass) {
            routes.set(name, { path, HandlerClass });
        },
    });
    return routes;
}

async function invokeControlStatusRoute(prefix: 'paper' | 'homework' | 'contest', nowIso: string, opts: { client?: boolean } = {}) {
    const routes = await getRegisteredRoutes();
    const entry = routes.get(`set_round_control_status_${prefix}`);
    expect(entry, `route set_round_control_status_${prefix} must be registered`).to.not.equal(undefined);
    const HandlerClass = entry!.HandlerClass;
    const headers: Record<string, string> = {};
    const handler = Object.create(HandlerClass.prototype);
    handler.domain = { _id: DOMAIN };
    handler.user = makeStudentUser();
    handler.session = opts.client === false ? {} : { sessionId: 'client-sess-1' };
    handler.request = {
        method: 'get',
        path: `/${prefix}/${TID.toHexString()}/round/control-status`,
        params: { tid: TID.toHexString() },
        query: {},
    };
    handler.response = {
        body: {},
        addHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
    };
    handler.checkPriv = () => {};
    handler.url = (name: string, args?: { tid?: ObjectId | string }) => {
        const id = args?.tid instanceof ObjectId ? args.tid.toHexString() : String(args?.tid || TID.toHexString());
        if (name === 'set_round_control_status_paper') return `/paper/${id}/round/control-status`;
        if (name === 'set_round_control_status_homework') return `/homework/${id}/round/control-status`;
        if (name === 'set_round_control_status_contest') return `/contest/${id}/round/control-status`;
        return `/paper/${id}`;
    };

    await withFixedTime(nowIso, () => handler.get());
    return { body: handler.response.body as Record<string, unknown>, headers };
}

async function invokeProblemSubmit(opts: {
    tdoc: Tdoc;
    pid?: number;
    pretest?: boolean;
    body?: Record<string, unknown>;
    query?: Record<string, unknown>;
    nowIso?: string;
}) {
    const prevTdoc = currentTdoc;
    currentTdoc = opts.tdoc;
    const handler = Object.create(problemHandlerMod.ProblemSubmitHandler.prototype);
    handler.domain = { _id: DOMAIN };
    handler.user = makeStudentUser();
    handler.session = { sessionId: 'client-sess-1' };
    handler.tdoc = opts.tdoc;
    handler.tsdoc = currentTsdoc;
    handler.pdoc = {
        domainId: DOMAIN,
        docId: opts.pid ?? 101,
        problemKind: 'programming',
        config: { type: 'default', langs: ['cpp'] },
    };
    handler.request = {
        method: 'post',
        body: opts.body ?? {},
        query: opts.query ?? {},
        files: {},
    };
    handler.response = { body: {} };
    handler.assertContestSubmissionContext = async () => {};
    handler.limitRate = async () => {};
    handler.resolvePracticeContext = async () => undefined;
    handler.withSubmissionAttempt = async (_contest: unknown, fn: () => Promise<ObjectId>) => fn();
    handler.recordProblemSetEnrollment = async () => {};
    handler.url = () => '/record/1';

    try {
        await withFixedTime(opts.nowIso ?? '2026-10-18T09:15:00.000Z', () =>
            handler.post(
                DOMAIN,
                'cpp',
                'int main(){return 0;}',
                opts.pretest ?? false,
                opts.pretest ? ['1 2'] : [],
                opts.tdoc.docId,
                '',
                false,
            ),
        );
        return handler.response.body;
    } finally {
        currentTdoc = prevTdoc;
    }
}

describe('TIME.3 backend student control-status, obscurePaper and submit gating', () => {
    it('registers lightweight GET /:prefix/:tid/round/control-status for paper, homework and contest with no-store and zero statements/answers', async () => {
        const routes = await getRegisteredRoutes();
        expect(routes.get('set_round_control_status_paper')?.path).to.equal('/paper/:tid/round/control-status');
        expect(routes.get('set_round_control_status_homework')?.path).to.equal('/homework/:tid/round/control-status');
        expect(routes.get('set_round_control_status_contest')?.path).to.equal('/contest/:tid/round/control-status');

        const { body, headers } = await invokeControlStatusRoute('paper', '2026-10-18T09:15:00.000Z');
        expect(headers['cache-control']).to.contain('no-store');
        expect(body.domainId).to.equal(DOMAIN);
        expect(body.tid).to.equal(TID.toHexString());
        expect(body.serverNow).to.equal('2026-10-18T09:15:00.000Z');
        expect(body.controlVersion).to.equal(2);
        expect(body.paused).to.equal(false);
        expect(body.roundState).to.equal('open');
        expect(body.effectiveDeadlineAt).to.equal('2026-10-18T10:00:00.000Z');
        expect(body.paperVersion).to.equal(3);
        expect(body.canWrite).to.equal(true);
        expect(body.obscurePaper).to.equal(false);
        expect(body.statusUrl).to.equal(`/paper/${TID.toHexString()}/round/control-status`);
        expect(body.networkWait).to.deep.equal({
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: null,
        });
        expect(body.networkWait).not.to.have.property('endpointId');
        expect(body.networkWait).not.to.have.property('oldEndpointReleasePending');
        expect(body).not.to.have.property('problems');
        expect(body).not.to.have.property('workspaceProblems');
        expect(body).not.to.have.property('drafts');
        expect(body).not.to.have.property('answers');
        expect(JSON.stringify(body)).not.to.contain('SECRET');
    });

    it('Q28: pre-start waiting pause sets obscurePaper=true, canStart=false, canWrite=false and withholds problems in loadSetStudentState', async () => {
        currentRounds = [];
        currentControl = makeDefaultControl({ paused: true, pausedAt: new Date('2026-10-18T09:01:00.000Z'), controlVersion: 5 });
        const { body } = await invokeControlStatusRoute('paper', '2026-10-18T09:05:00.000Z');
        expect(body.entryStage).to.equal('entered_not_started');
        expect(body.paused).to.equal(true);
        expect(body.obscurePaper).to.equal(true);
        expect(body.canStart).to.equal(false);
        expect(body.canWrite).to.equal(false);
        expect(body.blockReason).to.equal('exam_control_paused');

        const state = await studentStateMod.loadSetStudentState(currentTdoc, UID, null, new Date('2026-10-18T09:05:00.000Z'));
        expect(state.pids).to.deep.equal([]);
        expect(state.answers).to.deep.equal([]);
        expect(state.examControl.obscurePaper).to.equal(true);
        expect(state.examControl.paused).to.equal(true);
    });

    it('Q10/Q12: networkWait.obscurePaper (expired confirmedLockUntil < effectiveDeadline) withholds pids/answers/drafts', async () => {
        const nw: NetworkWaitState = {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: new Date('2026-10-18T10:00:00.000Z'),
            endpointId: 'secret-endpoint-1',
            oldEndpointReleasePending: true,
        };
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:10:00.000Z');
        currentControl = makeDefaultControl({ controlVersion: 7, networkWait: nw });

        const { body } = await invokeControlStatusRoute('paper', '2026-10-18T10:01:00.000Z');
        expect(body.obscurePaper).to.equal(true);
        expect(body.canWrite).to.equal(false);
        expect(body.blockReason).to.equal('exam_control_network_wait');
        expect(body.networkWait).to.deep.equal({
            waiting: true,
            reason: 'extend_lock_expired_pending',
            obscurePaper: true,
            confirmedLockUntil: '2026-10-18T10:00:00.000Z',
        });
        expect(body.networkWait).not.to.have.property('endpointId');
        expect(body.networkWait).not.to.have.property('oldEndpointReleasePending');

        const state = await studentStateMod.loadSetStudentState(currentTdoc, UID, null, new Date('2026-10-18T10:01:00.000Z'));
        expect(state.pids).to.deep.equal([]);
        expect(state.answers).to.deep.equal([]);
        expect(state.drafts.size).to.equal(0);
        expect(state.examControl.obscurePaper).to.equal(true);
    });

    it('Q1: ordinary pause while answering with valid network lock keeps obscurePaper=false, sets canWrite=false, and keeps problems readable', async () => {
        currentControl = makeDefaultControl({ paused: true, pausedAt: new Date('2026-10-18T09:20:00.000Z'), controlVersion: 4 });
        const { body } = await invokeControlStatusRoute('paper', '2026-10-18T09:21:00.000Z');
        expect(body.paused).to.equal(true);
        expect(body.obscurePaper).to.equal(false);
        expect(body.canWrite).to.equal(false);
        expect(body.blockReason).to.equal('exam_control_paused');

        const state = await studentStateMod.loadSetStudentState(currentTdoc, UID, null, new Date('2026-10-18T09:21:00.000Z'));
        expect(state.pids).to.deep.equal([101, 102]);
        expect(state.answers).to.have.length(1);
        expect(state.examControl.obscurePaper).to.equal(false);
        expect(state.examControl.canWrite).to.equal(false);
    });

    it('A59: reconnect past contest endAt returns 200 with open extended deadline OR 200 closed when unextended (never 404)', async () => {
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:10:00.000Z');
        const extended = await invokeControlStatusRoute('paper', '2026-10-18T10:02:00.000Z');
        expect(extended.body.roundState).to.equal('open');
        expect(extended.body.canWrite).to.equal(true);
        expect(extended.body.effectiveDeadlineAt).to.equal('2026-10-18T10:10:00.000Z');

        currentRounds[0].state = 'closed';
        currentRounds[0].closedAt = new Date('2026-10-18T10:00:00.000Z');
        currentRounds[0].closeReason = 'timeout';
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:00:00.000Z');
        const ended = await invokeControlStatusRoute('paper', '2026-10-18T10:02:00.000Z');
        expect(ended.body.roundState).to.equal('closed');
        expect(ended.body.closeReason).to.equal('timeout');
        expect(ended.body.canWrite).to.equal(false);
        expect(ended.body.effectiveDeadlineAt).to.equal('2026-10-18T10:00:00.000Z');
    });

    it('keeps the exception for this legacy attempt and excludes the next attempt at the same timestamp', async () => {
        const { approveChecks, withReadiness } = require('../src/model/exam-readiness') as typeof import('../src/model/exam-readiness');
        const startAt = new Date('2026-10-18T09:05:00.000Z');
        currentTdoc = makeLegacyExamTdoc();
        currentTsdoc = { attend: 1, startAt, examAttemptsUsed: 1 };
        currentControl = makeDefaultControl({ controlVersion: 3 });
        const current: import('../src/model/exam-readiness').ReadinessInput = {
            target: { domainId: DOMAIN, tid: TID.toHexString(), uid: UID, machineId: 'pc', sessionId: 's', bindingRev: 1, bindingEpoch: 1, eventId: 'a'.repeat(24) },
            policy: { revision: 1, required: ['recording'] }, frame: null, admission: null, approvals: [], controlVersion: 3,
            now: Date.now(), intent: { roundId: `legacy.${startAt.getTime()}.1`, roundNo: 2 },
        };
        current.approvals.push(approveChecks(current, {
            items: ['recording'], operationId: 'approval1', actorUid: 3, reason: 'checked', confirmed: true,
        }));
        await withReadiness({ current, revalidate: async () => true, remember: async () => {} }, async () => {
            const route = () => invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
            expect((await route()).body.canWrite).to.equal(true);
            currentTsdoc = { attend: 1, startAt, examAttemptsUsed: 2 };
            expect((await route()).body.blockReason).to.equal('exam_control_readiness_wait');
        });
    });

    it('opens client-only legacy contests explicitly while preserving existing browser timing', async () => {
        currentTdoc = makeLegacyAcmTdoc();
        currentTsdoc = { attend: 1, startAt: null };
        currentControl = makeDefaultControl();
        const before = await invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
        expect(before.body.roundState).to.equal(null);
        expect(before.body.canWrite).to.equal(false);
        expect(before.body.canStart).to.equal(true);
        hasClientSession = false;
        const browser = await invokeControlStatusRoute('contest', '2026-10-18T09:20:00.000Z', { client: false });
        expect(browser.body.roundState).to.equal('open');
        expect(browser.body.canStart).to.equal(false);
    });

    it('rechecks the next legacy attempt when polling a finalized paper', async () => {
        currentTdoc = makeLegacyExamTdoc({ duration: 0.25, examPassScore: 60, examAttemptLimit: 2 });
        currentTsdoc = { attend: 1, startAt: new Date('2026-10-18T09:05:00.000Z'), examAttemptsUsed: 1,
            paperFinalizedAt: new Date('2026-10-18T09:18:00.000Z'), closeReason: 'student_hand_in' };
        currentControl = makeDefaultControl();
        const retake = await invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
        expect(retake.body.canStart).to.equal(true);
        currentTsdoc.examAttemptsUsed = 2;
        const exhausted = await invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
        expect(exhausted.body.canStart).to.equal(false);
    });

    it('supports legacy rule===exam and legacy rule===acm contests on control-status route', async () => {
        currentTdoc = makeLegacyExamTdoc();
        currentTsdoc = { attend: 1, startAt: new Date('2026-10-18T09:05:00.000Z') };
        currentControl = makeDefaultControl({ paused: true, controlVersion: 3 });
        const legacyExam = await invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
        expect(legacyExam.body.controlVersion).to.equal(3);
        expect(legacyExam.body.paused).to.equal(true);
        expect(legacyExam.body.roundState).to.equal('open');
        expect(legacyExam.body.obscurePaper).to.equal(false);
        expect(legacyExam.body.canWrite).to.equal(false);

        currentTdoc = makeLegacyAcmTdoc();
        currentTsdoc = { attend: 1, startAt: null };
        currentControl = makeDefaultControl({ paused: true, controlVersion: 6 });
        const legacyAcm = await invokeControlStatusRoute('paper', '2026-10-18T09:20:00.000Z');
        expect(legacyAcm.body.controlVersion).to.equal(6);
        expect(legacyAcm.body.paused).to.equal(true);
        expect(legacyAcm.body.obscurePaper).to.equal(true);
        expect(legacyAcm.body.canWrite).to.equal(false);
    });

    it('attachExamControlToWorkspace embeds examControl inside workspace and gates initial write actions when paused', () => {
        const ws = {
            tid: TID.toHexString(),
            mode: 'browser',
            locked: null,
            action: { canStart: true, canFinalize: true, canSubmit: true, canAttend: false, canUnrank: false, attended: true, canRetake: false },
            groups: [],
        } as any;
        const projection = studentStateMod.buildStudentExamControlStatus({
            tdoc: currentTdoc,
            uid: UID,
            now: new Date('2026-10-18T09:10:00.000Z'),
            control: makeDefaultControl({ paused: true, controlVersion: 9 }),
            rounds: currentRounds,
            statusUrl: `/paper/${TID.toHexString()}/round/control-status`,
        });
        const attached = studentStateMod.attachExamControlToWorkspace(ws, projection);
        expect(attached.examControl).to.deep.equal(projection);
        expect(attached.action.canSubmit).to.equal(false);
        expect(attached.action.canFinalize).to.equal(false);
        expect(attached.action.canStart).to.equal(false);
    });

    it('SetRoundSaveHandler returns controlCode from real ExamControlActionError.controlCode and rejects body/query mismatch', async () => {
        const routes = await getRegisteredRoutes();
        const SaveHandler = routes.get('set_round_save_paper')!.HandlerClass;
        writeAssertError = new StubExamControlActionError('exam_control_paused');
        const handler = Object.create(SaveHandler.prototype);
        handler.domain = { _id: DOMAIN };
        handler.user = makeStudentUser();
        handler.session = { sessionId: 'client-sess-1' };
        handler.request = {
            method: 'post',
            params: { tid: TID.toHexString() },
            query: {},
            body: {
                roundId: currentRounds[0]._id.toHexString(),
                kind: 'single',
                operationId: 'op-pause-1',
                expectedControlVersion: 2,
                items: [{ pid: 101, body: { q1: 'B' }, baseVersion: 2 }],
            },
        };
        handler.response = { body: {} };
        handler.checkPriv = () => {};
        await handler.post();
        expect(handler.response.body.accepted).to.equal(false);
        expect(handler.response.body.controlCode).to.equal('exam_control_paused');

        let conflictErr: unknown = null;
        try {
            setAnswerMod.parseOptionalExpectedControlVersion({ expectedControlVersion: 2 }, { expectedControlVersion: '3' });
        } catch (err) {
            conflictErr = err;
        }
        expect(conflictErr).to.be.instanceOf(Error);
    });

    it('reuses computeEffectiveNetworkWait semantics for LINK.2 unconfirmed networkWindow and stops obscuring after deadline (A13)', async () => {
        // (a) LINK.2 unconfirmed single-machine networkWindow while raw networkWait.waiting === false
        currentControl = makeDefaultControl({
            controlVersion: 6,
            networkWait: { ...NO_NETWORK_WAIT },
            networkWindow: {
                activityId: 'act-1',
                eventId: 'evt-1',
                executionId: 'exec-1',
                endpointId: 'ep-12',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 2,
                confirmedWindowRevision: 0,
                baseHardEndAt: new Date('2026-10-18T10:00:00.000Z'),
                desiredHardEndAt: new Date('2026-10-18T10:20:00.000Z'),
                confirmedLockUntil: null,
                executionStatus: 'sent',
                clientConfirmed: false,
                projectionRevision: 2,
                lastCommandId: null,
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                updatedAt: new Date('2026-10-18T09:50:00.000Z'),
            },
        });
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:20:00.000Z');
        const pendingWin = await invokeControlStatusRoute('paper', '2026-10-18T10:05:00.000Z');
        const pendingWait = pendingWin.body.networkWait as { waiting: boolean; obscurePaper: boolean };
        expect(pendingWait.waiting).to.equal(true);
        expect(pendingWait.obscurePaper).to.equal(true);
        expect(pendingWin.body.obscurePaper).to.equal(true);
        expect(pendingWin.body.canWrite).to.equal(false);

        const stateWhilePending = await studentStateMod.loadSetStudentState(
            currentTdoc,
            UID,
            null,
            new Date('2026-10-18T10:05:00.000Z'),
            { statusUrl: `/paper/${TID.toHexString()}/round/control-status` },
        );
        expect(stateWhilePending.examControl.obscurePaper).to.equal(true);
        expect(stateWhilePending.pids).to.deep.equal([]);

        // (b) A13: once now >= effectiveDeadline, stale waiting=true MUST NOT keep obscuring after deadline
        currentControl = makeDefaultControl({
            controlVersion: 7,
            networkWait: {
                waiting: true,
                reason: 'extend_lock_expired_pending',
                obscurePaper: true,
                confirmedLockUntil: new Date('2026-10-18T10:00:00.000Z'),
                endpointId: 'ep-12',
            },
        });
        currentRounds[0].state = 'closed';
        currentRounds[0].closedAt = new Date('2026-10-18T10:20:00.000Z');
        currentRounds[0].closeReason = 'timeout';
        const pastDeadline = await invokeControlStatusRoute('paper', '2026-10-18T10:25:00.000Z');
        const pastWait = pastDeadline.body.networkWait as { waiting: boolean; obscurePaper: boolean };
        expect(pastWait.waiting).to.equal(false);
        expect(pastWait.obscurePaper).to.equal(false);
        expect(pastDeadline.body.obscurePaper).to.equal(false);
        expect(pastDeadline.body.roundState).to.equal('closed');
    });

    it('ProblemSubmitHandler.post forwards expectedControlVersion on formal and pretest submits and blocks paused/stale legacy ACM submits', async () => {
        // Configured set: body expectedControlVersion forwarded on formal submit
        await invokeProblemSubmit({
            tdoc: makeConfiguredTdoc(),
            pretest: false,
            body: { expectedControlVersion: 2 },
        });
        expect(recordAddCalls).to.have.length(1);
        expect(recordAddCalls[0].args.expectedControlVersion).to.equal(2);
        expect(recordAddCalls[0].args.type).to.equal('judge');

        // Pretest: query expectedControlVersion forwarded on pretest submit
        await invokeProblemSubmit({
            tdoc: makeConfiguredTdoc(),
            pretest: true,
            query: { expectedControlVersion: '5' },
        });
        expect(recordAddCalls).to.have.length(2);
        expect(recordAddCalls[1].args.expectedControlVersion).to.equal(5);
        expect(recordAddCalls[1].args.type).to.equal('pretest');

        // Mismatched body vs query expectedControlVersion rejected before record.add
        let mismatchErr: unknown = null;
        try {
            await invokeProblemSubmit({
                tdoc: makeConfiguredTdoc(),
                pretest: true,
                body: { expectedControlVersion: 2 },
                query: { expectedControlVersion: '3' },
            });
        } catch (err) {
            mismatchErr = err;
        }
        expect(mismatchErr).to.be.instanceOf(Error);
        expect(recordAddCalls).to.have.length(2);

        // Legacy ACM contest paused -> blocked by assertParticipantCanWrite!
        currentControl = makeDefaultControl({ paused: true, controlVersion: 4 });
        let pausedErr: unknown = null;
        try {
            await invokeProblemSubmit({
                tdoc: makeLegacyAcmTdoc(),
                pretest: false,
                body: { expectedControlVersion: 4 },
            });
        } catch (err) {
            pausedErr = err;
        }
        expect(pausedErr).to.be.instanceOf(StubExamControlActionError);
        expect((pausedErr as StubExamControlActionError).controlCode).to.equal('exam_control_paused');
        expect(writeAssertCalls).to.have.length(1);
        expect(writeAssertCalls[0].expectedControlVersion).to.equal(4);

        // Legacy ACM contest unpaused but stale version -> blocked!
        currentControl = makeDefaultControl({ paused: false, controlVersion: 5 });
        let staleErr: unknown = null;
        try {
            await invokeProblemSubmit({
                tdoc: makeLegacyAcmTdoc(),
                pretest: false,
                body: { expectedControlVersion: 4 },
            });
        } catch (err) {
            staleErr = err;
        }
        expect(staleErr).to.be.instanceOf(StubExamControlActionError);
        expect((staleErr as StubExamControlActionError).controlCode).to.equal('exam_control_stale_version');
    });

    it('A66 / A67: ProblemSubmitHandler.post pretest blocks locked original PIDs during supplement, allows supplement PIDs, and blocks forced hand-in', async () => {
        // Closed via voluntary hand-in with supplementPids=[102]
        currentRounds = [
            {
                _id: new ObjectId('66c000000000000000000101'),
                domainId: DOMAIN,
                tid: TID,
                participantKey: `u:${UID}`,
                roundNo: 1,
                state: 'closed',
                startedAt: new Date('2026-10-18T09:05:00.000Z'),
                closedAt: new Date('2026-10-18T09:10:00.000Z'),
                closeReason: 'student_hand_in',
                paperPids: [101, 102],
                supplementPids: [102],
                total: 0,
                passed: false,
                accept: 0,
                penaltySeconds: 0,
            },
        ];

        // Locked original pid 101 pretest -> rejected with exam_control_original_problem_locked
        let lockedErr: unknown = null;
        try {
            await invokeProblemSubmit({
                tdoc: makeConfiguredTdoc(),
                pid: 101,
                pretest: true,
            });
        } catch (err) {
            lockedErr = err;
        }
        expect(lockedErr).to.be.instanceOf(StubExamControlActionError);
        expect((lockedErr as StubExamControlActionError).controlCode).to.equal('exam_control_original_problem_locked');
        expect(recordAddCalls).to.have.length(0);

        // Supplement pid 102 pretest -> allowed
        await invokeProblemSubmit({
            tdoc: makeConfiguredTdoc(),
            pid: 102,
            pretest: true,
        });
        expect(recordAddCalls).to.have.length(1);
        expect(recordAddCalls[0].pid).to.equal(102);

        // Forced hand-in pretest -> rejected with exam_control_force_hand_in_irreversible
        currentRounds[0].closeReason = 'admin_force_hand_in';
        let forcedErr: unknown = null;
        try {
            await invokeProblemSubmit({
                tdoc: makeConfiguredTdoc(),
                pid: 102,
                pretest: true,
            });
        } catch (err) {
            forcedErr = err;
        }
        expect(forcedErr).to.be.instanceOf(StubExamControlActionError);
        expect((forcedErr as StubExamControlActionError).controlCode).to.equal('exam_control_force_hand_in_irreversible');
        expect(recordAddCalls).to.have.length(1);
    });

    it('CORE-09: GET /:prefix/:tid/round/control-status avoids participant write boundary & settleParticipantRounds and derives timeout read-only', async () => {
        settleCalls = 0;
        listControlStatusCalls = 0;
        participantBoundaryCalls = 0;

        // Round in DB is still state='open' with effectiveDeadlineAt=10:00; polling at 10:05 MUST derive timeout read-only!
        currentRounds[0].state = 'open';
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:00:00.000Z');
        const { body } = await invokeControlStatusRoute('paper', '2026-10-18T10:05:00.000Z');
        expect(body.roundState).to.equal('closed');
        expect(body.closeReason).to.equal('timeout');
        expect(body.canWrite).to.equal(false);
        expect(body.entryStage).to.equal('finished');
        expect(settleCalls).to.equal(0, 'control-status hot path must NOT call settleParticipantRounds');
        expect(participantBoundaryCalls).to.equal(0, 'control-status hot path must NOT acquire withSetParticipantBoundary');
        expect(listControlStatusCalls).to.equal(1, 'control-status hot path must use read-only listRoundsForControlStatus');
    });

    it('CORE-01 (set-answer.ts) + CORE-15 (set-student-state.ts): enforces client_required/clientFinished past formalEnd during extension and uses canonical computeEffectiveNetworkWait for switchPending', async () => {
        // CORE-15: authoritative switchPending=true && clientConfirmed=false with future confirmedLockUntil MUST obscure paper!
        const switchCtrl = makeDefaultControl({
            controlVersion: 8,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false },
            networkWindow: {
                activityId: 'act-sw',
                eventId: 'evt-sw',
                executionId: 'exec-sw',
                endpointId: 'm2',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: new Date('2026-10-18T10:00:00.000Z'),
                desiredHardEndAt: new Date('2026-10-18T10:20:00.000Z'),
                confirmedLockUntil: new Date('2026-10-18T10:20:00.000Z'),
                executionStatus: 'sent',
                clientConfirmed: false,
                projectionRevision: 1,
                switchPending: true,
                lastCommandId: null,
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                updatedAt: new Date('2026-10-18T09:50:00.000Z'),
            },
        });
        const statusSw = studentStateMod.buildStudentExamControlStatus({
            tdoc: currentTdoc,
            uid: UID,
            now: new Date('2026-10-18T09:55:00.000Z'),
            control: switchCtrl,
            rounds: currentRounds,
            statusUrl: `/paper/${TID.toHexString()}/round/control-status`,
        });
        expect(statusSw.networkWait.waiting).to.equal(true);
        expect(statusSw.networkWait.reason).to.equal('switch_machine_lock_pending');
        expect(statusSw.obscurePaper).to.equal(true);

        // CORE-01 configured path: client_required + allowPostContestView=false past endAt during personal extension:
        // ordinary browser (client: false) MUST be rejected with PermissionError on control-status,
        // while valid client session (client: true) succeeds on both control-status and round/answers!
        currentTdoc = makeConfiguredTdoc({
            entryMode: 'client_required',
            allowPostContestView: false,
        });
        currentRounds[0].state = 'open';
        currentRounds[0].effectiveDeadlineAt = new Date('2026-10-18T10:30:00.000Z');
        hasClientSession = false;
        let browserDeniedErr: unknown = null;
        try {
            await invokeControlStatusRoute('paper', '2026-10-18T10:10:00.000Z', { client: false });
        } catch (err) {
            browserDeniedErr = err;
        }
        expect(browserDeniedErr).to.be.instanceOf(Error);
        expect((browserDeniedErr as Error).name).to.equal('PermissionError');

        hasClientSession = true;
        const clientExtendedStatus = await invokeControlStatusRoute('paper', '2026-10-18T10:10:00.000Z', { client: true });
        expect(clientExtendedStatus.body.roundState).to.equal('open');
        expect(clientExtendedStatus.body.canWrite).to.equal(true);

        const routes = await getRegisteredRoutes();
        const AnswersHandler = routes.get('set_round_answers_paper')!.HandlerClass;
        const answersHandler = Object.create(AnswersHandler.prototype);
        answersHandler.domain = { _id: DOMAIN };
        answersHandler.user = makeStudentUser();
        answersHandler.session = { sessionId: 'client-sess-1' };
        answersHandler.request = { method: 'get', params: { tid: TID.toHexString() }, query: {} };
        answersHandler.response = { body: {} };
        answersHandler.checkPriv = () => {};
        await withFixedTime('2026-10-18T10:10:00.000Z', () => answersHandler.get());
        expect(answersHandler.response.body.roundNo).to.equal(1);

        // CORE-01 legacy path: client_required + clientFinishedAt during personal extension past endAt MUST throw ContestClientFinishedError
        currentTdoc = makeLegacyExamTdoc({ entryMode: 'client_required' });
        currentTsdoc = {
            attend: 1,
            startAt: new Date('2026-10-18T09:00:00.000Z'),
            effectiveDeadlineAt: new Date('2026-10-18T10:30:00.000Z'),
            clientFinishedAt: new Date('2026-10-18T09:50:00.000Z'),
        };
        hasClientSession = true;
        let finishedErr: unknown = null;
        try {
            await invokeControlStatusRoute('paper', '2026-10-18T10:10:00.000Z');
        } catch (err) {
            finishedErr = err;
        }
        expect(finishedErr).to.be.instanceOf(Error);
        expect((finishedErr as Error).name).to.equal('ContestClientFinishedError');
    });

    it('P2 #70:T05-C-04: teach-collaborator handler/create/http preload skips polling, API, JSON, and non-GET requests', async () => {
        const teachCollab = require('../src/model/teach-collaborator') as typeof import('../src/model/teach-collaborator');
        let findOneCalls = 0;
        teachCollab.setTeachCollaboratorCollectionForTest({
            createIndex: async () => 'idx',
            findOne: async () => {
                findOneCalls += 1;
                return { _id: new ObjectId() };
            },
        } as never);

        let createHttpHook: ((h: Record<string, unknown>) => Promise<void>) | null = null;
        const fakeCtx = {
            db: { ensureIndexes: async () => undefined },
            on(event: string, fn: (h: Record<string, unknown>) => Promise<void>) {
                if (event === 'handler/create/http') createHttpHook = fn;
            },
        };
        try {
            await teachCollab.apply(fakeCtx as never);
            expect(typeof createHttpHook).to.equal('function');

            const skippedRequests: Array<Record<string, unknown>> = [
                { method: 'get', json: false, path: `/contest/${TID.toHexString()}/round/control-status` },
                { method: 'get', json: false, path: `/d/school/homework/${TID.toHexString()}/round/control-status` },
                { method: 'get', json: false, path: '/teach-api/bank' },
                { method: 'get', json: false, path: '/api/scores/export' },
                { method: 'get', json: false, path: '/p/P101/self-check/status' },
                { method: 'get', json: false, path: '/self-check/status' },
                { method: 'post', json: false, path: `/teach/exam/${TID.toHexString()}/set-settings` },
                { method: 'get', json: true, path: '/teach' },
            ];
            for (const req of skippedRequests) {
                const actor: Record<string, unknown> = { _id: UID };
                await createHttpHook!({ user: actor, domain: { _id: DOMAIN }, request: req });
                expect(actor._hasTeachCollaboration, `skipped ${String(req.method)} ${String(req.path)} json=${String(req.json)}`).to.equal(false);
            }
            expect(findOneCalls).to.equal(0);

            const htmlActor: Record<string, unknown> = { _id: UID };
            await createHttpHook!({
                user: htmlActor,
                domain: { _id: DOMAIN },
                request: { method: 'get', json: false, path: '/teach' },
            });
            expect(findOneCalls).to.equal(1);
            expect(htmlActor._hasTeachCollaboration).to.equal(true);
        } finally {
            teachCollab.setTeachCollaboratorCollectionForTest(null);
        }
    });
});
