import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';

global.Hydro ||= { model: {} } as typeof global.Hydro;

const TYPE_PROBLEM = 10;
const TYPE_DISCUSSION_NODE = 20;
const TYPE_DISCUSSION = 21;
const TYPE_DISCUSSION_REPLY = 22;

interface RecordedCall {
    op: string;
    args: unknown[];
}

const calls: RecordedCall[] = [];
const historyDeletes: unknown[] = [];
const ensuredIndexes: Array<{ coll: unknown; specs: unknown[] }> = [];
let discussionDoc: { _id: ObjectId; docId: ObjectId } | null = null;
let discussionDocs: Array<{ _id: ObjectId; docId: ObjectId }> = [];
let replyDocs: Array<{ _id: ObjectId; docId?: ObjectId; reply?: Array<{ _id: ObjectId }> }> = [];

function makeCursor<T>(rows: T[]) {
    return {
        project() {
            return this;
        },
        map<U>(fn: (row: T) => U) {
            return makeCursor(rows.map(fn));
        },
        toArray: async () => rows,
    };
}

const documentStub = {
    TYPE_PROBLEM,
    TYPE_DISCUSSION_NODE,
    TYPE_DISCUSSION,
    TYPE_DISCUSSION_REPLY,
    coll: {
        updateMany: async (...args: unknown[]) => {
            calls.push({ op: 'coll.updateMany', args });
            return { modifiedCount: 0 };
        },
    },
    get: async (_domainId: string, docType: number, docId: ObjectId) => {
        calls.push({ op: 'get', args: [docType, docId] });
        if (docType === TYPE_DISCUSSION) return discussionDoc;
        return null;
    },
    getMulti: (_domainId: string, docType: number, query: Record<string, unknown>) => {
        calls.push({ op: 'getMulti', args: [docType, query] });
        if (docType === TYPE_DISCUSSION) return makeCursor(discussionDocs);
        if (docType === TYPE_DISCUSSION_REPLY) return makeCursor(replyDocs);
        return makeCursor([]);
    },
    deleteOne: async (domainId: string, docType: number, docId: ObjectId) => {
        calls.push({ op: 'deleteOne', args: [domainId, docType, docId] });
        return [];
    },
    deleteMulti: async (domainId: string, docType: number, query?: Record<string, unknown>) => {
        calls.push({ op: 'deleteMulti', args: [domainId, docType, query] });
        return { deletedCount: 0 };
    },
    deleteMultiStatus: async (domainId: string, docType: number, query?: Record<string, unknown>) => {
        calls.push({ op: 'deleteMultiStatus', args: [domainId, docType, query] });
        return { deletedCount: 0 };
    },
};

const historyCollStub = {
    deleteMany: async (filter: Record<string, unknown>) => {
        historyDeletes.push(filter);
        return { deletedCount: 0 };
    },
};

const Module = require('node:module');
const originalLoad = Module._load;
const discussionPath = require.resolve('../src/model/discussion.ts');
Module._load = function load(request: string, parent: NodeModule, main: boolean) {
    if (parent.filename === discussionPath) {
        if (request === '../context') return {};
        if (request === '../service/db') {
            return {
                __esModule: true,
                default: {
                    collection: () => historyCollStub,
                    ensureIndexes: async (coll: unknown, ...specs: unknown[]) => {
                        ensuredIndexes.push({ coll, specs });
                    },
                },
            };
        }
        if (request === '../service/bus') return { default: {} };
        if (request === '../utils') return { buildProjection: () => ({}) };
        if (request === './document') return documentStub;
        if (request === './contest' || request === './problem' || request === './training'
            || request === './problem-set-access' || request === './homework-access') return {};
        if (request === '../lib/container-visibility' || request === '../lib/set-problem-access') return {};
    }
    return originalLoad.call(this, request, parent, main);
};

let discussion: typeof import('../src/model/discussion');
try {
    delete require.cache[discussionPath];
    discussion = require(discussionPath);
} finally {
    Module._load = originalLoad;
}

const listeners = new Map<string, (...args: any[]) => Promise<unknown>>();
discussion.apply({
    on(event: string, listener: (...args: any[]) => Promise<unknown>) {
        listeners.set(event, listener);
    },
} as any);

beforeEach(() => {
    calls.length = 0;
    historyDeletes.length = 0;
    discussionDoc = null;
    discussionDocs = [];
    replyDocs = [];
});

