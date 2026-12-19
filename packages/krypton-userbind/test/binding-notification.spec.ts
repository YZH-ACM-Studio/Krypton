import { EventEmitter } from 'node:events';
import { after, before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    BindingNotificationDependencies,
    BindingRequestNotificationDoc,
} from '../src/binding-notification';

class FakeUserNotFoundError extends Error {
    constructor(message = 'User not found.') {
        super(message);
        this.name = 'UserNotFoundError';
    }
}

interface LoadedNotificationHarness {
    mod: typeof import('../src/binding-notification');
    dbMod: typeof import('../src/db');
    getMultiCalls: () => number;
    setAdminRows: (rows: Array<{ _id: number }>) => void;
    setGetMultiHook: (hook: (() => Promise<Array<{ _id: number }>>) | null) => void;
    setUsersById: (users: Map<number, { uname: string } | Error>) => void;
    sentMessages: Array<{ recipients: number[]; content: string }>;
    setSendHook: (hook: ((recipients: number[], content: string) => Promise<void>) | null) => void;
}

function loadBindingNotificationHarness(mongoDb?: Db): LoadedNotificationHarness {
    const Module = require('module');
    const originalLoad = Module._load;
    let adminRows: Array<{ _id: number }> = [{ _id: 2 }, { _id: 7 }];
    let multiCalls = 0;
    let getMultiHook: (() => Promise<Array<{ _id: number }>>) | null = null;
    let usersById = new Map<number, { uname: string } | Error>();
    const sentMessages: Array<{ recipients: number[]; content: string }> = [];
    let sendHook: ((recipients: number[], content: string) => Promise<void>) | null = null;

    Module._load = function load(request: string, parent: unknown, isMain: boolean) {
        if (request === 'hydrooj') {
            return {
                db: mongoDb ?? { collection: () => ({}) },
                MessageModel: {
                    FLAG_UNREAD: 1,
                    FLAG_I18N: 16,
                    send: async (_from: number, recipients: number[], content: string) => {
                        if (sendHook) {
                            await sendHook(recipients, content);
                        }
                        sentMessages.push({ recipients, content });
                    },
                },
                ObjectId,
                PRIV: { PRIV_EDIT_SYSTEM: 1 },
                UserNotFoundError: FakeUserNotFoundError,
                UserModel: {
                    getMulti: () => ({
                        toArray: async () => {
                            multiCalls += 1;
                            if (getMultiHook) return await getMultiHook();
                            return adminRows;
                        },
                    }),
                    getById: async (_domainId: string, uid: number) => {
                        const found = usersById.get(uid);
                        if (found instanceof Error) throw found;
                        return found ?? null;
                    },
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const dbPath = require.resolve('../src/db');
        const modulePath = require.resolve('../src/binding-notification');
        delete require.cache[dbPath];
        delete require.cache[modulePath];
        const dbMod = require(dbPath) as typeof import('../src/db');
        const mod = require(modulePath) as typeof import('../src/binding-notification');
        return {
            mod,
            dbMod,
            getMultiCalls: () => multiCalls,
            setAdminRows: (rows) => {
                adminRows = rows;
            },
            setGetMultiHook: (hook) => {
                getMultiHook = hook;
            },
            setUsersById: (users) => {
                usersById = users;
            },
            sentMessages,
            setSendHook: (hook) => {
                sendHook = hook;
            },
        };
    } finally {
        Module._load = originalLoad;
    }
}

const {
    mod: {
        BindingNotificationPermanentError,
        MAX_NOTIFY_ATTEMPTS,
        buildBindingNotificationContent,
        computeNotifyRetryBackoffMs,
        notifyBindingRequest,
        sweepPendingBindingNotifications,
    },
} = loadBindingNotificationHarness();

function requestFixture(overrides: Partial<BindingRequestNotificationDoc> = {}): BindingRequestNotificationDoc {
    return {
        _id: new ObjectId(),
        domainId: 'system',
        userId: 42,
        studentIdInput: '20260001',
        realNameInput: '测试学生',
        schoolId: new ObjectId(),
        status: 'pending',
        createdAt: new Date('2026-07-13T00:00:00Z'),
        reviewedBy: null,
        reviewedAt: null,
        rejectReason: null,
        sourceTokenId: null,
        targetUserGroupId: null,
        claimTempUserId: null,
        ...overrides,
    };
}

function fakeDependencies(request: BindingRequestNotificationDoc, failFirstSend = false) {
    const state = {
        claimed: false,
        notified: false,
        failed: false,
        sendAttempts: 0,
        successfulSends: 0,
        releases: 0,
        markFailedCalls: 0,
        lastRetryState: null as { attempts: number; nextRetryAt: Date; error: string } | null,
        lastFailureState: null as { attempts: number; failedAt: Date; error: string; permanent: boolean } | null,
        staleBefore: null as Date | null,
        content: '',
        recipients: [] as number[],
    };
    const now = new Date('2026-07-13T01:00:00Z');
    const dependencies: BindingNotificationDependencies = {
        now: () => new Date(now),
        claim: async (_requestId, _claimedAt, staleBefore) => {
            state.staleBefore = staleBefore;
            if (state.claimed || state.notified || state.failed) return null;
            state.claimed = true;
            return request;
        },
        listAdminRecipients: async () => [2, 7],
        getApplicantName: async (domainId, userId) => {
            expect(domainId).to.equal('system');
            expect(userId).to.equal(42);
            return 'applicant';
        },
        send: async (recipients, content) => {
            state.sendAttempts += 1;
            state.recipients = recipients;
            state.content = content;
            if (failFirstSend && state.sendAttempts === 1) throw new Error('message insert failed');
            state.successfulSends += 1;
        },
        markNotified: async () => {
            if (!state.claimed || state.notified) return { matchedCount: 0 };
            state.claimed = false;
            state.notified = true;
            return { matchedCount: 1 };
        },
        releaseClaim: async (_requestId, _claimedAt, retryState) => {
            if (!state.claimed || state.notified) return { matchedCount: 0 };
            state.claimed = false;
            state.releases += 1;
            state.lastRetryState = retryState ?? null;
            if (retryState) request.notifyAttempts = retryState.attempts;
            return { matchedCount: 1 };
        },
        markFailed: async (_requestId, _claimedAt, failure) => {
            if (!state.claimed || state.notified) return { matchedCount: 0 };
            state.claimed = false;
            state.failed = true;
            state.markFailedCalls += 1;
            state.lastFailureState = failure;
            request.notifyAttempts = failure.attempts;
            request.notifyFailedAt = failure.failedAt;
            request.notifyError = failure.error;
            return { matchedCount: 1 };
        },
    };
    return { dependencies, state, now };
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

describe('binding request notifications', () => {
    it('sends once to the administrator set and suppresses duplicate triggers', async () => {
        const request = requestFixture();
        const { dependencies, state } = fakeDependencies(request);

        expect(await notifyBindingRequest(request._id, dependencies)).to.equal(true);
        expect(await notifyBindingRequest(request._id, dependencies)).to.equal(false);
        expect(state.successfulSends).to.equal(1);
        expect(state.recipients).to.deep.equal([2, 7]);
        expect(state.staleBefore?.toISOString()).to.equal('2026-07-13T00:55:00.000Z');

        const payload = JSON.parse(state.content);
        expect(payload.message).to.include('{4:link}');
        expect(payload.params).to.deep.equal([
            'applicant',
            42,
            '20260001',
            '测试学生',
            '/admin/userbind/requests?status=pending',
        ]);
    });

    it('releases a failed claim with backoff so the next sweep can retry', async () => {
        const request = requestFixture();
        const { dependencies, state, now } = fakeDependencies(request, true);

        let failure: unknown;
        try {
            await notifyBindingRequest(request._id, dependencies);
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.an('error').with.property('message', 'message insert failed');
        expect(state.releases).to.equal(1);
        expect(state.markFailedCalls).to.equal(0);
        expect(state.notified).to.equal(false);
        expect(state.lastRetryState?.attempts).to.equal(1);
        expect(state.lastRetryState?.nextRetryAt.getTime()).to.equal(now.getTime() + computeNotifyRetryBackoffMs(1));
        expect(state.lastRetryState?.error).to.equal('message insert failed');

        expect(await notifyBindingRequest(request._id, dependencies)).to.equal(true);
        expect(state.successfulSends).to.equal(1);
        expect(state.notified).to.equal(true);
    });

    it('fails rather than marking notified when no administrator recipient exists', async () => {
        const request = requestFixture();
        const { dependencies, state } = fakeDependencies(request);
        dependencies.listAdminRecipients = async () => [];

        let failure: unknown;
        try {
            await notifyBindingRequest(request._id, dependencies);
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.an('error').with.property(
            'message',
            'No PRIV_EDIT_SYSTEM recipient exists for binding request notification',
        );
        expect(state.successfulSends).to.equal(0);
        expect(state.releases).to.equal(1);
        expect(state.notified).to.equal(false);
    });

    it('builds a domain-aware direct review link', () => {
        const request = requestFixture();
        request.domainId = 'class A';
        const payload = JSON.parse(buildBindingNotificationContent(request, 'applicant'));
        expect(payload.params[4]).to.equal('/d/class%20A/admin/userbind/requests?status=pending');
    });

    it('resolves admin recipients once across a multi-request sweep and skips lookup when queue is empty', async () => {
        const requests = [
            requestFixture({ _id: new ObjectId(), userId: 101 }),
            requestFixture({ _id: new ObjectId(), userId: 102 }),
            requestFixture({ _id: new ObjectId(), userId: 103 }),
            requestFixture({ _id: new ObjectId(), userId: 104 }),
        ];
        const byId = new Map(requests.map((r) => [r._id.toHexString(), r]));
        let adminLookupCount = 0;
        const deliveredUsers: number[] = [];

        const emptyNotified = await sweepPendingBindingNotifications({
            now: () => new Date('2026-07-13T02:00:00Z'),
            findPending: async () => [],
            listAdminRecipients: async () => {
                adminLookupCount += 1;
                return [2];
            },
        });
        expect(emptyNotified).to.equal(0);
        expect(adminLookupCount).to.equal(0);

        const notified = await sweepPendingBindingNotifications({
            now: () => new Date('2026-07-13T02:00:00Z'),
            findPending: async () => requests.map((r) => ({ _id: r._id })),
            claim: async (id) => byId.get(id.toHexString()) ?? null,
            listAdminRecipients: async () => {
                adminLookupCount += 1;
                return [2, 9];
            },
            getApplicantName: async (_domainId, uid) => `student-${uid}`,
            send: async (recipients, content) => {
                expect(recipients).to.deep.equal([2, 9]);
                deliveredUsers.push(JSON.parse(content).params[1]);
            },
            markNotified: async () => ({ matchedCount: 1 }),
            releaseClaim: async () => ({ matchedCount: 1 }),
            markFailed: async () => ({ matchedCount: 1 }),
        });

        expect(notified).to.equal(4);
        expect(adminLookupCount).to.equal(1);
        expect(deliveredUsers).to.deep.equal([101, 102, 103, 104]);
    });

    it('marks permanent failures immediately as failed so poison-pill requests stop retrying', async () => {
        const request = requestFixture();
        const { dependencies, state } = fakeDependencies(request);
        dependencies.getApplicantName = async () => {
            throw new FakeUserNotFoundError('User 42 not found.');
        };

        let failure: unknown;
        try {
            await notifyBindingRequest(request._id, dependencies);
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.instanceOf(FakeUserNotFoundError);
        expect(state.markFailedCalls).to.equal(1);
        expect(state.releases).to.equal(0);
        expect(state.lastFailureState?.permanent).to.equal(true);
        expect(state.lastFailureState?.attempts).to.equal(1);
        expect(state.lastFailureState?.error).to.equal('User 42 not found.');
        expect(await notifyBindingRequest(request._id, dependencies)).to.equal(false);
    });

    it('dead-letters transient failures once MAX_NOTIFY_ATTEMPTS is reached with exponential backoff before cap', async () => {
        const request = requestFixture();
        const { dependencies, state, now } = fakeDependencies(request);
        dependencies.send = async () => {
            throw new Error('temporary message backend outage');
        };

        for (let attempt = 1; attempt < MAX_NOTIFY_ATTEMPTS; attempt += 1) {
            let err: unknown;
            try {
                await notifyBindingRequest(request._id, dependencies);
            } catch (e) {
                err = e;
            }
            expect(err).to.be.an('error');
            expect(state.releases).to.equal(attempt);
            expect(state.markFailedCalls).to.equal(0);
            expect(state.lastRetryState?.attempts).to.equal(attempt);
            expect(state.lastRetryState?.nextRetryAt.getTime()).to.equal(
                now.getTime() + computeNotifyRetryBackoffMs(attempt),
            );
        }

        let finalErr: unknown;
        try {
            await notifyBindingRequest(request._id, dependencies);
        } catch (e) {
            finalErr = e;
        }
        expect(finalErr).to.be.an('error');
        expect(state.markFailedCalls).to.equal(1);
        expect(state.lastFailureState?.permanent).to.equal(false);
        expect(state.lastFailureState?.attempts).to.equal(MAX_NOTIFY_ATTEMPTS);
        expect(state.lastFailureState?.error).to.equal('temporary message backend outage');
        expect(await notifyBindingRequest(request._id, dependencies)).to.equal(false);
    });

    it('also recognizes BindingNotificationPermanentError explicitly', async () => {
        const request = requestFixture();
        const { dependencies, state } = fakeDependencies(request);
        dependencies.getApplicantName = async () => {
            throw new BindingNotificationPermanentError('applicant permanently removed');
        };

        let failure: unknown;
        try {
            await notifyBindingRequest(request._id, dependencies);
        } catch (error) {
            failure = error;
        }
        expect(failure).to.be.instanceOf(BindingNotificationPermanentError);
        expect(state.markFailedCalls).to.equal(1);
        expect(state.lastFailureState?.permanent).to.equal(true);
    });
});

describe('binding request notifications with MongoDB, TTL cache, and indexes', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let mongoDb: Db;
    let requestsColl: Collection<BindingRequestNotificationDoc>;
    let studentsColl: Collection;
    let harness: LoadedNotificationHarness;
    let previousBus: unknown;

    before(async () => {
        previousBus = (global as any).bus;
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        mongoDb = client.db('binding_notification_perf_test');
        requestsColl = mongoDb.collection('userbind.binding_requests');
        studentsColl = mongoDb.collection('userbind.students');
        harness = loadBindingNotificationHarness(mongoDb);
        await harness.dbMod.ensureIndexes(true);
    });

    after(async () => {
        (global as any).bus = previousBus;
        await client?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        harness.mod.clearAdminRecipientsCache();
        harness.sentMessages.length = 0;
        harness.setSendHook(null);
        harness.setGetMultiHook(null);
        harness.setAdminRows([{ _id: 2 }, { _id: 7 }]);
        harness.setUsersById(new Map([[42, { uname: 'alice' }], [43, { uname: 'bob' }]]));
        await requestsColl.deleteMany({});
        await studentsColl.deleteMany({});
    });

    it('creates valid partial indexes for PERF-182 and PERF-183 and serves queries with IXSCAN', async () => {
        const reqIndexes = await requestsColl.indexes();
        const pendingIdx = reqIndexes.find(
            (idx) =>
                JSON.stringify(idx.key) === JSON.stringify({ status: 1, notifiedAt: 1, createdAt: 1 })
                && JSON.stringify(idx.partialFilterExpression) === JSON.stringify({ status: 'pending' }),
        );
        expect(pendingIdx, 'pending notification partial index must exist').to.not.equal(undefined);

        const studentIndexes = await studentsColl.indexes();
        expect(
            studentIndexes.some((idx) => JSON.stringify(idx.key) === JSON.stringify({ studentId: 1 })),
            'cross-domain studentId index must exist',
        ).to.equal(true);
        expect(
            studentIndexes.some(
                (idx) =>
                    JSON.stringify(idx.key) === JSON.stringify({ boundUserId: 1 })
                    && JSON.stringify(idx.partialFilterExpression) === JSON.stringify({ boundUserId: { $gt: 0 } }),
            ),
            'boundUserId partial index must exist',
        ).to.equal(true);

        const now = new Date('2026-07-13T05:00:00Z');
        const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);
        await requestsColl.insertMany([
            requestFixture({ status: 'approved', createdAt: new Date('2026-07-01T00:00:00Z') }),
            requestFixture({ status: 'pending', createdAt: new Date('2026-07-13T04:00:00Z') }),
        ]);
        const sweepExplain = await requestsColl
            .find({
                status: 'pending',
                notifiedAt: null,
                notifyFailedAt: null,
                $and: [
                    { $or: [{ notifyClaimedAt: null }, { notifyClaimedAt: { $lt: staleBefore } }] },
                    { $or: [{ notifyNextRetryAt: null }, { notifyNextRetryAt: { $lte: now } }] },
                ],
            })
            .sort({ createdAt: 1 })
            .limit(100)
            .explain('queryPlanner');
        const sweepStages = collectPlanStages(sweepExplain);
        expect(sweepStages.some((s) => s.stage === 'IXSCAN')).to.equal(true);
        expect(sweepStages.some((s) => s.stage === 'COLLSCAN')).to.equal(false);

        await studentsColl.insertMany([
            { domainId: 'd1', schoolId: new ObjectId(), studentId: '20260001', realName: '张三', groupIds: [], boundUserId: 1001, boundAt: now },
            { domainId: 'd2', schoolId: new ObjectId(), studentId: '20260002', realName: '李四', groupIds: [], boundUserId: null, boundAt: null },
        ]);
        const sidExplain = await studentsColl.find({ studentId: '20260001' }).explain('queryPlanner');
        const sidStages = collectPlanStages(sidExplain);
        expect(sidStages.some((s) => s.stage === 'IXSCAN')).to.equal(true);
        expect(sidStages.some((s) => s.stage === 'COLLSCAN')).to.equal(false);

        const boundExplain = await studentsColl.find({ boundUserId: 1001 }).explain('queryPlanner');
        const boundStages = collectPlanStages(boundExplain);
        expect(boundStages.some((s) => s.stage === 'IXSCAN')).to.equal(true);
        expect(boundStages.some((s) => s.stage === 'COLLSCAN')).to.equal(false);
    });

    it('caches default admin recipients for 60s and invalidates on user/delcache, explicit clear, and TTL expiry', async (t) => {
        const fakeBus = new EventEmitter();
        (global as any).bus = fakeBus;
        t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-07-13T06:00:00Z').getTime() });

        const req1 = requestFixture({ userId: 42 });
        const req2 = requestFixture({ userId: 43 });
        const req3 = requestFixture({ userId: 42 });
        const req4 = requestFixture({ userId: 43 });
        await requestsColl.insertMany([req1, req2, req3, req4]);

        const baseCalls = harness.getMultiCalls();
        expect(await harness.mod.notifyBindingRequest(req1._id)).to.equal(true);
        expect(await harness.mod.notifyBindingRequest(req2._id)).to.equal(true);
        expect(harness.getMultiCalls() - baseCalls).to.equal(1);

        // Emit user/delcache on bus -> cache must invalidate immediately.
        harness.setAdminRows([{ _id: 2 }, { _id: 99 }]);
        fakeBus.emit('user/delcache', JSON.stringify({ _id: 99 }));
        expect(await harness.mod.notifyBindingRequest(req3._id)).to.equal(true);
        expect(harness.getMultiCalls() - baseCalls).to.equal(2);
        expect(harness.sentMessages.at(-1)?.recipients).to.deep.equal([2, 99]);

        // Advance past 60s TTL -> cache expires and refreshes.
        harness.setAdminRows([{ _id: 2 }, { _id: 100 }]);
        t.mock.timers.tick(61_000);
        expect(await harness.mod.notifyBindingRequest(req4._id)).to.equal(true);
        expect(harness.getMultiCalls() - baseCalls).to.equal(3);
        expect(harness.sentMessages.at(-1)?.recipients).to.deep.equal([2, 100]);
    });

    it('persists permanent poison-pill failure and transient backoff/dead-letter state in MongoDB across sweeps', async () => {
        const poison = requestFixture({ userId: 9999, createdAt: new Date('2026-07-13T01:00:00Z') });
        const healthy = requestFixture({ userId: 42, createdAt: new Date('2026-07-13T01:01:00Z') });
        const flaky = requestFixture({ userId: 43, createdAt: new Date('2026-07-13T01:02:00Z') });
        await requestsColl.insertMany([poison, healthy, flaky]);

        let failBob = true;
        harness.setSendHook(async (_recipients, content) => {
            const payload = JSON.parse(content);
            if (payload.params[1] === 43 && failBob) {
                throw new Error('transient send failure');
            }
        });

        let sweepTime = new Date('2026-07-13T02:00:00Z');
        let firstError: unknown;
        try {
            await harness.mod.sweepPendingBindingNotifications({ now: () => new Date(sweepTime) });
        } catch (error) {
            firstError = error;
        }
        expect(firstError).to.be.instanceOf(AggregateError);

        const poisonDoc = await requestsColl.findOne({ _id: poison._id });
        expect(poisonDoc?.notifyFailedAt).to.be.instanceOf(Date);
        expect(poisonDoc?.notifyClaimedAt).to.equal(undefined);
        expect(poisonDoc?.notifyError).to.include('does not exist');

        const healthyDoc = await requestsColl.findOne({ _id: healthy._id });
        expect(healthyDoc?.notifiedAt).to.be.instanceOf(Date);

        const flakyDoc1 = await requestsColl.findOne({ _id: flaky._id });
        expect(flakyDoc1?.notifyAttempts).to.equal(1);
        expect(flakyDoc1?.notifyFailedAt ?? null).to.equal(null);
        expect(flakyDoc1?.notifyNextRetryAt?.getTime()).to.equal(sweepTime.getTime() + 60_000);

        // 30s later: poison is permanently failed and flaky is still in backoff -> sweep is a no-op!
        sweepTime = new Date(sweepTime.getTime() + 30_000);
        expect(await harness.mod.sweepPendingBindingNotifications({ now: () => new Date(sweepTime) })).to.equal(0);

        // Exhaust remaining attempts on flaky until dead-lettered.
        for (let attempt = 2; attempt <= harness.mod.MAX_NOTIFY_ATTEMPTS; attempt += 1) {
            const current = await requestsColl.findOne({ _id: flaky._id });
            expect(current?.notifyNextRetryAt).to.be.instanceOf(Date);
            const retryAt = new Date(current!.notifyNextRetryAt!.getTime());
            sweepTime = retryAt;
            let err: unknown;
            try {
                await harness.mod.sweepPendingBindingNotifications({ now: () => new Date(retryAt) });
            } catch (e) {
                err = e;
            }
            expect(err).to.be.instanceOf(AggregateError);
        }

        const deadLettered = await requestsColl.findOne({ _id: flaky._id });
        expect(deadLettered?.notifyAttempts).to.equal(harness.mod.MAX_NOTIFY_ATTEMPTS);
        expect(deadLettered?.notifyFailedAt).to.be.instanceOf(Date);
        expect(deadLettered?.notifyNextRetryAt).to.equal(undefined);

        // Even far in the future, dead-lettered and poison-pill requests are never retried.
        failBob = false;
        sweepTime = new Date(sweepTime.getTime() + 24 * 60 * 60 * 1000);
        expect(await harness.mod.sweepPendingBindingNotifications({ now: () => new Date(sweepTime) })).to.equal(0);
    });

    it('guards against overlapping sweeps and clears admin cache on ctx user/delcache in index.ts', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousCli = process.env.HYDRO_CLI;
        delete process.env.HYDRO_CLI;

        let sweepCalls = 0;
        let cacheClearCalls = 0;
        let releaseSweep!: () => void;
        let firstSweepBlocking = true;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    Context: class Context {},
                    registerStudentDirectory: () => undefined,
                    SettingModel: { Setting: () => ({}), FLAG_SECRET: 1 },
                };
            }
            if (request === './src/handler') return { applyHandlers: () => undefined };
            if (request === './src/teacher-admin') return { applyTeacherAdminHandlers: () => undefined };
            if (request === './src/teacher-handler') return { applyTeacherGroupHandlers: () => undefined };
            if (request === './src/legacy-redirects') return { applyLegacyRedirects: () => undefined };
            if (request === './src/model') return { ensureIndexes: async () => undefined, userBindModel: {} };
            if (request === './src/migration') return { migrationScripts: [] };
            if (request === './src/binding-notification') {
                return {
                    clearAdminRecipientsCache: () => {
                        cacheClearCalls += 1;
                    },
                    sweepPendingBindingNotifications: async () => {
                        sweepCalls += 1;
                        if (firstSweepBlocking) {
                            await new Promise<void>((resolve) => {
                                releaseSweep = resolve;
                            });
                        }
                        return 0;
                    },
                };
            }
            if (request === './src/classsignin/admin-handler') return { applyClassSigninAdminHandlers: () => undefined };
            if (request === './src/classsignin/scheduler') return { startClassSigninScheduler: () => undefined };
            if (request === './src/classsignin/store') {
                return { CLASSSIGNIN_DEFAULT_CONFIG: {}, CLASSSIGNIN_SETTING_KEYS: {} };
            }
            if (request === './src/binding' || request === './src/migrate-domain') return {};
            if (request === './src/exam-roster-source' || request === './src/types') return {};
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const indexPath = require.resolve('../index');
            delete require.cache[indexPath];
            const indexMod = require(indexPath) as typeof import('../index');

            const events = new Map<string, Array<(...args: any[]) => unknown>>();
            let intervalFn: (() => void) | null = null;
            const ctx = {
                inject: () => undefined,
                on: (event: string, listener: (...args: any[]) => unknown) => {
                    const list = events.get(event) ?? [];
                    list.push(listener);
                    events.set(event, list);
                },
                effect: (fn: () => unknown) => fn(),
                setInterval: (fn: () => void) => {
                    intervalFn = fn;
                    return () => undefined;
                },
            };

            indexMod.apply(ctx as any);
            expect(events.get('user/delcache')).to.have.lengthOf(1);
            events.get('user/delcache')![0]();
            expect(cacheClearCalls).to.equal(1);

            expect(intervalFn).to.be.a('function');
            intervalFn!();
            // Second overlapping tick must be skipped while first sweep is still running.
            intervalFn!();
            expect(sweepCalls).to.equal(1);

            firstSweepBlocking = false;
            releaseSweep();
            await new Promise((resolve) => setTimeout(resolve, 10));

            // Once finished, next tick is allowed to run.
            intervalFn!();
            expect(sweepCalls).to.equal(2);
        } finally {
            Module._load = originalLoad;
            if (previousCli === undefined) delete process.env.HYDRO_CLI;
            else process.env.HYDRO_CLI = previousCli;
        }
    });
});
