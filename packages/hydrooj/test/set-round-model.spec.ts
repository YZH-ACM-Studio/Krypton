import assert from 'node:assert/strict';
import { after, beforeEach, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { createDraftConfig, roundTotal, STATUS } from '@hydrooj/common';
import { clientProblemConfig, templateSourceHash } from '../src/lib/problem-config';
import { withSetParticipantBoundary } from '../src/lib/set-participant-boundary';
import { withContestTeamBoundary } from '../src/model/contest-team-gate';
import type { RoundDoc } from '../src/model/set-round';

function clone<T>(value: T): T {
    if (value instanceof Date) return new Date(value) as T;
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (Array.isArray(value)) return value.map(clone) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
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
            return Object.entries(expected).every(([operator, value]) => {
                if (operator === '$lte') return +doc[key] <= +(value as Date);
                if (operator === '$in') return (value as unknown[]).some((item) => same(item, doc[key]));
                throw new Error(`unexpected filter ${operator}`);
            });
        }
        return same(doc[key], expected);
    });
}

class Collection {
    docs: Document[] = [];
    reads: Document[] = [];
    oneReads: { filter: Document; options?: { projection: Document } }[] = [];
    beforeInsert?: (doc: Document) => void;
    beforeFindOne?: () => void;

    find(filter: Document) {
        this.reads.push(filter);
        let sort: Document = {};
        const cursor = {
            sort(value: Document) { sort = value; return cursor; },
            toArray: async () => this.docs.filter((doc) => matches(doc, filter)).map(clone).sort((left, right) => {
                for (const [key, direction] of Object.entries(sort)) {
                    const delta = (+left[key] - +right[key]) * direction;
                    if (delta) return delta;
                }
                return 0;
            }),
        };
        return cursor;
    }

    async findOne(filter: Document, options?: { projection: Document }) {
        this.beforeFindOne?.();
        this.oneReads.push({ filter, options });
        const doc = this.docs.find((item) => matches(item, filter));
        if (!doc) return null;
        if (!options?.projection) return clone(doc);
        return clone(Object.fromEntries(Object.entries(options.projection).filter(([, include]) => include)
            .map(([key]) => [key, doc[key]])));
    }

    async insertOne(doc: Document) {
        this.beforeInsert?.(doc);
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
}

const collections = new Map<string, Collection>();
const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, new Collection());
    return collections.get(name)!;
};
const domainId = 'test-only-set-round';
const tid = new ObjectId();
const baseTime = new Date();
let config = createDraftConfig('homework');
let contestDoc: Document;
let contestReads = 0;
const problems = new Map<number, Document>();
const problemReads: number[] = [];
const problemBatches: number[][] = [];
let failManual = false;
let failStatus = false;
let claimOverride: Document | undefined;
const manualIds: string[] = [];
const persisted: Document[] = [];
const claimed: number[] = [];
let stripListedAnswers = false;

const original = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
    const id = require.resolve(path);
    original.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
stub('../src/service/db.ts', { __esModule: true, default: { collection: coll } });
stub('../src/model/contest.ts', { persistSetParticipantStatus: async (_domain: string, _tid: ObjectId, _uid: number,
    _teamId: ObjectId | null | undefined, projection: Document) => {
    if (failStatus) {
        failStatus = false;
        throw new Error('status interrupted');
    }
    persisted.push(clone(projection));
    await model.acknowledgeParticipantStatus(_domain, _tid, _uid, _teamId);
},
get: async (domain: string, contestId: ObjectId) => {
    contestReads++;
    assert.equal(domain, domainId);
    assert.ok(contestId.equals(tid));
    return clone(contestDoc);
} });
stub('../src/model/contest-participation.ts', { isTeamBatchFinalizationPending: () => false, getParticipationMode: () => 'individual' });
stub('../src/model/problem.ts', { __esModule: true, default: {
    claimStructureLockForSubmission: async (domain: string, pid: number, locking: boolean, actor: number) => {
        assert.equal(domain, domainId);
        assert.equal(locking, true);
        assert.equal(actor, 1);
        claimed.push(pid);
        return clone(claimOverride ?? problems.get(pid));
    },
    getMulti(domain: string, query: { docId: { $in: number[] } }) {
        assert.equal(domain, domainId);
        const pids = query.docId.$in;
        problemBatches.push(pids);
        return { toArray: async () => pids.filter((pid) => problems.has(pid)).reverse()
            .map((pid) => ({ ...clone(problems.get(pid)), docId: pid })) };
    },
    getList: async (domain: string, pids: number[]) => {
        assert.equal(domain, domainId);
        problemReads.push(...pids);
        return Object.fromEntries(pids.map((pid) => {
            const problem = problems.get(pid)!;
            const stored = problem.config && typeof problem.config === 'object' ? problem.config : {};
            const stripped = stripListedAnswers && (stored.type === 'objective' || ['program_fill', 'function'].includes(stored.type))
                ? clientProblemConfig(stored)
                : { ...stored };
            const listedConfig = {
                ...stripped,
                maxScore: Array.isArray(stripped.questions)
                    ? stripped.questions.reduce((sum: number, q: { score: number }) => sum + q.score, 0)
                    : (stored.answers?.main?.[1] ?? 100),
            };
            return [pid, { ...clone(problem), docId: pid, config: listedConfig }];
        }));
    },
    get: async (domain: string, pid: number) => {
        assert.equal(domain, domainId);
        problemReads.push(pid);
        return clone(problems.get(pid));
    },
} });
stub('../src/model/record.ts', { __esModule: true, default: {
    coll: coll('record'),
    ensureManualSetAnswerRecord: async (input: { rid: ObjectId; pid: number; roundId: ObjectId; answerVersion: number; acceptedAt: Date }) => {
        manualIds.push(input.rid.toHexString());
        if (failManual) {
            failManual = false;
            throw new Error('manual record interrupted');
        }
        if (!coll('record').docs.some((doc) => same(doc._id, input.rid))) {
            coll('record').docs.push({ _id: input.rid, domainId, pid: input.pid, setRoundId: input.roundId,
                setAnswerVersion: input.answerVersion, setAcceptedAt: input.acceptedAt,
                status: STATUS.STATUS_WAITING, judgeAt: input.acceptedAt, score: 0 });
        }
    },
} });
const model = require('../src/model/set-round.ts') as typeof import('../src/model/set-round');
stub('../src/model/contest-team.ts', {});
const { loadFormalCourseExamState, finalizeFormalSetForUser } = require('../src/lib/course-exam-set.ts') as typeof import('../src/lib/course-exam-set');
after(() => {
    for (const [id, previous] of original) {
        if (previous) require.cache[id] = previous;
        else delete require.cache[id];
    }
});

