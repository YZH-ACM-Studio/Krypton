import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { readLegacyWorkspaceEdition, startLegacyClock } from '../src/lib/legacy-paper-start';

const domainId = 'school';
const tid = new ObjectId();
const Module = require('module');
const originalLoad = Module._load;
const contestPath = require.resolve('../src/model/contest.ts');
const startPath = require.resolve('../src/lib/legacy-paper-start.ts');
let stored: Tdoc;
let statuses: Record<string, unknown>[];
let afterIssue: () => Promise<void>;

function issued(pids: number[]) {
    return { startAt: new Date(), issuedPaperPids: pids, issuedStatements: Object.fromEntries(pids.map((pid) => [pid, String(pid)])) };
}
const document = {
    TYPE_CONTEST: 30,
    get: async () => stored,
    async set(_domain: string, _type: number, _id: ObjectId, patch: Partial<Tdoc>) {
        stored = { ...stored, ...patch };
        return stored;
    },
    collStatus: {
        async findOne(filter: { uid: number; startAt: Date }) {
            return statuses.find((row) => row.uid === filter.uid && row.startAt === filter.startAt);
        },
        find(filter: { domainId: string; docType: number; docId: ObjectId; $or: Record<string, unknown>[] }) {
            assert.equal(filter.domainId, domainId);
            assert.equal(filter.docType, 30);
            assert.equal(filter.docId, tid);
            return { toArray: async () => statuses.filter((row) => filter.$or.some((condition) => Object.keys(condition).some(
                (key) => key === 'journal.0' ? Array.isArray(row.journal) && row.journal.length : Object.hasOwn(row, key),
            ))) };
        },
        async updateOne(_filter: unknown, update: { $set: object }) {
            await afterIssue();
            statuses.push({ ...update.$set });
            return { matchedCount: 1 };
        },
    },
};
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === startPath) {
        if (request === '../model/document') return document;
        if (request === './issued-paper') {
            return {
                captureIssuedStatements: async (_doc: Tdoc, pids: number[]) => issued(pids).issuedStatements,
            };
        }
    }
    if (request === '../service/db' || request === './db') {
        return { __esModule: true, default: { collection: () => ({ countDocuments: async () => 0 }) } };
    }
    if (request === '../service/bus' || request === './bus') {
        return { __esModule: true, default: { parallel: async () => {} }, parallelAllSettled: async () => {} };
    }
    if (parent?.filename === contestPath) {
        if (request === './document') return document;
        if (['./problem', './user', './record', './message', './oplog', './contest-team-status'].includes(request)) {
            return { __esModule: true, default: {} };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};
after(() => { Module._load = originalLoad; });
global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const contest = require(contestPath) as typeof import('../src/model/contest');

beforeEach(() => {
    stored = { domainId, docId: tid, rule: 'homework', pids: [1, 2] } as Tdoc;
    statuses = [];
    afterIssue = async () => {};
});

describe('legacy fixed paper edits', () => {
    it('reports a damaged legacy edition as a paper error when resuming', async () => {
        const startAt = new Date();
        statuses.push({ ...issued([1]), startAt, uid: 7 });
        await assert.rejects(readLegacyWorkspaceEdition(stored, 7, startAt), ValidationError);
        statuses = [{ ...issued([2, 1]), startAt, uid: 7 }];
        assert.deepEqual((await readLegacyWorkspaceEdition(stored, 7, startAt)).paperPids, [2, 1]);
    });
    it('guards a fixed homework even if an old document has leftover exam quotas', async () => {
        stored.examPaperQuotas = { single: 1 };
        statuses.push(issued([1, 2]));
        await assert.rejects(contest.edit(domainId, tid, { pids: [1] }), ValidationError);
    });
    ['exam', 'homework', 'oi'].forEach((rule) => {
        it(`blocks additions, removals and replacements after issue (${rule})`, async () => {
            stored.rule = rule;
            statuses.push(issued([1, 2]));
            for (const pids of [[1, 2, 3], [1], [2, 3]]) {
                await assert.rejects(contest.edit(domainId, tid, { pids }), ValidationError);
                assert.deepEqual(stored.pids, [1, 2]);
            }
        });
    });

    it('allows pre-issue edits, scoring, hint changes and reordering without changing the issued order', async () => {
        await contest.edit(domainId, tid, { pids: [1, 3] });
        const original = issued([1, 3]);
        statuses.push(original);
        await contest.edit(domainId, tid, { pids: [3, 1], score: { 1: 40, 3: 60 }, hintOverrides: { 1: 'off' } });
        assert.deepEqual(stored.pids, [3, 1]);
        assert.equal(stored.score[3], 60);
        assert.equal(stored.hintOverrides[1], 'off');
        assert.deepEqual(original.issuedPaperPids, [1, 3]);
    });

    it('permits restoring a previous list only when every issued paper matches it', async () => {
        statuses.push(issued([3, 1]), issued([1, 3]));
        await contest.edit(domainId, tid, { pids: [1, 3] });
        assert.deepEqual(stored.pids, [1, 3]);
        statuses.push(issued([1, 2]));
        await assert.rejects(contest.edit(domainId, tid, { pids: [1, 2] }), ValidationError);
        await assert.rejects(contest.edit(domainId, tid, { pids: [3, 1] }), ValidationError);
    });

    it('blocks changes to old personal exams without an edition, but allows an untimed visit', async () => {
        statuses.push({ startAt: new Date() });
        await contest.edit(domainId, tid, { pids: [1] });
        stored.rule = 'exam';
        await assert.rejects(contest.edit(domainId, tid, { pids: [1, 2] }), ValidationError);
    });

    it('protects old homework submissions and incomplete edition references', async () => {
        for (const status of [{ journal: [{ pid: 1 }] }, { issuedStatements: { 1: 'a' } }, { issuedPaperPids: [1] }]) {
            statuses = [status];
            await assert.rejects(contest.edit(domainId, tid, { pids: [1] }), ValidationError);
        }
    });

    it('rejects an outdated homework start after another request changed the list', async () => {
        const stale = stored;
        await contest.edit(domainId, tid, { pids: [1] });
        await assert.rejects(startLegacyClock(domainId, stale, 7, contest.setStatus), ValidationError);
        assert.equal(statuses.length, 0);
    });

    it('checks the original domain before using the refreshed document', async () => {
        await assert.rejects(startLegacyClock(domainId, { ...stored, domainId: 'other' }, 7, contest.setStatus), ValidationError);
        assert.equal(statuses.length, 0);
    });

    it('holds the paper list stable until the first issue finishes', async () => {
        let release!: () => void;
        const paused = new Promise<void>((resolve) => { release = resolve; });
        let started!: () => void;
        const writing = new Promise<void>((resolve) => { started = resolve; });
        afterIssue = async () => {
            started();
            await paused;
        };
        const start = startLegacyClock(domainId, stored, 7, contest.setStatus);
        await Promise.race([writing, start]);
        const edit = contest.edit(domainId, tid, { pids: [1, 3] });
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await start;
        await assert.rejects(edit, ValidationError);
        assert.deepEqual(stored.pids, [1, 2]);
        assert.deepEqual(statuses[0].issuedPaperPids, [1, 2]);
    });
});
