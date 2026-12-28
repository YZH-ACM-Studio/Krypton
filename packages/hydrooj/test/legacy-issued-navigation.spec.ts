import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ObjectId, type Document } from 'mongodb';
import { ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { captureLegacyPaper } from '../src/lib/legacy-paper-start';

global.Hydro ||= { model: {}, module: { hash: {} }, ui: {} } as typeof global.Hydro;
const domainId = 'course';
const tid = new ObjectId();
const uid = 42;
const startAt = new Date(Date.now() - 60_000);
const clock = { attend: 1, startAt };
const archive = new Map<string, Document>();
const reads: { ids: string[]; content: boolean }[] = [];
const recordQueries: Document[] = [];
let issued: Awaited<ReturnType<typeof captureLegacyPaper>>;
let tdoc: Tdoc;
let edited = false;

function question(docId: number) {
    return {
        domainId, docId, owner: 8, pid: `P${docId}`, problemKind: 'programming', tag: [], additional_file: [],
        title: `${edited ? '新' : '原'}题名${docId}`, content: `${edited ? '新' : '原'}题面${docId}`,
        config: { type: 'default', maxScore: 100 },
    };
}

function cursor(rows: Document[] = []) {
    const result = {
        limit: () => result, sort: () => result, skip: () => result, project: () => result, toArray: async () => rows,
    };
    return result;
}

function collection(name: string) {
    return {
        async findOne() { return null; },
        find(filter: Document, { projection }: { projection?: Document } = {}) {
            if (name !== 'contest.issuedStatements') return cursor();
            assert.equal(filter.domainId, domainId);
            assert.equal(filter.tid, tid);
            const ids: string[] = filter._id.$in;
            reads.push({ ids, content: !projection || !!(projection.view || projection.options || projection.statement) });
            return cursor(ids.filter((id) => archive.has(id)).map((id) => {
                const row = archive.get(id)!;
                return projection ? Object.fromEntries(Object.entries(row).filter(([key]) => projection[key])) : row;
            }));
        },
        async bulkWrite(writes: Document[]) {
            assert.equal(name, 'contest.issuedStatements');
            for (const { updateOne: { filter, update } } of writes) archive.set(filter._id, { ...filter, ...update.$setOnInsert });
            return { matchedCount: 0, upsertedCount: writes.length };
        },
    };
}

const problem = {
    PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title'],
    async get(_domain: string, pid: number) { return question(pid); },
    async getList(_domain: string, pids: number[], _hidden: boolean, _throw: boolean, fields: string[], byIdOnly = false) {
        return Object.fromEntries(pids.flatMap((pid) => {
            const row = Object.fromEntries(Object.entries(question(pid)).filter(([field]) => fields.includes(field)));
            return byIdOnly ? [[pid, row]] : [[pid, row], [row.pid, row]];
        }));
    },
    getStatus: async () => null, canViewBy: () => false, canEditProblemData: () => false, canEditProblemTags: () => false,
    canEditProblemMetadata: () => false, canManageProblemCollaborators: () => false, canManageProblemContributions: () => false,
    canArchiveProblem: () => false,
};
const document = {
    TYPE_CONTEST: 30, getMulti: () => cursor(),
    collStatus: {
        async findOne(filter: Document) {
            assert.deepEqual(filter, { domainId, docType: 30, docId: tid, uid, startAt });
            return { ...issued, ...(tdoc.examPaperQuotas ? { examPaperPids: issued.issuedPaperPids } : {}) };
        },
    },
};
const contest = {
    getParticipationMode: () => 'individual', usesAcmScoring: () => false, homeworkStartRequired: () => false,
    isNotStarted: () => false, isDone: () => false, isOngoing: () => true, isClientRequired: () => false,
    getStatus: async () => clock, getMulti: () => cursor(), getMultiClarification: async () => [], get: async () => tdoc,
    canShowSelfRecordForUser: async () => true, canShowRecordForUser: async () => true,
    canShowScoreboardForUser: async () => false, applyProjection: async (_doc: Tdoc, row: Document) => row,
};
const models: Record<string, object> = {
    contest, document, problem,
    user: { getById: async (_domain: string, id: number) => ({ _id: id }), getList: async () => ({}) },
    discussion: { count: async () => 0 }, solution: { count: async () => 0 }, training: { getMulti: () => cursor() },
    system: { get: () => 20 },
    record: {
        STAT_QUERY: {}, PROJECTION_LIST: ['pid'], getList: async () => ({}),
        RECORD_GENERATE: new ObjectId(), RECORD_PRETEST: new ObjectId(), RECORD_VERIFY: new ObjectId(),
        getMulti(_domain: string, query: Document) {
            recordQueries.push(query);
            return cursor(query.pid ? [{ _id: new ObjectId(), contest: tid, uid, domainId, pid: query.pid }] : []);
        },
    },
};
const decorator = () => (_target: object, _name: string, method: PropertyDescriptor) => method;
const server = {
    Handler: class {}, ConnectionHandler: class {}, Type: class {}, Types: new Proxy({}, { get: () => () => ({}) }),
    param: decorator, post: decorator, route: decorator, query: decorator, subscribe: decorator,
    Query: (_schema: unknown, resolver: unknown) => resolver,
};
const Module = require('node:module');
const load = Module._load;
const builtin = require('../src/model/builtin') as typeof import('../src/model/builtin');
const handlers = new Set(['contest', 'paper', 'problem', 'record'].map((name) => require.resolve(`../src/handler/${name}.ts`)));
Module._load = function stub(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection } };
    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: { parallel: async () => {} } };
    if (request === '../service/server') return server;
    if (request === '../service/student-directory') return { studentDirectory: () => ({ findStudentByUserId: async () => null }) };
    if (request === 'hydrooj') return { ...builtin, ...server, ...require('../src/lib/problem-config'), ProblemModel: problem };
    const modelName = request.startsWith('../model/') ? request.slice(9)
        : parent?.filename?.includes('/src/model/') && request.startsWith('./') ? request.slice(2) : '';
    if (Object.hasOwn(models, modelName)) return { __esModule: true, default: models[modelName], ...models[modelName] };
    if (handlers.has(parent?.filename)) {
        if (request === './discussion') return { DiscussionDetailHandler: class {} };
        if (request === './problem-reference' || request === '../service/vigil-bridge') return {};
        if (request.startsWith('../model/') && !['builtin', 'setting', 'problem-access'].includes(request.slice(9))) {
            return { __esModule: true, default: {} };
        }
    }
    return load.call(this, request, parent, isMain);
};
after(() => { Module._load = load; });

