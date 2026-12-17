import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import type { RoundDoc } from '../src/model/set-round';

function clone<T>(value: T): T {
    if (value instanceof Date) return new Date(value) as T;
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (Array.isArray(value)) return value.map(clone) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T;
    return value;
}

function same(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
    if (left instanceof Date && right instanceof Date) return +left === +right;
    return left === right;
}

function matches(doc: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            return Object.entries(expected).every(([op, value]) => {
                if (op === '$lte') return +doc[key] <= +(value as Date);
                if (op === '$in') return (value as unknown[]).some((item) => same(item, doc[key]));
                throw new Error(`unexpected filter ${op}`);
            });
        }
        return same(doc[key], expected);
    });
}

class FakeCollection {
    docs: Document[] = [];
    findCalls: Document[] = [];
    findOneCalls: Document[] = [];

    find(filter: Document) {
        this.findCalls.push(clone(filter));
        let sortSpec: Document = {};
        const cursor = {
            sort(value: Document) {
                sortSpec = value;
                return cursor;
            },
            toArray: async () =>
                this.docs
                    .filter((doc) => matches(doc, filter))
                    .map(clone)
                    .sort((left, right) => {
                        for (const [key, dir] of Object.entries(sortSpec)) {
                            const delta = (+left[key] - +right[key]) * dir;
                            if (delta) return delta;
                        }
                        return 0;
                    }),
        };
        return cursor;
    }

    async findOne(filter: Document) {
        this.findOneCalls.push(clone(filter));
        const doc = this.docs.find((item) => matches(item, filter));
        return doc ? clone(doc) : null;
    }

    async insertOne(doc: Document) {
        this.docs.push(clone(doc));
        return { insertedId: doc._id ?? new ObjectId() };
    }

    async updateOne(filter: Document, update: Document) {
        const doc = this.docs.find((item) => matches(item, filter));
        if (!doc) return { matchedCount: 0 };
        Object.assign(doc, clone(update.$set));
        for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
        return { matchedCount: 1 };
    }

    reset() {
        this.docs = [];
        this.findCalls = [];
        this.findOneCalls = [];
    }

    resetCounts() {
        this.findCalls = [];
        this.findOneCalls = [];
    }
}

const collections = new Map<string, FakeCollection>();
const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, new FakeCollection());
    return collections.get(name)!;
};

const domainId = 'batch-scoreboard-domain';
const tid = new ObjectId();
const baseTime = new Date('2026-10-01T10:00:00.000Z');
let config = createDraftConfig('homework');
let contestDoc: Document;
const problems = new Map<number, Document>();
let problemListCalls = 0;

const originalCache = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
    const id = require.resolve(path);
    originalCache.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}

const setRoundPath = require.resolve('../src/model/set-round.ts');
originalCache.set(setRoundPath, require.cache[setRoundPath]);
delete require.cache[setRoundPath];

stub('../src/service/db.ts', { __esModule: true, default: { collection: coll } });
stub('../src/model/contest.ts', {
    get: async () => clone(contestDoc),
    persistSetParticipantStatus: async () => undefined,
});
stub('../src/model/contest-participation.ts', {
    getParticipationMode: (doc: { participationMode?: string }) => (doc?.participationMode === 'team' ? 'team' : 'individual'),
    isTeamBatchFinalizationPending: () => false,
    normalizeParticipationConfig: (doc: unknown) => doc,
    planParticipationModeTransition: () => ({}),
    teamModeClearConfirmation: () => '',
    teamScoringFilter: () => ({}),
    usesAcmScoring: () => true,
});
stub('../src/model/problem.ts', {
    __esModule: true,
    default: {
        getList: async (_domain: string, pids: number[]) => {
            problemListCalls += 1;
            return Object.fromEntries(
                pids.map((pid) => {
                    const pdoc = problems.get(pid)!;
                    const stored = pdoc.config && typeof pdoc.config === 'object' ? pdoc.config : {};
                    const maxScore = stored.answers?.main?.[1] ?? 100;
                    return [pid, { ...clone(pdoc), docId: pid, config: { ...stored, maxScore } }];
                }),
            );
        },
        getMulti: (_domain: string, query: { docId: { $in: number[] } }) => ({
            toArray: async () => query.docId.$in.filter((pid) => problems.has(pid)).map((pid) => ({ ...clone(problems.get(pid)), docId: pid })),
        }),
    },
});
stub('../src/model/record.ts', {
    __esModule: true,
    default: {
        coll: coll('record'),
    },
});

