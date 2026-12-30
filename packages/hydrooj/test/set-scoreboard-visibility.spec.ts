import { createDraftConfig, parseSetConfig, SET_EXPERIENCE_DEFAULTS, type SetScoreboard } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { Service } from 'cordis';
import { ValidationError } from '../src/error';

const RealDate = Date;
const logger = new Logger('set-scoreboard-visibility');

global.Hydro = {
    version: { node: process.version, hydrooj: 'test' },
    model: {} as unknown as typeof global.Hydro.model,
    script: {},
    module: new Proxy({} as Record<string, Record<string, unknown>>, {
        get(self, key: string) {
            self[key] ||= {};
            return self[key];
        },
    }) as unknown as typeof global.Hydro.module,
    ui: {} as unknown as typeof global.Hydro.ui,
    error: {} as unknown as typeof global.Hydro.error,
    Logger,
    logger,
    locales: {},
};

const { Context } = require('../src/context.ts') as typeof import('../src/context');

class FakeDb extends Service {
    constructor(ctx: ConstructorParameters<typeof Service>[0]) {
        super(ctx, 'db');
    }

    collection() {
        const cursor = {
            toArray: async () => [],
            sort() {
                return this;
            },
            limit() {
                return this;
            },
        };
        return {
            find: () => cursor,
            findOne: async () => null,
            countDocuments: async () => 0,
            updateOne: async () => ({}),
            createIndex: async () => '',
        };
    }
}

global.app = new Context();
const fakeDb = new FakeDb(global.app);
void fakeDb;

const contest = require('../src/model/contest.ts') as typeof import('../src/model/contest');

const beginAt = new RealDate('2026-11-10T08:00:00.000Z');
const endAt = new RealDate('2026-11-10T10:00:00.000Z');
const before = new RealDate('2026-11-10T07:59:59.000Z');
const during = new RealDate('2026-11-10T09:00:00.000Z');
const after = new RealDate('2026-11-10T10:00:01.000Z');

function withNow<T>(now: Date, run: () => T): T {
    // Date's construct signatures are overloads, so their parameter union cannot be spread.
    const DateFromArgs = RealDate as unknown as new (...values: unknown[]) => Date;
    class FrozenDate extends RealDate {
        constructor(...args: unknown[]) {
            const init: unknown[] = args.length === 0 ? [now.getTime()] : args;
            super(new DateFromArgs(...init).getTime());
        }

        static override now() {
            return now.getTime();
        }
    }
    global.Date = FrozenDate as unknown as DateConstructor;
    try {
        return run();
    } finally {
        global.Date = RealDate;
    }
}

function setDoc(scoreboard: SetScoreboard) {
    const draft = createDraftConfig('contest');
    return {
        rule: 'contest',
        beginAt,
        endAt,
        setConfig: parseSetConfig({
            ...draft,
            publication: 'published',
            settings: { ...draft.settings, scoreboard },
        }),
    };
}

function viewer(kind: 'student' | 'owner' | 'perm') {
    return {
        user: {
            own: () => kind === 'owner',
            hasPerm: () => kind === 'perm',
        },
    };
}

function visible(scoreboard: SetScoreboard, now: Date, kind: 'student' | 'owner' | 'perm' = 'student', allowPermOverride?: boolean) {
    return withNow(now, () => contest.canShowScoreboard.call(viewer(kind) as never, setDoc(scoreboard) as never, allowPermOverride));
}

