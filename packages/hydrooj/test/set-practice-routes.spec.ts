import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const tid = new ObjectId();
const Module = require('module'); const original = Module._load;
const reads: string[] = [];
const fake: any = { domain: { _id: 'class' }, user: { _id: 7, uname: 'student' }, response: { body: null, template: '', redirect: '', addHeader() {} }, url: (name) => `/${name}` };
const fixture: any = { domainId: 'class', docId: 1, title: '试题', problemKind: 'programming', content: '题面',
    config: { type: 'default', maxScore: 100 }, additional_file: [{ name: 'example.png' }] };
let current: any = fixture;
let paperPids: number[] = [1];
let paperPoints: Record<number, { rawMax: number; points: number; excluded?: boolean }> | undefined;
let problemsByPid: Record<number, any> = {};
let contestDoc: any = {
    domainId: 'class', docId: tid, title: '作业', rule: 'homework', content: '', beginAt: new Date(0), endAt: new Date(1000), pids: [1], score: { 1: 20 },
};
let aggregateRow: any = { _id: 1, submits: 1, lastStatus: 1, lastScore: 100 };
let recordRow: any = { _id: new ObjectId(), pid: 1, lang: 'cc', status: 1, score: 100, judgeAt: new Date(), time: 15, memory: 2048 };
let lastFindOptions: any = null;
let lastAggregatePipeline: any = null;
const settingLangs: Record<string, any> = { cc: { display: 'C++' } };
const workspaceBridge: Pick<typeof import('../src/lib/workspace-files'), 'projectAndAbsolutizeStudentPdict'> = {
    projectAndAbsolutizeStudentPdict: async (_handler, rows) => rows,
};
Module._load = function (name, parent, ...args) {
    if (parent?.filename.endsWith('/handler/set-practice.ts')) {
        if (name === '../service/server') return { Handler: class {}, route: () => () => {}, query: () => () => {}, Types: {} };
        if (name === '../model/contest') {
            return {
                get: async (domain) => {
                    assert.equal(domain, 'class');
                    return contestDoc;
                },
            };
        }
        if (name === '../lib/set-practice') {
 return { requirePracticePaper: async (_h, _doc, pid) => {
            reads.push('gate');
            if (pid !== undefined && !paperPids.includes(pid)) throw new Error('outside');
            return { key: 'fixed', pids: paperPids, ...(paperPoints ? { points: paperPoints } : {}) };
        } };
}
        if (name === '../model/record') {
 return { coll: { aggregate: (pipeline) => {
            lastAggregatePipeline = pipeline;
            assert.deepEqual(pipeline[0].$match, { domainId: 'class', uid: 7, pid: { $in: paperPids }, 'setPractice.tid': tid, 'setPractice.paperKey': 'fixed' });
            return { toArray: async () => [aggregateRow] };
        }, find: (filter, options) => {
            lastFindOptions = options ?? null;
            assert.deepEqual(filter, { domainId: 'class', uid: 7, pid: 1, 'setPractice.tid': tid, 'setPractice.paperKey': 'fixed' });
            const cursor = { sort: () => cursor, skip: () => cursor, limit: () => cursor,
                toArray: async () => [recordRow] };
            return cursor;
        } } };
}
        if (name === '../model/setting') return { langs: settingLangs };
        if (name === '../model/system') return { get: () => 20 };
        if (name === '../lib/set-practice-submission') return {};
        if (name === '../model/problem') {
            return {
                PROJECTION_CONTEST_DETAIL: [],
                getList: async (_domain: string, pids?: number[]) => {
                    reads.push('list');
                    return Object.fromEntries((pids ?? [1]).map((pid) => [pid, problemsByPid[pid] ?? fixture]));
                },
                get: async (_domain: string, pid: number) => {
                    reads.push('read');
                    return problemsByPid[pid] ?? current;
                },
            };
        }
        if (name === '../lib/problem-attachment') return { sendProblemAttachment: async (_h, path) => reads.push(path) };
        if (name === './paper') return workspaceBridge;
    }
    return original.call(this, name, parent, ...args);
};
const { SetPracticeFileHandler, SetPracticeHandler, SetPracticeRecordsHandler } = require('../src/handler/set-practice');
Module._load = original;
beforeEach(() => {
    reads.length = 0;
    current = fixture;
    paperPids = [1];
    paperPoints = undefined;
    problemsByPid = {};
    contestDoc = {
        domainId: 'class', docId: tid, title: '作业', rule: 'homework', content: '', beginAt: new Date(0), endAt: new Date(1000), pids: [1], score: { 1: 20 },
    };
    aggregateRow = { _id: 1, submits: 1, lastStatus: 1, lastScore: 100 };
    recordRow = { _id: new ObjectId(), pid: 1, lang: 'cc', status: 1, score: 100, judgeAt: new Date(), time: 15, memory: 2048 };
    lastFindOptions = null;
    lastAggregatePipeline = null;
    for (const key of Object.keys(settingLangs)) delete settingLangs[key];
    settingLangs.cc = { display: 'C++' };
    fake.domain = { _id: 'class' };
});
it('limits the index to the scoring paper and rechecks membership for the statement and every attachment', async () => {
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    assert.deepEqual(reads, ['gate', 'read', 'list']);
    assert.equal(fake.response.template, 'set_workspace.html');
    const { workspace, workspaceProblems } = fake.response.body as any;
    assert.deepEqual(workspace.practice, { paperKey: 'fixed', submitPids: [1] });
    assert.equal(workspace.urls.finalize, null);
    assert.equal(workspace.urls.pretest, '/set_practice_pretest');
    assert.equal(workspace.urls.records, '/set_practice_records');
    assert.equal(workspace.groups[0].items[0].lastScore, 20);
    assert.deepEqual(workspaceProblems[1].attachments, [{ name: 'example.png', href: '/set_practice_file' }]);
    await SetPracticeHandler.prototype.get.call(fake, {}, tid, 1);
    assert.equal(fake.response.redirect, '/set_practice');
    reads.length = 0;
    await assert.rejects(SetPracticeHandler.prototype.get.call(fake, {}, tid, 2), /outside/);
    await assert.rejects(SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 2, 'example.png'), /outside/);
    assert.deepEqual(reads, ['gate', 'gate']);
    await SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 1, 'example.png');
    assert.equal(reads.at(-1), 'problem/class/1/additional_file/example.png');
    await assert.rejects(SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 1, 'testdata.zip'));
    assert.equal(reads.at(-1), 'read');
});
it('shows awarded paper points in the native submission list and only lists the student’s records', async () => {
    await assert.rejects(SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'previous', 1));
    await SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'fixed', 1);
    assert.equal((fake.response.body as any).rdocs[0].score, 20);
    await SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'fixed', 1, 1, '', undefined, '', '', 'other');
    assert.deepEqual((fake.response.body as any).rdocs, []);
});
it('displays legacy objective questions in the read-only question group', async () => {
    const { problemKind, ...legacy } = fixture;
    const config = { type: 'objective', maxScore: 100, answers: { 1: ['A', 100, { kind: 'single', choices: ['6', '8'] }] } };
    current = { ...legacy, config };
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    const { workspace } = fake.response.body as any;
    assert.deepEqual(workspace.practice.submitPids, []);
    assert.equal(workspace.groups[0].kind, 'single');
});
it('routes absolute statement and choice images through the practice paper download', async (t) => {
    const { projectAndAbsolutizeStudentPdict } = require('../src/lib/workspace-files') as typeof import('../src/lib/workspace-files');
    t.mock.method(workspaceBridge, 'projectAndAbsolutizeStudentPdict', projectAndAbsolutizeStudentPdict);
    t.mock.method(Module, '_load', (name: string, parent: NodeModule, isMain: boolean) => {
        if (name === '../model/system') return { default: { get: () => 'https://oj.test/' } };
        if (name === '../model/domain') return { default: { get: async () => ({ host: ['class.test:8443'] }) } };
        return original.call(Module, name, parent, isMain);
    });
    const outside = '![外站](https://other.test/p/1/file/example.png)';
    const source = 'https://oj.test/d/class/p/P501/file/example.png';
    current = {
        ...fixture, problemKind: 'single', pid: 'P501', content: `![题图](${source})`,
        config: { type: 'objective', maxScore: 100, answers: { main: ['A', 100, {
            kind: 'single', choices: ["<img src='//class.test:8443/p/1/file/example.png'>", outside],
        }] } },
    };
    const base = `/d/class/sets/${tid}/practice/1/file/`;
    const host = { ...fake, url: (name: string, params: { filename: string }) =>
        name === 'set_practice_file' ? base + params.filename : `/${name}` };
    await SetPracticeHandler.prototype.get.call(host, {}, tid);
    const doc = host.response.body.workspaceProblems[1];
    assert.equal(doc.content, `![题图](${base}example.png)`);
    assert.deepEqual(doc.config.questions[0].choices, [`<img src='${base}example.png'>`, outside]);
    assert.deepEqual(doc.config.options.main, doc.config.questions[0].choices);
    assert.equal('answers' in doc.config, false);
    await SetPracticeFileHandler.prototype.get.call(host, {}, tid, 1, 'example.png');
    assert.equal(reads.at(-1), 'problem/class/1/additional_file/example.png');
});
it('filters practice workspace langs by tdoc, domain, validAs, hidden, and remote_judge restrictions', async () => {
    Object.assign(settingLangs, {
        'cc.cc17': { display: 'C++17' },
        py: { display: 'Python' },
        vj: { display: 'VJ', remote: true },
        secret: { display: 'Secret', hidden: true },
        alias: { display: 'Alias', validAs: { cc: true } },
    });
    contestDoc.langs = ['cc'];
    fake.domain = { _id: 'class', langs: 'cc, alias' };
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    const { langRange } = fake.response.body as any;
    assert.deepEqual(Object.keys(langRange).sort(), ['alias', 'cc', 'cc.cc17']);

    current = { ...fixture, config: { type: 'remote_judge', subType: 'vj', langs: ['vj'] } };
    delete contestDoc.langs;
    fake.domain = { _id: 'class' };
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    const remoteBody = fake.response.body as any;
    assert.deepEqual(remoteBody.workspaceProblems[1].config.langs, ['vj']);
    assert.equal(remoteBody.langRange.vj, 'VJ');
});
it('gates time and memory in SetPracticeRecordsHandler by feedback visibility and always forwards judgeAt', async () => {
    const { createDraftConfig } = require('@hydrooj/common');
    const draft = createDraftConfig('homework');
    draft.publication = 'published';
    draft.settings.feedback.code = { when: 'after_deadline', reveal: 'verdict', afterDeadline: 'same' };
    contestDoc.setConfig = draft;
    await SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'fixed', 1);
    const hiddenRow = (fake.response.body as any).rdocs[0];
    assert.ok(hiddenRow.judgeAt);
    assert.equal('time' in hiddenRow, false);
    assert.equal('memory' in hiddenRow, false);

    draft.settings.feedback.code.reveal = 'full';
    await SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'fixed', 1);
    const visibleRow = (fake.response.body as any).rdocs[0];
    assert.equal(visibleRow.time, 15);
    assert.equal(visibleRow.memory, 2048);
});
it('isolates sibling programming langs, preserves empty intersections, and resolves compiled structured langs', async () => {
    Object.assign(settingLangs, {
        py: { display: 'Python' },
        vj: { display: 'VJ', remote: true },
        secret: { display: 'Secret', hidden: true },
    });
    paperPids = [1, 2, 3, 4, 5];
    problemsByPid = {
        1: { ...fixture, docId: 1, config: { type: 'default', maxScore: 100 } },
        2: { ...fixture, docId: 2, config: { type: 'remote_judge', subType: 'vj', maxScore: 100, langs: ['vj'] } },
        3: { ...fixture, docId: 3, config: { type: 'default', maxScore: 100, langs: ['secret'] } },
        4: {
            ...fixture,
            docId: 4,
            problemKind: 'function',
            config: {
                type: 'function',
                maxScore: 100,
                langs: ['secret'],
                template: { lang: 'secret', surface: [{ type: 'region', id: 'f1' }] },
            },
        },
        5: {
            ...fixture,
            docId: 5,
            problemKind: 'function',
            config: {
                type: 'function',
                maxScore: 100,
                langs: ['cc'],
                template: { lang: 'py', surface: [{ type: 'region', id: 'f2' }] },
            },
        },
    };
    delete contestDoc.langs;
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    const { langRange, workspaceProblems } = fake.response.body as any;
    assert.equal(langRange.vj, 'VJ');
    assert.equal(langRange.secret, 'Secret');
    assert.deepEqual(workspaceProblems[1].config.langs, ['cc', 'py']);
    assert.deepEqual(workspaceProblems[2].config.langs, ['vj']);
    assert.deepEqual(workspaceProblems[3].config.langs, ['secret']);
    assert.deepEqual(workspaceProblems[4].config.langs, ['secret']);
    assert.deepEqual(workspaceProblems[5].config.langs, []);

    paperPids = [1];
    contestDoc.langs = ['py'];
    problemsByPid = { 1: { ...fixture, docId: 1, config: { type: 'default', maxScore: 100, langs: ['cc'] } } };
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    const disjointBody = fake.response.body as any;
    assert.deepEqual(disjointBody.workspaceProblems[1].config.langs, []);
});

it('projects judgeMaxScore in SetPracticeRecordsHandler and practiceWorkspace so stale rawMax=100 does not under-scale awarded points', async () => {
    paperPoints = { 1: { rawMax: 100, points: 20 } };
    recordRow = { _id: new ObjectId(), pid: 1, lang: 'cc', status: 1, score: 20, judgeMaxScore: 20, judgeAt: new Date(), time: 15, memory: 2048 };
    aggregateRow = { _id: 1, submits: 1, lastStatus: 1, lastScore: 20, lastJudgeMaxScore: 20 };

    await SetPracticeRecordsHandler.prototype.get.call(fake, {}, tid, 'fixed', 1);
    assert.equal(lastFindOptions?.projection?.judgeMaxScore, 1);
    const listed = (fake.response.body as any).rdocs[0];
    assert.equal(listed.score, 20);
    assert.equal('judgeMaxScore' in listed, false);

    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    assert.ok(lastAggregatePipeline?.[2]?.$group?.lastJudgeMaxScore);
    const { workspace } = fake.response.body as any;
    assert.equal(workspace.groups[0].items[0].lastScore, 20);
});
