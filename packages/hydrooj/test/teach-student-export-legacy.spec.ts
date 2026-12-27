import assert from 'node:assert/strict';
import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Tdoc } from '../src/interface';
import type { TeachParticipant } from '../src/lib/teach-participants';
import { ValidationError } from '../src/error';

const load = createRequire(__filename);
const domainId = 'teaching';
const tid = new ObjectId();
const now = new Date('2026-01-02T12:00Z');
const startAt = new Date('2026-01-02T11:00Z');
const beginAt = new Date('2026-01-02T10:00Z');
const endAt = new Date('2026-01-02T14:00Z');
const scored = { kind: 'papers', round: 'scored' } as const;
const latest = { kind: 'papers', round: 'latest' } as const;
const grades = { kind: 'grades', round: 'scored' } as const;
const student: TeachParticipant = {
    uid: 3, uname: 'u3', studentId: '0003', realName: '甲', groupIds: ['a', 'b'], attended: true,
    startAt: null, finalizedAt: null, lastSubmitAt: null, late: false, problems: {},
};
const tdoc = (rule: string, extra: Partial<Tdoc> = {}): Tdoc => ({
    domainId, docId: tid, _id: tid, title: 'test', beginAt, endAt, rule, owner: 2, docType: 30, content: '',
    attend: 1, duration: 0, pids: [10], score: { 10: 20 }, ...extra,
});
type Row = Record<string, unknown>;
const statuses: Row[] = [];
const records: Row[] = [];
const drafts: Row[] = [];
const kinds: Record<number, string> = { 10: 'programming', 11: 'true_false', 12: 'subjective', 13: 'function' };
const codeReads: string[][] = [];
const oldModules = new Map<string, NodeModule | undefined>();
function mock(path: string, exports: unknown) {
    const id = load.resolve(path);
    oldModules.set(id, load.cache[id]);
    load.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] } as NodeModule;
}

function cursor(rows: Row[], source: string) {
    return { project(fields: Row) {
        if (source === 'records' && fields.code) codeReads.push(rows.map((row) => String(row._id)));
        if (source === 'drafts') assert.equal(fields.code, undefined, 'never read a staged program');
        return { async toArray() {
            return rows.map((row) => Object.fromEntries(Object.entries(row)
                .filter(([key]) => fields[key] || (key === 'files' && fields['files.code']) || (key === 'journal' && fields['journal.rid']))));
        } };
    } };
}

mock('../src/service/db', { collection() { throw new Error('a paper without edition references cannot read the archive'); } });
mock('../src/model/document', {
    TYPE_CONTEST: 30,
    getMultiStatus(domain: string, type: number, query: { docId: ObjectId; attend: number; uid: { $in: number[] } }) {
        assert.equal(domain, domainId);
        assert.equal(type, 30);
        assert.equal(query.docId, tid);
        assert.equal(query.attend, 1);
        return cursor(statuses.filter((s) => query.uid.$in.includes(Number(s.uid))), 'status');
    },
});
mock('../src/model/paper-draft', { coll: { find(query: Row) {
    assert.equal(query.domainId, domainId);
    assert.equal(query.tid, tid);
    return cursor(drafts, 'drafts');
} } });
mock('../src/model/record', {
    getMulti(domain: string, query: { [key: string]: unknown; _id?: { $in: ObjectId[] }; uid: { $in: number[] }; status: { $nin: number[] } }) {
        assert.equal(domain, domainId);
        assert.equal(query.contest, tid);
        for (const key of ['setPractice', 'setPracticePretest', 'virtualAttemptId', 'input', 'contestTeamId', 'scoreCancellation']) {
            assert.deepEqual(query[key], { $exists: false });
        }
        return cursor(records.filter((r) => query.uid.$in.includes(Number(r.uid)) && !query.status.$nin.includes(Number(r.status))
            && (!query._id || query._id.$in.some((id) => id.equals(String(r._id))))), 'records');
    },
});
mock('../src/model/problem', { async getList(domain: string, pids: number[]) {
    assert.equal(domain, domainId);
    return Object.fromEntries(pids.map((pid) => [pid, {
        docId: pid, pid: `P${pid}`, title: `题目${pid}`, content: `描述${pid}`, problemKind: kinds[pid],
        config: { type: 'default', maxScore: pid === 13 ? 50 : 100 },
    }]));
} });
const { legacyStudentExports } = load('../src/lib/teach-student-export-legacy') as typeof import('../src/lib/teach-student-export-legacy');

