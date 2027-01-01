import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { createDraftConfig, STATUS, type TeachStudentExport } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { planMigration, type MigrationSnapshot } from '../src/lib/set-migrate-tool';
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
let answerReads: number;
let directoryReads: number;
let authCalls: string[];
let changed = false;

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
        async bulkWrite(writes: { updateOne: { filter: { _id: string }; update: { $setOnInsert: Document }; upsert: true } }[]) {
            assert.equal(name, 'contest.issuedStatements');
            let matchedCount = 0;
            for (const { updateOne: { filter, update, upsert } } of writes) {
                assert.ok(upsert);
                const row = update.$setOnInsert;
                if (tables[name].some(({ _id }) => _id === filter._id)) matchedCount++;
                else tables[name].push({ ...filter, ...row });
            }
            return { matchedCount, upsertedCount: writes.length - matchedCount };
        },
        find(query: Document, { projection }: { projection?: Document } = {}) {
            if (name === 'storage') {
                assert.equal(query.autoDelete, null);
                return { toArray: async () => query.path.$in.map((path: string) => ({ path, etag: changed ? 'new-image' : 'first-image' })) };
            }
            assert.equal(query.domainId, domainId);
            if (name === 'record') {
                assert.ok(tid.equals(query.contest));
                if (projection?.code) codeReads++;
            }
            if (name === 'contest.answers' && (!projection || projection.body)) answerReads++;
            const cursor = {
                sort: () => cursor,
                async toArray() {
                    return tables[name].filter((row) => matches(row, query)).map((row) => {
                        if (!projection) return row;
                        const projected = Object.fromEntries(Object.entries(row).filter(([key]) => projection[key]));
                        if (row.journal && projection['journal.rid']) {
                            projected.journal = row.journal.map((item: Document) =>
                                Object.fromEntries(Object.entries(item).filter(([key]) => projection[`journal.${key}`])));
                        }
                        if (name === 'contest.answers' && projection.hasAnswer) {
                            assert.ok(projection.hasAnswer.$switch);
                            assert.deepEqual(projection.textBody, { $eq: [{ $type: '$body' }, 'string'] });
                            projected.textBody = typeof row.body === 'string';
                            const values: unknown[] = projected.textBody ? [row.body] : Object.values(row.body);
                            projected.hasAnswer = values.some((value) => (Array.isArray(value) ? value.join('、') : String(value)).trim());
                        }
                        return projected;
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
stub('model/contest', { withLegacyGradeRead: () => { throw new Error('unexpected legacy grade read'); } });
stub('model/set-round', {
    participantKey: (uid: number) => `u:${uid}`,
    listRounds: async (domain: string, id: ObjectId, key: string) => {
        assert.equal(domain, domainId);
        assert.ok(tid.equals(id));
        return tables['contest.rounds'].filter((round) => round.participantKey === key);
    },
});
stub('model/record', { __esModule: true, default: { coll: collection('record') } });
stub('model/problem', { __esModule: true, default: {
    async getList(_domain: string, pids: number[]) {
        const kinds = ['', 'programming', 'single', 'subjective', 'true_false', 'function', 'single'];
        return Object.fromEntries(pids.map((pid) => [pid, tables.document?.find((item) => item.docId === pid) ?? {
            domainId, docId: pid, pid: `P${pid}`, title: changed ? '改后题名' : `题${pid}`, problemKind: kinds[pid],
            additional_file: [{ name: 'x.png', etag: changed ? 'new-image' : 'first-image' }],
            content: changed ? '已更换题面' : '图片 file://x.png',
            config: { maxScore: 100, ...(pid === 2 || pid === 6 ? { questions: [{ key: 'main', choices: changed ? ['二', '一'] : ['一', '二'] }] } : {}),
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

function lockHistory(sourceRule: string, rid: ObjectId, total: number, journalIds: ObjectId[]) {
    const sourceStatusId = new ObjectId();
    Object.assign(tables['contest.rounds'][0], {
        paperPids: [1], total,
        legacy: { sourceRule, sourceStatusId, scoreLocked: true, incompleteHistory: true },
        detail: { 1: { pid: 1, score: total, rid, acceptedAt: rid.getTimestamp() } },
    });
    tables['contest.answers'] = [];
    tables['document.status'].push({
        _id: sourceStatusId, domainId, docId: tid, docType: 30, uid: 8,
        journal: journalIds.map((id) => ({ pid: 1, rid: id, status: STATUS.STATUS_ACCEPTED })),
    });
}

function receiptId(second: number, suffix: string) {
    return new ObjectId(ObjectId.createFromTime(+date(second) / 1000).toHexString().slice(0, 8) + suffix.padStart(16, '0'));
}

/** Feed the migration planner's actual documents to the export handler. */
function migrateSubmissions(
    rule: 'strictioi' | 'ioi' | 'exam' | 'homework', pid: 1 | 2, first: Document, last: Document,
    winnerIndex: 0 | 1, total: number, missingEarlier = false,
) {
    const contest = {
        domainId, _id: new ObjectId(), docId: tid, docType: 30, owner: 2, title: '旧赛', pids: [pid],
        rule, beginAt: date(0), endAt: date(3600), ...(rule === 'homework' ? { penaltySince: date(3600), penaltyRules: {} } : {}),
    };
    const base = { domainId, contest: tid, uid: 8, pid, lang: pid === 1 ? 'cpp' : '_', status: STATUS.STATUS_ACCEPTED, judgeAt: date(30) };
    const journal = [first, last].map((row, i) => ({
        pid, rid: row._id, status: row.status ?? base.status, score: winnerIndex === i ? total : row.score, subtasks: row.subtasks,
        ...(row.setAcceptedAt ? { setAcceptedAt: row.setAcceptedAt } : {}),
    }));
    const winner = journal[winnerIndex];
    if (rule === 'homework') Object.assign(winner, { penaltyScore: total });
    if (missingEarlier) journal.unshift({ pid, rid: receiptId(0, '1'), status: STATUS.STATUS_WRONG_ANSWER, score: 0, subtasks: undefined });
    const snapshot: MigrationSnapshot = {
        document: [contest, { domainId, _id: new ObjectId(), docType: 10, docId: pid, problemKind: pid === 1 ? 'programming' : 'single' }],
        'document.status': [{ domainId, docId: tid, docType: 30, _id: new ObjectId(), uid: 8, attend: 1, journal,
            ...(rule === 'exam' ? { startAt: date(0), paperFinalizedAt: date(50) } : {}),
            ...(rule === 'homework' ? { penaltyScore: total } : {}),
            detail: { [pid]: winner }, score: total }],
        record: [{ ...base, ...last }, { ...base, ...first }], 'vigil.paper_draft': [], 'contest.teams': [], 'contest.teamStatuses': [],
        'contest.rounds': [], 'contest.answers': [], 'contest.answerOperations': [],
    };
    const plan = planMigration(snapshot, { domainId, tids: [tid] }, { databaseName: 'test', connectionFingerprint: 'test' }, date(4000));
    assert.deepEqual(plan.diagnostics, []);
    assert.equal(plan.participants[0].scoreLocked, missingEarlier);
    tables['contest.rounds'] = [];
    tables['contest.answers'] = [];
    for (const { collection: name, after: doc } of plan.mutations) {
        if (name === 'document') tdoc = doc;
        else tables[name].push(doc);
    }
    return { journal, round: tables['contest.rounds'][0], first: tables.record.find((row) => row._id.equals(first._id))!,
        last: tables.record.find((row) => row._id.equals(last._id))! };
}

function migrateCode(scenario: 'tie' | 'split' | 'highest' | 'zero') {
    const first = { _id: receiptId(1, '2'), code: 'H' };
    const last = { _id: receiptId(scenario === 'tie' || scenario === 'zero' ? 1 : 2, '1'), code: 'L' };
    if (scenario === 'highest') return migrateSubmissions('ioi', 1, { ...first, score: 100 }, { ...last, score: 30 }, 0, 100);
    if (scenario === 'zero') {
        const empty = { score: 0, status: STATUS.STATUS_WRONG_ANSWER, subtasks: { a: { score: 0, status: STATUS.STATUS_WRONG_ANSWER } } };
        return migrateSubmissions('strictioi', 1, { ...first, ...empty }, { ...last, ...empty }, 0, 0);
    }
    const a = { score: 60, status: STATUS.STATUS_ACCEPTED };
    const b = { score: 40, status: STATUS.STATUS_ACCEPTED };
    const split = scenario === 'split';
    return migrateSubmissions('strictioi', 1, { ...first, score: 60, subtasks: { a } },
        { ...last, score: split ? 40 : 60, subtasks: split ? { b } : { a } }, split ? 1 : 0, split ? 100 : 60);
}

beforeEach(() => {
    changed = false;
    config = createDraftConfig('exam');
    config.publication = 'published';
    permissions = new Set(['view_grades', 'view_roster', 'export_student_papers']);
    authCalls = [];
    codeReads = 0;
    answerReads = 0;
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
        'contest.answerOperations': [],
        'contest.issuedStatements': [],
        'document.status': [],
        record: [],
    };
});

describe('teacher student export', () => {
    it('keeps issued names in grades whether or not papers are requested', async () => {
        const { captureIssuedStatements } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
        const round = tables['contest.rounds'][0];
        round.issuedStatements = await captureIssuedStatements(tdoc as import('../src/interface').Tdoc, round.paperPids);
        changed = true;
        const [sheet] = (await run({ kind: 'grades' })).students;
        assert.equal(codeReads, 0);
        assert.ok(sheet.problems.every((item) => !item.paper));
        const [paper] = (await run({ kind: 'papers' })).students;
        assert.deepEqual(sheet.problems.map(({ title }) => title), paper.problems.map(({ title }) => title));
        assert.equal(sheet.problems[1].title, '题2');
    });
    it('uses the issued question and choice order on a resumed paper without exposing answers or code', async () => {
        const { captureIssuedStatements, loadIssuedViews } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
        const { projectStudentPdict } = require('../src/lib/student-pdict') as typeof import('../src/lib/student-pdict');
        const doc = tdoc as import('../src/interface').Tdoc;
        const versions = await captureIssuedStatements(doc, [2, 5]);
        changed = true;
        const current = { 2: { docId: 2, title: '已改名', problemKind: 'single', content: '已改题', config: {
            type: 'objective', answers: { main: ['A', 100] }, options: { main: ['二', '一'] },
        } } };
        const archive = tables['contest.issuedStatements'];
        assert.doesNotMatch(JSON.stringify(archive), /PRIVATE/);
        const views = await loadIssuedViews(doc, versions, [2]);
        const visible = projectStudentPdict(current, views);
        assert.equal(visible[2].title, '题2');
        assert.equal(visible[2].content, '图片 file://x.png');
        assert.deepEqual(visible[2].config, {
            type: 'objective', questions: [{ key: 'main', choices: ['一', '二'] }], options: { main: ['一', '二'] },
        });
        assert.equal(visible[5], undefined);
        assert.equal(current[2].content, '已改题');
        assert.equal(projectStudentPdict(current)[2].title, '已改名');
        archive.find((entry) => entry.pid === 2)!.view.content = '被改写';
        await assert.rejects(loadIssuedViews(doc, versions, [2]), ValidationError);
        await assert.rejects(loadIssuedViews(doc, {}, [2]), ValidationError);
    });
    it('reads the open personal edition for single-question views without settling grades', async () => {
        const { captureIssuedStatements } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
        const { restoreWorkspaceQuestion, workspaceEdition } = require('../src/lib/issued-workspace') as typeof import('../src/lib/issued-workspace');
        const doc = tdoc as import('../src/interface').Tdoc;
        const round = { state: 'open', participantKey: 'u:8', paperPids: [2], issuedStatements: await captureIssuedStatements(doc, [2]) };
        tables['contest.rounds'].push(round);
        changed = true;
        const current = { docId: 2, title: '改后题名', problemKind: 'single', content: '已更换题面', config: {} };
        await restoreWorkspaceQuestion(doc, 8, null, current);
        assert.equal(current.title, '题2');
        assert.equal(current.content, '图片 file://x.png');
        await assert.rejects(restoreWorkspaceQuestion(doc, 8, null, { ...current, docId: 1 }), ValidationError);
        await assert.rejects(workspaceEdition(doc, 8, null, { ...round, issuedStatements: null }, [2]), ValidationError);
        assert.deepEqual(await workspaceEdition(doc, 8, null, { paperPids: [2] }, [2]), { pids: [2] });
    });
    // Captured by 1e2330011 with the original Word renderer and catalog-only attachment versions.
    const oldTid = new ObjectId('676d0a000000000000001119');
    const oldFile = `/teach/exam/${oldTid}/paper/2/edition/a4ffd30bf55b94e5314cf2b074adf346d0427ed081307e49e1eb5ab7d70d23b2/file/x.png`;
    const multilingual = ' {\n  "zh-CN": "原题", "en": "Original"\n} ';
    [
        {
            name: 'language map without questions', id: 'cf9784dfefe7b01fcfbb0fcc61f9bec0df82c8cae2e043c2c40bfd0c5885471c',
            content: multilingual, statement: multilingual, options: null,
        },
        {
            name: 'inline file literal', id: '1cad7bd23b2e2c66ef6056a7b23cf8072ccbc58433fd5476f960b78747c49228',
            content: '请阅读 `file://literal`。', statement: '请阅读 `/teach/exam/676d0a000000000000001119/paper/2/edition/unverified/file/literal`。',
            options: ['一', '二'],
        },
        {
            name: 'display PID in statement and option', id: '46cf232b68a840c4d7410fe534e88bed35999aace81f7af0daad79d18fb50fa0',
            content: '![图](/p/P5019/file/x.png)', prompt: '看图', statement: '![图](/p/P5019/file/x.png)\n\n看图',
            options: ['![一](/d/course/p/P5019/file/x.png)', '二'],
        },
        {
            name: 'path domain', id: '8c85546a182967adb93ab2ac2db5ed6cb87159eae8672803e672f23918ea4e9a',
            content: '![图](/d/course/p/2/file/x.png)', statement: '![图](/d/course/p/2/file/x.png)', options: ['一', '二'],
        },
        {
            name: 'copied file with different storage ETag', id: 'a66264495ef4f3900d7c3bf494a86f5d43f3525f4732817c41a813e498851c3c',
            content: '![图](file://x.png)', choices: ['![一](./2/file/x.png)', '二'],
            statement: `![图](${oldFile})`, options: [`![一](${oldFile})`, '二'],
        },
    ].forEach((sample) => {
        it(`checks old Word-only editions before using live descriptors for ${sample.name}`, async () => {
            const { workspaceEdition } = require('../src/lib/issued-workspace') as typeof import('../src/lib/issued-workspace');
            const { content, options, statement, id } = sample;
            const pid = options ? 2 : 1;
            const kind = options ? 'single' : 'programming';
            const archived = { _id: id, domainId, tid: oldTid, pid, kind, title: '旧题', displayPid: 'P5019', statement, options };
            tables['contest.issuedStatements'] = [archived];
            const choices = sample.choices ?? options?.slice();
            const file = { name: 'x.png', etag: 'source-image' };
            const current = {
                domainId, docId: pid, pid: 'P5019', title: '已重命名', problemKind: kind, content, additional_file: [file],
                config: { maxScore: 100, ...(choices ? { questions: [{ key: 'main', choices, prompt: sample.prompt }] } : {}) },
            };
            tables.document = [current];
            const doc = { ...tdoc, docId: oldTid } as import('../src/interface').Tdoc;
            const round = { paperPids: [pid], issuedStatements: { [pid]: id } };
            const resume = () => workspaceEdition(doc, 8, null, round, [pid]);
            const restored = (await resume()).views?.get(pid);
            assert.equal(restored?.title, '旧题');
            assert.equal(restored?.displayPid, 'P5019');
            assert.equal(restored?.statement, statement);
            assert.deepEqual(restored?.options, options);
            assert.equal(restored?.view.content, content);
            assert.deepEqual(restored?.view.questions?.[0].choices, choices);
            assert.equal('view' in archived, false);
            assert.equal(tables['contest.issuedStatements'].length, 1);
            current.content += '有修改';
            await assert.rejects(resume(), ValidationError);
            current.content = content;
            current.problemKind = kind === 'single' ? 'programming' : 'single';
            await assert.rejects(resume(), ValidationError);
            current.problemKind = kind;
            if (choices) {
                choices.reverse();
                await assert.rejects(resume(), ValidationError);
                choices.reverse();
            }
            if (statement.includes(oldFile)) {
                file.etag = 'replaced';
                await assert.rejects(resume(), ValidationError);
                file.etag = 'source-image';
            }
            archived.title = '归档损坏';
            await assert.rejects(resume(), ValidationError);
        });
    });
    it('retains issued text and option order, marks older papers and rejects incomplete or damaged editions', async () => {
        const { captureIssuedStatements } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
        const round = tables['contest.rounds'][0];
        const doc = tdoc as import('../src/interface').Tdoc;
        const original = await captureIssuedStatements(doc, round.paperPids);
        assert.deepEqual(await captureIssuedStatements(doc, round.paperPids), original);
        const archive = tables['contest.issuedStatements'];
        assert.equal(archive.length, 4);
        assert.ok(archive.every((entry) => !('config' in entry) && !('answer' in entry)));
        changed = true;
        const old = (await run({ kind: 'papers' })).students[0].problems[1];
        assert.equal(old.paper?.statementSource, 'current');
        assert.deepEqual(old.paper?.options, ['二', '一']);
        round.issuedStatements = original;
        const first = (await run({ kind: 'papers' })).students[0].problems[1];
        assert.equal(first.title, '题2');
        assert.equal(first.paper?.statementSource, 'issued');
        assert.deepEqual(first.paper?.options, ['一', '二']);
        assert.match(first.paper!.statement, new RegExp(`^图片 /teach/exam/${tid}/paper/2/edition/[a-f0-9]{64}/file/x[.]png$`));
        assert.ok(!first.paper!.statement.includes('first-image'));
        assert.equal(first.paper?.answer, 'B');
        round.issuedStatements = {};
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        round.issuedStatements = original;
        archive[0].statement = 'changed';
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        assert.ok((await run({ kind: 'grades' })).students[0].problems.every((item) => !item.paper));
    });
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
        assert.equal(choice.paper?.statement, `图片 /teach/exam/${tid}/paper/2/file/x.png`);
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

    it('preserves a migrated strict IOI winner when equal scores share a second and RID order is reversed', async () => {
        const { first, last } = migrateCode('tie');
        assert.ok(first._id.toHexString() > last._id.toHexString());
        const [student] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(student.total, 60);
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, subtasks }) => [code, subtasks]), [['H', ['a']]]);
    });

    it('uses migrated journal order for the last same-second submission even when another code earned the score', async () => {
        const { first, last } = migrateCode('tie');
        assert.ok(first._id.toHexString() > last._id.toHexString());
        const [student] = (await run({ kind: 'papers', round: 'latest' }, 'oi')).students;
        assert.equal(student.total, 60);
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, score, subtasks }) => [code, score, subtasks]), [['L', 60, []]]);
    });

    it('keeps the first migrated zero detail distinct from the last same-second zero submission', async () => {
        migrateCode('zero');
        for (const [round, expected] of [['scored', 'H'], ['latest', 'L']]) {
            const [student] = (await run({ kind: 'papers', round }, 'oi')).students;
            assert.equal(student.total, 0);
            assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, score, subtasks }) => [code, score, subtasks]), [[expected, 0, []]]);
        }
    });

    it('stops before substituting a tied migrated contributor when only the winning subtask evidence disappears', async () => {
        const { first, journal } = migrateCode('tie');
        delete first.subtasks;
        assert.equal(journal[0].subtasks.a.score, 60);
        await assert.rejects(run({ kind: 'papers', round: 'scored' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
    });

    it('compares individual migrated subtasks with the journal when a tied winner still has other subtasks', async () => {
        const a = { score: 60, status: STATUS.STATUS_ACCEPTED };
        const b = { score: 40, status: STATUS.STATUS_ACCEPTED };
        const { first } = migrateSubmissions('strictioi', 1,
            { _id: receiptId(1, '2'), code: 'H', score: 100, subtasks: { a, b } },
            { _id: receiptId(1, '1'), code: 'L', score: 60, subtasks: { a } }, 0, 100);
        first.subtasks = { b };
        await assert.rejects(run({ kind: 'papers' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
    });

    it('uses a completed migrated rejudge when the previous contributor no longer wins the tie', async () => {
        const { first, round } = migrateCode('tie');
        Object.assign(first, { score: 30, rejudged: true, judgeAt: date(50), subtasks: { a: { score: 30, status: STATUS.STATUS_WRONG_ANSWER } } });
        round.scoreDirty = true;
        const [student] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(student.total, 60);
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, subtasks }) => [code, subtasks]), [['L', ['a']]]);
    });

    it('requires the locked strict IOI source even if a tied submission could reproduce the points', async () => {
        const subtasks = { a: { score: 60, status: STATUS.STATUS_ACCEPTED } };
        const first = submit(60, 1, { _id: receiptId(1, '2'), subtasks });
        const last = submit(60, 1, { _id: receiptId(1, '1'), subtasks });
        lockHistory('strictioi', first._id, 60, [first._id, last._id]);
        delete tables.record[0].subtasks;
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        const [latest] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(latest.problems[0].paper?.submissions[0].rid, last._id.toHexString());
    });

    it('checks a locked same-second last submission against journal order even when its RID is smaller', async () => {
        const { last } = migrateSubmissions('ioi', 1,
            { _id: receiptId(1, '2'), code: 'H', score: 100 }, { _id: receiptId(1, '1'), code: 'L', score: 20 }, 0, 100, true);
        const latest = () => run({ kind: 'papers', round: 'latest' }, 'oi');
        const [student] = (await latest()).students;
        assert.deepEqual([student.total, student.problems[0].paper?.submissions[0].code], [100, 'L']);
        tables.record = tables.record.filter((row) => !row._id.equals(last._id));
        await assert.rejects(latest(), ValidationError);
    });

    it('uses the migrated version of a locked homework answer when both receipts share a whole second', async () => {
        const { first, last } = migrateSubmissions('homework', 2,
            { _id: receiptId(2, '1'), code: 'main: A', score: 0 }, { _id: receiptId(2, '2'), code: 'main: B', score: 100 }, 1, 100, true);
        assert.deepEqual([first.setAnswerVersion, last.setAnswerVersion], [1, 2]);
        const latest = () => run({ kind: 'papers', round: 'latest' }, 'homework');
        const [student] = (await latest()).students;
        assert.deepEqual([student.total, student.problems[0].paper?.answer], [100, 'B']);
        tables.record = [first];
        await assert.rejects(latest(), ValidationError);
    });

    it('stops a locked homework export when the selected version has no corresponding journal receipt', async () => {
        const { journal } = migrateSubmissions('homework', 2,
            { _id: receiptId(1, '1'), code: 'main: A', score: 0 }, { _id: receiptId(2, '2'), code: 'main: B', score: 100 }, 1, 100, true);
        journal.pop();
        await assert.rejects(run({ kind: 'papers', round: 'latest' }, 'homework'), ValidationError);
    });

    it('excludes a missing precise receipt before a same-second retake and keeps an ambiguous receipt in scope', async () => {
        const { journal, last } = migrateSubmissions('exam', 1,
            { _id: receiptId(49, '1'), code: 'A', score: 0 }, { _id: receiptId(50, '1'), code: 'B', score: 20, setAcceptedAt: date(50) }, 1, 20);
        tdoc.setConfig.settings.retake.extra = 1;
        const nextId = new ObjectId();
        tables['contest.rounds'].push({ domainId, tid, _id: nextId, participantKey: 'u:8', roundNo: 2, state: 'closed',
            paperPids: [1], startedAt: new Date(+date(50) + 500), closedAt: date(80), total: 100 });
        const next = submit(100, 60, { _id: receiptId(60, '1'), setRoundId: nextId, code: 'C' });
        journal.push({ rid: next._id, pid: 1, status: next.status, score: next.score, subtasks: undefined });
        tables.record = tables.record.filter((row) => !row._id.equals(last._id));
        const [student] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(student.problems[0].paper?.submissions[0].code, 'C');
        delete journal[1].setAcceptedAt;
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
    });

    it('rejects mixed receipt precision for a locked homework answer even when both versions survived', async () => {
        migrateSubmissions('homework', 2,
            { _id: receiptId(2, '1'), code: 'main: A', score: 0 },
            { _id: receiptId(2, '2'), code: 'main: B', score: 100, setAcceptedAt: new Date(+date(2) + 400) }, 1, 100, true);
        await assert.rejects(run({ kind: 'papers', round: 'latest' }, 'homework'), ValidationError);
        const [saved] = (await run({ kind: 'papers', round: 'scored' }, 'homework')).students;
        assert.equal(saved.problems[0].paper?.answer, 'B');
    });

    ['papers', 'grades'].forEach((kind) => {
        it(`limits last_round ${kind} to the counting retake and requires both rounds for highest_total`, async () => {
            const { last, journal } = migrateCode('highest');
            const nextId = new ObjectId();
            const { retake } = tdoc.setConfig.settings;
            Object.assign(retake, { extra: 1, pick: 'last_round', onlyAfterFail: false });
            tdoc.endAt = date(4800);
            const second = { domainId, tid, _id: nextId, participantKey: 'u:8', roundNo: 2, state: 'closed',
                paperPids: [1], startedAt: date(3650), closedAt: date(3700), total: 100 };
            tables['contest.rounds'].push(second);
            const next = submit(100, 3660, { _id: receiptId(3660, '1'), setRoundId: nextId, code: 'C' });
            journal.push({ rid: next._id, pid: 1, status: next.status, score: next.score, subtasks: undefined });
            const scored = () => run({ kind, round: 'scored' }, 'oi');
            for (const missing of [false, true]) {
                if (missing) tables.record = tables.record.filter((row) => !row._id.equals(last._id));
                const [student] = (await scored()).students;
                assert.deepEqual([student.roundNo, student.total, student.problems[0].score], [2, 100, 100]);
                if (kind === 'papers') assert.equal(student.problems[0].paper?.submissions[0].code, 'C');
                else assert.equal(codeReads, 0);
            }
            retake.pick = 'highest_total';
            await assert.rejects(scored(), ValidationError);
            retake.pick = 'last_round';
            tdoc.endAt = new Date(Date.now() + 60_000);
            Object.assign(second, { state: 'open', startedAt: new Date(), closedAt: null });
            await assert.rejects(scored(), ValidationError);
            tdoc.endAt = date(4800);
            second.startedAt = date(3650);
            assert.equal((await scored()).students[0].roundNo, 2);
            assert.equal(second.state, 'open');
        });
    });

    it('keeps the migrated IOI detail for a same-second tie only while the original result still matches', async () => {
        const { first, round } = migrateSubmissions('ioi', 1,
            { _id: receiptId(1, '2'), code: 'H', score: 60 }, { _id: receiptId(1, '1'), code: 'L', score: 60 }, 0, 60);
        const countedCode = async () => (await run({ kind: 'papers' }, 'oi')).students[0].problems[0].paper?.submissions[0].code;
        assert.equal(await countedCode(), 'H');
        Object.assign(first, { score: 40, rejudged: true, judgeAt: date(40) });
        round.scoreDirty = true;
        assert.equal(await countedCode(), 'L');
    });

    it('uses the current scoring policy after a migrated paper is reconfigured or withdrawn', async () => {
        migrateCode('split');
        tdoc.setConfig.revision++;
        tdoc.setConfig.settings.codePolicy = 'highest';
        const [current] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(current.total, 60);
        assert.deepEqual(current.problems[0].paper?.submissions.map(({ code, subtasks }) => [code, subtasks]), [['H', []]]);
        tdoc.setPoints = { 1: { excluded: true, points: 100, rawMax: 100 } };
        const [withdrawn] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(withdrawn.total, 0);
        assert.deepEqual(withdrawn.problems[0].paper?.submissions.map(({ code, score }) => [code, score]), [['L', null]]);
    });

    it('requires an unambiguous migrated strict IOI journal before attributing contributions', async () => {
        const { journal } = migrateCode('tie');
        const [first] = journal.splice(0, 1);
        await assert.rejects(run({ kind: 'papers' }, 'oi'), ValidationError);
        journal.unshift(first, first);
        await assert.rejects(run({ kind: 'papers' }, 'oi'), ValidationError);
        delete tables['document.status'][0].journal;
        await assert.rejects(run({ kind: 'papers' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
    });

    it('stops before reducing a migrated split score when its non-detail contribution is missing', async () => {
        const { first, last, round } = migrateCode('split');
        assert.ok(round.detail[1].rid.equals(last._id));
        assert.equal(round.total, 100);
        tables.record = [last];
        for (const kind of ['grades', 'papers']) await assert.rejects(run({ kind }, 'oi'), ValidationError);
        await assert.rejects(run({ kind: 'papers', round: 'latest' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
        tables.record.push(first);
        const [student] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(student.total, 100);
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, subtasks }) => [code, subtasks]), [['H', ['a']], ['L', ['b']]]);
    });

    it('does not replace a migrated winner during rejudging and accepts the completed rejudge', async () => {
        const { first } = migrateCode('tie');
        Object.assign(first, { status: STATUS.STATUS_COMPILING, judgeAt: null, rejudged: true });
        await assert.rejects(run({ kind: 'papers' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
        Object.assign(first, { status: STATUS.STATUS_ACCEPTED, judgeAt: date(90) });
        const [student] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(student.problems[0].paper?.submissions[0].code, 'H');
    });

    it('refuses to substitute the best submission for a missing migrated last submission', async () => {
        const { first, last } = migrateCode('highest');
        tables.record = [first];
        await assert.rejects(run({ kind: 'papers', round: 'latest' }, 'oi'), ValidationError);
        assert.equal(codeReads, 0);
        tables.record.push(last);
        const [student] = (await run({ kind: 'papers', round: 'latest' }, 'oi')).students;
        assert.equal(student.total, 100);
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, score }) => [code, score]), [['L', 30]]);
    });

    it('checks ordinary configured journal evidence before choosing the last submitted code', async () => {
        const first = submit(100, 1, { _id: ObjectId.createFromTime(+date(1) / 1000) });
        const last = submit(30, 2, { _id: ObjectId.createFromTime(+date(2) / 1000) });
        tables['document.status'].push({ domainId, _id: new ObjectId(), docType: 30, docId: tid, uid: 8,
            journal: [first, last].map(({ _id: rid, pid, status }) => ({ rid, pid, status })) });
        tables.record.pop();
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        assert.equal(codeReads, 0);
    });

    it('rejects a configured split score that falls below the clean round detail without a journal', async () => {
        config.settings.codePolicy = 'subtask_best';
        const last = submit(40, 2, { subtasks: { b: { score: 40, status: STATUS.STATUS_ACCEPTED } } });
        Object.assign(tables['contest.rounds'][0], { scoreRevision: config.revision, total: 90,
            detail: { 1: { pid: 1, score: 20, rid: last._id, acceptedAt: date(2) } } });
        await assert.rejects(run({ kind: 'grades' }), ValidationError);
        submit(60, 1, { subtasks: { a: { score: 60, status: STATUS.STATUS_ACCEPTED } } });
        assert.equal((await run({ kind: 'grades' })).students[0].total, 90);
    });

    it('separates the migrated journal from a retake starting in the same second as the old closing time', async () => {
        const { journal, round } = migrateCode('tie');
        const nextId = new ObjectId();
        tables['contest.rounds'].push({ domainId, tid, _id: nextId, participantKey: 'u:8', roundNo: 2, state: 'closed',
            paperPids: [1], startedAt: round.closedAt, closedAt: date(3700), total: 30 });
        const subtasks = { a: { score: 30, status: STATUS.STATUS_ACCEPTED } };
        const next = submit(30, 3600, { _id: ObjectId.createFromTime(+date(3600) / 1000), setRoundId: nextId, subtasks });
        journal.push({ rid: next._id, pid: 1, status: next.status, score: next.score, subtasks });
        const [scored] = (await run({ kind: 'papers' }, 'oi')).students;
        assert.equal(scored.problems[0].paper?.submissions[0].code, 'H');
        tables.record = [next];
        const [latest] = (await run({ kind: 'papers', round: 'latest' }, 'oi')).students;
        assert.equal(latest.problems[0].paper?.submissions[0].code, next.code);
    });

    it('checks migrated exam receipt times before returning the last answer', async () => {
        migrateSubmissions('exam', 1,
            { _id: receiptId(1, '1'), code: 'H', score: 100, setAcceptedAt: new Date(+date(2) + 500) },
            { _id: receiptId(2, '1'), code: 'L', score: 100, setAcceptedAt: new Date(+date(2) + 200) }, 1, 100);
        const [latest] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(latest.problems[0].paper?.submissions[0].code, 'H');
    });

    for (const pid of [1, 2] as const) {
        it(`rejects ambiguous migrated exam receipt precision for ${pid === 1 ? 'code' : 'saved answers'}`, async () => {
            migrateSubmissions('exam', pid,
                { _id: receiptId(2, '1'), code: 'main: A', score: 0 },
                { _id: receiptId(2, '2'), code: 'main: B', score: 100, setAcceptedAt: new Date(+date(2) + 500) }, 1, 100);
            await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
            assert.equal((await run({ kind: 'grades' })).students[0].total, 100);
        });
    }

    it('uses precise locked exam receipts when they disagree with RID order and rejects a missing later receipt', async () => {
        const first = submit(50, 8, { _id: ObjectId.createFromTime(+date(1) / 1000) });
        const second = submit(20, 2, { _id: ObjectId.createFromTime(+date(2) / 1000) });
        lockHistory('exam', second._id, 20, [first._id, second._id]);
        tables['document.status'][0].journal[0].setAcceptedAt = first.setAcceptedAt;
        tables['document.status'][0].journal[1].setAcceptedAt = second.setAcceptedAt;
        const [latest] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.deepEqual(latest.problems[0].paper?.submissions.map(({ code, score }) => [code, score]), [['source 8', 50]]);
        assert.equal(latest.total, 20);
        tables.record.shift();
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
    });

    it('reads configured grades with answer presence only and preserves blank, multiple and subjective states', async () => {
        tables['contest.answers'][0].body = { main: ['A', 'B'] };
        tables['contest.answers'].push(
            { domainId, roundId, pid: 3, body: '正文', version: 1, acceptedAt: date(5), rawScore: 20 },
            { domainId, roundId, pid: 4, body: { main: '   ', extra: [] }, version: 1, acceptedAt: date(6), rawScore: 0 },
        );
        const [sheet] = (await run({ kind: 'grades' })).students;
        assert.equal(answerReads, 0);
        assert.deepEqual(sheet.problems.map((item) => item.status), ['unanswered', 'answered', 'unanswered', 'answered']);
        const [paper] = (await run({ kind: 'papers' })).students;
        assert.equal(answerReads, 1);
        assert.deepEqual(sheet.problems.map(({ score, status }) => [score, status]), paper.problems.map(({ score, status }) => [score, status]));
        assert.equal(paper.problems[1].paper?.answer, 'A、B');
        tables['contest.answers'][0].body = 'A';
        await assert.rejects(run({ kind: 'grades' }), /teach_export_answer_invalid/);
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

    it('retains withdrawn answers and their original labels without including them in either total', async () => {
        tdoc.pids.push(6);
        tdoc.setPoints[6] = { points: 20, rawMax: 100 };
        tdoc.setPoints[2].excluded = true;
        tdoc.setPoints[1].excluded = true;
        tables['contest.rounds'][0].paperPids = [2, 6, 1];
        tables['contest.answers'].push({ domainId, roundId, pid: 6, body: { main: 'A' }, version: 1, acceptedAt: date(4), rawScore: 50 });
        submit(100, 1);
        for (const kind of ['grades', 'papers']) {
            const [student] = (await run({ kind })).students;
            assert.deepEqual([student.total, student.maxScore], [10, 20]);
            assert.deepEqual(student.problems.map((item) => [item.label, item.status, item.score, item.maxScore, item.withdrawn]), [
                ['2-1', 'answered', null, null, true], ['2-2', 'answered', 10, 20, undefined], ['7-1', 'answered', null, null, true],
            ]);
            if (kind === 'papers') {
                assert.equal(student.problems[0].paper?.answer, 'B');
                assert.equal(student.problems[1].paper?.answer, 'A');
                const code = student.problems[2].paper?.submissions[0];
                assert.deepEqual([code?.code, code?.score], ['source 1', null]);
            }
        }
    });

    it('does not substitute an older record when the newer one survives only in locked detail or journal', async () => {
        const first = submit(20, 1);
        const missing = new ObjectId();
        lockHistory('ioi', missing, 80, [first._id, missing]);
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        tables['contest.rounds'][0].detail[1].rid = first._id;
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        assert.equal(codeReads, 0);
        tables['document.status'][0].journal[1].status = STATUS.STATUS_CANCELED;
        const [student] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(student.problems[0].paper?.submissions[0].code, 'source 1');
        tables['document.status'][0].uid = 9;
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), /teach_export_journal_scope/);
    });

    it('refuses to recompute a configured round from surviving records when a counted record is gone', async () => {
        submit(20, 1);
        const missing = new ObjectId();
        tables['contest.rounds'][0].detail = { 1: { pid: 1, score: 16, rid: missing, acceptedAt: date(2) } };
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        await assert.rejects(run({ kind: 'grades' }), ValidationError);
        assert.equal(codeReads, 0);
        submit(80, 2, { _id: missing, status: STATUS.STATUS_CANCELED });
        const [paper] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(paper.problems[2].paper?.submissions[0].code, 'source 1');
    });

    it('rejects a missing last submission behind a locked exam waiting placeholder', async () => {
        const first = submit(20, 1);
        const missing = new ObjectId();
        lockHistory('exam', first._id, 20, [first._id, missing]);
        Object.assign(tables['document.status'][0].journal[1], { pid: 0, status: STATUS.STATUS_WAITING });
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        assert.equal(codeReads, 0);
        const [counted] = (await run({ kind: 'papers' })).students;
        assert.equal(counted.problems[0].paper?.submissions[0].code, 'source 1');
        tables['contest.rounds'][0].paperPids = [1, 5];
        submit(40, 2, { pid: 5, _id: missing, code: JSON.stringify({ f: 'return 2;' }) });
        const [last] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.deepEqual(Object.fromEntries(last.problems.map((item) => [item.pid, item.paper?.submissions[0].rid])),
            { 1: first._id.toHexString(), 5: missing.toHexString() });
        tables['contest.rounds'][0].paperPids = [1, 2];
        Object.assign(tables.record[1], { pid: 2, code: 'main: B' });
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
    });

    it('hides an incompatible maximum for a locked waiting placeholder even without a counted detail', async () => {
        const row = submit(30, 1);
        lockHistory('exam', row._id, 0, [row._id]);
        Object.assign(tables['document.status'][0].journal[0], { pid: 0, status: STATUS.STATUS_WAITING });
        tables['contest.rounds'][0].detail = {};
        tdoc.setPoints[1] = { points: 15, rawMax: 15 };
        const [last] = (await run({ kind: 'papers', round: 'latest' })).students;
        const [problem] = last.problems;
        assert.deepEqual([last.total, problem.score, problem.paper?.submissions[0].score], [0, 0, 30]);
        assert.deepEqual([last.maxScore, problem.maxScore], [null, null]);
        const [sheet] = (await run({ kind: 'grades' })).students;
        assert.deepEqual([sheet.maxScore, sheet.problems[0].maxScore], [null, null]);
        tables['contest.rounds'][0].maxPoints = 100;
        const [retained] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.deepEqual([retained.maxScore, retained.problems[0].maxScore], [100, null]);
    });

    it('preserves locked strict IOI journal order for tied subtask winners in the same second', async () => {
        const subtasks = { a: { status: STATUS.STATUS_ACCEPTED, score: 60 } };
        const low = submit(60, 1, { _id: new ObjectId('650000000000000000000001'), setAcceptedAt: undefined, subtasks });
        const high = submit(60, 2, { _id: new ObjectId('650000000000000000000002'), setAcceptedAt: undefined, subtasks });
        lockHistory('strictioi', high._id, 60, [high._id, low._id]);
        const [student] = (await run({ kind: 'papers' })).students;
        assert.deepEqual(student.problems[0].paper?.submissions.map(({ code, subtasks: keys }) => [code, keys]),
            [['source 2', ['a']]]);
        tables['document.status'][0].journal.shift();
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
    });

    it('preserves the locked points while omitting an unverifiable maximum in both exports', async () => {
        const row = submit(30, 1);
        lockHistory('exam', row._id, 30, [row._id]);
        tdoc.setPoints[1] = { points: 15, rawMax: 15, excluded: true };
        for (const kind of ['grades', 'papers']) {
            const [student] = (await run({ kind })).students;
            const [problem] = student.problems;
            assert.deepEqual([student.total, student.maxScore, problem.score, problem.maxScore, problem.withdrawn],
                [30, null, 30, null, undefined]);
        }
        tables['contest.rounds'][0].maxPoints = 100;
        const [retained] = (await run({ kind: 'grades' })).students;
        assert.equal(retained.maxScore, 100);
        assert.equal(retained.problems[0].maxScore, null);
    });

    it('attributes a locked strict IOI result to its original contributors and checks their weighted sum', async () => {
        const task = (score: number) => ({ score, status: STATUS.STATUS_ACCEPTED });
        const first = submit(60, 1, { subtasks: { a: task(60), b: task(0) } });
        const second = submit(40, 2, { subtasks: { a: task(0), b: task(40) } });
        tdoc.score = { 1: 50 };
        lockHistory('strictioi', second._id, 50, [first._id, second._id]);
        const [student] = (await run({ kind: 'papers' })).students;
        const [problem] = student.problems;
        assert.equal(problem.score, 50);
        assert.deepEqual(problem.paper?.submissions.map((row) => [row.code, row.subtasks, row.score]), [
            ['source 1', ['a'], 30], ['source 2', ['b'], 20],
        ]);
        const [latest] = (await run({ kind: 'papers', round: 'latest' })).students;
        assert.equal(latest.problems[0].score, 50);
        assert.deepEqual(latest.problems[0].paper?.submissions.map((row) => [row.code, row.score]), [['source 2', 20]]);
        tables.record[0].subtasks.a.score = 30;
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        tables.record.shift();
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
    });

    it('waits for a complete official save only in the requested domain, set, round and participant', async () => {
        const round = tables['contest.rounds'][0];
        Object.assign(round, { state: 'open', closedAt: null, startedAt: new Date() });
        tdoc.endAt = new Date(Date.now() + 60_000);
        tables['contest.answers'] = [];
        const operation = { domainId, tid, roundId, participantKey: 'u:8', state: 'pending' };
        tables['contest.answerOperations'].push(
            { ...operation, domainId: 'elsewhere' }, { ...operation, tid: new ObjectId() },
            { ...operation, roundId: new ObjectId() }, { ...operation, participantKey: 'u:9' },
        );
        assert.equal((await run({ kind: 'grades' })).students[0].total, 0);
        tables['contest.answerOperations'].push(operation);
        await assert.rejects(run({ kind: 'grades' }), ValidationError);
        await assert.rejects(run({ kind: 'papers', round: 'latest' }), ValidationError);
        assert.equal(operation.state, 'pending');
        assert.equal(tables['contest.answers'].length, 0);
        assert.equal(codeReads, 0);
        tables['contest.answers'].push({ domainId, roundId, pid: 2, body: { main: 'B' }, version: 1, acceptedAt: date(3), rawScore: 100 });
        await assert.rejects(run({ kind: 'papers' }), ValidationError);
        operation.state = 'complete';
        assert.equal((await run({ kind: 'grades' })).students[0].total, 70);
    });

    it('is immune to stale setPoints rawMax=100 when records carry judgeMaxScore (20/25/25/30 -> 100) and keeps legacy fallback', async () => {
        tdoc.pids = [1, 5, 7, 8];
        tdoc.setPoints = {
            1: { rawMax: 100, points: 20 },
            5: { rawMax: 100, points: 25 },
            7: { rawMax: 100, points: 25 },
            8: { rawMax: 100, points: 30 },
        };
        tables.document = [1, 5, 7, 8].map((pid, idx) => ({
            domainId,
            docId: pid,
            pid: `P${pid}`,
            title: `编程${idx + 1}`,
            problemKind: 'programming',
            content: '题面',
            config: { maxScore: [20, 25, 25, 30][idx] },
        }));
        tables['contest.rounds'] = [{
            ...tables['contest.rounds'][0],
            paperPids: [1, 5, 7, 8],
            issuedWithPaperPoints: true,
            scoreDirty: true,
        }];
        tables['contest.answers'] = [];
        const r1 = ObjectId.createFromTime(Math.floor(+date(10) / 1000));
        const r2 = ObjectId.createFromTime(Math.floor(+date(20) / 1000));
        const r3 = ObjectId.createFromTime(Math.floor(+date(30) / 1000));
        const r4 = ObjectId.createFromTime(Math.floor(+date(40) / 1000));
        tables.record = [
            { _id: r1, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 1, lang: 'cc', code: 'c1', status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20, judgeAt: date(11), setAcceptedAt: date(10) },
            { _id: r2, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 5, lang: 'cc', code: 'c2', status: STATUS.STATUS_ACCEPTED, score: 25, judgeMaxScore: 25, judgeAt: date(21), setAcceptedAt: date(20) },
            { _id: r3, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 7, lang: 'cc', code: 'c3', status: STATUS.STATUS_ACCEPTED, score: 25, judgeMaxScore: 25, judgeAt: date(31), setAcceptedAt: date(30) },
            { _id: r4, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 8, lang: 'cc', code: 'c4', status: STATUS.STATUS_ACCEPTED, score: 30, judgeMaxScore: 30, judgeAt: date(41), setAcceptedAt: date(40) },
        ];
        const exported = await run({ kind: 'papers' });
        const student = exported.students.find((s) => s.uid === 8)!;
        assert.equal(student.total, 100);
        assert.deepEqual(student.problems.map((p) => p.score), [20, 25, 25, 30]);
        assert.deepEqual(student.problems.map((p) => p.paper?.submissions[0]?.score), [20, 25, 25, 30]);

        // Legacy record without judgeMaxScore falls back 100% to entry.rawMax (100)
        delete tables.record[0].judgeMaxScore;
        tables.record[0].score = 50;
        const legacyExported = await run({ kind: 'papers' });
        const legacyStudent = legacyExported.students.find((s) => s.uid === 8)!;
        assert.equal(legacyStudent.problems[0].score, 10);
        assert.equal(legacyStudent.problems[0].paper?.submissions[0]?.score, 10);
        assert.equal(legacyStudent.total, 90);
    });

    it('retains all positive sub-0.005 subtask_best contributors (0.004 + 0.004 -> 0.01) in paper export (#857 P2-6)', async () => {
        tdoc.pids = [1];
        tdoc.setConfig.settings.codePolicy = 'subtask_best';
        tdoc.setPoints = { 1: { rawMax: 250, points: 1 } };
        tables.document = [{
            domainId,
            docId: 1,
            pid: 'P1',
            title: '微分子任务题',
            problemKind: 'programming',
            content: '题面',
            config: { maxScore: 250 },
        }];
        tables['contest.rounds'] = [{
            ...tables['contest.rounds'][0],
            paperPids: [1],
            issuedWithPaperPoints: true,
            scoreDirty: true,
        }];
        tables['contest.answers'] = [];
        const ridA = ObjectId.createFromTime(Math.floor(+date(10) / 1000));
        const ridB = ObjectId.createFromTime(Math.floor(+date(20) / 1000));
        tables.record = [
            {
                _id: ridA, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 1, lang: 'cc', code: 'subA',
                status: STATUS.STATUS_WRONG_ANSWER, score: 1, judgeMaxScore: 250, judgeAt: date(11), setAcceptedAt: date(10),
                subtasks: {
                    1: { score: 1, maxScore: 125, status: STATUS.STATUS_WRONG_ANSWER },
                    2: { score: 0, maxScore: 125, status: STATUS.STATUS_WRONG_ANSWER },
                },
            },
            {
                _id: ridB, domainId, contest: tid, setRoundId: roundId, uid: 8, pid: 1, lang: 'cc', code: 'subB',
                status: STATUS.STATUS_WRONG_ANSWER, score: 1, judgeMaxScore: 250, judgeAt: date(21), setAcceptedAt: date(20),
                subtasks: {
                    1: { score: 0, maxScore: 125, status: STATUS.STATUS_WRONG_ANSWER },
                    2: { score: 1, maxScore: 125, status: STATUS.STATUS_WRONG_ANSWER },
                },
            },
        ];
        const exported = await run({ kind: 'papers' });
        const student = exported.students.find((s) => s.uid === 8)!;
        assert.equal(student.total, 0.01);
        assert.equal(student.problems[0].score, 0.01);
        const subs = student.problems[0].paper?.submissions ?? [];
        assert.deepEqual(
            subs.map((item) => ({ rid: item.rid, code: item.code, subtasks: item.subtasks })),
            [
                { rid: ridA.toHexString(), code: 'subA', subtasks: ['1'] },
                { rid: ridB.toHexString(), code: 'subB', subtasks: ['2'] },
            ],
        );
    });
});
