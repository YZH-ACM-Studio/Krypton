import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import {
    createDraftConfig,
    PERM,
    PRIV,
    STATUS,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import type { RoundDoc } from '../src/model/set-round';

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
        if (key === '$or') {
            return (expected as Document[]).some((branch) => matches(doc, branch));
        }
        const actual = readPath(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            return Object.entries(expected).every(([op, val]) => {
                if (op === '$lte') return +(actual as Date) <= +(val as Date);
                if (op === '$lt') return +(actual as Date) < +(val as Date);
                if (op === '$gte') return +(actual as Date) >= +(val as Date);
                if (op === '$gt') return +(actual as Date) > +(val as Date);
                if (op === '$in') return (val as unknown[]).some((item) => same(item, actual));
                if (op === '$ne') return !same(actual, val);
                if (op === '$exists') return val ? actual !== undefined : actual === undefined;
                if (op === '$not') {
                    const inner = val as Document;
                    if ('$elemMatch' in inner) {
                        const list = Array.isArray(actual) ? actual as Document[] : [];
                        return !list.some((item) => matches(item, inner.$elemMatch as Document));
                    }
                    return !matches({ [key]: actual }, { [key]: inner });
                }
                throw new Error(`unexpected filter ${op}`);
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

    async findOne(filter: Document, options?: { projection?: Document }) {
        const doc = this.docs.find((d) => matches(d, filter));
        if (!doc) return null;
        if (!options?.projection) return clone(doc);
        return clone(Object.fromEntries(
            Object.entries(options.projection).filter(([, inc]) => inc).map(([k]) => [k, doc[k]]),
        ));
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

    async findOneAndUpdate(filter: Document, update: Document) {
        const doc = this.docs.find((d) => matches(d, filter));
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
}

const collections = new Map<string, MemoryCollection>();
const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, new MemoryCollection());
    return collections.get(name)!;
};

const domainId = 'test-exam-control';
const tid = new ObjectId();
let contestDoc: Document;
const problems = new Map<number, Document>();
const statuses = new Map<number, Document>();
const collaborators = new Map<number, { active: boolean; preset: string; capabilities: TeachCollaboratorCapability[]; uid: number }>();
const oplogs: Array<{ type: string; data: unknown }> = [];
const persistedStatuses: Array<{ uid: number; projection: Document }> = [];
const lockoutInvalidations: Array<{ domainId: string; uids: number[] }> = [];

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

stub('../src/service/server.ts', { Handler: FakeHandler });
stub('../src/service/db.ts', { __esModule: true, default: { collection: coll } });
stub('../src/model/document.ts', {
    TYPE_CONTEST: 30,
    collStatus: coll('document.status'),
});
stub('../src/model/oplog.ts', {
    log: async (_handler: unknown, type: string, data: unknown) => {
        oplogs.push({ type, data: clone(data) });
    },
});
stub('../src/model/contest.ts', {
    RULES: {},
    get: async (d: string, id: ObjectId) => {
        assert.equal(d, domainId);
        assert.ok(id.equals(tid));
        return clone(contestDoc);
    },
    getStatus: async (_d: string, _id: ObjectId, uid: number) => {
        const stored = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid });
        if (stored) return stored;
        const legacy = statuses.get(uid);
        return legacy ? clone(legacy) : null;
    },
    isClientRequired: (doc: Document) => doc.entryMode === 'client_required',
    isClientFinished: (s: Document | null) => Boolean(s?.clientFinishedAt),
    clearClientFinished: async (_d: string, _id: ObjectId, uid: number) => {
        await coll('document.status').updateOne(
            { domainId, docType: 30, docId: tid, uid },
            { $unset: { clientFinishedAt: '', clientFinishedReason: '' } },
        );
    },
    persistSetParticipantStatus: async (_d: string, _id: ObjectId, uid: number, _teamId: ObjectId | null | undefined, projection: Document) => {
        persistedStatuses.push({ uid, projection: clone(projection) });
        await setRoundModel.acknowledgeParticipantStatus(_d, _id, uid, _teamId);
    },
});
stub('../src/model/contest-participation.ts', {
    getParticipationMode: () => contestDoc.participationMode ?? 'individual',
    isTeamBatchFinalizationPending: () => false,
});
stub('../src/model/contest-team.ts', {});
stub('../src/model/teach-collaborator.ts', {
    TEACH_COLLAB_DOC_TYPE_CONTEST: 30,
    TEACH_COLLAB_DOC_TYPE_TRAINING: 40,
    teachCollaboratorDocTypeFor: () => 30,
    getForUser: async (_d: string, _dt: number, _id: ObjectId, uid: number) => {
        const row = collaborators.get(uid);
        return row ? clone(row) : null;
    },
    isActiveCollaborator: async (_d: string, _dt: number, _id: ObjectId, uid: number) => Boolean(collaborators.get(uid)?.active),
    invalidateVigilLockoutCacheForUsers: (d: string, uids: readonly number[]) => {
        lockoutInvalidations.push({ domainId: d, uids: [...uids] });
    },
});
stub('../src/model/problem.ts', {
    __esModule: true,
    default: {
        claimStructureLockForSubmission: async (_d: string, pid: number) => clone(problems.get(pid)),
        getMulti: (_d: string, query: { docId: { $in: number[] } }) => ({
            toArray: async () => query.docId.$in.filter((p) => problems.has(p)).map((p) => ({ ...clone(problems.get(p)), docId: p })),
        }),
        getList: async (_d: string, pids: number[]) => Object.fromEntries(
            pids.map((pid) => [pid, { ...clone(problems.get(pid)), docId: pid }]),
        ),
        get: async (_d: string, pid: number) => clone(problems.get(pid)),
    },
});
stub('../src/model/record.ts', {
    __esModule: true,
    default: {
        coll: coll('record'),
        ensureManualSetAnswerRecord: async () => {},
    },
});

const setRoundModel = require('../src/model/set-round.ts') as typeof import('../src/model/set-round');
const examControlModel = require('../src/model/exam-control.ts') as typeof import('../src/model/exam-control');
const examControlHandlerModule = require('../src/handler/exam-control.ts') as typeof import('../src/handler/exam-control');

after(() => {
    for (const [id, prev] of originalCache) {
        if (prev) require.cache[id] = prev;
        else delete require.cache[id];
    }
});

let T_BEGIN: Date;
let T_END: Date;
const owner = makeActor(100, { ownerPerm: true });

beforeEach(() => {
    for (const c of collections.values()) c.docs = [];
    problems.clear();
    statuses.clear();
    collaborators.clear();
    oplogs.length = 0;
    persistedStatuses.length = 0;
    lockoutInvalidations.length = 0;

    // Anchor clock in the future so Date.now() never exceeds test deadlines inside saveOfficialKind/bindCodeSubmitToRound
    const futureBase = Math.max(Date.now() + 3_600_000, Date.parse('2027-01-10T09:00:00.000Z'));
    T_BEGIN = new Date(futureBase);
    T_END = new Date(futureBase + 3_600_000); // T = begin + 60m

    const cfg = createDraftConfig('exam');
    cfg.publication = 'published';
    cfg.settings.earlyHandIn = true;
    cfg.settings.retake.extra = 2;
    cfg.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
    cfg.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };

    contestDoc = {
        domainId,
        docId: tid,
        _id: tid,
        owner: 100,
        rule: 'exam',
        beginAt: T_BEGIN,
        endAt: T_END,
        entryMode: 'web',
        postExamBufferMinutes: 0,
        pids: [1, 2],
        score: { 1: 50, 2: 50 },
        setConfig: cfg,
    };

    problems.set(1, {
        docId: 1, pid: 'P1', title: 'Single Choice 1', content: 'Choose A',
        problemKind: 'single', config: { type: 'objective', maxScore: 100, answers: { main: ['A', 100, { kind: 'single' }] } },
    });
    problems.set(2, {
        docId: 2, pid: 'P2', title: 'Coding 2', content: 'Print 42',
        problemKind: 'programming', config: { maxScore: 100 },
    });
});

const atMin = (minutesFromBegin: number, extraMs = 0) => new Date(T_BEGIN.getTime() + minutesFromBegin * 60_000 + extraMs);

async function openStudentRound(uid: number, now: Date) {
    return setRoundModel.openOrResumeRound({
        domainId,
        tid,
        uid,
        settings: contestDoc.setConfig.settings,
        beginAt: T_BEGIN,
        endAt: T_END,
        clock: () => now,
        poolPids: [1, 2],
        poolKinds: new Map([[1, 'single'], [2, 'programming']]),
        randomInt: () => 0,
    });
}