beforeEach(() => {
    for (const collection of collections.values()) {
        collection.docs = [];
        collection.reads = [];
        collection.oneReads = [];
        collection.beforeInsert = undefined;
        collection.beforeFindOne = undefined;
    }
    config = createDraftConfig('homework');
    contestReads = 0;
    config.publication = 'published';
    config.settings.retake.extra = 3;
    config.settings.earlyHandIn = true;
    contestDoc = { domainId, docId: tid, beginAt: new Date(+baseTime - 10_000), endAt: new Date(+baseTime + 3_600_000),
        pids: [1, 2, 3], setConfig: config, score: { 1: 100, 2: 100, 3: 100 } };
    problems.clear();
    problemReads.length = 0;
    problemBatches.length = 0;
    problems.set(1, { problemKind: 'single', config: { type: 'objective', answers: { main: ['A', 100, { kind: 'single' }] } } });
    problems.set(2, { problemKind: 'programming', config: {} });
    problems.set(3, { problemKind: 'single', config: { type: 'objective', answers: { main: ['B', 50, { kind: 'single' }] } } });
    manualIds.length = 0;
    persisted.length = 0;
    failManual = false;
    failStatus = false;
    claimOverride = undefined;
    claimed.length = 0;
    stripListedAnswers = false;
});

function round(roundNo = 1, state: 'open' | 'closed' = 'open', pids = [1, 2, 3]): RoundDoc {
    const doc: RoundDoc = { _id: new ObjectId(), domainId, tid, participantKey: 'u:1', roundNo, state,
        startedAt: new Date(+baseTime - 1000), closedAt: state === 'closed' ? baseTime : null,
        paperPids: pids, total: 0, passed: false, detail: {}, scoreRevision: config.revision,
        ...(state === 'open' ? { openSlot: 'u:1' } : {}) };
    coll('contest.rounds').docs.push(doc);
    return doc;
}

function answer(target: RoundDoc, pid: number, rawScore: number, acceptedAt = baseTime) {
    const doc = { domainId, roundId: target._id, pid, rawScore, acceptedAt, body: { main: 'A' }, version: 1, operationId: 'initial' };
    coll('contest.answers').docs.push(doc);
    return doc;
}

function save(target: RoundDoc, operationId = 'op', now = baseTime) {
    return { domainId, tid, round: target, roundId: target._id, kind: 'single' as const,
        uid: 1, settings: config.settings, operationId, now, finalEnd: contestDoc.endAt,
        items: [{ pid: 1, body: { main: 'A' }, baseVersion: 0 }] };
}

for (const forced of [false, true]) {
    it(`rejects a queued ${forced ? 'proctor' : 'student'} finish if a new formal round opened`, async () => {
        const first = round();
        const retake = withSetParticipantBoundary(domainId, tid, first.participantKey, async () => {
            await new Promise<void>((resolve) => setImmediate(resolve));
            first.state = 'closed';
            first.closedAt = baseTime;
            delete first.openSlot;
            return round(2);
        });
        const finish = finalizeFormalSetForUser(domainId, tid, 1, forced, baseTime);
        const [next] = await Promise.all([retake, assert.rejects(finish, { name: 'ValidationError' })]);
        assert.equal(next.state, 'open');
        assert.equal(next.closedAt, null);
        assert.equal(persisted.length, 0);
    });
}

it('closes the current formal round even when an older round supplies the chosen score', async () => {
    config.settings.retake.pick = 'highest_total';
    const first = round(1, 'closed', [1]);
    const current = round(2, 'open', [1]);
    answer(first, 1, 90);
    answer(current, 1, 20);
    let marked = false;
    await finalizeFormalSetForUser(domainId, tid, 1, false, baseTime, async () => {
        assert.equal(current.state, 'closed');
        assert.ok(persisted.at(-1)?.setRoundId.equals(first._id));
        marked = true;
    });
    assert.equal(marked, true);
    assert.equal(current.total, 20);
    assert.equal(persisted.at(-1)?.score, 90);
});

it('scores every candidate before selecting the highest whole round and keeps another participant out', async () => {
    const first = round(1, 'closed');
    const second = round(2, 'closed');
    answer(first, 1, 60);
    answer(second, 1, 100);
    const other = round(1, 'closed');
    other.participantKey = 'u:2';
    answer(other, 1, 200);
    const result = await model.projectParticipantStatus(domainId, tid, 1);
    assert.equal(result.score, 100);
    assert.ok(result.setRoundId.equals(second._id));
    assert.equal(result.detail[1].score, 100);
    assert.equal(first.total, 60);
    assert.equal(other.total, 0);
    assert.equal(coll('record').reads.length, 1);
    assert.equal(coll('contest.answers').reads.length, 1);
});

it('recomputes an older round on late judging before choosing a different existing round', async () => {
    const first = round(1, 'closed', [2]);
    first.total = 100;
    const second = round(2, 'closed', [1]);
    second.total = 70;
    second.detail = { 1: { pid: 1, score: 70, status: STATUS.STATUS_WRONG_ANSWER, acceptedAt: baseTime } };
    coll('record').docs.push({ _id: new ObjectId(), domainId, setRoundId: first._id, pid: 2, score: 0,
        status: STATUS.STATUS_WRONG_ANSWER, judgeAt: baseTime, setAcceptedAt: baseTime });
    const result = await model.projectParticipantStatus(domainId, tid, 1, undefined, first._id);
    assert.equal(result.score, 70);
    assert.ok(result.setRoundId.equals(second._id));
    assert.equal(first.total, 0);
    assert.equal(coll('record').reads.length, 1);
    assert.deepEqual(coll('record').reads[0].setRoundId, { $in: [first._id] });
});