describe('setConfig scoreboard visibility', () => {
    it('keeps an off scoreboard hidden from students and open for the hidden override', () => {
        expect(visible('off', before)).to.equal(false);
        expect(visible('off', during)).to.equal(false);
        expect(visible('off', endAt)).to.equal(false);
        expect(visible('off', after)).to.equal(false);
        expect(visible('off', during, 'owner')).to.equal(true);
        expect(visible('off', during, 'perm')).to.equal(true);
        expect(visible('off', during, 'owner', false)).to.equal(false);
        expect(visible('off', during, 'perm', false)).to.equal(false);
    });

    it('keeps a live scoreboard open after endAt', () => {
        expect(visible('live', before)).to.equal(false);
        expect(visible('live', beginAt)).to.equal(true);
        expect(visible('live', during)).to.equal(true);
        expect(visible('live', endAt)).to.equal(true);
        expect(visible('live', after)).to.equal(true);
        expect(visible('live', before, 'owner')).to.equal(true);
        expect(visible('live', after, 'perm')).to.equal(true);
        expect(visible('live', after, 'perm', false)).to.equal(true);
    });

    it('shows an after_end scoreboard only once endAt is reached, plus the hidden override', () => {
        expect(visible('after_end', before)).to.equal(false);
        expect(visible('after_end', beginAt)).to.equal(false);
        expect(visible('after_end', during)).to.equal(false);
        expect(visible('after_end', endAt)).to.equal(true);
        expect(visible('after_end', after)).to.equal(true);
        expect(visible('after_end', during, 'owner')).to.equal(true);
        expect(visible('after_end', before, 'perm', false)).to.equal(false);
    });

    it('shows a during_only scoreboard from beginAt until endAt, excluding the end instant', () => {
        expect(visible('during_only', before)).to.equal(false);
        expect(visible('during_only', beginAt)).to.equal(true);
        expect(visible('during_only', during)).to.equal(true);
        expect(visible('during_only', endAt)).to.equal(false);
        expect(visible('during_only', after)).to.equal(false);
        expect(visible('during_only', endAt, 'owner')).to.equal(true);
        expect(visible('during_only', after, 'perm', false)).to.equal(false);
    });

    it('rejects a missing scoreboard rule instead of reading RULES', () => {
        const tdoc = { rule: 'contest', beginAt, endAt };
        expect(() => contest.canShowScoreboard.call(viewer('student') as never, tdoc as never)).to.throw(ValidationError);
        try {
            contest.canShowScoreboard.call(viewer('student') as never, tdoc as never);
            expect.fail('missing rule should throw');
        } catch (error) {
            expect(error).to.be.instanceOf(ValidationError);
            expect((error as InstanceType<typeof ValidationError>).params).to.deep.equal(['rule']);
        }
    });

    it('keeps the legacy RULES path when setConfig is absent', () => {
        const tdoc = { rule: 'acm', beginAt, endAt };
        expect(withNow(before, () => contest.canShowScoreboard.call(viewer('student') as never, tdoc as never))).to.equal(false);
        expect(withNow(beginAt, () => contest.canShowScoreboard.call(viewer('student') as never, tdoc as never))).to.equal(false);
        expect(withNow(during, () => contest.canShowScoreboard.call(viewer('student') as never, tdoc as never))).to.equal(true);
        expect(withNow(after, () => contest.canShowScoreboard.call(viewer('student') as never, tdoc as never))).to.equal(true);
        expect(withNow(before, () => contest.canShowScoreboard.call(viewer('owner') as never, tdoc as never))).to.equal(true);
    });
});

