import assert from 'node:assert/strict';
import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { examJournalEntryFromRecord } from '../src/lib/exam-paper';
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
let beforeDraftRead: (() => void) | undefined;
const kinds: Record<number, string> = { 10: 'programming', 11: 'true_false', 12: 'subjective', 13: 'function' };
const codeReads: string[][] = [];
const reads: { source: string; fields?: Row }[] = [];
const oldModules = new Map<string, NodeModule | undefined>();
function mock(path: string, exports: unknown) {
    const id = load.resolve(path);
    oldModules.set(id, load.cache[id]);
    load.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] } as NodeModule;
}

function cursor(rows: Row[], source: string) {
    return { project(fields: Row) {
        reads.push({ source, fields });
        if (source === 'records' && fields.code) codeReads.push(rows.map((row) => String(row._id)));
        if (source === 'drafts') assert.equal(fields.code, undefined, 'never read a staged program');
        return { async toArray() {
            return rows.map((row) => {
                const copy = Object.fromEntries(Object.entries(row)
                    .filter(([key]) => fields[key] || (key === 'files' && fields['files.code'])));
                if (fields['journal.rid'] && Array.isArray(row.journal)) {
                    copy.journal = row.journal.map((entry) => Object.fromEntries(Object.entries(entry)
                        .filter(([key]) => fields[`journal.${key}`])));
                }
                if (row.display) {
                    const cells = Object.entries(row.display).filter(([pid]) => fields[`display.${pid}.npending`])
                        .map(([pid, cell]) => [pid, cell && typeof cell === 'object' && 'npending' in cell ? { npending: cell.npending } : {}]);
                    if (cells.length) copy.display = Object.fromEntries(cells);
                }
                if (fields.hasFrozenSubmissions) copy.hasFrozenSubmissions = Object.keys(row.display ?? {}).length > 0;
                if (fields.hasIssuedPaper) copy.hasIssuedPaper = 'issuedStatements' in row || 'issuedPaperPids' in row;
                if (fields.hasScoreEvidence) copy.hasScoreEvidence = !!(Object.keys(row.detail ?? {}).length || row.score || row.penaltyScore);
                if (fields.hasAnswer) {
                    copy.hasAnswer = Object.values(row.answers ?? {}).some((answer) =>
                        (Array.isArray(answer) ? answer.join('、') : String(answer)).trim().length > 0);
                }
                return copy;
            });
        } };
    } };
}

let revised = false;
let currentContest: Tdoc;
let duringRosterRead: (() => void) | undefined;
const editions = new Map<string, Row>();
mock('../src/service/db', { collection(name: string) {
    if (['contest.balloon', 'contest.teams', 'contest.teamInvites', 'contest.teamStatuses'].includes(name)) return {};
    reads.push({ source: 'archive' });
    assert.equal(name, 'contest.issuedStatements');
    return {
        find({ _id }: { _id: { $in: string[] } }) {
            return { async toArray() { return _id.$in.map((id) => editions.get(id)).filter(Boolean); } };
        },
        async bulkWrite(writes: { updateOne: { filter: { _id: string }; update: { $setOnInsert: Row } } }[]) {
            for (const { updateOne: { filter, update } } of writes) {
                editions.set(filter._id, { ...filter, ...update.$setOnInsert });
            }
            return { matchedCount: 0, upsertedCount: writes.length };
        },
    };
} });
mock('../src/model/document', {
    TYPE_CONTEST: 30,
    get: async () => currentContest,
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
    beforeDraftRead?.();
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
    reads.push({ source: 'problems' });
    assert.equal(domain, domainId);
    return Object.fromEntries(pids.map((pid) => [pid, {
        docId: pid, pid: `P${pid}`, title: revised ? `新版题目${pid}` : `题目${pid}`, content: `描述${pid}`, problemKind: kinds[pid],
        config: { type: 'default', maxScore: pid === 13 ? 50 : 100 },
    }]));
} });
const previousHydro = global.Hydro;
Object.assign(global, { Hydro: { model: {} } });
mock('../src/context', {});
mock('../src/service/bus', {});
mock('../src/model/user', {});
mock('../src/model/message', {});
mock('../src/model/oplog', {});
const { RULES } = load('../src/model/contest') as typeof import('../src/model/contest');
const { legacyStudentExports, previewLegacyStudents } = load('../src/lib/teach-student-export-legacy') as typeof import('../src/lib/teach-student-export-legacy');
const { captureLegacyPaper } = load('../src/lib/legacy-paper-start') as typeof import('../src/lib/legacy-paper-start');
const { exportAnswerPresence, formatExportAnswer } = load('../src/lib/teach-student-export-content') as typeof import('../src/lib/teach-student-export-content');
mock('../src/lib/teach-access', {
    assertTeachPaperCapability: async () => ({ doc: currentContest, access: { canViewRoster: true } }),
});
mock('../src/lib/teach-participants', {
    async loadTeachParticipants() {
        duringRosterRead?.();
        return { participants: [student], groups: [] };
    },
});
mock('../src/model/set-round', { participantKey: (uid: number) => `u:${uid}` });
const { buildStudentExport } = load('../src/lib/teach-student-export') as typeof import('../src/lib/teach-student-export');