describe('TIME.2 exam-control service: authorization, pause/resume, entry, and acceptance order (Q1, Q2, Q23, Q28, Q30, A01-A02, A36-A37, A47-A49, A54-A56, X09)', () => {
    it('A36 / A37: enforces manage_exam_answers live authorization and blocks immediately after revocation', async () => {
        const taActor = makeActor(201);
        collaborators.set(201, {
            uid: 201,
            active: true,
            preset: 'ta',
            capabilities: ['view_set', 'view_grades', 'view_roster', 'operate_runtime'],
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: taActor, targetUid: 10, operationId: 'op-ta-denied',
                action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
            }),
            { name: 'PermissionError' },
        );

        const examMgr = makeActor(202);
        collaborators.set(202, {
            uid: 202,
            active: true,
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        const paused = await examControlModel.applyExamControlAction({
            domainId, tid, actor: examMgr, targetUid: 10, operationId: 'op-mgr-1',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
        });
        assert.equal(paused.ok, true);
        assert.equal(paused.paused, true);
        assert.equal(paused.controlVersion, 1);

        // Revoke permission -> immediate rejection even on retry or next action
        collaborators.set(202, {
            uid: 202,
            active: false,
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: examMgr, targetUid: 10, operationId: 'op-mgr-2',
                action: 'resume', expectedControlVersion: 1, expectedRoundNo: null, now: atMin(11),
            }),
            { name: 'PermissionError' },
        );
    });

    it('A47 / A48 / A49 / Q28: pre-start pause blocks opening a round without starting personal limit; entry stays idempotent', async () => {
        contestDoc.setConfig.settings.personalLimit = { hours: 0.5, requireFullWindow: false }; // 30m

        // Pause before student even enters
        const p1 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 11, operationId: 'pre-pause-1',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(5),
        });
        assert.equal(p1.paused, true);
        assert.equal(p1.roundNo, null);

        // Student enters waiting room twice -> firstEnteredAt recorded once, pause preserved, no round created
        const e1 = await examControlModel.recordExamParticipantEntry(domainId, tid, 11, atMin(7));
        const e2 = await examControlModel.recordExamParticipantEntry(domainId, tid, 11, atMin(8));
        assert.equal(e1.newlyRecorded, true);
        assert.equal(e2.newlyRecorded, false);
        assert.equal(e2.firstEnteredAt.getTime(), atMin(7).getTime());

        // Cannot open round while paused (Q28)
        await assert.rejects(openStudentRound(11, atMin(9)), (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused');
        assert.equal(coll('contest.rounds').docs.length, 0);

        // A48: resumed at 10m, student clicks start at 15m -> 30m personal limit runs from 15m to 45m
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 11, operationId: 'pre-resume-1',
            action: 'resume', expectedControlVersion: 1, expectedRoundNo: null, now: atMin(10),
        });
        const opened = await openStudentRound(11, atMin(15));
        assert.equal(opened.roundNo, 1);
        assert.equal(opened.startedAt.getTime(), atMin(15).getTime());
        assert.equal(opened.baseDeadlineAt?.getTime(), atMin(45).getTime());

        // A49: another unstarted student paused until after T -> resumed after T cannot start or reopen
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 12, operationId: 'pre-pause-12',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(5),
        });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 12, operationId: 'pre-resume-12',
            action: 'resume', expectedControlVersion: 1, expectedRoundNo: null, now: atMin(65),
        });
        await assert.rejects(openStudentRound(12, atMin(65)));
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 12, operationId: 'reopen-unstarted-12',
                action: 'reopen_timeout_round', expectedControlVersion: 2, expectedRoundNo: 1, extendMinutes: 10, now: atMin(65),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_no_round_to_reopen',
        );
    });

    it('A01 / A02 / A54 / A55 / X09: repeated pause/resume preserves round, rejects stale pre-pause writes after immediate resume, and preserves pre-pause accepted saves & judge writebacks', async () => {
        const r = await openStudentRound(15, atMin(5));

        // Save op-accepted formally accepted BEFORE pause (controlVersion 0)
        const saveReq = {
            domainId, tid, round: r, roundId: r._id, uid: 15, kind: 'single' as const,
            settings: contestDoc.setConfig.settings, operationId: 'op-accepted-01', now: atMin(10),
            finalEnd: T_END, items: [{ pid: 1, body: { main: 'A' }, baseVersion: 0 }], expectedControlVersion: 0,
        };
        const savedBeforePause = await setRoundModel.saveOfficialKind(saveReq);
        assert.deepEqual(savedBeforePause.versions, { 1: 1 });

        // Code submission bound BEFORE pause
        const bound = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 15, 2, null, atMin(12), undefined, { expectedControlVersion: 0 });
        assert.ok(bound?.roundId?.equals(r._id));
        const codeRid = new ObjectId();
        await coll('record').insertOne({
            _id: codeRid, domainId, contest: tid, uid: 15, pid: 2, setRoundId: r._id,
            setAcceptedAt: bound!.acceptedAt, status: STATUS.STATUS_WAITING, score: 0,
        });

        // A01: pause (v1) -> resume (v2) -> pause (v3) -> resume (v4)
        const p1 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 15, operationId: 'p-1',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(30),
        });
        assert.equal(p1.controlVersion, 1);
        assert.equal(p1.paused, true);

        // While paused: unaccepted save, new code submit, pretest, and student hand-in are all rejected
        await assert.rejects(
            setRoundModel.saveOfficialKind({
                ...saveReq, operationId: 'op-during-pause', now: atMin(31),
                items: [{ pid: 1, body: { main: 'B' }, baseVersion: 1 }], expectedControlVersion: 1,
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            setRoundModel.bindCodeSubmitToRound(domainId, tid, 15, 2, null, atMin(31), undefined, { expectedControlVersion: 1 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            examControlModel.assertParticipantCanPretestInContest(domainId, tid, 15, null, { now: atMin(31), expectedControlVersion: 1 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            setRoundModel.handInRound(r, contestDoc.setConfig.settings, atMin(31), T_END, { closeReason: 'student_hand_in', expectedControlVersion: 1 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );

        // A54: retry of ALREADY-ACCEPTED save before pause succeeds even WHILE paused!
        const replayed = await setRoundModel.saveOfficialKind({ ...saveReq, now: atMin(32) });
        assert.deepEqual(replayed, savedBeforePause);

        // A54: judge completion writeback on code submitted before pause succeeds even WHILE paused!
        await coll('record').updateOne({ _id: codeRid }, { $set: { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: atMin(33) } });
        const projectedWhilePaused = await setRoundModel.projectParticipantStatus(domainId, tid, 15, null, r._id);
        assert.equal(projectedWhilePaused.score, 100); // 50 (objective) + 50 (code)

        // Immediately resume (v2): A55 -> late unaccepted request carrying stale v0 MUST STILL BE REJECTED!
        const res1 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 15, operationId: 'r-1',
            action: 'resume', expectedControlVersion: 1, expectedRoundNo: 1, now: atMin(40),
        });
        assert.equal(res1.controlVersion, 2);
        assert.equal(res1.paused, false);
        // A02: deadline stays unchanged at T (60m), never auto-compensated for the 10m pause
        assert.equal(res1.timeSnapshot.effectiveDeadline?.getTime(), T_END.getTime());

        await assert.rejects(
            setRoundModel.saveOfficialKind({
                ...saveReq, operationId: 'op-late-stale-v0', now: atMin(41),
                items: [{ pid: 1, body: { main: 'B' }, baseVersion: 1 }], expectedControlVersion: 0,
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_stale_version',
        );
        await assert.rejects(
            setRoundModel.bindCodeSubmitToRound(domainId, tid, 15, 2, null, atMin(41), undefined, { expectedControlVersion: 0 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_stale_version',
        );

        // Re-submitting with current controlVersion (v2) succeeds
        const freshSave = await setRoundModel.saveOfficialKind({
            ...saveReq, operationId: 'op-fresh-v2', now: atMin(42),
            items: [{ pid: 1, body: { main: 'B' }, baseVersion: 1 }], expectedControlVersion: 2,
        });
        assert.deepEqual(freshSave.versions, { 1: 2 });

        // Second pause/resume cycle (A01)
        const p2 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 15, operationId: 'p-2',
            action: 'pause', expectedControlVersion: 2, expectedRoundNo: 1, now: atMin(43),
        });
        const r2 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 15, operationId: 'r-2',
            action: 'resume', expectedControlVersion: 3, expectedRoundNo: 1, now: atMin(44),
        });
        assert.equal(p2.controlVersion, 3);
        assert.equal(r2.controlVersion, 4);
        assert.equal(r2.roundNo, 1);
    });
});

describe('TIME.2 exam-control service: extensions, reductions, reopen, undo, closeReason, and retakes (A03, A16-A35)', () => {
    it('A03 / A30 / A33 / A34 / A35: extends active round past T, stacks extensions, validates reductions, and respects extended deadline in save & bindCode', async () => {
        const rA = await openStudentRound(21, atMin(0));
        const rB = await openStudentRound(22, atMin(0));

        // A03: extend A by +20m at 50m -> 80m (T + 20m)
        const ext1 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 21, operationId: 'ext-21-1',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 20, now: atMin(50),
        });
        assert.equal(ext1.timeSnapshot.effectiveDeadline?.getTime(), atMin(80).getTime());

        // Idempotent retry at 52m with same operationId does NOT add another 20m
        const replay = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 21, operationId: 'ext-21-1',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 20, now: atMin(52),
        });
        assert.equal(replay.idempotentReplay, true);
        assert.equal(replay.timeSnapshot.effectiveDeadline?.getTime(), atMin(80).getTime());

        // Same operationId with different minutes -> conflict
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 21, operationId: 'ext-21-1',
                action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 30, now: atMin(52),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_operation_conflict',
        );

        // At 65m (past T=60m): A can still save & bind code; B is expired and settled with closeReason='timeout'
        const savedA = await setRoundModel.saveOfficialKind({
            domainId, tid, round: rA, roundId: rA._id, uid: 21, kind: 'single',
            settings: contestDoc.setConfig.settings, operationId: 'save-21-after-T', now: atMin(65),
            finalEnd: T_END, items: [{ pid: 1, body: { main: 'A' }, baseVersion: 0 }], expectedControlVersion: 1,
        });
        assert.deepEqual(savedA.versions, { 1: 1 });
        const boundA = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 21, 2, null, atMin(65), undefined, { expectedControlVersion: 1 });
        assert.ok(boundA?.roundId?.equals(rA._id));

        await setRoundModel.settleParticipant(domainId, tid, 22, { now: atMin(65) });
        const bRound = (await setRoundModel.listRounds(domainId, tid, 'u:22'))[0];
        assert.equal(bRound.state, 'closed');
        assert.equal(bRound.closeReason, 'timeout');
        assert.equal(rB._id.equals(bRound._id), true);

        // A33 / A34: reduce below D0 rejected; reduce target <= now rejected without closing round; valid reduce updates deadline
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 21, operationId: 'red-below-d0',
                action: 'reduce_deadline', expectedControlVersion: 1, expectedRoundNo: 1, targetDeadline: atMin(59), now: atMin(55),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_reduce_before_base',
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 21, operationId: 'red-not-future',
                action: 'reduce_deadline', expectedControlVersion: 1, expectedRoundNo: 1, targetDeadline: atMin(70), now: atMin(70),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_reduce_not_future',
        );
        const stillOpen = (await setRoundModel.listRounds(domainId, tid, 'u:21'))[0];
        assert.equal(stillOpen.state, 'open');
        assert.equal(stillOpen.effectiveDeadlineAt?.getTime(), atMin(80).getTime());

        const reduced = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 21, operationId: 'red-ok',
            action: 'reduce_deadline', expectedControlVersion: 1, expectedRoundNo: 1, targetDeadline: atMin(72), now: atMin(66),
        });
        assert.equal(reduced.timeSnapshot.effectiveDeadline?.getTime(), atMin(72).getTime());
    });

    it('A16 / A17 / A18 / A20 / A21 / A22 / A24 / A25 / A26 / A31: enforces reopen/undo eligibility, force-hand-in & legacy_unknown bans, feedback latches, and latest-round rule', async () => {
        // 1) A20 + A24: student hand-in with immediate code feedback & after_deadline objective (not yet open) -> undo succeeds & preserves answers
        const r1 = await openStudentRound(31, atMin(0));
        await setRoundModel.saveOfficialKind({
            domainId, tid, round: r1, roundId: r1._id, uid: 31, kind: 'single',
            settings: contestDoc.setConfig.settings, operationId: 's31-1', now: atMin(10),
            finalEnd: T_END, items: [{ pid: 1, body: { main: 'A' }, baseVersion: 0 }],
        });
        await setRoundModel.handInRound(r1, contestDoc.setConfig.settings, atMin(40), T_END, { closeReason: 'student_hand_in' });
        const closed31 = (await setRoundModel.listRounds(domainId, tid, 'u:31'))[0];
        assert.equal(closed31.closeReason, 'student_hand_in');

        const undone = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 31, operationId: 'undo-31',
            action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
        });
        assert.equal(undone.ok, true);
        assert.equal(undone.roundNo, 1);
        const reopened31 = (await setRoundModel.listRounds(domainId, tid, 'u:31'))[0];
        assert.equal(reopened31.state, 'open');
        assert.deepEqual(reopened31.paperPids, r1.paperPids);
        const revocation = {
            operationId: 'undo-31', roundNo: 1, roundId: r1._id.toHexString(), closedAt: closed31.closedAt!.toISOString(),
            controlVersion: 1, closeReason: 'student_hand_in',
        };
        assert.deepEqual((await examControlModel.getParticipantControl(domainId, tid, 31)).finishRevocation, revocation);
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 31, operationId: 'pause-after-undo-31',
            action: 'pause', expectedControlVersion: 1, expectedRoundNo: 1, now: atMin(43),
        });
        const later = (await examControlModel.listParticipantControls(domainId, tid, [31])).get(31);
        assert.equal(later?.controlVersion, 2);
        assert.deepEqual(later?.finishRevocation, revocation);
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 31, operationId: 'resume-after-undo-31',
            action: 'resume', expectedControlVersion: 2, expectedRoundNo: 1, now: atMin(44),
        });
        assert.equal((await setRoundModel.getOfficialAnswers(domainId, reopened31)).length, 1);

        // 2) A21: admin_force_hand_in works even while paused, and CANNOT be undone or reopened via timeout/extend
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 32, operationId: 'p-32',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(0),
        });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 32, operationId: 'r-32',
            action: 'resume', expectedControlVersion: 1, expectedRoundNo: null, now: atMin(1),
        });
        const r32 = await openStudentRound(32, atMin(2));
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 32, operationId: 'p2-32',
            action: 'pause', expectedControlVersion: 2, expectedRoundNo: 1, now: atMin(5),
        });
        await setRoundModel.handInRound(r32, contestDoc.setConfig.settings, atMin(10), T_END, {
            closeReason: 'admin_force_hand_in', bypassControlChecks: true,
        });
        const forced32 = (await setRoundModel.listRounds(domainId, tid, 'u:32'))[0];
        assert.equal(forced32.closeReason, 'admin_force_hand_in');

        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 32, operationId: 'undo-32',
                action: 'undo_hand_in', expectedControlVersion: 3, expectedRoundNo: 1, now: atMin(12),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_force_hand_in_irreversible',
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 32, operationId: 'reopen-32',
                action: 'reopen_timeout_round', expectedControlVersion: 3, expectedRoundNo: 1, extendMinutes: 10, now: atMin(12),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_force_hand_in_irreversible',
        );

        // 3) Legacy unknown closeReason (missing closeReason on closed round) -> rejected
        const legacyDoc: RoundDoc = {
            _id: new ObjectId(), domainId, tid, participantKey: 'u:33', roundNo: 1, state: 'closed',
            startedAt: atMin(0), closedAt: atMin(20), paperPids: [1, 2], total: 0, passed: false, detail: {},
        };
        await coll('contest.rounds').insertOne(legacyDoc);
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 33, operationId: 'undo-33',
                action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(25),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_close_reason_unknown',
        );

        // 4) A22: persisted round feedback latch blocks undo even after teacher changes setting to reveal='none'
        const r34 = await openStudentRound(34, atMin(0));
        await setRoundModel.handInRound(r34, contestDoc.setConfig.settings, atMin(20), T_END, { closeReason: 'student_hand_in' });
        await examControlModel.markRoundFeedbackOpened(domainId, tid, 34, 1, { objectiveNewFeedbackOpened: true }, atMin(20));
        contestDoc.setConfig.settings.feedback.objective = { when: 'after_release', reveal: 'none' };
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 34, operationId: 'undo-34',
                action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(22),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_objective_feedback_opened',
        );
        contestDoc.setConfig.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };

        // 5) A25 / A26: round 1 closed (higher score), round 2 opened -> rejecting round 1 preserves round 2
        const r35a = await openStudentRound(35, atMin(0));
        await setRoundModel.saveOfficialKind({
            domainId, tid, round: r35a, roundId: r35a._id, uid: 35, kind: 'single',
            settings: contestDoc.setConfig.settings, operationId: 's35-1', now: atMin(5),
            finalEnd: T_END, items: [{ pid: 1, body: { main: 'A' }, baseVersion: 0 }],
        });
        await setRoundModel.handInRound(r35a, contestDoc.setConfig.settings, atMin(10), T_END, { closeReason: 'student_hand_in' });
        const r35b = await openStudentRound(35, atMin(12));
        assert.equal(r35b.roundNo, 2);
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 35, operationId: 'undo-35-r1',
                action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(15),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_not_latest_round',
        );
        const rounds35 = await setRoundModel.listRounds(domainId, tid, 'u:35');
        assert.equal(rounds35.filter((x) => x.state === 'open').length, 1);
        assert.equal(rounds35.find((x) => x.roundNo === 2)?.state, 'open');

        // 6) A18 + A31: buffer 5m allows timeout reopen at 63m with +10m -> 73m; once buffer passes and after-deadline opens (A17), blocked!
        contestDoc.postExamBufferMinutes = 5;
        // Close student 31 and 35 round 2 so only student 36 is checked
        await setRoundModel.handInRound(reopened31, contestDoc.setConfig.settings, atMin(50), T_END, { closeReason: 'student_hand_in' });
        await setRoundModel.handInRound(r35b, contestDoc.setConfig.settings, atMin(50), T_END, { closeReason: 'student_hand_in' });
        await openStudentRound(36, atMin(0));
        await setRoundModel.settleParticipant(domainId, tid, 36, { now: atMin(61) });
        const reopened36 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 36, operationId: 'reopen-36',
            action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(63),
        });
        assert.equal(reopened36.ok, true);
        assert.equal((await examControlModel.getParticipantControl(domainId, tid, 36)).finishRevocation?.closeReason, 'timeout');
        assert.equal(reopened36.timeSnapshot.effectiveDeadline?.getTime(), atMin(73).getTime());
        assert.equal((await setRoundModel.listRounds(domainId, tid, 'u:36'))[0].state, 'open');

        // After 73m (everyone finished & buffer 65m passed) -> A17 blocks reopening another timed-out student 37
        const r37 = await openStudentRound(37, atMin(0));
        await setRoundModel.settleParticipant(domainId, tid, 37, { now: atMin(60) });
        assert.ok(r37);
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 37, operationId: 'reopen-37-late',
                action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(74),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_after_deadline_feedback_opened',
        );
    });

    it('carries the exact pre-upgrade client finish stamp through undo and later controls', async () => {
        contestDoc.entryMode = 'client_required';
        const round = await openStudentRound(31, atMin(0));
        await setRoundModel.handInRound(round, contestDoc.setConfig.settings, atMin(40), T_END, { closeReason: 'student_hand_in' });
        statuses.set(31, { clientFinishedAt: atMin(40), clientFinishedSessionId: 'ses_finished' });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 31, operationId: 'undo-31',
            action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
        });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 31, operationId: 'pause-after-undo-31',
            action: 'pause', expectedControlVersion: 1, expectedRoundNo: 1, now: atMin(43),
        });
        const control = await examControlModel.getParticipantControl(domainId, tid, 31);
        assert.equal(control.controlVersion, 2);
        assert.equal(control.finishRevocation?.sessionId, 'ses_finished');
        assert.equal(control.finishRevocation?.roundId, round._id.toHexString());
    });

    it('supports legacy rule=exam pause, extension, reduction, student_hand_in undo (respecting examShowVerdict Q18), and admin_force_hand_in ban', async () => {
        delete contestDoc.setConfig;
        contestDoc.rule = 'exam';
        contestDoc.postExamBufferMinutes = 5;
        contestDoc.examShowVerdict = false;

        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 41, attend: 1,
            startAt: atMin(0), paperFinalizedAt: atMin(40), examAttemptsUsed: 1, closeReason: 'student_hand_in',
        });

        const undone = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 41, operationId: 'legacy-undo-41',
            action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
        });
        assert.equal(undone.ok, true);
        const afterUndo = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid: 41 });
        assert.equal(afterUndo?.paperFinalizedAt, undefined);
        assert.equal(afterUndo?.examAttemptsUsed, 0);

        // Extend active legacy exam to 75m
        const ext = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 41, operationId: 'legacy-ext-41',
            action: 'extend_deadline', expectedControlVersion: 1, expectedRoundNo: 1, extendMinutes: 15, now: atMin(45),
        });
        assert.equal(ext.timeSnapshot.effectiveDeadline?.getTime(), atMin(75).getTime());

        // Reduce legacy extended deadline back to 65m
        const reduced = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 41, operationId: 'legacy-red-41',
            action: 'reduce_deadline', expectedControlVersion: 2, expectedRoundNo: 1, targetDeadline: atMin(65), now: atMin(46),
        });
        assert.equal(reduced.timeSnapshot.effectiveDeadline?.getTime(), atMin(65).getTime());

        // Legacy admin_force_hand_in cannot be undone
        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 42, attend: 1,
            startAt: atMin(0), paperFinalizedAt: atMin(40), examAttemptsUsed: 1, closeReason: 'admin_force_hand_in',
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 42, operationId: 'legacy-undo-42',
                action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_force_hand_in_irreversible',
        );

        // Legacy examShowVerdict !== false reveals objective verdicts immediately upon finalize -> Q18 blocks undo
        contestDoc.examShowVerdict = true;
        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 43, attend: 1,
            startAt: atMin(0), paperFinalizedAt: atMin(40), examAttemptsUsed: 1, closeReason: 'student_hand_in',
        });
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 43, operationId: 'legacy-undo-43-verdict',
                action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_objective_feedback_opened',
        );
    });

    it('A23 / A27 / A28 / A29 / A32 / A40 / A51 / A56: covers code after_round latch, retake boundary T, long buffer reopen preserving issuedStatements, atomic resume+extend, partial auto-save, and pretest gate', async () => {
        // 1) A23: code after_round feedback latched upon timeout even if teacher later hides it back to after_deadline
        contestDoc.setConfig.settings.feedback.code = { when: 'after_round', reveal: 'full', afterDeadline: 'same' };
        contestDoc.postExamBufferMinutes = 15;
        const r61 = await openStudentRound(61, atMin(0));
        await setRoundModel.settleParticipant(domainId, tid, 61, { now: atMin(61) });
        // Teacher hides code feedback after round closed (without student ever viewing)
        contestDoc.setConfig.settings.feedback.code = { when: 'after_deadline', reveal: 'full', afterDeadline: 'same' };
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 61, operationId: 'a23-reopen-61',
                action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(62),
            }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_code_feedback_opened',
        );
        assert.ok(r61);

        // Reset feedback for subsequent scenarios
        contestDoc.setConfig.settings.feedback.code = { when: 'immediate', reveal: 'full', afterDeadline: 'same' };

        // 2) A32: 15m buffer, student 62 times out at 60m, reopened at 72m with +10m -> deadline 82m (wait NOT deducted), issuedStatements & saved answer preserved
        const r62 = await openStudentRound(62, atMin(0));
        const origIssued62 = { ...(r62.issuedStatements ?? {}) };
        assert.ok(Object.keys(origIssued62).length === 2);
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 62, roundId: r62._id, kind: 'single', operationId: 'a32-save-62',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            round: r62, settings: contestDoc.setConfig.settings, now: atMin(10), finalEnd: T_END,
        });
        await setRoundModel.settleParticipant(domainId, tid, 62, { now: atMin(60) });
        const reopened62 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 62, operationId: 'a32-reopen-62',
            action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(72),
        });
        assert.equal(reopened62.timeSnapshot.effectiveDeadline?.getTime(), atMin(82).getTime());
        const afterReopen62 = (await setRoundModel.listRounds(domainId, tid, 'u:62'))[0];
        assert.deepEqual(afterReopen62.issuedStatements, origIssued62);
        const saved62 = await setRoundModel.getOfficialAnswers(domainId, afterReopen62);
        assert.deepEqual(saved62[0]?.body, { main: 'A' });
        await setRoundModel.handInRound(afterReopen62, contestDoc.setConfig.settings, atMin(73), T_END, { closeReason: 'student_hand_in' });

        // 3) A27: round 1 extended to 80m, handed in at 65m (> T=60m) with retake.extra=2 -> cannot open round 2
        const r63 = await openStudentRound(63, atMin(0));
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 63, operationId: 'a27-ext-63',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 20, now: atMin(50),
        });
        await setRoundModel.handInRound(r63, contestDoc.setConfig.settings, atMin(65), T_END, { closeReason: 'student_hand_in' });
        await assert.rejects(
            openStudentRound(63, atMin(66)),
            (err: { name?: string }) => err.name === 'ValidationError',
        );

        // 4) A28: round 1 extended to 80m, handed in at 50m (< T), round 2 opened at 52m -> deadline is T (60m), NOT 80m
        const r64a = await openStudentRound(64, atMin(0));
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 64, operationId: 'a28-ext-64',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 20, now: atMin(40),
        });
        await setRoundModel.handInRound(r64a, contestDoc.setConfig.settings, atMin(50), T_END, { closeReason: 'student_hand_in' });
        const r64b = await openStudentRound(64, atMin(52));
        assert.equal(r64b.roundNo, 2);
        assert.equal(r64b.baseDeadlineAt?.getTime(), T_END.getTime());
        assert.equal(r64b.effectiveDeadlineAt, undefined);

        // 5) A29: retake requires full 20m window; round 1 extended to 80m, handed in at 50m -> only 10m left before T -> denied
        const prevPersonalLimit = { ...contestDoc.setConfig.settings.personalLimit };
        const prevRetake = { ...contestDoc.setConfig.settings.retake };
        contestDoc.setConfig.settings.personalLimit = { hours: 1 / 3, requireFullWindow: true };
        contestDoc.setConfig.settings.retake = { ...prevRetake, extra: 2, requireFullWindow: true };
        const r65 = await openStudentRound(65, atMin(0));
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 65, operationId: 'a29-ext-65',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 60, now: atMin(15),
        });
        await setRoundModel.handInRound(r65, contestDoc.setConfig.settings, atMin(50), T_END, { closeReason: 'student_hand_in' });
        await assert.rejects(
            openStudentRound(65, atMin(50)),
            (err: { name?: string }) => err.name === 'ValidationError',
        );
        contestDoc.setConfig.settings.personalLimit = prevPersonalLimit;
        contestDoc.setConfig.settings.retake = prevRetake;

        // 6) A40 / A51 / A56 + Pretest gate: teacher pauses, proctor atomically resumes + extends 5m; partial auto-save keeps accepted objective & rejects unaccepted code/pretest while paused
        const proctor = makeActor(205);
        collaborators.set(205, {
            uid: 205, active: true, preset: 'custom', capabilities: ['view_set', 'manage_exam_answers'],
        });
        const r66 = await openStudentRound(66, atMin(0));
        // Objective auto-save accepted BEFORE pause
        const objSaved = await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 66, roundId: r66._id, kind: 'single', operationId: 'a56-obj-66',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            expectedControlVersion: 0,
            round: r66, settings: contestDoc.setConfig.settings, now: atMin(59), finalEnd: T_END,
        });
        assert.deepEqual(objSaved.changed, [1]);

        // Teacher pauses
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 66, operationId: 'a40-pause-66',
            action: 'pause', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(59, 10_000),
        });

        // Double pause rejected; extraneous param rejected
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 66, operationId: 'a40-double-pause-66',
                action: 'pause', expectedControlVersion: 1, expectedRoundNo: 1, now: atMin(59, 11_000),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('已处于暂停状态'),
        );

        // Code submit & pretest rejected while paused (A56)
        await assert.rejects(
            setRoundModel.bindCodeSubmitToRound(domainId, tid, 66, 2, null, atMin(59, 15_000), undefined, { expectedControlVersion: 1 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            examControlModel.assertParticipantCanPretestInContest(domainId, tid, 66, null, { now: atMin(59, 15_000), expectedControlVersion: 1 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_paused',
        );
        // Accepted objective save still replays while paused
        const objReplay = await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 66, roundId: r66._id, kind: 'single', operationId: 'a56-obj-66',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            expectedControlVersion: 0,
            round: r66, settings: contestDoc.setConfig.settings, now: atMin(59, 16_000), finalEnd: T_END,
        });
        assert.deepEqual(objReplay.versions, objSaved.versions);

        // Proctor atomically resumes + extends 5m (A40 / A51)
        const resumedExt = await examControlModel.applyExamControlAction({
            domainId, tid, actor: proctor, targetUid: 66, operationId: 'a40-resume-ext-66',
            action: 'resume', expectedControlVersion: 1, expectedRoundNo: 1, extendMinutes: 5, now: atMin(59, 20_000),
        });
        assert.equal(resumedExt.paused, false);
        assert.equal(resumedExt.controlVersion, 2);
        assert.equal(resumedExt.timeSnapshot.effectiveDeadline?.getTime(), atMin(65).getTime());

        // Resume again when already not paused is rejected
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: proctor, targetUid: 66, operationId: 'a40-double-resume-66',
                action: 'resume', expectedControlVersion: 2, expectedRoundNo: 1, now: atMin(59, 21_000),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('未处于暂停状态'),
        );

        // Snapshot recentOps distinguishes owner (100) and proctor (205)
        const snap66 = await examControlModel.readStudentControlSnapshot(domainId, tid, 66, { now: atMin(59, 25_000) });
        assert.deepEqual(snap66.recentOps.map((op) => op.actorUid).sort((a, b) => a - b), [100, 205]);

        // After resume, stale pre-pause pretest version rejected, current version allowed, code submit allowed up to 65m
        await assert.rejects(
            examControlModel.assertParticipantCanPretestInContest(domainId, tid, 66, null, { now: atMin(61), expectedControlVersion: 0 }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_stale_version',
        );
        await examControlModel.assertParticipantCanPretestInContest(domainId, tid, 66, null, { now: atMin(61), expectedControlVersion: 2 });
        const bound66 = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 66, 2, null, atMin(62), undefined, { expectedControlVersion: 2 });
        assert.ok(bound66?.roundId?.equals(r66._id));

        // Network wait blocks pretest too
        await examControlModel.updateParticipantNetworkWait(domainId, tid, 66, {
            waiting: true, reason: 'extend_lock_expired_pending', obscurePaper: true,
        }, 205, atMin(62, 500));
        await assert.rejects(
            examControlModel.assertParticipantCanPretestInContest(domainId, tid, 66, null, { now: atMin(62, 1000) }),
            (err: { controlCode?: string; code?: number }) => err.code === 403 && err.controlCode === 'exam_control_network_wait',
        );
    });

    it('exposes HTTP GET/POST /teach/:type/:id/exam-control endpoints gated by manage_exam_answers with aliases, validation, and sanitized audit logging', async () => {
        const routes = new Map<string, { path: string; HandlerClass: any }>();
        await examControlHandlerModule.apply({
            Route: (name: string, path: string, HandlerClass: unknown) => {
                routes.set(name, { path, HandlerClass });
            },
        } as any);
        assert.ok(routes.has('teach_exam_control_get'));
        assert.ok(routes.has('teach_exam_control_action'));

        const mgr = makeActor(301);
        const taWithoutCap = makeActor(302);
        collaborators.set(301, {
            uid: 301,
            active: true,
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        collaborators.set(302, {
            uid: 302,
            active: true,
            preset: 'ta',
            capabilities: ['view_set', 'operate_runtime'],
        });

        // Unauthorized collaborator rejected on both GET and POST
        const deniedGet = new (routes.get('teach_exam_control_get')!.HandlerClass)();
        deniedGet.domain = { _id: domainId };
        deniedGet.user = taWithoutCap;
        deniedGet.request = { params: { type: 'exam', id: tid.toHexString(), uid: '51' }, query: {} };
        deniedGet.response = {};
        await assert.rejects(
            () => deniedGet.get(),
            (err: { name?: string }) => err.name === 'PermissionError',
        );

        const deniedPost = new (routes.get('teach_exam_control_action')!.HandlerClass)();
        deniedPost.domain = { _id: domainId };
        deniedPost.user = taWithoutCap;
        deniedPost.request = {
            params: { type: 'exam', id: tid.toHexString() },
            body: { operationId: 'denied-op', targetUid: 51, action: 'pause', expectedControlVersion: 0, expectedRoundNo: null },
        };
        deniedPost.response = {};
        await assert.rejects(
            () => deniedPost.post(),
            (err: { name?: string }) => err.name === 'PermissionError',
        );

        // Practice type rejected on both GET and POST
        const practiceGet = new (routes.get('teach_exam_control_get')!.HandlerClass)();
        practiceGet.domain = { _id: domainId };
        practiceGet.user = owner;
        practiceGet.request = { params: { type: 'practice', id: tid.toHexString(), uid: '51' }, query: {} };
        practiceGet.response = {};
        await assert.rejects(
            () => practiceGet.get(),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('练习不支持单人作答控制'),
        );

        // Authorized GET
        const getHandler = new (routes.get('teach_exam_control_get')!.HandlerClass)();
        getHandler.domain = { _id: domainId };
        getHandler.user = mgr;
        getHandler.request = { params: { type: 'exam', id: tid.toHexString(), uid: '51' }, query: {} };
        getHandler.response = {};
        await getHandler.get();
        assert.equal(getHandler.response.body.uid, 51);
        assert.equal(getHandler.response.body.controlVersion, 0);
        assert.equal(getHandler.response.body.paused, false);

        // Authorized POST pause
        const postHandler = new (routes.get('teach_exam_control_action')!.HandlerClass)();
        postHandler.domain = { _id: domainId };
        postHandler.user = mgr;
        postHandler.request = {
            params: { type: 'exam', id: tid.toHexString() },
            body: {
                operationId: 'http-op-1',
                targetUid: 51,
                action: 'pause',
                expectedControlVersion: 0,
                expectedRoundNo: null,
            },
        };
        postHandler.response = {};
        await postHandler.post();
        assert.equal(postHandler.response.body.ok, true);
        assert.equal(postHandler.response.body.result.paused, true);
        assert.equal(postHandler.response.body.result.controlVersion, 1);

        // Alias action 'extend' works on open round & invalid extendMinutes rejected
        await openStudentRound(52, atMin(0));
        const extHandler = new (routes.get('teach_exam_control_action')!.HandlerClass)();
        extHandler.domain = { _id: domainId };
        extHandler.user = mgr;
        extHandler.request = {
            params: { type: 'exam', id: tid.toHexString() },
            body: {
                operationId: 'http-op-ext-52',
                targetUid: 52,
                action: 'extend',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                extendMinutes: 10,
            },
        };
        extHandler.response = {};
        await extHandler.post();
        assert.equal(extHandler.response.body.result.action, 'extend_deadline');
        assert.equal(extHandler.response.body.result.timeSnapshot.effectiveDeadline.getTime(), atMin(70).getTime());

        // Extraneous parameter on pause rejected
        const badPause = new (routes.get('teach_exam_control_action')!.HandlerClass)();
        badPause.domain = { _id: domainId };
        badPause.user = mgr;
        badPause.request = {
            params: { type: 'exam', id: tid.toHexString() },
            body: {
                operationId: 'http-op-bad-pause',
                targetUid: 52,
                action: 'pause',
                expectedControlVersion: 1,
                expectedRoundNo: 1,
                extendMinutes: 5,
            },
        };
        badPause.response = {};
        await assert.rejects(
            () => badPause.post(),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('不接受时间调整参数'),
        );

        // Audit logs contain action metadata without sensitive content
        const pauseLog = oplogs.find((entry) => entry.type === 'exam_control.pause');
        assert.ok(pauseLog);
        const serializedLog = JSON.stringify(pauseLog.data);
        assert.equal(serializedLog.includes('Choose A'), false);
        assert.equal(serializedLog.includes('Print 42'), false);
        assert.equal(serializedLog.includes('studentName'), false);
    });

    it('rejects team contests, unsupported legacy non-exam rules, and unpublished/unscheduled drafts consistently on both GET and POST (never raw TypeError)', async () => {
        const routes = new Map<string, { path: string; HandlerClass: any }>();
        await examControlHandlerModule.apply({
            Route: (name: string, path: string, HandlerClass: unknown) => {
                routes.set(name, { path, HandlerClass });
            },
        } as any);

        const runGet = async (type = 'exam') => {
            const h = new (routes.get('teach_exam_control_get')!.HandlerClass)();
            h.domain = { _id: domainId };
            h.user = owner;
            h.request = { params: { type, id: tid.toHexString(), uid: '51' }, query: {} };
            h.response = {};
            await h.get();
            return h.response.body;
        };

        // 1) Team contest rejected on BOTH readStudentControlSnapshot (GET) and applyExamControlAction (POST)
        contestDoc.participationMode = 'team';
        await assert.rejects(
            examControlModel.readStudentControlSnapshot(domainId, tid, 51, { now: atMin(10) }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('团队赛不支持单人作答控制'),
        );
        await assert.rejects(
            runGet('exam'),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('团队赛不支持单人作答控制'),
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 51, operationId: 'team-deny',
                action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('团队赛不支持单人作答控制'),
        );
        delete contestDoc.participationMode;

        // 2) Legacy non-exam contests (acm / homework without setConfig) rejected on BOTH GET and POST
        const savedConfig = contestDoc.setConfig;
        delete contestDoc.setConfig;
        for (const legacyRule of ['acm', 'homework'] as const) {
            contestDoc.rule = legacyRule;
            await assert.rejects(
                examControlModel.readStudentControlSnapshot(domainId, tid, 51, { now: atMin(10) }),
                (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('当前题目集不支持单人作答控制'),
            );
            await assert.rejects(
                runGet(legacyRule),
                (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('当前题目集不支持单人作答控制'),
            );
            await assert.rejects(
                examControlModel.applyExamControlAction({
                    domainId, tid, actor: owner, targetUid: 51, operationId: `legacy-${legacyRule}-deny`,
                    action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
                }),
                (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('当前题目集不支持单人作答控制'),
            );
        }

        // 3) Unscheduled / unpublished configured draft fails closed with Chinese ValidationError (never raw TypeError)
        contestDoc.rule = 'exam';
        contestDoc.setConfig = { ...savedConfig, publication: 'draft' };
        contestDoc.endAt = undefined;
        await assert.rejects(
            examControlModel.readStudentControlSnapshot(domainId, tid, 51, { now: atMin(10) }),
            (err: { name?: string }) => err.name === 'ValidationError',
        );
        await assert.rejects(
            runGet('exam'),
            (err: { name?: string }) => err.name === 'ValidationError',
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 51, operationId: 'draft-unscheduled-deny',
                action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
            }),
            (err: { name?: string }) => err.name === 'ValidationError',
        );

        // Even scheduled draft (publication='draft' with valid endAt) is rejected
        contestDoc.endAt = T_END;
        await assert.rejects(
            examControlModel.readStudentControlSnapshot(domainId, tid, 51, { now: atMin(10) }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('发布'),
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 51, operationId: 'draft-scheduled-deny',
                action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('发布'),
        );

        // Published contest with missing endAt still throws ValidationError, never raw TypeError
        contestDoc.setConfig = { ...savedConfig, publication: 'published' };
        contestDoc.endAt = undefined;
        await assert.rejects(
            examControlModel.readStudentControlSnapshot(domainId, tid, 51, { now: atMin(10) }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('截止时间'),
        );
        await assert.rejects(
            examControlModel.applyExamControlAction({
                domainId, tid, actor: owner, targetUid: 51, operationId: 'missing-end-deny',
                action: 'pause', expectedControlVersion: 0, expectedRoundNo: null, now: atMin(10),
            }),
            (err: { name?: string; params?: unknown[] }) => err.name === 'ValidationError' && JSON.stringify(err.params).includes('截止时间'),
        );
    });

    it('Q20 / A28: legacy rule=exam retake via PaperStartHandler clears round-1 effectiveDeadlineAt, closeReason, and reopenedAt so round 2 ends at T', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const paperPath = require.resolve('../src/handler/paper.ts');
        const hydroError = require('../src/error.ts');
        const routes: Record<string, any> = {};

        const liveBegin = new Date(Date.now() - 30 * 60_000);
        const liveEnd = new Date(Date.now() + 30 * 60_000);
        delete contestDoc.setConfig;
        contestDoc.rule = 'exam';
        contestDoc.beginAt = liveBegin;
        contestDoc.endAt = liveEnd;
        contestDoc.examPassScore = 60;
        contestDoc.examAttemptLimit = 2;
        contestDoc.examShowVerdict = false;

        // Round 1 started, extended +20m via exam-control, then finalized (failed with score=40) with closeReason & reopenedAt
        const r1Start = new Date(liveBegin.getTime() + 5 * 60_000);
        await coll('document.status').insertOne({
            domainId,
            docType: 30,
            docId: tid,
            uid: 71,
            attend: 1,
            startAt: r1Start,
            reopenedAt: new Date(r1Start.getTime() + 60_000),
            score: 40,
            journal: [],
        });
        const ext = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 71, operationId: 'legacy-r1-ext-71',
            action: 'extend_deadline', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 20, now: new Date(),
        });
        assert.equal(ext.timeSnapshot.effectiveDeadline?.getTime(), liveEnd.getTime() + 20 * 60_000);

        // Finalize round 1 (student hand-in, failed score=40)
        const finalizedAt = new Date(Date.now() - 10_000);
        await coll('document.status').updateOne(
            { domainId, docType: 30, docId: tid, uid: 71 },
            { $set: { paperFinalizedAt: finalizedAt, examAttemptsUsed: 1, closeReason: 'student_hand_in' } },
        );
        const beforeRetake = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid: 71 });
        assert.ok(beforeRetake?.effectiveDeadlineAt instanceof Date);
        assert.equal(beforeRetake?.closeReason, 'student_hand_in');
        assert.ok(beforeRetake?.reopenedAt instanceof Date);

        Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    ...hydroError,
                    Context: class {},
                    Handler: FakeHandler,
                    OplogModel: require('../src/model/oplog.ts'),
                    PaperDraftModel: { clearDrafts: async () => undefined },
                    param: () => () => undefined,
                    parseProblemConfigObject: (doc: any) => doc.config ?? {},
                    parseStructuredRegionSubmission: () => ({}),
                    PERM,
                    PRIV,
                    problemFingerprint: () => 'fp',
                    ProblemModel: require('../src/model/problem.ts').default,
                    questionKindMap: () => new Map(),
                    route: () => () => undefined,
                    Types: { UnsignedInt: Number, Content: String, String, Boolean, ObjectId },
                    UserModel: {},
                    validateCompiledStructuredConfig: () => undefined,
                    validateStructuredCodeJudgeConfig: () => undefined,
                };
            }
            if (parent?.filename === paperPath) {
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
                if (request === '../lib/legacy-paper-start') {
                    return {
                        captureLegacyPaper: async () => ({}),
                        openLegacyPaperOnEntry: async () => false,
                        startLegacyClock: async () => undefined,
                    };
                }
                if (request === '../lib/issued-workspace') return { workspaceEdition: async () => ({ pids: [], views: new Map() }) };
                if (request === '../lib/set-practice') return { setPracticeLink: async () => null };
                if (request === '../lib/set-participation-access') return { assertSetParticipation: async () => ({}) };
                if (request === '../lib/set-student-state') {
                    return {
                        loadSetStudentState: async () => null,
                        setWorkspaceState: () => ({}),
                        parseOptionalExpectedControlVersion: () => undefined,
                    };
                }
                if (request === '../lib/course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === '../lib/workspace-files') return { projectAndAbsolutizeStudentPdict: () => ({}) };
                if (request === '../service/server') return { ConnectionHandler: class {}, subscribe: () => () => undefined };
                if (request === '../service/vigil-bridge') return { closeSessionOnVigil: async () => undefined };
                if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) };
                if (request === '../model/contest-team' || request === '../model/contest-team-status' || request === '../model/contest-team-code') return {};
                if (request === '../model/discussion' || request === '../model/manual-grade') return {};
                if (request === '../model/setting' || request === '../model/system') return { langs: {}, get: () => 128 * 1024 };
                if (request === '../model/task') return { coll: coll('task') };
                if (request === '../model/contest-team-gate') {
                    const run = async (_d: string, _t: ObjectId, work: () => Promise<any>) => work();
                    return { withContestTeamBoundary: run, withContestTeamReadBoundary: run };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[paperPath];
            const paperMod = require(paperPath) as { apply: (ctx: any) => Promise<void> };
            await paperMod.apply({
                Route: (name: string, _p: string, ctor: any) => { routes[name] = ctor; },
                Connection: () => undefined,
                inject: async (_deps: string[], cb: (ctx: any) => void) => cb({ Route: () => undefined }),
            });

            const PaperStartHandler = routes.paper_start;
            const startHandler = new PaperStartHandler();
            startHandler.domain = { _id: domainId };
            startHandler.tid = tid;
            startHandler.tdoc = clone(contestDoc);
            startHandler.tsdoc = clone(beforeRetake);
            startHandler.user = makeActor(71);
            startHandler.request = { query: {}, body: {} };
            startHandler.response = {};
            await startHandler.post();

            // Round 2 must NOT inherit round 1's extended deadline (liveEnd + 20m) or stale closeReason/reopenedAt!
            const afterRetake = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid: 71 });
            assert.equal(afterRetake?.effectiveDeadlineAt, undefined);
            assert.equal(afterRetake?.closeReason, undefined);
            assert.equal(afterRetake?.reopenedAt, undefined);
            assert.equal(afterRetake?.paperFinalizedAt, undefined);
            assert.equal(startHandler.response.body.endAt.getTime(), liveEnd.getTime());

            const snap71 = await examControlModel.readStudentControlSnapshot(domainId, tid, 71, { now: new Date() });
            assert.equal(snap71.roundNo, 2);
            assert.equal(snap71.roundState, 'open');
            assert.equal(snap71.timeSnapshot.effectiveDeadline?.getTime(), liveEnd.getTime());
        } finally {
            Module._load = originalLoad;
            delete require.cache[paperPath];
        }
    });

    it('CORE-02 + CORE-03 + CORE-06(c) + CORE-08 + CORE-10 + CORE-14 + CORE-16 counterexamples', async () => {
        // --- CORE-02: deadline-changing actions MUST call invalidateVigilLockoutCacheForUsers ---
        const r80 = await setRoundModel.openOrResumeRound({
            domainId, tid, uid: 80, settings: contestDoc.setConfig.settings,
            beginAt: T_BEGIN, endAt: T_END, clock: () => new Date(T_BEGIN.getTime() + 60_000),
            poolPids: [1, 2], poolKinds: new Map([[1, 'single'], [2, 'programming']]), randomInt: () => 0,
        });
        const at10 = new Date(T_BEGIN.getTime() + 600_000);
        // Pause (non-deadline) does NOT need deadline invalidation; extend/reduce/resume+extend/undo/reopen MUST invalidate
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c02-pause', action: 'pause',
            expectedControlVersion: 0, expectedRoundNo: 1, now: at10,
        });
        assert.equal(lockoutInvalidations.length, 0);
        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c02-resume-ext', action: 'resume',
            expectedControlVersion: 1, expectedRoundNo: 1, extendMinutes: 20, now: at10,
        });
        assert.deepEqual(lockoutInvalidations, [{ domainId, uids: [80] }]);
        lockoutInvalidations.length = 0;

        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c02-ext', action: 'extend_deadline',
            expectedControlVersion: 2, expectedRoundNo: 1, extendMinutes: 10, now: at10,
        });
        assert.deepEqual(lockoutInvalidations, [{ domainId, uids: [80] }]);
        lockoutInvalidations.length = 0;

        await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c02-red', action: 'reduce_deadline',
            expectedControlVersion: 3, expectedRoundNo: 1, targetDeadline: new Date(T_END.getTime() + 1_200_000), now: at10,
        });
        assert.deepEqual(lockoutInvalidations, [{ domainId, uids: [80] }]);
        lockoutInvalidations.length = 0;

        // --- CORE-03 & CORE-06(c): active supplement round supports extend/reduce AND undo_hand_in clears supplementPids ---
        problems.set(99, { docId: 99, problemKind: 'single', config: { type: 'objective', maxScore: 100, answers: { q1: ['A', 100] } } });
        await setRoundModel.handInRound(r80, contestDoc.setConfig.settings, new Date(T_BEGIN.getTime() + 900_000), T_END, {
            closeReason: 'student_hand_in', bypassControlChecks: true,
        });
        // Simulate mid-exam appended supplement pid 99 on student 80's closed voluntary hand-in round
        await coll('contest.rounds').updateOne(
            { _id: r80._id },
            { $set: { paperPids: [1, 2, 99], supplementPids: [99] } },
        );
        const snapSupp = await examControlModel.readStudentControlSnapshot(domainId, tid, 80, { now: new Date(T_BEGIN.getTime() + 1_000_000) });
        assert.equal(snapSupp.entryStage, 'supplement_answering');
        assert.ok(snapSupp.allowedActions.includes('extend_deadline'), 'active supplement round must allow extend_deadline');
        assert.ok(snapSupp.allowedActions.includes('reduce_deadline'), 'extended active supplement round must allow reduce_deadline');

        // Extend active supplement round +15m
        const suppExt = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c06-supp-ext', action: 'extend_deadline',
            expectedControlVersion: 4, expectedRoundNo: 1, extendMinutes: 15, now: new Date(T_BEGIN.getTime() + 1_000_000),
        });
        assert.equal(suppExt.ok, true);
        assert.equal(suppExt.entryStage, 'supplement_answering');
        assert.equal(suppExt.timeSnapshot.effectiveDeadline?.getTime(), T_END.getTime() + 2_100_000);

        // Reduce active supplement round back to T_END + 20m
        const suppRed = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c06-supp-red', action: 'reduce_deadline',
            expectedControlVersion: 5, expectedRoundNo: 1, targetDeadline: new Date(T_END.getTime() + 1_200_000),
            now: new Date(T_BEGIN.getTime() + 1_000_000),
        });
        assert.equal(suppRed.ok, true);
        assert.equal(suppRed.entryStage, 'supplement_answering');
        assert.equal(suppRed.timeSnapshot.effectiveDeadline?.getTime(), T_END.getTime() + 1_200_000);

        // Now undo_hand_in MUST unset supplementPids so second hand-in returns to 'finished' (not stuck in supplement_answering)
        lockoutInvalidations.length = 0;
        const undone80 = await examControlModel.applyExamControlAction({
            domainId, tid, actor: owner, targetUid: 80, operationId: 'c03-undo', action: 'undo_hand_in',
            expectedControlVersion: 6, expectedRoundNo: 1, now: new Date(T_BEGIN.getTime() + 1_100_000),
        });
        assert.equal(undone80.ok, true);
        assert.deepEqual(lockoutInvalidations, [{ domainId, uids: [80] }]);
        const r80Undone = await coll('contest.rounds').findOne({ _id: r80._id });
        assert.equal(r80Undone?.state, 'open');
        assert.equal(r80Undone?.supplementPids, undefined, 'undo_hand_in must clear supplementPids');

        // Second hand-in must keep supplementPids undefined and NOT block after-deadline opening
        await setRoundModel.handInRound(r80Undone as any, contestDoc.setConfig.settings, new Date(T_BEGIN.getTime() + 1_200_000), T_END, {
            closeReason: 'student_hand_in', bypassControlChecks: true,
        });
        const r80ReClosed = await coll('contest.rounds').findOne({ _id: r80._id });
        assert.equal(r80ReClosed?.supplementPids, undefined);
        const afterReClose = await examControlModel.computeContestAfterDeadlineState(domainId, tid, new Date(T_END.getTime() + 60_000), contestDoc as any);
        assert.equal(afterReClose.open, true);
        assert.equal(afterReClose.blockingCount, 0);

        // --- CORE-08: computeContestAfterDeadlineState skips examControls, uses $or+projection on rounds, and readStudentControlSnapshot short-circuits before bufferEndAt ---
        const roundsColl = coll('contest.rounds');
        const controlsCollMem = coll('contest.examControls');
        const origRoundsFind = roundsColl.find.bind(roundsColl);
        const origControlsFind = controlsCollMem.find.bind(controlsCollMem);
        const roundsQueries: Array<{ filter: Document; options?: { projection?: Document } }> = [];
        let controlsFindCount = 0;
        roundsColl.find = ((filter: Document = {}, options?: { projection?: Document }) => {
            roundsQueries.push({ filter, options });
            return origRoundsFind(filter);
        }) as typeof roundsColl.find;
        controlsCollMem.find = ((filter: Document = {}) => {
            controlsFindCount += 1;
            return origControlsFind(filter);
        }) as typeof controlsCollMem.find;
        try {
            // 1) computeContestAfterDeadlineState MUST NOT scan contest.examControls and MUST filter+project contest.rounds
            await examControlModel.computeContestAfterDeadlineState(domainId, tid, new Date(T_END.getTime() + 60_000), contestDoc as any);
            assert.equal(controlsFindCount, 0, 'computeContestAfterDeadlineState must never query contest.examControls');
            assert.equal(roundsQueries.length, 1);
            assert.ok(Array.isArray(roundsQueries[0].filter.$or), 'contest.rounds query must use $or filter');
            assert.ok(roundsQueries[0].options?.projection && !('detail' in roundsQueries[0].options.projection), 'contest.rounds query must pass minimal projection');

            // 2) readStudentControlSnapshot before bufferEndAt MUST NOT scan all contest.rounds for after-deadline
            roundsQueries.length = 0;
            await examControlModel.readStudentControlSnapshot(domainId, tid, 80, { now: new Date(T_BEGIN.getTime() + 1_300_000) });
            assert.equal(
                roundsQueries.some((q) => Array.isArray(q.filter.$or)),
                false,
                'readStudentControlSnapshot before bufferEndAt must short-circuit contest-wide after-deadline scan',
            );
        } finally {
            roundsColl.find = origRoundsFind;
            controlsCollMem.find = origControlsFind;
        }

        // --- CORE-10: latchContestFeedbackBeforeSettingsChange on legacy rule='exam' uses single bulkWrite ---
        const legacyExamDoc: Record<string, unknown> & { setConfig?: unknown } = {
            ...clone(contestDoc),
            rule: 'exam',
            examShowVerdict: true,
        };
        delete legacyExamDoc.setConfig;
        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 91, startAt: T_BEGIN, paperFinalizedAt: at10, examAttemptsUsed: 1,
        });
        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 92, startAt: T_BEGIN, paperFinalizedAt: at10, examAttemptsUsed: 2,
        });
        let bulkWriteCalls = 0;
        let bulkOpsCount = 0;
        const origBulkWrite = controlsCollMem.bulkWrite.bind(controlsCollMem);
        controlsCollMem.bulkWrite = (async (ops: any[]) => {
            bulkWriteCalls += 1;
            bulkOpsCount += ops.length;
            return origBulkWrite(ops);
        }) as typeof controlsCollMem.bulkWrite;
        try {
            await examControlModel.latchContestFeedbackBeforeSettingsChange(domainId, tid, legacyExamDoc as any, new Date(T_BEGIN.getTime() + 1_500_000));
        } finally {
            controlsCollMem.bulkWrite = origBulkWrite;
        }
        assert.equal(bulkWriteCalls, 1, 'legacy exam feedback latch must use single bulkWrite');
        assert.equal(bulkOpsCount, 2, 'single bulkWrite must cover both finalized students');
        const c91 = await examControlModel.getParticipantControl(domainId, tid, 91);
        const c92 = await examControlModel.getParticipantControl(domainId, tid, 92);
        assert.equal(c91.roundFeedbackFacts['1']?.objectiveNewFeedbackOpened, true);
        assert.equal(c92.roundFeedbackFacts['2']?.objectiveNewFeedbackOpened, true);

        // --- CORE-16: phantom answersAfterDeadline on tdoc MUST NOT open answers; only contest.examFeedbackFacts.answersOpened does ---
        (contestDoc as Record<string, unknown>).answersAfterDeadline = true;
        const snapPhantom = await examControlModel.readStudentControlSnapshot(domainId, tid, 80, { now: new Date(T_END.getTime() + 120_000) });
        assert.equal(snapPhantom.feedbackFacts.answersOpened, false, 'phantom tdoc.answersAfterDeadline must not open answers');
        await examControlModel.markContestFeedbackOpened(domainId, tid, { answersOpened: true }, new Date(T_END.getTime() + 120_000));
        const snapLatched = await examControlModel.readStudentControlSnapshot(domainId, tid, 80, { now: new Date(T_END.getTime() + 120_000) });
        assert.equal(snapLatched.feedbackFacts.answersOpened, true, 'persisted contest.examFeedbackFacts.answersOpened must open answers');

        // --- CORE-14: exam-control MUST Fail Fast when DB service is unavailable (never silently return paused=false / eligible=true) ---
        examControlModel.setExamControlDbForTest({
            collection: () => ({}) as any,
        });
        try {
            await assert.rejects(() => examControlModel.getParticipantControl(domainId, tid, 80), /unavailable|not booted/i);
            await assert.rejects(
                () => examControlModel.verifyContestSwitchEndpointEligibility({ domainId, tid, endpointId: 'ep-x' }),
                /unavailable|not booted/i,
            );
            await assert.rejects(
                () => examControlModel.latchMachineSwitchLockApplyFailed({ domainId, tid, uid: 80, endpointId: 'ep-x', failureReason: 'err' }),
                /unavailable|not booted/i,
            );
        } finally {
            examControlModel.setExamControlDbForTest(null);
        }
    });

    it('clears finishOperationId (and legacy clientFinishedOperationId) on undo_hand_in and reopen_timeout_round', async () => {
        const actor = makeActor(100, { ownerPerm: true });
        contestDoc.postExamBufferMinutes = 10;
        const rUndo = await openStudentRound(71, atMin(0));
        await setRoundModel.handInRound(rUndo, contestDoc.setConfig.settings, atMin(35), T_END, { closeReason: 'student_hand_in' });
        await coll('contest.rounds').updateOne({ _id: rUndo._id }, { $set: { finishOperationId: 'op-cfg-undo-71' } });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor, targetUid: 71, operationId: 'act-undo-71',
            action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(36),
        });
        const reopenedUndo = await coll('contest.rounds').findOne({ _id: rUndo._id });
        assert.equal(reopenedUndo?.finishOperationId, undefined);

        const rTimeout = await openStudentRound(72, atMin(0));
        await setRoundModel.settleParticipant(domainId, tid, 72, { now: atMin(61) });
        await coll('contest.rounds').updateOne({ _id: rTimeout._id }, { $set: { finishOperationId: 'op-cfg-timeout-72' } });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor, targetUid: 72, operationId: 'act-reopen-72',
            action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(62),
        });
        const reopenedTimeout = await coll('contest.rounds').findOne({ _id: rTimeout._id });
        assert.equal(reopenedTimeout?.finishOperationId, undefined);

        delete contestDoc.setConfig;
        contestDoc.rule = 'exam';
        contestDoc.postExamBufferMinutes = 10;
        contestDoc.examShowVerdict = false;
        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 73, attend: 1,
            startAt: atMin(0), paperFinalizedAt: atMin(40), examAttemptsUsed: 1, closeReason: 'student_hand_in',
            finishOperationId: 'op-leg-undo-73', clientFinishedOperationId: 'op-leg-undo-73',
            clientFinishedAt: atMin(40),
        });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor, targetUid: 73, operationId: 'act-leg-undo-73',
            action: 'undo_hand_in', expectedControlVersion: 0, expectedRoundNo: 1, now: atMin(42),
        });
        const legacyAfterUndo = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid: 73 });
        assert.equal(legacyAfterUndo?.finishOperationId, undefined);
        assert.equal(legacyAfterUndo?.clientFinishedOperationId, undefined);

        await coll('document.status').insertOne({
            domainId, docType: 30, docId: tid, uid: 74, attend: 1,
            startAt: atMin(0), paperFinalizedAt: atMin(60), examAttemptsUsed: 1, closeReason: 'timeout',
            finishOperationId: 'op-leg-timeout-74', clientFinishedOperationId: 'op-leg-timeout-74',
            clientFinishedAt: atMin(60),
        });
        await examControlModel.applyExamControlAction({
            domainId, tid, actor, targetUid: 74, operationId: 'act-leg-reopen-74',
            action: 'reopen_timeout_round', expectedControlVersion: 0, expectedRoundNo: 1, extendMinutes: 10, now: atMin(62),
        });
        const legacyAfterReopen = await coll('document.status').findOne({ domainId, docType: 30, docId: tid, uid: 74 });
        assert.equal(legacyAfterReopen?.finishOperationId, undefined);
        assert.equal(legacyAfterReopen?.clientFinishedOperationId, undefined);
    });
});
