import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import {
    createDraftConfig,
    PERM,
    PRIV,
    type ProblemKind,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';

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

function readPath(doc: Document, path: string): unknown {
    if (!path.includes('.')) return doc[path];
    let cur: unknown = doc;
    for (const part of path.split('.')) {
        if (!cur || typeof cur !== 'object') return undefined;
        cur = (cur as Document)[part];
    }
    return cur;
}

function matches(doc: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') return (expected as Document[]).some((branch) => matches(doc, branch));
        const actual = readPath(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            return Object.entries(expected).every(([op, val]) => {
                if (op === '$lte') return +(actual as Date) <= +(val as Date);
                if (op === '$lt') return +(actual as Date) < +(val as Date);
                if (op === '$gte') return +(actual as Date) >= +(val as Date);
                if (op === '$gt') return +(actual as Date) > +(val as Date);
                if (op === '$in') {
                    const list = val as unknown[];
                    if (Array.isArray(actual)) return actual.some((item) => list.some((v) => same(item, v)));
                    return list.some((item) => same(item, actual));
                }
                if (op === '$ne') {
                    if (Array.isArray(actual)) return !actual.some((item) => same(item, val));
                    return !same(actual, val);
                }
                if (op === '$exists') return val ? actual !== undefined : actual === undefined;
                throw new Error(`unexpected filter ${op}`);
            });
        }
        if (Array.isArray(actual) && !Array.isArray(expected)) {
            return actual.some((item) => same(item, expected));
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

    async findOne(filter: Document, options?: { projection?: Document }) {
        const doc = this.docs.find((d) => matches(d, filter));
        if (!doc) return null;
        if (!options?.projection) return clone(doc);
        return clone(Object.fromEntries(
            Object.entries(options.projection).filter(([, inc]) => inc).map(([k]) => [k, doc[k]]),
        ));
    }

    async countDocuments(filter: Document = {}) {
        return this.docs.filter((d) => matches(d, filter)).length;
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
}

const collections = new Map<string, MemoryCollection>();
const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, new MemoryCollection());
    return collections.get(name)!;
};

const domainId = 'test-mid-append';
const tid = new ObjectId();
let contestDoc: Document;
const problems = new Map<number, Document>();
const collaborators = new Map<number, { active: boolean; preset: string; capabilities: TeachCollaboratorCapability[]; uid: number }>();
const oplogs: Document[] = [];
const persistedStatuses: Array<{ uid: number; projection: Document }> = [];
let recalcCalls: Array<{ pids: number[] }> = [];

function makeActor(uid: number, opts: { admin?: boolean; ownerPerm?: boolean } = {}) {
    return {
        _id: uid,
        uname: `user_${uid}`,
        own: (doc: { owner?: number }) => doc.owner === uid,
        hasPriv: (...privs: number[]) => Boolean(opts.admin && privs.includes(PRIV.PRIV_EDIT_SYSTEM)),
        hasPerm: (...perms: bigint[]) => {
            if (opts.admin) return true;
            if (opts.ownerPerm && perms.some((p) => p === PERM.PERM_EDIT_CONTEST_SELF || p === PERM.PERM_EDIT_HOMEWORK_SELF)) return true;
            return false;
        },
    };
}

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;

const originalCache = new Map<string, NodeModule | undefined>();
function stub(modulePath: string, exports: unknown) {
    const id = require.resolve(modulePath);
    originalCache.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}

class FakeHandler {
    checkPriv() {}
}

stub('../src/service/server.ts', { Handler: FakeHandler, param: () => () => undefined, Types: { String, ObjectId } });
stub('../src/service/db.ts', { __esModule: true, default: { collection: coll } });
stub('../src/model/document.ts', {
    TYPE_CONTEST: 30,
    coll: coll('document'),
    collStatus: coll('document.status'),
    get: async (_d: string, _dt: number, id: ObjectId) => (id.equals(tid) ? clone(contestDoc) : null),
});
stub('../src/model/oplog.ts', {
    log: async (_handler: unknown, type: string, data: unknown) => {
        oplogs.push({ type, data: clone(data) });
    },
    add: async (entry: Document) => {
        oplogs.push(clone(entry));
    },
});
stub('../src/model/contest-participation.ts', {
    getParticipationMode: (doc?: Document) => doc?.participationMode ?? 'individual',
    isTeamBatchFinalizationPending: () => false,
});
stub('../src/model/contest-team.ts', {});
stub('../src/model/contest-team-gate.ts', {
    withContestTeamBoundary: async (_d: string, _t: ObjectId, work: () => Promise<unknown>) => work(),
    withContestTeamReadBoundary: async (_d: string, _t: ObjectId, work: () => Promise<unknown>) => work(),
});
stub('../src/model/teach-collaborator.ts', {
    TEACH_COLLAB_DOC_TYPE_CONTEST: 30,
    TEACH_COLLAB_DOC_TYPE_TRAINING: 40,
    teachCollaboratorDocTypeFor: () => 30,
    getForUser: async (_d: string, _dt: number, _id: ObjectId, uid: number) => {
        const row = collaborators.get(uid);
        return row ? clone(row) : null;
    },
    isActiveCollaborator: async (_d: string, _dt: number, _id: ObjectId, uid: number) => Boolean(collaborators.get(uid)?.active),
    invalidateVigilLockoutCacheForUsers: () => {},
});
stub('../src/model/problem.ts', {
    __esModule: true,
    default: {
        assertProblemAclDomain: () => undefined,
        claimStructureLockForSubmission: async (_d: string, pid: number) => clone(problems.get(pid)),
        getMulti: (_d: string, query: { docId: { $in: number[] } }) => ({
            toArray: async () => query.docId.$in.filter((pid) => problems.has(pid)).map((pid) => clone(problems.get(pid))),
        }),
        getList: async (_d: string, pids: number[]) => {
            const out: Record<number, Document> = {};
            for (const pid of pids) {
                const p = problems.get(pid);
                if (p) out[pid] = clone(p);
            }
            return out;
        },
        get: async (_d: string, pid: number) => (problems.has(pid) ? clone(problems.get(pid)) : null),
    },
});
stub('../src/model/record.ts', {
    __esModule: true,
    default: {
        coll: coll('record'),
        ensureManualSetAnswerRecord: async () => undefined,
    },
});
stub('../src/model/contest.ts', {
    RULES: { exam: {}, homework: {}, acm: {}, oi: {} },
    get: async (d: string, id: ObjectId) => {
        assert.equal(d, domainId);
        assert.ok(id.equals(tid));
        return clone(contestDoc);
    },
    getStatus: async (_d: string, _id: ObjectId, uid: number) => {
        return coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid });
    },
    edit: async (_d: string, id: ObjectId, patch: Partial<Document>, opts: { confirmedMidExamAppend?: boolean; confirmedPaperCorrection?: boolean } = {}) => {
        assert.ok(id.equals(tid));
        // Enforce the exact started-structure lock contract on contest.edit
        const roundCount = await coll('contest.rounds').countDocuments({ domainId, tid });
        if (roundCount > 0 && patch.pids && JSON.stringify(patch.pids) !== JSON.stringify(contestDoc.pids)) {
            const isPrefixAppend = opts.confirmedMidExamAppend === true
                && patch.pids.length > contestDoc.pids.length
                && contestDoc.pids.every((pid: number, idx: number) => patch.pids![idx] === pid);
            const isWithdrawal = opts.confirmedPaperCorrection === true
                && contestDoc.pids.some((pid: number) => patch.setPoints?.[pid]?.excluded && !contestDoc.setPoints?.[pid]?.excluded);
            if (!isPrefixAppend && !isWithdrawal) {
                throw new Error('started_structure_locked');
            }
        }
        contestDoc = { ...contestDoc, ...clone(patch) };
        await coll('document').updateOne({ domainId, docType: 30, docId: tid }, { $set: clone(patch) }, { upsert: true });
    },
    recalcConfiguredSet: async (tdoc: Document, changedPids: number[]) => {
        recalcCalls.push({ pids: [...changedPids] });
        const { recalcSetScores } = require('../src/lib/set-recalc.ts') as typeof import('../src/lib/set-recalc');
        const { judgedProblemIds, loadSetProblemFacts } = require('../src/lib/set-paper-facts.ts') as typeof import('../src/lib/set-paper-facts');
        const ProblemModel = require('../src/model/problem.ts').default;
        await recalcSetScores({
            domainId,
            tid,
            changedPids,
            score: tdoc.score ?? {},
            points: tdoc.setPoints,
            expectedRevision: tdoc.setConfig.revision,
            codePids: async () => judgedProblemIds(await loadSetProblemFacts(ProblemModel, domainId, tdoc.pids)),
            collections: {
                contests: coll('document') as any,
                statuses: coll('document.status') as any,
                rounds: coll('contest.rounds') as any,
                answers: coll('contest.answers') as any,
                records: coll('record') as any,
            },
            logger: { info: () => undefined, error: () => undefined },
        });
    },
    isClientRequired: (doc: Document) => doc.entryMode === 'client_required',
    isClientFinished: (s: Document | null) => Boolean(s?.clientFinishedAt),
    persistSetParticipantStatus: async (_d: string, _id: ObjectId, uid: number, _teamId: ObjectId | null | undefined, projection: Document) => {
        persistedStatuses.push({ uid, projection: clone(projection) });
        await coll('document.status').updateOne(
            { domainId, docType: 30, docId: tid, uid },
            { $set: { domainId, docType: 30, docId: tid, uid, attend: 1, ...clone(projection) } },
            { upsert: true },
        );
        await setRoundModel.acknowledgeParticipantStatus(_d, _id, uid, _teamId);
    },
});

