import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { type Collection, ObjectId } from 'mongodb';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import { useExamControlStore } from './helpers/exam-control-store';

const controlDb = useExamControlStore();

const Module = require('node:module');
const originalLoad = Module._load;
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };
(global as any).Hydro.module ||= {};
(global as any).Hydro.module.hash ||= {};

const { PERM, PRIV } = require('../src/model/builtin');

class TestError extends Error {
    constructor(name: string, message = name) {
        super(message);
        this.name = name;
    }
}

class ContestNotFoundError extends TestError {
    constructor(message = 'ContestNotFoundError') {
        super('ContestNotFoundError', message);
    }
}

class ContestScoreboardHiddenError extends TestError {
    constructor(message = 'ContestScoreboardHiddenError') {
        super('ContestScoreboardHiddenError', message);
    }
}

class ContestNotAttendedError extends TestError {
    constructor(message = 'ContestNotAttendedError') {
        super('ContestNotAttendedError', message);
    }
}

class NotFoundError extends TestError {
    constructor(message = 'NotFoundError') {
        super('NotFoundError', message);
    }
}

class ForbiddenError extends TestError {
    constructor(message = 'ForbiddenError') {
        super('ForbiddenError', message);
    }
}

class PermissionError extends TestError {
    constructor(message = 'PermissionError') {
        super('PermissionError', message);
    }
}

class ValidationError extends TestError {
    params: unknown[];
    constructor(field = '', value: unknown = null, message = 'ValidationError') {
        super('ValidationError', message);
        this.params = [field, value, message];
    }
}

const errorModule = {
    ContestAlreadyAttendedError: class extends TestError { constructor() { super('ContestAlreadyAttendedError'); } },
    ContestClientFinishedError: class extends TestError { constructor() { super('ContestClientFinishedError'); } },
    ContestNotAttendedError,
    ContestNotFoundError,
    ContestNotLiveError: class extends TestError { constructor() { super('ContestNotLiveError'); } },
    ContestScoreboardHiddenError,
    ContestTeamConflictError: class extends TestError { constructor() { super('ContestTeamConflictError'); } },
    ForbiddenError,
    NotFoundError,
    PermissionError,
    ProblemNotAllowPretestError: class extends TestError { constructor() { super('ProblemNotAllowPretestError'); } },
    RecordNotFoundError: class extends TestError { constructor() { super('RecordNotFoundError'); } },
    ValidationError,
    localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
    localizeErrorParameter: (err: unknown) => err,
    getProblemConfigErrorText: (v: unknown) => String(v),
};