it('settles a personal deadline and rejects a stale save or code binding', async () => {
    const opened = round();
    config.settings.personalLimit.hours = 1;
    opened.startedAt = new Date(+baseTime - 3_600_000);
    const existing = await model.settleParticipantRounds(domainId, tid, 1, undefined, baseTime);
    assert.equal(existing[0].state, 'closed');
    assert.equal(+existing[0].closedAt, +baseTime);
    assert.equal(opened.openSlot, undefined);
    assert.ok(persisted.at(-1)?.setRoundId.equals(opened._id));
    assert.equal(+persisted.at(-1)?.setRoundClosedAt, +baseTime);
    await assert.rejects(model.saveOfficialKind(save(opened)));
    await assert.rejects(model.bindCodeSubmitToRound(domainId, tid, 1, 2, undefined, baseTime));
});

it('settles a course result once and acknowledges only the persisted round status', async () => {
    config.purpose = 'exam';
    const finished = round(1, 'closed');
    finished.total = 80;
    finished.statusDirty = true;
    config.settings.retake.passScore = 60;
    const state = await loadFormalCourseExamState(domainId, tid, 1, baseTime);
    assert.equal(state.complete, true);
    assert.equal(state.chosen?.total, state.projection.score);
    assert.equal(finished.statusDirty, false);
    assert.equal(persisted.length, 1);
    assert.equal(contestReads, 1);
    assert.equal(coll('contest.answerOperations').reads.length, 1);
    assert.equal(coll('contest.rounds').reads.filter((filter) => filter.statusDirty).length, 1);
});

it('rejects a course draft before settling an expired round', async () => {
    const open = round();
    config.publication = 'draft';
    await assert.rejects(loadFormalCourseExamState(domainId, tid, 1, contestDoc.endAt), { name: 'ValidationError' });
    assert.equal(open.state, 'open');
    assert.equal(coll('contest.rounds').reads.length, 0);
});

it('settle resumes an interrupted accepted operation and synchronizes answer, round and selected status', async () => {
    const opened = round();
    const request = save(opened);
    request.items.push({ pid: 3, body: { main: 'B' }, baseVersion: 0 });
    coll('contest.answers').beforeInsert = (doc) => {
        if (doc.pid !== 3) return;
        coll('contest.answers').beforeInsert = undefined;
        throw new Error('save interrupted');
    };
    await assert.rejects(model.saveOfficialKind(request), /save interrupted/);
    const existing = await model.settleParticipantRounds(domainId, tid, 1);
    assert.equal((await model.getOfficialAnswers(domainId, opened)).length, 2);
    assert.equal(existing[0].total, 150);
    assert.equal(existing[0].scoreDirty, false);
    assert.equal(persisted.at(-1)?.score, 150);
    assert.equal(persisted.at(-1)?.detail[3].score, 50);
    coll('record').reads = [];
    assert.equal((await model.settleParticipant(domainId, tid, 1)).projection.score, 150);
    assert.equal(coll('record').reads.length, 0);
});

it('repairs an accepted Record and later judge result whose status projection was interrupted', async () => {
    const opened = round(1, 'open', [2]);
    await model.markRoundScoreDirty(domainId, tid, opened._id);
    const accepted = { _id: new ObjectId(), domainId, setRoundId: opened._id, pid: 2, score: 0,
        status: STATUS.STATUS_WAITING, judgeAt: null, setAcceptedAt: baseTime };
    coll('record').docs.push(accepted);
    assert.equal((await model.settleParticipant(domainId, tid, 1)).projection.setJudgePending, true);
    await model.markRoundScoreDirty(domainId, tid, opened._id);
    Object.assign(accepted, { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: baseTime });
    const judged = (await model.settleParticipant(domainId, tid, 1)).projection;
    assert.equal(judged.score, 100);
    assert.equal(judged.setJudgePending, false);
    assert.equal(persisted.at(-1)?.score, 100);
    assert.equal(persisted.at(-1)?.detail[2].score, 100);
});

it('repairs a completed manual Record when the answer projection was interrupted', async () => {
    problems.set(1, subjectiveProblem());
    const opened = round(1, 'open', [1]);
    await model.saveOfficialKind({ ...save(opened), kind: 'subjective' });
    await model.settleParticipant(domainId, tid, 1);
    await model.markRoundScoreDirty(domainId, tid, opened._id);
    Object.assign(coll('record').docs[0], { score: 80, status: STATUS.STATUS_WRONG_ANSWER, judgeAt: baseTime });
    const state = (await model.settleParticipant(domainId, tid, 1)).projection;
    assert.equal((await model.getOfficialAnswers(domainId, opened))[0].rawScore, 80);
    assert.equal(state.score, 80);
    assert.equal(state.setJudgePending, false);
    assert.equal(persisted.at(-1)?.score, 80);
});

it('retries a failed participant-status projection without rescanning judging facts', async () => {
    const opened = round();
    await model.saveOfficialKind(save(opened));
    failStatus = true;
    await assert.rejects(model.settleParticipantRounds(domainId, tid, 1), /status interrupted/);
    assert.equal(opened.total, 100);
    assert.equal(opened.scoreDirty, false);
    assert.equal(opened.statusDirty, true);
    coll('record').reads = [];
    await model.settleParticipantRounds(domainId, tid, 1);
    assert.equal(persisted.at(-1)?.score, 100);
    assert.equal(opened.statusDirty, false);
    assert.equal(coll('record').reads.length, 0);
});