const setRoundModel = require('../src/model/set-round.ts') as typeof import('../src/model/set-round');
const examControlModel = require('../src/model/exam-control.ts') as typeof import('../src/model/exam-control');
const paperEditLib = require('../src/lib/set-paper-edit.ts') as typeof import('../src/lib/set-paper-edit');
const workspaceLib = require('../src/lib/set-workspace.ts') as typeof import('../src/lib/set-workspace');

after(() => {
    for (const [id, prev] of originalCache) {
        if (prev) require.cache[id] = prev;
        else delete require.cache[id];
    }
});

let T_BEGIN: Date;
let T_END: Date;
const atMin = (m: number) => new Date(T_BEGIN.getTime() + m * 60_000);

function addProblem(pid: number, kind: ProblemKind, maxScore = 100) {
    const config = kind === 'single' || kind === 'multi' || kind === 'true_false' || kind === 'blank'
        ? { type: 'objective', maxScore, answers: { main: ['A', maxScore, { kind }] } }
        : { type: 'default', maxScore };
    problems.set(pid, {
        docId: pid,
        pid: `P${pid}`,
        title: `Problem ${pid}`,
        content: `Statement for ${pid}`,
        problemKind: kind,
        config,
    });
}

async function linkActiveExamEvent(lifecycle: 'draft' | 'scheduled' | 'archived' = 'scheduled', type: 'krypton' | 'external' = 'krypton') {
    await coll('exam.events').insertOne({
        _id: new ObjectId(),
        domainId,
        schoolId: new ObjectId(),
        title: '机房期中考试活动',
        type,
        ...(type === 'krypton' ? { contestId: tid } : {}),
        lifecycle,
        startAt: T_BEGIN,
        endAt: T_END,
        ownerUid: 100,
        collaboratorUids: [],
        revision: 1,
        updatedAt: T_BEGIN,
    });
}

async function openStudentRound(uid: number, now: Date) {
    const poolKinds = new Map<number, ProblemKind>();
    for (const pid of contestDoc.pids) {
        poolKinds.set(pid, problems.get(pid)!.problemKind as ProblemKind);
    }
    const round = await setRoundModel.openOrResumeRound({
        domainId,
        tid,
        uid,
        settings: contestDoc.setConfig.settings,
        beginAt: T_BEGIN,
        endAt: T_END,
        clock: () => now,
        issuedWithPaperPoints: true,
        poolPids: [...contestDoc.pids],
        poolKinds,
        randomInt: () => 0,
    });
    await coll('document.status').updateOne(
        { domainId, docType: 30, docId: tid, uid },
        { $set: { domainId, docType: 30, docId: tid, uid, attend: 1, setRoundId: round._id, setRoundNo: round.roundNo } },
        { upsert: true },
    );
    return round;
}

beforeEach(async () => {
    for (const c of collections.values()) c.docs = [];
    problems.clear();
    collaborators.clear();
    oplogs.length = 0;
    persistedStatuses.length = 0;
    recalcCalls = [];

    const futureBase = Math.max(Date.now() + 3_600_000, Date.parse('2027-02-10T09:00:00.000Z'));
    T_BEGIN = new Date(futureBase);
    T_END = new Date(futureBase + 3_600_000);

    addProblem(1, 'single', 100);
    addProblem(2, 'programming', 100);
    addProblem(3, 'single', 100);
    addProblem(4, 'single', 100);
    addProblem(5, 'single', 100);
    addProblem(99, 'programming', 100);
    addProblem(100, 'single', 100);

    const cfg = createDraftConfig('exam');
    cfg.publication = 'published';
    cfg.settings.earlyHandIn = true;
    cfg.settings.retake.extra = 2;
    cfg.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
    cfg.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };

    contestDoc = {
        _id: tid,
        docId: tid,
        docType: 30,
        domainId,
        owner: 100,
        title: '机房联考',
        content: '',
        rule: 'exam',
        beginAt: T_BEGIN,
        endAt: T_END,
        entryMode: 'client_required',
        clientLoginBlockAfterMinutes: 10,
        pids: [1, 2],
        score: { 1: 50, 2: 50 },
        setPoints: {
            1: { rawMax: 100, points: 50 },
            2: { rawMax: 100, points: 50 },
        },
        setConfig: cfg,
    };
    await coll('document').insertOne(contestDoc);
});

