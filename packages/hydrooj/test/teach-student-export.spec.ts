import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { createDraftConfig, STATUS, type TeachStudentExport } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { teachRoutes } from './helpers/teach-routes';

const domainId = 'course';
const tid = new ObjectId();
const groups = [new ObjectId(), new ObjectId(), new ObjectId()];
const date = (offset: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, offset));
const groupIds = groups.map((group) => group.toHexString());
const roundId = new ObjectId();
const roster = [8, 9].map((uid) => ({
    uid, uname: `account-${uid}`, studentId: `00${uid}`, realName: '姓名', groupIds: uid === 8 ? groupIds : [],
}));
let config = createDraftConfig('exam');
let tdoc: Document;
let permissions: Set<string>;
let tables: Record<string, Document[]>;
let codeReads: number;
let directoryReads: number;
let authCalls: string[];

function matches(doc: Document, query: Document) {
    return Object.entries(query).every(([key, value]) => {
        if (value instanceof ObjectId) return value.equals(doc[key]);
        if (typeof value === 'object') {
            if ('$in' in value) return value.$in.some((v: unknown) => String(v) === String(doc[key]));
            if ('$nin' in value) return !value.$nin.includes(doc[key]);
            if ('$exists' in value) return Object.hasOwn(doc, key) === value.$exists;
            throw new Error(key);
        }
        return value === doc[key];
    });
}

function collection(name: string) {
    return {
        find(query: Document, { projection }: { projection?: Document } = {}) {
            assert.equal(query.domainId, domainId);
            if (name === 'record') {
                assert.ok(tid.equals(query.contest));
                if (projection?.code) codeReads++;
            }
            const cursor = {
                sort: () => cursor,
                async toArray() {
                    return tables[name].filter((row) => matches(row, query)).map((row) => {
                        if (!projection) return row;
                        return Object.fromEntries(Object.entries(row).filter(([key]) => projection[key]));
                    });
                },
            };
            return cursor;
        },
    };
}

const cache = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
    const id = require.resolve(`../src/${path}.ts`);
    cache.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
stub('service/server', { Handler: class {} });
stub('service/db', { __esModule: true, default: { collection } });
stub('model/set-round', { participantKey: (uid: number) => `u:${uid}` });
stub('model/record', { __esModule: true, default: { coll: collection('record') } });
stub('model/problem', { __esModule: true, default: {
    async getList(_domain: string, pids: number[]) {
        const kinds = ['', 'programming', 'single', 'subjective', 'true_false', 'function'];
        return Object.fromEntries(pids.map((pid) => [pid, {
            docId: pid, pid: `P${pid}`, title: `题${pid}`, problemKind: kinds[pid], content: '图片 file://x.png',
            config: { maxScore: 100, ...(pid === 2 ? { questions: [{ key: 'main', choices: ['一', '二'] }] } : {}),
                ...(pid === 5 ? { template: { source: 'PRIVATE', surface: [{ type: 'code', code: 'PUBLIC' }, { type: 'region', id: 'f' }] } } : {}) },
        }]));
    },
} });
stub('lib/teach-access', {
    async assertTeachPaperCapability(domain: string, _actor: unknown, _type: string, id: ObjectId, cap: string) {
        assert.equal(domain, domainId);
        assert.ok(tid.equals(id));
        authCalls.push(cap);
        if (!permissions.has(cap)) throw new Error('denied');
        return { doc: tdoc, access: { canViewRoster: permissions.has('view_roster') } };
    },
});
stub('lib/teach-participants', {
    async loadTeachParticipants() {
        directoryReads++;
        return { groups: groupIds.map((id, i) => ({ id, name: `班${i}` })), participants: roster };
    },
    async loadTeachGradeParticipants() {
        return { groups: [], participants: [{ ...roster[0], studentId: '', realName: '', groupIds: [] }] };
    },
});
stub('lib/teach-student-export-legacy', { legacyStudentExports: () => { throw new Error('unexpected legacy branch'); } });
after(() => {
    for (const [id, previous] of cache) {
        if (previous) require.cache[id] = previous;
        else delete require.cache[id];
    }
});
interface ExportHandler {
    post(): Promise<void>;
}
const { routeNamed } = teachRoutes<ExportHandler>(require('../src/handler/teach-student-export.ts'));

async function run(body: Document, type = 'exam'): Promise<TeachStudentExport> {
    const { path, HandlerClass } = routeNamed('teach_student_export');
    assert.equal(path, '/teach/:type/:id/student-export');
    const headers = new Map<string, string>();
    const response = { body: null as TeachStudentExport | null, addHeader(key: string, value: string) { headers.set(key, value); } };
    await HandlerClass.prototype.post.call({
        request: { params: { id: tid.toHexString(), type }, body }, domain: { _id: domainId },
        user: { _id: 2 }, checkPriv() {}, response,
    });
    assert.equal(headers.get('Cache-Control'), 'no-store');
    assert.ok(response.body);
    return response.body;
}