describe('contest scoreboard practice isolation and legacy permissions (#8 #1, #2, #4)', () => {
    const contestPath = require.resolve('../src/model/contest.ts');
    const setRoundPath = require.resolve('../src/model/set-round.ts');
    const practiceBoardPath = require.resolve('../src/lib/set-practice-board.ts');
    const practiceAccessPath = require.resolve('../src/lib/set-practice.ts');
    const tid = new ObjectId('689000000000000000000001');
    const maskedRoundId = new ObjectId('689000000000000000000011');
    const unmaskedRoundId = new ObjectId('689000000000000000000012');

    let contestDocs: Record<string, any>;
    let statusRows: any[];
    const records: { coll?: Collection } = {};
    let lastProjectVisiblePids: number[] | undefined;
    let lastProjectManager: boolean | undefined;
    let lastPracticeRounds: Map<number, ObjectId | null> | undefined;
    let roundReaderCalls: Array<{ privileged: boolean; uid: number }>;
    let contestModel: typeof import('../src/model/contest');

    function resetModelState() {
        contestDocs = {};
        statusRows = [];
        delete records.coll;
        lastProjectVisiblePids = undefined;
        lastProjectManager = undefined;
        lastPracticeRounds = undefined;
        roundReaderCalls = [];
    }

    resetModelState();

    const collProxy = new Proxy(
        {
            async findOne(filter: { docId?: ObjectId }) {
                return filter?.docId ? contestDocs[filter.docId.toHexString()] ?? null : null;
            },
            find() {
                const chain: any = {
                    project() { return chain; },
                    sort() { return chain; },
                    limit() { return chain; },
                    async toArray() { return statusRows; },
                };
                return chain;
            },
        },
        {
            get(target, prop) {
                if (prop in target) return (target as any)[prop];
                return async () => undefined;
            },
        },
    );

    Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        if (parent?.filename === contestPath) {
            if (request === '../context') return { Context: class {} };
            if (request === '../error') return errorModule;
            if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
            if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
            if (request === '../service/student-directory') {
                return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
            }
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => collProxy,
                        async ranked(cursor: any, _equ: (a: any, b: any) => boolean) {
                            const docs = Array.isArray(cursor) ? cursor : await cursor.toArray();
                            return docs.map((doc: any, idx: number) => [idx + 1, doc]);
                        },
                    },
                };
            }
            if (request === './builtin') return { PERM, PRIV, STATUS, STATUS_SHORT_TEXTS: {} };
            if (request === './contest-participation') {
                return {
                    getParticipationMode: (doc: any) => (doc.participationMode === 'team' ? 'team' : 'individual'),
                    normalizeParticipationConfig: (doc: any) => doc,
                    planParticipationModeTransition: () => ({}),
                    teamModeClearConfirmation: () => '',
                    usesAcmScoring: () => false,
                };
            }
            if (request === './contest-team-status') return {};
            if (request === './contest-team') return {};
            if (request === './contest-team-gate') {
                const runBoundary = async (_d: string, _t: unknown, fn: () => unknown) => fn();
                return { withContestTeamBoundary: runBoundary, withContestTeamReadBoundary: runBoundary };
            }
            if (request === './document') {
                return {
                    TYPE_CONTEST: 30,
                    coll: collProxy,
                    async get(_d: string, _t: number, docId: ObjectId) {
                        return contestDocs[docId.toHexString()] ?? null;
                    },
                    getMultiStatus() {
                        const chain: any = {
                            project() { return chain; },
                            sort() { return chain; },
                            limit() { return chain; },
                            async toArray() { return statusRows; },
                        };
                        return chain;
                    },
                };
            }
            if (request === './message') return { __esModule: true, default: {} };
            if (request === './oplog') return {};
            if (request === './user') {
                return {
                    __esModule: true,
                    default: {
                        async getListForRender(_d: string, uids: number[]) {
                            return Object.fromEntries(uids.map((uid) => [uid, { uname: `u${uid}` }]));
                        },
                    },
                    User: class {},
                };
            }
            if (request === './record') return { __esModule: true, default: records };
            if (request === './problem') {
                const stub = {
                    PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'config'],
                    async get(_d: string, pid: number) {
                        return { docId: pid, problemKind: 'programming', config: { type: 'programming', maxScore: 100 } };
                    },
                    getMulti(domain: string, { docId }: { docId: { $in: number[] } }) {
                        return { toArray: () => Promise.all(docId.$in.map((pid) => stub.get(domain, pid))) };
                    },
                    async getList(_d: string, pids: number[]) {
                        return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `P${pid}`, config: { type: 'programming', maxScore: 100 } }]));
                    },
                };
                return { __esModule: true, default: stub, ProblemModel: stub };
            }
            if (request === '../lib/set-problem-access') {
                return {
                    async projectCurrentSetTdoc(doc: any, _uid: number, manager: boolean, _legacy: unknown, visiblePids?: number[]) {
                        lastProjectManager = manager;
                        lastProjectVisiblePids = visiblePids;
                        return { ...doc, pids: visiblePids ?? doc.pids };
                    },
                };
            }
            if (request === '../lib/set-practice') {
                return {
                    async practicePaperFor() {
                        return { key: unmaskedRoundId.toHexString(), pids: [101, 102] };
                    },
                };
            }
            if (request === '../lib/set-practice-board') {
                return {
                    async attachPracticeScores(_doc: unknown, _rows: unknown, _udict: unknown, _pdict: unknown, practiceRounds?: Map<number, ObjectId | null>) {
                        lastPracticeRounds = practiceRounds;
                    },
                };
            }
            if (request === '../lib/set-permissions') {
                return { canUseSetCapability: async () => true, isSetManager: () => false };
            }
            if (request === './set-round') {
                const createParticipantScoreReader = (_tdoc: any, options: any) => {
                    const privileged = !options?.visibility;
                    return async (uid: number) => {
                        roundReaderCalls.push({ privileged, uid });
                        if (!privileged) {
                            return {
                                score: 60,
                                setRoundId: maskedRoundId,
                                detail: { 102: { score: 60, status: STATUS.STATUS_ACCEPTED, rid: new ObjectId() } },
                                solved: 1,
                                penalty: 10,
                            };
                        }
                        return {
                            score: 100,
                            setRoundId: unmaskedRoundId,
                            detail: { 101: { score: 100, status: STATUS.STATUS_ACCEPTED, rid: new ObjectId() } },
                            solved: 1,
                            penalty: 5,
                        };
                    };
                };
                return {
                    participantKey: (uid: number, teamId?: ObjectId | null) => (teamId ? `t:${teamId.toHexString()}` : `u:${uid}`),
                    createParticipantScoreReader,
                    async readSetScoreboardParticipants(tdoc: any, keys: readonly string[], options?: any) {
                        const read = createParticipantScoreReader(tdoc, options);
                        const entries = new Map<string, any>();
                        for (const key of keys) entries.set(key, await read(Number(key.slice(2))));
                        return entries;
                    },
                    async scoringRoundPapers() {
                        return [{ _id: maskedRoundId, participantKey: 'u:7', paperPids: [102] }];
                    },
                };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[contestPath];
        const cachedCreateParticipantScoreReader = (_tdoc: any, options: any) => {
            const privileged = !options?.visibility;
            return async (uid: number) => {
                roundReaderCalls.push({ privileged, uid });
                if (!privileged) {
                    return {
                        score: 60,
                        setRoundId: maskedRoundId,
                        problemStats: new Map([[102, { nAccept: 1, nSubmit: 1 }]]),
                        detail: { 102: { score: 60, status: STATUS.STATUS_ACCEPTED, rid: new ObjectId() } },
                        solved: 1,
                        penalty: 10,
                    };
                }
                return {
                    score: 100,
                    setRoundId: unmaskedRoundId,
                    problemStats: new Map([[101, { nAccept: 1, nSubmit: 1 }]]),
                    detail: { 101: { score: 100, status: STATUS.STATUS_ACCEPTED, rid: new ObjectId() } },
                    solved: 1,
                    penalty: 5,
                };
            };
        };
        require.cache[setRoundPath] = {
            id: setRoundPath,
            filename: setRoundPath,
            loaded: true,
            exports: {
                participantKey: (uid: number, teamId?: ObjectId | null) => (teamId ? `t:${teamId.toHexString()}` : `u:${uid}`),
                createParticipantScoreReader: cachedCreateParticipantScoreReader,
                async readSetScoreboardParticipants(tdoc: any, keys: readonly string[], options?: any) {
                    const read = cachedCreateParticipantScoreReader(tdoc, options);
                    const entries = new Map<string, any>();
                    for (const key of keys) entries.set(key, await read(Number(key.slice(2))));
                    return entries;
                },
                async scoringRoundPapers() {
                    return [{ _id: maskedRoundId, participantKey: 'u:7', paperPids: [102] }];
                },
            },
        } as NodeModule;
        require.cache[practiceBoardPath] = {
            id: practiceBoardPath,
            filename: practiceBoardPath,
            loaded: true,
            exports: {
                async attachPracticeScores(_doc: unknown, _rows: unknown, _udict: unknown, _pdict: unknown, practiceRounds?: Map<number, ObjectId | null>) {
                    lastPracticeRounds = practiceRounds;
                },
            },
        } as NodeModule;
        require.cache[practiceAccessPath] = {
            id: practiceAccessPath,
            filename: practiceAccessPath,
            loaded: true,
            exports: {
                async practicePaperFor() {
                    return { key: unmaskedRoundId.toHexString(), pids: [101, 102] };
                },
            },
        } as NodeModule;
        contestModel = require(contestPath);
    } finally {
        Module._load = originalLoad;
    }

    after(() => {
        delete require.cache[setRoundPath];
        delete require.cache[practiceBoardPath];
        delete require.cache[practiceAccessPath];
    });

    beforeEach(() => {
        resetModelState();
    });

    it('keeps only post-contest personal results on legacy OI and IOI boards', async () => {
        records.coll = controlDb().collection('record');
        const endAt = new Date('2025-01-01T00:00:00Z');
        const rid = (offset: number) => ObjectId.createFromTime(endAt.getTime() / 1000 + offset);
        const submission = (offset: number, pid: number, extra: Record<string, unknown> = {}) => ({
            _id: rid(offset), domainId: 'd', uid: 7, pid, status: STATUS.STATUS_ACCEPTED, score: 100, ...extra,
        });
        await records.coll.insertMany([
            submission(-1, 11),
            submission(17, 11, { contest: new ObjectId() }),
            submission(2, 12),
            submission(3, 12, { virtualAttemptId: new ObjectId() }),
            submission(4, 12, { status: STATUS.STATUS_WRONG_ANSWER, score: 10 }),
            submission(5, 13, { setPractice: { tid } }),
            submission(6, 13, { setPracticePretest: { tid } }),
            submission(7, 13, { contestTeamId: new ObjectId() }),
            submission(8, 13, { domainId: 'other' }),
            submission(9, 13, { uid: 8 }),
            submission(10, 14, { status: STATUS.STATUS_WRONG_ANSWER, score: 60 }),
            submission(11, 14, { status: STATUS.STATUS_WRONG_ANSWER, score: 50 }),
            submission(12, 14, { status: STATUS.STATUS_CANCELED, score: 0 }),
            submission(13, 14, { status: STATUS.STATUS_JUDGING, score: 0 }),
            submission(14, 13, { input: 'pretest' }),
            submission(15, 13, { hackTarget: new ObjectId() }),
            submission(16, 13, { scoreCancellation: { at: endAt } }),
        ]);
        const pids = [11, 12, 13, 14];
        const pdict = Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `P${pid}` }]));
        const detail = Object.fromEntries(pids.map((pid) => [pid, { rid: rid(-5), score: 40, status: STATUS.STATUS_WRONG_ANSWER }]));
        const tsdoc = { uid: 7, attend: 1, score: 160, detail, journal: [] };
        const board = async (rule: 'oi' | 'ioi' | 'strictioi', settings = {}, options = {}) => {
            const tdoc = { domainId: 'd', docId: tid, rule, pids, beginAt: new Date('2024-12-31T00:00:00Z'), endAt, ...settings };
            const [rows] = await contestModel.RULES[rule].scoreboard(
                { isExport: false, showDisplayName: false, ...options }, (s: string) => s, tdoc as any, pdict as any, [tsdoc] as any,
            );
            assert.equal(rows[1].find((cell) => cell.type === 'total_score')?.value, 160);
            return rows[1].slice(-pids.length);
        };
        for (const rule of ['oi', 'ioi', 'strictioi'] as const) {
            const [foreign, accepted, excluded, partial] = await board(rule);
            assert.equal(foreign.type, 'record');
            assert.equal(excluded.type, 'record');
            assert.equal(accepted.type, 'records');
            assert.equal(accepted.raw[0].score, 40);
            assert.equal(accepted.raw[1].score, 100);
            assert.ok(accepted.raw[1].raw.equals(rid(2)));
            assert.equal(partial.raw[1].score, 50);
            assert.ok(partial.raw[1].raw.equals(rid(11)));
        }
        await records.coll.insertMany([submission(0, 11), submission(1, 13)]);
        const atDeadline = await board('oi');
        assert.equal(atDeadline[0].type, 'records');
        assert.ok(atDeadline[0].raw[1].raw.equals(rid(0)));
        const fractionalDeadline = await board('oi', { endAt: new Date(endAt.getTime() + 1) });
        assert.equal(fractionalDeadline[0].type, 'record');
        assert.ok(fractionalDeadline[2].raw[1].raw.equals(rid(1)));
        delete records.coll;
        for (const settings of [
            { allowPostContestPractice: false }, { allowPostContestView: false }, { allowPostContestSubmit: false },
            { entryMode: 'client_required', endAt: new Date(Date.now() - 60_000) },
        ]) {
            const cells = await board('oi', settings);
            assert.ok(cells.every((cell) => cell.type === 'record'));
        }
        for (const options of [{ isExport: true }, { lockAt: endAt }, { setPracticeColumns: true }]) {
            const cells = await board('oi', {}, options);
            assert.ok(cells.every((cell) => cell.type === 'record'));
        }
    });

    it('keeps drawn set scoreboard on a single masked round without splicing unmasked official details (#8 #2)', async () => {
        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        cfg.settings.scoreboard = 'live';
        cfg.settings.late = { enabled: false, practice: true };
        cfg.settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: true, allowRepeatAcrossRounds: false };
        cfg.settings.feedback = {
            ...cfg.settings.feedback,
            code: { when: 'after_release', reveal: 'full', afterDeadline: 'same' },
            gradesReleased: false,
        };
        const tdoc: any = {
            domainId: 'd',
            docId: tid,
            rule: 'exam',
            pids: [101, 102],
            beginAt: new Date('2024-01-01T00:00:00Z'),
            endAt: new Date('2024-01-02T00:00:00Z'),
            owner: 99,
            setConfig: cfg,
            setPoints: { 101: { points: 100, rawMax: 100 }, 102: { points: 100, rawMax: 100 } },
        };
        contestDocs[tid.toHexString()] = tdoc;
        statusRows = [{ uid: 7, attend: 1 }];

        const handler: any = {
            domain: { _id: 'd' },
            user: { _id: 7, own: () => false, hasPerm: () => false, hasPriv: () => false },
            translate: (s: string) => s,
        };
        await contestModel.getScoreboard.call(handler, 'd', tid, { isExport: false, showDisplayName: false });

        expect(lastProjectManager).to.equal(false);
        expect(lastProjectVisiblePids).to.deep.equal([102]);
        expect(roundReaderCalls.every((c) => c.privileged === false)).to.equal(true);
        expect(lastPracticeRounds?.get(7)?.toHexString()).to.equal(maskedRoundId.toHexString());
    });

    it('recognizes PERM_EDIT_HOMEWORK and PRIV_EDIT_SYSTEM as legacy managers in getScoreboard (#8 #4)', async () => {
        const tdoc: any = {
            domainId: 'd',
            docId: tid,
            rule: 'homework',
            pids: [101],
            beginAt: new Date('2024-01-01T00:00:00Z'),
            endAt: new Date('2024-01-02T00:00:00Z'),
            owner: 99,
            keepScoreboardHidden: true,
        };
        contestDocs[tid.toHexString()] = tdoc;
        statusRows = [];

        const makeActor = (perm: bigint, priv: number): any => ({
            domain: { _id: 'd' },
            user: {
                _id: 50,
                own: () => false,
                hasPerm: (p: bigint) => p === perm,
                hasPriv: (p: number) => p === priv,
            },
            translate: (s: string) => s,
        });

        await contestModel.getScoreboard.call(makeActor(PERM.PERM_EDIT_CONTEST, 0), 'd', tid, { isExport: false, showDisplayName: false });
        assert.equal(lastProjectManager, false);

        await contestModel.getScoreboard.call(makeActor(PERM.PERM_EDIT_HOMEWORK, 0), 'd', tid, { isExport: false, showDisplayName: false });
        assert.equal(lastProjectManager, true);

        lastProjectManager = undefined;
        await contestModel.getScoreboard.call(makeActor(0n, PRIV.PRIV_EDIT_SYSTEM), 'd', tid, { isExport: false, showDisplayName: false });
        assert.equal(lastProjectManager, true);
    });
});

