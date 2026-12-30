import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import {
    createDraftConfig,
    isStudentBrowserUnlocked,
    PERM,
    PRIV,
    SET_DEFAULT_PERMISSIONS,
    STATUS,
} from '@hydrooj/common';
import type { RecordDoc, Tdoc } from '../src/interface';
import { withContestEditBoundary } from '../src/lib/contest-edit-boundary';
import { withStudentDirectory } from '../src/service/student-directory';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';

function clone<T>(value: T): T {
    if (value instanceof Date) return new Date(value) as T;
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (Array.isArray(value)) return value.map(clone) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T;
    }
    return value;
}

function same(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
    if (left instanceof Date && right instanceof Date) return +left === +right;
    return left === right;
}

function getField(doc: Document, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    let current: unknown = doc;
    for (const part of key.split('.')) {
        if (current == null || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[part];
    }
    return current;
}

function matches(doc: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') return (expected as Document[]).some((clause) => matches(doc, clause));
        const actual = getField(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            return Object.entries(expected).every(([op, val]) => {
                if (op === '$lte') return +(actual as Date) <= +(val as Date);
                if (op === '$lt') return +(actual as Date) < +(val as Date);
                if (op === '$gte') return +(actual as Date) >= +(val as Date);
                if (op === '$gt') return +(actual as Date) > +(val as Date);
                if (op === '$in') return (val as unknown[]).some((item) => same(item, actual));
                if (op === '$nin') return !(val as unknown[]).some((item) => same(item, actual));
                if (op === '$ne') return !same(actual, val);
                if (op === '$exists') return val ? actual !== undefined : actual === undefined;
                throw new Error(`unexpected filter operator ${op}`);
            });
        }
        return same(actual, expected);
    });
}

class MemoryCollection {
    docs: Document[] = [];

    find(filter: Document = {}) {
        let sortSpec: Document = {};
        let limitCount: number | null = null;
        const cursor = {
            sort(spec: Document) { sortSpec = spec; return cursor; },
            limit(n: number) { limitCount = n; return cursor; },
            project() { return cursor; },
            toArray: async () => {
                let rows = this.docs.filter((d) => matches(d, filter)).map(clone);
                const entries = Object.entries(sortSpec);
                if (entries.length) {
                    rows.sort((a, b) => {
                        for (const [k, dir] of entries) {
                            const delta = (+a[k] - +b[k]) * (dir as number);
                            if (delta) return delta;
                        }
                        return 0;
                    });
                }
                if (limitCount !== null) rows = rows.slice(0, limitCount);
                return rows;
            },
        };
        return cursor;
    }

    async findOne(filter: Document) {
        const doc = this.docs.find((d) => matches(d, filter));
        return doc ? clone(doc) : null;
    }

    async insertOne(doc: Document) {
        const copy = clone(doc);
        if (!copy._id) copy._id = new ObjectId();
        this.docs.push(copy);
        return { insertedId: copy._id };
    }

    async updateOne(filter: Document, update: Document, options?: { upsert?: boolean }) {
        const doc = this.docs.find((d) => matches(d, filter));
        if (!doc) {
            if (options?.upsert) {
                const inserted: Document = {
                    ...clone(filter),
                    ...(update.$setOnInsert ? clone(update.$setOnInsert) : {}),
                    ...(update.$set ? clone(update.$set) : {}),
                };
                if (!inserted._id) inserted._id = new ObjectId();
                this.docs.push(inserted);
                return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: inserted._id };
            }
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        }
        if (update.$set) Object.assign(doc, clone(update.$set));
        if (update.$unset) {
            for (const k of Object.keys(update.$unset)) delete doc[k];
        }
        if (update.$inc) {
            for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
                doc[k] = (typeof doc[k] === 'number' ? doc[k] : 0) + delta;
            }
        }
        return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }

    async bulkWrite(ops: Array<{ updateOne?: { filter: Document; update: Document; upsert?: boolean } }>) {
        let matchedCount = 0;
        let upsertedCount = 0;
        for (const op of ops) {
            if (op.updateOne) {
                const res = await this.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
                matchedCount += res.matchedCount;
                upsertedCount += res.upsertedCount;
            }
        }
        return { matchedCount, upsertedCount };
    }

    async findOneAndUpdate(filter: Document, update: Document, options?: { upsert?: boolean }) {
        let doc = this.docs.find((d) => matches(d, filter));
        if (!doc && options?.upsert) {
            doc = {
                ...clone(filter),
                ...(update.$setOnInsert ? clone(update.$setOnInsert) : {}),
            };
            if (!doc._id) doc._id = new ObjectId();
            this.docs.push(doc);
        }
        if (!doc) return null;
        if (update.$set) Object.assign(doc, clone(update.$set));
        if (update.$unset) {
            for (const k of Object.keys(update.$unset)) delete doc[k];
        }
        if (update.$inc) {
            for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
                doc[k] = (typeof doc[k] === 'number' ? doc[k] : 0) + delta;
            }
        }
        return clone(doc);
    }

    async countDocuments(filter: Document = {}) {
        return this.docs.filter((d) => matches(d, filter)).length;
    }

    aggregate() {
        return { toArray: async () => [] };
    }
}

const collections = new Map<string, MemoryCollection>();
const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, new MemoryCollection());
    return collections.get(name)!;
};

const domainId = 'post-open-test';
const tid = new ObjectId();
const groupId = new ObjectId('65b000000000000000000001');
let storedContest: Tdoc;
const problems = new Map<number, Document>();

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;

const originalCache = new Map<string, NodeModule | undefined>();
function stub(modulePath: string, exports: unknown) {
    const id = require.resolve(modulePath);
    if (!originalCache.has(id)) originalCache.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}

class FakeHandler {
    checkPriv() {}
}

stub('../src/service/server.ts', { Handler: FakeHandler });
stub('../src/service/db.ts', { __esModule: true, default: { collection: coll } });
stub('../src/service/bus.ts', { __esModule: true, default: { parallel: async () => {} } });
stub('../src/model/document.ts', {
    TYPE_CONTEST: 30,
    coll: coll('document'),
    collStatus: coll('document.status'),
    get: async (_d: string, _docType: number, docId: ObjectId) => {
        const found = await coll('document').findOne({ docId });
        return found ?? clone(storedContest);
    },
    getMulti: () => coll('document').find({ _never: true }),
    getStatus: (d: string, docType: number, docId: ObjectId, uid: number) =>
        coll('document.status').findOne({ domainId: d, docType, docId, uid }),
    getMultiStatus: (d: string, docType: number, query: Document) =>
        coll('document.status').find({ domainId: d, docType, ...query }),
    setStatus: async (d: string, docType: number, docId: ObjectId, uid: number, $set: Document) =>
        coll('document.status').findOneAndUpdate({ domainId: d, docType, docId, uid }, { $set }, { upsert: true }),
});
stub('../src/model/oplog.ts', { log: async () => {} });
stub('../src/model/domain.ts', { __esModule: true, default: { get: async () => ({ isTrusted: true }) } });
stub('../src/model/message.ts', { __esModule: true, default: {} });
stub('../src/model/system.ts', { __esModule: true, default: {} });
stub('../src/model/task.ts', { __esModule: true, default: { deleteMany: async () => ({ deletedCount: 0 }) } });
stub('../src/model/user.ts', {
    __esModule: true,
    default: {
        getListForRender: async (_d: string, uids: number[]) =>
            Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }])),
    },
});
stub('../src/model/teach-collaborator.ts', {
    TEACH_COLLAB_DOC_TYPE_CONTEST: 30,
    TEACH_COLLAB_DOC_TYPE_TRAINING: 40,
    teachCollaboratorDocTypeFor: () => 30,
    getForUser: async () => null,
    isActiveCollaborator: async () => false,
    invalidateVigilLockoutCacheForUsers: () => {},
});
stub('../src/model/problem.ts', {
    __esModule: true,
    default: {
        PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'config'],
        assertProblemReadyForUse() {},
        claimStructureLockForSubmission: async (_d: string, pid: number) => clone(problems.get(pid)),
        get: async (_d: string, pid: number) => (problems.has(pid) ? clone(problems.get(pid)) : null),
        getMulti: (_d: string, query: { docId: { $in: number[] } }) => ({
            toArray: async () => query.docId.$in.filter((p) => problems.has(p)).map((p) => ({ ...clone(problems.get(p)), docId: p })),
        }),
        getList: async (_d: string, pids: number[]) =>
            Object.fromEntries(pids.filter((p) => problems.has(p)).map((p) => [p, { ...clone(problems.get(p)), docId: p }])),
    },
});
stub('../src/model/record.ts', {
    __esModule: true,
    default: {
        coll: coll('record'),
        get: async (_d: string, rid: ObjectId) => coll('record').findOne({ _id: rid }),
        getList: async (_d: string, rids: ObjectId[]) => {
            const rows = await coll('record').find({ _id: { $in: rids } }).toArray();
            return Object.fromEntries(rows.map((r) => [r._id.toHexString(), r]));
        },
        getMulti: (d: string, query: Document) => coll('record').find({ domainId: d, ...query }),
        ensureManualSetAnswerRecord: async () => {},
    },
});

