import { expect } from 'chai';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { resolve } from 'node:path';
import { STATUS } from '@hydrooj/common';
import {
    nextProblemReactionInc,
    parseProblemReactionInput,
    parseStoredProblemReactionChoice,
    parseStoredProblemReactions,
    problemReactionDecrementFilter,
    problemReactionStatusFilter,
} from '../src/lib/problem-reaction';
import { projectStudentPdict } from '../src/lib/student-pdict';

function readSrc(relative: string) {
    return readFileSync(resolve(__dirname, '..', relative), 'utf8');
}

const Module = require('node:module');
const problemPath = require.resolve('../src/model/problem.ts');
const originalLoad = Module._load;

interface StoredProblem {
    domainId: string;
    docType: number;
    docId: number;
    problemKind?: string;
    reactions?: Record<string, any>;
    content?: string;
    config?: string;
}

interface StoredStatus {
    domainId: string;
    docType: number;
    docId: number;
    uid: number;
    reaction?: unknown;
}

const problemStore = new Map<string, StoredProblem>();
const statusStore = new Map<string, StoredStatus>();
const getCalls: Array<{ domainId: string; docType: number; docId: number; projection: unknown }> = [];
let statusWriteCount = 0;
let problemWriteCount = 0;
let beforeCollUpdateHook: ((filter: any, update: any) => Promise<void> | void) | null = null;
let beforeStatusCasHook: ((filter: any, update: any) => Promise<void> | void) | null = null;
let onRollbackUpdateHook: ((filter: any, update: any) => Promise<void> | void) | null = null;

function pKey(domainId: string, docId: number) {
    return `${domainId}:${docId}`;
}

function sKey(domainId: string, docId: number, uid: number) {
    return `${domainId}:${docId}:${uid}`;
}