function submit(score: number, offset: number, extra: Document = {}) {
    const row = {
        domainId, contest: tid, uid: 8, pid: 1, _id: new ObjectId(), lang: 'cpp', code: `source ${offset}`,
        setRoundId: roundId, setAcceptedAt: date(offset), status: STATUS.STATUS_ACCEPTED, score, judgeAt: date(offset + 10),
        ...extra,
    };
    tables.record.push(row);
    return row;
}

beforeEach(() => {
    config = createDraftConfig('exam');
    config.publication = 'published';
    permissions = new Set(['view_grades', 'view_roster', 'export_student_papers']);
    authCalls = [];
    codeReads = 0;
    directoryReads = 0;
    tdoc = {
        domainId, docId: tid, rule: 'exam', title: '试卷', setConfig: config, pids: [1, 2, 3, 4, 5],
        participantScopeMode: 'groups', participantGroupIds: groups.slice(0, 2), endAt: date(3600),
        setPoints: { 1: { points: 20, rawMax: 100 }, 2: { points: 70, rawMax: 100 },
            3: { points: 5, rawMax: 100 }, 4: { points: 5, rawMax: 100 }, 5: { points: 100, rawMax: 100 } },
    };
    tables = {
        'contest.rounds': [{ domainId, tid, participantKey: 'u:8', _id: roundId, state: 'closed', roundNo: 1,
            paperPids: [1, 2, 3, 4], startedAt: date(0), closedAt: date(40), total: 999, issuedWithPaperPoints: true }],
        'contest.answers': [{ domainId, roundId, pid: 2, body: { main: 'B' }, version: 1, acceptedAt: date(3), rawScore: 100 }],
        record: [],
    };
});