const contestModel = require('../src/model/contest.ts') as typeof import('../src/model/contest');
require('../src/model/set-round.ts');
const examControlModel = require('../src/model/exam-control.ts') as typeof import('../src/model/exam-control');
const { getSetResultVisibility } = require('../src/lib/set-result-visibility.ts') as typeof import('../src/lib/set-result-visibility');
const { loadSetStudentState, setWorkspaceState } = require('../src/lib/set-student-state.ts') as typeof import('../src/lib/set-student-state');
const { buildSetWorkspace } = require('../src/lib/set-workspace.ts') as typeof import('../src/lib/set-workspace');
const { canShowFormalSetScore } = require('../src/lib/set-round-score-visible.ts') as typeof import('../src/lib/set-round-score-visible');
const { canUseSetCapability, createSetPermissionReader } = require('../src/lib/set-permissions.ts') as typeof import('../src/lib/set-permissions');
const { practicePaperFor } = require('../src/lib/set-practice.ts') as typeof import('../src/lib/set-practice');
const {
    getPostContestPracticeState,
    resolvePostContestPracticeState,
} = require('../src/lib/contest-correction.ts') as typeof import('../src/lib/contest-correction');
const { attachPracticeScores } = require('../src/lib/set-practice-board.ts') as typeof import('../src/lib/set-practice-board');
const { projectLiveExamRecord } = require('../src/lib/exam-live-record.ts') as typeof import('../src/lib/exam-live-record');

after(() => {
    for (const [id, prev] of originalCache) {
        if (prev) require.cache[id] = prev;
        else delete require.cache[id];
    }
});

let T_BEGIN: Date;
let T_END: Date;
const atEndOffset = (minutes: number, extraMs = 0) => new Date(T_END.getTime() + minutes * 60_000 + extraMs);

function makeActor(uid: number, opts: { owner?: boolean; admin?: boolean } = {}) {
    return {
        _id: uid,
        uname: `u${uid}`,
        group: [],
        own: (doc: { owner?: number }) => Boolean(opts.owner && doc.owner === uid),
        hasPriv: (...privs: number[]) => Boolean(
            (opts.admin && privs.includes(PRIV.PRIV_EDIT_SYSTEM))
            || privs.includes(PRIV.PRIV_USER_PROFILE),
        ),
        hasPerm: (...perms: bigint[]) => {
            if (opts.admin) return true;
            if (opts.owner && perms.some((p) => p === PERM.PERM_EDIT_CONTEST_SELF || p === PERM.PERM_EDIT_HOMEWORK_SELF)) return true;
            return perms.some((p) =>
                p === PERM.PERM_SUBMIT_PROBLEM
                || p === PERM.PERM_VIEW_CONTEST
                || p === PERM.PERM_ATTEND_CONTEST
                || p === PERM.PERM_VIEW_HOMEWORK
                || p === PERM.PERM_ATTEND_HOMEWORK,
            );
        },
    };
}

function makeHandler(uid: number) {
    return {
        domain: { _id: domainId },
        session: {},
        user: makeActor(uid),
    };
}

const teacher = makeActor(100, { owner: true });

beforeEach(() => {
    for (const c of collections.values()) c.docs = [];
    problems.clear();
    const futureBase = Math.max(Date.now() + 3_600_000, Date.parse('2027-02-01T09:00:00.000Z'));
    T_BEGIN = new Date(futureBase);
    T_END = new Date(futureBase + 60 * 60_000); // T = 10:00

    const cfg = createDraftConfig('exam');
    cfg.publication = 'published';
    cfg.settings.earlyHandIn = true;
    cfg.settings.scoreboard = 'after_end';
    cfg.settings.late = { enabled: false, practice: true };
    cfg.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
    cfg.settings.feedback.code = { when: 'immediate', reveal: 'verdict', afterDeadline: 'full' };

    storedContest = {
        _id: tid,
        docId: tid,
        docType: 30,
        domainId,
        owner: 100,
        title: 'Unified Open Exam',
        content: '',
        rule: 'exam',
        entryMode: 'open',
        postExamBufferMinutes: 0,
        pids: [1, 2],
        score: { 1: 50, 2: 50 },
        duration: 0,
        attend: 2,
        beginAt: T_BEGIN,
        endAt: T_END,
        setConfig: cfg,
    } as Tdoc;

    problems.set(1, {
        docId: 1,
        pid: 'P1',
        title: 'Choice 1',
        problemKind: 'single',
        config: { type: 'objective', maxScore: 100, answers: { q1: ['A', 100] } },
    });
    problems.set(2, {
        docId: 2,
        pid: 'P2',
        title: 'Coding 2',
        problemKind: 'programming',
        config: { type: 'default', maxScore: 100 },
    });

    (global.Hydro.model as unknown as Record<string, unknown>).vigilguard = {
        clientSessionKeyFromSession: () => 'normal-browser',
        currentClientSession: async () => null,
    };
});

async function seedStudentRound(uid: number, overrides: Partial<import('../src/model/set-round').RoundDoc> = {}) {
    const roundId = new ObjectId();
    const doc = {
        _id: roundId,
        domainId,
        tid,
        participantKey: `u:${uid}`,
        roundNo: 1,
        state: 'open' as const,
        openSlot: `u:${uid}`,
        startedAt: T_BEGIN,
        closedAt: null,
        baseDeadlineAt: T_END,
        paperPids: [1, 2],
        total: 100,
        passed: true,
        detail: {
            1: { pid: 1, score: 50, status: STATUS.STATUS_ACCEPTED },
            2: { pid: 2, score: 50, status: STATUS.STATUS_ACCEPTED },
        },
        ...overrides,
    };
    await coll('contest.rounds').insertOne(doc);
    await coll('contest.answers').insertOne({
        _id: new ObjectId(),
        domainId,
        tid,
        roundId,
        participantKey: `u:${uid}`,
        pid: 1,
        version: 1,
        operationId: `op-ans-${uid}`,
        acceptedAt: new Date(T_BEGIN.getTime() + 60_000),
        body: { q1: 'A' },
        rawScore: 100,
        status: STATUS.STATUS_ACCEPTED,
        judgeResult: { q1: 'correct' },
    });
    await coll('document.status').insertOne({
        _id: new ObjectId(),
        domainId,
        docType: 30,
        docId: tid,
        uid,
        attend: 1,
        startAt: T_BEGIN,
        setRoundId: roundId,
    });
    const rdoc: RecordDoc = {
        _id: new ObjectId(),
        domainId,
        contest: tid,
        uid,
        pid: 2,
        setRoundId: roundId,
        setAcceptedAt: new Date(T_BEGIN.getTime() + 120_000),
        status: STATUS.STATUS_ACCEPTED,
        score: 100,
        judgeAt: new Date(T_BEGIN.getTime() + 121_000),
        time: 12,
        memory: 256,
        testCases: [{ id: 1, status: STATUS.STATUS_ACCEPTED, score: 100 }],
        judgeTexts: ['ok'],
        compilerTexts: ['gcc ok'],
        subtasks: { 1: { score: 100, status: STATUS.STATUS_ACCEPTED } },
    } as unknown as RecordDoc;
    await coll('record').insertOne(rdoc);
    return { roundId, rdoc };
}