const model = require(setRoundPath) as typeof import('../src/model/set-round');

after(() => {
    for (const [id, previous] of originalCache) {
        if (previous) require.cache[id] = previous;
        else delete require.cache[id];
    }
});

function ridAt(time: Date) {
    return ObjectId.createFromTime(Math.floor(time.getTime() / 1000));
}

function addRound(
    participantKey: string,
    roundNo: number,
    state: 'open' | 'closed',
    overrides: Partial<RoundDoc> = {},
): RoundDoc {
    const doc: RoundDoc = {
        _id: new ObjectId(),
        domainId,
        tid,
        participantKey,
        roundNo,
        state,
        startedAt: new Date(+baseTime + (roundNo - 1) * 600_000),
        closedAt: state === 'closed' ? new Date(+baseTime + (roundNo - 1) * 600_000 + 300_000) : null,
        paperPids: [1, 2, 3, 4],
        total: 0,
        passed: false,
        detail: {},
        scoreRevision: config.revision,
        ...overrides,
    };
    coll('contest.rounds').docs.push(doc);
    return doc;
}

describe('PERF-007 readSetScoreboardParticipants batching & parity', () => {
    beforeEach(() => {
        for (const c of collections.values()) c.reset();
        config = createDraftConfig('homework');
        config.publication = 'published';
        config.settings.retake.extra = 3;
        config.settings.earlyHandIn = true;
        config.settings.personalLimit.hours = 1;
        contestDoc = {
            domainId,
            docId: tid,
            beginAt: new Date(+baseTime - 60_000),
            endAt: new Date(+baseTime + 7_200_000),
            pids: [1, 2, 3, 4],
            setConfig: config,
            score: { 1: 40, 2: 60, 3: 50, 4: 50 },
            setPoints: {
                1: { points: 40, rawMax: 100 },
                2: { points: 60, rawMax: 100 },
                3: { points: 50, rawMax: 100 },
                4: { points: 50, rawMax: 100, excluded: true },
            },
        };
        problems.clear();
        problemListCalls = 0;
        problems.set(1, { problemKind: 'single', config: { type: 'objective', answers: { main: ['A', 100, { kind: 'single' }] } } });
        problems.set(2, { problemKind: 'programming', config: {} });
        problems.set(3, { problemKind: 'subjective', config: { type: 'objective', answers: { main: ['', 100, { kind: 'subjective' }] } } });
        problems.set(4, { problemKind: 'single', config: { type: 'objective', answers: { main: ['B', 100, { kind: 'single' }] } } });
    });

    it('matches createParticipantScoreReader across records, version>1 history, manual grades, cutoffs, visibility, deadline projection, empty and legacy locked rounds in <=6 DB queries', async () => {
        // Participant 1: 2 rounds — v>1 objective answer history, programming attempts, subjective manual grade
        const u1r1 = addRound('u:1', 1, 'closed', { issuedWithPaperPoints: true });
        const u1r2 = addRound('u:1', 2, 'open', {
            issuedWithPaperPoints: true,
            startedAt: new Date(+baseTime + 600_000),
            closedAt: null,
        });
        const subjRid = ridAt(new Date(+baseTime + 120_000));
        coll('contest.answers').docs.push(
            { domainId, roundId: u1r1._id, pid: 1, version: 2, rawScore: 0, status: STATUS.STATUS_WRONG_ANSWER, acceptedAt: new Date(+baseTime + 200_000) },
            { domainId, roundId: u1r1._id, pid: 3, version: 1, rawScore: 0, status: STATUS.STATUS_WAITING, rid: subjRid.toHexString(), acceptedAt: new Date(+baseTime + 120_000) },
            { domainId, roundId: u1r2._id, pid: 1, version: 1, rawScore: 100, status: STATUS.STATUS_ACCEPTED, acceptedAt: new Date(+baseTime + 650_000) },
        );
        coll('contest.answerOperations').docs.push(
            {
                domainId, tid, roundId: u1r1._id, participantKey: 'u:1', state: 'complete',
                acceptedAt: new Date(+baseTime + 100_000),
                planned: { changed: [{ pid: 1, version: 1, rawScore: 100, status: STATUS.STATUS_ACCEPTED, acceptedAt: new Date(+baseTime + 100_000) }] },
            },
            {
                domainId, tid, roundId: u1r1._id, participantKey: 'u:1', state: 'complete',
                acceptedAt: new Date(+baseTime + 200_000),
                planned: { changed: [{ pid: 1, version: 2, rawScore: 0, status: STATUS.STATUS_WRONG_ANSWER, acceptedAt: new Date(+baseTime + 200_000) }] },
            },
        );
        coll('record').docs.push(
            { _id: ridAt(new Date(+baseTime + 90_000)), domainId, setRoundId: u1r1._id, pid: 2, status: STATUS.STATUS_WRONG_ANSWER, score: 50, judgeAt: new Date(+baseTime + 95_000), setAcceptedAt: new Date(+baseTime + 90_000) },
            { _id: ridAt(new Date(+baseTime + 250_000)), domainId, setRoundId: u1r1._id, pid: 2, status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: new Date(+baseTime + 255_000), setAcceptedAt: new Date(+baseTime + 250_000) },
            { _id: subjRid, domainId, setRoundId: u1r1._id, pid: 3, status: STATUS.STATUS_MANUAL_GRADED, score: 80, judgeAt: new Date(+baseTime + 260_000), setAcceptedAt: new Date(+baseTime + 120_000), setAnswerVersion: 1 },
        );

        // Participant 2: locked legacy individual round with sourceStatusId journal + incomplete second locked round
        const legacyStatusId = new ObjectId();
        const legacyRid = ridAt(new Date(+baseTime + 30_000));
        coll('document.status').docs.push({
            _id: legacyStatusId,
            domainId,
            docId: tid,
            journal: [
                { pid: 1, rid: legacyRid, status: STATUS.STATUS_ACCEPTED },
                { pid: 2, rid: ridAt(new Date(+baseTime + 45_000)), status: STATUS.STATUS_WRONG_ANSWER },
            ],
        });
        addRound('u:2', 1, 'closed', {
            paperPids: [1, 2],
            total: 40,
            detail: { 1: { pid: 1, score: 40, status: STATUS.STATUS_ACCEPTED, rid: legacyRid, acceptedAt: new Date(+baseTime + 30_000) } },
            legacy: { sourceRule: 'exam', sourceStatusId: legacyStatusId, missingRounds: 0, incompleteHistory: false, scoreLocked: true },
        });

        // Team participant: locked legacy team round with contest.teamStatuses journal
        const teamId = new ObjectId();
        const teamKey = model.participantKey(99, teamId);
        const teamStatusId = new ObjectId();
        const teamRid = ridAt(new Date(+baseTime + 60_000));
        coll('contest.teamStatuses').docs.push({
            _id: teamStatusId,
            domainId,
            contestId: tid,
            journal: [{ pid: 2, rid: teamRid, status: STATUS.STATUS_ACCEPTED }],
        });
        addRound(teamKey, 1, 'closed', {
            paperPids: [2],
            total: 60,
            detail: { 2: { pid: 2, score: 60, status: STATUS.STATUS_ACCEPTED, rid: teamRid, acceptedAt: new Date(+baseTime + 60_000) } },
            legacy: { sourceRule: 'acm', sourceStatusId: teamStatusId, missingRounds: 0, incompleteHistory: false, scoreLocked: true },
        });

        // Participant 3: open round past personal deadline (must project closed without mutating stored doc)
        const u3Open = addRound('u:3', 1, 'open', {
            startedAt: new Date(+baseTime - 7_200_000),
            closedAt: null,
        });
        coll('contest.answers').docs.push({
            domainId, roundId: u3Open._id, pid: 1, version: 1, rawScore: 100, status: STATUS.STATUS_ACCEPTED, acceptedAt: new Date(+baseTime - 7_000_000),
        });

        // Scale out to 25 total participants to prove query count stays O(1), not O(N)
        const extraKeys: string[] = [];
        for (let uid = 10; uid < 30; uid += 1) {
            const key = `u:${uid}`;
            extraKeys.push(key);
            const r = addRound(key, 1, 'closed', { issuedWithPaperPoints: true });
            coll('record').docs.push({
                _id: ridAt(new Date(+baseTime + 10_000 + uid * 1000)),
                domainId,
                setRoundId: r._id,
                pid: 2,
                status: uid % 2 === 0 ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
                score: uid % 2 === 0 ? 100 : 25,
                judgeAt: new Date(+baseTime + 15_000 + uid * 1000),
                setAcceptedAt: new Date(+baseTime + 10_000 + uid * 1000),
            });
        }

        // Participant 4 has zero rounds (empty fallback) + duplicate u:1 key in input
        const keys = ['u:1', 'u:2', teamKey, 'u:3', 'u:4', 'u:1', ...extraKeys];

        // 1) Live view parity + query budget check
        for (const c of collections.values()) c.resetCounts();
        problemListCalls = 0;

        const batchLive = await model.readSetScoreboardParticipants(contestDoc as any, keys);
        assert.equal(coll('contest.rounds').findCalls.length, 1);
        assert.equal(problemListCalls, 1);
        assert.equal(coll('record').findCalls.length, 1);
        assert.equal(coll('contest.answers').findCalls.length, 1);
        assert.equal(coll('contest.answerOperations').findCalls.length, 1);
        assert.equal(coll('document.status').findCalls.length, 1);
        assert.equal(coll('contest.teamStatuses').findCalls.length, 1);
        assert.equal(coll('document.status').findOneCalls.length, 0);
        assert.equal(coll('contest.teamStatuses').findOneCalls.length, 0);
        assert.equal(u3Open.state, 'open', 'stored round must not be mutated in place');
        assert.equal(u3Open.closedAt, null);

        const singleReader = model.createParticipantScoreReader(contestDoc as any);
        for (const key of new Set(keys)) {
            const expected = key.startsWith('t:')
                ? await singleReader(99, teamId)
                : await singleReader(Number(key.slice(2)));
            assert.deepEqual(batchLive.get(key), expected, `live parity mismatch for ${key}`);
        }
        assert.equal(batchLive.get('u:4')?.score, 0);
        assert.equal(batchLive.get('u:4')?.setRoundId, null);

        // 2) Frozen cutoff + visibility callback parity
        const cutoff = new Date(+baseTime + 150_000);
        const options = {
            cutoff,
            visibility: (_round: RoundDoc, pid: number) => ({ score: pid !== 3, verdict: pid !== 3 }),
        };
        for (const c of collections.values()) c.resetCounts();
        problemListCalls = 0;

        const batchFrozen = await model.readSetScoreboardParticipants(contestDoc as any, keys, options);
        assert.equal(coll('contest.rounds').findCalls.length, 1);
        assert.equal(problemListCalls, 1);
        assert.equal(coll('record').findCalls.length, 1);
        assert.equal(coll('contest.answers').findCalls.length, 1);
        assert.equal(coll('contest.answerOperations').findCalls.length, 1);

        const frozenReader = model.createParticipantScoreReader(contestDoc as any, options);
        for (const key of new Set(keys)) {
            const expected = key.startsWith('t:')
                ? await frozenReader(99, teamId)
                : await frozenReader(Number(key.slice(2)));
            assert.deepEqual(batchFrozen.get(key), expected, `frozen+visibility parity mismatch for ${key}`);
        }
    });

    it('uses 0 queries for empty participants and 4 queries in the common case without history or legacy rounds', async () => {
        const emptyResult = await model.readSetScoreboardParticipants(contestDoc as any, []);
        assert.equal(emptyResult.size, 0);
        assert.equal(coll('contest.rounds').findCalls.length, 0);
        assert.equal(problemListCalls, 0);

        const noRounds = await model.readSetScoreboardParticipants(contestDoc as any, ['u:100', 'u:101']);
        assert.equal(noRounds.size, 2);
        assert.equal(noRounds.get('u:100')?.score, 0);
        assert.equal(coll('contest.rounds').findCalls.length, 1);
        assert.equal(problemListCalls, 0);

        // Common case: 10 participants, version-1 answers + programming records, no legacy/history
        const keys: string[] = [];
        for (let uid = 1; uid <= 10; uid += 1) {
            const key = `u:${uid}`;
            keys.push(key);
            const r = addRound(key, 1, 'closed', { issuedWithPaperPoints: true });
            coll('contest.answers').docs.push({
                domainId, roundId: r._id, pid: 1, version: 1, rawScore: 100, status: STATUS.STATUS_ACCEPTED, acceptedAt: baseTime,
            });
            coll('record').docs.push({
                _id: ridAt(new Date(+baseTime + uid * 1000)),
                domainId,
                setRoundId: r._id,
                pid: 2,
                status: STATUS.STATUS_ACCEPTED,
                score: 100,
                judgeAt: baseTime,
                setAcceptedAt: baseTime,
            });
        }
        for (const c of collections.values()) c.resetCounts();
        problemListCalls = 0;

        const batch = await model.readSetScoreboardParticipants(contestDoc as any, keys);
        assert.equal(batch.size, 10);
        assert.equal(batch.get('u:1')?.score, 100);
        assert.equal(coll('contest.rounds').findCalls.length, 1);
        assert.equal(problemListCalls, 1);
        assert.equal(coll('record').findCalls.length, 1);
        assert.equal(coll('contest.answers').findCalls.length, 1);
        assert.equal(coll('contest.answerOperations').findCalls.length, 0);
        assert.equal(coll('document.status').findCalls.length, 0);
        assert.equal(coll('contest.teamStatuses').findCalls.length, 0);
    });
});