describe('legacy client_required exam formal window boundary in paper handlers (#8 #3)', () => {
    const paperPath = require.resolve('../src/handler/paper.ts');
    const tid = new ObjectId('689000000000000000000022');
    let routes: Record<string, any>;
    let boundaryCalls: number;
    let currentTdoc: any;
    let currentTsdoc: any;

    async function loadPaperHandlers() {
        boundaryCalls = 0;
        routes = {};
        const handlerClass = class {
            domain = { _id: 'd' };
            user = { _id: 7, uname: 's7', hasPerm: () => true, hasPriv: () => false, own: () => false };
            session = {};
            response: any = { body: {} };
            request: any = { method: 'post', body: {} };
            translate(s: string) { return s; }
            url(n: string) { return `/${n}`; }
        };
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request.endsWith('/service/bus') || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, emit: () => undefined } };
            }
            if (request.endsWith('/service/db') || request === './db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => new Proxy({}, { get: () => async () => undefined }),
                    },
                };
            }
            if (parent?.filename === paperPath) {
                if (request === 'hydrooj') {
                    return {
                        localizeErrorParameter: errorModule.localizeErrorParameter,
                        localizedErrorText: errorModule.localizedErrorText,
                        Context: class {},
                        Handler: handlerClass,
                        getProblemConfigErrorText: (v: unknown) => String(v),
                        NotFoundError,
                        OplogModel: { log: async () => undefined },
                        PaperDraftModel: { getDraftsForUser: async () => [] },
                        param: () => () => undefined,
                        parseProblemConfigObject: (doc: any) => doc?.config ?? null,
                        parseStructuredRegionSubmission: () => ({}),
                        PERM,
                        PermissionError,
                        PRIV,
                        problemFingerprint: () => 'fp',
                        ProblemModel: { get: async () => null, getList: async () => ({}) },
                        questionKindMap: () => ({}),
                        route: () => () => undefined,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                        UserModel: { getListForRender: async () => ({}) },
                        validateCompiledStructuredConfig: () => undefined,
                        validateStructuredCodeJudgeConfig: () => undefined,
                        ValidationError,
                    };
                }
                if (request === '../error') return errorModule;
                if (request === '../model/contest') {
                    return {
                        get: async () => currentTdoc,
                        getStatus: async () => currentTsdoc,
                        setStatus: async () => undefined,
                        isClientRequired: (doc: any) => doc?.entryMode === 'client_required',
                        isOngoing: () => true,
                        requirePublishedForStudent: () => undefined,
                        getParticipationMode: () => 'individual',
                    };
                }
                if (request === '../model/contest-team-gate') {
                    const runBoundary = async (_d: string, _t: unknown, work: () => Promise<unknown>) => {
                        boundaryCalls += 1;
                        return work();
                    };
                    return {
                        withContestTeamBoundary: runBoundary,
                        withContestTeamReadBoundary: runBoundary,
                    };
                }
                if (request === './contest') {
                    const noop = class {};
                    return {
                        bindContestWorkspacePaperBridge: () => undefined,
                        buildWorkspaceUrls: () => ({}),
                        canManageWorkspaceContainer: () => false,
                        ContestFileDownloadHandler: noop,
                        ContestPrintHandler: noop,
                        ContestProblemListHandler: noop,
                        ContestScoreboardHandler: noop,
                        hideAssignRestrictedContest: async () => undefined,
                        workspaceJournal: () => new Map(),
                        workspaceMessages: async () => ({ announcements: [], clarifications: [] }),
                        workspaceProblemInput: () => [],
                        workspaceTeamOf: () => null,
                    };
                }
                if (request === './discussion') return { DiscussionDetailHandler: class {} };
                if (request === './problem') return { ProblemDetailHandler: class {}, ProblemSubmitHandler: class {} };
                if (request === './record') return { RecordDetailHandler: class {}, RecordListHandler: class {} };
                if (request === '../service/server') return { ConnectionHandler: class {}, subscribe: () => () => undefined };
                if (request === '../service/vigil-bridge') return { closeSessionOnVigil: async () => undefined };
                if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                if (request === '../model/contest-team' || request === '../model/contest-team-status' || request === '../model/contest-team-code') return {};
                if (request === '../model/discussion' || request === '../model/document' || request === '../model/manual-grade') return {};
                if (request === '../model/record' || request === '../model/setting' || request === '../model/system') return { langs: {}, get: () => 20 };
                if (request === '../model/set-round') return { participantKey: String, readParticipantRound: async () => null };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[paperPath];
            const mod = require(paperPath) as { apply: (ctx: any) => Promise<void> };
            await mod.apply({
                Route: (name: string, _p: string, ctor: any) => { routes[name] = ctor; },
                Connection: () => undefined,
                inject: async (_deps: string[], cb: (ctx: any) => void) => cb({ Route: () => undefined }),
            });
        } finally {
            Module._load = originalLoad;
        }
    }

    before(async () => {
        await loadPaperHandlers();
    });

    beforeEach(() => {
        boundaryCalls = 0;
        const pastFormalEnd = new Date(Date.now() - 120_000);
        const futureEnd = new Date(Date.now() + 3_600_000);
        currentTdoc = {
            domainId: 'd',
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            pids: [1],
            beginAt: new Date(Date.now() - 7_200_000),
            endAt: futureEnd,
            legacyDeadline: {
                revision: 2,
                late: {
                    enabled: false,
                    practice: true,
                    history: [
                        {
                            revision: 1,
                            until: pastFormalEnd,
                            endAt: futureEnd,
                            terms: { enabled: true, onTimeAt: pastFormalEnd, rules: { 0: 0.8 } },
                        },
                    ],
                },
            },
        };
        currentTsdoc = { attend: 1, startAt: new Date(Date.now() - 300_000) };
    });

    it('rejects start and finalize inside withContestTeamBoundary once formalSetEnd has passed on client_required exams', async () => {
        const PaperStartHandler = routes.paper_start;
        currentTsdoc = { attend: 1 };
        const startHandler = new PaperStartHandler();
        startHandler.tid = tid;
        startHandler.tdoc = currentTdoc;
        startHandler.tsdoc = currentTsdoc;
        assert.equal(startHandler.isInWindow(), false);
        await assert.rejects(startHandler.post({ domainId: 'd' }), ValidationError);
        assert.equal(boundaryCalls, 1);

        const PaperFinalizeHandler = routes.paper_finalize;
        currentTsdoc = { attend: 1, startAt: new Date(Date.now() - 300_000) };
        const finalizeHandler = new PaperFinalizeHandler();
        finalizeHandler.tid = tid;
        finalizeHandler.tdoc = currentTdoc;
        finalizeHandler.tsdoc = currentTsdoc;
        await assert.rejects(finalizeHandler.post({ domainId: 'd' }), /Contest finalize window has closed|ValidationError/);
        assert.equal(boundaryCalls, 2);
    });
});