it('projects only the same answer flags as Word for legacy and migrated data in MongoDB',
    { skip: !process.env.SET_MIGRATE_MONGO_BINARY }, async () => {
        const server = await MongoMemoryServer.create({ binary: { systemBinary: process.env.SET_MIGRATE_MONGO_BINARY } });
        const client = new MongoClient(server.getUri());
        try {
            const rows = client.db('export_projection').collection('answers');
            const examples = [
                {}, { main: [] }, { main: [''] }, { main: ' \t' }, { main: 'A' }, { main: ['A', 'B'] }, { main: ['', ''] },
                { a: ' ', b: 'answer' }, { main: '\uFEFF' }, { main: '\u0000' }, 'essay', ' ', null, { main: 2 }, { main: [null] },
            ];
            await rows.insertMany(examples.map((body, index) => ({ index, answers: body, body })));
            const projected = await rows.find().sort({ index: 1 }).project({
                _id: 0, legacy: exportAnswerPresence('$answers'), migrated: exportAnswerPresence('$body'),
            }).toArray();
            const present = (body: unknown, text: boolean) => {
                try {
                    return formatExportAnswer(text ? 'subjective' : 'single', body) !== null;
                } catch (error) {
                    if (!(error instanceof TypeError) || error.message !== 'teach_export_answer_invalid') throw error;
                    return null;
                }
            };
            assert.deepEqual(projected, examples.map((body) => ({ legacy: present(body, false), migrated: present(body, true) })));
        } finally {
            await client.close();
            await server.stop();
        }
    });

beforeEach(() => {
    statuses.length = records.length = drafts.length = codeReads.length = 0;
    reads.length = 0;
    editions.clear();
    revised = false;
    beforeDraftRead = undefined;
    duringRosterRead = undefined;
    currentContest = tdoc('exam', { score: { 10: 100 } });
});
after(() => {
    global.Hydro = previousHydro;
    for (const [id, old] of oldModules) {
        if (old) load.cache[id] = old;
        else delete load.cache[id];
    }
});

function submit(pid: number, code: string, score: number, extra: Row = {}, rid = new ObjectId()) {
    records.push({ _id: rid, uid: student.uid, pid, score, code, lang: 'cpp', status: STATUS.STATUS_ACCEPTED, ...extra });
    return { rid, pid, score, status: STATUS.STATUS_ACCEPTED };
}

function scoreStoredRecords(doc: Tdoc) {
    const journal = records.map((row) => examJournalEntryFromRecord({
        _id: row._id as ObjectId, uid: student.uid, pid: row.pid, status: row.status,
        score: row.score, subtasks: row.subtasks, setAcceptedAt: row.setAcceptedAt as Date | undefined,
    }));
    statuses.push({ uid: student.uid, startAt, journal, ...RULES[doc.rule].stat(doc, journal) });
    return journal;
}