describe('discussion deletion and lifecycle cleanup (ARCH-153)', () => {
    it('ensures { domainId: 1, docId: 1, time: -1 } index on discussion.history in apply()', () => {
        assert.equal(ensuredIndexes.length, 1);
        assert.equal(ensuredIndexes[0].coll, historyCollStub);
        assert.deepEqual((ensuredIndexes[0].specs[0] as { key: unknown }).key, { domainId: 1, docId: 1, time: -1 });
    });

    it('deletes discussion, replies, tail reply history, and reply statuses without duplicate TYPE_DISCUSSION deleteMultiStatus', async () => {
        const did = new ObjectId();
        const dr1 = new ObjectId();
        const dr2 = new ObjectId();
        const tail1 = new ObjectId();
        const tail2 = new ObjectId();
        discussionDoc = { _id: did, docId: did };
        replyDocs = [
            { _id: dr1, docId: dr1, reply: [{ _id: tail1 }, { _id: tail2 }] },
            { _id: dr2, docId: dr2 },
        ];

        await discussion.del('system', did);

        // Single deleteOne for TYPE_DISCUSSION (which already removes TYPE_DISCUSSION statuses), NO duplicate deleteMultiStatus for TYPE_DISCUSSION.
        assert.equal(calls.filter((c) => c.op === 'deleteOne' && c.args[1] === TYPE_DISCUSSION).length, 1);
        assert.equal(calls.filter((c) => c.op === 'deleteMultiStatus' && c.args[1] === TYPE_DISCUSSION).length, 0);

        // Reply statuses are cleaned up.
        const replyStatusDeletes = calls.filter((c) => c.op === 'deleteMultiStatus' && c.args[1] === TYPE_DISCUSSION_REPLY);
        assert.equal(replyStatusDeletes.length, 1);
        assert.deepEqual(replyStatusDeletes[0].args[2], { docId: { $in: [dr1, dr2] } });

        // History delete covers discussion + all replies + all tail replies!
        assert.equal(historyDeletes.length, 1);
        const filter = historyDeletes[0] as { domainId: string; docId: { $in: ObjectId[] } };
        assert.equal(filter.domainId, 'system');
        assert.deepEqual(
            filter.docId.$in.map((id) => id.toHexString()).sort(),
            [did, dr1, dr2, tail1, tail2].map((id) => id.toHexString()).sort(),
        );
    });

    it('guards against null ddoc in discussion.del without throwing', async () => {
        const did = new ObjectId();
        const dr1 = new ObjectId();
        discussionDoc = null;
        replyDocs = [{ _id: dr1, docId: dr1 }];

        await discussion.del('system', did);

        assert.equal(historyDeletes.length, 1);
        const filter = historyDeletes[0] as { domainId: string; docId: { $in: ObjectId[] } };
        assert.deepEqual(
            filter.docId.$in.map((id) => id.toHexString()).sort(),
            [did, dr1].map((id) => id.toHexString()).sort(),
        );
    });

    it('cleans up discussion.history and reply statuses on problem/delete', async () => {
        const did = new ObjectId();
        const dr1 = new ObjectId();
        const tail1 = new ObjectId();
        discussionDocs = [{ _id: did, docId: did }];
        replyDocs = [{ _id: dr1, docId: dr1, reply: [{ _id: tail1 }] }];

        const onProblemDelete = listeners.get('problem/delete');
        assert.ok(onProblemDelete, 'problem/delete listener must be registered');
        await onProblemDelete('system', 1001);

        assert.equal(historyDeletes.length, 1);
        const filter = historyDeletes[0] as { domainId: string; docId: { $in: ObjectId[] } };
        assert.equal(filter.domainId, 'system');
        assert.deepEqual(
            filter.docId.$in.map((id) => id.toHexString()).sort(),
            [did, dr1, tail1].map((id) => id.toHexString()).sort(),
        );
        assert.equal(calls.filter((c) => c.op === 'deleteMultiStatus' && c.args[1] === TYPE_DISCUSSION_REPLY).length, 1);
    });

    it('cleans up discussions, replies, nodes, statuses, and discussion.history on domain/delete', async () => {
        const onDomainDelete = listeners.get('domain/delete');
        assert.ok(onDomainDelete, 'domain/delete listener must be registered');
        await onDomainDelete('doomed-domain');

        assert.deepEqual(historyDeletes, [{ domainId: 'doomed-domain' }]);
        const deletedDocTypes = calls.filter((c) => c.op === 'deleteMulti').map((c) => c.args[1]).sort();
        assert.deepEqual(deletedDocTypes, [TYPE_DISCUSSION_NODE, TYPE_DISCUSSION, TYPE_DISCUSSION_REPLY]);
        const deletedStatusTypes = calls.filter((c) => c.op === 'deleteMultiStatus').map((c) => c.args[1]).sort();
        assert.deepEqual(deletedStatusTypes, [TYPE_DISCUSSION, TYPE_DISCUSSION_REPLY]);
    });
});