it('grades a true/false save from the stored answer after the list config drops it', async () => {
    stripListedAnswers = true;
    problems.set(1, { problemKind: 'true_false', config: {
        type: 'objective', answers: { main: ['A', 100, { kind: 'single', presentation: 'truefalse' }] },
    } });
    const opened = round(1, 'open', [1]);
    const saved = await model.saveOfficialKind({ ...save(opened), kind: 'true_false' });
    assert.deepEqual(saved.changed, [1]);
    assert.deepEqual(claimed, [1]);
    const [row] = await model.getOfficialAnswers(domainId, opened);
    assert.equal(row.rawScore, 100);
    assert.deepEqual(row.judgeResult, { main: 'correct' });
});

it('grades blank, multi, subjective, and text program-fill saves after the list config strips secrets', async () => {
    stripListedAnswers = true;
    const r1 = 'r_abcdefghijkl';
    const r2 = 'r_mnopqrstuvwx';
    const source = ['int main() {', '  int x = 1;', '  return x;', '}'].join('\n');
    const opened = round(1, 'open', [1, 3, 4, 5]);
    problems.set(1, { problemKind: 'blank', config: {
        type: 'objective', answers: { q1: ['42', 50, { kind: 'blank' }], q2: ['ok', 50, { kind: 'blank' }] },
    } });
    problems.set(3, { problemKind: 'multi', config: {
        type: 'objective', answers: { main: [['A', 'C'], 100, { kind: 'multi', partialCreditPercent: 50 }] },
    } });
    problems.set(4, subjectiveProblem());
    problems.set(5, { problemKind: 'program_fill', config: {
        type: 'program_fill',
        mode: 'text',
        template: {
            source,
            sourceHash: templateSourceHash(source),
            publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 3, endLine: 4 }],
            regions: [{ id: r1, startLine: 1, endLine: 2 }, { id: r2, startLine: 2, endLine: 3 }],
        },
    } });

    const blankSaved = await model.saveOfficialKind({
        ...save(opened, 'op-blank'),
        kind: 'blank',
        items: [{ pid: 1, body: { q1: '42', q2: 'no' }, baseVersion: 0 }],
    });
    assert.deepEqual(blankSaved.changed, [1]);

    const multiSaved = await model.saveOfficialKind({
        ...save(opened, 'op-multi'),
        kind: 'multi',
        items: [{ pid: 3, body: { main: ['A'] }, baseVersion: 0 }],
    });
    assert.deepEqual(multiSaved.changed, [3]);

    const subjSaved = await model.saveOfficialKind({
        ...save(opened, 'op-subj'),
        kind: 'subjective',
        items: [{ pid: 4, body: { main: '书面推导过程' }, baseVersion: 0 }],
    });
    assert.deepEqual(subjSaved.changed, [4]);

    const fillSaved = await model.saveOfficialKind({
        ...save(opened, 'op-fill'),
        kind: 'program_fill',
        items: [{ pid: 5, body: { [r1]: 'int x = 1;', [r2]: 'return 0;' }, baseVersion: 0 }],
    });
    assert.deepEqual(fillSaved.changed, [5]);

    const rows = await model.getOfficialAnswers(domainId, opened);
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    assert.equal(byPid.get(1)?.rawScore, 50);
    assert.deepEqual(byPid.get(1)?.judgeResult, { q1: 'correct', q2: 'wrong' });
    assert.equal(byPid.get(3)?.rawScore, 50);
    assert.deepEqual(byPid.get(3)?.judgeResult, { main: 'partial' });
    assert.equal(byPid.get(4)?.status, STATUS.STATUS_WAITING);
    assert.equal(byPid.get(5)?.rawScore, 50);
    assert.deepEqual(byPid.get(5)?.judgeResult, { [r1]: 'correct', [r2]: 'wrong' });
});

it('rejects compile-mode program-fill and invalid answer bodies before locking structure', async () => {
    stripListedAnswers = true;
    const regionId = 'r_abcdefghijkl';
    const source = ['int main() {', '  int x = 1;', '}'].join('\n');
    const opened = round(1, 'open', [1, 2, 3, 4]);
    problems.set(1, { problemKind: 'single', config: { type: 'objective', answers: { main: ['A', 100, { kind: 'single' }] } } });
    problems.set(3, { problemKind: 'single', config: { type: 'objective', answers: { main: ['B', 100, { kind: 'single' }] } } });
    problems.set(4, subjectiveProblem());
    problems.set(2, { problemKind: 'program_fill', config: {
        type: 'program_fill',
        mode: 'compile',
        langs: ['cc.cc17o2'],
        cases: [{ input: '1.in', output: '1.out' }],
        template: {
            lang: 'cc.cc17o2',
            source,
            sourceHash: templateSourceHash(source),
            publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 2, endLine: 3 }],
            regions: [{ id: regionId, startLine: 1, endLine: 2 }],
        },
    } });
    await assert.rejects(
        model.saveOfficialKind({
            ...save(opened, 'op-compile'),
            kind: 'program_fill',
            items: [{ pid: 2, body: { [regionId]: 'int x = 1;' }, baseVersion: 0 }],
        }),
    );

    // Unknown question key in a multi-item batch must fail before locking ANY item.
    await assert.rejects(
        model.saveOfficialKind({
            ...save(opened, 'op-bad-key'),
            kind: 'single',
            items: [
                { pid: 1, body: { main: 'A' }, baseVersion: 0 },
                { pid: 3, body: { forged: 'B' }, baseVersion: 0 },
            ],
        }),
    );

    // Non-string answer on subjective must fail before locking structure.
    await assert.rejects(
        model.saveOfficialKind({
            ...save(opened, 'op-bad-subj'),
            kind: 'subjective',
            items: [{ pid: 4, body: { main: ['A'] }, baseVersion: 0 }],
        }),
    );

    // Text program_fill with missing/multiline region must fail before locking structure.
    problems.set(2, { problemKind: 'program_fill', config: {
        type: 'program_fill',
        mode: 'text',
        template: {
            source,
            sourceHash: templateSourceHash(source),
            publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 2, endLine: 3 }],
            regions: [{ id: regionId, startLine: 1, endLine: 2 }],
        },
    } });
    await assert.rejects(
        model.saveOfficialKind({
            ...save(opened, 'op-bad-fill'),
            kind: 'program_fill',
            items: [{ pid: 2, body: { [regionId]: 'a\nb' }, baseVersion: 0 }],
        }),
    );

    assert.deepEqual(claimed, []);
    assert.equal(coll('contest.answers').docs.length, 0);
    assert.equal(coll('contest.answerOperations').docs.length, 0);
});