function getNested(obj: any, path: string): unknown {
    return path.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function matchesDoc(doc: any, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((branch) => matchesDoc(doc, branch))) return false;
            continue;
        }
        const actual = getNested(doc, key);
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            if ('$exists' in expected) {
                const exists = actual !== undefined;
                if (exists !== expected.$exists) return false;
            }
            if ('$gte' in expected) {
                if (typeof actual !== 'number' || actual < expected.$gte) return false;
            }
            if ('$ne' in expected) {
                if (actual === expected.$ne) return false;
            }
            continue;
        }
        if (expected === null) {
            if (actual !== null && actual !== undefined) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

function applyInc(doc: any, inc: Record<string, number>) {
    for (const [key, delta] of Object.entries(inc)) {
        const parts = key.split('.');
        let cursor = doc;
        for (let i = 0; i < parts.length - 1; i += 1) {
            if (!cursor[parts[i]] || typeof cursor[parts[i]] !== 'object') cursor[parts[i]] = {};
            cursor = cursor[parts[i]];
        }
        const leaf = parts[parts.length - 1];
        cursor[leaf] = (cursor[leaf] || 0) + delta;
    }
}

const documentStub = {
    TYPE_PROBLEM: 10,
    async get(domainId: string, docType: number, docId: number, projection?: unknown) {
        getCalls.push({ domainId, docType, docId, projection });
        const doc = problemStore.get(pKey(domainId, docId));
        if (!doc) return null;
        if (Array.isArray(projection)) {
            const out: Record<string, any> = {};
            for (const field of projection) {
                if (field in doc) out[field] = structuredClone((doc as any)[field]);
            }
            return out;
        }
        return structuredClone(doc);
    },
    async setStatusIfCondition(
        domainId: string,
        docType: number,
        docId: number,
        uid: number,
        filter: Record<string, any>,
        args: Record<string, any>,
        returnDocument: 'before' | 'after' = 'after',
    ) {
        if (beforeStatusCasHook) await beforeStatusCasHook(filter, { $set: args });
        const key = sKey(domainId, docId, uid);
        const existing = statusStore.get(key);
        if (!existing) {
            statusWriteCount += 1;
            const created: StoredStatus = { domainId, docType, docId, uid, ...args };
            statusStore.set(key, created);
            return returnDocument === 'before' ? null : structuredClone(created);
        }
        if (!matchesDoc(existing, filter)) return false;
        statusWriteCount += 1;
        const before = structuredClone(existing);
        Object.assign(existing, args);
        return returnDocument === 'before' ? before : structuredClone(existing);
    },
    collStatus: {
        async findOne(filter: Record<string, any>) {
            const existing = statusStore.get(sKey(filter.domainId, filter.docId, filter.uid));
            return existing ? structuredClone(existing) : null;
        },
        async findOneAndUpdate(filter: Record<string, any>, update: { $set?: Record<string, any> }) {
            if (onRollbackUpdateHook && filter.reaction !== undefined) {
                await onRollbackUpdateHook(filter, update);
            } else if (beforeStatusCasHook) {
                await beforeStatusCasHook(filter, update);
            }
            const key = sKey(filter.domainId, filter.docId, filter.uid);
            const existing = statusStore.get(key);
            if (!existing || !matchesDoc(existing, filter)) return null;
            statusWriteCount += 1;
            Object.assign(existing, update.$set || {});
            return structuredClone(existing);
        },
    },
    coll: {
        async findOne(filter: Record<string, any>) {
            const existing = problemStore.get(pKey(filter.domainId, filter.docId));
            if (!existing || !matchesDoc(existing, filter)) return null;
            return { _id: `${existing.domainId}:${existing.docId}` };
        },
        async findOneAndUpdate(filter: Record<string, any>, update: { $inc?: Record<string, number> }) {
            if (beforeCollUpdateHook) await beforeCollUpdateHook(filter, update);
            const key = pKey(filter.domainId, filter.docId);
            const existing = problemStore.get(key);
            if (!existing || !matchesDoc(existing, filter)) return null;
            problemWriteCount += 1;
            if (update.$inc) applyInc(existing, update.$inc);
            return { reactions: structuredClone(existing.reactions) };
        },
    },
};

const noopStub = new Proxy({}, { get: () => () => undefined });

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === problemPath) {
        if (request === './document') return documentStub;
        if (request === './builtin') return { PERM: {}, PRIV: {}, STATUS, STATUS_TEXTS: {} };
        if (request === '../context') return { Context: class {}, Service: class {} };
        if (request === '../error') return originalLoad.call(this, request, parent, isMain);
        if (request === '../lib/problem-reaction') return originalLoad.call(this, request, parent, isMain);
        if (request === './problem-access') {
            return {
                ...noopStub,
                openProblemSchoolBankViewScope: () => undefined,
                stripSelfCheckFieldsFromProjection: (p: unknown) => p,
                stripSelfCheckFields: () => undefined,
            };
        }
        if (request === './domain') return { __esModule: true, default: { get: async (id: string) => ({ _id: id }) } };
        if (request === '../service/db') return { __esModule: true, default: { collection: () => noopStub } };
        if (request === '../service/bus') return { __esModule: true, default: noopStub, parallelAllSettled: async () => [] };
        if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
        if (request.startsWith('.')) return { __esModule: true, default: noopStub, ...noopStub };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let ProblemModel: typeof import('../src/model/problem').default;
try {
    (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
    (global as any).Hydro.ui ||= {};
    delete require.cache[problemPath];
    ProblemModel = require(problemPath).default;
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    problemStore.clear();
    statusStore.clear();
    getCalls.length = 0;
    statusWriteCount = 0;
    problemWriteCount = 0;
    beforeCollUpdateHook = null;
    beforeStatusCasHook = null;
    onRollbackUpdateHook = null;
});

describe('programming problem reactions', () => {
    it('parses exclusive choices and treats missing counts as zero', () => {
        expect(parseProblemReactionInput('up')).to.equal('up');
        expect(parseProblemReactionInput('none')).to.equal(null);
        expect(parseProblemReactionInput('')).to.equal(null);
        expect(() => parseProblemReactionInput('star')).to.throw(/up, down, what/);
        expect(parseStoredProblemReactions(undefined)).to.deep.equal({ up: 0, down: 0, what: 0 });
        expect(parseStoredProblemReactions({ up: 2, what: 1 })).to.deep.equal({ up: 2, down: 0, what: 1 });
        expect(() => parseStoredProblemReactions({ up: 1, funny: 1 })).to.throw(/unknown fields/);
        expect(() => parseStoredProblemReactions({ up: -1 })).to.throw(/non-negative/);
        expect(parseStoredProblemReactionChoice(null)).to.equal(null);
        expect(() => parseStoredProblemReactionChoice('star')).to.throw(/invalid/);
    });

    it('computes count deltas and non-negative decrement preconditions', () => {
        expect(nextProblemReactionInc(null, 'what')).to.deep.equal({ 'reactions.what': 1 });
        expect(nextProblemReactionInc('up', 'down')).to.deep.equal({ 'reactions.up': -1, 'reactions.down': 1 });
        expect(nextProblemReactionInc('what', null)).to.deep.equal({ 'reactions.what': -1 });
        expect(nextProblemReactionInc('up', 'up')).to.deep.equal({});

        expect(problemReactionDecrementFilter({ 'reactions.what': 1 })).to.deep.equal({});
        expect(problemReactionDecrementFilter({ 'reactions.up': -1, 'reactions.down': 1 })).to.deep.equal({
            'reactions.up': { $gte: 1 },
        });
        expect(problemReactionDecrementFilter({ 'reactions.what': -1 })).to.deep.equal({
            'reactions.what': { $gte: 1 },
        });
        expect(problemReactionStatusFilter('up')).to.deep.equal({ reaction: 'up' });
        expect(problemReactionStatusFilter(null)).to.deep.equal({
            $or: [{ reaction: { $exists: false } }, { reaction: null }, { reaction: '' }],
        });
    });

    it('keeps reactions on ordinary programming detail and strips contest/exam paths', () => {
        const model = readSrc('src/model/problem.ts');
        expect(model).to.include("ProblemModel.get(domainId, pid, ['docId', 'problemKind', 'reactions'], true)");
        expect(model).to.include('static async setReaction');
        expect(model).to.include('withProblemReactionGate');
        expect(model).to.include('problemReactionDecrementFilter');
        expect(model).to.include('rollbackProblemReactionStatus');
        expect(model).to.include('static PROJECTION_PUBLIC: Field[] = [');
        expect(model).to.include("effectiveProblemKind(pdoc) !== 'programming'");
        const handler = readSrc('src/handler/problem.ts');
        expect(handler).to.include("'managedAuthoring', 'reactions'");
        expect(handler).to.include('delete this.pdoc.reactions');
        expect(handler).to.include("effectiveProblemKind(this.pdoc) === 'programming'");
        expect(handler).to.include('async postReaction');
        expect(handler).to.include('PRIV.PRIV_USER_PROFILE');
        expect(handler).to.include('this.tdoc || this.virtualAttempt || this.args.tid');
        const problem = { docId: 5, config: { type: 'default' }, reactions: { up: 2 }, origStat: { nAccept: 3 } };
        const student = projectStudentPdict({ 5: problem })[5];
        expect(student).not.to.have.property('reactions');
        expect(student).not.to.have.property('origStat');
        expect(problem.reactions.up).to.equal(2);
    });

    it('projects only docId, problemKind, reactions with rawConfig=true and avoids unnecessary writes on no-op', async () => {
        problemStore.set(pKey('system', 10), {
            domainId: 'system',
            docType: 10,
            docId: 10,
            problemKind: 'programming',
            reactions: { up: 1, down: 0, what: 0 },
            content: 'huge statement',
            config: 'invalid: [yaml',
        });
        statusStore.set(sKey('system', 10, 7), {
            domainId: 'system',
            docType: 10,
            docId: 10,
            uid: 7,
            reaction: 'up',
        });

        const res = await ProblemModel.setReaction('system', 10, 7, 'up');
        expect(res).to.deep.equal({ reaction: 'up', reactions: { up: 1, down: 0, what: 0 } });
        expect(getCalls).to.have.lengthOf(1);
        expect(getCalls[0].projection).to.deep.equal(['docId', 'problemKind', 'reactions']);
        expect(statusWriteCount).to.equal(0);
        expect(problemWriteCount).to.equal(0);
    });

    it('fails fast on corrupt before.reaction BEFORE mutating document.status or counters', async () => {
        problemStore.set(pKey('system', 11), {
            domainId: 'system',
            docType: 10,
            docId: 11,
            problemKind: 'programming',
            reactions: { up: 2, down: 0, what: 0 },
        });
        statusStore.set(sKey('system', 11, 7), {
            domainId: 'system',
            docType: 10,
            docId: 11,
            uid: 7,
            reaction: 'corrupt-choice',
        });

        await assert.rejects(() => ProblemModel.setReaction('system', 11, 7, 'up'), /ValidationError|题目反应数据无效/);
        expect(statusWriteCount).to.equal(0);
        expect(problemWriteCount).to.equal(0);
        expect(statusStore.get(sKey('system', 11, 7))?.reaction).to.equal('corrupt-choice');
        expect(problemStore.get(pKey('system', 11))?.reactions).to.deep.equal({ up: 2, down: 0, what: 0 });
    });

    it('guards against negative reaction counters and rolls back document.status on underflow', async () => {
        problemStore.set(pKey('system', 12), {
            domainId: 'system',
            docType: 10,
            docId: 12,
            problemKind: 'programming',
            // Drifted counter: user status says 'up', but problem counter is 0.
            reactions: { up: 0, down: 0, what: 0 },
        });
        statusStore.set(sKey('system', 12, 7), {
            domainId: 'system',
            docType: 10,
            docId: 12,
            uid: 7,
            reaction: 'up',
        });

        await assert.rejects(() => ProblemModel.setReaction('system', 12, 7, 'down'), /ValidationError|题目反应数据无效/);
        // Problem counter must never become negative, and status must be rolled back to 'up'.
        expect(problemStore.get(pKey('system', 12))?.reactions).to.deep.equal({ up: 0, down: 0, what: 0 });
        expect(statusStore.get(sKey('system', 12, 7))?.reaction).to.equal('up');
        expect(problemWriteCount).to.equal(0);
    });

    it('rolls back document.status when document.coll update throws a DB error', async () => {
        problemStore.set(pKey('system', 13), {
            domainId: 'system',
            docType: 10,
            docId: 13,
            problemKind: 'programming',
            reactions: { up: 1, down: 0, what: 0 },
        });
        statusStore.set(sKey('system', 13, 7), {
            domainId: 'system',
            docType: 10,
            docId: 13,
            uid: 7,
            reaction: 'up',
        });

        const dbFailure = new Error('MongoNetworkError: write interrupted');
        beforeCollUpdateHook = () => {
            throw dbFailure;
        };

        await assert.rejects(
            () => ProblemModel.setReaction('system', 13, 7, 'what'),
            (err) => err === dbFailure,
        );
        expect(statusStore.get(sKey('system', 13, 7))?.reaction).to.equal('up');
        expect(problemStore.get(pKey('system', 13))?.reactions).to.deep.equal({ up: 1, down: 0, what: 0 });
    });

    it('rolls back initial null reaction to null on problem write failure and surfaces AggregateError if rollback fails', async () => {
        problemStore.set(pKey('system', 16), {
            domainId: 'system',
            docType: 10,
            docId: 16,
            problemKind: 'programming',
            reactions: { up: 0, down: 0, what: 0 },
        });
        const writeFailure = new Error('MongoNetworkError: primary stepdown');
        beforeCollUpdateHook = () => {
            throw writeFailure;
        };

        await assert.rejects(
            () => ProblemModel.setReaction('system', 16, 7, 'up'),
            (err) => err === writeFailure,
        );
        expect(statusStore.get(sKey('system', 16, 7))?.reaction).to.equal(null);

        const rollbackFailure = new Error('MongoNetworkError: rollback failed');
        onRollbackUpdateHook = () => {
            throw rollbackFailure;
        };
        await assert.rejects(
            () => ProblemModel.setReaction('system', 16, 7, 'up'),
            (err: any) => err instanceof AggregateError && err.errors.includes(writeFailure) && err.errors.includes(rollbackFailure),
        );
    });

    it('rejects cross-process status CAS conflict without touching problem counters', async () => {
        problemStore.set(pKey('system', 14), {
            domainId: 'system',
            docType: 10,
            docId: 14,
            problemKind: 'programming',
            reactions: { up: 1, down: 0, what: 0 },
        });
        statusStore.set(sKey('system', 14, 7), {
            domainId: 'system',
            docType: 10,
            docId: 14,
            uid: 7,
            reaction: 'up',
        });

        beforeStatusCasHook = () => {
            // Simulate concurrent process switching reaction before CAS runs.
            statusStore.get(sKey('system', 14, 7))!.reaction = 'down';
        };

        await assert.rejects(() => ProblemModel.setReaction('system', 14, 7, 'what'), /ValidationError|题目反应状态已变更/);
        expect(problemWriteCount).to.equal(0);
        expect(problemStore.get(pKey('system', 14))?.reactions).to.deep.equal({ up: 1, down: 0, what: 0 });
    });

    it('serializes concurrent mutations for the same (domainId, pid, uid)', async () => {
        problemStore.set(pKey('system', 15), {
            domainId: 'system',
            docType: 10,
            docId: 15,
            problemKind: 'programming',
            reactions: { up: 0, down: 0, what: 0 },
        });

        const order: string[] = [];
        let firstCall = true;
        beforeCollUpdateHook = async (_filter, update) => {
            if (firstCall) {
                firstCall = false;
                order.push('first-start');
                await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
                order.push('first-end');
            } else {
                order.push(`second:${Object.keys(update.$inc || {}).sort().join(',')}`);
            }
        };

        const [r1, r2] = await Promise.all([
            ProblemModel.setReaction('system', 15, 7, 'up'),
            ProblemModel.setReaction('system', 15, 7, 'down'),
        ]);

        expect(order).to.deep.equal(['first-start', 'first-end', 'second:reactions.down,reactions.up']);
        expect(r1).to.deep.equal({ reaction: 'up', reactions: { up: 1, down: 0, what: 0 } });
        expect(r2).to.deep.equal({ reaction: 'down', reactions: { up: 0, down: 1, what: 0 } });
        expect(statusStore.get(sKey('system', 15, 7))?.reaction).to.equal('down');
        expect(problemStore.get(pKey('system', 15))?.reactions).to.deep.equal({ up: 0, down: 1, what: 0 });
    });
});
