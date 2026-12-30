import { after, before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

const TYPE_CONTEST = 30;

interface LoadedVigilguardModule {
    mod: typeof import('../index');
    pushExamCalls: any[];
    deleteExamCalls: string[];
}

function loadVigilguardModule(mongoDb: Db): LoadedVigilguardModule {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const domainColl = mongoDb.collection('domain');
    const documentColl = mongoDb.collection('document');
    const pushExamCalls: any[] = [];
    const deleteExamCalls: string[] = [];

    const stubDocumentModel = {
        TYPE_CONTEST,
        coll: documentColl,
        set: async (domainId: string, docType: number, docId: ObjectId, $set: Record<string, unknown>) => {
            await documentColl.updateOne({ domainId, docType, docId }, { $set });
        },
    };
    const stubDomainModel = {
        getMulti: (query: Record<string, unknown> = {}) => domainColl.find(query),
    };

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') {
            return {
                db: mongoDb,
                ObjectId,
            };
        }
        if (request === 'hydrooj/src/model/document') return stubDocumentModel;
        if (request === 'hydrooj/src/model/domain') return { __esModule: true, default: stubDomainModel };
        if (request === 'hydrooj/src/model/contest') return { get: async () => null };
        if (request === 'hydrooj/src/model/system') return { __esModule: true, default: { get: () => '' } };
        if (request === 'hydrooj/src/service/vigil-bridge') {
            return {
                buildContestNetworkSyncPayload: () => ({}),
                pushExamToVigilStrict: async (payload: any) => {
                    pushExamCalls.push(payload);
                },
                deleteExamFromVigilStrict: async (id: string) => {
                    deleteExamCalls.push(id);
                },
            };
        }
        if (request === './src/db') return { ensureIndexes: async () => undefined };
        if (request === './src/handler') return { applyHandlers: () => undefined };
        if (request === './src/helpers') return {};
        if (request === './src/lockout') return {};
        if (request === 'hydrooj/src/handler/exam-readiness') return {};
        if (request === './src/migration') return { migrationScripts: [] };
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        const indexPath = require.resolve('../index');
        const syncPath = require.resolve('../src/contest-sync');
        delete require.cache[indexPath];
        delete require.cache[syncPath];
        const mod = require(indexPath) as typeof import('../index');
        return { mod, pushExamCalls, deleteExamCalls };
    } finally {
        Module._load = originalLoad;
    }
}

function collectPlanStages(plan: any): Array<{ stage: string; indexName?: string }> {
    const stages: Array<{ stage: string; indexName?: string }> = [];
    const visit = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (typeof node.stage === 'string') {
            stages.push({ stage: node.stage, indexName: node.indexName });
        }
        if (node.inputStage) visit(node.inputStage);
        if (Array.isArray(node.inputStages)) {
            for (const child of node.inputStages) visit(child);
        }
    };
    visit(plan?.queryPlanner?.winningPlan);
    return stages;
}

