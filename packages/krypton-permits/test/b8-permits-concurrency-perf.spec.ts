import { createRequire } from 'node:module';
import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';

const Module = require('node:module');
const framework = require('../../../framework/framework');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

class TestPermissionError extends Error {
    name = 'PermissionError';
}

function createPermitsHandlerHarness() {
    const calls = {
        documentGetMulti: [] as Array<{ domainId: string; docType: number; query: any; projection: any; limit?: number }>,
        contestGet: [] as any[],
        trainingGet: [] as any[],
        problemGet: [] as any[],
        writeClaim: [] as any[],
        grant: [] as any[],
        contributionAssign: [] as any[],
        message: [] as any[],
        contestEdit: [] as any[],
        grantBulkViaContest: [] as any[],
        syncContestCurrentPids: [] as any[],
    };

    let documents: any[] = [];
    let contests = new Map<string, any>();
    let trainings = new Map<string, any>();
    let inboxPermits: any[] = [];
    let inboxContributions: any[] = [];
    let grantImpl: ((...args: any[]) => Promise<any>) | null = null;
    let assignImpl: ((input: any) => Promise<any>) | null = null;
    let messageImpl: ((...args: any[]) => Promise<void>) | null = null;
    let afterClaimWorkImpl: ((domainId: string, pid: number, op: string) => Promise<void>) | null = null;

    const permitsColl = {
        find() {
            return {
                project() {
                    return { toArray: async () => [] };
                },
            };
        },
        async findOne() {
            return null;
        },
    };
    const permitSourcesColl = {
        find() {
            return {
                project() {
                    return { toArray: async () => [] };
                },
            };
        },
    };

    const permitsModel = {
        async grant(...args: any[]) {
            calls.grant.push(args);
            if (grantImpl) return grantImpl(...args);
            return { active: true };
        },
        async listForUser() {
            return inboxPermits;
        },
        async listContributionsForUser() {
            return inboxContributions;
        },
        async grantBulkViaContest(...args: any[]) {
            calls.grantBulkViaContest.push(args);
            return 0;
        },
        async assignContributionWithResult(input: any) {
            calls.contributionAssign.push(input);
            if (assignImpl) return assignImpl(input);
            return { doc: input, applied: true };
        },
        async syncContestCurrentPids(...args: any[]) {
            calls.syncContestCurrentPids.push(args);
            return { added: 0, removed: 0 };
        },
    };

    const hydroojStub = {
        ...framework,
        ContestModel: {
            async get(_domainId: string, tid: any) {
                calls.contestGet.push(tid);
                return contests.get(tid.toHexString()) || null;
            },
            async edit(_domainId: string, tid: any, patch: any) {
                calls.contestEdit.push([tid, patch]);
                const cur = contests.get(tid.toHexString());
                Object.assign(cur, patch);
                return cur;
            },
        },
        ContestNotFoundError: class ContestNotFoundError extends Error {
            name = 'ContestNotFoundError';
        },
        TrainingModel: {
            async get(_domainId: string, tid: any) {
                calls.trainingGet.push(tid);
                return trainings.get(tid.toHexString()) || null;
            },
        },
        TrainingNotFoundError: class TrainingNotFoundError extends Error {
            name = 'TrainingNotFoundError';
        },
        DocumentModel: {
            TYPE_PROBLEM: 10,
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            getMulti(domainId: string, docType: number, query: any = {}, projection?: any) {
                const record: { domainId: string; docType: number; query: any; projection: any; limit?: number } = {
                    domainId,
                    docType,
                    query,
                    projection,
                };
                calls.documentGetMulti.push(record);
                const sourceDocs =
                    docType === 30 ? [...contests.values()] : docType === 40 ? [...trainings.values()] : documents;
                let rows = sourceDocs.filter((doc) => {
                    if (doc.domainId !== domainId) return false;
                    if (doc.docType !== undefined && doc.docType !== docType) return false;
                    if (Array.isArray(query?.docId?.$in)) {
                        const targetHexes = new Set(query.docId.$in.map((id: any) => id?.toHexString?.() || String(id)));
                        const docHex = doc.docId?.toHexString?.() || String(doc.docId);
                        if (!targetHexes.has(docHex)) return false;
                    }
                    if (query?.authoringMode !== undefined && doc.authoringMode !== query.authoringMode) return false;
                    return true;
                });
                const projectRow = (row: any) => {
                    const fields = record.projection;
                    if (!Array.isArray(fields)) return { ...row };
                    const out: Record<string, any> = {};
                    for (const field of fields) {
                        if (field in row) out[field] = row[field];
                    }
                    return out;
                };
                const chain = {
                    limit(count: number) {
                        record.limit = count;
                        rows = rows.slice(0, count);
                        return chain;
                    },
                    project(fields: any) {
                        record.projection = fields;
                        return chain;
                    },
                    async toArray() {
                        return rows.map(projectRow);
                    },
                };
                return chain;
            },
        },
        Handler: framework.Handler,
        NotFoundError: Error,
        ObjectId,
        OplogModel: {
            async log() {
                return undefined;
            },
        },
        param: framework.param,
        PERM: { PERM_EDIT_CONTEST: 1n },
        PermissionError: TestPermissionError,
        PRIV: { PRIV_USER_PROFILE: 1 },
        PrivilegeError: Error,
        ProblemModel: {
            PROJECTION_LIST: {},
            async get(domainId: string, pid: number, projection?: any, rawConfig?: boolean) {
                calls.problemGet.push([domainId, pid, projection, rawConfig]);
                return documents.find((doc) => doc.domainId === domainId && doc.docId === pid) || null;
            },
            async getListViewableAuthorized() {
                return {};
            },
            async refreshProblemAcl() {
                return undefined;
            },
            assertProblemAclDomain() {},
            canMaintainProblem: () => true,
            canManageProblemCollaborators: () => true,
            canManageProblemContributions: () => true,
            canManageProblemMaintainers: () => true,
            canPublishProblem: () => true,
            async withAuthorizedWriteClaim(domainId: string, pid: number, user: any, op: string, work: any, opts: any) {
                calls.writeClaim.push([domainId, pid, op, opts]);
                const result = await work({
                    domainId,
                    pid,
                    actor: user._id,
                    requestId: opts?.requestId || 'claim-req',
                    capability: opts?.capability || 'maintain',
                    state: 'active',
                });
                if (afterClaimWorkImpl) await afterClaimWorkImpl(domainId, pid, op);
                return result;
            },
        },
        Types: framework.Types,
        UserModel: {
            async getById(_domainId: string, uid: number) {
                return { _id: uid, uname: `u${uid}` };
            },
            async getList(_domainId: string, uids: number[]) {
                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
            },
        },
        ValidationError: class ValidationError extends Error {
            name = 'ValidationError';
        },
    };

    const handlerPath = require.resolve('../src/handler.ts');
    const hooksPath = require.resolve('../src/hooks.ts');
    const dbPath = require.resolve('../src/db.ts');
    const modelPath = require.resolve('../src/model.ts');
    const saved = new Map<string, NodeModule | undefined>();
    for (const p of [handlerPath, hooksPath, dbPath, modelPath]) {
        saved.set(p, require.cache[p]);
        delete require.cache[p];
    }
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { permitsColl, permitSourcesColl } } as NodeModule;
    require.cache[modelPath] = { id: modelPath, filename: modelPath, loaded: true, exports: { permitsModel } } as NodeModule;

    const originalLoad = Module._load;
    const routes = new Map<string, any>();
    const hooks = new Map<string, (...args: any[]) => Promise<void>>();
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === '@hydrooj/utils') {
                return { Logger: class { info() {} warn() {} error() {} } };
            }
            if (request === 'hydrooj/src/model/message') {
                return {
                    __esModule: true,
                    default: {
                        FLAG_UNREAD: 1,
                        async send(...args: any[]) {
                            calls.message.push(args);
                            if (messageImpl) return messageImpl(...args);
                            return undefined;
                        },
                    },
                };
            }
            if (request === 'hydrooj/src/handler/contest') {
                return { hideAssignRestrictedContest: async () => undefined };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        const { applyHandlers } = require(handlerPath);
        applyHandlers({
            Route(name: string, _path: string, HandlerClass: any) {
                routes.set(name, HandlerClass);
            },
        });
        require(hooksPath).attachHooks({
            on(event: string, cb: (...args: any[]) => Promise<void>) {
                hooks.set(event, cb);
            },
        });
    } finally {
        Module._load = originalLoad;
        for (const [p, entry] of saved) {
            if (entry) require.cache[p] = entry;
            else delete require.cache[p];
        }
    }

    function makeHandler(route: string) {
        const HandlerClass = routes.get(route);
        const handler = Object.create(HandlerClass.prototype);
        Object.assign(handler, {
            domain: { _id: 'system' },
            request: { body: {} },
            response: { body: undefined, status: 200 },
            user: {
                _id: 1,
                uname: 'root',
                hasPerm: () => true,
                hasPriv: () => true,
                own: () => true,
            },
        });
        return handler;
    }

    return {
        calls,
        hooks,
        makeHandler,
        reset() {
            for (const list of Object.values(calls)) list.length = 0;
            documents = [];
            contests = new Map();
            trainings = new Map();
            inboxPermits = [];
            inboxContributions = [];
            grantImpl = null;
            assignImpl = null;
            messageImpl = null;
            afterClaimWorkImpl = null;
        },
        setDocuments(docs: any[]) {
            documents = docs;
        },
        setContest(tdoc: any) {
            contests.set(tdoc._id.toHexString(), tdoc);
        },
        setTraining(tdoc: any) {
            trainings.set(tdoc._id.toHexString(), tdoc);
        },
        setInboxRows(permits: any[], contributions: any[] = []) {
            inboxPermits = permits;
            inboxContributions = contributions;
        },
        setGrantImpl(fn: ((...args: any[]) => Promise<any>) | null) {
            grantImpl = fn;
        },
        setAssignImpl(fn: ((input: any) => Promise<any>) | null) {
            assignImpl = fn;
        },
        setMessageImpl(fn: ((...args: any[]) => Promise<void>) | null) {
            messageImpl = fn;
        },
        setAfterClaimWorkImpl(fn: ((domainId: string, pid: number, op: string) => Promise<void>) | null) {
            afterClaimWorkImpl = fn;
        },
    };
}