const { ContestDetailHandler, ContestProblemListHandler } = require('../src/handler/contest');
const { ProblemDetailHandler, ProblemSubmitHandler } = require('../src/handler/problem');
const { RecordListHandler } = require('../src/handler/record');
const paper = require('../src/handler/paper');
const routes: Record<string, new () => Document> = {};
before(() => paper.apply({
    Route(name: string, _path: string, handler: new () => Document) { routes[name] = handler; },
    Connection() {}, inject() {},
}));

async function issueAndReorder(rule = 'oi', draw = false) {
    archive.clear();
    recordQueries.length = 0;
    edited = false;
    tdoc = {
        _id: tid, domainId, docType: 30, docId: tid, rule, owner: 8, pids: [11, 12], title: '试卷', content: '',
        attend: 1, duration: 1, beginAt: new Date(+startAt - 1_000), endAt: new Date(+startAt + 3_600_000),
        hintOverrides: { 11: 'off' }, ...(draw ? { examPaperQuotas: { programming: 1 } } : {}),
    };
    issued = await captureLegacyPaper(domainId, tdoc, draw ? [11] : tdoc.pids);
    reads.length = 0;
    edited = true;
    tdoc.pids = [12, 11];
}

function page(Handler: new () => Document) {
    return Object.assign(new Handler(), {
        tdoc, tsdoc: { ...clock }, user: {
            _id: uid, own: (): boolean => false, hasPriv: () => false,
            hasPerm: (perm: bigint) => perm === builtin.PERM.PERM_SUBMIT_PROBLEM || perm === builtin.PERM.PERM_ATTEND_CONTEST,
        },
        domain: { _id: domainId }, request: { method: 'get', json: false }, response: { body: {} as Document },
        UiContext: {}, ctx: { parallel: async () => {} }, args: {}, url: (name: string) => name,
    });
}