it('rejects programming and function saves before locking their structure', async () => {
    const opened = round(1, 'open', [2]);
    const item = { pid: 2, body: { main: 'int main(){return 0;}' }, baseVersion: 0 };
    problems.set(2, { problemKind: 'programming', config: { type: 'default' } });
    await assert.rejects(
        model.saveOfficialKind({ ...save(opened), kind: 'programming', items: [item] }),
        (error: unknown) => {
            assert.equal((error as { params?: unknown[] }).params?.[2], '这道题不在本轮试卷里。');
            return true;
        },
    );
    problems.set(2, { problemKind: 'function', config: { type: 'function', template: { source: 'secret' } } });
    await assert.rejects(
        model.saveOfficialKind({ ...save(opened), kind: 'function', operationId: 'function-save', items: [item] }),
        (error: unknown) => {
            assert.equal((error as { params?: unknown[] }).params?.[2], '这道题不在本轮试卷里。');
            return true;
        },
    );
    assert.deepEqual(claimed, []);
    assert.equal(coll('record').docs.length, 0);
});

it('claims the canonical problem structure before grading and never regrades an accepted replay', async () => {
    const opened = round();
    claimOverride = { problemKind: 'single', config: { type: 'objective', answers: { main: ['B', 100, { kind: 'single' }] } } };
    await model.saveOfficialKind(save(opened));
    assert.deepEqual(claimed, [1]);
    assert.equal((await model.getOfficialAnswers(domainId, opened))[0].rawScore, 0);
    assert.deepEqual((await model.getOfficialAnswers(domainId, opened))[0].judgeResult, { main: 'wrong' });
    problems.clear();
    await model.saveOfficialKind(save(opened));
    assert.deepEqual(claimed, [1]);
});

it('confirms pending and complete acceptance without completing the operation or reading its answers', async () => {
    const opened = round();
    const request = save(opened);
    assert.equal(await model.wasOfficialSaveAccepted(request), false);
    coll('contest.answers').beforeInsert = () => {
        coll('contest.answers').beforeInsert = undefined;
        throw new Error('answer interrupted');
    };
    await assert.rejects(model.saveOfficialKind(request), /answer interrupted/);
    coll('contest.answers').oneReads = [];
    const before = clone(coll('contest.answerOperations').docs);
    assert.equal(await model.wasOfficialSaveAccepted(request), true);
    assert.deepEqual(coll('contest.answerOperations').docs, before);
    assert.equal(coll('contest.answers').docs.length, 0);
    assert.equal(coll('contest.answers').oneReads.length, 0);
    assert.deepEqual(coll('contest.answerOperations').oneReads.at(-1)?.options, { projection: { _id: 0, state: 1 } });
    await model.saveOfficialKind(request);
    assert.equal(coll('contest.answerOperations').docs[0].state, 'complete');
    assert.equal(await model.wasOfficialSaveAccepted(request), true);
});

it('does not claim acceptance for another scope, kind, body or base version using the same operation ID', async () => {
    const request = save(round());
    await model.saveOfficialKind(request);
    const variants: Partial<Parameters<typeof model.wasOfficialSaveAccepted>[0]>[] = [
        { domainId: 'other' }, { tid: new ObjectId() }, { roundId: new ObjectId() }, { uid: 2 },
        { contestTeamId: new ObjectId() }, { kind: 'multi' }, { operationId: 'other' },
        { items: [{ ...request.items[0], body: { main: 'B' } }] },
        { items: [{ ...request.items[0], baseVersion: 1 }] },
    ];
    for (const variant of variants) assert.equal(await model.wasOfficialSaveAccepted({ ...request, ...variant }), false);
    assert.equal(await model.wasOfficialSaveAccepted(request), true);
});

it('propagates failed acceptance lookups and malformed accepted state instead of declaring rejection', async () => {
    const request = save(round());
    await model.saveOfficialKind(request);
    coll('contest.answerOperations').beforeFindOne = () => { throw new Error('operation lookup unavailable'); };
    await assert.rejects(model.wasOfficialSaveAccepted(request), /operation lookup unavailable/);
    coll('contest.answerOperations').beforeFindOne = undefined;
    coll('contest.answerOperations').docs[0].state = 'broken';
    await assert.rejects(model.wasOfficialSaveAccepted(request), /set_answer_operation_invalid/);
});

it('rejects stale pre-validation timestamps when the final acceptance boundary has passed', async () => {
    const opened = round();
    contestDoc.endAt = new Date(+baseTime - 10);
    const request = save(opened, 'stale-time', new Date(+baseTime - 100));
    await assert.rejects(model.saveOfficialKind(request));
    assert.deepEqual(claimed, [1]);
    assert.equal(coll('contest.answerOperations').docs.length, 0);
    await assert.rejects(model.bindCodeSubmitToRound(domainId, tid, 1, 2, undefined, new Date(+baseTime - 100)));
});

it('retries a partially accepted multi-answer operation after the deadline with one version per answer', async () => {
    const opened = round();
    const request = save(opened);
    request.items.push({ pid: 3, body: { main: 'B' }, baseVersion: 0 });
    coll('contest.answers').beforeInsert = (doc) => {
        if (doc.pid === 3) {
            coll('contest.answers').beforeInsert = undefined;
            throw new Error('second answer interrupted');
        }
    };
    await assert.rejects(model.saveOfficialKind(request), /second answer interrupted/);
    assert.equal(coll('contest.answers').docs.length, 1);
    const result = await model.saveOfficialKind({ ...request, now: new Date(+contestDoc.endAt + 1000) });
    assert.deepEqual(result.versions, { 1: 1, 3: 1 });
    assert.deepEqual(coll('contest.answers').docs.map((doc) => doc.version), [1, 1]);
    assert.equal(coll('contest.answerOperations').docs[0].state, 'complete');
    await model.handInRound(opened, config.settings, baseTime, contestDoc.endAt);
    assert.deepEqual(await model.saveOfficialKind(request), result);
    await assert.rejects(model.saveOfficialKind({ ...request, items: [{ ...request.items[0], body: { main: 'changed' } }] }));
    await assert.rejects(model.saveOfficialKind({ ...request, operationId: 'different' }));
});

