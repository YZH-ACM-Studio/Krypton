import { createRequire, type Module as NodeModule } from 'node:module';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { DEFAULT_RAPID_PASS_RULE, NO_NETWORK_WAIT } from '@hydrooj/common';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const Module = requireFromTest('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    _cache: Record<string, NodeModule | undefined>;
};

function matchesMongo(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        const parts = key.split('.');
        let actual: unknown = doc;
        for (const part of parts) {
            actual = actual && typeof actual === 'object' ? (actual as Record<string, unknown>)[part] : undefined;
        }
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops && Array.isArray(ops.$in)) {
                const hit = ops.$in.some((item) =>
                    item instanceof ObjectId && actual instanceof ObjectId ? item.equals(actual) : item === actual,
                );
                if (!hit) return false;
                continue;
            }
            if (expected instanceof ObjectId && actual instanceof ObjectId) {
                if (!expected.equals(actual)) return false;
                continue;
            }
            const sub = expected as Record<string, unknown>;
            if (!actual || typeof actual !== 'object' || !matchesMongo(actual as Record<string, unknown>, sub)) return false;
            continue;
        }
        if (expected instanceof ObjectId && actual instanceof ObjectId) {
            if (!expected.equals(actual)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function createInMemoryCollection<T extends Record<string, unknown>>(name: string) {
    const rows: T[] = [];
    return {
        collectionName: name,
        rows,
        async createIndex() { return 'idx'; },
        async findOne(filter: Record<string, unknown>) {
            return rows.find((row) => matchesMongo(row, filter)) ?? null;
        },
        find(filter: Record<string, unknown>) {
            const matched = rows.filter((row) => matchesMongo(row, filter));
            return {
                async toArray() {
                    return matched.map((row) => ({ ...row }));
                },
            };
        },
        async deleteOne(filter: Record<string, unknown>) {
            const idx = rows.findIndex((row) => matchesMongo(row, filter));
            if (idx < 0) return { deletedCount: 0 };
            rows.splice(idx, 1);
            return { deletedCount: 1 };
        },
        async deleteMany(filter: Record<string, unknown>) {
            let deletedCount = 0;
            for (let i = rows.length - 1; i >= 0; i--) {
                if (matchesMongo(rows[i], filter)) {
                    rows.splice(i, 1);
                    deletedCount += 1;
                }
            }
            return { deletedCount };
        },
    };
}

describe('P1 #70:T05-C-01 / #75:T05A-4 contest/del and domain/delete cascade cleanup', () => {
    const replaced: Array<{ resolved: string; prev: NodeModule | undefined }> = [];
    const collections = new Map<string, ReturnType<typeof createInMemoryCollection>>();
    const getCollection = (name: string) => {
        let coll = collections.get(name);
        if (!coll) {
            coll = createInMemoryCollection(name);
            collections.set(name, coll);
        }
        return coll;
    };

    const dbStub = {
        collection: getCollection,
        ensureIndexes: async () => undefined,
    };

    const stubModule = (relativePath: string, exportsObj: Record<string, unknown>) => {
        const resolved = requireFromTest.resolve(relativePath);
        replaced.push({ resolved, prev: requireFromTest.cache[resolved] });
        const entry = {
            id: resolved,
            filename: resolved,
            loaded: true,
            exports: exportsObj,
            children: [],
            paths: [],
        } as NodeModule;
        requireFromTest.cache[resolved] = entry;
        Module._cache[resolved] = entry;
    };

    const clearModule = (relativePath: string) => {
        const resolved = requireFromTest.resolve(relativePath);
        replaced.push({ resolved, prev: requireFromTest.cache[resolved] });
        delete requireFromTest.cache[resolved];
        delete Module._cache[resolved];
    };

    after(() => {
        for (const entry of replaced.reverse()) {
            if (entry.prev) {
                requireFromTest.cache[entry.resolved] = entry.prev;
                Module._cache[entry.resolved] = entry.prev;
            } else {
                delete requireFromTest.cache[entry.resolved];
                delete Module._cache[entry.resolved];
            }
        }
    });

    it('clears all 9 contest/exam-control/paper-draft/rapid-pass collections on contest/del and domain/delete without touching siblings', async () => {
        stubModule('../src/service/db.ts', { __esModule: true, default: dbStub });
        stubModule('../src/service/server.ts', {
            __esModule: true,
            Handler: class {},
            param: () => () => undefined,
            Types: { String: {}, ObjectId: {} },
        });
        stubModule('../src/model/contest.ts', { __esModule: true, RULES: {} });
        stubModule('../src/model/document.ts', { __esModule: true, TYPE_CONTEST: 30, TYPE_PROBLEM: 10 });
        stubModule('../src/model/problem.ts', { __esModule: true, default: {} });
        stubModule('../src/model/record.ts', { __esModule: true, default: {} });
        stubModule('../src/model/exam-readiness.ts', { __esModule: true, requireReady: async () => undefined });
        stubModule('../src/model/contest-team-gate.ts', { __esModule: true, withContestTeamReadBoundary: (_d: unknown, _t: unknown, fn: () => unknown) => fn() });
        stubModule('../src/model/vigil-supplement.ts', { __esModule: true, releaseSupplement: async () => undefined });
        stubModule('../src/lib/teach-access.ts', { __esModule: true, assertTeachCapability: async () => ({}) });
        stubModule('../src/lib/contest-edit-boundary.ts', { __esModule: true, withContestEditBoundary: (_d: unknown, _t: unknown, fn: () => unknown) => fn() });

        clearModule('../src/lib/issued-paper.ts');
        clearModule('../src/model/set-round.ts');
        clearModule('../src/model/exam-control.ts');
        clearModule('../src/model/paper-draft.ts');
        clearModule('../src/handler/teach-rapid-pass.ts');

        const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
        const ctx = {
            db: dbStub,
            Route() {},
            on(event: string, fn: (...args: unknown[]) => unknown) {
                const list = listeners.get(event) ?? [];
                list.push(fn);
                listeners.set(event, list);
            },
        };

        const setRoundMod = requireFromTest('../src/model/set-round.ts') as { apply: (c: unknown) => Promise<void> };
        const examControlMod = requireFromTest('../src/model/exam-control.ts') as { apply: (c: unknown) => Promise<void> };
        const paperDraftMod = requireFromTest('../src/model/paper-draft.ts') as { apply: (c: unknown) => Promise<void> };
        const rapidPassMod = requireFromTest('../src/handler/teach-rapid-pass.ts') as { apply: (c: unknown) => void };

        await setRoundMod.apply(ctx);
        await examControlMod.apply(ctx);
        await paperDraftMod.apply(ctx);
        rapidPassMod.apply(ctx);

        const DOMAIN_A = 'domain-a';
        const DOMAIN_B = 'domain-b';
        const tidDel = new ObjectId();
        const tidKeep = new ObjectId();
        const tidOtherDomain = new ObjectId();
        const roundDel = new ObjectId();
        const roundKeep = new ObjectId();
        const roundOtherDomain = new ObjectId();

        getCollection('contest.rounds').rows.push(
            { _id: roundDel, domainId: DOMAIN_A, tid: tidDel, participantKey: 'u:10', roundNo: 1 },
            { _id: roundKeep, domainId: DOMAIN_A, tid: tidKeep, participantKey: 'u:10', roundNo: 1 },
            { _id: roundOtherDomain, domainId: DOMAIN_B, tid: tidOtherDomain, participantKey: 'u:10', roundNo: 1 },
        );
        getCollection('contest.answers').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, roundId: roundDel, pid: 101 },
            { _id: new ObjectId(), domainId: DOMAIN_A, roundId: roundKeep, pid: 101 },
            { _id: new ObjectId(), domainId: DOMAIN_B, roundId: roundOtherDomain, pid: 101 },
        );
        getCollection('contest.answerOperations').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, roundId: roundDel, operationId: 'op-1' },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, roundId: roundKeep, operationId: 'op-2' },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, roundId: roundOtherDomain, operationId: 'op-3' },
        );
        getCollection('contest.midExamAppendBatches').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, batchId: 'b1' },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, batchId: 'b2' },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, batchId: 'b3' },
        );
        getCollection('contest.examControls').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, uid: 10, networkWait: { ...NO_NETWORK_WAIT } },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, uid: 10, networkWait: { ...NO_NETWORK_WAIT } },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, uid: 10, networkWait: { ...NO_NETWORK_WAIT } },
        );
        getCollection('contest.examControlOps').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, uid: 10, operationId: 'c-1' },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, uid: 10, operationId: 'c-2' },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, uid: 10, operationId: 'c-3' },
        );
        getCollection('contest.examFeedbackFacts').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, facts: {} },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, facts: {} },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, facts: {} },
        );
        getCollection('vigil.paper_draft').rows.push(
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidDel, pid: 101, uid: 10 },
            { _id: new ObjectId(), domainId: DOMAIN_A, tid: tidKeep, pid: 101, uid: 10 },
            { _id: new ObjectId(), domainId: DOMAIN_B, tid: tidOtherDomain, pid: 101, uid: 10 },
        );
        getCollection('contest.rapidPassPolicies').rows.push(
            { _id: { domainId: DOMAIN_A, tid: tidDel }, rule: DEFAULT_RAPID_PASS_RULE, revision: 1 },
            { _id: { domainId: DOMAIN_A, tid: tidKeep }, rule: DEFAULT_RAPID_PASS_RULE, revision: 1 },
            { _id: { domainId: DOMAIN_B, tid: tidOtherDomain }, rule: DEFAULT_RAPID_PASS_RULE, revision: 1 },
        );

        for (const fn of listeners.get('contest/del') ?? []) {
            await fn(DOMAIN_A, tidDel);
        }

        const expectedSurvivingAfterContestDel = [
            'contest.rounds',
            'contest.answers',
            'contest.answerOperations',
            'contest.midExamAppendBatches',
            'contest.examControls',
            'contest.examControlOps',
            'contest.examFeedbackFacts',
            'vigil.paper_draft',
            'contest.rapidPassPolicies',
        ];
        for (const name of expectedSurvivingAfterContestDel) {
            expect(getCollection(name).rows, `contest/del must leave sibling + other domain in ${name}`).to.have.length(2);
            expect(
                getCollection(name).rows.some((r) =>
                    (r.tid instanceof ObjectId && r.tid.equals(tidDel))
                    || (r.roundId instanceof ObjectId && r.roundId.equals(roundDel))
                    || (r._id && typeof r._id === 'object' && 'tid' in r._id && (r._id as { tid: ObjectId }).tid.equals(tidDel))),
                `contest/del must delete target contest rows in ${name}`,
            ).to.equal(false);
        }

        for (const fn of listeners.get('domain/delete') ?? []) {
            await fn(DOMAIN_A);
        }

        for (const name of expectedSurvivingAfterContestDel) {
            expect(getCollection(name).rows, `domain/delete must leave only domain-b in ${name}`).to.have.length(1);
            const remaining = getCollection(name).rows[0];
            const remainingDomain = (remaining.domainId as string | undefined) ?? (remaining._id as { domainId: string }).domainId;
            expect(remainingDomain).to.equal(DOMAIN_B);
        }
    });
});