describe('setPractice record detail projection and WebSocket 4003 revocation (#7 #3, #8 #7)', () => {
    const recordHandlerPath = require.resolve('../src/handler/record.ts');
    const subPath = require.resolve('../src/lib/set-practice-submission.ts');
    const tid = new ObjectId('689000000000000000000033');
    const rid = new ObjectId('689000010000000000000033');
    let recordDoc: any;
    let problemDoc: any;
    let refProblemDocs: Record<string, any>;
    let practiceRevoked: Error | null;
    let practiceStatusResolver: ((rdoc: any) => Promise<any>) | null = null;
    let recordModule: typeof import('../src/handler/record');

    function loadRecordModule() {
        class StubHandler {
            args: any = {};
            domain = { _id: 'd' };
            user = { _id: 7, uname: 's7', hasPerm: () => false, hasPriv: () => false, own: () => false };
            session = {};
            request: any = { method: 'get', body: {} };
            response: any = { body: {}, addHeader() {} };
            url(n: string) { return `/${n}`; }
            translate(s: string) { return s; }
        }
        class StubConnectionHandler extends StubHandler {
            sendCalls: any[] = [];
            closed: Array<{ code?: number; reason?: string }> = [];
            send(payload: unknown) { this.sendCalls.push(payload); }
            close(code?: number, reason?: string) { this.closed.push({ code, reason }); }
            async renderHTML() { return ''; }
        }
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request.endsWith('/service/bus') || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, emit: () => undefined } };
            }
            if (request.endsWith('/service/db') || request === './db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => new Proxy({}, { get: () => async () => undefined }),
                    },
                };
            }
            if (parent?.filename === recordHandlerPath) {
                if (request === '../error') return errorModule;
                if (request === '../model/builtin') return { PERM, PRIV, STATUS, STATUS_TEXTS: {} };
                if (request === '../service/server') {
                    return {
                        Handler: StubHandler,
                        ContestDetailBaseHandler: StubHandler,
                        ConnectionHandler: StubConnectionHandler,
                        param: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === './contest') return { ContestDetailBaseHandler: StubHandler, assertHomeworkAccessOrHide: async () => undefined, hideAssignRestrictedContest: async () => undefined };
                if (request === './judge') return { postJudge: async () => undefined };
                if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                if (request === '../model/contest') return { get: async () => null, getStatus: async () => null, getParticipationMode: () => 'individual' };
                if (request === '../model/contest-team') return {};
                if (request === '../model/contest-team-access') return {};
                if (request === '../model/problem') {
                    const readProblem = async (dom: string, pid: number, projection?: string[]) => {
                        const key = `${dom}:${pid}`;
                        if (Object.hasOwn(refProblemDocs, key)) return refProblemDocs[key];
                        assert.ok(!projection || projection.includes('reference') || dom !== 'd');
                        return problemDoc;
                    };
                    return {
                        default: { PROJECTION_LIST: ['docId', 'title'], get: readProblem },
                        PROJECTION_LIST: ['docId', 'title'],
                        get: readProblem,
                    };
                }
                if (request === '../model/problem-access') return { readContextViewableProblem: async () => problemDoc };
                if (request === '../model/record') {
                    return {
                        default: {
                            RECORD_PRETEST: new ObjectId('0'.repeat(24)),
                            RECORD_VERIFY: new ObjectId(`${'0'.repeat(23)}2`),
                            RECORD_GENERATE: new ObjectId(`${'0'.repeat(23)}1`),
                            PROJECTION_LIST: ['_id', 'pid', 'uid'],
                            async get() { return recordDoc; },
                        },
                        async get() { return recordDoc; },
                    };
                }
                if (request === '../model/setting') return { langs: { 'cc.cc17': { display: 'C++17' } } };
                if (request === '../model/storage') return { default: {} };
                if (request === '../model/system') return { get: () => 20 };
                if (request === '../model/task') return { default: { deleteMany: async () => undefined } };
                if (request === '../model/user') {
                    return {
                        default: { async getById() { return { _id: 7, uname: 's7' }; } },
                        async getById() { return { _id: 7, uname: 's7' }; },
                    };
                }
                if (request === '../model/virtual-contest') return { canManageVirtualContest: () => false, virtualContestService: { async getAttempt() { return null; } } };
                if (request === '../model/record-score-cancellation') return { getRecordScoreAction: async () => null };
                if (request === '../lib/testdataConfig') return { parseConfig: async (c: unknown) => c };
                if (request === '../lib/set-practice-submission') {
                    return {
                        async recordPracticeResult() {
                            if (practiceRevoked) throw practiceRevoked;
                            return {
                                done: true,
                                status: STATUS.STATUS_ACCEPTED,
                                score: 50,
                                cases: [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 50 }],
                            };
                        },
                        async requirePracticePretest() {
                            if (practiceRevoked) throw practiceRevoked;
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[recordHandlerPath];
            recordModule = require(recordHandlerPath);
            // Seed set-practice-submission in require.cache via a synthetic module entry ONLY while loading
            require.cache[subPath] = {
                id: subPath,
                filename: subPath,
                loaded: true,
                exports: {
                    async recordPracticeResult(_handler: unknown, rdoc: any) {
                        if (practiceRevoked) throw practiceRevoked;
                        if (practiceStatusResolver) return practiceStatusResolver(rdoc);
                        return {
                            done: true,
                            status: STATUS.STATUS_ACCEPTED,
                            score: 50,
                            cases: [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 50 }],
                        };
                    },
                    async requirePracticePretest() {
                        if (practiceRevoked) throw practiceRevoked;
                    },
                },
            } as NodeModule;
        } finally {
            Module._load = originalLoad;
        }
    }

    loadRecordModule();

    beforeEach(() => {
        practiceRevoked = null;
        refProblemDocs = {};
        recordDoc = {
            _id: rid,
            domainId: 'd',
            uid: 7,
            pid: 1,
            lang: '_',
            code: '{"b1":"ans"}',
            status: STATUS.STATUS_ACCEPTED,
            score: 50,
            time: 12,
            memory: 2048,
            judgeAt: new Date('2026-11-10T01:02:03Z'),
            setPractice: { tid, paperKey: 'fixed', kind: 'program_fill' },
        };
        problemDoc = {
            docId: 1,
            title: '文本填空',
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'text',
                maxScore: 50,
                langs: ['cc.cc17'],
                template: {
                    surface: [{ type: 'region', id: 'b1', title: '空 1' }],
                    source: 'secret source',
                    regions: [{ id: 'b1', answer: 'secret answer' }],
                },
                cases: [{ input: 'secret', output: 'secret' }],
            },
        };
    });

    it('projects langs, judgeAt, time/memory, and safe pdoc.config without private answers in RecordDetailHandler (#7 #3)', async () => {
        const handler = new (recordModule.RecordDetailHandler as any)();
        await handler.prepare('d', rid);
        await handler.get('d', rid, false);

        expect(handler.response.body.langs).to.deep.equal({ 'cc.cc17': { display: 'C++17' } });
        expect(handler.response.body.rdoc.judgeAt).to.deep.equal(recordDoc.judgeAt);
        expect(handler.response.body.rdoc.time).to.equal(12);
        expect(handler.response.body.rdoc.memory).to.equal(2048);
        expect(handler.response.body.pdoc.config).to.deep.equal({
            type: 'program_fill',
            langs: ['cc.cc17'],
            mode: 'text',
            template: { surface: [{ type: 'region', id: 'b1', title: '空 1' }] },
            maxScore: 50,
        });
        expect(JSON.stringify(handler.response.body.pdoc)).not.to.include('secret');
    });

    it('resolves pdoc.reference config/data for referenced problems and fails closed when missing (#13 #2, #14 #2)', async () => {
        problemDoc = {
            docId: 1,
            title: '引用题本地标题',
            reference: { domainId: 'bank', pid: 99 },
        };
        refProblemDocs['bank:99'] = {
            docId: 99,
            problemKind: 'program_fill',
            data: [{ name: '1.in' }],
            config: {
                type: 'program_fill',
                mode: 'text',
                maxScore: 40,
                langs: ['cc.cc17'],
                template: {
                    surface: [{ type: 'region', id: 'b1', title: '空 1' }],
                    source: 'secret ref source',
                },
            },
        };
        const handler = new (recordModule.RecordDetailHandler as any)();
        await handler.prepare('d', rid);
        await handler.get('d', rid, false);

        expect(handler.response.body.pdoc).to.deep.equal({
            docId: 1,
            title: '引用题本地标题',
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                langs: ['cc.cc17'],
                mode: 'text',
                template: { surface: [{ type: 'region', id: 'b1', title: '空 1' }] },
                maxScore: 40,
            },
        });
        expect(JSON.stringify(handler.response.body.pdoc)).not.to.include('secret');

        refProblemDocs['bank:99'] = null;
        const missingRef = new (recordModule.RecordDetailHandler as any)();
        await missingRef.prepare('d', rid);
        await assert.rejects(missingRef.get('d', rid, false), errorModule.RecordNotFoundError);
    });

    it('throws on unauthorized initial connect and closes WS with 4003 on post-connect revocation (#8 #7)', async () => {
        practiceRevoked = new ForbiddenError('revoked initially');
        const deniedSocket = new (recordModule.RecordDetailConnectionHandler as any)();
        await assert.rejects(deniedSocket.prepare('d', rid), ForbiddenError);

        practiceRevoked = null;
        const liveSocket = new (recordModule.RecordDetailConnectionHandler as any)();
        await liveSocket.prepare('d', rid);
        expect(liveSocket.sendCalls).to.have.length(1);

        for (const err of [new ForbiddenError('closed'), new ContestNotFoundError('deleted'), new NotFoundError('missing')]) {
            liveSocket.closed.length = 0;
            practiceRevoked = err;
            await liveSocket.onRecordChange(recordDoc);
            expect(liveSocket.closed).to.deep.equal([{ code: 4003, reason: 'Practice record access revoked' }]);
        }
        clearTimeout(liveSocket.disconnectTimeout);
    });

    it('drops stale out-of-order practice updates and arms terminal 4001 disconnectTimeout (#49:T04C-5)', async () => {
        const liveSocket = new (recordModule.RecordDetailConnectionHandler as any)();
        recordDoc = { ...recordDoc, status: STATUS.STATUS_WAITING, judgeAt: null };
        practiceStatusResolver = async (doc: any) => {
            if (doc.status === STATUS.STATUS_JUDGING) {
                await new Promise((r) => setTimeout(r, 35));
            } else {
                await new Promise((r) => setTimeout(r, 5));
            }
            return {
                done: doc.status === STATUS.STATUS_ACCEPTED,
                status: doc.status,
                score: doc.status === STATUS.STATUS_ACCEPTED ? 50 : 0,
                cases: [{ id: 1, subtaskId: 1, status: doc.status, score: doc.status === STATUS.STATUS_ACCEPTED ? 50 : 0 }],
            };
        };
        try {
            await liveSocket.prepare('d', rid);
            clearTimeout(liveSocket.disconnectTimeout);
            liveSocket.disconnectTimeout = null;
            liveSocket.sendCalls.length = 0;

            await Promise.all([
                liveSocket.onRecordChange({ ...recordDoc, status: STATUS.STATUS_JUDGING, judgeAt: null }),
                liveSocket.onRecordChange({ ...recordDoc, status: STATUS.STATUS_ACCEPTED, judgeAt: new Date() }),
            ]);

            expect(liveSocket.sendCalls.length).to.be.greaterThan(0);
            const lastPayload = liveSocket.sendCalls.at(-1);
            expect(lastPayload.rdoc.status).to.equal(STATUS.STATUS_ACCEPTED);
            expect(liveSocket.disconnectTimeout).to.not.equal(null);
        } finally {
            practiceStatusResolver = null;
            clearTimeout(liveSocket.disconnectTimeout);
        }
    });

    after(() => {
        delete require.cache[subPath];
    });
});