it('rejects a wrong participant and a mismatched requested round before accepting a save', async () => {
    const opened = round();
    await assert.rejects(model.saveOfficialKind({ ...save(opened), uid: 2 }));
    await assert.rejects(model.saveOfficialKind({ ...save(opened), roundId: new ObjectId() }));
    assert.equal(coll('contest.answerOperations').docs.length, 0);
    await model.saveOfficialKind(save(opened));
    const second = round(2);
    await assert.rejects(model.saveOfficialKind(save(second)));
    assert.equal(coll('contest.answers').docs.length, 1);
});

it('keeps one manual Record identity on retry and prevents an old grade from changing a later answer', async () => {
    problems.set(1, subjectiveProblem());
    const opened = round();
    const request = { ...save(opened), kind: 'subjective' as const };
    failManual = true;
    await assert.rejects(model.saveOfficialKind(request), /manual record interrupted/);
    await model.saveOfficialKind(request);
    assert.equal(new Set(manualIds).size, 1);
    const [first] = await model.getOfficialAnswers(domainId, opened);
    assert.equal(first.status, STATUS.STATUS_WAITING);
    assert.equal((await model.projectParticipantStatus(domainId, tid, 1)).setJudgePending, true);
    await model.saveOfficialKind({ ...request, operationId: 'second', items: [{ pid: 1, body: { main: 'B' }, baseVersion: 1 }] });
    const [second] = await model.getOfficialAnswers(domainId, opened);
    assert.notEqual(second.rid, first.rid);
    assert.equal(await model.applyManualAnswerGrade(domainId, tid, opened._id, 1, new ObjectId(first.rid), 1, 100, STATUS.STATUS_ACCEPTED), false);
    assert.equal(await model.applyManualAnswerGrade(domainId, tid, opened._id, 1, new ObjectId(second.rid), 2, 60, STATUS.STATUS_WRONG_ANSWER), true);
    assert.equal((await model.getOfficialAnswers(domainId, opened))[0].rawScore, 60);
    assert.deepEqual((await model.readParticipantScore(domainId, tid, 1)).problemStats.get(1), { nSubmit: 2, nAccept: 0 });
});

it('filters scores before round selection and reconstructs the accepted answer at a frozen cutoff', async () => {
    const first = round(1, 'closed');
    answer(first, 1, 1);
    answer(first, 3, 99);
    const second = round(2, 'closed');
    answer(second, 1, 60);
    const visible = await model.readParticipantScore(domainId, tid, 1, undefined, { visibility: (_round, pid) => ({ score: pid === 1, verdict: pid === 1 }) });
    assert.equal(visible.score, 60);
    assert.ok(visible.setRoundId.equals(second._id));
    assert.equal(visible.detail[3], undefined);
    coll('contest.rounds').docs = [];
    coll('contest.answers').docs = [];
    const opened = round();
    await model.saveOfficialKind(save(opened));
    const [firstSave] = await model.getOfficialAnswers(domainId, opened);
    await model.saveOfficialKind({ ...save(opened, 'second', new Date(+firstSave.acceptedAt + 2000)),
        items: [{ pid: 1, body: { main: 'B' }, baseVersion: 1 }] });
    const frozen = await model.readParticipantScore(domainId, tid, 1, undefined, { cutoff: firstSave.acceptedAt });
    assert.equal(frozen.score, 100);
    assert.deepEqual(frozen.problemStats.get(1), { nSubmit: 1, nAccept: 1 });
    const live = await model.readParticipantScore(domainId, tid, 1);
    assert.equal(live.score, 0);
    assert.deepEqual(live.problemStats.get(1), { nSubmit: 2, nAccept: 1 });
});

it('shares only paper metadata across concurrent scoreboard rows and reads fresh scores and rules', async () => {
    contestDoc.pids = [1, 2];
    const first = round(1, 'closed', [1, 2]);
    const team = new ObjectId();
    const second = round(1, 'closed', [2, 1]);
    second.participantKey = model.participantKey(1, team);
    const saved = answer(first, 1, 30);
    answer(second, 1, 80);
    const contest = require('../src/model/contest.ts') as typeof import('../src/model/contest');
    const tdoc = await contest.get(domainId, tid);
    const read = model.createParticipantScoreReader(tdoc);
    const rows = await Promise.all([read(1), read(1, team), read(2)]);
    assert.deepEqual(rows.map((row) => row.score), [30, 80, 0]);
    assert.deepEqual(problemReads.slice().sort(), [1, 2]);

    saved.rawScore = 60;
    assert.equal((await read(1)).score, 60);
    assert.equal(problemReads.length, 2);
    problems.set(1, { problemKind: 'programming', config: {} });
    assert.equal((await model.createParticipantScoreReader(tdoc)(1)).score, 0);
    assert.equal(problemReads.length, 4);
});

it('does not let a hand-in after the frozen cutoff change the selected frozen round', async () => {
    const first = round(1, 'closed', [1]);
    answer(first, 1, 50);
    const second = round(2, 'open', [1]);
    answer(second, 1, 100);
    const cutoff = new Date(+baseTime + 1000);
    assert.equal((await model.readParticipantScore(domainId, tid, 1, undefined, { cutoff })).score, 50);
    await model.handInRound(second, config.settings, new Date(+baseTime + 2000), contestDoc.endAt);
    assert.equal((await model.readParticipantScore(domainId, tid, 1, undefined, { cutoff })).score, 50);
    assert.equal((await model.readParticipantScore(domainId, tid, 1, undefined, { cutoff: new Date(+baseTime + 3000) })).score, 100);
});