describe('ADD.1 mid-exam fixed-problem append (Q32-Q34, A61-A65, X18)', () => {
    it('A61 / Q32: rejects mid-exam append when contest is only a course exam (no active Krypton exam event), and allows when linked to an active Krypton event', async () => {
        // Bound to a course exam but NO exam.events row
        contestDoc.courseBinding = true;
        await openStudentRound(11, atMin(5));

        await assert.rejects(
            paperEditLib.previewMidExamAppend({
                domainId,
                tdoc: contestDoc as any,
                expectedRevision: contestDoc.setConfig.revision,
                items: [{ pid: 99, points: 10 }],
                now: atMin(10),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('机房考试活动'),
        );

        // Archived or external exam event still rejected
        await linkActiveExamEvent('archived', 'krypton');
        await linkActiveExamEvent('scheduled', 'external');
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-unlinked',
                expectedRevision: contestDoc.setConfig.revision,
                items: [{ pid: 99, points: 10 }],
                now: atMin(10),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('机房考试活动'),
        );

        // Once linked to an active Krypton exam event (even while still course-bound), preview & apply succeed
        await linkActiveExamEvent('scheduled', 'krypton');
        const preview = await paperEditLib.previewMidExamAppend({
            domainId,
            tdoc: contestDoc as any,
            expectedRevision: contestDoc.setConfig.revision,
            items: [{ pid: 99, points: 10 }],
            now: atMin(10),
        });
        assert.equal(preview.answeringCount, 1);
        assert.equal(preview.newPaperMaxBefore, 100);
        assert.equal(preview.newPaperMaxAfter, 110);
    });

    it('A62 / A63 / A64: allows add/remove after beginAt while 0 rounds opened; after first round opens blocks physical delete/replace while allowing withdrawal and dedicated fixed append', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');
        // Student entered waiting room after beginAt, but 0 formal rounds opened (A62)
        await examControlModel.recordExamParticipantEntry(domainId, tid, 11, atMin(1));
        const preOpenRemove = await paperEditLib.planPaperPointsEdit(
            contestDoc as any,
            [1],
            JSON.stringify({ revision: 1, target: null, points: { 1: 100 }, excluded: [], quotas: null }),
            100,
        );
        assert.ok(preOpenRemove.patch);
        assert.deepEqual(preOpenRemove.patch.pids, [1]);

        // Now student 11 opens a formal round (A63 / A64)
        const r11 = await openStudentRound(11, atMin(5));
        assert.deepEqual(r11.paperPids, [1, 2]);

        // Physical removal is rejected
        await assert.rejects(
            paperEditLib.planPaperPointsEdit(
                contestDoc as any,
                [1],
                JSON.stringify({ revision: 1, target: null, points: { 1: 50 }, excluded: [], quotas: null }),
                100,
            ),
            (err: { name?: string }) => err.name === 'ValidationError',
        );

        // Withdrawal (excluding buggy problem 1) still works via confirmation
        const withdrawConfirm = await paperEditLib.planPaperPointsEdit(
            contestDoc as any,
            [1, 2],
            JSON.stringify({ revision: 1, target: null, points: { 1: 50, 2: 50 }, excluded: [1], quotas: null }),
            100,
        );
        assert.ok(withdrawConfirm.confirmation);
        assert.deepEqual(withdrawConfirm.confirmation.changes, ['100 → 50']);
    });

    it('A65 / Q34 / §3.3: appends 10-pt fixed problem to 100-pt paper across answering, student-handed-in (supplement), unstarted, forced-hand-in (skipped), and multi-round participants', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');

        // Student 21: answering (open round 1) with saved answer on pid 1
        const r21 = await openStudentRound(21, atMin(2));
        const origIssued21 = { ...(r21.issuedStatements ?? {}) };
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 21, roundId: r21._id, kind: 'single', operationId: 'save-21-1',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            round: r21, settings: contestDoc.setConfig.settings, now: atMin(4), finalEnd: T_END,
        });

        // Student 22: voluntarily handed in round 1 before append -> receives supplementPids=[99]
        const r22 = await openStudentRound(22, atMin(2));
        await setRoundModel.handInRound(r22, contestDoc.setConfig.settings, atMin(8), T_END, { closeReason: 'student_hand_in' });

        // Student 23: admin force-handed in -> must NEVER receive new problem or supplementPids
        const r23 = await openStudentRound(23, atMin(2));
        await setRoundModel.handInRound(r23, contestDoc.setConfig.settings, atMin(8), T_END, {
            closeReason: 'admin_force_hand_in', bypassControlChecks: true,
        });

        // Student 24: multi-round (round 1 closed, round 2 closed student_hand_in) -> ONLY latest round 2 gets appended
        const r24a = await openStudentRound(24, atMin(1));
        await setRoundModel.handInRound(r24a, contestDoc.setConfig.settings, atMin(4), T_END, { closeReason: 'student_hand_in' });
        const r24b = await openStudentRound(24, atMin(5));
        await setRoundModel.handInRound(r24b, contestDoc.setConfig.settings, atMin(8), T_END, { closeReason: 'student_hand_in' });

        const preview = await paperEditLib.previewMidExamAppend({
            domainId,
            tdoc: contestDoc as any,
            expectedRevision: contestDoc.setConfig.revision,
            items: [{ pid: 99, points: 10 }],
            now: atMin(10),
        });
        assert.equal(preview.answeringCount, 1);
        assert.equal(preview.closedSupplementableCount, 2); // students 22 and 24 (latest round)
        assert.equal(preview.forcedSkippedCount, 1); // student 23
        assert.deepEqual(preview.maxScoreChanges, ['100 → 110']);

        const applied = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-a65-1',
            expectedRevision: contestDoc.setConfig.revision,
            items: [{ pid: 99, points: 10 }],
            confirmFingerprint: preview.fingerprint,
            now: atMin(10),
        });
        assert.equal(applied.ok, true);
        assert.equal(applied.revision, 2);
        assert.equal(applied.batch.affectedRoundCount, 3);
        assert.equal(applied.batch.supplementRoundCount, 2);
        assert.equal(applied.batch.skippedForcedCount, 1);
        assert.deepEqual(contestDoc.pids, [1, 2, 99]);
        assert.equal(contestDoc.setPoints[99].points, 10);

        // Verify Student 21 (answering): appended at end, original order & issuedStatements & answer preserved
        const r21After = (await setRoundModel.listRounds(domainId, tid, 'u:21'))[0];
        assert.deepEqual(r21After.paperPids, [1, 2, 99]);
        assert.equal(r21After.state, 'open');
        assert.equal(r21After.supplementPids, undefined);
        assert.equal(r21After.issuedStatements?.[1], origIssued21[1]);
        assert.equal(r21After.issuedStatements?.[2], origIssued21[2]);
        assert.ok(r21After.issuedStatements?.[99]);
        assert.equal(r21After.maxPoints, 110);
        const ans21 = await setRoundModel.getOfficialAnswers(domainId, r21After);
        assert.deepEqual(ans21[0]?.body, { main: 'A' });

        // Verify Student 22 (voluntary hand-in): still closed, closeReason preserved, supplementPids=[99]
        const r22After = (await setRoundModel.listRounds(domainId, tid, 'u:22'))[0];
        assert.deepEqual(r22After.paperPids, [1, 2, 99]);
        assert.equal(r22After.state, 'closed');
        assert.equal(r22After.closeReason, 'student_hand_in');
        assert.deepEqual(r22After.supplementPids, [99]);
        assert.equal(r22After.maxPoints, 110);

        // Verify Student 23 (admin_force_hand_in): completely untouched, no supplement, maxPoints stays 100
        const r23After = (await setRoundModel.listRounds(domainId, tid, 'u:23'))[0];
        assert.deepEqual(r23After.paperPids, [1, 2]);
        assert.equal(r23After.closeReason, 'admin_force_hand_in');
        assert.equal(r23After.supplementPids, undefined);

        // Verify Student 24 (multi-round): round 1 untouched, round 2 got [99] + supplementPids=[99]
        const r24After = await setRoundModel.listRounds(domainId, tid, 'u:24');
        assert.deepEqual(r24After[0].paperPids, [1, 2]);
        assert.equal(r24After[0].supplementPids, undefined);
        assert.deepEqual(r24After[1].paperPids, [1, 2, 99]);
        assert.deepEqual(r24After[1].supplementPids, [99]);

        // Verify Student 25 (unstarted before append): opens round AFTER append -> automatically gets [1, 2, 99]
        const r25 = await openStudentRound(25, atMin(12));
        assert.deepEqual(r25.paperPids, [1, 2, 99]);
        assert.deepEqual(r25.appliedBatchIds, ['batch-a65-1']);
        assert.equal(r25.paperVersion, applied.batch.paperVersion);
    });

    it('X18: enforces dual-teacher revision conflict, mid-sync crash recovery replay (same batchId idempotent, mismatched batchId conflict), and concurrent open-vs-append exactly-once delivery', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');
        await openStudentRound(31, atMin(2));

        // 1) Simulate crash AFTER contest.edit updated tdoc & batch doc, BEFORE syncing rounds
        const crashPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 99, points: 10 }], now: atMin(10),
        });
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-crash-1',
                expectedRevision: 1,
                items: [{ pid: 99, points: 10 }],
                confirmFingerprint: crashPreview.fingerprint,
                now: atMin(10),
                beforeSyncHook: async () => {
                    throw new Error('simulated_mid_sync_crash');
                },
            }),
            /simulated_mid_sync_crash/,
        );

        // Batch persisted with completedAt=null, round 31 not yet synced
        const pendingBefore = await coll('contest.midExamAppendBatches').findOne({ domainId, tid, batchId: 'batch-crash-1' });
        assert.equal(pendingBefore?.contestUpdated, true);
        assert.equal(pendingBefore?.completedAt, null);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:31'))[0].paperPids, [1, 2]);

        // Different payload with SAME batchId must fail closed
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-crash-1',
                expectedRevision: 1,
                items: [{ pid: 100, points: 10 }],
                now: atMin(11),
            }),
            (err: { name?: string }) => err.name === 'ValidationError',
        );

        // Replay exact same batchId -> resumes, syncs round 31 without double revision bump or duplicate pids
        const resumed = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-crash-1',
            expectedRevision: 1,
            items: [{ pid: 99, points: 10 }],
            now: atMin(11),
        });
        assert.equal(resumed.ok, true);
        if (!resumed.ok) throw new Error('expected resumed apply result');
        assert.equal(resumed.idempotentReplay, true);
        assert.equal(resumed.resumed, true);
        assert.equal(resumed.revision, 2);
        assert.ok(resumed.batch.completedAt instanceof Date);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:31'))[0].paperPids, [1, 2, 99]);

        // Second replay after completion returns cached result without duplicating pids
        const replay2 = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-crash-1',
            expectedRevision: 1,
            items: [{ pid: 99, points: 10 }],
            now: atMin(12),
        });
        assert.equal(replay2.ok, true);
        if (!replay2.ok) throw new Error('expected replay2 apply result');
        assert.equal(replay2.idempotentReplay, true);
        assert.equal(replay2.resumed, false);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:31'))[0].paperPids, [1, 2, 99]);

        // 2) Dual-teacher conflict: teacher 2 sends stale expectedRevision=1 with a new batchId -> rejected
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 101,
                batchId: 'batch-teacher2-stale',
                expectedRevision: 1,
                items: [{ pid: 100, points: 5 }],
                now: atMin(12),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('刷新'),
        );

        // 3) Concurrent openOrResumeRound vs applyMidExamAppend -> student 32 gets pid 100 EXACTLY ONCE
        const concurrentPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 2, items: [{ pid: 100, points: 5 }], now: atMin(13),
        });
        const [r32Initial, batch2] = await Promise.all([
            openStudentRound(32, atMin(13)),
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-concurrent-2',
                expectedRevision: 2,
                items: [{ pid: 100, points: 5 }],
                confirmFingerprint: concurrentPreview.fingerprint,
                now: atMin(13),
            }),
        ]);
        assert.ok(r32Initial);
        assert.equal(batch2.ok, true);
        // After both settle (and even after a subsequent settleParticipant read), student 32 has exactly [1, 2, 99, 100]
        const settled32 = await setRoundModel.settleParticipant(domainId, tid, 32, { now: atMin(14) });
        assert.deepEqual(settled32.rounds[0].paperPids, [1, 2, 99, 100]);
        assert.equal(settled32.rounds[0].paperPids.filter((pid) => pid === 100).length, 1);
    });

    it('X18: preserves legacy draw.quotas and named draw.pools without redrawing, appends fixed problems to future rounds without altering quotas/pools, blocks after-deadline append, and projects paperVersion safely without pool leaks', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');

        // Configure legacy draw.quotas: single: 2 from pool [1, 3, 4, 5] (each 50 pts -> 100 pts)
        contestDoc.pids = [1, 3, 4, 5];
        contestDoc.setPoints = {
            1: { rawMax: 100, points: 50 },
            3: { rawMax: 100, points: 50 },
            4: { rawMax: 100, points: 50 },
            5: { rawMax: 100, points: 50 },
        };
        contestDoc.setConfig.settings.draw = {
            enabled: true,
            quotas: { single: 2 },
            redrawEachRound: true,
            allowRepeatAcrossRounds: false,
        };
        await coll('document').updateOne({ domainId, docType: 30, docId: tid }, { $set: clone(contestDoc) });

        // Student 41 opens round 1 before append -> gets 2 drawn singles
        const r41Before = await openStudentRound(41, atMin(2));
        assert.equal(r41Before.paperPids.length, 2);
        const drawn41 = [...r41Before.paperPids];

        // Append fixed programming problem 99 (10 pts) — kind 'programming' is NOT in draw.quotas!
        const quotaPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 99, points: 10 }], now: atMin(10),
        });
        const res = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-quota-1',
            expectedRevision: 1,
            items: [{ pid: 99, points: 10 }],
            confirmFingerprint: quotaPreview.fingerprint,
            now: atMin(10),
        });
        assert.equal(res.ok, true);
        // Quotas remain untouched (still single: 2, NOT inflated!)
        assert.deepEqual(contestDoc.setConfig.settings.draw.quotas, { single: 2 });

        // Existing student 41 kept exact original drawn singles + appended 99 at end (NO redraw)
        const r41After = (await setRoundModel.listRounds(domainId, tid, 'u:41'))[0];
        assert.deepEqual(r41After.paperPids, [...drawn41, 99]);

        // New student 42 opens AFTER append -> draws 2 singles from original pool + MUST receive 99 at end!
        const r42 = await openStudentRound(42, atMin(15));
        assert.equal(r42.paperPids.length, 3);
        assert.equal(r42.paperPids[2], 99);
        assert.equal(r42.paperPids.slice(0, 2).every((pid) => [1, 3, 4, 5].includes(pid)), true);

        // Student workspace projection exposes paperVersion and NEVER leaks pool names or undrawn candidates
        const ws = workspaceLib.buildSetWorkspace({
            kind: 'paper',
            tdoc: contestDoc as any,
            tsdoc: { attend: 1 },
            now: atMin(16),
            mode: 'client',
            paperVersion: r42.paperVersion,
            problems: r42.paperPids.map((pid) => ({
                pid,
                title: problems.get(pid)!.title,
                kind: problems.get(pid)!.problemKind,
                score: contestDoc.setPoints[pid].points,
            })),
            drafts: new Map(),
            journal: new Map(),
            paperFacts: null,
            officialRound: {
                id: r42._id.toHexString(),
                roundNo: r42.roundNo,
                startedAt: r42.startedAt,
                closedAt: r42.closedAt,
                paperVersion: r42.paperVersion,
            },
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
            student: { name: 'stu42', studentId: null },
            urls: {
                back: null, manage: null, overview: '/paper/1', problem: null, submit: null, pretest: null,
                submitCode: null, recordDetail: '/r', records: '/rs', ranking: null, clarify: null, print: null,
                start: null, attend: null, draftList: null, draftUpsert: null, submitKind: null, lockKind: null,
                finalize: null, virtual: null, practice: null, teamProblem: null,
            },
        });
        assert.equal(ws.paperVersion, r42.paperVersion);
        assert.equal(ws.officialRound?.paperVersion, r42.paperVersion);
        const wsJson = JSON.stringify(ws);
        for (const undrawn of [1, 3, 4, 5].filter((pid) => !r42.paperPids.includes(pid))) {
            assert.equal(wsJson.includes(`Problem ${undrawn}`), false);
        }

        // After-deadline open (now >= T + B=70m, everyone finished) blocks further mid-exam append (§3.3)
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-too-late',
                expectedRevision: contestDoc.setConfig.revision,
                items: [{ pid: 100, points: 5 }],
                now: atMin(75),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('开放'),
        );
    });

    it('X18 / §3.3 / §3.4: supports named draw.pools without altering pools, rejects draft/unready problems and answers-opened latch, and enforces edit_content (not manage_exam_answers) on HTTP routes', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');

        // Configure named draw.pools: fixed=[2] (50 pts) + pool 'single-pool' ([1, 3, 4], draw 1 @ 50 pts) => 100 pts
        contestDoc.pids = [2, 1, 3, 4];
        contestDoc.setPoints = {
            2: { rawMax: 100, points: 50 },
            1: { rawMax: 100, points: 50 },
            3: { rawMax: 100, points: 50 },
            4: { rawMax: 100, points: 50 },
        };
        contestDoc.setConfig.settings.draw = {
            enabled: true,
            quotas: null,
            pools: [{ id: 'pool-a', name: '秘密单选池', kind: 'single', pids: [1, 3, 4], count: 1 }],
            redrawEachRound: true,
            allowRepeatAcrossRounds: false,
        };
        await coll('document').updateOne({ domainId, docType: 30, docId: tid }, { $set: clone(contestDoc) });

        // Student 51 opens before append -> gets fixed 2 + 1 from pool [1, 3, 4]
        const r51 = await openStudentRound(51, atMin(2));
        assert.equal(r51.paperPids.length, 2);
        assert.equal(r51.paperPids[0], 2);
        assert.equal([1, 3, 4].includes(r51.paperPids[1]), true);
        const drawn51 = [...r51.paperPids];

        // Reject draft problem and unready judge config problem
        problems.set(201, {
            docId: 201, pid: 'P201', title: 'Draft Q', content: 'Draft', problemKind: 'single',
            metadataStatus: 'draft', config: { type: 'objective', maxScore: 100, answers: { main: ['A', 100, { kind: 'single' }] } },
        });
        await assert.rejects(
            paperEditLib.previewMidExamAppend({
                domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 201, points: 10 }], now: atMin(5),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('草稿'),
        );
        problems.set(202, {
            docId: 202, pid: 'P202', title: 'Unready Code', content: 'Code', problemKind: 'programming',
            config: { type: 'default' }, // missing maxScore
        });
        await assert.rejects(
            paperEditLib.previewMidExamAppend({
                domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 202, points: 10 }], now: atMin(5),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('评测配置'),
        );

        // Append fixed problem 99 (10 pts) -> pool unchanged, r51 gets [2, 1, 99], new student 52 gets [2, drawnFromPool, 99]
        const poolPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 99, points: 10 }], now: atMin(10),
        });
        const resPool = await paperEditLib.applyMidExamAppend({
            domainId, tid, actorUid: 100, batchId: 'batch-pool-1', expectedRevision: 1,
            items: [{ pid: 99, points: 10 }], confirmFingerprint: poolPreview.fingerprint, now: atMin(10),
        });
        assert.equal(resPool.ok, true);
        assert.deepEqual(contestDoc.setConfig.settings.draw.pools, [
            { id: 'pool-a', name: '秘密单选池', kind: 'single', pids: [1, 3, 4], count: 1 },
        ]);
        const r51After = (await setRoundModel.listRounds(domainId, tid, 'u:51'))[0];
        assert.deepEqual(r51After.paperPids, [...drawn51, 99]);
        const r52 = await openStudentRound(52, atMin(12));
        assert.equal(r52.paperPids.length, 3);
        assert.equal(r52.paperPids[0], 2);
        assert.equal(r52.paperPids[2], 99);
        assert.equal([1, 3, 4].includes(r52.paperPids[1]), true);

        // Latched answersOpened blocks further mid-exam append even before T
        await coll('contest.examFeedbackFacts').insertOne({
            _id: new ObjectId(), domainId, tid, facts: { answersOpened: true }, updatedAt: atMin(14),
        });
        await assert.rejects(
            paperEditLib.previewMidExamAppend({
                domainId, tdoc: contestDoc as any, expectedRevision: 2, items: [{ pid: 100, points: 5 }], now: atMin(15),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('答案'),
        );
        coll('contest.examFeedbackFacts').docs = [];

        // HTTP routes enforce edit_content (manage_exam_answers alone must be rejected with PermissionError!)
        const Module = require('node:module');
        const originalLoad = Module._load;
        const routePath = require.resolve('../src/handler/teach-workbench.ts');
        const routes = new Map<string, any>();
        Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (parent?.filename === routePath) {
                if (request === '../lib/teach-workbench') return { buildTeachComposePayload: async () => ({}), buildTeachWorkbenchPayload: async () => ({}) };
                if (request === '../model/problem-access') return { assertProblemBankSelection: async () => undefined };
                if (request === '../lib/container-problem-kinds') return { assertContainerProblemKinds: async () => undefined };
                if (request === './contest') return { saveContestVisibility: async (_h: unknown, _t: unknown, _p: unknown, persist: (v: Record<string, unknown>) => Promise<ObjectId>) => persist({}) };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[routePath];
            const routeMod = require(routePath) as { apply: (ctx: any) => Promise<void> };
            await routeMod.apply({
                Route: (name: string, _p: string, HandlerClass: unknown) => { routes.set(name, HandlerClass); },
            });
            assert.ok(routes.has('teach_mid_exam_append_preview'));
            assert.ok(routes.has('teach_mid_exam_append'));

            // Collaborator with manage_exam_answers ONLY (NO edit_content) -> rejected on both preview & apply
            const answerMgrOnly = makeActor(209);
            collaborators.set(209, {
                uid: 209, active: true, preset: 'custom', capabilities: ['view_set', 'manage_exam_answers'],
            });
            const deniedPreview = new (routes.get('teach_mid_exam_append_preview'))();
            deniedPreview.domain = { _id: domainId };
            deniedPreview.user = answerMgrOnly;
            deniedPreview.request = { body: { expectedRevision: 2, items: [{ pid: 100, points: 5 }] } };
            deniedPreview.response = {};
            await assert.rejects(
                () => deniedPreview.post(domainId, 'exam', tid.toHexString()),
                (err: { name?: string }) => err.name === 'PermissionError',
            );

            const deniedApply = new (routes.get('teach_mid_exam_append'))();
            deniedApply.domain = { _id: domainId };
            deniedApply.user = answerMgrOnly;
            deniedApply.request = { body: { batchId: 'http-denied', expectedRevision: 2, items: [{ pid: 100, points: 5 }] } };
            deniedApply.response = {};
            await assert.rejects(
                () => deniedApply.post(domainId, 'exam', tid.toHexString()),
                (err: { name?: string }) => err.name === 'PermissionError',
            );

            // Collaborator with edit_content succeeds on preview & apply
            const contentEditor = makeActor(210);
            collaborators.set(210, {
                uid: 210, active: true, preset: 'custom', capabilities: ['view_set', 'edit_content'],
            });
            const okPreview = new (routes.get('teach_mid_exam_append_preview'))();
            okPreview.domain = { _id: domainId };
            okPreview.user = contentEditor;
            okPreview.request = { body: { expectedRevision: 2, items: [{ pid: 100, points: 5 }] } };
            okPreview.response = {};
            await okPreview.post(domainId, 'exam', tid.toHexString());
            assert.equal(okPreview.response.body.ok, true);
            assert.equal(okPreview.response.body.preview.addedPoints, 5);

            const okApply = new (routes.get('teach_mid_exam_append'))();
            okApply.domain = { _id: domainId };
            okApply.user = contentEditor;
            okApply.request = {
                body: {
                    batchId: 'http-batch-2',
                    expectedRevision: 2,
                    items: [{ pid: 100, points: 5 }],
                    confirmFingerprint: okPreview.response.body.preview.fingerprint,
                },
            };
            okApply.response = {};
            await okApply.post(domainId, 'exam', tid.toHexString());
            assert.equal(okApply.response.body.ok, true);
            assert.equal(okApply.response.body.revision, 3);

            // Verify oplog is sanitized (no statement content, no student names/answers)
            const appendLog = oplogs.find((entry) => entry.type === 'set.mid-exam-append' && entry.batchId === 'http-batch-2');
            assert.ok(appendLog);
            const serialized = JSON.stringify(appendLog);
            assert.equal(serialized.includes('Statement for'), false);
            assert.equal(serialized.includes('秘密单选池'), false);
        } finally {
            Module._load = originalLoad;
            delete require.cache[routePath];
        }
    });

    it('X18 review P0: recovers Window A (crash after insertOne before contest.edit on batch #1 with persistVisibility) and Window B (crash after contest.edit before contestUpdated=true)', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');
        await openStudentRound(61, atMin(2));

        // --- Window A: crash on batch #1 right after insertOne(batchDoc), before contest.edit ---
        // At this point contestDoc.midExamAppendCount is STILL undefined!
        const winAPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 1, items: [{ pid: 99, points: 10 }], now: atMin(5),
        });
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-win-a',
                expectedRevision: 1,
                items: [{ pid: 99, points: 10 }],
                confirmFingerprint: winAPreview.fingerprint,
                now: atMin(5),
                beforeContestEditHook: async () => {
                    throw new Error('simulated_crash_before_contest_edit');
                },
            }),
            /simulated_crash_before_contest_edit/,
        );
        assert.equal(contestDoc.midExamAppendCount, undefined);
        assert.deepEqual(contestDoc.pids, [1, 2]);

        // 1) readMidExamAppendContext MUST still surface pendingBatch even though midExamAppendCount is undefined!
        const ctxAfterWinA = await paperEditLib.readMidExamAppendContext(domainId, tid, contestDoc as any, atMin(6));
        assert.equal(ctxAfterWinA.pendingBatch?.batchId, 'batch-win-a');
        assert.equal(ctxAfterWinA.pendingBatch?.order, 1);

        // 2) Starting a different batchId while batch #1 is unfinished must fail cleanly (NOT E11000 duplicate order: 1!)
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-other-while-pending',
                expectedRevision: 1,
                items: [{ pid: 100, points: 5 }],
                now: atMin(6),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('未完成'),
        );

        // 3) Replaying batch-win-a MUST invoke persistVisibility, update contest, sync student 61, and complete
        let winAVisibilityCalls = 0;
        const winAResumed = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-win-a',
            expectedRevision: 1,
            items: [{ pid: 99, points: 10 }],
            now: atMin(7),
            persistVisibility: async (_tdoc, _pids, persist) => {
                winAVisibilityCalls += 1;
                return persist({ autoHideProblemPids: [1, 2, 99] });
            },
        });
        assert.equal(winAResumed.ok, true);
        if (!winAResumed.ok) throw new Error('expected winAResumed ok');
        assert.equal(winAVisibilityCalls, 1);
        assert.equal(winAResumed.resumed, true);
        assert.equal(winAResumed.revision, 2);
        assert.deepEqual(contestDoc.pids, [1, 2, 99]);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:61'))[0].paperPids, [1, 2, 99]);

        // --- Window B: crash right after contest.edit succeeds, before contestUpdated=true is written ---
        const winBPreview = await paperEditLib.previewMidExamAppend({
            domainId, tdoc: contestDoc as any, expectedRevision: 2, items: [{ pid: 100, points: 5 }], now: atMin(10),
        });
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-win-b',
                expectedRevision: 2,
                items: [{ pid: 100, points: 5 }],
                confirmFingerprint: winBPreview.fingerprint,
                now: atMin(10),
                persistVisibility: async (_tdoc, _pids, persist) => persist({ autoHidePendingPids: [100] }),
                afterContestEditHook: async () => {
                    throw new Error('simulated_crash_before_contest_updated_flag');
                },
            }),
            /simulated_crash_before_contest_updated_flag/,
        );
        assert.deepEqual(contestDoc.pids, [1, 2, 99, 100]);
        const winBStoredBefore = await coll('contest.midExamAppendBatches').findOne({ domainId, tid, batchId: 'batch-win-b' });
        assert.equal(winBStoredBefore?.contestUpdated, false);

        // Even before teacher replays, a new student opening a round sees pid 100 already on contestDoc and gets it!
        const r62BeforeReplay = await openStudentRound(62, atMin(11));
        assert.deepEqual(r62BeforeReplay.paperPids, [1, 2, 99, 100]);

        // Replaying batch-win-b MUST NOT fail with "题目 100 已在当前试卷中"; must flip contestUpdated=true, drain persistVisibility, and sync student 61!
        let winBVisibilityCalls = 0;
        const winBResumed = await paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 100,
            batchId: 'batch-win-b',
            expectedRevision: 2,
            items: [{ pid: 100, points: 5 }],
            now: atMin(12),
            persistVisibility: async (_tdoc, _pids, persist) => {
                winBVisibilityCalls += 1;
                return persist({ autoHidePendingPids: [], autoHideProblemPids: [1, 2, 99, 100] });
            },
        });
        assert.equal(winBResumed.ok, true);
        if (!winBResumed.ok) throw new Error('expected winBResumed ok');
        assert.equal(winBResumed.resumed, true);
        assert.equal(winBResumed.revision, 3);
        assert.equal(winBVisibilityCalls, 1);
        assert.equal(winBResumed.batch.contestUpdated, true);
        assert.ok(winBResumed.batch.completedAt instanceof Date);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:61'))[0].paperPids, [1, 2, 99, 100]);
        assert.deepEqual((await setRoundModel.listRounds(domainId, tid, 'u:62'))[0].paperPids, [1, 2, 99, 100]);
    });

    it('P1 review: configured OI/ACM HTTP mid-exam append routes validate container problem kinds as exam (matching contest.ts)', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');
        contestDoc.rule = 'oi';
        contestDoc.setConfig.purpose = 'contest';
        contestDoc.setConfig.settings.codePolicy = 'highest';
        await coll('document').updateOne({ domainId, docType: 30, docId: tid }, { $set: clone(contestDoc) });

        const Module = require('node:module');
        const originalLoad = Module._load;
        const routePath = require.resolve('../src/handler/teach-workbench.ts');
        const routes = new Map<string, any>();
        const observedKindTypes: string[] = [];
        Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (parent?.filename === routePath) {
                if (request === '../lib/teach-workbench') return { buildTeachComposePayload: async () => ({}), buildTeachWorkbenchPayload: async () => ({}) };
                if (request === '../model/problem-access') return { assertProblemBankSelection: async () => undefined };
                if (request === '../lib/container-problem-kinds') {
                    return {
                        assertContainerProblemKinds: async (_d: string, kindType: string) => {
                            observedKindTypes.push(kindType);
                        },
                    };
                }
                if (request === './contest') return { saveContestVisibility: async (_h: unknown, _t: unknown, _p: unknown, persist: (v: Record<string, unknown>) => Promise<ObjectId>) => persist({}) };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[routePath];
            const routeMod = require(routePath) as { apply: (ctx: any) => Promise<void> };
            await routeMod.apply({
                Route: (name: string, _p: string, HandlerClass: unknown) => { routes.set(name, HandlerClass); },
            });
            const actor = makeActor(100, { ownerPerm: true });
            const previewHandler = new (routes.get('teach_mid_exam_append_preview'))();
            previewHandler.domain = { _id: domainId };
            previewHandler.user = actor;
            previewHandler.request = { body: { expectedRevision: 1, items: [{ pid: 3, points: 10 }] } };
            previewHandler.response = {};
            await previewHandler.post(domainId, 'oi', tid.toHexString());
            assert.equal(previewHandler.response.body.ok, true);

            const applyHandler = new (routes.get('teach_mid_exam_append'))();
            applyHandler.domain = { _id: domainId };
            applyHandler.user = actor;
            applyHandler.request = {
                body: {
                    batchId: 'http-oi-objective-1',
                    expectedRevision: 1,
                    items: [{ pid: 3, points: 10 }],
                    confirmFingerprint: previewHandler.response.body.preview.fingerprint,
                },
            };
            applyHandler.response = {};
            await applyHandler.post(domainId, 'oi', tid.toHexString());
            assert.equal(applyHandler.response.body.ok, true);
            assert.equal(Array.isArray(applyHandler.response.body.batch.problems), true);
            assert.equal(applyHandler.response.body.batch.problems[0]?.docId, 3);
            assert.deepEqual(observedKindTypes, ['exam', 'exam']);
        } finally {
            Module._load = originalLoad;
            delete require.cache[routePath];
        }
    });

    it('CORE-06(a)(b) + CORE-10 + CORE-13(#1) + CORE-16: preview/skip for expired closed rounds, bounded concurrency & finalRounds projection, mandatory confirmFingerprint on new batch, and no phantom answersPublished', async () => {
        await linkActiveExamEvent('scheduled', 'krypton');
        contestDoc.setConfig.settings.personalLimit = { hours: 0.2, requireFullWindow: false }; // 12 min
        await coll('document').updateOne({ domainId, docType: 30, docId: tid }, { $set: clone(contestDoc) });

        // Student A (71): handed in at 8m, personal deadline 14m (expired at 20m!)
        const rA = await openStudentRound(71, atMin(2));
        await setRoundModel.handInRound(rA, contestDoc.setConfig.settings, atMin(8), T_END, { closeReason: 'student_hand_in' });
        // Student B (72): timed out at 14m (expired at 20m!)
        await openStudentRound(72, atMin(2));
        await setRoundModel.settleParticipantRounds(domainId, tid, 72, null, atMin(15));
        // Student C (73): started at 15m -> still answering at 20m (deadline 27m)
        await openStudentRound(73, atMin(15));
        // Student D (74): started at 15m, handed in at 18m -> active supplementable at 20m (deadline 27m)
        const rD = await openStudentRound(74, atMin(15));
        await setRoundModel.handInRound(rD, contestDoc.setConfig.settings, atMin(18), T_END, { closeReason: 'student_hand_in' });
        // Extra 10 answering students (80..89) to verify CORE-10 bounded concurrency (>1 and <=8)
        for (let uid = 80; uid < 90; uid++) {
            await openStudentRound(uid, atMin(15));
        }

        // CORE-16: phantom tdoc.answersPublished MUST NOT block preview/apply (only examFeedbackFacts.answersOpened does)
        (contestDoc as Record<string, unknown>).answersPublished = true;
        const preview = await paperEditLib.previewMidExamAppend({
            domainId,
            tdoc: contestDoc as any,
            expectedRevision: 1,
            items: [{ pid: 99, points: 10 }],
            now: atMin(20),
        });
        // CORE-06(a): ONLY Student D (74) is closedSupplementable; expired A (71) and timed-out B (72) MUST NOT be counted!
        assert.equal(preview.answeringCount, 11); // 73 + 80..89
        assert.equal(preview.closedSupplementableCount, 1); // ONLY 74
        assert.equal(preview.forcedSkippedCount, 0);

        // CORE-13(#1): Service MUST reject missing / blank confirmFingerprint for a brand-new batchId
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-no-fp',
                expectedRevision: 1,
                items: [{ pid: 99, points: 10 }],
                now: atMin(20),
            }),
            (err: { name?: string }) => err.name === 'ValidationError',
        );
        await assert.rejects(
            paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-blank-fp',
                expectedRevision: 1,
                items: [{ pid: 99, points: 10 }],
                confirmFingerprint: '   ',
                now: atMin(20),
            }),
            (err: { name?: string }) => err.name === 'ValidationError',
        );

        // CORE-13(#1): HTTP TeachMidExamAppendHandler.post MUST reject omitted / empty confirmFingerprint on new batchId
        const Module = require('node:module');
        const originalLoad = Module._load;
        const routePath = require.resolve('../src/handler/teach-workbench.ts');
        const routes = new Map<string, any>();
        Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (parent?.filename === routePath) {
                if (request === '../lib/teach-workbench') return { buildTeachComposePayload: async () => ({}), buildTeachWorkbenchPayload: async () => ({}) };
                if (request === '../model/problem-access') return { assertProblemBankSelection: async () => undefined };
                if (request === '../lib/container-problem-kinds') return { assertContainerProblemKinds: async () => undefined };
                if (request === './contest') return { saveContestVisibility: async (_h: unknown, _t: unknown, _p: unknown, persist: (v: Record<string, unknown>) => Promise<ObjectId>) => persist({}) };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[routePath];
            const routeMod = require(routePath) as { apply: (ctx: any) => Promise<void> };
            await routeMod.apply({
                Route: (name: string, _p: string, HandlerClass: unknown) => { routes.set(name, HandlerClass); },
            });
            const actor = makeActor(100, { ownerPerm: true });
            const missingFpReq = new (routes.get('teach_mid_exam_append'))();
            missingFpReq.domain = { _id: domainId };
            missingFpReq.user = actor;
            missingFpReq.request = {
                body: { batchId: 'http-no-fp', expectedRevision: 1, items: [{ pid: 99, points: 10 }] },
            };
            missingFpReq.response = {};
            await assert.rejects(
                () => missingFpReq.post(domainId, 'exam', tid.toHexString()),
                (err: { name?: string }) => err.name === 'ValidationError',
            );
        } finally {
            Module._load = originalLoad;
            delete require.cache[routePath];
        }

        // CORE-10: observe bounded concurrency and finalRounds projection during applyMidExamAppend
        let inFlight = 0;
        let peakInFlight = 0;
        const setRoundCacheId = require.resolve('../src/model/set-round.ts');
        const origSetRoundExports = require.cache[setRoundCacheId]!.exports;
        const origSync = setRoundModel.settleAndSyncMidExamBatchForParticipant;
        const roundsColl = coll('contest.rounds');
        const origFind = roundsColl.find.bind(roundsColl);
        const findCalls: Array<{ filter: Document; options?: { projection?: Document } }> = [];
        roundsColl.find = ((filter: Document = {}, options?: { projection?: Document }) => {
            findCalls.push({ filter, options });
            return origFind(filter);
        }) as typeof roundsColl.find;
        require.cache[setRoundCacheId]!.exports = {
            ...origSetRoundExports,
            settleAndSyncMidExamBatchForParticipant: async (...args: Parameters<typeof origSync>) => {
                inFlight += 1;
                if (inFlight > peakInFlight) peakInFlight = inFlight;
                await new Promise((resolve) => setTimeout(resolve, 10));
                try {
                    return await origSync(...args);
                } finally {
                    inFlight -= 1;
                }
            },
        };
        let applied: Awaited<ReturnType<typeof paperEditLib.applyMidExamAppend>>;
        try {
            applied = await paperEditLib.applyMidExamAppend({
                domainId,
                tid,
                actorUid: 100,
                batchId: 'batch-core-06-10',
                expectedRevision: 1,
                items: [{ pid: 99, points: 10 }],
                confirmFingerprint: preview.fingerprint,
                now: atMin(20),
            });
        } finally {
            require.cache[setRoundCacheId]!.exports = origSetRoundExports;
            roundsColl.find = origFind;
        }
        assert.equal(applied.ok, true);
        if (!applied.ok) throw new Error('expected ok');
        assert.ok(peakInFlight > 1, `expected bounded concurrent sync (>1), got ${peakInFlight}`);
        assert.ok(peakInFlight <= 8, `expected bounded concurrency <= RECALC_CONCURRENCY (8), got ${peakInFlight}`);

        // Verify finalRounds query used minimal projection
        const finalFind = findCalls.find((call) => call.options?.projection && 'appliedBatchIds' in call.options.projection);
        assert.ok(finalFind, 'expected finalRounds find() to pass minimal projection with appliedBatchIds');

        // CORE-06(b): Expired A (71) and timed-out B (72) MUST NOT have pid 99 stuffed into paperPids, and must record skippedAppendBatchIds
        const rAAfter = (await setRoundModel.listRounds(domainId, tid, 'u:71'))[0];
        const rBAfter = (await setRoundModel.listRounds(domainId, tid, 'u:72'))[0];
        const rDAfter = (await setRoundModel.listRounds(domainId, tid, 'u:74'))[0];
        assert.deepEqual(rAAfter.paperPids, [1, 2]);
        assert.deepEqual(rAAfter.skippedAppendBatchIds, ['batch-core-06-10']);
        assert.deepEqual(rBAfter.paperPids, [1, 2]);
        assert.deepEqual(rBAfter.skippedAppendBatchIds, ['batch-core-06-10']);
        assert.deepEqual(rDAfter.paperPids, [1, 2, 99]);
        assert.deepEqual(rDAfter.supplementPids, [99]);
        assert.equal(applied.batch.affectedRoundCount, 12); // 73 + 74 + 80..89
        assert.equal(applied.batch.supplementRoundCount, 1); // ONLY 74
        assert.equal(applied.batch.skippedForcedCount, 0); // expired/timeout must NOT be miscounted as forced!

        // CORE-06(b) reopen sync: when timed-out Student B (72) is later reopened via reopen_timeout_round,
        // the previously skipped batch MUST sync onto B's reopened round!
        const reopenB = await examControlModel.applyExamControlAction({
            domainId,
            tid,
            actor: makeActor(100, { ownerPerm: true }),
            targetUid: 72,
            operationId: 'op-reopen-b-72',
            action: 'reopen_timeout_round',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 20,
            now: atMin(21),
        });
        assert.equal(reopenB.ok, true);
        const rBAfterReopen = (await setRoundModel.listRounds(domainId, tid, 'u:72'))[0];
        assert.equal(rBAfterReopen.state, 'open');
        assert.deepEqual(rBAfterReopen.paperPids, [1, 2, 99]);
        assert.ok(rBAfterReopen.appliedBatchIds?.includes('batch-core-06-10'));
        assert.equal(rBAfterReopen.skippedAppendBatchIds, undefined);
        assert.equal(rBAfterReopen.supplementPids, undefined);
    });
});
