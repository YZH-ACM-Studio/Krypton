import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const tid = new ObjectId();
const Module = require('module'), original = Module._load;
const reads: string[] = [];
const fake = { domain: { _id: 'class' }, user: { _id: 7, uname: 'student' }, response: { body: null, template: '', redirect: '', addHeader() {} }, url: (name) => '/' + name };
const fixture = { domainId: 'class', docId: 1, title: '试题', problemKind: 'programming', content: '题面',
    config: { type: 'default', maxScore: 100 }, additional_file: [{ name: 'example.png' }] };
let current: typeof fixture | Omit<typeof fixture, 'problemKind'> = fixture;
Module._load = function (name, parent, ...args) {
    if (parent?.filename.endsWith('/handler/set-practice.ts')) {
        if (name === '../service/server') return { Handler: class {}, route: () => () => {}, query: () => () => {}, Types: {} };
        if (name === '../model/contest') return { get: async (domain) => { assert.equal(domain, 'class'); return {
            domainId: domain, docId: tid, title: '作业', rule: 'homework', content: '', beginAt: new Date(0), endAt: new Date(1000), pids: [1], score: { 1: 20 },
        }; } };
        if (name === '../lib/set-practice') return { requirePracticePaper: async (_h, _doc, pid) => {
            reads.push('gate'); if (pid !== undefined && pid !== 1) throw new Error('outside'); return { key: 'fixed', pids: [1] };
        } };
        if (name === '../model/record') return { coll: { aggregate: (pipeline) => {
            assert.deepEqual(pipeline[0].$match, { domainId: 'class', uid: 7, pid: { $in: [1] }, 'setPractice.tid': tid, 'setPractice.paperKey': 'fixed' });
            return { toArray: async () => [{ _id: 1, submits: 1, lastStatus: 1, lastScore: 100 }] };
        }, find: (filter) => {
            assert.deepEqual(filter, { domainId: 'class', uid: 7, pid: 1, 'setPractice.tid': tid, 'setPractice.paperKey': 'fixed' });
            const cursor = { sort: () => cursor, skip: () => cursor, limit: () => cursor,
                toArray: async () => [{ _id: new ObjectId(), pid: 1, lang: 'cc', status: 1, score: 100, judgeAt: new Date() }] };
            return cursor;
        } } };
        if (name === '../model/setting') return { langs: { cc: { display: 'C++' } } };
        if (name === '../model/system') return { get: () => 20 };
        if (name === '../lib/set-practice-submission') return {};
        if (name === '../model/problem') return { PROJECTION_CONTEST_DETAIL: [], getList: async () => { reads.push('list'); return { 1: fixture }; },
            get: async () => { reads.push('read'); return current; } };
        if (name === '../lib/problem-attachment') return { sendProblemAttachment: async (_h, path) => reads.push(path) };
        if (name === './paper') return { projectAndAbsolutizeStudentPdict: (_h, rows) => rows };
    }
    return original.call(this, name, parent, ...args);
};
const { SetPracticeFileHandler, SetPracticeHandler, SetPracticeRecordsHandler } = require('../src/handler/set-practice');
Module._load = original;
beforeEach(() => { reads.length = 0; current = fixture; });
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