function subjectiveProblem() {
    return { problemKind: 'subjective', config: { type: 'objective', answers: { main: ['', 100, { kind: 'subjective' }] } } };
}

it('loads distinct problem kinds once across changed rounds and rejects missing problems before writing', async () => {
    const first = round(1, 'closed');
    const second = round(2, 'closed', [2, 1]);
    answer(first, 3, 40);
    answer(second, 1, 50);
    const state = await model.projectParticipantStatus(domainId, tid, 1);
    assert.equal(state.score, 50);
    assert.deepEqual(problemBatches, [[1, 2, 3]]);
    assert.equal(problemReads.length, 0);
    problems.delete(3);
    answer(first, 1, 60);
    await assert.rejects(model.projectParticipantStatus(domainId, tid, 1), { name: 'ValidationError' });
    assert.equal(first.total, 40);
});

it('parses YAML program-fill mode before scoring and keeps a proven locked legacy result', async () => {
    problems.set(2, { problemKind: 'program_fill', config: 'type: fill\nmode: compile\n' });
    const closed = round(1, 'closed', [2]);
    coll('record').docs.push({ _id: new ObjectId(), domainId, setRoundId: closed._id, pid: 2, score: 80,
        status: STATUS.STATUS_ACCEPTED, judgeAt: baseTime, setAcceptedAt: baseTime });
    assert.equal((await model.projectParticipantStatus(domainId, tid, 1)).score, 80);
    closed.legacy = { sourceRule: 'exam', sourceStatusId: new ObjectId(), missingRounds: 2, incompleteHistory: true, scoreLocked: true };
    closed.roundNo = 3;
    coll('record').docs = [];
    problems.clear();
    assert.equal((await model.projectParticipantStatus(domainId, tid, 1)).score, 80);
    await assert.rejects(model.projectParticipantStatus(domainId, tid, 1, undefined, closed._id), /legacy_score_locked/);
    await assert.rejects(model.markRoundScoreDirty(domainId, tid, closed._id), /legacy_score_locked/);
    assert.equal(closed.scoreDirty, false);
});

it('persists explicit closeReason on timeout, student hand-in, and admin force hand-in, and honors extended effectiveDeadlineAt', async () => {
    const futureBegin = new Date(Date.now() + 60_000);
    const futureEnd = new Date(futureBegin.getTime() + 3_600_000);
    contestDoc.beginAt = futureBegin;
    contestDoc.endAt = futureEnd;

    // Timeout settlement writes closeReason='timeout'
    const r1 = round(1, 'open');
    r1.startedAt = futureBegin;
    await model.settleParticipant(domainId, tid, 1, { now: futureEnd });
    const settled = coll('contest.rounds').docs.find((d) => same(d._id, r1._id));
    assert.equal(settled?.state, 'closed');
    assert.equal(settled?.closeReason, 'timeout');

    // Extended round past T stays open during settle and accepts saveOfficialKind
    const r2 = round(2, 'open');
    r2.startedAt = futureBegin;
    r2.effectiveDeadlineAt = new Date(futureEnd.getTime() + 1_200_000); // T + 20m
    const afterT = new Date(futureEnd.getTime() + 300_000); // T + 5m
    await model.settleParticipant(domainId, tid, 1, { now: afterT });
    assert.equal(coll('contest.rounds').docs.find((d) => same(d._id, r2._id))?.state, 'open');
    const saved = await model.saveOfficialKind({
        ...save(r2, 'op-after-T', afterT),
        finalEnd: futureEnd,
    });
    assert.deepEqual(saved.versions, { 1: 1 });

    // Explicit student_hand_in and admin_force_hand_in close reasons persist on handInRound
    await model.handInRound(r2, config.settings, afterT, futureEnd, { closeReason: 'student_hand_in' });
    assert.equal(coll('contest.rounds').docs.find((d) => same(d._id, r2._id))?.closeReason, 'student_hand_in');

    const r3 = round(3, 'open');
    r3.startedAt = futureBegin;
    await model.handInRound(r3, config.settings, futureBegin, futureEnd, { closeReason: 'admin_force_hand_in', bypassControlChecks: true });
    assert.equal(coll('contest.rounds').docs.find((d) => same(d._id, r3._id))?.closeReason, 'admin_force_hand_in');
});

it('CORE-03: handInRound closing open round and settleInside timeout settlement both unset stale supplementPids', async () => {
    const futureBegin = new Date(Date.now() + 60_000);
    const futureEnd = new Date(futureBegin.getTime() + 3_600_000);
    contestDoc.beginAt = futureBegin;
    contestDoc.endAt = futureEnd;

    // 1) Open round with stale supplementPids closed via handInRound
    const rOpenHandIn = round(1, 'open');
    rOpenHandIn.startedAt = futureBegin;
    coll('contest.rounds').docs[0].supplementPids = [99];
    await model.handInRound(rOpenHandIn, config.settings, new Date(futureBegin.getTime() + 60_000), futureEnd, {
        closeReason: 'student_hand_in',
        bypassControlChecks: true,
    });
    const afterHandIn = coll('contest.rounds').docs.find((d) => same(d._id, rOpenHandIn._id));
    assert.equal(afterHandIn?.state, 'closed');
    assert.equal(afterHandIn?.closeReason, 'student_hand_in');
    assert.equal(afterHandIn?.supplementPids, undefined);

    // 2) Open round with stale supplementPids closed via settleInside natural timeout
    const rOpenTimeout = round(2, 'open');
    rOpenTimeout.startedAt = futureBegin;
    const rawTimeoutDoc = coll('contest.rounds').docs.find((d) => same(d._id, rOpenTimeout._id))!;
    rawTimeoutDoc.supplementPids = [99];
    await model.settleParticipant(domainId, tid, 1, { now: futureEnd });
    const afterTimeout = coll('contest.rounds').docs.find((d) => same(d._id, rOpenTimeout._id));
    assert.equal(afterTimeout?.state, 'closed');
    assert.equal(afterTimeout?.closeReason, 'timeout');
    assert.equal(afterTimeout?.supplementPids, undefined);
});