describe('configured client_required set formalSetEnd practice visibility (#P49-05)', () => {
    const setPracticeHandlerPath = require.resolve('../src/handler/set-practice.ts');
    const subPath = require.resolve('../src/lib/set-practice-submission.ts');
    const tid = new ObjectId('689000000000000000000044');
    const rid = new ObjectId('689000010000000000000044');
    let tdoc: any;
    let rdoc: any;
    let setPracticeMod: typeof import('../src/handler/set-practice');
    let subMod: typeof import('../src/lib/set-practice-submission');

    before(() => {
        class StubHandler {
            args: any = {};
            domain = { _id: 'd' };
            user = { _id: 7, uname: 's7', hasPerm: () => false, hasPriv: () => false, own: () => false };
            session = {};
            request: any = { method: 'get', body: {} };
            response: any = { body: {}, addHeader() {} };
            url(n: string) { return `/${n}`; }
            translate(s: string) { return s; }
        }
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request.endsWith('/service/bus') || request === './bus') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, emit: () => undefined } };
            }
            if (request.endsWith('/service/db') || request === './db') {
                return { __esModule: true, default: { collection: () => new Proxy({}, { get: () => async () => undefined }) } };
            }
            if (parent?.filename === setPracticeHandlerPath) {
                if (request === '../error') return errorModule;
                if (request === '../service/server') {
                    return {
                        Handler: StubHandler,
                        param: () => () => undefined,
                        query: () => () => undefined,
                        route: () => () => undefined,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/contest') return { get: async () => tdoc };
                if (request === '../model/builtin') return { PERM, PRIV, STATUS, STATUS_TEXTS: {} };
                if (request === '../model/problem') return { PROJECTION_CONTEST_DETAIL: ['docId', 'title'], get: async () => null };
                if (request === '../model/setting') return { langs: { 'cc.cc17': { display: 'C++17' } } };
                if (request === '../model/system') return { get: () => 20 };
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {
                                find: () => ({
                                    sort: () => ({
                                        skip: () => ({
                                            limit: () => ({
                                                toArray: async () => [rdoc],
                                            }),
                                        }),
                                    }),
                                }),
                            },
                        },
                    };
                }
                if (request === '../lib/set-practice') {
                    return { requirePracticePaper: async () => ({ key: 'fixed', pids: [1], points: { 1: { points: 100, rawMax: 100 } } }) };
                }
                if (request === '../lib/set-practice-submission') {
                    return { acceptPractice: async () => rid, acceptPracticePretest: async () => rid, readPracticeResult: async () => ({}) };
                }
                if (request === './paper') return { projectAndAbsolutizeStudentPdict: (p: unknown) => p };
                if (request === '../lib/problem-attachment') return { sendProblemAttachment: async () => undefined };
                if (request === '../lib/set-workspace') {
                    return { buildSetWorkspace: () => ({}), scoreWorkspaceProblems: async () => ({}) };
                }
                if (request === '../lib/set-workspace-response') return { setWorkspaceResponse: () => ({}) };
            }
            if (parent?.filename === subPath) {
                if (request === '../error') return errorModule;
                if (request === '../model/contest') return { get: async () => tdoc };
                if (request === '../model/contest-team-gate') {
                    return { withContestTeamReadBoundary: async (_d: string, _t: unknown, work: () => Promise<unknown>) => work() };
                }
                if (request === '../model/user') return { deleteUserCache: () => undefined };
                if (request === '../model/domain') return { default: {} };
                if (request === '../model/record') return { default: {} };
                if (request === '../model/setting') return { langs: {} };
                if (request === '../model/system') return { default: { get: () => 20 } };
                if (request === '../model/task') return { default: {} };
                if (request === '../model/document') return {};
                if (request === './set-practice') return { requirePracticePaper: async () => ({ key: 'fixed', pids: [1], points: { 1: 100 } }) };
                if (request === './set-participant-boundary') return { withSetParticipantBoundary: async () => undefined };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[setPracticeHandlerPath];
            delete require.cache[subPath];
            setPracticeMod = require(setPracticeHandlerPath);
            subMod = require(subPath);
        } finally {
            Module._load = originalLoad;
        }
    });

    beforeEach(() => {
        const now = Date.now();
        const formalEnd = new Date(now - 60_000);
        const futureEnd = new Date(now + 3_600_000);
        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        cfg.settings.late = {
            enabled: false,
            practice: true,
            history: [
                {
                    revision: 1,
                    until: formalEnd,
                    endAt: futureEnd,
                    terms: { enabled: true, onTimeAt: new Date(formalEnd.getTime() - 60_000), rules: { 1: 0.8 } },
                },
            ],
        };
        cfg.settings.feedback = {
            ...cfg.settings.feedback,
            code: { when: 'after_round', reveal: 'full', afterDeadline: 'same' },
            objective: { when: 'after_round', reveal: 'full' },
        };
        tdoc = {
            domainId: 'd',
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            allowPostContestView: true,
            allowPostContestSubmit: true,
            pids: [1],
            beginAt: new Date(now - 7_200_000),
            endAt: futureEnd,
            setConfig: cfg,
            setPoints: { 1: { points: 100, rawMax: 100 } },
        };
        rdoc = {
            _id: rid,
            domainId: 'd',
            pid: 1,
            uid: 7,
            status: STATUS.STATUS_ACCEPTED,
            lang: 'cc.cc17',
            score: 100,
            judgeAt: new Date(now - 10_000),
            time: 15,
            memory: 4096,
            testCases: [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 100 }],
            setPractice: { tid, paperKey: 'fixed', kind: 'programming', judged: true },
        };
    });

    it('shows time/memory in SetPracticeRecordsHandler and cases in practiceResult between formalSetEnd and tdoc.endAt', async () => {
        const handler = new (setPracticeMod.SetPracticeRecordsHandler as any)();
        await handler.get({}, tid, 'fixed');
        expect(handler.response.body.rdocs).to.have.length(1);
        expect(handler.response.body.rdocs[0].time).to.equal(15);
        expect(handler.response.body.rdocs[0].memory).to.equal(4096);

        const detail = subMod.practiceResult(tdoc, rdoc);
        expect(detail.cases).to.deep.equal([
            { id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 100 },
        ]);
    });

    after(() => {
        delete require.cache[setPracticeHandlerPath];
        delete require.cache[subPath];
    });
});
