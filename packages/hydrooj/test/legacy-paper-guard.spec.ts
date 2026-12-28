import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { STATUS } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { ContestNotAttendedError, ContestNotLiveError, ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { openLegacyPaperOnEntry, readLegacyWorkspaceEdition, startLegacyClock } from '../src/lib/legacy-paper-start';

const domainId = 'school';
const tid = new ObjectId();
const Module = require('module');
const originalLoad = Module._load;
const contestPath = require.resolve('../src/model/contest.ts');
const startPath = require.resolve('../src/lib/legacy-paper-start.ts');
const downloadPath = require.resolve('../src/handler/contest.ts');
type Row = Record<string, unknown>;
let stored: Tdoc;
let statuses: Row[];
let drafts: Row[];
let records: Row[];
let onCapture: () => void;
let afterIssue: () => Promise<void>;

function matches(row: Row, filter: Row): boolean {
    return Object.entries(filter).every(([field, condition]) => {
        if (field === '$or' || field === '$nor') {
            assert.ok(Array.isArray(condition));
            return condition.some((part) => matches(row, part)) === (field === '$or');
        }
        const value = field === 'journal.0' && Array.isArray(row.journal) ? row.journal[0] : row[field];
        if (condition == null) return value == null;
        if (typeof condition !== 'object' || condition instanceof Date || condition instanceof ObjectId) {
            return isDeepStrictEqual(value, condition);
        }
        return Object.entries(condition).every(([op, target]) => {
            if (op === '$exists') return (value !== undefined) === target;
            if (op === '$type' && target === 'date') return value instanceof Date;
            if (op === '$lt') return value instanceof Date && value < target;
            if (op === '$gte') return value instanceof Date && value >= target;
            if (op === '$in' || op === '$nin') {
                assert.ok(Array.isArray(target));
                return target.some((item) => isDeepStrictEqual(value, item)) === (op === '$in');
            }
            throw new Error(`Unexpected operator ${op}`);
        });
    });
}

function findFact(rows: Row[], filter: Row) {
    const fact = rows.find((row) => matches(row, filter));
    return fact ? { _id: new ObjectId(), uid: fact.uid } : null;
}

const scope = { domainId, docType: 30, docId: tid };

function issued(pids: number[]) {
    return { uid: 7, startAt: new Date(), issuedPaperPids: pids, issuedStatements: Object.fromEntries(pids.map((pid) => [pid, String(pid)])) };
}
const document = {
    TYPE_CONTEST: 30,
    get: async () => stored,
    async set(_domain: string, _type: number, _id: ObjectId, patch: Partial<Tdoc>) {
        stored = { ...stored, ...patch };
        return stored;
    },
    collStatus: {
        async findOne(filter: Row) {
            return statuses.find((row) => matches({ ...scope, ...row }, filter));
        },
        find(filter: { domainId: string; docType: number; docId: ObjectId; $or: Record<string, unknown>[] }) {
            assert.equal(filter.domainId, domainId);
            assert.equal(filter.docType, 30);
            assert.equal(filter.docId, tid);
            return { toArray: async () => statuses.filter((row) => matches({ ...scope, ...row }, filter)) };
        },
        async updateOne(filter: Row, update: { $set: object }) {
            const row = statuses.find((item) => item.uid === filter.uid);
            const existing = { ...scope, attend: 1, uid: 7, ...row };
            if (!matches(existing, filter)) return { matchedCount: 0 };
            await afterIssue();
            if (row) Object.assign(row, update.$set);
            else statuses.push({ ...existing, ...update.$set });
            return { matchedCount: 1 };
        },
    },
};
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === downloadPath) {
        if (request === '../model/storage') {
            return { getMeta: async () => ({ size: 10 }), signDownloadLink: async (target: string) => target };
        }
        if (request === '../model/oplog') return { log: async () => {} };
        if (request === '../service/server') {
            const decorator = () => () => {};
            return { Handler: class {}, param: decorator, post: decorator, Types: new Proxy({}, { get: () => () => ({}) }) };
        }
        if (request === '../context') return { Service: class {} };
        if (request.startsWith('../model/') && !['../model/contest', '../model/builtin'].includes(request)) return {};
        if (request.startsWith('../lib/') && !['../lib/legacy-paper-start', '../lib/set-publication'].includes(request)) return {};
    }
    if (parent?.filename === startPath) {
        if (request === '../model/document') return document;
        if (request === '../model/record') return { default: { coll: { findOne: async (query: Row) => findFact(records, query) } } };
        if (request === '../model/paper-draft') return { coll: { findOne: async (query: Row) => findFact(drafts, query) } };
        if (request === './issued-paper') {
            return {
                captureIssuedStatements: async (_doc: Tdoc, pids: number[]) => {
                    onCapture();
                    return issued(pids).issuedStatements;
                },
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
const { ContestFileDownloadHandler } = require(downloadPath) as typeof import('../src/handler/contest');

beforeEach(() => {
    stored = {
        domainId, docId: tid, rule: 'homework', pids: [1, 2],
        beginAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 60_000),
    } as Tdoc;
    statuses = [];
    records = [];
    drafts = [];
    onCapture = () => {};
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

    ['saved answer', 'pending record', 'detail', 'score'].forEach((evidence) => {
        function oldAttempt() {
            const status: Row = { uid: 7, attend: 1, journal: [] };
            statuses.push(status);
            if (evidence === 'saved answer') drafts.push({ domainId, tid, uid: 7, pid: 2, answers: { main: 'B' } });
            if (evidence === 'pending record') records.push({ domainId, contest: tid, uid: 7, pid: 2, status: STATUS.STATUS_WAITING });
            if (evidence === 'detail') status.detail = { 2: { pid: 2, score: 0 } };
            if (evidence === 'score') status.penaltyScore = 5;
        }

        it(`protects an untimed homework with only a ${evidence} and no journal`, async () => {
            oldAttempt();
            for (const pids of [[1], [1, 3], [2, 1]]) {
                await assert.rejects(contest.edit(domainId, tid, { pids }), ValidationError);
                assert.deepEqual(stored.pids, [1, 2]);
            }
        });

        it(`never binds today's statement to an old ${evidence} on a first visit`, async () => {
            oldAttempt();
            const start = await startLegacyClock(domainId, stored, 7, contest.setStatus);
            assert.equal(statuses[0].startAt, start.startAt);
            assert.equal(statuses[0].issuedStatements, undefined);
            assert.equal(statuses[0].issuedPaperPids, undefined);
        });
    });

    it('allows an unstarted visit and excludes unrelated activity from an edit and first issue', async () => {
        const record = { domainId, contest: tid, uid: 7, pid: 2, status: STATUS.STATUS_WAITING };
        for (const patch of [
            { domainId: 'other' }, { contest: new ObjectId() }, { pid: 99 }, { input: '1' }, { setPractice: {} },
            { contestTeamId: new ObjectId() }, { virtualAttemptId: new ObjectId() }, { setRoundId: new ObjectId() },
            { setPracticePretest: {} }, { hackTarget: new ObjectId() }, { scoreCancellation: {} },
            { status: STATUS.STATUS_CANCELED }, { status: STATUS.STATUS_IGNORED },
        ]) records.push({ ...record, ...patch });
        const saved = { domainId, tid, uid: 7, pid: 2, answers: { main: 'A' } };
        drafts.push({ ...saved, domainId: 'other' }, { ...saved, tid: new ObjectId() }, { ...saved, pid: 99 },
            { domainId, tid, uid: 7, pid: 2, code: 'unsent' });
        statuses.push({ uid: 8, attend: 1, startAt: new Date(), detail: {}, score: 0, penaltyScore: 0 });
        await contest.edit(domainId, tid, { pids: [2, 1] });
        await startLegacyClock(domainId, stored, 7, contest.setStatus);
        assert.deepEqual(statuses[1].issuedPaperPids, [2, 1]);
    });

    it('keeps reordering available when all saved answers and submissions belong to frozen editions', async () => {
        statuses.push(issued([1, 2]));
        records.push({ domainId, contest: tid, uid: 7, pid: 2, status: STATUS.STATUS_ACCEPTED });
        drafts.push({ domainId, tid, uid: 7, pid: 1, answers: { main: 'A' } });
        await contest.edit(domainId, tid, { pids: [2, 1] });
        assert.deepEqual(statuses[0].issuedPaperPids, [1, 2]);
        drafts.push({ domainId, tid, uid: 8, pid: 1, answers: { main: 'A' } });
        statuses.push({ uid: 8, attend: 1 });
        await assert.rejects(contest.edit(domainId, tid, { pids: [1, 2] }), ValidationError);
    });

    it('keeps all personal starts inside a rescheduled window, including drawn exams', async () => {
        const first = new Date(Date.now() - 20_000);
        const last = new Date(Date.now() - 10_000);
        statuses.push({ ...issued([1, 2]), startAt: first }, { ...issued([1, 2]), uid: 8, startAt: last });
        await assert.rejects(contest.edit(domainId, tid, { beginAt: new Date(+first + 1) }), ValidationError);
        await assert.rejects(contest.edit(domainId, tid, { endAt: last }), ValidationError);
        await contest.edit(domainId, tid, { beginAt: first, endAt: new Date(+last + 1) });
        assert.equal(stored.beginAt, first);
        stored.rule = 'exam';
        stored.examPaperQuotas = { single: 1 };
        await assert.rejects(contest.edit(domainId, tid, { endAt: last }), ValidationError);
    });

    it('distinguishes an untimed visit from a personal timer when adjusting the schedule', async () => {
        const startAt = new Date(Date.now() - 5000);
        statuses.push({ uid: 7, startAt });
        await contest.edit(domainId, tid, { beginAt: new Date(+startAt + 1) });
        stored.duration = 1;
        stored.beginAt = new Date(+startAt - 1);
        await assert.rejects(contest.edit(domainId, tid, { beginAt: new Date(+startAt + 1) }), ValidationError);
    });

    it('checks the current schedule before capture after a stale page was loaded', async () => {
        const stale = stored;
        await contest.edit(domainId, tid, { beginAt: new Date(Date.now() + 1000) });
        let captures = 0;
        onCapture = () => { captures++; };
        await assert.rejects(startLegacyClock(domainId, stale, 7, contest.setStatus), ContestNotLiveError);
        assert.equal(captures, 0);
        assert.deepEqual(statuses, []);
    });

    it('refuses to issue if capturing statements reaches the deadline', async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: +stored.endAt - 1 });
        onCapture = () => t.mock.timers.tick(1);
        await assert.rejects(startLegacyClock(domainId, stored, 7, contest.setStatus), ContestNotLiveError);
        assert.deepEqual(statuses, []);
    });

    it('checks the live window again if the first entry stalls while reading the contest', async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: +stored.endAt - 1 });
        t.mock.method(document, 'get', async () => {
            t.mock.timers.tick(1);
            return stored;
        });
        let captures = 0;
        onCapture = () => { captures++; };
        const status = { attend: 1 };
        await assert.rejects(openLegacyPaperOnEntry(domainId, stored, status, 7, contest), ContestNotLiveError);
        assert.deepEqual(status, { attend: 1 });
        assert.equal(captures, 0);
        assert.deepEqual(statuses, []);
    });

    it('serializes schedule edits with a first issue already writing its status', async () => {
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
        const edit = contest.edit(domainId, tid, { beginAt: new Date(Date.now() + 5000) });
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await start;
        await assert.rejects(edit, ValidationError);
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

describe('legacy private file downloads', () => {
    async function download(attend: number, admin = false) {
        const handler = Object.assign(Object.create(ContestFileDownloadHandler.prototype), {
            domain: { _id: domainId },
            tdoc: { ...stored, privateFiles: [{ name: 'guide.pdf' }] },
            tsdoc: { attend },
            user: { _id: 7, own: () => false, hasPriv: () => admin, hasPerm: () => false },
            checkPerm() {},
            response: { addHeader() {}, redirect: '' },
        });
        await handler.get('other', tid, 'guide.pdf', false, 'private');
        assert.equal(handler.response.redirect, `contest/${domainId}/${tid}/private/guide.pdf`);
    }

    it('keeps post-contest downloads readable without starting an unopened paper', async () => {
        stored.endAt = new Date(Date.now() - 1);
        await download(1);
        assert.deepEqual(statuses, []);
        await assert.rejects(download(0), ContestNotAttendedError);
    });

    it('keeps an administrator preview read-only and opens a live student paper', async () => {
        await download(1, true);
        assert.deepEqual(statuses, []);
        await download(1);
        assert.deepEqual(statuses[0].issuedPaperPids, stored.pids);
    });
});