it('rechecks required device and recording facts before issuing a configured individual or team paper', async () => {
    const { withReadiness } = require('../src/model/exam-readiness') as typeof import('../src/model/exam-readiness');
    const target = {
        domainId, tid: tid.toHexString(), eventId: new ObjectId().toHexString(), uid: 1,
        machineId: 'pc', sessionId: 's1', bindingRev: 7, bindingEpoch: 1,
    };
    const input = {
        domainId, tid, uid: 1, settings: config.settings, clock: () => baseTime, beginAt: contestDoc.beginAt,
        endAt: contestDoc.endAt, poolPids: [1], poolKinds: new Map([[1, 'single' as const]]), randomInt: () => 0,
    };
    const current = {
        target, policy: { revision: 1, required: ['recording' as const] }, frame: null, admission: null, approvals: [],
        intent: { roundId: null, roundNo: 1 }, now: Date.now(), controlVersion: 0,
    };
    const remember = async () => { assert.fail('blocked admission must not persist'); };
    for (const contestTeamId of [new ObjectId(), null]) {
        await withReadiness({ current, revalidate: async () => true, remember }, async () => {
            await assert.rejects(model.openOrResumeRound({ ...input, contestTeamId }), (e: { params: string[] }) => e.params?.[0] === 'exam_control_readiness_wait');
        });
        assert.equal(coll('contest.rounds').docs.length, 0);
        assert.equal(claimed.length, 0);
    }
    const first = round();
    await withReadiness({ current, revalidate: async () => true, remember }, async () => {
        await assert.rejects(model.openOrResumeRound(input), (e: { params: string[] }) => e.params?.[0] === 'exam_control_readiness_wait');
        await assert.rejects(model.saveOfficialKind(save(first)), (e: { params: string[] }) => e.params?.[0] === 'exam_control_readiness_wait');
    });
    assert.equal(coll('contest.rounds').docs.length, 1);
    assert.equal(coll('contest.rounds').docs[0].startedAt.getTime(), first.startedAt.getTime());
});

it('persists the confirming operation with the closure and replaces it only on a real supplement hand-in', async () => {
    const opened = round(1, 'open');
    const now = new Date(Date.now() + 1000);
    const until = new Date(+now + 180000);
    opened.startedAt = now;
    const raw = coll('contest.rounds').docs[0];
    const finish = (operationId: string) => model.handInRound(opened, config.settings, now, until, {
        closeReason: 'student_hand_in', finishOperationId: operationId,
    });
    await finish('op-confirm');
    assert.equal(raw.finishOperationId, 'op-confirm');
    assert.equal(raw.state, 'closed');
    const stamp = raw.closedAt;
    await finish('op-later');
    assert.equal(raw.finishOperationId, 'op-confirm');
    raw.supplementPids = [98];
    await finish('op-supplement');
    assert.equal(raw.finishOperationId, 'op-supplement');
    assert.equal(raw.closedAt, stamp);
    assert.equal(raw.supplementPids, undefined);
});

it('leaves the participant available to a team recalculation while an append waits for the team', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const key = `t:${new ObjectId()}`;
    const recalc = withContestTeamBoundary(domainId, tid, async () => {
        entered.resolve();
        await resume.promise;
        await withSetParticipantBoundary(domainId, tid, key, async () => {});
    });
    await entered.promise;
    const append = model.settleAndSyncMidExamBatchForParticipant(
        domainId, tid, key, { ...contestDoc, vigilEnabled: true } as Parameters<typeof model.settleAndSyncMidExamBatchForParticipant>[3],
        baseTime, [],
    );
    try {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        assert.equal(coll('contest.rounds').reads.length, 0);
    } finally {
        resume.resolve();
        await Promise.all([recalc, append]);
    }
    assert.ok(coll('contest.rounds').reads.length > 0);
});

it('persists judgeMaxScore on contest.answers in saveOfficialKind so stale rawMax=100 still awards full objective points', async () => {
    problems.set(1, {
        problemKind: 'blank',
        config: {
            type: 'objective',
            answers: {
                q1: ['foo', 8, { kind: 'blank' }],
                q2: ['bar', 12, { kind: 'blank' }],
            },
        },
    });
    const opened = round(1, 'open', [1]);
    await model.saveOfficialKind({
        ...save(opened, 'obj-20'),
        kind: 'blank',
        items: [{ pid: 1, body: { q1: 'foo', q2: 'bar' }, baseVersion: 0 }],
    });
    const stored = coll('contest.answers').docs.find((doc) => doc.pid === 1);
    assert.ok(stored);
    assert.equal(stored.rawScore, 20);
    assert.equal(stored.judgeMaxScore, 20);

    const scored = roundTotal(
        config.settings,
        [1],
        [{
            pid: 1,
            rawScore: stored.rawScore,
            judgeMaxScore: stored.judgeMaxScore,
            status: stored.status,
            acceptedAt: stored.acceptedAt,
        }],
        [],
        new Map([[1, 1]]),
        new Set<number>(),
        opened.startedAt,
        { 1: { rawMax: 100, points: 20 } },
    );
    assert.equal(scored.total, 20);

    // Updating existing answer to a 0-point objective config MUST $unset stale judgeMaxScore in contest.answers
    problems.set(1, {
        problemKind: 'blank',
        config: {
            type: 'objective',
            answers: {
                q1: ['foo', 0, { kind: 'blank' }],
                q2: ['bar', 0, { kind: 'blank' }],
            },
        },
    });
    await model.saveOfficialKind({
        ...save(opened, 'obj-zero', new Date(+baseTime + 1000)),
        kind: 'blank',
        items: [{ pid: 1, body: { q1: 'foo', q2: 'baz' }, baseVersion: 1 }],
    });
    const cleared = coll('contest.answers').docs.find((doc) => doc.pid === 1);
    assert.ok(cleared);
    assert.equal(cleared.version, 2);
    assert.equal('judgeMaxScore' in cleared, false);
});