describe('O-T06-02 / T06-B-3: view_grades + view_roster collaborator scoreboard & html/csv export', () => {
    it('unlocks full pool columns, unmasked scores, totals, displayName, and latch:false for view_grades + view_roster collaborator across getScoreboard and html/csv views', async () => {
        const Module = require('module');
        const { ObjectId } = require('mongodb');
        const { PERM, PRIV, STATUS } = require('../src/model/builtin');
        const teachCollaborator = require('../src/model/teach-collaborator') as typeof import('../src/model/teach-collaborator');

        const tid = new ObjectId();
        const domainId = 'system';
        const collabUid = 88;
        const studentUid = 7;

        const cfg = createDraftConfig('contest');
        cfg.publication = 'published';
        cfg.settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: false, allowRepeatAcrossRounds: false };
        cfg.settings.feedback.code = { when: 'after_deadline', reveal: 'none', afterDeadline: 'same' };
        cfg.settings.feedback.objective = { when: 'after_deadline', reveal: 'none' };
        cfg.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, hideTotalScore: true, showDisplayName: false };

        const tdoc = {
            _id: tid,
            domainId,
            docId: tid,
            docType: 30,
            owner: 10,
            title: 'Drawn Unreleased Exam',
            rule: 'contest',
            pids: [11, 12],
            beginAt: new Date('2026-11-10T08:00:00.000Z'),
            endAt: new Date('2026-11-10T10:00:00.000Z'),
            setConfig: cfg,
            setPoints: { 11: { rawMax: 100, points: 50 }, 12: { rawMax: 100, points: 50 } },
        } as any;

        const roundId = new ObjectId();
        const roundDoc = {
            _id: roundId,
            domainId,
            tid,
            participantKey: `u:${studentUid}`,
            roundNo: 1,
            state: 'closed',
            startedAt: tdoc.beginAt,
            closedAt: tdoc.endAt,
            paperPids: [11],
            total: 40,
            passed: false,
            detail: { 11: { pid: 11, score: 40, status: STATUS.STATUS_ACCEPTED } },
        };

        const latchArgs: Array<boolean | undefined> = [];
        const collabColl = {
            async findOne(filter: Record<string, unknown>) {
                if (filter.uid === collabUid && filter.active === true) {
                    return {
                        _id: new ObjectId(),
                        domainId,
                        docType: 30,
                        docId: tid,
                        uid: collabUid,
                        active: true,
                        preset: 'custom',
                        capabilities: ['view_set', 'view_grades', 'view_roster'],
                    };
                }
                return null;
            },
        };
        teachCollaborator.setTeachCollaboratorCollectionForTest(collabColl as never);

        const contestModelPath = require.resolve('../src/model/contest.ts');
        const contestHandlerPath = require.resolve('../src/handler/contest.ts');
        const examControlPath = require.resolve('../src/model/exam-control.ts');
        const originalLoad = Module._load;
        const prevModelCache = require.cache[contestModelPath];
        const prevHandlerCache = require.cache[contestHandlerPath];
        const prevExamControlCache = require.cache[examControlPath];

        const examControlStub = {
            async resolveContestAfterDeadlineState(_d: string, _id: unknown, _now: Date, _doc: unknown, opts?: { latch?: boolean }) {
                latchArgs.push(opts?.latch);
                return { open: true, bufferEndAt: tdoc.endAt, blockingCount: 0, latestBlockingDeadline: null };
            },
            async hasActiveExtendedRoundForUser() { return false; },
        };
        require.cache[examControlPath] = { id: examControlPath, filename: examControlPath, loaded: true, exports: examControlStub } as NodeModule;

        const views: Record<string, { display: (args: Record<string, unknown>) => Promise<void> }> = {};

        const modelStub = {
            problem: {
                PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'config'],
                getMulti(_d: string, query: { docId?: { $in?: number[] } }) {
                    const ids = query?.docId?.$in ?? [11, 12];
                    return {
                        sort() { return this; },
                        toArray: async () => ids.map((pid) => ({ docId: pid, title: `P${pid}`, problemKind: 'programming', config: { type: 'default', maxScore: 100 } })),
                    };
                },
                async getList(_d: string, pids: number[]) {
                    return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, title: `P${pid}`, problemKind: 'programming', config: { type: 'default', maxScore: 100 } }]));
                },
            },
            user: {
                async getListForRender(_d: string, uids: number[], extra: string[] = []) {
                    return Object.fromEntries(uids.map((uid) => [
                        uid,
                        {
                            _id: uid,
                            uname: `u${uid}`,
                            ...(extra.includes('displayName') ? { displayName: `Real Name ${uid}` } : {}),
                        },
                    ]));
                },
            },
            document: {
                TYPE_CONTEST: 30,
                get: async () => tdoc,
                getStatus: async () => null,
                getMultiStatus: () => ({
                    project() { return this; },
                    sort() { return this; },
                    toArray: async () => [{ uid: studentUid, attend: 1, unrank: false }],
                }),
            },
            setRound: {
                participantKey: (uid: number) => `u:${uid}`,
                async readSetScoreboardParticipants(_tdoc: unknown, keys: string[], options: { visibility?: (r: unknown, pid: number) => { score: boolean; verdict: boolean } }) {
                    const out = new Map<string, any>();
                    for (const key of keys) {
                        const cellVisible = options.visibility ? options.visibility(roundDoc, 11) : { score: true, verdict: true };
                        out.set(key, {
                            setRoundId: roundId,
                            paperPids: [11],
                            score: cellVisible.score ? 40 : 0,
                            accept: cellVisible.verdict ? 1 : 0,
                            time: 60,
                            detail: cellVisible.score ? { 11: { score: 40 } } : {},
                            problemStats: new Map([[11, cellVisible.verdict ? { nAccept: 1, nSubmit: 1 } : 'hidden']]),
                        });
                    }
                    return out;
                },
                async scoringRoundPapers() { return [roundDoc]; },
                createParticipantScoreReader: () => async () => ({ setRoundId: roundId }),
            },
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === contestModelPath) {
                if (request === '../context') return { Context: class {} };
                if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
                if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined } };
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: () => new Proxy({}, { get: () => async () => undefined }),
                            ranked: async (docs: unknown[]) => docs.map((d, idx) => [idx + 1, d]),
                        },
                    };
                }
                if (request === './builtin') return { PERM, PRIV, STATUS, STATUS_SHORT_TEXTS: {} };
                if (request === './document') return modelStub.document;
                if (request === './problem') return { __esModule: true, default: modelStub.problem, ProblemModel: modelStub.problem };
                if (request === './user') return { __esModule: true, default: modelStub.user, User: class {} };
                if (request === './set-round') return modelStub.setRound;
                if (request === './exam-control') return examControlStub;
                if (request === './contest-team') return {};
                if (request === './contest-team-status') return {};
                if (request === './oplog' || request === './message' || request === './record') return { __esModule: true, default: {} };
            }
            if (parent?.filename === contestHandlerPath) {
                if (request === '../context') return { Context: class {}, Service: class {} };
                if (request === '../service/server') {
                    return {
                        Handler: class {},
                        param: () => () => undefined,
                        post: () => () => undefined,
                        Type: class {},
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/builtin') return { PERM, PRIV, STATUS };
                if (request === '../model/contest') return require(contestModelPath);
                if (request === '../model/problem') return { __esModule: true, default: modelStub.problem };
                if (request === '../model/user') return { __esModule: true, default: modelStub.user };
                if (request === '../model/system') return { __esModule: true, default: { get: () => 'https://oj.test' } };
                if (request === '../model/contest-team') return { countActiveTeams: async () => 0 };
                if (request === '../model/exam-control') return examControlStub;
                if (request === './homework') {
                    return {
                        concealHomeworkObjectiveFromStudent: (doc: { rule?: string }, isStaff: boolean) => doc.rule === 'homework' && !isStaff,
                        loadHomeworkProblemKinds: async (_d: string, pids: number[]) => new Map(pids.map((p) => [p, 'single'])),
                        maskHomeworkObjectiveScoreboard: (rows: unknown[][]) => rows.map((row, idx) => idx === 0 ? row : row.map((c: any) => c.type === 'record' ? { ...c, value: '' } : c)),
                    };
                }
                if (request.startsWith('../model/')) return new Proxy({}, { get: () => async () => undefined });
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[contestModelPath];
            delete require.cache[contestHandlerPath];
            const loadedContestModel = require(contestModelPath) as typeof import('../src/model/contest');
            const loadedContestHandler = require(contestHandlerPath) as typeof import('../src/handler/contest');

            await loadedContestHandler.apply({
                Route: () => undefined,
                worker: { addHandler: () => undefined },
                plugin: () => undefined,
                inject: async (_deps: string[], cb: (arg: { Route: () => void; scoreboard: unknown }) => Promise<void> | void) => {
                    await cb({
                        Route: () => undefined,
                        scoreboard: {
                            addView(id: string, _name: string, _args: unknown, opts: { display: (args: Record<string, unknown>) => Promise<void> }) {
                                views[id] = opts;
                            },
                        },
                    });
                },
            } as never);

            const collabUser = {
                _id: collabUid,
                hasPerm: () => false,
                hasPriv: () => false,
                own: () => false,
            };
            const handlerContext = {
                user: collabUser,
                tdoc,
                translate: (text: string) => text,
                url: (name: string) => `/${name}`,
                limitRate: async () => undefined,
                response: { body: {} as Record<string, unknown>, type: '' },
                binary(data: string | Buffer, filename: string) {
                    this.response.body = { data: String(data), filename };
                },
            };

            const [visibleTdoc, rows, udict] = await loadedContestModel.getScoreboard.call(handlerContext as never, domainId, tid, {
                isExport: false,
                showDisplayName: true,
            });
            expect(visibleTdoc.pids).to.deep.equal([11, 12]);
            expect(udict[studentUid]?.displayName).to.equal(`Real Name ${studentUid}`);
            const totalCell = rows[1].find((c) => c.type === 'total_score');
            expect(totalCell?.value).to.not.equal('-');
            expect(totalCell?.score).to.equal(40);
            expect(latchArgs.every((v) => v === false)).to.equal(true);

            // Verify html & csv views resolve teachAccess for displayName and unmasked scores
            await views.html.display.call(handlerContext as never, { tdoc });
            expect(String(handlerContext.response.body.data)).to.include(`Real Name ${studentUid}`);
            expect(String(handlerContext.response.body.data)).to.include('40');

            await views.csv.display.call(handlerContext as never, { tdoc });
            expect(String(handlerContext.response.body.data)).to.include(`Real Name ${studentUid}`);
            expect(String(handlerContext.response.body.data)).to.include('40');
        } finally {
            Module._load = originalLoad;
            teachCollaborator.setTeachCollaboratorCollectionForTest(null);
            if (prevModelCache) require.cache[contestModelPath] = prevModelCache;
            else delete require.cache[contestModelPath];
            if (prevHandlerCache) require.cache[contestHandlerPath] = prevHandlerCache;
            else delete require.cache[contestHandlerPath];
            if (prevExamControlCache) require.cache[examControlPath] = prevExamControlCache;
            else delete require.cache[examControlPath];
        }
    });
});