describe('issued paper navigation after a legacy reorder', () => {
    [['browser', 'oi'], ['client', 'oi'], ['client', 'exam']].forEach(([mode, rule]) => {
        it(`uses the original letters and titles in the ${mode} ${rule} list without publishing statements`, async () => {
            await issueAndReorder(rule);
            const handler = page(mode === 'browser' ? ContestProblemListHandler : routes.exam_mode_problems);
            await handler.get(domainId, tid);
            const { visiblePids, pdict, tdoc: projected } = handler.response.body;
            assert.deepEqual(visiblePids, [11, 12]);
            assert.deepEqual(projected.pids, [11, 12]);
            assert.deepEqual(pdict[11], { docId: 11, pid: 'P11', title: '原题名11' });
            assert.equal(pdict[12].title, '原题名12');
            assert.deepEqual(reads, [{ ids: [issued.issuedStatements[11], issued.issuedStatements[12]], content: false }]);
            assert.doesNotMatch(JSON.stringify(handler.response.body), /issuedStatements|issuedPaperPids|原题面|hintOverrides/);
            assert.deepEqual(tdoc.pids, [12, 11]);
        });
    });

    ['browser', 'client'].forEach((mode) => {
        it(`matches the ${mode} workspace order in the accompanying contest projection`, async () => {
            await issueAndReorder();
            const handler = page(mode === 'browser' ? ContestDetailHandler : routes.exam_mode_entry);
            await handler.get(domainId, tid);
            const body = handler.response.body;
            assert.deepEqual(body.workspace.groups[0].items.map((item: Document) => item.pid), [11, 12]);
            assert.deepEqual(body.tdoc.pids, [11, 12]);
            assert.equal(body.tdoc.hintOverrides, undefined);
            if (mode === 'browser') assert.deepEqual(body.pids, [11, 12]);
            assert.equal(body.pdict[11].title, '原题名11');
            assert.deepEqual(tdoc.pids, [12, 11]);
        });
    });

    it('never restores a question outside the frozen draw or includes it in the title query', async () => {
        await issueAndReorder('exam', true);
        const handler = page(ContestProblemListHandler);
        Object.assign(handler.tsdoc, { examPaperPids: [11] });
        await handler.get(domainId, tid);
        const { pdict, visiblePids, tdoc: projected } = handler.response.body;
        assert.deepEqual(projected.pids, [11]);
        assert.deepEqual(visiblePids, [11]);
        assert.equal(pdict[12], undefined);
        assert.deepEqual(reads, [{ ids: [issued.issuedStatements[11]], content: false }]);
    });

    it('rejects a missing issued title and lets a teacher preview the current order', async () => {
        await issueAndReorder();
        archive.clear();
        await assert.rejects(page(ContestProblemListHandler).get(domainId, tid), ValidationError);
        const teacher = page(ContestProblemListHandler);
        teacher.user.own = () => true;
        await teacher.get(domainId, tid);
        assert.deepEqual(teacher.response.body.visiblePids, [12, 11]);
        assert.equal(teacher.response.body.pdict[11].title, '新题名11');
    });

    ([
        ['problem detail', ProblemDetailHandler], ['problem submit', ProblemSubmitHandler],
        ['exam_mode_problem_detail', null], ['exam_mode_problem_submit', null],
    ] as const).forEach(([name, Handler]) => {
        it(`keeps the letter and title of ${name} aligned with its restored question`, async () => {
            await issueAndReorder();
            const handler = page(Handler ?? routes[name]);
            await handler._prepare(domainId, 11, tid);
            await handler.get(domainId, tid);
            await handler.after(domainId, tid);
            const body = handler.response.body;
            assert.equal(body.pdoc.title, '原题名11');
            assert.equal(body.pdoc.content, '原题面11');
            assert.deepEqual(body.tdoc.pids, [11, 12]);
            assert.equal(body.overrideNav.find((item: Document) => item.name === 'problem_detail').displayName, 'A. 原题名11');
            assert.deepEqual(reads, [{ ids: [issued.issuedStatements[11]], content: true }]);
            assert.doesNotMatch(JSON.stringify(body), /issuedStatements|issuedPaperPids|原题面12|hintOverrides/);
            assert.deepEqual(tdoc.pids, [12, 11]);
        });
    });

    ['browser', 'client'].forEach((mode) => {
        it(`filters ${mode} record letters and projects the same order without loading unrelated statements`, async () => {
            await issueAndReorder();
            const handler = page(mode === 'browser' ? RecordListHandler : routes.exam_mode_record_list);
            await handler.get(domainId, 1, 'A', tid, false, false, String(uid));
            assert.equal(recordQueries[0].pid, 11);
            assert.deepEqual(handler.response.body.tdoc.pids, [11, 12]);
            assert.equal(handler.response.body.pdict[11].title, '原题名11');
            assert.equal(handler.response.body.pdict.P11.title, '原题名11');
            assert.deepEqual(reads, [{ ids: [issued.issuedStatements[11]], content: false }]);
            assert.doesNotMatch(JSON.stringify(handler.response.body), /issuedStatements|issuedPaperPids|原题面|hintOverrides/);
        });
    });
});
