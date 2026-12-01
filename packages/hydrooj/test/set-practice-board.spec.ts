import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createDraftConfig, STATUS } from '@hydrooj/common';
import type { ScoreboardRow } from '../src/interface';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const tid = new ObjectId();
const first = new ObjectId();
const last = new ObjectId();
const fakeRecord = { coll: null };
const users = { getListForRender: async (_: string, ids: number[]) => Object.fromEntries(ids.map((uid) => [uid, { uname: `student${uid}` }])) };
const Module = require('module'); const load = Module._load;
Module._load = function (name, parent, ...args) {
    if (/\/lib\/set-practice(?:-board)?\.ts$/.test(parent?.filename ?? '')) {
        if (name === '../model/record') return fakeRecord;
        if (name === '../model/contest') return {};
        if (name === '../model/user') return users;
        if (name === '../model/set-round') {
 return { participantKey: String,
            scoringRoundPapers: async () => [{ _id: first, participantKey: '7', paperPids: [1, 2, 3] }],
            listRounds: async () => [first, last].map((_id) => ({ _id, paperPids: [1, 2, 3] })) };
}
        if (['./container-visibility', './course-exam-gate', './set-participation-access', './set-permissions'].includes(name)) return {};
    }
    return load.call(this, name, parent, ...args);
};
const { attachPracticeScores } = require('../src/lib/set-practice-board');
Module._load = load;

it('isolates the scoring paper and set, keeps official rank and total and distinguishes zero, pending and untouched', async () => {
    const mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    const client = await new MongoClient(mongo.getUri()).connect();
    try {
        fakeRecord.coll = client.db('practice').collection('record');
        const cfg = createDraftConfig('homework');
        const doc = { domainId: 'class', docId: tid, rule: 'homework', pids: [1, 2, 3], endAt: new Date(0),
            setConfig: { ...cfg, publication: 'published', settings: { ...cfg.settings, late: { enabled: false, practice: true } } } };
        const item = (uid: number, paperKey: string, pid: number, score: number, extra = {}) => ({ domainId: 'class', uid, pid, score,
            setPractice: { tid, paperKey }, status: STATUS.STATUS_WRONG_ANSWER, judgeAt: new Date(), ...extra });
        await fakeRecord.coll.insertMany([
            item(7, first.toHexString(), 1, 80), item(7, first.toHexString(), 1, 40), item(7, last.toHexString(), 1, 100),
            item(7, first.toHexString(), 1, 100, { setPractice: { tid: new ObjectId(), paperKey: first.toHexString() } }),
            item(7, first.toHexString(), 1, 100, { setPractice: null }), item(7, first.toHexString(), 1, 100, { scoreCancellation: {} }),
            item(7, first.toHexString(), 2, 0), item(8, 'fixed', 1, 100),
            item(8, 'fixed', 2, 0, { judgeAt: null, status: STATUS.STATUS_JUDGING }),
        ]);
        const rows: ScoreboardRow[] = [
            [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
                ...[1, 2, 3].map((raw) => ({ type: 'problem' as const, value: String(raw), raw }))],
            [{ type: 'rank', value: '1' }, { type: 'user', raw: 7, value: 'student7' }, { type: 'total_score', value: '60' },
                ...['60', '-', '-'].map((value) => ({ type: 'record' as const, value }))],
        ];
        const dict = { 7: { uname: 'student7' } };
        await attachPracticeScores(doc, rows, dict, { 1: {}, 2: { problemKind: 'function' }, 3: { config: { type: 'objective' } } }, new Map([[7, first]]));
        assert.deepEqual(rows[1].slice(3).map((cell) => cell.practice),
            [{ formal: 60, best: 80, pending: false }, { formal: null, best: 0, pending: false }, { formal: null, best: null, pending: false }]);
        assert.deepEqual([rows[1][0].value, rows[1][2].value], ['1', '60']);
        assert.equal(rows[2][1].practiceOnly, true); assert.equal(rows[2][1].formalSubmitted, false);
        assert.deepEqual([rows[2][0].value, rows[2][2].value, rows[2][3].practice.best, rows[2][4].practice.pending], ['', '', 100, true]);
        assert.equal(rows[0][5].practiceColumn, 'readonly');
        assert.equal(dict[8].uname, 'student8');
    } finally {
        await client.close();
        await mongo.stop();
    }
});

it('fails closed on corrupt problem YAML config strings in attachPracticeScores and canSubmitSetPractice', async () => {
    const { canSubmitSetPractice } = require('../src/lib/set-problem-fact');
    const { parsePracticeConfigObject } = require('../src/lib/problem-config');
    assert.equal(parsePracticeConfigObject({ config: 'type: [broken' }), null);
    assert.equal(canSubmitSetPractice('programming', null), false);
    assert.equal(canSubmitSetPractice('programming', { type: 'remote_judge' }), true);
    assert.equal(canSubmitSetPractice('programming', { type: 'unknown_custom' }), false);

    const mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    const client = await new MongoClient(mongo.getUri()).connect();
    try {
        fakeRecord.coll = client.db('practice_corrupt').collection('record');
        const cfg = createDraftConfig('homework');
        const doc = { domainId: 'class', docId: tid, rule: 'homework', pids: [1], endAt: new Date(0),
            setConfig: { ...cfg, publication: 'published', settings: { ...cfg.settings, late: { enabled: false, practice: true } } } };
        const rows: ScoreboardRow[] = [
            [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
                { type: 'problem' as const, value: '1', raw: 1 }],
            [{ type: 'rank', value: '1' }, { type: 'user', raw: 7, value: 'student7' }, { type: 'total_score', value: '0' },
                { type: 'record' as const, value: '0' }],
        ];
        await attachPracticeScores(doc, rows, { 7: { uname: 'student7' } }, { 1: { config: '::bad yaml' } }, new Map());
        assert.equal(rows[0][3].practiceColumn, 'readonly');
    } finally {
        await client.close();
        await mongo.stop();
    }
});