describe('PERF-006 & PERF-007 contest.ts updateStatus single-read, concurrent read boundary, batched scoreboard, and task index', () => {
    it('loads contest.updateStatus (non-team setConfig) with one RecordModel.get, concurrent per-user execution, and batches getScoreboard', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const contestPath = require.resolve('../src/model/contest.ts');
        const realGate = require('../src/model/contest-team-gate.ts') as typeof import('../src/model/contest-team-gate');
        const realParticipantBoundary = require('../src/lib/set-participant-boundary.ts') as typeof import('../src/lib/set-participant-boundary');

        const contestId = new ObjectId();
        const cfg = createDraftConfig('homework');
        cfg.publication = 'published';
        const storedTdoc: Document = {
            domainId,
            docId: contestId,
            rule: 'homework',
            beginAt: new Date(+baseTime - 60_000),
            endAt: new Date(+baseTime + 3_600_000),
            pids: [1],
            setConfig: cfg,
            score: { 1: 100 },
        };
        const recordsById = new Map<string, Document>();
        const recordGets: string[] = [];
        let activeUpdates = 0;
        let maxConcurrentUpdates = 0;
        let releaseFirstUpdate!: () => void;
        const firstUpdateGate = new Promise<void>((resolve) => { releaseFirstUpdate = resolve; });
        let firstEntered!: () => void;
        const firstEnteredPromise = new Promise<void>((resolve) => { firstEntered = resolve; });

        const batchCalls: string[][] = [];
        const statusDocs: Document[] = [
            { docId: contestId, uid: 1, attend: 1, unrank: false },
            { docId: contestId, uid: 2, attend: 1, unrank: false },
        ];
        const teamDocs: Document[] = [
            { domainId, contestId, teamId: new ObjectId(), name: 'Alpha', captainUid: 1, memberUids: [1, 2], active: true, unrank: false },
            { domainId, contestId, teamId: new ObjectId(), name: 'Beta', captainUid: 3, memberUids: [3], active: true, unrank: false },
        ];

        const setRoundMock = {
            participantKey: (uid: number, teamId?: ObjectId | null) => (teamId ? `t:${teamId.toHexString()}` : `u:${uid}`),
            acknowledgeParticipantStatus: async () => undefined,
            projectParticipantStatus: async (_d: string, _t: ObjectId, uid: number, _team: unknown, roundId: ObjectId) => {
                activeUpdates += 1;
                maxConcurrentUpdates = Math.max(maxConcurrentUpdates, activeUpdates);
                if (uid === 1) {
                    firstEntered();
                    await firstUpdateGate;
                }
                activeUpdates -= 1;
                return {
                    score: 100, accept: 1, time: 0, detail: {}, display: {},
                    setRoundId: roundId, setRoundNo: 1, setRoundClosedAt: null, setScoreRevision: 1, setJudgePending: false,
                };
            },
            createParticipantScoreReader: () => {
                throw new Error('scoreboard must use readSetScoreboardParticipants, not per-participant reader');
            },
            readSetScoreboardParticipants: async (tdocArg: Document, keys: readonly string[]) => {
                batchCalls.push([...keys]);
                const acm = tdocArg.setConfig?.settings?.codePolicy === 'acm';
                return new Map(keys.map((key) => [key, {
                    score: acm ? 1 : 100, accept: 1, time: 10,
                    detail: { 1: { pid: 1, score: acm ? 1 : 100, status: STATUS.STATUS_ACCEPTED, real: 10, penalty: 0 } },
                    display: {}, setRoundId: new ObjectId(), setRoundNo: 1, setRoundClosedAt: null, setScoreRevision: 1,
                    setJudgePending: false, problemStats: new Map([[1, { nAccept: 1, nSubmit: 1 }]]),
                }]));
            },
        };

        const prevHydro = (global as any).Hydro;
        const prevSetRoundCache = require.cache[setRoundPath];
        (global as any).Hydro = { model: {} };
        require.cache[setRoundPath] = { id: setRoundPath, filename: setRoundPath, loaded: true, exports: setRoundMock } as NodeModule;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === contestPath) {
                if (request === './contest-team-gate') return realGate;
                if (request === './contest-participation') {
                    return {
                        getParticipationMode: (doc: { participationMode?: string }) => (doc.participationMode === 'team' ? 'team' : 'individual'),
                        isTeamBatchFinalizationPending: () => false,
                        normalizeParticipationConfig: (doc: unknown) => doc,
                        planParticipationModeTransition: () => ({}),
                        teamModeClearConfirmation: () => '',
                        teamScoringFilter: () => ({}),
                        usesAcmScoring: () => true,
                    };
                }
                if (request === '../lib/set-participant-boundary') return realParticipantBoundary;
                if (request === './set-round') return setRoundMock;
                if (request === './record') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {},
                            get: async (_d: string, rid: ObjectId) => {
                                recordGets.push(rid.toHexString());
                                return recordsById.get(rid.toHexString()) ?? null;
                            },
                        },
                    };
                }
                if (request === './document') {
                    return {
                        TYPE_CONTEST: 30,
                        get: async () => storedTdoc,
                        revPushStatus: async (_d: string, _t: number, _tid: ObjectId, uid: number, _field: string, entry: Document) => ({ uid, journal: [entry] }),
                        setStatus: async (_d: string, _t: number, _tid: ObjectId, uid: number, set: Document) => ({ uid, ...set }),
                        getMultiStatus: () => ({
                            project() { return this; },
                            sort() { return this; },
                            toArray: async () => statusDocs,
                        }),
                    };
                }
                if (request === './contest-team-status') {
                    return {
                        getMulti: () => ({ toArray: async () => [] }),
                    };
                }
                if (request === './problem') {
                    const p = {
                        PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'config'],
                        getList: async () => ({ 1: { docId: 1, title: 'P1', config: { maxScore: 100 } } }),
                        getMulti: () => ({ toArray: async () => [{ docId: 1, problemKind: 'programming', config: {} }] }),
                    };
                    return { __esModule: true, default: p, ProblemModel: p };
                }
                if (request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            getListForRender: async (_d: string, uids: number[]) => Object.fromEntries(uids.map((uid) => [uid, { uname: `u${uid}` }])),
                        },
                        User: class {},
                    };
                }
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => ({
                                find: () => ({
                                    toArray: async () => (name === 'contest.teams' ? teamDocs : []),
                                }),
                            }),
                        },
                    };
                }
                if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => {}, on: () => {} }, parallelAllSettled: async () => {} };
                if (request === '../service/student-directory') return { studentDirectory: {} };
                if (request === './message' || request === './oplog') return { __esModule: true, default: {} };
                if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let contestModel: typeof import('../src/model/contest');
        try {
            delete require.cache[contestPath];
            contestModel = require(contestPath);
        } finally {
            Module._load = originalLoad;
        }

        try {
            const round1 = new ObjectId();
            const round2 = new ObjectId();
            const rid1 = new ObjectId();
            const rid2 = new ObjectId();
            const badTeamRid = new ObjectId();
            recordsById.set(rid1.toHexString(), { _id: rid1, domainId, contest: contestId, uid: 1, pid: 1, setRoundId: round1, status: STATUS.STATUS_ACCEPTED, score: 100 });
            recordsById.set(rid2.toHexString(), { _id: rid2, domainId, contest: contestId, uid: 2, pid: 1, setRoundId: round2, status: STATUS.STATUS_ACCEPTED, score: 100 });
            recordsById.set(badTeamRid.toHexString(), { _id: badTeamRid, domainId, contest: contestId, uid: 1, pid: 1, setRoundId: round1, contestTeamId: new ObjectId(), status: STATUS.STATUS_ACCEPTED, score: 100 });

            // Concurrent updateStatus for two different participants must overlap (read boundary) and read each record exactly once.
            const p1 = contestModel.updateStatus(domainId, contestId, 1, rid1, 1);
            await firstEnteredPromise;
            const p2 = contestModel.updateStatus(domainId, contestId, 2, rid2, 1);
            await p2;
            releaseFirstUpdate();
            await p1;

            assert.equal(maxConcurrentUpdates, 2, 'non-team updateStatus must allow concurrent per-participant execution under read boundary');
            assert.deepEqual(recordGets, [rid1.toHexString(), rid2.toHexString()], 'non-team setConfig updateStatus must call RecordModel.get once per update');

            // Mismatched / team-tagged records must fail closed with exact ValidationError field.
            await assert.rejects(contestModel.updateStatus(domainId, contestId, 1, badTeamRid, 1), { name: 'ValidationError' });
            await assert.rejects(contestModel.updateStatus(domainId, contestId, 999, rid1, 1), { name: 'ValidationError' });

            // Individual setConfig getScoreboard calls readSetScoreboardParticipants once for all participants.
            const handler = { user: { _id: 1, own: () => true, hasPerm: () => true, hasPriv: () => true }, translate: (s: string) => s };
            await contestModel.getScoreboard.call(handler as any, domainId, contestId, { isExport: false, showDisplayName: false });
            assert.deepEqual(batchCalls, [['u:1', 'u:2']]);

            // Team setConfig getScoreboard also calls readSetScoreboardParticipants once for all teams.
            storedTdoc.participationMode = 'team';
            storedTdoc.setConfig = { ...cfg, purpose: 'contest', settings: { ...cfg.settings, codePolicy: 'acm' } };
            await contestModel.getScoreboard.call(handler as any, domainId, contestId, { isExport: false, showDisplayName: false });
            assert.equal(batchCalls.length, 2);
            assert.deepEqual(batchCalls[1], teamDocs.map((t) => `t:${t.teamId.toHexString()}`));
        } finally {
            delete require.cache[contestPath];
            if (prevSetRoundCache) require.cache[setRoundPath] = prevSetRoundCache;
            else delete require.cache[setRoundPath];
            (global as any).Hydro = prevHydro;
        }
    });

    it('registers taskDomainRid index in model/task.ts', () => {
        const fs = require('node:fs');
        const path = require('node:path');
        const source = fs.readFileSync(path.resolve(__dirname, '../src/model/task.ts'), 'utf8');
        assert.match(source, /name:\s*'taskDomainRid',\s*key:\s*\{\s*domainId:\s*1,\s*rid:\s*1\s*\}/);
    });
});