beforeEach(() => {
    statuses.length = records.length = drafts.length = codeReads.length = 0;
});
after(() => {
    for (const [id, old] of oldModules) {
        if (old) load.cache[id] = old;
        else delete load.cache[id];
    }
});

function submit(pid: number, code: string, score: number, extra: Row = {}) {
    const rid = new ObjectId();
    records.push({ _id: rid, uid: student.uid, pid, score, code, lang: 'cpp', status: STATUS.STATUS_ACCEPTED, ...extra });
    return { rid, pid, score, status: STATUS.STATUS_ACCEPTED };
}

describe('legacy teacher exports', () => {
    it('retains fixed paper order for grades and rejects a changed question set', async () => {
        statuses.push({ uid: 3, startAt, issuedPaperPids: [11, 10], issuedStatements: { 10: 'a', 11: 'b' } });
        const exam = tdoc('exam', { pids: [10, 11] });
        const [row] = await legacyStudentExports(exam, [student], grades, now);
        assert.deepEqual(row.problems.map((problem) => problem.pid), [11, 10]);
        assert.ok(row.problems.every((problem) => !problem.paper));
        await assert.rejects(legacyStudentExports({ ...exam, pids: [10, 12] }, [student], grades, now), ValidationError);
    });

    it('retains the frozen retake and its ordinal, never mixes older answers or unstarted students into a paper', async () => {
        const exam = tdoc('exam', { pids: [10, 11, 12, 13], examPaperQuotas: { programming: 1, true_false: 1, subjective: 1 } });
        submit(10, 'old', 100);
        const floor = new ObjectId();
        const current = submit(11, "main: 'A'", 100);
        statuses.push({ uid: 3, startAt, examJournalAfter: floor, examAttemptsUsed: 1, examPaperPids: [12, 11, 10],
            detail: { 11: current }, score: 100 }, { uid: 4 });
        drafts.push({ uid: 3, pid: 10, code: 'unsubmitted' }, { uid: 3, pid: 12, answers: { main: 'prior' }, updatedAt: beginAt });
        const [paper, unstarted] = await legacyStudentExports(exam, [student, { ...student, uid: 4 }], latest, now);
        assert.equal(paper.roundNo, 2);
        assert.equal(paper.state, 'open');
        assert.equal(paper.maxScore, 220);
        assert.deepEqual(paper.problems.map((p) => p.pid), [12, 11, 10]);
        assert.deepEqual(paper.problems.map((p) => p.status), ['unanswered', 'answered', 'unanswered']);
        assert.equal(paper.problems[1].paper.answer, '对');
        assert.equal(paper.problems[1].displayPid, 'P11');
        assert.deepEqual(codeReads, [[String(current.rid)]]);
        assert.equal(unstarted.state, 'unstarted');
        assert.equal(unstarted.total, null);
        assert.equal(unstarted.roundNo, null);
        assert.deepEqual(unstarted.problems, []);
    });

    it('prefers the stored IOI scoring submission, reports a later pending submission and ignores cancellations', async () => {
        const best = submit(10, 'counted', 100);
        const waiting = submit(10, 'pending', 0, { status: STATUS.STATUS_WAITING });
        submit(10, 'cancelled', 100, { status: STATUS.STATUS_CANCELED });
        submit(10, 'foreign', 100, { uid: 999 });
        statuses.push({ uid: 3, score: 20, detail: { 10: best } });
        const [counted] = await legacyStudentExports(tdoc('ioi'), [student], scored, now);
        assert.equal(counted.problems[0].paper.submissions[0].code, 'counted');
        const [last] = await legacyStudentExports(tdoc('ioi'), [student], latest, now);
        const p = last.problems[0];
        assert.equal(p.score, 20);
        assert.equal(last.total, 20);
        assert.equal(p.status, 'judging');
        assert.equal(p.paper.submissions[0].code, 'pending');
        assert.equal(p.paper.submissions[0].rid, String(waiting.rid));
        assert.equal(p.paper.submissions[0].score, null);
    });

    it('keeps the homework penalty already applied, differentiates saved answers, graded zero and waiting for manual review', async () => {
        const homework = tdoc('homework', { pids: [10, 11, 12, 13] });
        const answer = submit(10, 'submitted', 100);
        const manual = submit(12, 'essay', 0, { status: STATUS.STATUS_WAITING, manualPending: true });
        const zero = submit(13, '{"answer":"zero"}', 0);
        statuses.push({ uid: 3, score: 100, penaltyScore: 16, detail: {
            10: { ...answer, penaltyScore: 16 }, 12: { ...manual, status: STATUS.STATUS_WAITING, penaltyScore: 0 }, 13: { ...zero, penaltyScore: 0 },
        } });
        drafts.push({ uid: 3, pid: 11, answers: { main: 'B' }, updatedAt: startAt });
        const [sheet] = await legacyStudentExports(homework, [student], grades, now);
        assert.equal(sheet.total, 16);
        assert.deepEqual(sheet.problems.map((item) => item.score), [16, 0, null, 0]);
        assert.deepEqual(sheet.problems.map((item) => item.status), ['answered', 'answered', 'grading', 'answered']);
        assert.equal(sheet.problems[3].maxScore, 50);
        assert(sheet.problems.every((p) => !('paper' in p)));
        assert.deepEqual(codeReads, []);
        const [paper] = await legacyStudentExports(homework, [student], scored, now);
        assert.equal(paper.problems[0].paper.submissions[0].score, 16);
        assert.equal(paper.problems[1].paper.answer, '错');
        assert.equal(paper.problems[2].paper.answer, 'essay');
        assert.equal(paper.problems[3].paper.submissions[0].code, '【answer】\nzero');
    });

    it('emits strict IOI contributor code once each and distinguishes the raw last score from the combined total', async () => {
        submit(10, 'first', 60, { subtasks: { 1: { score: 30 }, 2: { score: 30 }, 3: { score: 0 } } });
        const last = submit(10, 'second', 40, { subtasks: { 1: { score: 0 }, 2: { score: 0 }, 3: { score: 40 } } });
        statuses.push({ uid: 3, score: 20, detail: { 10: { ...last, score: 100 } } });
        const [paper] = await legacyStudentExports(tdoc('strictioi'), [student], scored, now);
        assert.deepEqual(paper.problems[0].paper.submissions.map(({ code, subtasks }) => [code, subtasks]), [
            ['first', ['1', '2']], ['second', ['3']],
        ]);
        const [recent] = await legacyStudentExports(tdoc('strictioi'), [student], latest, now);
        assert.equal(recent.problems[0].paper.submissions[0].score, 8);
        assert.equal(recent.problems[0].score, 20);
    });

    it('uses the retained Ledo penalty and refuses a scoring record from a different student', async () => {
        const other = submit(10, 'private', 100, { uid: 8 });
        statuses.push({ uid: 3, score: 19, detail: { 10: { ...other, penaltyScore: 95 } } });
        const [sheet] = await legacyStudentExports(tdoc('ledo'), [student], grades, now);
        assert.equal(sheet.problems[0].score, 19);
        await assert.rejects(legacyStudentExports(tdoc('ledo'), [student], scored, now), ValidationError);
    });

    it('does not present an older stored body as the missing last official submission', async () => {
        const scoredAttempt = submit(10, 'counted', 100);
        statuses.push({ uid: 3, score: 20, detail: { 10: scoredAttempt }, journal: [
            scoredAttempt, { ...scoredAttempt, rid: new ObjectId(), score: 30 },
        ] });
        await assert.rejects(legacyStudentExports(tdoc('ioi'), [student], latest, now), ValidationError);
        assert.deepEqual(codeReads, []);
        const [paper] = await legacyStudentExports(tdoc('ioi'), [student], scored, now);
        assert.equal(paper.problems[0].paper.submissions[0].code, 'counted');
    });

    it('applies Ledo retry decay to the selected last code without changing the earlier counting score', async () => {
        const first = submit(10, 'first', 100);
        submit(10, 'last', 80);
        statuses.push({ uid: 3, score: 20, detail: { 10: { ...first, penaltyScore: 100 } } });
        const [paper] = await legacyStudentExports(tdoc('ledo'), [student], latest, now);
        assert.equal(paper.total, 20);
        assert.equal(paper.problems[0].score, 20);
        assert.equal(paper.problems[0].paper.submissions[0].score, 15.2);
    });

    it('distinguishes later saved homework answers from the version an existing score came from', async () => {
        const original = submit(11, 'main: A', 100);
        statuses.push({ uid: 3, score: 100, penaltyScore: 100, detail: { 11: { ...original, penaltyScore: 100 } } });
        drafts.push({ uid: 3, pid: 11, answers: { main: 'B' }, contentAcceptedAt: new Date(+original.rid.getTimestamp() + 1000) });
        const homework = tdoc('homework', { pids: [11] });
        const [marked] = await legacyStudentExports(homework, [student], scored, now);
        const [last] = await legacyStudentExports(homework, [student], latest, now);
        assert.equal(marked.problems[0].paper.answer, '对');
        assert.equal(last.problems[0].paper.answer, '错');
        assert.equal(last.problems[0].score, 100);
    });

    it('uses matching kind-submit snapshots to restore pre-contentAcceptedAt objective and subjective saves', async () => {
        const answer = submit(11, 'main: A', 100);
        const essay = submit(12, 'original text', 60);
        statuses.push({ uid: 3, penaltyScore: 160, detail: {
            11: { ...answer, penaltyScore: 100 }, 12: { ...essay, penaltyScore: 60 },
        } });
        const updatedAt = new Date(+essay.rid.getTimestamp() + 1000);
        drafts.push(
            { uid: 3, pid: 11, answers: { main: 'B' }, submittedAnswers: { main: 'A' }, updatedAt },
            { uid: 3, pid: 12, answers: { main: 'revision' }, submittedAnswers: { main: 'original text' }, updatedAt },
        );
        const homework = tdoc('homework', { pids: [11, 12] });
        const [marked] = await legacyStudentExports(homework, [student], scored, now);
        const [last] = await legacyStudentExports(homework, [student], latest, now);
        assert.deepEqual(marked.problems.map((p) => p.paper.answer), ['对', 'original text']);
        assert.deepEqual(last.problems.map((p) => p.paper.answer), ['错', 'revision']);
        assert.deepEqual(last.problems.map((p) => p.score), [100, 60]);
        assert.equal(last.total, marked.total);
    });

    it('rejects a metadata-only timestamp or a stale snapshot when the latest answer is ambiguous', async () => {
        const original = submit(11, 'main: A', 100);
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...original, penaltyScore: 100 } } });
        const updatedAt = new Date(+original.rid.getTimestamp() + 10000);
        drafts.push({ uid: 3, pid: 11, answers: { main: 'B' }, updatedAt });
        const homework = tdoc('homework', { pids: [11] });
        await assert.rejects(legacyStudentExports(homework, [student], latest, now), ValidationError);
        drafts[0].submittedAnswers = { main: 'B' };
        await assert.rejects(legacyStudentExports(homework, [student], latest, now), ValidationError);
        const [marked] = await legacyStudentExports(homework, [student], scored, now);
        assert.equal(marked.problems[0].paper.answer, '对');
        const [sheet] = await legacyStudentExports(homework, [student], grades, now);
        assert.equal(sheet.total, 100);
    });

    it('honours provable draft time bounds and exact acceptance times within a single ObjectId second', async () => {
        const original = submit(11, 'main: A', 100);
        const timestamp = +original.rid.getTimestamp();
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...original, penaltyScore: 100 } } });
        drafts.push({ uid: 3, pid: 11, answers: { main: 'B' }, updatedAt: new Date(timestamp - 1) });
        const homework = tdoc('homework', { pids: [11] });
        const latestAnswer = async () => (await legacyStudentExports(homework, [student], latest, now))[0].problems[0].paper.answer;
        assert.equal(await latestAnswer(), '对');
        drafts[0].createdAt = drafts[0].updatedAt = new Date(timestamp + 1000);
        assert.equal(await latestAnswer(), '错');
        drafts[0].createdAt = new Date(timestamp);
        drafts[0].contentAcceptedAt = new Date(timestamp + 200);
        await assert.rejects(latestAnswer(), ValidationError);
        records[0].setAcceptedAt = new Date(timestamp + 250);
        assert.equal(await latestAnswer(), '对');
        records[0].setAcceptedAt = new Date(timestamp + 150);
        assert.equal(await latestAnswer(), '错');
    });

    it('never invents a frozen paper or a retake floor for unresolved history', async () => {
        statuses.push({ uid: 3, startAt });
        await assert.rejects(legacyStudentExports(tdoc('exam', { examPaperQuotas: { programming: 1 } }), [student], grades, now),
            ValidationError);
        statuses[0].examAttemptsUsed = 1;
        await assert.rejects(legacyStudentExports(tdoc('exam'), [student], grades, now), ValidationError);
        assert.deepEqual(codeReads, []);
    });
});