describe('teacher student export', () => {
    it('uses the issued paper and actual score, masks grades and keeps unopened accounts out of detail', async () => {
        submit(100, 1);
        submit(40, 2);
        const xls = await run({ kind: 'grades' });
        assert.deepEqual(authCalls, ['view_grades']);
        assert.equal(codeReads, 0);
        assert.equal(xls.students.length, 2);
        assert.equal(xls.groups.length, 2);
        const [started, absent] = xls.students;
        assert.deepEqual(started.groupIds, groupIds.slice(0, 2));
        assert.equal(started.total, 90);
        assert.equal(started.maxScore, 100);
        assert.deepEqual(started.problems.map((problem) => [problem.pid, problem.label, problem.status, problem.score]), [
            [4, '1-1', 'unanswered', 0], [2, '2-1', 'answered', 70], [1, '7-1', 'answered', 20], [3, '8-1', 'unanswered', 0],
        ]);
        assert.ok(started.problems.every((problem) => !Object.hasOwn(problem, 'paper')));
        assert.deepEqual([absent.state, absent.roundNo, absent.total, absent.problems], ['unstarted', null, null, []]);
        assert.ok(!JSON.stringify(xls).includes('source'));
    });

    it('isolates the selection, checks the independent permission each time and omits directory data without roster access', async () => {
        permissions.delete('export_student_papers');
        await assert.rejects(run({ kind: 'papers' }), /denied/);
        assert.equal(directoryReads, 0);
        permissions.delete('view_roster');
        const result = await run({ kind: 'grades', uids: [8, 8] });
        assert.equal(result.students.length, 1);
        assert.equal(result.students[0].studentId, '');
        assert.deepEqual(result.groups, []);
        assert.equal(directoryReads, 0);
        await assert.rejects(run({ kind: 'grades', uids: [8, 11] }), ValidationError);
        await assert.rejects(run({ kind: 'grades', round: 'latest' }), ValidationError);
        await assert.rejects(run({ kind: 'grades', uids: [], id: 'spoofed' }), ValidationError);
        await assert.rejects(run({ kind: 'grades' }, 'practice'), ValidationError);
        tdoc.participationMode = 'team';
        await assert.rejects(run({ kind: 'grades' }), ValidationError);
        tdoc.participationMode = 'individual';
        config.settings.codePolicy = 'acm';
        await assert.rejects(run({ kind: 'grades' }), ValidationError);
    });

    it('keeps the counted total for the last submission and ignores canceled, practice and other-round records', async () => {
        submit(100, 1, { judgeAt: date(30) });
        submit(40, 2);
        submit(95, 3, { status: STATUS.STATUS_CANCELED });
        submit(95, 4, { setPractice: { tid } });
        submit(95, 5, { setRoundId: new ObjectId() });
        submit(95, 6, { input: 'pretest' });
        submit(95, 7, { setPracticePretest: { tid } });
        submit(95, 8, { hackTarget: new ObjectId() });
        const counted = await run({ kind: 'papers' });
        assert.equal(counted.students[0].problems[2].paper?.submissions[0].code, 'source 1');
        const result = await run({ kind: 'papers', round: 'latest', uids: [8] });
        assert.deepEqual(authCalls, ['export_student_papers', 'export_student_papers']);
        assert.equal(result.students.length, 1);
        const student = result.students[0];
        assert.equal(student.total, 90);
        const [choice, program] = student.problems.slice(1);
        assert.equal(choice.displayPid, 'P2');
        assert.equal(choice.paper?.answer, 'B');
        assert.deepEqual(choice.paper?.options, ['一', '二']);
        assert.equal(choice.paper?.statement, '图片 /p/2/file/x.png');
        assert.equal(program.score, 20);
        assert.equal(program.paper?.submissions[0].score, 8);
        assert.equal(program.paper?.submissions[0].code, 'source 2');
    });

    it('selects the closed scoring round unless latest is requested and projects a deadline without writing', async () => {
        const latest = new ObjectId();
        tdoc.endAt = new Date(Date.now() + 60_000);
        tables['contest.rounds'].push({ ...tables['contest.rounds'][0], _id: latest, state: 'open', roundNo: 2,
            paperPids: [5], startedAt: new Date(), closedAt: null });
        submit(86, 50, { setRoundId: latest, pid: 5, code: JSON.stringify({ f: 'return 1;' }) });
        const scored = await run({ kind: 'grades' });
        assert.equal(scored.students[0].roundNo, 1);
        const last = await run({ kind: 'papers', round: 'latest' });
        assert.equal(last.students[0].state, 'open');
        assert.equal(last.students[0].total, 86);
        const paper = last.students[0].problems[0].paper;
        assert.match(paper!.submissions[0].code, /return 1;/);
        assert.match(paper!.statement, /PUBLIC/);
        assert.ok(!JSON.stringify(last).includes('PRIVATE'));
        tdoc.endAt = date(300);
        const whenExpired = await run({ kind: 'grades' });
        assert.equal(whenExpired.students[0].roundNo, 2);
        assert.equal(whenExpired.students[0].state, 'closed');
        assert.equal(tables['contest.rounds'][1].state, 'open');
    });

    it('retains an earlier counted score beside pending code and distinguishes pending manual grading from a graded zero', async () => {
        submit(50, 1);
        submit(0, 2, { status: STATUS.STATUS_COMPILING, judgeAt: null });
        const manual = submit(0, 3, { pid: 3, status: STATUS.STATUS_WAITING, setAnswerVersion: 2, judgeAt: null });
        tables['contest.answers'].push({ domainId, roundId, pid: 3, body: { main: '正文' }, rid: manual._id.toHexString(),
            version: 2, acceptedAt: date(3), rawScore: 0, status: STATUS.STATUS_WAITING });
        tables['contest.answers'][0].rawScore = 0;
        const result = await run({ kind: 'papers', round: 'latest' });
        const [, choice, program, subjective] = result.students[0].problems;
        assert.deepEqual([choice.status, choice.score], ['answered', 0]);
        assert.deepEqual([program.status, program.score], ['judging', 10]);
        assert.equal(program.paper?.submissions[0].code, 'source 2');
        assert.equal(program.paper?.submissions[0].score, null);
        assert.deepEqual([subjective.status, subjective.score, subjective.paper?.answer], ['grading', null, '正文']);
    });

    it('attributes subtask winners to their actual records and applies retry penalties to a displayed last submission', async () => {
        config.settings.codePolicy = 'subtask_best';
        const task = (score: number) => ({ score, status: STATUS.STATUS_ACCEPTED });
        submit(50, 1, { subtasks: { a: task(30), b: task(20), c: task(0), d: task(0) } });
        submit(70, 2, { subtasks: { a: task(30), b: task(0), c: task(40) } });
        const result = await run({ kind: 'papers' });
        const program = result.students[0].problems[2];
        assert.equal(program.score, 18);
        assert.deepEqual(program.paper?.submissions.map((row) => [row.code, row.subtasks]), [
            ['source 1', ['a', 'b']], ['source 2', ['c']],
        ]);
        config.settings.codePolicy = 'retry_decay';
        const retry = await run({ kind: 'papers', round: 'latest' });
        assert.equal(retry.students[0].problems[2].paper?.submissions[0].score, 13.4);
    });

    it('keeps locked history and refuses to substitute a different student or a missing source', async () => {
        tables['contest.rounds'][0].legacy = { scoreLocked: true };
        tables['contest.rounds'][0].total = 54;
        tables['contest.rounds'][0].detail = { 1: { pid: 1, score: 54, rid: new ObjectId(), acceptedAt: date(2) } };
        const result = await run({ kind: 'grades' });
        assert.equal(result.students[0].total, 54);
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        submit(100, 1, { uid: 9 });
        await assert.rejects(run({ kind: 'papers' }), /teach_export_round_scope/);
    });
});
