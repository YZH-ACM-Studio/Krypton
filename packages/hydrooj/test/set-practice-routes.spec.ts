import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const tid = new ObjectId();
const Module = require('module'), original = Module._load;
const reads: string[] = [];
const fake = { domain: { _id: 'class' }, response: { body: null, template: '', addHeader() {} }, url: (name) => '/' + name };
const fixture = { domainId: 'class', docId: 1, title: '试题', problemKind: 'programming', content: '题面',
    config: { type: 'default' }, additional_file: [{ name: 'example.png' }] };
Module._load = function (name, parent, ...args) {
    if (parent?.filename.endsWith('/handler/set-practice.ts')) {
        if (name === '../service/server') return { Handler: class {}, route: () => () => {}, query: () => () => {}, Types: {} };
        if (name === '../model/contest') return { get: async (domain) => { assert.equal(domain, 'class'); return { docId: tid, title: '作业' }; } };
        if (name === '../lib/set-practice') return { requirePracticePaper: async (_h, _doc, pid) => {
            reads.push('gate'); if (pid !== undefined && pid !== 1) throw new Error('outside'); return { key: 'fixed', pids: [1] };
        } };
        if (name === '../model/record' || name === '../model/setting' || name === '../lib/set-practice-submission') return {};
        if (name === '../model/problem') return { PROJECTION_CONTEST_DETAIL: [], getList: async () => { reads.push('list'); return { 1: fixture }; },
            get: async () => { reads.push('read'); return fixture; } };
        if (name === '../lib/problem-attachment') return { sendProblemAttachment: async (_h, path) => reads.push(path) };
        if (name === './paper') return { projectAndAbsolutizeStudentPdict: (_h, rows) => rows };
    }
    return original.call(this, name, parent, ...args);
};
const { SetPracticeFileHandler, SetPracticeHandler } = require('../src/handler/set-practice');
Module._load = original;
beforeEach(() => { reads.length = 0; });
it('limits the index to the scoring paper and rechecks membership for the statement and every attachment', async () => {
    await SetPracticeHandler.prototype.get.call(fake, {}, tid);
    assert.deepEqual(reads, ['gate', 'list']);
    assert.deepEqual((fake.response.body as any).practice.problems.map((p) => p.pid), [1]);
    reads.length = 0;
    await assert.rejects(SetPracticeHandler.prototype.get.call(fake, {}, tid, 2), /outside/);
    await assert.rejects(SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 2, 'example.png'), /outside/);
    assert.deepEqual(reads, ['gate', 'gate']);
    await SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 1, 'example.png');
    assert.equal(reads.at(-1), 'problem/class/1/additional_file/example.png');
    await assert.rejects(SetPracticeFileHandler.prototype.get.call(fake, {}, tid, 1, 'testdata.zip'));
    assert.equal(reads.at(-1), 'read');
});