describe('vigilguard startup contest sync (PERF-188)', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let mongoDb: Db;
    let domainsColl: Collection<{ _id: string }>;
    let documentsColl: Collection<any>;
    let loaded: LoadedVigilguardModule;
    let previousInstance: string | undefined;

    before(async () => {
        previousInstance = process.env.NODE_APP_INSTANCE;
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        mongoDb = client.db('vigilguard_startup_sync_test');
        domainsColl = mongoDb.collection('domain');
        documentsColl = mongoDb.collection('document');
        await documentsColl.createIndex(
            { domainId: 1, docType: 1, vigilEnabled: 1, endAt: 1, beginAt: 1 },
            {
                name: 'contestVigilEnabled',
                partialFilterExpression: { docType: TYPE_CONTEST, vigilEnabled: true },
            },
        );
        loaded = loadVigilguardModule(mongoDb);
    });

    after(async () => {
        if (previousInstance === undefined) delete process.env.NODE_APP_INSTANCE;
        else process.env.NODE_APP_INSTANCE = previousInstance;
        await client?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        loaded.pushExamCalls.length = 0;
        loaded.deleteExamCalls.length = 0;
        await domainsColl.deleteMany({});
        await documentsColl.deleteMany({});
    });

    it('registers startup sync on app/ready (not app/started) and returns synchronously without blocking', () => {
        const events = new Map<string, Array<(...args: any[]) => unknown>>();
        const mockCtx = {
            inject: () => undefined,
            on: (event: string, listener: (...args: any[]) => unknown) => {
                const list = events.get(event) ?? [];
                list.push(listener);
                events.set(event, list);
            },
        };

        process.env.NODE_APP_INSTANCE = '1';
        loaded.mod.apply(mockCtx as any);

        expect(events.has('app/started')).to.equal(false);
        expect(events.get('app/ready')).to.have.lengthOf(1);

        const returnValue = events.get('app/ready')![0]();
        expect(returnValue).to.equal(undefined);
    });

    it('skips startup sync on secondary workers and runs on primary/single worker', async () => {
        const counters = { domainLookupCalls: 0, pushCalls: 0 };
        const listDomainIds = async () => {
            counters.domainLookupCalls += 1;
            return [];
        };
        const findContestsForDomain = async () => [];
        const pushContest = async () => {
            counters.pushCalls += 1;
        };

        for (const instanceId of ['1', '2', '3']) {
            const summary = await loaded.mod.syncEnabledContestsToVigil({
                workerInstanceId: () => instanceId,
                listDomainIds,
                findContestsForDomain,
                pushContest,
            });
            expect(summary).to.deep.equal({ skipped: true, checked: 0, succeeded: 0, failed: 0 });
        }
        expect(counters.domainLookupCalls).to.equal(0);
        expect(counters.pushCalls).to.equal(0);

        for (const instanceId of [undefined, '', '0']) {
            const summary = await loaded.mod.syncEnabledContestsToVigil({
                workerInstanceId: () => instanceId,
                listDomainIds,
                findContestsForDomain,
                pushContest,
            });
            expect(summary).to.deep.equal({ skipped: false, checked: 0, succeeded: 0, failed: 0 });
        }
        expect(counters.domainLookupCalls).to.equal(3);
    });

    it('queries per domain using contestVigilEnabled index, filters old finished contests, keeps drafts and vigilDeletePending, and deduplicates', async () => {
        const now = new Date('2026-10-20T12:00:00Z');
        const hourMs = 60 * 60 * 1000;
        const dayMs = 24 * hourMs;

        await domainsColl.insertMany([{ _id: 'system' }, { _id: 'cs2026' }]);

        const ongoingId = new ObjectId();
        const recentEndedId = new ObjectId();
        const oldFinishedId = new ObjectId();
        const unscheduledDraftId = new ObjectId();
        const missingEndAtId = new ObjectId();
        const deletePendingOldId = new ObjectId();
        const overlapBothId = new ObjectId();
        const disabledOrdinaryId = new ObjectId();

        await documentsColl.insertMany([
            {
                domainId: 'system',
                docType: TYPE_CONTEST,
                docId: ongoingId,
                title: 'Ongoing Exam',
                vigilEnabled: true,
                beginAt: new Date(now.getTime() - hourMs),
                endAt: new Date(now.getTime() + hourMs),
            },
            {
                domainId: 'system',
                docType: TYPE_CONTEST,
                docId: recentEndedId,
                title: 'Recently Ended Exam',
                vigilEnabled: true,
                beginAt: new Date(now.getTime() - 4 * hourMs),
                endAt: new Date(now.getTime() - 2 * hourMs),
            },
            {
                domainId: 'system',
                docType: TYPE_CONTEST,
                docId: oldFinishedId,
                title: 'Historical Finished Exam',
                vigilEnabled: true,
                beginAt: new Date(now.getTime() - 31 * dayMs),
                endAt: new Date(now.getTime() - 30 * dayMs),
            },
            {
                domainId: 'cs2026',
                docType: TYPE_CONTEST,
                docId: unscheduledDraftId,
                title: 'Unscheduled Draft Exam',
                vigilEnabled: true,
                beginAt: null,
                endAt: null,
                setConfig: { version: 1, purpose: 'exam', publication: 'draft', settings: {} },
            },
            {
                domainId: 'cs2026',
                docType: TYPE_CONTEST,
                docId: missingEndAtId,
                title: 'Missing EndAt Exam',
                vigilEnabled: true,
                beginAt: new Date(now.getTime() + hourMs),
            },
            {
                domainId: 'cs2026',
                docType: TYPE_CONTEST,
                docId: deletePendingOldId,
                title: 'Disabled Pending Mirror Delete',
                vigilEnabled: false,
                vigilDeletePending: true,
                beginAt: new Date(now.getTime() - 61 * dayMs),
                endAt: new Date(now.getTime() - 60 * dayMs),
            },
            {
                domainId: 'cs2026',
                docType: TYPE_CONTEST,
                docId: overlapBothId,
                title: 'Active With Delete Pending Flag',
                vigilEnabled: true,
                vigilDeletePending: true,
                beginAt: new Date(now.getTime() - hourMs),
                endAt: new Date(now.getTime() + 2 * hourMs),
            },
            {
                domainId: 'system',
                docType: TYPE_CONTEST,
                docId: disabledOrdinaryId,
                title: 'Ordinary Contest',
                vigilEnabled: false,
                beginAt: new Date(now.getTime() - hourMs),
                endAt: new Date(now.getTime() + hourMs),
            },
        ]);

        const pushedKeys: string[] = [];
        const logs: unknown[][] = [];
        const summary = await loaded.mod.syncEnabledContestsToVigil({
            now: () => new Date(now),
            workerInstanceId: () => '0',
            pushContest: async (domainId, tid) => {
                pushedKeys.push(`${domainId}:${tid.toHexString()}`);
            },
            logger: {
                log: (...args) => logs.push(args),
                error: (...args) => logs.push(args),
            },
        });

        expect(summary).to.deep.equal({ skipped: false, checked: 6, succeeded: 6, failed: 0 });
        expect(pushedKeys).to.have.members([
            `system:${ongoingId.toHexString()}`,
            `system:${recentEndedId.toHexString()}`,
            `cs2026:${unscheduledDraftId.toHexString()}`,
            `cs2026:${missingEndAtId.toHexString()}`,
            `cs2026:${deletePendingOldId.toHexString()}`,
            `cs2026:${overlapBothId.toHexString()}`,
        ]);
        expect(pushedKeys).to.have.lengthOf(6);

        const recentCutoff = new Date(now.getTime() - loaded.mod.STARTUP_SYNC_RECENT_WINDOW_MS);
        const explain = await documentsColl
            .find({
                domainId: 'system',
                docType: TYPE_CONTEST,
                vigilEnabled: true,
                $or: [
                    { endAt: { $gte: recentCutoff } },
                    { endAt: null },
                    { endAt: { $exists: false } },
                ],
            })
            .explain('queryPlanner');
        const stages = collectPlanStages(explain);
        expect(stages.some((s) => s.stage === 'IXSCAN' && s.indexName === 'contestVigilEnabled')).to.equal(true);
        expect(stages.some((s) => s.stage === 'COLLSCAN')).to.equal(false);
    });

    it('isolates per-contest failures and caps concurrency to 4 without aborting remaining contests', async () => {
        const contests = Array.from({ length: 10 }, (_, idx) => ({
            domainId: idx % 2 === 0 ? 'system' : 'cs2026',
            docId: new ObjectId(),
            title: `Contest ${idx}`,
            vigilEnabled: true,
        }));
        const failCommittedId = contests[0].docId.toHexString();
        const failMalformedId = contests[3].docId.toHexString();

        let inFlight = 0;
        let maxInFlight = 0;
        const attempted: string[] = [];
        const errorLogs: Array<{ msg: unknown; meta: any }> = [];

        const summary = await loaded.mod.syncEnabledContestsToVigil({
            workerInstanceId: () => '0',
            listDomainIds: async () => ['system', 'cs2026'],
            findContestsForDomain: async (domainId) =>
                contests.filter((c) => c.domainId === domainId) as any,
            pushContest: async (domainId, tid) => {
                inFlight += 1;
                if (inFlight > maxInFlight) maxInFlight = inFlight;
                attempted.push(`${domainId}:${tid.toHexString()}`);
                await new Promise((resolve) => setTimeout(resolve, 15));
                inFlight -= 1;
                if (tid.toHexString() === failCommittedId) {
                    throw new loaded.mod.ContestVigilSyncCommittedError(
                        domainId,
                        tid.toHexString(),
                        'contest-edit-push',
                        new Error('Vigil unreachable'),
                    );
                }
                if (tid.toHexString() === failMalformedId) {
                    throw new TypeError("Cannot read properties of undefined (reading 'toISOString')");
                }
            },
            logger: {
                log: () => undefined,
                error: (msg: unknown, meta?: any) => {
                    errorLogs.push({ msg, meta });
                },
            },
        });

        expect(summary).to.deep.equal({ skipped: false, checked: 10, succeeded: 8, failed: 2 });
        expect(attempted).to.have.lengthOf(10);
        expect(maxInFlight).to.be.greaterThan(1);
        expect(maxInFlight).to.be.at.most(loaded.mod.STARTUP_SYNC_CONCURRENCY);
        expect(errorLogs).to.have.lengthOf(2);
        expect(errorLogs.map((e) => e.meta?.tid)).to.have.members([failCommittedId, failMalformedId]);
        expect(errorLogs.every((e) => typeof e.meta?.domainId === 'string' && typeof e.meta?.error === 'string')).to.equal(true);
    });
});