describe('B8 Permits concurrency & performance (ARCH-083, PERF-176, PERF-177)', () => {
    const harness = createPermitsHandlerHarness();

    beforeEach(() => {
        harness.reset();
    });

    it('ARCH-083: rejects >100 targetUids, runs legacy multi-user grants strictly sequentially in sorted order, stops on failure, and bounds notification concurrency <=10', async () => {
        harness.setDocuments([{ domainId: 'system', docType: 10, docId: 42, pid: 'P42', owner: 1, title: 'Legacy 42' }]);

        // 1) Reject 101 unique target UIDs before any DB read or write claim
        const overLimit = Array.from({ length: 101 }, (_, i) => String(i + 10));
        const overHandler = harness.makeHandler('problem_permit_grant');
        let overError: any = null;
        try {
            await overHandler.post({ domainId: 'system' }, 42, undefined, overLimit, 'maintainer', '', 'over-limit');
        } catch (error) {
            overError = error;
        }
        expect(overError?.name).to.equal('ValidationError');
        expect(harness.calls.problemGet).to.have.lengthOf(0);
        expect(harness.calls.writeClaim).to.have.lengthOf(0);

        // 2) Unsorted legacy grant executes strictly sequentially in sorted UID order with max in-flight === 1,
        //    and notifications run with bounded concurrency <= 10.
        let activeGrants = 0;
        let maxActiveGrants = 0;
        const grantOrder: number[] = [];
        harness.setGrantImpl(async (_domainId, _pid, targetUid) => {
            activeGrants += 1;
            maxActiveGrants = Math.max(maxActiveGrants, activeGrants);
            grantOrder.push(targetUid);
            await new Promise((resolve) => setTimeout(resolve, 2));
            activeGrants -= 1;
            return { active: true };
        });

        let activeNotifications = 0;
        let maxActiveNotifications = 0;
        harness.setMessageImpl(async (_from, to) => {
            activeNotifications += 1;
            maxActiveNotifications = Math.max(maxActiveNotifications, activeNotifications);
            await new Promise((resolve) => setTimeout(resolve, 5));
            activeNotifications -= 1;
            if (to === 15) throw new Error('simulated notification failure');
        });

        const unsortedUids = Array.from({ length: 25 }, (_, i) => String(35 - i)); // 35..11
        const okHandler = harness.makeHandler('problem_permit_grant');
        await okHandler.post({ domainId: 'system' }, 42, undefined, unsortedUids, 'maintainer', 'batch note', 'seq-grant');

        expect(maxActiveGrants).to.equal(1);
        expect(grantOrder).to.deep.equal(Array.from({ length: 25 }, (_, i) => i + 11));
        expect(harness.calls.writeClaim).to.have.lengthOf(1);
        expect(harness.calls.message).to.have.lengthOf(25);
        expect(maxActiveNotifications).to.be.at.most(10);
        expect(maxActiveNotifications).to.be.greaterThan(1);

        // 3) Failure mid-batch aborts immediately with ZERO detached sibling grants launched after failure
        harness.calls.grant.length = 0;
        harness.calls.message.length = 0;
        const attemptedAfterFailure: number[] = [];
        harness.setGrantImpl(async (_domainId, _pid, targetUid) => {
            attemptedAfterFailure.push(targetUid);
            if (targetUid === 20) throw new Error('simulated transient failure');
            return { active: true };
        });
        const failHandler = harness.makeHandler('problem_permit_grant');
        let caught: any = null;
        try {
            await failHandler.post({ domainId: 'system' }, 42, undefined, ['40', '20', '10', '30'], 'maintainer', '', 'fail-mid');
        } catch (error) {
            caught = error;
        }
        expect(caught?.message).to.equal('simulated transient failure');
        expect(attemptedAfterFailure).to.deep.equal([10, 20]);
        expect(harness.calls.message).to.have.lengthOf(0);
    });

    it('PERF-176: bulk contributions batch preflight into 1 DocumentModel.getMulti, pass minimal projection + rawConfig=true, and take 1 write claim per problem across scopes', async () => {
        const pids = Array.from({ length: 20 }, (_, i) => 100 + i);
        harness.setDocuments(
            pids.map((pid) => ({
                domainId: 'system',
                docType: 10,
                docId: pid,
                pid: `P${pid}`,
                title: `Problem ${pid}`,
                owner: 1,
                hidden: true,
                structureRevision: 3,
            })),
        );
        const expectedRevisions = JSON.stringify(Object.fromEntries(pids.map((pid) => [String(pid), 3])));

        const handler = harness.makeHandler('problem_contribution_bulk');
        await handler.post({ domainId: 'system' }, pids, expectedRevisions, 8, 'data,tag', 'work', 'b8-bulk-1');

        expect(handler.response.body.success).to.equal(true);
        expect(handler.response.body.succeededPids).to.deep.equal(pids);
        // 1 batched preflight query (NOT 20 ProblemModel.get calls)
        expect(harness.calls.documentGetMulti).to.have.lengthOf(1);
        const preflightProjection: string[] = harness.calls.documentGetMulti[0].projection;
        expect(preflightProjection).to.not.include('content');
        expect(preflightProjection).to.not.include('config');
        expect(preflightProjection).to.not.include('data');
        expect(preflightProjection).to.not.include('hidden');
        expect(preflightProjection).to.not.include('schoolBank');

        // 1 write claim per problem (20 claims, NOT 40)
        expect(harness.calls.writeClaim).to.have.lengthOf(20);
        // 1 minimal rawConfig=true ProblemModel.get per problem inside claims (20 calls, NOT 60)
        expect(harness.calls.problemGet).to.have.lengthOf(20);
        for (const [, , projection, rawConfig] of harness.calls.problemGet) {
            expect(rawConfig).to.equal(true);
            expect(projection).to.not.include('config');
            expect(projection).to.not.include('content');
            expect(projection).to.not.include('hidden');
        }

        // Distinct per-scope mutationId preserved as requestId, bound to the single per-problem claim.requestId
        expect(harness.calls.contributionAssign).to.have.lengthOf(40);
        const firstData = harness.calls.contributionAssign[0];
        const firstTag = harness.calls.contributionAssign[1];
        expect(firstData.requestId).to.equal('acl:problem-contribution-assign:system:100:8:data:b8-bulk-1');
        expect(firstTag.requestId).to.equal('acl:problem-contribution-assign:system:100:8:tag:b8-bulk-1');
        expect(firstData.writeClaimRequestId).to.equal(firstTag.writeClaimRequestId);
        expect(firstData.writeClaimRequestId).to.equal(harness.calls.writeClaim[0][3].requestId);
    });

    it('PERF-176: keeps succeededPids and failed strictly disjoint when write-claim cleanup throws after all scopes complete', async () => {
        harness.setDocuments([
            { domainId: 'system', docType: 10, docId: 101, pid: 'P101', title: 'P101', owner: 1, structureRevision: 2 },
            { domainId: 'system', docType: 10, docId: 102, pid: 'P102', title: 'P102', owner: 1, structureRevision: 2 },
        ]);
        harness.setAfterClaimWorkImpl(async (_domainId, pid) => {
            if (pid === 101) throw new Error('problem write claim clear failed');
        });

        const handler = harness.makeHandler('problem_contribution_bulk');
        await handler.post({ domainId: 'system' }, [101, 102], '{"101":2,"102":2}', 8, 'data,tag', 'cleanup-race', 'b8-bulk-cleanup');

        expect(handler.response.status).to.equal(500);
        expect(handler.response.body.success).to.equal(false);
        expect(handler.response.body.succeededPids).to.deep.equal([102]);
        expect(handler.response.body.failed).to.have.lengthOf(1);
        expect(handler.response.body.failed[0]).to.deep.include({
            pid: 101,
            publicPid: 'P101',
            completedScopes: ['data', 'tag'],
        });
        expect(handler.response.body.succeededPids).to.not.include(101);
    });

    it('PERF-176: verifier batch uses 1 batched preflight + minimal rawConfig=true ProblemModel.get, and ContestVerifierAddHandler checks managed problems in 1 limit(1) query', async () => {
        const pids = Array.from({ length: 50 }, (_, i) => 200 + i);
        harness.setDocuments(
            pids.map((pid) => ({
                domainId: 'system',
                docType: 10,
                docId: pid,
                pid: `P${pid}`,
                title: `P${pid}`,
                owner: 1,
                structureRevision: 1,
                authoringMode: pid === 249 ? 'managed' : undefined,
            })),
        );

        // 1) Verifier batch on 5 problems
        const batchPids = pids.slice(0, 5);
        const verifierHandler = harness.makeHandler('problem_contribution_bulk');
        await verifierHandler.post(
            { domainId: 'system' },
            batchPids,
            JSON.stringify(Object.fromEntries(batchPids.map((pid) => [String(pid), 1]))),
            8,
            '',
            '',
            'b8-verifier-batch',
            'verifier',
        );
        expect(harness.calls.documentGetMulti).to.have.lengthOf(1);
        expect(harness.calls.problemGet).to.have.lengthOf(5);
        for (const [, , projection, rawConfig] of harness.calls.problemGet) {
            expect(rawConfig).to.equal(true);
            expect(projection).to.not.include('config');
            expect(projection).to.not.include('hidden');
        }

        // 2) ContestVerifierAddHandler with 50 problems (last one managed) uses 1 DocumentModel.getMulti limit(1), 0 ProblemModel.get
        harness.calls.documentGetMulti.length = 0;
        harness.calls.problemGet.length = 0;
        const tid = new ObjectId();
        harness.setContest({ _id: tid, domainId: 'system', owner: 1, pids, title: 'Big Contest', verifiers: [] });
        const contestHandler = harness.makeHandler('contest_verifier_add');
        let rejected: any = null;
        try {
            await contestHandler.post({ domainId: 'system' }, tid, 8, 'maintainer', '', 'invite-big');
        } catch (error) {
            rejected = error;
        }
        expect(rejected?.name).to.equal('ValidationError');
        expect(harness.calls.problemGet).to.have.lengthOf(0);
        expect(harness.calls.documentGetMulti).to.have.lengthOf(1);
        expect(harness.calls.documentGetMulti[0].query).to.deep.equal({ docId: { $in: pids }, authoringMode: 'managed' });
        expect(harness.calls.documentGetMulti[0].projection).to.deep.equal(['_id']);
        expect(harness.calls.documentGetMulti[0].limit).to.equal(1);
        expect(harness.calls.contestEdit).to.have.lengthOf(0);
    });

    it('PERF-177: contest/edit hook skips sync on unchanged 0-verifier edits, still cleans up when removing last verifier, and syncContestPids batches problem mode checks', async () => {
        const contestEditHook = harness.hooks.get('contest/edit')!;
        const tid = new ObjectId();
        const pids = Array.from({ length: 80 }, (_, i) => 1001 + i);

        // 1) Unrelated metadata/auto-save edit on 0-verifier contest -> 0 syncContestCurrentPids calls
        await contestEditHook(
            { _id: tid, domainId: 'system', owner: 1, pids, verifiers: [] },
            'system',
            tid,
            null,
            { _id: tid, domainId: 'system', owner: 1, pids: [...pids], verifiers: [] },
        );
        expect(harness.calls.syncContestCurrentPids).to.have.lengthOf(0);

        // 2) Removing the last verifier STILL calls syncContestCurrentPids to clean up stale sources
        await contestEditHook(
            { _id: tid, domainId: 'system', owner: 1, pids, verifiers: [] },
            'system',
            tid,
            null,
            { _id: tid, domainId: 'system', owner: 1, pids: [...pids], verifiers: [8] },
        );
        expect(harness.calls.syncContestCurrentPids).to.have.lengthOf(1);
    });

    it('PERF-177: MongoAclRepository.listManagedProblemFlags & syncContestPids execute 0 queries on 0-verifier/dangling-pid contests and 1 batched $in query with verifiers', async () => {
        const findCalls: Array<{ filter: any; options: any }> = [];
        const findOneCalls: any[] = [];
        const storedDocs: any[] = Array.from({ length: 80 }, (_, i) => ({
            domainId: 'system',
            docType: 10,
            docId: 1001 + i,
            authoringMode: i % 10 === 0 ? 'managed' : undefined,
        }));
        const documentCollStub = {
            find(filter: any, options?: any) {
                findCalls.push({ filter, options });
                const ids: number[] = filter?.docId?.$in || [];
                const rows = storedDocs.filter((doc) => doc.domainId === filter.domainId && ids.includes(doc.docId));
                return { toArray: async () => rows.map((row) => ({ ...row })) };
            },
            async findOne(filter: any) {
                findOneCalls.push(filter);
                return storedDocs.find((doc) => doc.domainId === filter.domainId && doc.docId === filter.docId) || null;
            },
        };

        const repoPath = require.resolve('../src/repository.ts');
        const dbPath = require.resolve('../src/db.ts');
        const prevRepo = require.cache[repoPath];
        const prevDb = require.cache[dbPath];
        const originalLoad = Module._load;
        let MongoAclRepository!: typeof import('../src/repository').MongoAclRepository;
        try {
            delete require.cache[repoPath];
            require.cache[dbPath] = {
                id: dbPath,
                filename: dbPath,
                loaded: true,
                exports: { aclMutationFencesColl: {}, permitsColl: {}, permitSourcesColl: {} },
            } as NodeModule;
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === repoPath && request === 'hydrooj') {
                    return {
                        ObjectId,
                        db: {
                            collection(name: string) {
                                if (name === 'document') return documentCollStub;
                                throw new Error(`unexpected coll ${name}`);
                            },
                        },
                    };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            ({ MongoAclRepository } = require(repoPath));
        } finally {
            Module._load = originalLoad;
            if (prevRepo) require.cache[repoPath] = prevRepo;
            else delete require.cache[repoPath];
            if (prevDb) require.cache[dbPath] = prevDb;
            else delete require.cache[dbPath];
        }

        const mongoRepo = new MongoAclRepository();
        const pids80 = Array.from({ length: 80 }, (_, i) => 1001 + i);

        // Direct batched check: 1 find($in), 0 findOne
        const flags = await mongoRepo.listManagedProblemFlags('system', pids80);
        expect(findCalls).to.have.lengthOf(1);
        expect(findOneCalls).to.have.lengthOf(0);
        expect(findCalls[0].options?.projection).to.deep.equal({ docId: 1, authoringMode: 1 });
        expect(flags.get(1001)).to.equal(true);
        expect(flags.get(1002)).to.equal(false);

        // Missing pid still fails closed
        let missingErr: any = null;
        try {
            await mongoRepo.listManagedProblemFlags('system', [1001, 9999]);
        } catch (error) {
            missingErr = error;
        }
        expect(missingErr?.message).to.equal('problem system/9999 does not exist');

        // Service-level syncContestPids tests
        const { createAclService } = require('../src/service.ts') as typeof import('../src/service');
        let batchedCalls = 0;
        let singleCalls = 0;
        const sources = new Map<string, any[]>();
        const canonical = new Map<string, any>();
        const fences = new Map<string, any>();
        const locks = new Map<string, any>();
        const mirrors = new Map<string, Set<number>>();
        const pairKey = (p: any) => `${p.domainId}:${p.pid}:${p.uid}`;

        const serviceRepo: any = {
            getCanonical: async (p: any) => canonical.get(pairKey(p)) || null,
            getSources: async (p: any) => (sources.get(pairKey(p)) || []).map((x) => ({ ...x })),
            getFence: async (p: any) => fences.get(pairKey(p)) || null,
            getProblemAclMutationLock: async (p: any) => locks.get(pairKey(p)) || null,
            beginProblemAclMutation: async (lock: any) => {
                locks.set(pairKey(lock), structuredClone(lock));
                return locks.get(pairKey(lock));
            },
            clearProblemAclMutation: async (p: any) => {
                locks.delete(pairKey(p));
            },
            createFence: async (fence: any) => {
                fences.set(pairKey(fence), structuredClone(fence));
            },
            updateFence: async (p: any, _req: string, patch: any) => {
                Object.assign(fences.get(pairKey(p)), structuredClone(patch));
            },
            applySource: async (fence: any) => {
                const key = pairKey(fence);
                const rest = (sources.get(key) || []).filter(
                    (s) => s.sourceType !== fence.intent.sourceType || s.sourceId !== fence.intent.sourceId,
                );
                if (fence.intent.role) {
                    rest.push({
                        domainId: fence.domainId,
                        pid: fence.pid,
                        uid: fence.uid,
                        sourceType: fence.intent.sourceType,
                        sourceId: fence.intent.sourceId,
                        role: fence.intent.role,
                        active: true,
                        grantedBy: fence.intent.grantedBy,
                        grantedAt: new Date('2026-12-01T00:00:00Z'),
                        note: fence.intent.note,
                    });
                }
                sources.set(key, rest);
            },
            writeCanonical: async (p: any, expected: any) => {
                if (expected) canonical.set(pairKey(p), structuredClone(expected));
                else canonical.delete(pairKey(p));
            },
            writeMirror: async (p: any, maintain: boolean) => {
                const k = `${p.domainId}:${p.pid}`;
                const set = mirrors.get(k) || new Set<number>();
                if (maintain) set.add(p.uid);
                else set.delete(p.uid);
                mirrors.set(k, set);
            },
            mirrorHas: async (p: any) => mirrors.get(`${p.domainId}:${p.pid}`)?.has(p.uid) || false,
            deleteFence: async (p: any) => {
                fences.delete(pairKey(p));
            },
            listSourcesForContest: async (domainId: string, sourceId: string) =>
                [...sources.values()].flat().filter((s) => s.domainId === domainId && s.sourceType === 'contest' && s.sourceId === sourceId),
            listAclMarkers: async () => [],
            isManagedProblem: async (domainId: string, pid: number) => {
                singleCalls += 1;
                return mongoRepo.isManagedProblem(domainId, pid);
            },
            listManagedProblemFlags: async (domainId: string, pids: number[]) => {
                batchedCalls += 1;
                return mongoRepo.listManagedProblemFlags(domainId, pids);
            },
        };

        const service = createAclService(serviceRepo);

        // Case A: 80 problems + 1 dangling deleted pid (9999) + 0 verifiers -> 0 problem-mode queries, succeeds!
        findCalls.length = 0;
        findOneCalls.length = 0;
        const zeroRes = await service.syncContestPids('system', 'c-zero', [], [...pids80, 9999], [], 1, 'sync-zero');
        expect(zeroRes).to.deep.equal({ added: 0, removed: 0 });
        expect(batchedCalls).to.equal(0);
        expect(singleCalls).to.equal(0);
        expect(findCalls).to.have.lengthOf(0);
        expect(findOneCalls).to.have.lengthOf(0);

        // Case B: 80 problems + 1 verifier -> 1 batched $in query, 0 per-pid isManagedProblem calls!
        const withVerifier = await service.syncContestPids(
            'system',
            'c-one',
            [],
            pids80,
            [{ uid: 8, role: 'verifier' }],
            1,
            'sync-one',
        );
        expect(withVerifier).to.deep.equal({ added: 80, removed: 0 });
        expect(batchedCalls).to.equal(1);
        expect(singleCalls).to.equal(0);
        expect(findCalls).to.have.lengthOf(1);
        expect(findOneCalls).to.have.lengthOf(0);
    });

    it('batches MyVerifyInboxHandler contest & training lookups into <=2 projected DocumentModel.getMulti queries with 0 ContestModel.get/TrainingModel.get calls', async () => {
        const prevHydro = (global as any).Hydro;
        const contestIds = Array.from({ length: 20 }, () => new ObjectId());
        const extraCollabContestIds = Array.from({ length: 5 }, () => new ObjectId());
        const practiceIds = Array.from({ length: 5 }, () => new ObjectId());
        const now = new Date();
        for (const [i, id] of [...contestIds, ...extraCollabContestIds].entries()) {
            harness.setContest({
                _id: id,
                docId: id,
                domainId: 'system',
                docType: 30,
                title: `Contest ${i}`,
                rule: i % 2 === 0 ? 'oi' : 'homework',
                beginAt: now,
                endAt: new Date(now.getTime() + 3600_000),
                content: 'heavy contest content',
            });
        }
        for (const [i, id] of practiceIds.entries()) {
            harness.setTraining({
                _id: id,
                docId: id,
                domainId: 'system',
                docType: 40,
                title: `Practice ${i}`,
                kind: 'problem_set',
                dag: [{ _id: 1, pids: [1, 2] }],
                content: 'heavy training content',
            });
        }
        const permits = [
            ...contestIds.map((id, i) => ({ _id: new ObjectId(), pid: 100 + i, uid: 1, role: 'verifier', grantedBy: 2, grantedAt: now, viaContest: id })),
            { _id: new ObjectId(), pid: 200, uid: 1, role: 'verifier', grantedBy: 2, grantedAt: now, viaContest: practiceIds[0] },
        ];
        harness.setInboxRows(permits, []);
        (global as any).Hydro = {
            model: {
                teachCollaborator: {
                    async listActiveForUser() {
                        return [
                            ...extraCollabContestIds.map((id) => ({
                                _id: new ObjectId(),
                                domainId: 'system',
                                docType: 30 as const,
                                docId: id,
                                uid: 1,
                                preset: 'verifier',
                                capabilities: ['view_set', 'verify_set'],
                                syncProblemVerify: true,
                                source: 'direct',
                                revision: 1,
                                grantedBy: 2,
                                grantedAt: now,
                                updatedAt: now,
                            })),
                            ...practiceIds.map((id) => ({
                                _id: new ObjectId(),
                                domainId: 'system',
                                docType: 40 as const,
                                docId: id,
                                uid: 1,
                                preset: 'verifier',
                                capabilities: ['view_set', 'verify_set'],
                                syncProblemVerify: true,
                                source: 'direct',
                                revision: 1,
                                grantedBy: 2,
                                grantedAt: now,
                                updatedAt: now,
                            })),
                        ];
                    },
                },
            },
        };
        try {
            const handler = harness.makeHandler('my_verify_inbox');
            await handler.get({ domainId: 'system' });

            expect(harness.calls.contestGet).to.have.lengthOf(0);
            expect(harness.calls.trainingGet).to.have.lengthOf(0);
            expect(harness.calls.documentGetMulti.length).to.be.at.most(2);
            expect(harness.calls.documentGetMulti.length).to.equal(2);
            for (const call of harness.calls.documentGetMulti) {
                expect(call.projection).to.be.an('array');
                expect(call.projection).to.not.include('content');
                expect(call.projection).to.not.include('dag');
                expect(call.projection).to.not.include('config');
            }
            expect(handler.response.body.teachCollaborations).to.have.lengthOf(10);
            expect(handler.response.body.tdict[contestIds[0].toHexString()]?.title).to.equal('Contest 0');
            expect(handler.response.body.tdict[practiceIds[0].toHexString()]?.title).to.equal('Practice 0');
        } finally {
            (global as any).Hydro = prevHydro;
        }
    });
});
