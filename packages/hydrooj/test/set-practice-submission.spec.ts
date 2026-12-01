import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, STATUS } from '@hydrooj/common';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const Module = require('module'); const load = Module._load;
const tid = new ObjectId(); const region = 'r_abcdefghijkl';
const handler: any = { domain: { _id: 'class' }, user: { _id: 7 }, limitRate: async () => {} };
let cfg: any, rdoc: any, selected: string, judgeCount: number, failQueue: boolean, allowed: boolean;
const emptyCounter: Pick<Collection, 'updateOne'> = { updateOne: async () => ({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null }) };
const documents = { TYPE_PROBLEM: 10, coll: emptyCounter };
const domain = { collUser: emptyCounter };
const mock = {
    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
    coll: { findOne: async (key) => rdoc?.setPractice.operationId === key['setPractice.operationId'] ? rdoc : null, updateOne: async () => { rdoc.setPractice.queued = true; } },
    get: async () => rdoc, submissionPriority: async () => 0,
    add: async (domainId, pid, uid, lang, code, immediate, options) => {
        if (options.type === 'pretest') {
            assert.equal(immediate, true);
            assert.deepEqual(Object.keys(options).sort(), ['input', 'setPracticePretest', 'type']);
            rdoc = { domainId, pid, uid, code, lang, ...options, _id: new ObjectId(), contest: mock.RECORD_PRETEST };
            return rdoc._id;
        }
        assert.equal(immediate, false);
        assert.deepEqual(Object.keys(options).sort(), ['setPractice', 'type']);
        assert.equal(rdoc, null);
        rdoc = { domainId, pid, uid, code, lang, ...options, _id: new ObjectId(), status: STATUS.STATUS_WAITING, judgeAt: null, score: 0 };
        return rdoc._id;
    },
    judge: async () => { if (failQueue) throw new Error('queue unavailable'); judgeCount++; },
};
const settingLangs: Record<string, any> = { cpp: {}, disabled: { disabled: true } };
Module._load = function (name, parent, ...args) {
    if (parent?.filename.endsWith('/lib/set-practice-submission.ts')) {
        if (name === '../model/record') return mock;
        if (name === '../model/document') return documents;
        if (name === '../model/domain') return domain;
        if (name === '../model/user') return { deleteUserCache() {} };
        if (name === '../model/system') return { get: () => 128 * 1024 };
        if (name === '../model/setting') return { langs: settingLangs };
        if (name === '../model/contest') return { get: async () => cfg };
        if (name === '../model/task') return { coll: { findOne: async () => null } };
        if (name === './set-practice') {
 return { requirePracticePaper: async () => {
            if (!allowed) throw new Error('closed'); return { key: selected, pids: [1] };
        } };
}
    }
    return load.call(this, name, parent, ...args);
};
const { acceptPractice, acceptPracticePretest, requirePracticePretest, recordPracticeResult } = require('../src/lib/set-practice-submission');
Module._load = load;
beforeEach(() => {
    const config = createDraftConfig('homework');
    cfg = { docId: tid, domainId: 'class', endAt: new Date(0), setConfig: { ...config, publication: 'published' } };
    handler.domain = { _id: 'class' };
    for (const key of Object.keys(settingLangs)) delete settingLangs[key];
    settingLangs.cpp = {};
    settingLangs.disabled = { disabled: true };
    rdoc = null;
    selected = 'fixed';
    judgeCount = 0;
    failQueue = false;
    allowed = true;
});
const request = (kind: string, mode?: string, change = {}) => {
    const structured = kind === 'function' || kind === 'program_fill';
    const code = structured ? JSON.stringify({ [region]: 'x' }) : 'int main() {}';
    return acceptPractice(handler, tid, 1, { code, lang: 'cpp', operationId: '12345678-abcd-1234', paperKey: 'fixed', ...change },
        async () => ({ doc: { problemKind: kind, config: { type: structured ? kind : 'default', mode, template: { lang: 'cpp', regions: [{ id: region }] } } } }));
};
describe('practice submissions', () => {
    it('runs the supplied samples in order under an owner-only, unscored pretest record', async () => {
        const run = (key = 'fixed', type = 'default') => acceptPracticePretest(handler, tid, 1, key,
            { pretest: true, input: ['3', '-4'], code: 'int main() {}', lang: 'cpp' }, async () => ({ doc: { config: { type } } }));
        await assert.rejects(run('previous')); await assert.rejects(run('fixed', 'objective'));
        assert.equal(rdoc, null);
        assert.equal(await run(), rdoc._id);
        assert.deepEqual(rdoc.input, ['3', '-4']);
        assert.equal(rdoc.setPractice, undefined);
        assert.deepEqual(rdoc.setPracticePretest, { tid, paperKey: 'fixed', kind: 'programming' });
        await requirePracticePretest(handler, rdoc);
        await assert.rejects(requirePracticePretest({ ...handler, user: { _id: 8 } }, rdoc));
        selected = 'next';
        await assert.rejects(requirePracticePretest(handler, rdoc));
        selected = 'fixed';
        cfg.setConfig.settings.experience = { ...cfg.setConfig.settings.experience, allowSelfTest: false };
        await assert.rejects(requirePracticePretest(handler, rdoc));
        await assert.rejects(run());
    });
    ([['programming', '', 'cpp'], ['function', '', 'cpp'], ['program_fill', 'compile', 'cpp'], ['program_fill', 'text', '_']] as const).forEach(([kind, mode, language]) => {
        it(`sends ${kind} ${mode} to the ordinary judge once under concurrent identical requests`, async () => {
            const [a, b] = await Promise.all([request(kind, mode), request(kind, mode)]);
            assert.equal(a.rid, b.rid);
            assert.equal(rdoc.lang, language);
            assert.equal(judgeCount, 1);
            assert.equal(rdoc.contest, undefined);
            assert.equal(rdoc.setPractice.paperKey, 'fixed');
            assert.equal(a.score, null);
        });
    });
    it('rejects all input for read-only problem kinds, a replaced paper and a changed request identity', async () => {
        for (const kind of ['single', 'multi', 'true_false', 'blank', 'subjective']) await assert.rejects(request(kind));
        assert.equal(rdoc, null);
        selected = 'new';
        await assert.rejects(request('programming'));
        assert.equal(rdoc, null);
        selected = 'fixed';
        await request('programming');
        await assert.rejects(request('programming', '', { code: 'different' }));
        assert.equal(judgeCount, 1);
    });
    it('rejects legacy read-only judge configurations before recording a submission', async () => {
        for (const type of ['objective', 'subjective', 'submit_answer']) {
            await assert.rejects(acceptPractice(handler, tid, 1, { code: 'x', lang: 'cpp', operationId: '12345678-abcd-1234', paperKey: 'fixed' },
                async () => ({ doc: { config: { type } } })), { params: ['pid', null, '该题在补题模式下只读。'] });
        }
        assert.equal(rdoc, null);
        assert.equal(judgeCount, 0);
    });
    it('finishes an accepted enqueue after closure without reopening submission or verdict access', async () => {
        failQueue = true;
        await assert.rejects(request('programming'), /queue unavailable/);
        const rid = rdoc._id;
        allowed = false;
        failQueue = false;
        for (const change of [{ code: 'changed' }, { lang: 'other' }, { paperKey: 'other' }, { operationId: 'different-attempt-123' }]) {
            await assert.rejects(request('programming', '', change));
        }
        assert.equal(judgeCount, 0);
        await assert.rejects(request('programming'), /closed/);
        assert.equal(rdoc._id, rid);
        assert.equal(rdoc.setPractice.queued, true);
        assert.equal(judgeCount, 1);
        await assert.rejects(request('programming'), /closed/);
        assert.equal(judgeCount, 1);
    });
    it('retries a failed queue write with the original record', async () => {
        failQueue = true;
        await assert.rejects(request('programming'), /queue unavailable/);
        const rid = rdoc._id;
        failQueue = false;
        assert.equal((await request('programming')).rid, rid.toHexString());
        assert.equal(judgeCount, 1);
    });
    it('counts a failed enqueue and concurrent retries exactly once in both Mongo counters', async () => {
        const mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        const client = await new MongoClient(mongo.getUri()).connect();
        try {
            const db = client.db('practice');
            documents.coll = db.collection('problem');
            domain.collUser = db.collection('member');
            await db.collection('problem').insertOne({ domainId: 'class', docType: 10, docId: 1, nSubmit: 9 });
            failQueue = true;
            await assert.rejects(request('programming'), /queue unavailable/);
            failQueue = false; await Promise.all([request('programming'), request('programming')]);
            const problem = await db.collection('problem').findOne({});
            const member = await db.collection('member').findOne({});
            assert.equal(problem.nSubmit, 10);
            assert.equal(member.nSubmit, 1);
            assert.equal(judgeCount, 1);
            assert.equal(problem.pendingPracticeSubmits, undefined); assert.equal(member.pendingPracticeSubmits, undefined);
        } finally {
            documents.coll = emptyCounter; domain.collUser = documents.coll;
            await client.close(); await mongo.stop();
        }
    });
    it('returns the owner verdict and score independently from withheld details', async () => {
        await request('programming');
        cfg.setConfig.settings.feedback.code = { when: 'after_deadline', reveal: 'verdict', afterDeadline: 'same' };
        Object.assign(rdoc, { status: STATUS.STATUS_WRONG_ANSWER, score: 0, judgeAt: new Date(), testCases: [{ id: 1, subtaskId: 2, score: 0, status: 2, message: 'private' }] });
        const result = await recordPracticeResult(handler, rdoc);
        assert.equal(result.score, 0);
        assert.equal(result.status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(result.cases, undefined);
        cfg.setConfig.settings.feedback.code.reveal = 'full';
        assert.deepEqual((await recordPracticeResult(handler, rdoc)).cases, [{ id: 1, subtaskId: 2, score: 0, status: 2 }]);
        await assert.rejects(recordPracticeResult({ ...handler, user: { _id: 8 } }, rdoc));
        selected = 'another'; await assert.rejects(recordPracticeResult(handler, rdoc));
        allowed = false; await assert.rejects(recordPracticeResult(handler, rdoc));
    });
    it('enforces lang ranges, remote/hidden gates, plain-object bodies, pretest bounds, and fail-closed config', async () => {
        Object.assign(settingLangs, {
            'cpp.c17': {},
            py: {},
            remoteOnly: { remote: true },
            hiddenLang: { hidden: true },
            aliased: { validAs: { cpp: true } },
            vj: {},
        });
        for (const badBody of [null, [], 'str', 42]) {
            await assert.rejects(acceptPractice(handler, tid, 1, badBody, async () => ({ doc: { config: { type: 'default' } } })));
            await assert.rejects(acceptPracticePretest(handler, tid, 1, 'fixed', badBody, async () => ({ doc: { config: { type: 'default' } } })));
        }
        await assert.rejects(acceptPracticePretest(handler, tid, 1, 'fixed', {
            pretest: true, code: 'int main(){}', lang: 'cpp', input: Array.from({ length: 17 }, () => '1'),
        }, async () => ({ doc: { config: { type: 'default' } } })));
        await assert.rejects(acceptPracticePretest(handler, tid, 1, 'fixed', {
            pretest: true, code: 'int main(){}', lang: 'cpp', input: ['x'.repeat(64 * 1024 + 1)],
        }, async () => ({ doc: { config: { type: 'default' } } })));
        await assert.rejects(acceptPracticePretest(handler, tid, 1, 'fixed', {
            pretest: true, code: 'int main(){}', lang: 'cpp', input: Array.from({ length: 5 }, () => 'x'.repeat(60 * 1024)),
        }, async () => ({ doc: { config: { type: 'default' } } })));

        cfg.langs = ['cpp'];
        handler.domain = { _id: 'class', langs: 'cpp, aliased' };
        await assert.rejects(request('programming', '', { lang: 'py' }));
        await assert.rejects(request('programming', '', { lang: 'remoteOnly' }));
        await assert.rejects(request('programming', '', { lang: 'hiddenLang' }));
        assert.ok((await request('programming', '', { lang: 'cpp.c17', operationId: 'op-prefix-12345678' })).rid);
        rdoc = null;
        assert.ok((await request('programming', '', { lang: 'aliased', operationId: 'op-alias-12345678' })).rid);
        rdoc = null;

        cfg.langs = ['vj'];
        handler.domain = { _id: 'class' };
        await assert.rejects(acceptPractice(handler, tid, 1, {
            code: 'int main(){}', lang: 'vj', operationId: 'op-remote-bad-1234', paperKey: 'fixed',
        }, async () => ({ doc: { config: { type: 'remote_judge', subType: 'other' } } })));

        for (const badCfg of [null, []]) {
            await assert.rejects(acceptPractice(handler, tid, 1, {
                code: 'int main(){}', lang: 'vj', operationId: 'op-corrupt-123456', paperKey: 'fixed',
            }, async () => ({ doc: { problemKind: 'programming', config: badCfg as any } })));
            await assert.rejects(acceptPracticePretest(handler, tid, 1, 'fixed', {
                pretest: true, code: 'int main(){}', lang: 'vj', input: ['1'],
            }, async () => ({ doc: { problemKind: 'programming', config: badCfg as any } })));
        }
    });
});