describe('POST.2 unified after-deadline open condition (Q4-Q6, Q13-Q20, A04-A07, A16-A24, A35, A80, X13)', () => {
    it('A04 / A05: sole and multi-student extensions block all views until the last active extended student finishes', async () => {
        const studentA = await seedStudentRound(11, { effectiveDeadlineAt: atEndOffset(20) });
        const studentB = await seedStudentRound(12, { effectiveDeadlineAt: atEndOffset(30) });
        const studentC = await seedStudentRound(13, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });

        // At T+15 (both A and B active) and at T+20 (A timed out, B still open until T+30): everything stays closed
        for (const t of [atEndOffset(15), atEndOffset(20)]) {
            const evalState = await examControlModel.resolveContestAfterDeadlineState(domainId, tid, t, storedContest);
            assert.equal(evalState.open, false);

            // set-result-visibility with explicit afterDeadlineOpen=false blocks both objective after_deadline & code afterDeadline:'full'
            const objVis = getSetResultVisibility(
                storedContest.setConfig!.settings,
                { kind: 'single', judged: false },
                { now: t, endAt: T_END, roundClosedAt: T_END, afterDeadlineOpen: evalState.open },
            );
            assert.deepEqual(objVis, { score: false, verdict: false, details: false });
            const codeVis = getSetResultVisibility(
                storedContest.setConfig!.settings,
                { kind: 'programming', judged: true },
                { now: t, endAt: T_END, roundClosedAt: T_END, afterDeadlineOpen: evalState.open },
            );
            assert.equal(codeVis.details, false);
            assert.equal(codeVis.score, false);
            assert.equal(codeVis.verdict, true);

            // set-student-state conceals objective feedback & total score for finished student C
            const stateC = await loadSetStudentState(storedContest, 13, null, t);
            assert.equal(stateC.officialResult.showScore, false);
            assert.equal(stateC.officialResult.score, null);
            assert.equal(stateC.answers[0].judgeResult, undefined);

            // set-round-score-visible conceals score
            const roundC = await coll('contest.rounds').findOne({ _id: studentC.roundId }) as any;
            assert.equal(
                await canShowFormalSetScore(storedContest, storedContest.setConfig!, roundC, createSetPermissionReader(domainId, 13), t),
                false,
            );

            // model/contest applyProjectionBatch conceals code details & score (afterDeadline:'full') while B is extended
            const [projectedC] = await contestModel.applyProjectionBatch(storedContest, [studentC.rdoc], makeActor(13) as any, { now: t });
            assert.deepEqual(projectedC.testCases, []);
            assert.equal(projectedC.score, undefined);
            assert.equal(projectedC.status, STATUS.STATUS_ACCEPTED);

            // set-practice denies free practice while B is extended
            assert.equal(await practicePaperFor(makeHandler(13) as any, storedContest, t), null);
        }

        // B hands in early at T+24 -> global opens immediately at T+24!
        await coll('contest.rounds').updateOne(
            { _id: studentB.roundId },
            { $set: { state: 'closed', closedAt: atEndOffset(24), closeReason: 'student_hand_in' }, $unset: { openSlot: '' } },
        );
        const at24 = atEndOffset(24);
        const opened = await examControlModel.resolveContestAfterDeadlineState(domainId, tid, at24, storedContest);
        assert.equal(opened.open, true);
        assert.equal(opened.blockingCount, 0);

        const stateCAfter = await loadSetStudentState(storedContest, 13, null, at24);
        assert.equal(stateCAfter.officialResult.showScore, true);
        assert.equal(stateCAfter.officialResult.score, 100);
        assert.deepEqual(stateCAfter.answers[0].judgeResult, { q1: 'correct' });

        const [projectedCAfter] = await contestModel.applyProjectionBatch(storedContest, [studentC.rdoc], makeActor(13) as any, { now: at24 });
        assert.equal(projectedCAfter.status, STATUS.STATUS_ACCEPTED);
        assert.equal(projectedCAfter.testCases?.length, 1);

        const practiceC = await practicePaperFor(makeHandler(13) as any, storedContest, at24);
        assert.ok(practiceC);
        assert.equal(practiceC.key, studentC.roundId.toHexString());

        // Suppress unused warning on studentA
        assert.ok(studentA.roundId);
    });

    it('A06 / A07: client lockout buffer unlocks normal browser at T+B, keeps global closed until extended A finishes, and never shortens buffer when A finishes early', async () => {
        storedContest.entryMode = 'client_required';
        storedContest.clientLoginBlockAfterMinutes = 10;
        const studentA = await seedStudentRound(11, { effectiveDeadlineAt: atEndOffset(20) });
        await seedStudentRound(13, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });

        // A06: at T+10, C's normal browser is unlocked, yet global feedback & practice remain closed until T+20
        const at10 = atEndOffset(10);
        assert.equal(isStudentBrowserUnlocked(at10, {
            contestEndAt: T_END,
            effectiveDeadline: T_END,
            bufferConfig: { entryMode: 'client_required', clientLoginBlockAfterMinutes: 10 },
        }), true);
        assert.equal((await examControlModel.resolveContestAfterDeadlineState(domainId, tid, at10, storedContest)).open, false);
        assert.equal(await practicePaperFor(makeHandler(13) as any, storedContest, at10), null);

        // A07: if A hands in early at T+3, buffer T+10 is NOT shortened (still closed at T+3 & T+9:59), and opens at T+10
        await coll('contest.rounds').updateOne(
            { _id: studentA.roundId },
            { $set: { state: 'closed', closedAt: atEndOffset(3), closeReason: 'student_hand_in' }, $unset: { openSlot: '' } },
        );
        assert.equal(await practicePaperFor(makeHandler(13) as any, storedContest, atEndOffset(3)), null);
        assert.equal(await practicePaperFor(makeHandler(13) as any, storedContest, atEndOffset(10, -1)), null);
        assert.ok(await practicePaperFor(makeHandler(13) as any, storedContest, at10));
    });

    it('A18 / A35: web postExamBufferMinutes blocks all views + allows reopen during buffer, and reduce_deadline advances global open', async () => {
        storedContest.entryMode = 'open';
        storedContest.postExamBufferMinutes = 5;
        await seedStudentRound(11, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });

        // At T+2 (inside 5m web buffer): all views stay closed AND teacher can still reopen student 11
        const at2 = atEndOffset(2);
        assert.equal((await examControlModel.resolveContestAfterDeadlineState(domainId, tid, at2, storedContest)).open, false);
        assert.equal(await practicePaperFor(makeHandler(11) as any, storedContest, at2), null);
        const stateAt2 = await loadSetStudentState(storedContest, 11, null, at2);
        assert.equal(stateAt2.officialResult.showScore, false);

        // Also check contest-correction & exam-live-record respect web postExamBufferMinutes
        const legacyWebContest = clone(storedContest) as Tdoc;
        delete legacyWebContest.setConfig;
        legacyWebContest.rule = 'acm';
        legacyWebContest.postExamBufferMinutes = 5;
        assert.equal(getPostContestPracticeState(legacyWebContest, { attend: 1 }, at2).open, false);
        assert.equal(getPostContestPracticeState(legacyWebContest, { attend: 1 }, atEndOffset(5)).open, true);

        const legacyExam = clone(storedContest) as Tdoc;
        delete legacyExam.setConfig;
        legacyExam.rule = 'exam';
        legacyExam.examShowVerdict = false;
        legacyExam.postExamBufferMinutes = 5;
        const hiddenLive = projectLiveExamRecord(legacyExam, { status: STATUS.STATUS_ACCEPTED, score: 100 }, 'single', { now: at2 });
        assert.equal(hiddenLive.status, STATUS.STATUS_WAITING);
        assert.equal(hiddenLive.score, undefined);
        const openLive = projectLiveExamRecord(legacyExam, { status: STATUS.STATUS_ACCEPTED, score: 100 }, 'single', { now: atEndOffset(5), afterDeadlineOpen: true });
        assert.equal(openLive.status, STATUS.STATUS_ACCEPTED);

        // Legacy OI applyProjectionBatch also waits for web postExamBufferMinutes
        const legacyOiId = new ObjectId();
        const legacyOi = clone(storedContest) as Tdoc;
        delete legacyOi.setConfig;
        legacyOi._id = legacyOiId;
        legacyOi.docId = legacyOiId;
        legacyOi.rule = 'oi';
        legacyOi.endAt = new Date(Date.now() - 60_000);
        legacyOi.beginAt = new Date(legacyOi.endAt.getTime() - 3_600_000);
        legacyOi.postExamBufferMinutes = 10;
        await coll('document').insertOne(legacyOi);
        const oiRec = () => ({ _id: new ObjectId(), pid: 2, status: STATUS.STATUS_ACCEPTED, score: 100, testCases: [{ id: 1 }] } as unknown as RecordDoc);
        const [projOiDuringBuf] = await contestModel.applyProjectionBatch(legacyOi, [oiRec()], makeActor(11) as any, { now: new Date() });
        assert.equal(projOiDuringBuf.status, undefined);
        assert.equal(projOiDuringBuf.score, undefined);
        const [projOiAfterBuf] = await contestModel.applyProjectionBatch(legacyOi, [oiRec()], makeActor(11) as any, { now: new Date(legacyOi.endAt.getTime() + 10 * 60_000) });
        assert.equal(projOiAfterBuf.status, STATUS.STATUS_ACCEPTED);
        assert.equal(projOiAfterBuf.score, 100);

        // Teacher reopens student 11 at T+2 with +98m (deadline = T+100), then reduces to T+10 (A35)
        const reopened = await examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: teacher,
            targetUid: 11,
            operationId: 'op-reopen-a18-1',
            action: 'reopen_timeout_round',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 98,
            now: at2,
        });
        assert.equal(reopened.ok, true);
        assert.equal(reopened.entryStage, 'answering');
        assert.equal(reopened.closeReason, null);

        // Reduce deadline to T+10 (A35)
        const reduced = await examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: teacher,
            targetUid: 11,
            operationId: 'op-reduce-a35-1',
            action: 'reduce_deadline',
            expectedControlVersion: 1,
            expectedRoundNo: 1,
            targetDeadline: atEndOffset(10),
            now: atEndOffset(3),
        });
        assert.equal(reduced.ok, true);

        // Closed at T+9:59, opens at T+10!
        assert.equal((await examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(10, -1), storedContest)).open, false);
        assert.equal((await examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(10), storedContest)).open, true);
    });

    it('X13 / A22 / A23 / A24: open-then-hide (0 visits, unsettled after_round, gradesReleased) stays monotonically latched across restart; immediate feedback does not block', async () => {
        // Case 1: Zero visits after T+5 -> teacher hides feedback & practice & extends endAt -> reopen STILL blocked
        storedContest.postExamBufferMinutes = 5;
        await seedStudentRound(11, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });
        const beforeHide = clone(storedContest);
        const at6 = atEndOffset(6);
        await withContestEditBoundary(domainId, tid, async () => {
            await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, beforeHide, at6);
            storedContest.setConfig!.settings.feedback.objective = { when: 'after_release', reveal: 'none' };
            storedContest.setConfig!.settings.feedback.code = { when: 'after_release', reveal: 'none', afterDeadline: 'same' };
            storedContest.setConfig!.settings.late = { enabled: false };
            storedContest.endAt = atEndOffset(60);
            await examControlModel.latchContestFeedbackAfterSettingsChange(domainId, tid, storedContest, at6);
        });
        // Even after config now hides everything & endAt moved forward, persisted DB latch blocks reopen!
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-reopen-after-hide-1',
                action: 'reopen_timeout_round',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 20,
                now: atEndOffset(7),
            }),
            (err: { controlCode?: string }) => err.controlCode === 'exam_control_after_deadline_feedback_opened',
        );

        // Case 2: Unsettled timed-out round with after_round feedback while B is extended -> teacher hides after_round -> reopen on A STILL blocked!
        for (const c of collections.values()) c.docs = [];
        storedContest.endAt = T_END;
        storedContest.postExamBufferMinutes = 0;
        storedContest.setConfig!.settings.feedback.objective = { when: 'after_round', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };
        storedContest.setConfig!.settings.late = { enabled: false };
        // A is still state:'open' in DB (unsettled!) with baseDeadline=T_END; B is extended to T+20
        await seedStudentRound(11, { state: 'open', closedAt: null, effectiveDeadlineAt: T_END });
        await seedStudentRound(12, { state: 'open', closedAt: null, effectiveDeadlineAt: atEndOffset(20) });

        const beforeHideRound = clone(storedContest);
        await withContestEditBoundary(domainId, tid, async () => {
            await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, beforeHideRound, atEndOffset(2));
            storedContest.setConfig!.settings.feedback.objective = { when: 'after_release', reveal: 'none' };
            await examControlModel.latchContestFeedbackAfterSettingsChange(domainId, tid, storedContest, atEndOffset(2));
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-reopen-unsettled-after-round',
                action: 'reopen_timeout_round',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 15,
                now: atEndOffset(3),
            }),
            (err: { controlCode?: string }) => err.controlCode === 'exam_control_objective_feedback_opened',
        );

        // Case 2b: gradesReleased turned on then reverted & hidden -> undo_hand_in STILL blocked!
        for (const c of collections.values()) c.docs = [];
        storedContest.setConfig!.settings.feedback.objective = { when: 'after_release', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'after_release', reveal: 'none', afterDeadline: 'same' };
        storedContest.setConfig!.settings.feedback.gradesReleased = false;
        storedContest.setConfig!.settings.late = { enabled: false };
        await seedStudentRound(11, { state: 'closed', closedAt: atEndOffset(-10), closeReason: 'student_hand_in' });
        await withContestEditBoundary(domainId, tid, async () => {
            const beforeRelease = clone(storedContest);
            await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, beforeRelease, atEndOffset(-5));
            storedContest.setConfig!.settings.feedback.gradesReleased = true;
            await examControlModel.latchContestFeedbackAfterSettingsChange(domainId, tid, storedContest, atEndOffset(-5));
        });
        await withContestEditBoundary(domainId, tid, async () => {
            const beforeRevert = clone(storedContest);
            await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, beforeRevert, atEndOffset(-4));
            storedContest.setConfig!.settings.feedback.gradesReleased = false;
            storedContest.setConfig!.settings.feedback.objective = { when: 'after_release', reveal: 'none' };
            await examControlModel.latchContestFeedbackAfterSettingsChange(domainId, tid, storedContest, atEndOffset(-4));
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-undo-after-release-reverted',
                action: 'undo_hand_in',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                now: atEndOffset(-3),
            }),
            (err: { controlCode?: string }) => err.controlCode === 'exam_control_objective_feedback_opened',
        );

        // Case 3 (A24): Immediate feedback only + no practice -> undo_hand_in & reopen remain ALLOWED
        for (const c of collections.values()) c.docs = [];
        storedContest.setConfig!.settings.feedback.objective = { when: 'immediate', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };
        storedContest.setConfig!.settings.feedback.gradesReleased = false;
        storedContest.setConfig!.settings.late = { enabled: false };
        await seedStudentRound(11, { state: 'closed', closedAt: atEndOffset(-10), closeReason: 'student_hand_in' });
        // Even after T+5 read, no blocking latch is written for pure immediate feedback
        await examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(5), storedContest);
        const undone = await examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: teacher,
            targetUid: 11,
            operationId: 'op-undo-immediate-a24',
            action: 'undo_hand_in',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 15,
            now: atEndOffset(5),
        });
        assert.equal(undone.ok, true);
        assert.equal(undone.entryStage, 'answering');
        assert.equal(undone.closeReason, null);
    });

    it('X13 concurrency: read-latch at T+B and reopen_timeout_round serialize on contest edit boundary (never both succeed)', async () => {
        storedContest.postExamBufferMinutes = 5;
        await seedStudentRound(11, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });

        // Order A: read-latch arrives first at T+5 -> latches contest.examFeedbackFacts -> queued reopen (even with now=T+4:59.999) MUST FAIL CLOSED
        const readResult = await examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(5), storedContest);
        assert.equal(readResult.open, true);
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-race-after-latch',
                action: 'reopen_timeout_round',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 15,
                now: atEndOffset(5, -1),
            }),
            (err: { controlCode?: string }) => err.controlCode === 'exam_control_after_deadline_feedback_opened',
        );

        // Order B: reopen holds edit boundary first -> concurrent read at T+5 waits and observes open=false without latching
        for (const c of collections.values()) c.docs = [];
        await seedStudentRound(11, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });
        let releaseFirst!: () => void;
        const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
        const boundaryGate = withContestEditBoundary(domainId, tid, async () => {
            await holdFirst;
        }, 'write');
        // Queue reopen first behind boundaryGate, then queue read behind reopen
        const reopenPromise = examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: teacher,
            targetUid: 11,
            operationId: 'op-race-reopen-first',
            action: 'reopen_timeout_round',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 20,
            now: atEndOffset(5, -1),
        });
        // Wait for reopenPromise to finish pre-boundary reads and enqueue on withContestEditBoundary
        await new Promise((r) => setTimeout(r, 10));
        const readPromise = examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(5), storedContest);
        await new Promise((r) => setTimeout(r, 10));
        releaseFirst();
        await boundaryGate;
        const [reopenRes, concurrentRead] = await Promise.all([reopenPromise, readPromise]);
        assert.equal(reopenRes.ok, true);
        assert.equal(concurrentRead.open, false);
        assert.equal(await coll('contest.examFeedbackFacts').countDocuments({ domainId, tid }), 0);

        // Order C: uncontrolled Promise.allSettled race between reopen and read -> strictly serialized (never both succeed!)
        for (const c of collections.values()) c.docs = [];
        await seedStudentRound(11, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });
        const [settledReopen, settledRead] = await Promise.allSettled([
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-race-uncontrolled',
                action: 'reopen_timeout_round',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 20,
                now: atEndOffset(5, -1),
            }),
            examControlModel.resolveContestAfterDeadlineState(domainId, tid, atEndOffset(5), storedContest),
        ]);
        assert.equal(settledRead.status, 'fulfilled');
        if (settledReopen.status === 'fulfilled') {
            assert.equal(settledRead.value.open, false);
        } else {
            assert.equal((settledReopen.reason as { controlCode?: string }).controlCode, 'exam_control_after_deadline_feedback_opened');
            assert.equal(settledRead.value.open, true);
        }

        // Order D: teacher gradesReleased=true (inside withContestEditBoundary) vs concurrent reopen -> strictly serialized
        for (const c of collections.values()) c.docs = [];
        storedContest.setConfig!.settings.feedback.objective = { when: 'after_release', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };
        storedContest.setConfig!.settings.feedback.gradesReleased = false;
        storedContest.setConfig!.settings.late = { enabled: false };
        await seedStudentRound(11, { state: 'closed', closedAt: atEndOffset(-10), closeReason: 'student_hand_in' });
        const [releaseOutcome, undoOutcome] = await Promise.allSettled([
            withContestEditBoundary(domainId, tid, async () => {
                const before = clone(storedContest);
                await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, before, atEndOffset(-5));
                storedContest.setConfig!.settings.feedback.gradesReleased = true;
                await examControlModel.latchContestFeedbackAfterSettingsChange(domainId, tid, storedContest, atEndOffset(-5));
            }, 'write'),
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 11,
                operationId: 'op-race-release-vs-undo',
                action: 'undo_hand_in',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                now: atEndOffset(-5),
            }),
        ]);
        assert.equal(releaseOutcome.status, 'fulfilled');
        assert.equal(undoOutcome.status, 'rejected');
        assert.equal((undoOutcome.reason as { controlCode?: string }).controlCode, 'exam_control_objective_feedback_opened');
    });

    it('set-permissions + set-student-state + set-workspace + applyProjectionBatch honor extended active round and afterEnd=false', async () => {
        storedContest.setConfig!.settings.authorization = {
            defaults: { ...SET_DEFAULT_PERMISSIONS, afterEnd: false },
            groups: [{ groupId: groupId.toHexString(), problems: 'answer', records: 'self', scoreboard: false, afterEnd: false }],
        };
        storedContest.setConfig!.settings.feedback.objective = { when: 'after_round', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'after_round', reveal: 'full', afterDeadline: 'same' };

        const extA = await seedStudentRound(11, { state: 'open', closedAt: null, effectiveDeadlineAt: atEndOffset(20) });
        await seedStudentRound(12, { state: 'closed', closedAt: T_END, closeReason: 'timeout' });

        const directory = new InMemoryStudentDirectory({
            students: [
                studentRecord({ domainId, boundUserId: 11, studentId: 'S11', realName: 'ExtA', groupIds: [groupId] }),
                studentRecord({ domainId, boundUserId: 12, studentId: 'S12', realName: 'NormB', groupIds: [groupId] }),
            ],
        });

        await withStudentDirectory(directory, async () => {
            const at5 = atEndOffset(5);
            // Extended student A still has view & answer at T+5 despite afterEnd=false
            assert.equal(await canUseSetCapability(storedContest, makeActor(11), 'view', at5), true);
            assert.equal(await canUseSetCapability(storedContest, makeActor(11), 'answer', at5), true);
            // Non-extended student B is blocked by afterEnd=false at T+5
            assert.equal(await canUseSetCapability(storedContest, makeActor(12), 'view', at5), false);
            assert.equal(await canUseSetCapability(storedContest, makeActor(12), 'answer', at5), false);

            // Workspace for extended student A stays 'answering' and unlocked at T+5
            const stateA = await loadSetStudentState(storedContest, 11, null, at5);
            assert.deepEqual(stateA.pids, [1, 2]);
            const wsA = buildSetWorkspace({
                kind: 'paper',
                tdoc: storedContest,
                tsdoc: { attend: 1, startAt: T_BEGIN },
                now: at5,
                mode: 'browser',
                problems: [
                    { pid: 1, title: 'Choice 1', kind: 'single', score: 50 },
                    { pid: 2, title: 'Coding 2', kind: 'programming', score: 50, judged: true },
                ],
                paperFacts: null,
                ...setWorkspaceState(stateA),
                canAttend: false,
                canUnrank: false,
                canShowScoreboard: false,
                postContestPracticeOpen: false,
                postContestViewClosed: false,
                virtualAvailable: false,
                canClarify: false,
                team: null,
                announcements: [],
                clarifications: [],
                student: { name: 'ExtA', studentId: 'S11' },
                urls: {
                    back: null, manage: null, overview: '/paper/1', problem: null, submit: null, pretest: null,
                    submitCode: null, recordDetail: '/record/:rid', records: '/record', ranking: null, clarify: null,
                    print: null, start: null, attend: null, draftList: null, draftUpsert: null, submitKind: null,
                    lockKind: null, finalize: '/finalize', virtual: null, practice: null, teamProblem: null,
                },
            });
            assert.equal(wsA.phase, 'answering');
            assert.equal(wsA.locked, null);
            assert.equal(wsA.action.canSubmit, true);

            // applyProjectionBatch must NOT leak after_round feedback for extended student A at T+5 (uses roundEffectiveEnd, not roundPersonalEnd!)
            const [projA] = await contestModel.applyProjectionBatch(storedContest, [extA.rdoc], makeActor(11) as any, { now: at5 });
            assert.equal(projA.status, undefined);
            assert.equal(projA.score, undefined);

            // Once A's extended deadline passes (T+20), afterEnd=false blocks A too
            assert.equal(await canUseSetCapability(storedContest, makeActor(11), 'view', atEndOffset(20)), false);
        });
    });

    it('A80: formal late window keeps submissions official and keeps free practice closed until final deadline + buffer', async () => {
        const cfg = createDraftConfig('homework');
        cfg.publication = 'published';
        cfg.settings.late = {
            enabled: true,
            onTimeAt: atEndOffset(-30),
            rules: { 0: 0.8 },
        };
        storedContest.rule = 'homework';
        storedContest.setConfig = cfg;
        storedContest.postExamBufferMinutes = 0;

        // Between onTimeAt (T-30m) and endAt (T): free practice is closed
        assert.equal(await practicePaperFor(makeHandler(11) as any, storedContest, atEndOffset(-10)), null);
        // Contest-correction helper also respects async resolvePostContestPracticeState for programming contests
        const progContest = clone(storedContest) as Tdoc;
        delete progContest.setConfig;
        progContest.rule = 'acm';
        progContest.postExamBufferMinutes = 5;
        assert.equal((await resolvePostContestPracticeState(progContest, { attend: 1 }, atEndOffset(2))).open, false);
        assert.equal((await resolvePostContestPracticeState(progContest, { attend: 1 }, atEndOffset(5))).open, true);
    });

    it('A16 / A17 + scoreboard/record/status-filter/practice-board gates stay unified under buffer and extensions', async () => {
        // Anchor endAt in the past so Date.now() > endAt while buffer or extended student still blocks!
        storedContest.beginAt = new Date(Date.now() - 120 * 60_000);
        storedContest.endAt = new Date(Date.now() - 2 * 60_000); // ended 2m ago
        storedContest.postExamBufferMinutes = 0;
        storedContest.setConfig!.settings.scoreboard = 'after_end';
        storedContest.setConfig!.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
        storedContest.setConfig!.settings.feedback.code = { when: 'after_deadline', reveal: 'full', afterDeadline: 'same' };

        // A timed out at endAt (2m ago), B extended to +20m from now (A16)
        await seedStudentRound(11, { state: 'closed', startedAt: storedContest.beginAt, closedAt: storedContest.endAt, closeReason: 'timeout', baseDeadlineAt: storedContest.endAt });
        const studentB = await seedStudentRound(12, { state: 'open', startedAt: storedContest.beginAt, closedAt: null, baseDeadlineAt: storedContest.endAt, effectiveDeadlineAt: new Date(Date.now() + 20 * 60_000) });

        const studentViewer = { user: makeActor(11) };
        // While B is extended: after_end scoreboard, post-end records, status filter, and practice-board stay CLOSED
        assert.equal(await contestModel.canShowScoreboardForUser.call(studentViewer, storedContest, true), false);
        assert.equal(await contestModel.canShowRecordForUser.call(studentViewer, storedContest, true), false);
        assert.equal(await contestModel.canFilterRecordStatus(storedContest, false, 1), false);

        const rowsBefore: any[] = [[{ type: 'user', value: 'U' }, { type: 'problem', raw: 2 }]];
        await attachPracticeScores(storedContest, rowsBefore, {}, { 2: problems.get(2) as any }, new Map());
        assert.equal(rowsBefore[0][1].practiceColumn, undefined);

        // A16: teacher CAN still reopen A while B is extended!
        const reopenA = await examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: teacher,
            targetUid: 11,
            operationId: 'op-a16-reopen-a',
            action: 'reopen_timeout_round',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 10,
            now: new Date(),
        });
        assert.equal(reopenA.ok, true);

        // Close both A and B -> global opens immediately: scoreboard, records, status filter, practice-board open AND A17 reopen blocked!
        const closeAt = new Date();
        await coll('contest.rounds').updateOne({ participantKey: 'u:11' }, { $set: { state: 'closed', closedAt: closeAt, closeReason: 'student_hand_in' }, $unset: { openSlot: '' } });
        await coll('contest.rounds').updateOne({ _id: studentB.roundId }, { $set: { state: 'closed', closedAt: closeAt, closeReason: 'student_hand_in' }, $unset: { openSlot: '' } });

        assert.equal(await contestModel.canShowScoreboardForUser.call(studentViewer, storedContest, true), true);
        assert.equal(await contestModel.canShowRecordForUser.call(studentViewer, storedContest, true), true);
        assert.equal(await contestModel.canFilterRecordStatus(storedContest, false, 1), true);

        const rowsAfter: any[] = [[{ type: 'user', value: 'U' }, { type: 'problem', raw: 2 }]];
        await attachPracticeScores(storedContest, rowsAfter, {}, { 2: problems.get(2) as any }, new Map());
        assert.equal(rowsAfter[0][1].practiceColumn, 'code');

        // A17: now that global feedback opened, undo_hand_in on B is blocked!
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId,
                tid,
                actor: teacher,
                targetUid: 12,
                operationId: 'op-a17-blocked',
                action: 'undo_hand_in',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 10,
                now: new Date(),
            }),
            (err: { controlCode?: string }) => err.controlCode === 'exam_control_after_deadline_feedback_opened',
        );
    });

    it('handler/problem.ts + contest-correction keep post-contest problem access & submission unified under buffer and extended rounds', async () => {
        const fs = require('node:fs') as typeof import('node:fs');
        const path = require('node:path') as typeof import('node:path');
        const {
            contestMembershipUsesContainerFace,
            getContestSubmissionScope,
            resolvePostContestProblemMode,
        } = require('../src/lib/contest-correction') as typeof import('../src/lib/contest-correction');

        const legacyWeb = clone(storedContest) as Tdoc;
        delete legacyWeb.setConfig;
        legacyWeb.rule = 'acm';
        legacyWeb.endAt = T_END;
        legacyWeb.postExamBufferMinutes = 10;
        legacyWeb.allowPostContestView = true;
        legacyWeb.allowPostContestPractice = true;
        legacyWeb.allowPostContestSubmit = true;

        const at5 = atEndOffset(5);
        const at10 = atEndOffset(10);
        // During web postExamBufferMinutes (T+5): outsider has no post-contest mode, correction submit is disabled
        assert.equal(resolvePostContestProblemMode(legacyWeb, null, { canManageContest: false, canViewDirectly: false, subjective: false }, at5, {
            afterDeadlineOpen: false,
            afterDeadlineAt: at10,
            studentHasActiveRound: false,
        }), 'none');
        assert.equal(getContestSubmissionScope(legacyWeb, { attend: 1 }, legacyWeb.docId, at5, {
            afterDeadlineOpen: false,
            afterDeadlineAt: at10,
        }).postContestPractice, false);
        // Extended active student still uses container face during T+5
        assert.equal(contestMembershipUsesContainerFace(legacyWeb, { attend: 1 }, false, at5, {
            afterDeadlineOpen: false,
            afterDeadlineAt: at10,
            studentHasActiveRound: true,
        }), true);
        // After buffer (T+10) with no blocking participants: post-contest correction mode & practice submission open
        assert.equal(resolvePostContestProblemMode(legacyWeb, { attend: 1 }, { canManageContest: false, canViewDirectly: false, subjective: false }, at10, {
            afterDeadlineOpen: true,
            afterDeadlineAt: at10,
            studentHasActiveRound: false,
        }), 'correction');
        assert.equal(getContestSubmissionScope(legacyWeb, { attend: 1 }, legacyWeb.docId, at10, {
            afterDeadlineOpen: true,
            afterDeadlineAt: at10,
        }).postContestPractice, true);

        // Verify handler/problem.ts wires resolveContestAfterDeadlineState & hasActiveExtendedRoundForUser at all contest-correction entry points
        const problemHandlerSource = fs.readFileSync(
            path.resolve(__dirname, '../src/handler/problem.ts'),
            'utf8',
        );
        assert.match(problemHandlerSource, /resolveContestAfterDeadlineState\(domainId,\s*this\.tdoc\.docId,\s*detailNow,\s*this\.tdoc/);
        assert.match(problemHandlerSource, /hasActiveExtendedRoundForUser\(this\.tdoc,\s*this\.user\._id,\s*detailNow\)/);
        assert.match(problemHandlerSource, /resolvePostContestProblemMode\(this\.tdoc,\s*this\.tsdoc,[\s\S]{0,200}detailNow,\s*detailOpenOptions\)/);
        assert.match(problemHandlerSource, /contestMembershipUsesContainerFace\(this\.tdoc,\s*this\.tsdoc,\s*false,\s*detailNow,\s*detailOpenOptions\)/);
        assert.match(problemHandlerSource, /canUsePostContestPractice\(this\.tdoc,\s*this\.tsdoc,\s*submitNow,\s*\{[\s\S]{0,160}afterDeadlineOpen:\s*submitAfterDeadline\?\.open/);
        assert.match(problemHandlerSource, /getContestSubmissionScope\(this\.tdoc,\s*this\.tsdoc,\s*tid,\s*postNow,\s*\{[\s\S]{0,160}afterDeadlineOpen:\s*postAfterDeadline\?\.open/);
    });

    it('review #80 #2: extended closed supplement round stays answering and unlocked in set-workspace under afterEnd=false (and locks after expiry or force_close)', async () => {
        storedContest.setConfig!.settings.authorization = {
            defaults: { ...SET_DEFAULT_PERMISSIONS, afterEnd: false },
            groups: [{ groupId: groupId.toHexString(), problems: 'answer', records: 'self', scoreboard: false, afterEnd: false }],
        };
        storedContest.setConfig!.settings.earlyHandIn = true;

        // Student 11 handed in early, then teacher added problem 2 as supplement and extended deadline to T+20
        await seedStudentRound(11, {
            state: 'closed',
            closedAt: atEndOffset(-10),
            closeReason: 'student_hand_in',
            effectiveDeadlineAt: atEndOffset(20),
            supplementPids: [2],
        });
        // Student 12 was admin_force_hand_in with supplementPids -> NOT active
        await seedStudentRound(12, {
            state: 'closed',
            closedAt: atEndOffset(-10),
            closeReason: 'admin_force_hand_in',
            effectiveDeadlineAt: atEndOffset(20),
            supplementPids: [2],
        });
        // Student 13 timed out, Student 14 has legacy_unknown closeReason, Student 15 is scoreLocked -> NONE active
        await seedStudentRound(13, {
            state: 'closed',
            closedAt: atEndOffset(-10),
            closeReason: 'timeout',
            effectiveDeadlineAt: atEndOffset(20),
            supplementPids: [2],
        });
        await seedStudentRound(14, {
            state: 'closed',
            closedAt: atEndOffset(-10),
            effectiveDeadlineAt: atEndOffset(20),
            supplementPids: [2],
        });
        await seedStudentRound(15, {
            state: 'closed',
            closedAt: atEndOffset(-10),
            closeReason: 'student_hand_in',
            effectiveDeadlineAt: atEndOffset(20),
            supplementPids: [2],
            legacy: { scoreLocked: true } as any,
        });

        const directory = new InMemoryStudentDirectory({
            students: [
                studentRecord({ domainId, boundUserId: 11, studentId: 'S11', realName: 'SuppA', groupIds: [groupId] }),
                studentRecord({ domainId, boundUserId: 12, studentId: 'S12', realName: 'ForceB', groupIds: [groupId] }),
                studentRecord({ domainId, boundUserId: 13, studentId: 'S13', realName: 'TimeoutC', groupIds: [groupId] }),
                studentRecord({ domainId, boundUserId: 14, studentId: 'S14', realName: 'LegacyD', groupIds: [groupId] }),
                studentRecord({ domainId, boundUserId: 15, studentId: 'S15', realName: 'LockedE', groupIds: [groupId] }),
            ],
        });

        const makeWs = (state: Awaited<ReturnType<typeof loadSetStudentState>>, now: Date) => buildSetWorkspace({
            kind: 'paper',
            tdoc: storedContest,
            tsdoc: { attend: 1, startAt: T_BEGIN },
            now,
            mode: 'browser',
            problems: [
                { pid: 1, title: 'Choice 1', kind: 'single', score: 50 },
                { pid: 2, title: 'Coding 2', kind: 'programming', score: 50, judged: true },
            ],
            paperFacts: null,
            ...setWorkspaceState(state),
            canAttend: false,
            canUnrank: false,
            canShowScoreboard: false,
            postContestPracticeOpen: false,
            postContestViewClosed: false,
            virtualAvailable: false,
            canClarify: false,
            team: null,
            announcements: [],
            clarifications: [],
            student: { name: 'SuppA', studentId: 'S11' },
            urls: {
                back: null, manage: null, overview: '/paper/1', problem: null, submit: null, pretest: null,
                submitCode: null, recordDetail: '/record/:rid', records: '/record', ranking: null, clarify: null,
                print: null, start: null, attend: null, draftList: null, draftUpsert: null, submitKind: null,
                lockKind: null, finalize: '/finalize', virtual: null, practice: null, teamProblem: null,
            },
        });

        await withStudentDirectory(directory, async () => {
            const at5 = atEndOffset(5);
            const state11 = await loadSetStudentState(storedContest, 11, null, at5);
            assert.deepEqual(state11.pids, [1, 2]);
            const ws11 = makeWs(state11, at5);
            assert.equal(ws11.phase, 'answering');
            assert.equal(ws11.locked, null);
            assert.equal(ws11.action.canSubmit, true);
            // Q34 / A65 (ADD.2): active voluntary supplement allows handing in newly added problems (「交回新增题」)
            assert.equal(ws11.action.canFinalize, true);
            // Internal supplement/deadline metadata must never leak into serialized workspace.officialRound
            assert.equal('hasPendingSupplement' in (ws11.officialRound ?? {}), false);
            assert.equal('effectiveDeadlineAt' in (ws11.officialRound ?? {}), false);

            // Force-closed (12), timeout (13), legacy_unknown (14), and scoreLocked (15) are all locked out with canFinalize=false
            for (const uid of [12, 13, 14, 15]) {
                const blockedState = await loadSetStudentState(storedContest, uid, null, at5);
                assert.deepEqual(blockedState.pids, [], `uid ${uid} must not see problems under afterEnd=false`);
                const blockedWs = makeWs(blockedState, at5);
                assert.equal(blockedWs.phase, 'ended', `uid ${uid} must stay ended`);
                assert.notEqual(blockedWs.locked, null, `uid ${uid} must stay locked`);
                assert.equal(blockedWs.action.canSubmit, false, `uid ${uid} must not be able to submit`);
                assert.equal(blockedWs.action.canFinalize, false, `uid ${uid} must keep canFinalize=false`);
            }
            const { isParticipantBlockingAfterDeadline } = require('@hydrooj/common') as typeof import('@hydrooj/common');
            assert.equal(isParticipantBlockingAfterDeadline({ roundState: 'closed', effectiveDeadline: atEndOffset(20), closeReason: 'timeout', hasPendingSupplement: true }, at5), false);
            assert.equal(isParticipantBlockingAfterDeadline({ roundState: 'closed', effectiveDeadline: atEndOffset(20), hasPendingSupplement: true }, at5), false);
            assert.equal(isParticipantBlockingAfterDeadline({ roundState: 'closed', effectiveDeadline: atEndOffset(20), closeReason: 'student_hand_in', hasPendingSupplement: true }, at5), true);

            // Once student 11's extended deadline passes (T+20), workspace ends and locks
            const at20 = atEndOffset(20);
            const state11End = await loadSetStudentState(storedContest, 11, null, at20);
            const ws11End = makeWs(state11End, at20);
            assert.equal(ws11End.phase, 'ended');
            assert.notEqual(ws11End.locked, null);
        });
    });

    it('review #80 #3: legacy timed exam extension suppresses testHints until effectiveDeadlineAt (both before and past endAt)', async () => {
        const examLiveRecord = require('../src/lib/exam-live-record.ts') as typeof import('../src/lib/exam-live-record') & {
            isLegacyHintsReleased?: (
                tdoc: Tdoc | undefined,
                immediateVerdict: boolean,
                contestIsDone: boolean,
                status?: { startAt?: Date | null; effectiveDeadlineAt?: Date | null } | null,
                options?: { now?: Date; afterDeadlineOpen?: boolean },
            ) => boolean;
        };
        assert.equal(typeof examLiveRecord.isLegacyHintsReleased, 'function');

        const beginAt = new Date('2027-02-01T09:00:00.000Z');
        const endAt = new Date('2027-02-01T11:00:00.000Z');
        const legacyTimedExam = {
            ...clone(storedContest),
            rule: 'exam',
            beginAt,
            endAt,
            duration: 1, // 1h personal limit
            examShowVerdict: false,
        } as Tdoc;
        delete legacyTimedExam.setConfig;

        // Case A: started 09:30 (base personal end 10:30), teacher extended effectiveDeadlineAt to 10:50 (< endAt 11:00)
        const statusExtBeforeEnd = {
            startAt: new Date('2027-02-01T09:30:00.000Z'),
            effectiveDeadlineAt: new Date('2027-02-01T10:50:00.000Z'),
        };
        // At 10:40: base 10:30 passed (contest.isDone would be true!), yet extended 10:50 has NOT passed -> MUST stay false!
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtBeforeEnd, {
                now: new Date('2027-02-01T10:40:00.000Z'),
                afterDeadlineOpen: false,
            }),
            false,
        );
        // At 10:50: extended personal deadline passed -> true
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtBeforeEnd, {
                now: new Date('2027-02-01T10:50:00.000Z'),
                afterDeadlineOpen: false,
            }),
            true,
        );
        // At 11:05 during buffer: personal deadline (10:50) was strictly before endAt (11:00) -> still true
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtBeforeEnd, {
                now: new Date('2027-02-01T11:05:00.000Z'),
                afterDeadlineOpen: false,
            }),
            true,
        );

        // Case B: extended across endAt to 11:20
        const statusExtPastEnd = {
            startAt: new Date('2027-02-01T09:30:00.000Z'),
            effectiveDeadlineAt: new Date('2027-02-01T11:20:00.000Z'),
        };
        // At 10:40 & 11:05: still inside extended attempt -> MUST stay false!
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtPastEnd, {
                now: new Date('2027-02-01T10:40:00.000Z'),
                afterDeadlineOpen: false,
            }),
            false,
        );
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtPastEnd, {
                now: new Date('2027-02-01T11:05:00.000Z'),
                afterDeadlineOpen: false,
            }),
            false,
        );
        // At 11:20 while another student still blocks global open (afterDeadlineOpen=false): stays false (effectivePersonalEnd >= endAt)
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtPastEnd, {
                now: new Date('2027-02-01T11:20:00.000Z'),
                afterDeadlineOpen: false,
            }),
            false,
        );
        // At 11:20 once global opens (afterDeadlineOpen=true): true!
        assert.equal(
            examLiveRecord.isLegacyHintsReleased!(legacyTimedExam, false, true, statusExtPastEnd, {
                now: new Date('2027-02-01T11:20:00.000Z'),
                afterDeadlineOpen: true,
            }),
            true,
        );
    });

    it('review #80 #1 & #4: ContestEditHandler latches before first contest.edit, ContestDetailHandler records genuine browser entry, and paper/homework unify afterDeadline + extended round', async () => {
        const fs = require('node:fs') as typeof import('node:fs');
        const path = require('node:path') as typeof import('node:path');
        const contestHandlerSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/contest.ts'), 'utf8');
        const paperHandlerSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/paper.ts'), 'utf8');
        const homeworkHandlerSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/homework.ts'), 'utf8');
        const recordHandlerSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/record.ts'), 'utf8');

        // #1: latchContestFeedbackBeforeSettingsChange MUST appear BEFORE saveContestVisibility in ContestEditHandler.postUpdate
        const postUpdateStart = contestHandlerSrc.indexOf('async postUpdate(');
        const postUpdateEnd = contestHandlerSrc.indexOf('async postFinalizeTeamBatch(');
        assert.ok(postUpdateStart > 0 && postUpdateEnd > postUpdateStart);
        const postUpdateBody = contestHandlerSrc.slice(postUpdateStart, postUpdateEnd);
        const beforeLatchIdx = postUpdateBody.indexOf('latchContestFeedbackBeforeSettingsChange');
        const saveVisIdx = postUpdateBody.indexOf('saveContestVisibility(');
        assert.ok(beforeLatchIdx > 0, 'latchContestFeedbackBeforeSettingsChange must exist in postUpdate');
        assert.ok(saveVisIdx > 0, 'saveContestVisibility must exist in postUpdate');
        assert.ok(beforeLatchIdx < saveVisIdx, 'latchContestFeedbackBeforeSettingsChange must run BEFORE saveContestVisibility');

        // #1b (#71-3): ContestDetailHandler records genuine browser entry with clientRequired/collaborator/preview guards
        assert.match(contestHandlerSrc, /recordExamParticipantEntry\(/);
        assert.match(contestHandlerSrc, /contest\.isClientRequired\(/);

        // #3: record.ts delegates hintsReleased to isLegacyHintsReleased and loads status for legacy exam even without duration
        assert.match(recordHandlerSrc, /isLegacyHintsReleased\(/);
        assert.match(recordHandlerSrc, /formal\.duration \|\| formal\.rule === 'exam'/);

        // #4: paper.ts & homework.ts use unified async practice / afterDeadline + hasActiveExtendedRound on postContestViewClosed
        assert.doesNotMatch(paperHandlerSrc, /\bcanUsePostContestPractice\(/);
        const extractPracticeCalls = (src: string) => {
            const calls: string[] = [];
            let cursor = 0;
            while (cursor < src.length) {
                const idx = src.indexOf('getPostContestPracticeState(', cursor);
                if (idx < 0) break;
                const endIdx = src.indexOf(')', idx);
                calls.push(src.slice(idx, endIdx + 1));
                cursor = endIdx + 1;
            }
            return calls;
        };
        const syncPracticeCalls = [
            ...extractPracticeCalls(paperHandlerSrc),
            ...extractPracticeCalls(homeworkHandlerSrc),
        ];
        assert.ok(syncPracticeCalls.length > 0);
        for (const callText of syncPracticeCalls) {
            assert.match(callText, /afterDeadlineOpen/, `getPostContestPracticeState call must pass afterDeadlineOpen: ${callText}`);
        }
        assert.match(paperHandlerSrc, /hasActiveExtendedRound\(/);
        assert.match(homeworkHandlerSrc, /hasActiveExtendedRound\(/);
    });

    it('T05A-2: closed late policy normalizes formalSetEnd consistently across visibility, score, student-state, projection, status-filter, workspace, and practice records', async () => {
        const {
            createDraftConfig: draftCfg,
            SET_DEFAULT_PERMISSIONS: defaultPerms,
        } = require('@hydrooj/common') as typeof import('@hydrooj/common');
        const {
            getSetResultVisibility: readSetVisibility,
        } = require('../src/lib/set-result-visibility.ts') as typeof import('../src/lib/set-result-visibility');
        const {
            canShowFormalSetScore: readCanShowFormalSetScore,
        } = require('../src/lib/set-round-score-visible.ts') as typeof import('../src/lib/set-round-score-visible');
        const {
            loadSetStudentState: readSetStudentState,
            setWorkspaceState: readWorkspaceState,
        } = require('../src/lib/set-student-state.ts') as typeof import('../src/lib/set-student-state');
        const { buildSetWorkspace: buildWorkspaceView } = require('../src/lib/set-workspace.ts') as typeof import('../src/lib/set-workspace');
        const contestApi = require('../src/model/contest.ts') as typeof import('../src/model/contest');
        const examControlApi = require('../src/model/exam-control.ts') as typeof import('../src/model/exam-control');

        for (const c of collections.values()) c.docs = [];
        problems.clear();
        problems.set(1, { docId: 1, problemKind: 'single', config: { type: 'objective', maxScore: 50, answers: { q1: ['A', 50] } } });
        problems.set(2, { docId: 2, problemKind: 'programming', config: { type: 'default', maxScore: 100 } });

        const beginAt = new Date('2027-03-01T09:00:00.000Z');
        const onTimeAt = new Date('2027-03-01T10:00:00.000Z');
        const closedLateAt = new Date('2027-03-01T10:10:00.000Z');
        const scheduledEndAt = new Date('2027-03-01T12:00:00.000Z');
        const now = new Date('2027-03-01T10:25:00.000Z');

        const cfg = draftCfg('exam');
        cfg.publication = 'published';
        cfg.settings.scoreboard = 'after_end';
        cfg.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
        cfg.settings.feedback.code = { when: 'after_deadline', reveal: 'full', afterDeadline: 'full' };
        cfg.settings.late = {
            enabled: false,
            history: [{
                until: closedLateAt,
                endAt: scheduledEndAt,
                revision: 2,
                terms: { enabled: true, onTimeAt, rules: { 0: 0.8 } },
            }],
        };
        cfg.settings.authorization = {
            defaults: { ...defaultPerms, afterEnd: true },
            groups: [{ groupId: groupId.toHexString(), problems: 'answer', records: 'self', scoreboard: true, afterEnd: true }],
        };

        const closedLateDoc: Tdoc = {
            _id: new ObjectId(),
            domainId,
            docId: tid,
            docType: 30,
            owner: 1,
            title: 'Closed Late Exam',
            content: '',
            rule: 'exam',
            entryMode: 'client_required',
            clientLoginBlockAfterMinutes: 10,
            postExamBufferMinutes: 0,
            pids: [1, 2],
            beginAt,
            endAt: scheduledEndAt,
            setConfig: cfg,
            setPoints: {
                1: { rawMax: 50, points: 50 },
                2: { rawMax: 100, points: 50 },
            },
        } as unknown as Tdoc;
        storedContest = closedLateDoc;

        const roundId = new ObjectId();
        const beforeOnTimeAt = new Date('2027-03-01T09:30:00.000Z');
        const rdoc = {
            _id: new ObjectId(),
            domainId,
            tid,
            uid: 11,
            pid: 2,
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
            judgeAt: beforeOnTimeAt,
            setAcceptedAt: beforeOnTimeAt,
            setRoundId: roundId,
            time: 12,
            memory: 1024,
            testCases: [{ id: 1, status: STATUS.STATUS_ACCEPTED, score: 100 }],
            judgeTexts: ['ok'],
            compilerTexts: [],
        } as unknown as RecordDoc;
        await coll('contest.rounds').insertOne({
            _id: roundId,
            domainId,
            tid,
            participantKey: 'u:11',
            roundNo: 1,
            state: 'closed',
            startedAt: beginAt,
            closedAt: closedLateAt,
            closeReason: 'timeout',
            paperPids: [1, 2],
            total: 100,
            passed: true,
            detail: {
                1: { pid: 1, score: 50, status: STATUS.STATUS_ACCEPTED },
                2: { pid: 2, score: 50, status: STATUS.STATUS_ACCEPTED },
            },
        });
        await coll('contest.answers').insertOne({
            domainId,
            roundId,
            pid: 1,
            version: 1,
            acceptedAt: onTimeAt,
            rawScore: 50,
            status: STATUS.STATUS_ACCEPTED,
            body: { q1: 'A' },
            judgeResult: { q1: 'correct' },
        });
        await coll('record').insertOne(rdoc);
        await coll('document.status').insertOne({ domainId, docType: 30, docId: tid, uid: 11, attend: 1, startAt: beginAt });

        const directory = new InMemoryStudentDirectory({
            students: [studentRecord({ domainId, boundUserId: 11, studentId: 'S11', realName: 'Student 11', groupIds: [groupId] })],
        });

        await withStudentDirectory(directory, async () => {
            const afterState = await examControlApi.resolveContestAfterDeadlineState(domainId, tid, now, closedLateDoc);
            assert.equal(afterState.open, true);

            // 1) getSetResultVisibility normalizes clock.endAt via formalSetEnd
            assert.deepEqual(
                readSetVisibility(cfg.settings, { kind: 'single', judged: false }, {
                    now,
                    endAt: scheduledEndAt,
                    roundClosedAt: closedLateAt,
                    afterDeadlineOpen: true,
                }),
                { score: true, verdict: true, details: true },
            );
            assert.deepEqual(
                readSetVisibility(cfg.settings, { kind: 'programming', judged: true }, {
                    now,
                    endAt: scheduledEndAt,
                    roundClosedAt: closedLateAt,
                    afterDeadlineOpen: true,
                }),
                { score: true, verdict: true, details: true },
            );

            // 2) canShowFormalSetScore respects formalEnd under afterEnd=true and revokes under afterEnd=false once formalEnd passes
            const roundDoc = await coll('contest.rounds').findOne({ _id: roundId });
            assert.equal(
                await readCanShowFormalSetScore(
                    closedLateDoc,
                    cfg,
                    roundDoc as never,
                    async () => cfg.settings.authorization!.groups[0],
                    now,
                    { afterDeadlineOpen: true },
                ),
                true,
            );
            assert.equal(
                await readCanShowFormalSetScore(
                    closedLateDoc,
                    cfg,
                    roundDoc as never,
                    async () => ({ ...cfg.settings.authorization!.groups[0], afterEnd: false }),
                    now,
                    { afterDeadlineOpen: true },
                ),
                false,
            );

            // 3) loadSetStudentState + buildSetWorkspace keep visibility open at 10:25 (< 12:00)
            const studentState = await readSetStudentState(closedLateDoc, 11, null, now, { afterDeadline: afterState });
            assert.equal(studentState.officialResult?.showScore, true);
            assert.equal(studentState.journal.get(2)?.lastStatus, STATUS.STATUS_ACCEPTED);
            assert.equal(studentState.journal.get(2)?.lastScore, 50);

            const closedAccessWs = buildWorkspaceView({
                kind: 'paper',
                tdoc: closedLateDoc,
                tsdoc: { attend: 1, startAt: beginAt },
                now,
                mode: 'browser',
                problems: [
                    { pid: 1, title: 'Choice', kind: 'single', score: 50 },
                    { pid: 2, title: 'Code', kind: 'programming', score: 50, judged: true },
                ],
                paperFacts: null,
                ...readWorkspaceState(studentState),
                permissions: { ...cfg.settings.authorization!.groups[0], afterEnd: false },
                canAttend: false,
                canUnrank: false,
                canShowScoreboard: true,
                postContestPracticeOpen: false,
                postContestViewClosed: false,
                virtualAvailable: false,
                canClarify: false,
                team: null,
                announcements: [],
                clarifications: [],
                student: { name: 'Student 11', studentId: 'S11' },
                urls: {
                    back: null, manage: null, overview: '/paper/1', problem: null, submit: null, pretest: null,
                    submitCode: null, recordDetail: '/record/:rid', records: '/record', ranking: null, clarify: null,
                    print: null, start: null, attend: null, draftList: null, draftUpsert: null, submitKind: null,
                    lockKind: null, finalize: null, virtual: null, practice: null, teamProblem: null,
                },
            });
            assert.notEqual(closedAccessWs.locked, null);

            const ws = buildWorkspaceView({
                kind: 'paper',
                tdoc: closedLateDoc,
                tsdoc: { attend: 1, startAt: beginAt },
                now,
                mode: 'browser',
                problems: [
                    { pid: 1, title: 'Choice', kind: 'single', score: 50 },
                    { pid: 2, title: 'Code', kind: 'programming', score: 50, judged: true },
                ],
                paperFacts: null,
                ...readWorkspaceState(studentState),
                canAttend: false,
                canUnrank: false,
                canShowScoreboard: true,
                postContestPracticeOpen: false,
                postContestViewClosed: false,
                virtualAvailable: false,
                canClarify: false,
                team: null,
                announcements: [],
                clarifications: [],
                student: { name: 'Student 11', studentId: 'S11' },
                urls: {
                    back: null, manage: null, overview: '/paper/1', problem: null, submit: null, pretest: null,
                    submitCode: null, recordDetail: '/record/:rid', records: '/record', ranking: null, clarify: null,
                    print: null, start: null, attend: null, draftList: null, draftUpsert: null, submitKind: null,
                    lockKind: null, finalize: null, virtual: null, practice: null, teamProblem: null,
                },
            });
            assert.equal(ws.phase, 'ended');
            assert.equal(ws.objectiveVerdictVisible, true);
            assert.equal(ws.groups[0].items[0].feedback?.score, true);
            assert.equal(ws.groups[1].items[0].feedback?.details, true);

            // 4) applyProjectionBatch + canFilterRecordStatus (with real Date >= formalSetEnd)
            const [projectedRecord] = await contestApi.applyProjectionBatch(
                closedLateDoc,
                [rdoc],
                { _id: 11, own: () => false, hasPerm: () => false, hasPriv: () => false } as never,
                { now, afterDeadlineOpen: afterState.open },
            );
            assert.equal(projectedRecord.status, STATUS.STATUS_ACCEPTED);
            assert.equal(projectedRecord.score, 100);

            const RealDate = Date;
            class MockNowDate extends RealDate {
                constructor(...args: unknown[]) {
                    super(args.length === 0 ? now.getTime() : (args[0] as number));
                }

                static override now() { return now.getTime(); }

                static [Symbol.hasInstance](instance: unknown) {
                    return instance instanceof RealDate;
                }
            }
            global.Date = MockNowDate as unknown as DateConstructor;
            try {
                assert.equal(await contestApi.canFilterRecordStatus(closedLateDoc, false, 2), true);
            } finally {
                global.Date = RealDate;
            }
        });

        // 5) SetPracticeRecordsHandler.get passes afterDeadlineOpen: true and honors formalSetEnd
        const setPracticePath = require.resolve('../src/handler/set-practice.ts');
        const Mod = require('module') as { _load: Function };
        const originalLoad = Mod._load;
        const practiceRecordRow = {
            _id: new ObjectId(),
            pid: 2,
            uid: 11,
            status: STATUS.STATUS_ACCEPTED,
            lang: 'cc',
            score: 100,
            judgeAt: new Date('2027-03-01T10:24:00.000Z'),
            time: 42,
            memory: 4096,
            setPractice: { kind: 'programming', judged: true },
        };
        const practiceCfg = draftCfg('homework');
        practiceCfg.publication = 'published';
        practiceCfg.settings.feedback.code = { when: 'after_deadline', reveal: 'verdict', afterDeadline: 'full' };
        practiceCfg.settings.late = {
            enabled: false,
            history: [{
                until: new Date(Date.now() - 10 * 60_000),
                endAt: new Date(Date.now() + 60 * 60_000),
                revision: 2,
                terms: { enabled: true, onTimeAt: new Date(Date.now() - 20 * 60_000), rules: { 0: 0.8 } },
            }],
        };
        const practiceTdoc = {
            domainId,
            docId: tid,
            title: 'Practice',
            rule: 'homework',
            beginAt: new Date(Date.now() - 120 * 60_000),
            endAt: practiceCfg.settings.late.history![0].endAt,
            pids: [2],
            setConfig: practiceCfg,
        };
        Mod._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === setPracticePath) {
                if (request === '../service/server') {
                    return {
                        Handler: class {
                            domain = { _id: domainId };
                            user = { _id: 11, uname: 's11' };
                            response: { body?: any; headers: Record<string, string>; addHeader(k: string, v: string): void } = {
                                headers: {},
                                addHeader(k: string, v: string) { this.headers[k] = v; },
                            };
                        },
                        query: () => () => undefined,
                        route: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === '../model/contest') return { get: async () => practiceTdoc };
                if (request === '../lib/set-practice') {
                    return {
                        requirePracticePaper: async () => ({ key: 'open', pids: [2], points: undefined }),
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {
                                find() {
                                    const c = { sort: () => c, skip: () => c, limit: () => c, toArray: async () => [practiceRecordRow] };
                                    return c;
                                },
                            },
                        },
                    };
                }
                if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
                if (request === '../model/setting') return { langs: { cc: { display: 'C++' } } };
                if (request === './paper') return { projectAndAbsolutizeStudentPdict: async () => ({}) };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let SetPracticeRecordsHandlerCtor: new () => { get: (...args: unknown[]) => Promise<void>; response: { body: { rdocs: Array<Record<string, unknown>> } } };
        try {
            delete require.cache[setPracticePath];
            ({ SetPracticeRecordsHandler: SetPracticeRecordsHandlerCtor } = require(setPracticePath));
        } finally {
            Mod._load = originalLoad;
        }
        const practiceHandler = new SetPracticeRecordsHandlerCtor();
        await practiceHandler.get({}, tid, 'open', 2);
        assert.equal(practiceHandler.response.body.rdocs[0].time, 42);
        assert.equal(practiceHandler.response.body.rdocs[0].memory, 4096);
    });
});