describe('legacy teacher exports', () => {
    [grades, scored].forEach((request) => {
        [true, false].forEach((pending) => {
            it(`rejects mixed grade versions when the roster read overlaps a ${pending ? 'pending' : 'completed'} regrade (${request.kind})`, async () => {
                submit(10, 'AC', 100, { setAcceptedAt: new Date(+startAt + 500) }, ObjectId.createFromTime(+startAt / 1000));
                duringRosterRead = () => {
                    currentContest = tdoc('exam', { score: { 10: 20 }, ...(pending ? { statusRecalcToken: 'pending' } : {}) });
                    scoreStoredRecords(currentContest);
                    assert.equal(statuses[0].score, 20);
                };
                const read = () => buildStudentExport(domainId, { _id: 2 } as Parameters<typeof buildStudentExport>[1], 'exam', tid, request);
                await assert.rejects(read(), (e) => e instanceof ValidationError && e.params[0] === 'score');
                duringRosterRead = undefined;
                delete currentContest.statusRecalcToken;
                const fresh = await read();
                assert.notEqual(fresh.kind, 'preview');
                if (fresh.kind === 'preview') throw new Error('missing grades');
                const [result] = fresh.students;
                assert.deepEqual([result.problems[0].score, result.total, result.maxScore], [20, 20, 20]);
            });
        });
    });
    it('previews only start evidence and checks a conflicting edition when that student is selected', async () => {
        const homework = tdoc('homework', { pids: [10, 11] });
        statuses.push({ uid: 3, startAt, issuedPaperPids: [11], issuedStatements: { 11: 'a'.repeat(64) } },
            { uid: 4, startAt }, { uid: 5 }, { uid: 6, detail: { 10: { score: 0 } } }, { uid: 7 });
        drafts.push({ uid: 5, pid: 11, answers: { main: 'A' }, updatedAt: startAt });
        submit(10, 'student code', 0, { uid: 7 });
        const students = [3, 4, 5, 6, 7].map((uid) => ({ ...student, uid }));
        const preview = await previewLegacyStudents(homework, students, now);
        assert.deepEqual(preview.map(({ state }) => state), ['open', 'unstarted', 'open', 'open', 'open']);
        assert.deepEqual(reads.map(({ source }) => source), ['status', 'records', 'drafts']);
        for (const { fields } of reads.slice(1)) assert.deepEqual(fields, { _id: 0, uid: 1 });
        for (const { fields } of reads) {
            for (const field of ['detail', 'score', 'penaltyScore', 'code', 'answers', 'submittedAnswers', 'issuedStatements']) {
                assert.equal(fields[field], undefined);
            }
        }
        assert.ok(preview.every((row) => !('problems' in row) && !('total' in row)));
        await assert.rejects(legacyStudentExports(homework, [student], grades, now), ValidationError);
    });

    it('restores a blank untimed edition after postponement with its original start but never promotes an earlier visit', async () => {
        const original = tdoc('homework');
        const postponed = { ...original, beginAt: new Date(+startAt + 60000) };
        const students = [student, { ...student, uid: 4 }];
        statuses.push({ uid: 3, startAt, ...await captureLegacyPaper(domainId, original, [10]) }, { uid: 4, startAt });
        const [paper, visit] = await legacyStudentExports(postponed, students, scored, now);
        assert.equal(paper.state, 'open');
        assert.equal(paper.problems[0].paper.statementSource, 'issued');
        assert.equal(visit.state, 'unstarted');
        assert.deepEqual((await previewLegacyStudents(postponed, students, endAt)).map(({ state }) => state), ['closed', 'unstarted']);
        await assert.rejects(legacyStudentExports({ ...postponed, duration: 1 }, [student], grades, now), ValidationError);
        await assert.rejects(legacyStudentExports({ ...postponed, rule: 'exam' }, [student], grades, now), ValidationError);
    });

    it('isolates an old after-hours edition from roster preview and unrelated downloads', async () => {
        const homework = tdoc('homework');
        const issued = await captureLegacyPaper(domainId, homework, [10]);
        const afterEnd = new Date(+endAt + 1000);
        const students = [student, { ...student, uid: 4 }, { ...student, uid: 5 }];
        statuses.push({ uid: 3, startAt, ...issued }, { uid: 4, startAt: afterEnd, ...issued }, { uid: 5, startAt: afterEnd });
        const roster = await previewLegacyStudents(homework, students, afterEnd);
        assert.deepEqual(roster.map(({ state }) => state), ['closed', 'closed', 'unstarted']);
        const [valid, visit] = await legacyStudentExports(homework, [student, students[2]], grades, afterEnd);
        assert.equal(valid.state, 'closed');
        assert.equal(visit.state, 'unstarted');
        await assert.rejects(legacyStudentExports(homework, [students[1]], grades, afterEnd),
            (error: unknown) => error instanceof ValidationError && /用户 4.*开卷时间/.test(String(error.params[2])));
    });

    it('previews a retake without its journal floor and checks the attempt only for a selected download', async () => {
        const exam = tdoc('exam', { duration: 1 });
        const students = [student, { ...student, uid: 4 }, { ...student, uid: 5 }];
        statuses.push({ uid: 3, startAt }, { uid: 4, startAt: new Date(+now - 1000), examAttemptsUsed: 1 },
            { uid: 5, startAt: new Date(+now - 1000), examJournalAfter: 'wrong', paperFinalizedAt: now });
        const roster = await previewLegacyStudents(exam, students, now);
        assert.deepEqual(roster.map(({ state }) => state), ['closed', 'open', 'closed']);
        assert.deepEqual(reads.map(({ source }) => source), ['status']);
        for (const field of ['examAttemptsUsed', 'examJournalAfter', 'examPaperPids', 'issuedStatements', 'journal', 'detail']) {
            assert.equal(reads[0].fields[field], undefined);
        }
        const [valid] = await legacyStudentExports(exam, [student], grades, now);
        assert.equal(valid.state, 'closed');
        await assert.rejects(legacyStudentExports(exam, [students[1]], grades, now),
            (error: unknown) => error instanceof ValidationError && /用户 4.*补考/.test(String(error.params[2])));
        await assert.rejects(legacyStudentExports(exam, [students[2]], grades, now), ValidationError);
    });

    it('exports an issued blank untimed homework but leaves an old visit unstarted', async () => {
        const homework = tdoc('homework');
        statuses.push({ uid: 3, startAt, ...await captureLegacyPaper(domainId, homework, [10]) }, { uid: 4, startAt });
        const [sheet, visit] = await legacyStudentExports(homework, [student, { ...student, uid: 4 }], grades, now);
        assert.equal(sheet.state, 'open');
        assert.equal(sheet.total, 0);
        assert.equal(sheet.problems[0].status, 'unanswered');
        assert.equal(visit.state, 'unstarted');
        const [paper] = await legacyStudentExports(homework, [student], scored, endAt);
        assert.equal(paper.state, 'closed');
        assert.equal(paper.problems[0].paper.statementSource, 'issued');
        assert.equal(paper.problems[0].paper.answer, null);
        assert.deepEqual(paper.problems[0].paper.submissions, []);
    });

    it('applies old exam quotas only to exams when reading a fixed homework', async () => {
        const homework = tdoc('homework', { examPaperQuotas: { programming: 1 } });
        statuses.push({ uid: 3, startAt, ...await captureLegacyPaper(domainId, homework, [10]) });
        const [row] = await legacyStudentExports(homework, [student], grades, now);
        assert.deepEqual(row.problems.map((question) => question.pid), [10]);
    });

    it('rejects a partial untimed paper or an edition without a valid start', async () => {
        const homework = tdoc('homework');
        statuses.push({ uid: 3, ...await captureLegacyPaper(domainId, homework, [10]) });
        await assert.rejects(legacyStudentExports(homework, [student], grades, now), ValidationError);
        statuses[0].startAt = endAt;
        await assert.rejects(legacyStudentExports(homework, [student], grades, now), ValidationError);
        statuses[0].startAt = startAt;
        delete statuses[0].issuedStatements;
        await assert.rejects(legacyStudentExports(homework, [student], grades, now), ValidationError);
    });

    it('restores legacy issued names on grade-only exports without fetching answers', async () => {
        const exam = tdoc('exam', { pids: [10, 11] });
        statuses.push({ uid: 3, startAt, ...await captureLegacyPaper(domainId, exam, [11, 10]) });
        revised = true;
        const [row] = await legacyStudentExports(exam, [student], grades, now);
        assert.deepEqual(row.problems.map((problem) => problem.title), ['题目11', '题目10']);
        assert.ok(row.problems.every((problem) => !problem.paper));
        assert.deepEqual(codeReads, []);
    });

    it('retains fixed paper order for grades and rejects a changed question set', async () => {
        const exam = tdoc('exam', { pids: [10, 11] });
        statuses.push({ uid: 3, startAt, ...await captureLegacyPaper(domainId, exam, [11, 10]) });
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

    it('keeps prior drafts touched by grading out of both the retake sheet and the answer export', async () => {
        const exam = tdoc('exam', { pids: [11, 12] });
        statuses.push({ uid: 3, startAt, examJournalAfter: new ObjectId(), examAttemptsUsed: 1 });
        drafts.push(
            { uid: 3, pid: 11, answers: { main: 'A' }, createdAt: beginAt, updatedAt: now },
            { uid: 3, pid: 12, answers: { main: 'second attempt' }, contentAcceptedAt: startAt, updatedAt: now },
        );
        for (const request of [grades, scored, latest]) {
            const [paper] = await legacyStudentExports(exam, [student], request, now);
            assert.equal(paper.roundNo, 2);
            assert.deepEqual(paper.problems.map((problem) => problem.status), ['unanswered', 'answered']);
            if (request.kind === 'papers') {
                assert.deepEqual(paper.problems.map((problem) => problem.paper.answer), [null, 'second attempt']);
            }
        }
        assert.equal(reads.find(({ source }) => source === 'drafts').fields.answers, undefined);
        assert.deepEqual(codeReads, []);
    });

    it('keeps malformed old exam dates on the explicit paper validation path', async () => {
        const exam = tdoc('exam', { duration: 1 });
        const issued = await captureLegacyPaper(domainId, exam, [10]);
        statuses.push({ uid: 3, startAt: 'bad-date' }, { uid: 4, startAt: new Date(Number.NaN), ...issued });
        const students = [student, { ...student, uid: 4 }];
        const roster = await previewLegacyStudents(exam, students, endAt);
        assert.deepEqual(roster.map(({ state }) => state), ['unstarted', 'closed']);
        for (const person of students) await assert.rejects(legacyStudentExports(exam, [person], grades, endAt), ValidationError);
    });

    [latest, grades].forEach((mode) => {
        it(`stops a legacy ${mode.kind} export if a retake starts between reading status and saved answers`, async () => {
            const exam = tdoc('exam', { pids: [11] });
            const floor = new ObjectId();
            statuses.push({ uid: 3, startAt, examJournalAfter: floor, examAttemptsUsed: 1,
                paperFinalizedAt: new Date(+startAt + 1000), score: 0 });
            beforeDraftRead = () => {
                statuses[0] = { uid: 3, startAt: new Date(+startAt + 2000), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
                drafts.push({ uid: 3, pid: 11, answers: { main: 'A' }, updatedAt: new Date(+startAt + 3000) });
            };
            await assert.rejects(legacyStudentExports(exam, [student], mode, now), ValidationError);
        });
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

    for (const rule of ['oi', 'ioi', 'exam']) {
        for (const request of [grades, scored, latest]) {
            it(`restores a first post-freeze ${rule} submission for ${request.kind} ${request.round}`, async () => {
                const contest = tdoc(rule, { lockAt: new Date(+startAt - 60000) });
                const attempt = submit(10, 'accepted', 100, { setAcceptedAt: new Date(+startAt + 500) },
                    ObjectId.createFromTime(+startAt / 1000));
                scoreStoredRecords(contest);
                assert.equal(statuses[0].score, 0);
                assert.deepEqual(statuses[0].detail, {});

                const [sheet] = await legacyStudentExports(contest, [student], request, now);
                assert.equal(sheet.total, 20);
                assert.equal(sheet.problems[0].score, 20);
                assert.equal(sheet.problems[0].status, 'answered');
                if (request.kind === 'grades') {
                    assert.equal(sheet.problems[0].paper, undefined);
                    assert.deepEqual(codeReads, []);
                    for (const { fields } of reads.filter((row) => row.fields)) {
                        for (const key of ['journal', 'display', 'code', 'answers', 'submittedAnswers', 'subtasks']) assert.equal(fields[key], undefined);
                    }
                } else {
                    assert.deepEqual(sheet.problems[0].paper.submissions.map(({ code, score }) => [code, score]), [['accepted', 20]]);
                    assert.deepEqual(codeReads, [[attempt.rid.toHexString()]]);
                }
                assert.equal(statuses[0].score, 0);
                assert.deepEqual(statuses[0].detail, {});
            });
        }
    }

    for (const rule of ['oi', 'ioi']) {
        it(`replays the post-freeze ${rule} journal in order and keeps the latest score separate`, async () => {
            const contest = tdoc(rule, { lockAt: startAt });
            const second = +startAt / 1000;
            submit(10, 'frozen', 20, { status: STATUS.STATUS_WRONG_ANSWER }, ObjectId.createFromTime(second));
            const low = ObjectId.createFromTime(second + 1);
            const high = new ObjectId(`${low.toHexString().slice(0, -1)}f`);
            submit(10, 'best', 100, {}, high);
            submit(10, 'last', 60, { status: STATUS.STATUS_WRONG_ANSWER }, low);
            const journal = scoreStoredRecords(contest);
            assert.equal(statuses[0].score, 4);
            const official = RULES[rule].stat({ ...contest, unlocked: true }, journal);
            assert.equal(official.score, rule === 'oi' ? 12 : 20);
            const [sheet] = await legacyStudentExports(contest, [student], grades, now);
            assert.equal(sheet.total, official.score);
            assert.deepEqual(codeReads, []);
            const [counted] = await legacyStudentExports(contest, [student], scored, now);
            const [last] = await legacyStudentExports(contest, [student], latest, now);
            for (const paper of [counted, last]) {
                assert.equal(paper.total, official.score);
                assert.equal(paper.problems[0].score, official.score);
            }
            assert.equal(counted.problems[0].paper.submissions[0].code, rule === 'oi' ? 'last' : 'best');
            assert.equal(last.problems[0].paper.submissions[0].code, 'last');
            assert.equal(last.problems[0].paper.submissions[0].score, 12);
        });
    }

    it('rejects incomplete post-freeze evidence instead of exporting the old IOI score', async () => {
        const contest = tdoc('ioi', { lockAt: startAt });
        const second = +startAt / 1000;
        submit(10, 'frozen', 20, { status: STATUS.STATUS_WRONG_ANSWER }, ObjectId.createFromTime(second));
        submit(10, 'best', 100, {}, ObjectId.createFromTime(second + 1));
        const journal = scoreStoredRecords(contest);
        journal.pop();
        for (const request of [grades, scored, latest]) {
            await assert.rejects(legacyStudentExports(contest, [student], request, now),
                (error: unknown) => error instanceof ValidationError && /用户 3.*题目 10/.test(String(error.params[2])));
        }
        assert.deepEqual(codeReads, []);
    });

    it('reports a same-second post-freeze pending IOI submission alongside the official best', async () => {
        const contest = tdoc('ioi', { lockAt: startAt });
        const second = +startAt / 1000 + 1;
        const low = ObjectId.createFromTime(second);
        submit(10, 'best', 100, {}, new ObjectId(`${low.toHexString().slice(0, -1)}f`));
        submit(10, 'pending', 0, { status: STATUS.STATUS_WAITING }, low);
        submit(10, 'cancelled', 100, { status: STATUS.STATUS_CANCELED }, ObjectId.createFromTime(second + 1));
        submit(10, 'ignored', 100, { status: STATUS.STATUS_IGNORED }, ObjectId.createFromTime(second + 2));
        scoreStoredRecords(contest);
        for (const request of [grades, scored, latest]) {
            const [sheet] = await legacyStudentExports(contest, [student], request, now);
            assert.equal(sheet.total, 20);
            assert.equal(sheet.problems[0].status, 'judging');
            if (request.kind === 'papers') {
                assert.deepEqual(sheet.problems[0].paper.submissions.map(({ code, score }) => [code, score]),
                    request.round === 'scored' ? [['best', 20]] : [['pending', null]]);
            }
        }
    });

    it('keeps post-freeze grades from the official journal but requires the selected submission for Word', async () => {
        const contest = tdoc('ioi', { lockAt: startAt });
        submit(10, 'best', 100, {}, ObjectId.createFromTime(+startAt / 1000 + 1));
        scoreStoredRecords(contest);
        records.length = 0;
        const [preview] = await previewLegacyStudents(contest, [student], now);
        assert.equal(preview.state, 'open');
        assert.equal(reads[0].fields['journal.rid'], undefined);
        assert.equal(reads[0].fields.display, undefined);
        const [sheet] = await legacyStudentExports(contest, [student], grades, now);
        assert.equal(sheet.total, 20);
        assert.equal(sheet.problems[0].score, 20);
        for (const request of [scored, latest]) {
            await assert.rejects(legacyStudentExports(contest, [student], request, now),
                (error: unknown) => error instanceof ValidationError && error.params[0] === 'record');
        }
        assert.deepEqual(codeReads, []);
    });

    it('rejects post-freeze results when both the hidden journal entry and its record are gone', async () => {
        const contest = tdoc('oi', { lockAt: startAt });
        submit(10, 'hidden', 100, {}, ObjectId.createFromTime(+startAt / 1000 + 1));
        const journal = scoreStoredRecords(contest);
        records.length = journal.length = 0;
        for (const request of [grades, scored, latest]) {
            await assert.rejects(legacyStudentExports(contest, [student], request, now),
                (error: unknown) => error instanceof ValidationError && /用户 3.*题目 10/.test(String(error.params[2])));
        }
        assert.deepEqual(codeReads, []);
    });

    it('uses the post-freeze exam receipt for late credit and skips a previous attempt', async () => {
        const contest = tdoc('exam', { lockAt: startAt, legacyDeadline: {
            revision: 1, late: { enabled: true, onTimeAt: new Date(+startAt + 1100), rules: { 0: 0.5 } },
        } });
        const second = +startAt / 1000;
        submit(10, 'current', 100, { setAcceptedAt: new Date(+startAt + 1200) }, ObjectId.createFromTime(second + 1));
        scoreStoredRecords(contest);
        Object.assign(statuses[0], { examJournalAfter: ObjectId.createFromTime(second), examAttemptsUsed: 1 });
        submit(10, 'previous', 100, {}, ObjectId.createFromTime(second - 60));
        const [sheet] = await legacyStudentExports(contest, [student], grades, now);
        assert.equal(sheet.total, 10);
        assert.equal(sheet.roundNo, 2);
        assert.deepEqual(codeReads, []);
        const [paper] = await legacyStudentExports(contest, [student], scored, now);
        assert.deepEqual(paper.problems[0].paper.submissions.map(({ code, score }) => [code, score]), [['current', 10]]);
    });

    it('rejects a post-freeze journal that disagrees with the official record', async () => {
        const contest = tdoc('oi', { lockAt: startAt });
        submit(10, 'rejudged', 100, {}, ObjectId.createFromTime(+startAt / 1000 + 1));
        const journal = scoreStoredRecords(contest);
        journal[0].score = 90;
        for (const request of [grades, scored, latest]) {
            await assert.rejects(legacyStudentExports(contest, [student], request, now),
                (error: unknown) => error instanceof ValidationError && /用户 3.*题目 10/.test(String(error.params[2])));
        }
        assert.deepEqual(codeReads, []);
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

    it('preserves the journal winner for a same-second strict IOI tie and refuses an unprovable winner', async () => {
        const subtasks = { 1: { score: 60 } };
        const later = submit(10, 'later', 60, { subtasks }, new ObjectId('660000000000000000000001'));
        const first = submit(10, 'first', 60, { subtasks }, new ObjectId('660000000000000000000002'));
        statuses.push({ uid: 3, score: 12, detail: { 10: first }, journal: [first, later] });
        const [paper] = await legacyStudentExports(tdoc('strictioi'), [student], scored, now);
        assert.equal(paper.problems[0].paper.submissions[0].code, 'first');
        delete statuses[0].journal;
        await assert.rejects(legacyStudentExports(tdoc('strictioi'), [student], scored, now), ValidationError);
        statuses[0].journal = [first, later];
        records.pop();
        await assert.rejects(legacyStudentExports(tdoc('strictioi'), [student], scored, now), ValidationError);
    });

    it('checks both pending exam placeholders before choosing a scored submission without detail', async () => {
        const exam = tdoc('exam');
        submit(10, 'older waiting', 0, { status: STATUS.STATUS_WAITING });
        submit(10, 'latest waiting', 0, { status: STATUS.STATUS_WAITING });
        const journal = scoreStoredRecords(exam);
        for (const item of journal) item.pid = 0;
        Object.assign(statuses[0], RULES.exam.stat(exam, journal));
        records.pop();
        await assert.rejects(legacyStudentExports(exam, [student], scored, now), ValidationError);
        assert.deepEqual(codeReads, []);
    });

    it('rejects a strict IOI tie while its scoring contributor is being rejudged', async () => {
        const contest = tdoc('strictioi');
        const subtasks = { 1: { score: 60, status: STATUS.STATUS_ACCEPTED } };
        submit(10, 'counted', 60, { subtasks });
        submit(10, 'tied', 60, { subtasks });
        scoreStoredRecords(contest);
        Object.assign(records[0], { status: STATUS.STATUS_WAITING, subtasks: undefined, score: 0 });
        await assert.rejects(legacyStudentExports(contest, [student], scored, now), ValidationError);
        assert.deepEqual(codeReads, []);
    });

    it('keeps a settled strict IOI contribution when a new same-second submission is waiting', async () => {
        const contest = tdoc('strictioi');
        const subtasks = { 1: { score: 60, status: STATUS.STATUS_ACCEPTED } };
        submit(10, 'counted', 60, { subtasks }, new ObjectId('660000000000000000000001'));
        submit(10, 'new', 0, { status: STATUS.STATUS_WAITING, rejudged: false }, new ObjectId('660000000000000000000002'));
        scoreStoredRecords(contest);
        const [paper] = await legacyStudentExports(contest, [student], scored, now);
        assert.equal(paper.problems[0].status, 'judging');
        assert.deepEqual(paper.problems[0].paper.submissions.map(({ code }) => code), ['counted']);
    });

    it('preserves the first strict IOI winner when the same RID appears twice in a same-second journal', async () => {
        const contest = tdoc('strictioi');
        const subtasks = { 1: { score: 60, status: STATUS.STATUS_ACCEPTED } };
        submit(10, 'counted', 60, { subtasks }, new ObjectId('660000000000000000000002'));
        submit(10, 'tied', 60, { subtasks }, new ObjectId('660000000000000000000001'));
        const journal = scoreStoredRecords(contest);
        journal.push({ ...journal[0] });
        Object.assign(statuses[0], RULES.strictioi.stat(contest, journal));
        const [paper] = await legacyStudentExports(contest, [student], scored, now);
        assert.deepEqual(paper.problems[0].paper.submissions.map(({ code }) => code), ['counted']);
    });

    it('counts pending Ledo entries when scoring the latest retry and preserves the official best', async () => {
        const contest = tdoc('ledo', { score: { 10: 100 } });
        submit(10, 'best', 80);
        submit(10, 'pending', 0, { status: STATUS.STATUS_WAITING });
        submit(10, 'last', 60);
        const journal = scoreStoredRecords(contest);
        const [paper] = await legacyStudentExports(contest, [student], latest, now);
        assert.equal(paper.total, 80);
        assert.equal(paper.problems[0].score, 80);
        assert.equal(paper.problems[0].paper.submissions[0].code, 'last');
        const retries = journal.map((item, i) => ({ ...item, score: i === 0 ? 0 : item.score }));
        assert.equal(RULES.ledo.stat(contest, retries).score, 54);
        assert.equal(paper.problems[0].paper.submissions[0].score, 54);
    });

    for (const rule of ['exam', 'homework']) {
        it(`applies the ${rule} deadline to the latest immediate submission when hand-in counted an earlier save`, async () => {
            const contest = tdoc(rule, { legacyDeadline: {
                revision: 1, late: { enabled: true, onTimeAt: new Date(+startAt + 100), rules: { 0: 0.5 } },
            } });
            submit(10, 'immediate', 100, { setAcceptedAt: new Date(+startAt + 500) });
            submit(10, 'saved before immediate', 100, { setAcceptedAt: new Date(+startAt + 200) });
            scoreStoredRecords(contest);
            const [paper] = await legacyStudentExports(contest, [student], latest, now);
            assert.equal(paper.total, 10);
            assert.equal(paper.problems[0].score, 10);
            assert.equal(paper.problems[0].paper.submissions[0].code, 'immediate');
            assert.equal(paper.problems[0].paper.submissions[0].score, 10);
        });
    }

    it('applies the original homework penalty at RID time when no deadline history was stored', async () => {
        const contest = tdoc('homework', { penaltySince: startAt, penaltyRules: { 0: 0.5 } });
        const second = Math.floor(+startAt / 1000);
        submit(10, 'immediate', 100, { setAcceptedAt: new Date(+startAt - 100) }, ObjectId.createFromTime(second));
        submit(10, 'hand-in', 100, { setAcceptedAt: new Date(+startAt - 200) }, ObjectId.createFromTime(second + 1));
        scoreStoredRecords(contest);
        const [paper] = await legacyStudentExports(contest, [student], latest, now);
        assert.equal(paper.total, 10);
        assert.equal(paper.problems[0].paper.submissions[0].code, 'immediate');
        assert.equal(paper.problems[0].paper.submissions[0].score, 10);
    });

    it('blocks old totals while a change to question weights awaits recalculation', async () => {
        const exam = tdoc('exam', { score: { 10: 100 } });
        submit(10, 'old full score', 100);
        scoreStoredRecords(exam);
        const changed = tdoc('exam', { statusRecalcToken: 'pending' });
        for (const request of [grades, scored, latest]) {
            await assert.rejects(legacyStudentExports(changed, [student], request, now), ValidationError);
        }
        assert.deepEqual(codeReads, []);
    });

    it('projects saved-answer presence for grade-only requests without reading draft bodies', async () => {
        const homework = tdoc('homework', { pids: [11, 12] });
        statuses.push({ uid: 3, startAt });
        drafts.push({ uid: 3, pid: 11, answers: { main: 'A' }, submittedAnswers: { main: 'B' }, updatedAt: startAt },
            { uid: 3, pid: 12, answers: { main: '  ' }, updatedAt: startAt });
        const [sheet] = await legacyStudentExports(homework, [student], grades, now);
        assert.deepEqual(sheet.problems.map((p) => p.status), ['answered', 'unanswered']);
        const fields = reads.find(({ source }) => source === 'drafts').fields;
        assert.equal(fields.answers, undefined);
        assert.equal(fields.submittedAnswers, undefined);
        assert.deepEqual(codeReads, []);
    });

    it('refuses an unresolved waiting placeholder instead of presenting earlier exam code as latest', async () => {
        const counted = submit(10, 'counted', 100);
        const pending = submit(10, 'pending', 0, { status: STATUS.STATUS_WAITING });
        statuses.push({ uid: 3, startAt, score: 20, detail: { 10: counted }, journal: [
            counted, { ...pending, pid: 0, status: STATUS.STATUS_WAITING },
        ] });
        const [last] = await legacyStudentExports(tdoc('exam'), [student], latest, now);
        assert.equal(last.problems[0].paper.submissions[0].code, 'pending');
        records.pop();
        await assert.rejects(legacyStudentExports(tdoc('exam'), [student], latest, now), ValidationError);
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

    it('rejects an unprovable same-second Ledo retry order when the scoring journal is missing', async () => {
        const contest = tdoc('ledo');
        submit(10, 'first', 100, {}, new ObjectId('660000000000000000000001'));
        submit(10, 'last', 80, {}, new ObjectId('660000000000000000000002'));
        scoreStoredRecords(contest);
        delete statuses[0].journal;
        await assert.rejects(legacyStudentExports(contest, [student], latest, now), ValidationError);
        assert.deepEqual(codeReads, []);
    });

    it('applies Ledo retry decay from distinct seconds without changing the earlier counting score', async () => {
        const contest = tdoc('ledo');
        submit(10, 'first', 100, {}, ObjectId.createFromTime(1700000000));
        submit(10, 'last', 80, {}, ObjectId.createFromTime(1700000001));
        scoreStoredRecords(contest);
        delete statuses[0].journal;
        const [paper] = await legacyStudentExports(contest, [student], latest, now);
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

    it('does not reuse an earlier snapshot after an identical same-second direct resubmission', async () => {
        const first = submit(11, 'main: A', 100, {}, new ObjectId('660000000000000000000001'));
        const second = submit(11, 'main: A', 100, {}, new ObjectId('660000000000000000000002'));
        const timestamp = +second.rid.getTimestamp();
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...second, penaltyScore: 100 } }, journal: [first, second] });
        drafts.push({ uid: 3, pid: 11, answers: { main: 'B' }, submittedAnswers: { main: 'A' },
            createdAt: new Date(timestamp - 4000), updatedAt: new Date(timestamp + 200) });
        const homework = tdoc('homework', { pids: [11] });
        const answer = async () => (await legacyStudentExports(homework, [student], latest, now))[0].problems[0].paper.answer;
        await assert.rejects(answer(), ValidationError);
        drafts[0].submittedRid = first.rid;
        await assert.rejects(answer(), ValidationError);
        records[0].setAcceptedAt = new Date(timestamp + 100);
        records[1].setAcceptedAt = new Date(timestamp + 300);
        assert.equal(await answer(), '对');
        delete records[0].setAcceptedAt;
        delete records[1].setAcceptedAt;
        drafts[0].submittedRid = second.rid;
        assert.equal(await answer(), '错');
    });

    it('orders latest homework records by acceptance even when the counting record has a larger ID', async () => {
        const last = submit(11, 'main: B', 0, { setAcceptedAt: new Date(+startAt + 300) });
        const best = submit(11, 'main: A', 100, { setAcceptedAt: new Date(+startAt + 100) });
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...best, penaltyScore: 100 } }, journal: [best, last] });
        const homework = tdoc('homework', { pids: [11] });
        const [paper] = await legacyStudentExports(homework, [student], latest, now);
        assert.equal(paper.problems[0].paper.answer, '错');
        assert.equal(paper.problems[0].score, 100);
        assert.deepEqual(codeReads, [[last.rid.toHexString()]]);
    });

    it('does not treat the start of an imprecise record second as proof that a missing answer came first', async () => {
        const rid = new ObjectId('660000000000000000000001');
        const last = submit(11, 'main: A', 100, { setAcceptedAt: new Date(+rid.getTimestamp() + 100) }, rid);
        const missing = { ...last, rid: new ObjectId('660000000000000000000002') };
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...last, penaltyScore: 100 } }, journal: [last, missing] });
        const homework = tdoc('homework', { pids: [11] });
        await assert.rejects(legacyStudentExports(homework, [student], latest, now), ValidationError);
        Object.assign(missing, { setAcceptedAt: new Date(+rid.getTimestamp() + 50) });
        const [paper] = await legacyStudentExports(homework, [student], latest, now);
        assert.equal(paper.problems[0].paper.answer, '对');
    });

    it('rejects overlapping acceptance intervals for unlike precision only on the latest paper', async () => {
        const rid = new ObjectId('660000000000000000000001');
        const a = submit(11, 'main: A', 100, { setAcceptedAt: new Date(+rid.getTimestamp() + 100) }, rid);
        const b = submit(11, 'main: B', 0, {}, new ObjectId('660000000000000000000002'));
        statuses.push({ uid: 3, penaltyScore: 100, detail: { 11: { ...a, penaltyScore: 100 } }, journal: [a, b] });
        const homework = tdoc('homework', { pids: [11] });
        await assert.rejects(legacyStudentExports(homework, [student], latest, now), ValidationError);
        const [paper] = await legacyStudentExports(homework, [student], scored, now);
        assert.equal(paper.problems[0].paper.answer, '对');
    });

    it('never invents a frozen paper or a retake floor for unresolved history', async () => {
        statuses.push({ uid: 3, startAt });
        await assert.rejects(legacyStudentExports(tdoc('exam', { examPaperQuotas: { programming: 1 } }), [student], grades, now),
            ValidationError);
        statuses[0].examAttemptsUsed = 1;
        await assert.rejects(legacyStudentExports(tdoc('exam'), [student], grades, now), ValidationError);
        assert.deepEqual(codeReads, []);
    });

    it('waits for the same student to finish clearing retake drafts before reading a same-millisecond answer', async () => {
        const { withSetParticipantBoundary } = load('../src/lib/set-participant-boundary') as typeof import('../src/lib/set-participant-boundary');
        const exam = tdoc('exam', { pids: [11] });
        const resume = Promise.withResolvers<void>();
        const clearing = withSetParticipantBoundary(domainId, tid, 'u:3', async () => {
            statuses.push({ uid: 3, startAt, examJournalAfter: new ObjectId(), examAttemptsUsed: 1, examDraftsClearing: true });
            drafts.push({ uid: 3, pid: 11, answers: { main: 'A' }, updatedAt: startAt });
            await resume.promise;
            drafts.length = 0;
            delete statuses[0].examDraftsClearing;
        });
        const exporting = legacyStudentExports(exam, [student], latest, now);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const earlyRead = reads.some((row) => row.source === 'drafts');
        resume.resolve();
        await clearing;
        const [paper] = await exporting;
        assert.equal(earlyRead, false);
        assert.equal(paper.roundNo, 2);
        assert.equal(paper.problems[0].paper.answer, null);
    });

    for (const request of [latest, grades]) {
        it(`stops a ${request.kind} export if the retake clear was interrupted`, async () => {
            const exam = tdoc('exam', { pids: [11] });
            statuses.push({ uid: 3, startAt, examJournalAfter: new ObjectId(), examAttemptsUsed: 1, examDraftsClearing: true });
            drafts.push({ uid: 3, pid: 11, answers: { main: 'A' }, updatedAt: startAt });
            await assert.rejects(legacyStudentExports(exam, [student], request, now), (error: unknown) =>
                error instanceof ValidationError && /用户 3.*补考/.test(String(error.params[2])));
            assert.equal(reads.some((row) => row.source === 'drafts'), false);
        });
    }
});
