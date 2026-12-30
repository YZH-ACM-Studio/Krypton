import { createRequire } from 'node:module';
import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import { withContestEditBoundary } from 'hydrooj/src/lib/contest-edit-boundary';

const framework = require('../../../framework/framework');
const Module = require('module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

class TestPermissionError extends Error {
    name = 'PermissionError';
}

const calls = {
    contestGet: [] as any[],
    documentGetMulti: [] as any[],
    permitFind: [] as any[],
    permitList: [] as any[],
    problemGet: [] as any[],
    refreshAcl: [] as any[],
    viewableProblemLists: [] as any[],
    maintain: [] as any[],
    manageCollaborators: [] as any[],
    manageContributions: [] as any[],
    manageMaintainers: [] as any[],
    publish: [] as any[],
    message: [] as any[],
    oplog: [] as any[],
    grant: [] as any[],
    revoke: [] as any[],
    contributionAssign: [] as any[],
    contributionList: [] as any[],
    contributionRevoke: [] as any[],
    contributionStatus: [] as any[],
    contributionUserList: [] as any[],
    writeClaim: [] as any[],
    userGet: [] as any[],
    userList: [] as any[],
};

const permitId = new ObjectId();
const contestId = new ObjectId();
const pdoc = { domainId: 'system', docId: 42, pid: 42, owner: 1, title: 'P42' };
let stableProblemResults: any[] = [];
let inboxPermits: any[] = [];
let maintainResults: boolean[] = [];
let manageCollaboratorResults: boolean[] = [];
let manageContributionResults: boolean[] = [];
let manageMaintainerResults: boolean[] = [];
let publishResults: boolean[] = [];
let permitRow: any = null;
let permitRows: any[] | null = null;
let permitFindOneResults: any[] = [];
let rawProblemResults: any[] = [];
let permitSourceRows: any[] = [];
let rosterProvider: () => Promise<any[]> = async () => [];
let contributionRows: any[] = [];
let contributionAssignFailures: Array<Error | null> = [];
const assignedIds = new Set<string>();
let grantFailures: Array<Error | null> = [];
let userGetResults: any[] = [];
let userListOverride: ((uids: number[]) => Record<number, any>) | null = null;

function rowsMatchingTargets(rows: any[], filter: any) {
    const targetUids = filter.uid?.$in;
    return rows.filter(
        (row) => row.domainId === filter.domainId && row.pid === filter.pid && (!targetUids || targetUids.includes(row.uid)) && row.active !== false,
    );
}

const permitsColl = {
    async findOne(filter: any) {
        calls.permitFind.push(filter);
        if (permitFindOneResults.length) return permitFindOneResults.shift();
        return (
            permitRow || {
                _id: permitId,
                domainId: 'system',
                pid: 42,
                uid: 8,
                active: true,
                role: 'verifier',
            }
        );
    },
    find(filter: any) {
        calls.permitFind.push(filter);
        const defaultRow = {
            _id: permitId,
            domainId: 'system',
            pid: 42,
            uid: 8,
            active: true,
            role: 'verifier',
        };
        const rows = rowsMatchingTargets(permitRows ?? [permitRow || defaultRow], filter);
        return {
            project() {
                return {
                    async toArray() {
                        return rows;
                    },
                };
            },
        };
    },
};

const permitSourcesColl = {
    find(filter: any) {
        const rows = rowsMatchingTargets(permitSourceRows, filter);
        return {
            project() {
                return {
                    async toArray() {
                        return rows;
                    },
                };
            },
        };
    },
};

const permitsModel = {
    async grant(...args: any[]) {
        calls.grant.push(args);
        const failure = grantFailures.shift();
        if (failure) throw failure;
        return { active: true };
    },
    async grantBulkViaContest(..._args: unknown[]) {
        throw new Error('unexpected contest grant');
    },
    async listForProblem(...args: any[]) {
        calls.permitList.push(args);
        return rosterProvider();
    },
    async listForUser(...args: any[]) {
        calls.permitList.push(args);
        return inboxPermits;
    },
    async assignContributionWithResult(input: any) {
        calls.contributionAssign.push(input);
        const failure = contributionAssignFailures.shift();
        if (failure) throw failure;
        const applied = !assignedIds.has(input.requestId);
        assignedIds.add(input.requestId);
        return { doc: input, applied };
    },
    async listContributionsForProblem(...args: any[]) {
        calls.contributionList.push(args);
        return contributionRows;
    },
    async listContributionsForUser(...args: any[]) {
        calls.contributionUserList.push(args);
        return contributionRows;
    },
    async revokeContribution(input: any) {
        calls.contributionRevoke.push(input);
        return input;
    },
    async setContributionStatus(input: any) {
        calls.contributionStatus.push(input);
        return input;
    },
    async revoke(...args: any[]) {
        calls.revoke.push(args);
        return true;
    },
    async revokeContestUser() {
        throw new Error('unexpected contest revoke');
    },
    async syncContestCurrentPids() {
        throw new Error('unexpected contest sync');
    },
};

const hydroojStub = {
    ...framework,
    ContestModel: {
        async get(...args: any[]) {
            calls.contestGet.push(args);
            return {
                _id: contestId,
                domainId: 'system',
                owner: 1,
                pids: [42],
                title: 'C',
                verifiers: [],
            };
        },
        async edit() {
            throw new Error('unexpected contest edit');
        },
    },
    ContestNotFoundError: class ContestNotFoundError extends Error {
        name = 'ContestNotFoundError';
    },
    DocumentModel: {
        TYPE_PROBLEM: 10,
        TYPE_CONTEST: 30,
        TYPE_TRAINING: 40,
        getMulti(domainId: string, docType: number, query: any = {}, projection?: any) {
            calls.documentGetMulti.push([domainId, docType, query, projection]);
            const requestedIds: number[] | null = Array.isArray(query?.docId?.$in) ? query.docId.$in : null;
            const source = requestedIds
                ? requestedIds
                      .map((pid) => (rawProblemResults.length ? rawProblemResults.shift() : { ...pdoc, docId: pid }))
                      .filter(Boolean)
                : [rawProblemResults.length ? rawProblemResults.shift() : pdoc].filter(Boolean);
            let rows = source.filter((doc: any) => {
                if (!doc) return false;
                if (doc.domainId !== undefined && doc.domainId !== domainId) return false;
                if (requestedIds && !requestedIds.includes(doc.docId)) return false;
                if (query?.authoringMode !== undefined && doc.authoringMode !== query.authoringMode) return false;
                return true;
            });
            const chain = {
                project(_fields?: any) {
                    return chain;
                },
                limit(count: number) {
                    rows = rows.slice(0, count);
                    return chain;
                },
                async toArray() {
                    return rows.slice();
                },
            };
            return chain;
        },
    },
    Handler: framework.Handler,
    NotFoundError: Error,
    ObjectId,
    OplogModel: {
        async log(...args: any[]) {
            calls.oplog.push(args);
        },
    },
    param: framework.param,
    PERM: {
        PERM_EDIT_CONTEST: 1n,
        PERM_VIEW_CONTEST: 2n,
        PERM_VIEW_PROBLEM: 4n,
    },
    PermissionError: TestPermissionError,
    PRIV: { PRIV_USER_PROFILE: 1 },
    PrivilegeError: Error,
    ProblemModel: {
        PROJECTION_LIST: {},
        async get(...args: any[]) {
            calls.problemGet.push(args);
            return rawProblemResults.length ? rawProblemResults.shift() : pdoc;
        },
        async getList() {
            return {};
        },
        async getViewableAuthorized(...args: any[]) {
            calls.problemGet.push(args);
            return stableProblemResults.length ? stableProblemResults.shift() : pdoc;
        },
        async getListViewableAuthorized(...args: any[]) {
            calls.viewableProblemLists.push(args);
            return Object.fromEntries(stableProblemResults.map((doc) => [doc.docId, doc]));
        },
        async refreshProblemAcl(...args: any[]) {
            calls.refreshAcl.push(args);
            return undefined;
        },
        assertProblemAclDomain() {},
        canMaintainProblem(...args: any[]) {
            calls.maintain.push(args);
            return maintainResults.length ? maintainResults.shift() : true;
        },
        canManageProblemCollaborators(...args: any[]) {
            calls.manageCollaborators.push(args);
            return manageCollaboratorResults.length ? manageCollaboratorResults.shift() : true;
        },
        canManageProblemContributions(...args: any[]) {
            calls.manageContributions.push(args);
            return manageContributionResults.length ? manageContributionResults.shift() : true;
        },
        canManageProblemMaintainers(...args: any[]) {
            calls.manageMaintainers.push(args);
            return manageMaintainerResults.length ? manageMaintainerResults.shift() : true;
        },
        canPublishProblem(...args: any[]) {
            calls.publish.push(args);
            return publishResults.length ? publishResults.shift() : true;
        },
        async withAuthorizedWriteClaim(...args: any[]) {
            calls.writeClaim.push(args.slice(0, 4).concat(args[5]));
            const work = args[4];
            const requestId = args[5]?.requestId || 'generated-claim';
            return work({
                domainId: args[0],
                pid: args[1],
                actor: 1,
                requestId,
                capability: args[5]?.capability || 'maintain',
                state: 'active',
            });
        },
    },
    Types: framework.Types,
    UserModel: {
        async getById(...args: any[]) {
            calls.userGet.push(args);
            return userGetResults.length ? userGetResults.shift() : { _id: args[1] };
        },
        async getList(...args: any[]) {
            calls.userList.push(args);
            if (userListOverride) return userListOverride(args[1] || []);
            return Object.fromEntries((args[1] || []).map((uid: number) => [uid, { _id: uid, uname: `u${uid}` }]));
        },
    },
    ValidationError: Error,
};

const handlerPath = require.resolve('../src/handler.ts');
const dbPath = require.resolve('../src/db.ts');
const modelPath = require.resolve('../src/model.ts');
const previousDbCache = require.cache[dbPath];
const previousModelCache = require.cache[modelPath];
const originalLoad = Module._load;
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { permitsColl, permitSourcesColl },
} as NodeModule;
require.cache[modelPath] = {
    id: modelPath,
    filename: modelPath,
    loaded: true,
    exports: { permitsModel },
} as NodeModule;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj') return hydroojStub;
    if (request === '@hydrooj/utils') {
        return {
            Logger: class {
                error() {}
                info() {}
                warn() {}
            },
        };
    }
    if (request === 'hydrooj/src/model/message') {
        return {
            __esModule: true,
            default: {
                FLAG_UNREAD: 1,
                async send(...args: any[]) {
                    calls.message.push(args);
                    return undefined;
                },
            },
        };
    }
    if (request === 'hydrooj/src/handler/contest') {
        return { hideAssignRestrictedContest: async () => undefined };
    }
    if (request === 'hydrooj/src/model/problem-access') {
        return {
            canMaintainProblem: (...args: any[]) => {
                calls.maintain.push(args);
                return maintainResults.length ? maintainResults.shift() : true;
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let applyHandlers: (ctx: any) => void;
const hooks = new Map<string, (...args: unknown[]) => Promise<void>>();
try {
    delete require.cache[handlerPath];
    ({ applyHandlers } = require(handlerPath));
    require('../src/hooks').attachHooks({ on: (event: string, callback: (...args: unknown[]) => Promise<void>) => hooks.set(event, callback) });
} finally {
    Module._load = originalLoad;
    if (previousDbCache) require.cache[dbPath] = previousDbCache;
    else delete require.cache[dbPath];
    if (previousModelCache) require.cache[modelPath] = previousModelCache;
    else delete require.cache[modelPath];
}

const routes = new Map<string, any>();
applyHandlers({
    Route(name: string, _path: string, HandlerClass: any) {
        routes.set(name, HandlerClass);
    },
});

function makeHandler(route: string) {
    const HandlerClass = routes.get(route);
    const handler = Object.create(HandlerClass.prototype);
    Object.assign(handler, {
        domain: { _id: 'system' },
        response: { body: undefined },
        request: { body: {} },
        user: {
            _id: 1,
            uname: 'root',
            hasPerm: () => true,
            hasPriv: () => true,
            own: () => true,
        },
    });
    return handler as any;
}

function readCount() {
    return (
        calls.contestGet.length +
        calls.documentGetMulti.length +
        calls.permitFind.length +
        calls.permitList.length +
        calls.contributionList.length +
        calls.contributionUserList.length +
        calls.problemGet.length +
        calls.viewableProblemLists.length +
        calls.userGet.length +
        calls.userList.length
    );
}

async function capture(run: () => Promise<unknown>) {
    try {
        await run();
        return null;
    } catch (error) {
        return error as Error;
    }
}

beforeEach(() => {
    for (const entries of Object.values(calls)) entries.length = 0;
    stableProblemResults = [];
    inboxPermits = [];
    maintainResults = [];
    manageCollaboratorResults = [];
    manageContributionResults = [];
    manageMaintainerResults = [];
    publishResults = [];
    permitRow = null;
    permitRows = null;
    permitFindOneResults = [];
    rawProblemResults = [];
    permitSourceRows = [];
    rosterProvider = async () => [];
    contributionRows = [];
    contributionAssignFailures = [];
    assignedIds.clear();
    grantFailures = [];
    userGetResults = [];
});

describe('contest verifier invitation', () => {
    it('finishes an in-flight invitation before removing the same verifier', async (t) => {
        const current = await hydroojStub.ContestModel.get();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const access = new Set<number>();
        const operations: string[] = [];
        t.mock.method(hydroojStub.ContestModel, 'get', async () => ({ ...current }));
        t.mock.method(hydroojStub.ContestModel, 'edit', async (_domainId, _tid, patch) => Object.assign(current, patch));
        t.mock.method(permitsModel, 'grantBulkViaContest', async () => {
            started.resolve();
            await release.promise;
            operations.push('grant');
            access.add(42);
        });
        t.mock.method(permitsModel, 'revokeContestUser', async () => {
            operations.push('revoke');
            access.clear();
        });
        const invitation = makeHandler('contest_verifier_add').post({}, contestId, 8, 'verifier', '', 'invite');
        await started.promise;
        const removal = makeHandler('contest_verifier_remove').post({}, contestId, 8, 'remove');
        await new Promise<void>((resolve) => setImmediate(resolve));
        release.resolve();
        await Promise.all([invitation, removal]);
        expect(operations).to.deep.equal(['grant', 'revoke']);
        expect(current.verifiers).to.deep.equal([]);
        expect(access.size).to.equal(0);
    });

    it('reads the committed problem list after waiting for a concurrent contest edit', async (t) => {
        const current = { ...await hydroojStub.ContestModel.get(), verifiers: [8] };
        t.mock.method(hydroojStub.ContestModel, 'get', async () => ({ ...current }));
        const grant = t.mock.method(permitsModel, 'grantBulkViaContest', async () => undefined);
        const release = Promise.withResolvers<void>();
        const edit = withContestEditBoundary('system', contestId, async () => {
            await release.promise;
            current.pids = [43];
        });
        const invitation = makeHandler('contest_verifier_add').post({}, contestId, 8, 'verifier', '', 'invite');
        release.resolve();
        await Promise.all([edit, invitation]);
        expect(grant.mock.calls[0].arguments[1]).to.deep.equal([43]);
    });

    it('sends the requested grant once, with the inviter and note, then notifies after successful retry', async (t) => {
        const current = { ...(await hydroojStub.ContestModel.get()), assign: [3] };
        t.mock.method(hydroojStub.ContestModel, 'get', async () => current);
        const edit = t.mock.method(hydroojStub.ContestModel, 'edit', async (domainId, tid, patch) => {
            const previous = { ...current };
            Object.assign(current, patch);
            await hooks.get('contest/edit')!(current, domainId, tid, current, previous);
            return current;
        });
        const sync = t.mock.method(permitsModel, 'syncContestCurrentPids', async () => undefined);
        const grant = t.mock.method(permitsModel, 'grantBulkViaContest', async () => undefined);
        const failure = new Error('interrupted grant');
        grant.mock.mockImplementationOnce(async () => {
            throw failure;
        });
        const handler = makeHandler('contest_verifier_add');
        handler.user._id = 7;
        handler.user.own = () => false;
        const invite = () => handler.post({ domainId: 'system' }, contestId, 8, 'maintainer', 'check limits', 'invite-1');
        expect(await capture(invite)).to.equal(failure);
        expect(calls.message).to.deep.equal([]);
        await invite();
        expect(current.verifiers).to.deep.equal([8]);
        expect(current.assign).to.deep.equal([3, 8]);
        expect(edit.mock.callCount()).to.equal(1);
        expect(sync.mock.callCount()).to.equal(0);
        expect(grant.mock.callCount()).to.equal(2);
        for (const call of grant.mock.calls) {
            expect(call.arguments).to.deep.equal(['system', [42], 8, 'maintainer', 7, contestId, { requestId: 'invite-1', note: 'check limits' }]);
        }
        expect(calls.message).to.have.length(1);
        expect(calls.message[0].slice(0, 2)).to.deep.equal([7, 8]);
        expect(calls.message[0][2]).to.include('比赛维护者').and.include('check limits');
        await hooks.get('contest/edit')!({ ...current, pids: [42, 43] }, 'system', contestId, null, current);
        expect(sync.mock.callCount()).to.equal(1);
    });

    it('rejects a managed maintainer before changing the contest roster', async (t) => {
        rawProblemResults = [{ ...pdoc, authoringMode: 'managed' }];
        const edit = t.mock.method(hydroojStub.ContestModel, 'edit');
        const grant = t.mock.method(permitsModel, 'grantBulkViaContest');
        const handler = makeHandler('contest_verifier_add');
        expect(await capture(() => handler.post({ domainId: 'system' }, contestId, 8, 'maintainer', '', undefined))).to.be.instanceOf(Error);
        expect(edit.mock.callCount()).to.equal(0);
        expect(grant.mock.callCount()).to.equal(0);
        expect(calls.message).to.deep.equal([]);
    });
});

describe('permit handler authoritative domain boundary', () => {
    const forged = { domainId: 'evil' };
    const spoofedCalls: Array<[string, (handler: any) => Promise<unknown>]> = [
        ['problem_permit_grant GET', (handler) => handler.get(forged, 42)],
        ['problem_permit_grant POST', (handler) => handler.post(forged, 42, 8, undefined, 'verifier', '', undefined)],
        ['problem_permit_revoke POST', (handler) => handler.post(forged, 42, permitId, undefined)],
        ['problem_contribution GET', (handler) => handler.get(forged, 42)],
        ['problem_contribution POST', (handler) => handler.post(forged, 42, 8, 'data', '', 'assign-data')],
        ['problem_contribution_revoke POST', (handler) => handler.post(forged, 42, 8, 'data', 'revoke-data')],
        ['problem_contribution_bulk POST', (handler) => handler.post(forged, [42], '{"42":0}', 8, 'data', '', 'bulk-data')],
        ['problem_contribution_status POST', (handler) => handler.post(forged, 42, 'data', 'completed', undefined, 'complete-data')],
        ['contest_verifier_add POST', (handler) => handler.post(forged, contestId, 8, 'verifier', '', undefined)],
        ['contest_verifier_remove POST', (handler) => handler.post(forged, contestId, 8, undefined)],
        ['my_verify_inbox GET', (handler) => handler.get(forged)],
    ];

    for (const [name, invoke] of spoofedCalls) {
        it(`rejects forged domain before reads or writes: ${name}`, async () => {
            const route = name.split(' ')[0];
            const error = await capture(() => invoke(makeHandler(route)));
            expect(error?.name).to.equal('PermissionError');
            expect(readCount()).to.equal(0);
            expect(calls.revoke).to.have.lengthOf(0);
        });
    }

    it('binds contribution assignment and revocation to the exact contributions claim', async () => {
        const assign = makeHandler('problem_contribution');
        stableProblemResults = [pdoc];
        rawProblemResults = [pdoc];
        await assign.post({ domainId: 'system' }, 42, 8, 'data', 'prepare cases', 'assign-data');

        expect(calls.writeClaim[0]).to.deep.equal([
            'system',
            42,
            assign.user,
            'contribution-assign',
            { requestId: 'acl:problem-contribution-assign:system:42:8:data:assign-data', capability: 'contributions' },
        ]);
        expect(calls.contributionAssign[0]).to.deep.include({
            domainId: 'system',
            pid: 42,
            uid: 8,
            scope: 'data',
            actor: 1,
            note: 'prepare cases',
            requestId: 'acl:problem-contribution-assign:system:42:8:data:assign-data',
            writeClaimRequestId: 'acl:problem-contribution-assign:system:42:8:data:assign-data',
        });

        const revoke = makeHandler('problem_contribution_revoke');
        stableProblemResults = [pdoc];
        rawProblemResults = [pdoc];
        await revoke.post({ domainId: 'system' }, 42, 8, 'data', 'revoke-data');

        expect(calls.writeClaim[1]).to.deep.equal([
            'system',
            42,
            revoke.user,
            'contribution-revoke',
            { requestId: 'acl:problem-contribution-revoke:system:42:8:data:revoke-data', capability: 'contributions' },
        ]);
        expect(calls.contributionRevoke[0]).to.deep.include({
            domainId: 'system',
            pid: 42,
            uid: 8,
            scope: 'data',
            actor: 1,
            requestId: 'acl:problem-contribution-revoke:system:42:8:data:revoke-data',
            writeClaimRequestId: 'acl:problem-contribution-revoke:system:42:8:data:revoke-data',
        });
    });

    it('lets an active assignee complete only their own contribution without delegating', async () => {
        const status = makeHandler('problem_contribution_status');
        stableProblemResults = [pdoc];
        contributionRows = [{ domainId: 'system', pid: 42, uid: 1, scope: 'tag', active: true, status: 'pending' }];

        await status.post({ domainId: 'system' }, 42, 'tag', 'completed', undefined, 'complete-tag');

        expect(calls.writeClaim[0]).to.deep.equal([
            'system',
            42,
            status.user,
            'contribution-status',
            { requestId: 'acl:problem-contribution-status:system:42:1:tag:completed:complete-tag', capability: 'tag' },
        ]);
        expect(calls.contributionStatus[0]).to.deep.include({
            domainId: 'system',
            pid: 42,
            uid: 1,
            scope: 'tag',
            status: 'completed',
            actor: 1,
            requestId: 'acl:problem-contribution-status:system:42:1:tag:completed:complete-tag',
            writeClaimRequestId: 'acl:problem-contribution-status:system:42:1:tag:completed:complete-tag',
        });

        const contributor = makeHandler('problem_contribution');
        stableProblemResults = [pdoc];
        manageContributionResults = [false];
        const denied = await capture(() => contributor.post({ domainId: 'system' }, 42, 8, 'data', '', 'delegate-data'));
        expect(denied?.name).to.equal('PermissionError');
        expect(calls.contributionAssign).to.deep.equal([]);
        expect(calls.writeClaim).to.have.length(1);
    });

    it('preflights every selected problem before a contribution batch writes anything', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        rawProblemResults = [
            { ...pdoc, structureRevision: 2 },
            { ...pdoc, docId: 43, pid: 'P43', structureRevision: 4 },
        ];
        manageContributionResults = [true, false];

        const denied = await capture(() =>
            handler.post({ domainId: 'system' }, [42, 43], '{"42":2,"43":4}', 8, 'data,tag', 'check both', 'batch-preflight'),
        );

        expect(denied?.name).to.equal('PermissionError');
        expect(calls.contributionAssign).to.deep.equal([]);
        expect(calls.writeClaim).to.deep.equal([]);
    });

    it('rejects a missing target or stale revision before a batch claim is acquired', async () => {
        const missingTarget = makeHandler('problem_contribution_bulk');
        userGetResults = [null];
        const missingError = await capture(() => missingTarget.post({ domainId: 'system' }, [42], '{"42":0}', 8, 'data', '', 'batch-missing-user'));
        expect(missingError).to.be.instanceOf(Error);
        expect(calls.documentGetMulti).to.deep.equal([]);
        expect(calls.problemGet).to.deep.equal([]);
        expect(calls.writeClaim).to.deep.equal([]);

        const stale = makeHandler('problem_contribution_bulk');
        rawProblemResults = [{ ...pdoc, structureRevision: 3 }];
        const staleError = await capture(() => stale.post({ domainId: 'system' }, [42], '{"42":2}', 8, 'data', '', 'batch-stale'));
        expect(staleError).to.be.instanceOf(Error);
        expect(calls.contributionAssign).to.deep.equal([]);
        expect(calls.writeClaim).to.deep.equal([]);
    });

    it('derives the same per-scope mutation id when an identical batch request is retried', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const version = { ...pdoc, structureRevision: 2 };
        rawProblemResults = [version, version, version, version];

        await handler.post({ domainId: 'system' }, [42], '{"42":2}', 8, 'data', '', 'batch-retry');
        await handler.post({ domainId: 'system' }, [42], '{"42":2}', 8, 'data', '', 'batch-retry');

        expect(calls.contributionAssign).to.have.length(2);
        expect(calls.contributionAssign[0].requestId).to.equal(calls.contributionAssign[1].requestId);
        expect(calls.contributionAssign[0].requestId).to.equal('acl:problem-contribution-assign:system:42:8:data:batch-retry');
        expect(calls.message).to.have.length(1);
    });

    it('retries only unfinished scopes in one batch and notifies only newly assigned scopes', async () => {
        const run = async (scopes?: string, scopesByPid?: string) => {
            const handler = makeHandler('problem_contribution_bulk');
            await handler.post({
                domainId: 'system',
                pids: '42,43',
                expectedRevisions: '{"42":2,"43":4}',
                uid: '8',
                scopes,
                scopesByPid,
                note: 'check both',
                requestId: 'same-batch',
            });
            return handler.response.body;
        };
        const a = { ...pdoc, pid: 'P42', structureRevision: 2 };
        const b = { ...pdoc, docId: 43, pid: 'P43', title: 'P43', structureRevision: 4 };
        rawProblemResults = [a, b, a, b];
        contributionAssignFailures = [null, new Error('tag failed'), new Error('data failed')];
        const partial = await run('data,tag');
        expect(partial.failed.map(({ pid, completedScopes, scope }) => [pid, completedScopes, scope])).to.deep.equal([
            [42, ['data'], 'tag'],
            [43, [], 'data'],
        ]);
        expect(calls.writeClaim).to.have.length(2);
        expect(calls.message).to.have.length(1);
        expect(calls.message[0][2]).to.include('P42 P42：数据');
        rawProblemResults = [a, b, a, b];
        const retry = await run(undefined, '{"42":"tag","43":"data,tag"}');
        expect(retry).to.deep.equal({ success: true, succeededPids: [42, 43], failed: [], requestId: 'same-batch' });
        expect(calls.contributionAssign.slice(3).map(({ pid, scope }) => [pid, scope])).to.deep.equal([[42, 'tag'], [43, 'data'], [43, 'tag']]);
        expect(calls.message).to.have.length(2);
        expect(calls.message[1][2]).to.include('P42 P42：标签').and.include('P43 P43：数据、标签').and.not.include('P42 P42：数据');
        rawProblemResults = [a, b, a, b];
        expect(await run('data,tag')).to.deep.equal(retry);
        expect(calls.message).to.have.length(2);
    });

    it('rejects ambiguous or mismatched per-problem scopes before any claim', async () => {
        for (const [scopes, role, byPid] of [
            ['data', undefined, '{"42":"tag"}'],
            [undefined, 'verifier', '{"42":"tag"}'],
            [undefined, undefined, '{"43":"tag"}'],
            [undefined, undefined, '{"42":"maintainer"}'],
            [undefined, undefined, '{"42":"data","43":"tag"}'],
            [undefined, undefined, '{'],
        ]) {
            const handler = makeHandler('problem_contribution_bulk');
            expect(await capture(() => handler.post({}, [42], '{"42":0}', 8, scopes, '', 'mixed', role, byPid))).to.be.instanceOf(Error);
        }
        expect(calls.writeClaim).to.deep.equal([]);
        expect(calls.message).to.deep.equal([]);
    });

    it('skips duplicate direct assignment notifications on request replay', async () => {
        const handler = makeHandler('problem_contribution');
        await handler.post({ domainId: 'system' }, 42, 8, 'data', '', 'one-assignment');
        await handler.post({ domainId: 'system' }, 42, 8, 'data', '', 'one-assignment');
        expect(calls.message).to.have.length(1);
    });

    it('preserves exact partial results and adds one canonical error without exposing internal failure messages', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const p42 = { ...pdoc, structureRevision: 2 };
        const p43 = { ...pdoc, docId: 43, pid: 'P43', title: 'P43', structureRevision: 4 };
        rawProblemResults = [p42, p43, p42, p43];
        contributionAssignFailures = [null, null, new Error('simulated database failure')];

        await handler.post({ domainId: 'system' }, [42, 43], '{"42":2,"43":4}', 8, 'data,tag', 'check both', 'batch-partial');

        expect(handler.response.status).to.equal(500);
        expect(handler.response.body).to.deep.include({ success: false, requestId: 'batch-partial', succeededPids: [42] });
        expect(handler.response.body.failed).to.deep.equal([
            {
                pid: 43,
                publicPid: 'P43',
                completedScopes: [],
                scope: 'data',
                message: handler.response.body.error.message,
            },
        ]);
        expect(handler.response.body.error).to.deep.include({
            name: 'ProblemContributionBatchError',
            errorCode: 'ProblemContributionBatchError',
            code: 500,
            status: 500,
            params: ['batch-partial', 'P43/data'],
        });
        expect(handler.response.body.error.message).not.to.include('simulated database failure');
        expect(calls.contributionAssign.map((input) => [input.pid, input.scope])).to.deep.equal([
            [42, 'data'],
            [42, 'tag'],
            [43, 'data'],
        ]);
    });

    it('bulk assigns canonical direct verifiers to both regular and managed problems', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const regular = { ...pdoc, structureRevision: 2 };
        const managed = { ...pdoc, docId: 43, pid: 'P43', title: 'P43', structureRevision: 4, authoringMode: 'managed' };
        rawProblemResults = [regular, managed, regular, managed];
        permitRows = [];
        manageMaintainerResults = [false, false];

        await handler.post({ domainId: 'system' }, [42, 43], '{"42":2,"43":4}', 8, '', 'read-only review', 'batch-verifier', 'verifier');

        expect(handler.response.body).to.deep.equal({
            success: true,
            requestId: 'batch-verifier',
            results: [
                { pid: 42, publicPid: '42', status: 'applied' },
                { pid: 43, publicPid: 'P43', status: 'applied' },
            ],
            retryPids: [],
        });
        expect(calls.grant.map((args) => [args[1], args[2], args[3], args[4], args[5].note])).to.deep.equal([
            [42, 8, 'verifier', 1, 'read-only review'],
            [43, 8, 'verifier', 1, 'read-only review'],
        ]);
        expect(calls.writeClaim.map((entry) => [entry[1], entry[3], entry[4].capability])).to.deep.equal([
            [42, 'permit-grant', 'collaborators'],
            [43, 'permit-grant', 'collaborators'],
        ]);
        expect(calls.message).to.have.length(1);
        expect(calls.message[0][2]).to.include('42 P42');
        expect(calls.message[0][2]).to.include('P43 P43');
    });

    it('reports existing verifier and higher roles without writing or downgrading them', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const p42 = { ...pdoc, structureRevision: 1 };
        const p43 = { ...pdoc, docId: 43, pid: 'P43', structureRevision: 1 };
        const p44 = { ...pdoc, docId: 44, pid: 'P44', structureRevision: 1 };
        const p45 = { ...pdoc, docId: 45, pid: 'P45', owner: 8, structureRevision: 1 };
        rawProblemResults = [p42, p43, p44, p45, p42, p43, p44, p45];
        permitRows = [{ domainId: 'system', pid: 42, uid: 8, active: true, role: 'verifier' }];
        permitSourceRows = [
            { domainId: 'system', pid: 43, uid: 8, active: true, role: 'author' },
            { domainId: 'system', pid: 44, uid: 8, active: true, role: 'maintainer' },
        ];

        await handler.post({ domainId: 'system' }, [42, 43, 44, 45], '{"42":1,"43":1,"44":1,"45":1}', 8, '', '', 'batch-existing-roles', 'verifier');

        expect(handler.response.body.results).to.deep.equal([
            { pid: 42, publicPid: '42', status: 'already-present' },
            { pid: 43, publicPid: 'P43', status: 'conflict-higher-role' },
            { pid: 44, publicPid: 'P44', status: 'conflict-higher-role' },
            { pid: 45, publicPid: 'P45', status: 'conflict-higher-role' },
        ]);
        expect(handler.response.body.retryPids).to.deep.equal([]);
        expect(calls.grant).to.deep.equal([]);
    });

    it('returns an exact retry set when a verifier batch partially fails', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const p42 = { ...pdoc, structureRevision: 1 };
        const p43 = { ...pdoc, docId: 43, pid: 'P43', structureRevision: 1 };
        rawProblemResults = [p42, p43, p42, p43];
        permitRows = [];
        grantFailures = [null, new Error('database secret must not escape')];

        await handler.post({ domainId: 'system' }, [42, 43], '{"42":1,"43":1}', 8, '', '', 'batch-verifier-partial', 'verifier');

        expect(handler.response.status).to.equal(207);
        expect(handler.response.body).to.deep.equal({
            success: false,
            requestId: 'batch-verifier-partial',
            results: [
                { pid: 42, publicPid: '42', status: 'applied' },
                { pid: 43, publicPid: 'P43', status: 'failed' },
            ],
            retryPids: [43],
        });
        expect(JSON.stringify(handler.response.body)).not.to.include('database secret');
        expect(calls.oplog.at(-1)).to.deep.equal([
            handler,
            'problem.permit.bulk-grant-summary',
            {
                targetUid: 8,
                role: 'verifier',
                action: 'summary',
                batchRequestId: 'batch-verifier-partial',
                results: [
                    { pid: 42, publicPid: '42', status: 'applied' },
                    { pid: 43, publicPid: 'P43', status: 'failed' },
                ],
                retryPids: [43],
            },
        ]);
    });

    it('retries the same verifier batch idempotently with the same derived mutation id', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const current = { ...pdoc, structureRevision: 3 };
        rawProblemResults = [current, current, current, current];
        permitRows = [];

        await handler.post({ domainId: 'system' }, [42], '{"42":3}', 8, '', '', 'batch-verifier-retry', 'verifier');
        expect(handler.response.body.results).to.deep.equal([{ pid: 42, publicPid: '42', status: 'applied' }]);

        permitRows = [{ domainId: 'system', pid: 42, uid: 8, active: true, role: 'verifier' }];
        await handler.post({ domainId: 'system' }, [42], '{"42":3}', 8, '', '', 'batch-verifier-retry', 'verifier');

        expect(handler.response.body.results).to.deep.equal([{ pid: 42, publicPid: '42', status: 'already-present' }]);
        expect(calls.grant).to.have.length(1);
        expect(calls.writeClaim).to.have.length(2);
        expect(calls.writeClaim[0][4].requestId).to.equal(calls.writeClaim[1][4].requestId);
    });

    it('preflights verifier authority for every selected problem before any write', async () => {
        const handler = makeHandler('problem_contribution_bulk');
        const regular = { ...pdoc, structureRevision: 2 };
        const managed = { ...pdoc, docId: 43, pid: 'P43', structureRevision: 4, authoringMode: 'managed' };
        rawProblemResults = [regular, managed];
        manageMaintainerResults = [false];
        manageCollaboratorResults = [false];

        const denied = await capture(() =>
            handler.post({ domainId: 'system' }, [42, 43], '{"42":2,"43":4}', 8, '', '', 'batch-verifier-denied', 'verifier'),
        );

        expect(denied?.name).to.equal('PermissionError');
        expect(calls.grant).to.deep.equal([]);
        expect(calls.writeClaim).to.deep.equal([]);
    });

    it('rejects an ambiguous verifier request that also carries contribution scopes', async () => {
        const handler = makeHandler('problem_contribution_bulk');

        const error = await capture(() => handler.post({ domainId: 'system' }, [42], '{"42":0}', 8, 'data', '', 'batch-verifier-mixed', 'verifier'));

        expect(error).to.be.instanceOf(Error);
        expect(calls.documentGetMulti).to.deep.equal([]);
        expect(calls.problemGet).to.deep.equal([]);
        expect(calls.grant).to.deep.equal([]);
        expect(calls.contributionAssign).to.deep.equal([]);
    });

    it('lets a contribution manager reopen an active completed task but never complete it for someone else', async () => {
        const handler = makeHandler('problem_contribution_status');
        stableProblemResults = [pdoc, pdoc];
        rawProblemResults = [pdoc];
        contributionRows = [{ domainId: 'system', pid: 42, uid: 8, scope: 'data', active: true, status: 'completed' }];

        await handler.post({ domainId: 'system' }, 42, 'data', 'pending', 8, 'manager-reopen');

        expect(calls.writeClaim[0]).to.deep.equal([
            'system',
            42,
            handler.user,
            'contribution-status',
            { requestId: 'acl:problem-contribution-status:system:42:8:data:pending:manager-reopen', capability: 'contributions' },
        ]);
        expect(calls.contributionStatus[0]).to.deep.include({ uid: 8, status: 'pending', actor: 1 });

        const denied = await capture(() => handler.post({ domainId: 'system' }, 42, 'data', 'completed', 8, 'manager-complete'));
        expect(denied?.name).to.equal('PermissionError');
        expect(calls.contributionStatus).to.have.length(1);
    });

    it('adds active contribution tasks to the existing inbox without changing permit rows', async () => {
        const handler = makeHandler('my_verify_inbox');
        contributionRows = [
            {
                _id: 'contribution-1',
                domainId: 'system',
                pid: 42,
                uid: 1,
                scope: 'tag',
                active: true,
                status: 'pending',
                assignedBy: 8,
                updatedBy: 8,
            },
        ];
        stableProblemResults = [pdoc];

        await handler.get({ domainId: 'system' });

        expect(handler.response.body.permits).to.deep.equal([]);
        expect(handler.response.body.contributions).to.deep.equal(contributionRows);
        expect(handler.response.body.pdict[42]).to.deep.equal(pdoc);
        expect(handler.response.body.udict[8].uname).to.equal('u8');
    });

    it('reads a large inbox with one stable authorization batch across permits and active tasks', async () => {
        const handler = makeHandler('my_verify_inbox');
        const pids = Array.from({ length: 189 }, (_, i) => i + 1);
        inboxPermits = pids.map((pid) => ({ pid, grantedBy: 8 }));
        contributionRows = [
            { pid: 1, active: true, assignedBy: 8, updatedBy: 8 },
            { pid: 190, active: true, assignedBy: 9, updatedBy: 9 },
            { pid: 191, active: false, assignedBy: 9, updatedBy: 9 },
        ];
        // 1 was revoked during the read. The public ID of 190 must not fill its slot.
        const visible = { ...pdoc, docId: 190, pid: '1' };
        stableProblemResults = [visible];

        await handler.get({ domainId: 'system' });

        expect(calls.problemGet).to.have.lengthOf(0);
        expect(calls.viewableProblemLists).to.deep.equal([
            ['system', [...pids, 190], handler.user, hydroojStub.ProblemModel.PROJECTION_LIST, false, true],
        ]);
        expect(handler.response.body.pdict).to.deep.equal({ 190: visible });
        expect(handler.response.body.permits).to.deep.equal(inboxPermits);
        expect(handler.response.body.contributions).to.deep.equal(contributionRows.slice(0, 2));
    });

    it('uses the authoritative handler domain for a legitimate revoke', async () => {
        const handler = makeHandler('problem_permit_revoke');
        await handler.post({ domainId: 'system' }, 42, permitId, 'retry-1');

        expect(calls.problemGet).to.deep.equal([
            ['system', 42],
            ['system', 42],
        ]);
        expect(calls.permitFind[0]).to.include({ domainId: 'system', pid: 42 });
        expect(calls.revoke[0][0]).to.equal('system');
        expect(calls.writeClaim[0]).to.deep.equal([
            'system',
            42,
            handler.user,
            'permit-revoke',
            { requestId: 'retry-1', selfRevokeUid: undefined, capability: 'collaborators' },
        ]);
        expect(calls.revoke[0][2]).to.include({
            requestId: 'retry-1',
            actor: 1,
            writeClaimRequestId: 'retry-1',
        });
    });

    it('refreshes ACL and loads the problem at most once on problem_permit_grant GET, rejecting revoked or missing access before listing permits', async () => {
        const handler = makeHandler('problem_permit_grant');
        const granted = { uid: 9, grantedBy: 1, role: 'maintainer' };
        rawProblemResults = [pdoc];
        maintainResults = [true];
        rosterProvider = async () => [granted];

        await handler.get({ domainId: 'system' }, 42);

        expect(handler.response.body.permits).to.deep.equal([granted]);
        expect(calls.refreshAcl).to.have.lengthOf(1);
        expect(calls.problemGet).to.deep.equal([['system', 42]]);
        expect(calls.maintain).to.have.lengthOf(1);

        // Unauthorized caller is rejected before reading permits
        const deniedHandler = makeHandler('problem_permit_grant');
        rawProblemResults = [pdoc];
        maintainResults = [false];
        manageCollaboratorResults = [false];
        const deniedError = await capture(() => deniedHandler.get({ domainId: 'system' }, 42));
        expect(deniedError?.name).to.equal('PermissionError');
        expect(deniedHandler.response.body).to.equal(undefined);
        expect(calls.permitList).to.have.lengthOf(1);
        expect(calls.refreshAcl).to.have.lengthOf(2);

        // Missing problem is rejected
        const missingHandler = makeHandler('problem_permit_grant');
        rawProblemResults = [null];
        const missingError = await capture(() => missingHandler.get({ domainId: 'system' }, 42));
        expect(missingError).to.be.instanceOf(Error);
        expect(calls.permitList).to.have.lengthOf(1);
    });

    it('refreshes ACL and loads the problem at most once on problem_contribution GET and rejects unauthorized callers', async () => {
        const handler = makeHandler('problem_contribution');
        const row = { pid: 42, uid: 8, scope: 'data', assignedBy: 1, updatedBy: 1 };
        rawProblemResults = [pdoc];
        manageContributionResults = [true];
        contributionRows = [row];

        await handler.get({ domainId: 'system' }, 42);

        expect(handler.response.body.contributions).to.deep.equal([row]);
        expect(calls.refreshAcl).to.have.lengthOf(1);
        expect(calls.problemGet).to.deep.equal([['system', 42]]);

        const deniedHandler = makeHandler('problem_contribution');
        rawProblemResults = [pdoc];
        manageContributionResults = [false];
        const deniedError = await capture(() => deniedHandler.get({ domainId: 'system' }, 42));
        expect(deniedError?.name).to.equal('PermissionError');
        expect(deniedHandler.response.body).to.equal(undefined);
        expect(calls.contributionList).to.have.lengthOf(1);
        expect(calls.refreshAcl).to.have.lengthOf(2);
    });

    it('lets a managed maintainer grant author but not maintainer', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_grant');
        rawProblemResults = [managed, managed];
        manageMaintainerResults = [false];
        manageCollaboratorResults = [true];

        await handler.post({ domainId: 'system' }, 42, 8, undefined, 'author', '', 'grant-author');

        expect(calls.grant[0].slice(0, 5)).to.deep.equal(['system', 42, 8, 'author', 1]);
        expect(calls.writeClaim[0][4]).to.include({ capability: 'collaborators' });
        expect(calls.oplog[0][1]).to.equal('problem.permit.grant');

        rawProblemResults = [managed, managed];
        manageMaintainerResults = [false];
        manageCollaboratorResults = [true];
        const error = await capture(() => handler.post({ domainId: 'system' }, 42, 8, undefined, 'maintainer', '', 'grant-maintainer'));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.grant).to.have.lengthOf(1);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.denied');
    });

    it('lets an authorized managed author grant or revoke maintainer', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const grantHandler = makeHandler('problem_permit_grant');
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        manageMaintainerResults = [true];

        await grantHandler.post({ domainId: 'system' }, 42, 8, undefined, 'maintainer', '', 'admin-maintainer');

        expect(calls.grant[0][3]).to.equal('maintainer');
        expect(calls.writeClaim[0][4]).to.include({ capability: 'publish' });

        const revokeHandler = makeHandler('problem_permit_revoke');
        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'maintainer' };
        rawProblemResults = [managed];
        manageMaintainerResults = [false];
        const error = await capture(() => revokeHandler.post({ domainId: 'system' }, 42, permitId, 'deny-revoke'));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.revoke).to.have.lengthOf(0);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.denied');

        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 1, active: true, role: 'maintainer' };
        rawProblemResults = [managed];
        manageMaintainerResults = [false];
        const selfError = await capture(() => revokeHandler.post({ domainId: 'system' }, 42, permitId, 'deny-self-revoke'));
        expect(selfError?.name).to.equal('PermissionError');
        expect(calls.revoke).to.have.lengthOf(0);

        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'maintainer' };
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        manageMaintainerResults = [true];
        await revokeHandler.post({ domainId: 'system' }, 42, permitId, 'admin-revoke');
        expect(calls.revoke).to.have.lengthOf(1);
        expect(calls.writeClaim.at(-1)?.[4]).to.include({ capability: 'publish' });
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.revoke');
    });

    it('refuses a managed maintainer grant before taking a claim when publish is unavailable', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_grant');
        rawProblemResults = [managed];
        manageMaintainerResults = [true];
        publishResults = [false];

        const error = await capture(() => handler.post({ domainId: 'system' }, 42, 8, undefined, 'maintainer', '', 'no-publish'));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.writeClaim).to.have.lengthOf(0);
        expect(calls.grant).to.have.lengthOf(0);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.denied');
    });

    it('rejects managed multi-user grants before acquiring a claim or changing any role', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_grant');
        rawProblemResults = [managed];

        const error = await capture(() => handler.post({ domainId: 'system' }, 42, 8, ['9'], 'author', '', 'managed-batch'));

        expect(error).to.be.instanceOf(Error);
        expect(calls.writeClaim).to.have.lengthOf(0);
        expect(calls.grant).to.have.lengthOf(0);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.denied');
    });

    it('lets a managed maintainer revoke author without maintainer-management authority', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_revoke');
        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'author' };
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        manageCollaboratorResults = [true];

        await handler.post({ domainId: 'system' }, 42, permitId, 'revoke-author');

        expect(calls.revoke).to.have.lengthOf(1);
        expect(calls.writeClaim[0][4]).to.include({ capability: 'collaborators' });
    });

    it('rejects attempts to overwrite any direct or sourced managed maintainer role', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_grant');
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'maintainer' };
        manageMaintainerResults = [false, false, false];
        manageCollaboratorResults = [true, true];

        const directError = await capture(() => handler.post({ domainId: 'system' }, 42, 8, undefined, 'author', '', 'overwrite-direct'));
        expect(directError?.name).to.equal('PermissionError');
        expect(calls.grant).to.have.lengthOf(0);

        for (const entries of Object.values(calls)) entries.length = 0;
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'verifier' };
        permitSourceRows = [{ domainId: 'system', pid: 42, uid: 8, active: true, role: 'maintainer' }];
        manageMaintainerResults = [false, false, false];
        manageCollaboratorResults = [true, true];

        const sourceError = await capture(() => handler.post({ domainId: 'system' }, 42, 8, undefined, 'author', '', 'overwrite-source'));
        expect(sourceError?.name).to.equal('PermissionError');
        expect(calls.grant).to.have.lengthOf(0);
    });

    it('rechecks a revoke row and all sources inside the claim before removing a role', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_revoke');
        const author = { _id: permitId, domainId: 'system', pid: 42, uid: 8, active: true, role: 'author' };
        const maintainer = { ...author, role: 'maintainer' };
        stableProblemResults = [managed];
        rawProblemResults = [managed];
        permitFindOneResults = [author, maintainer];
        permitSourceRows = [{ domainId: 'system', pid: 42, uid: 8, active: true, role: 'maintainer' }];
        manageCollaboratorResults = [true];
        manageMaintainerResults = [false];

        const error = await capture(() => handler.post({ domainId: 'system' }, 42, permitId, 'stale-revoke'));
        expect(error?.name).to.equal('PermissionError');
        expect(calls.revoke).to.have.lengthOf(0);
    });

    it('does not let self-revoke remove a hidden managed maintainer source', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const handler = makeHandler('problem_permit_revoke');
        permitRow = { _id: permitId, domainId: 'system', pid: 42, uid: 1, active: true, role: 'author' };
        rawProblemResults = [managed];
        permitSourceRows = [{ domainId: 'system', pid: 42, uid: 1, active: true, role: 'maintainer' }];
        manageMaintainerResults = [false];

        const error = await capture(() => handler.post({ domainId: 'system' }, 42, permitId, 'self-with-maintainer-source'));

        expect(error?.name).to.equal('PermissionError');
        expect(calls.writeClaim).to.have.lengthOf(0);
        expect(calls.revoke).to.have.lengthOf(0);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.permit.denied');
    });

    it('rejects mixed managed permit bodies before any role mutation', async () => {
        const managed = { ...pdoc, authoringMode: 'managed' };
        const grantHandler = makeHandler('problem_permit_grant');
        grantHandler.request.body = { uid: '8', role: 'author', tag: 'forged' };
        rawProblemResults = [managed];

        const grantError = await capture(() => grantHandler.post({ domainId: 'system' }, 42, 8, undefined, 'author', '', 'mixed-grant'));
        expect(grantError).to.be.instanceOf(Error);
        expect(calls.writeClaim).to.have.lengthOf(0);
        expect(calls.grant).to.have.lengthOf(0);

        const revokeHandler = makeHandler('problem_permit_revoke');
        revokeHandler.request.body = { permitId: permitId.toHexString(), role: 'author' };
        rawProblemResults = [managed];
        const revokeError = await capture(() => revokeHandler.post({ domainId: 'system' }, 42, permitId, 'mixed-revoke'));
        expect(revokeError).to.be.instanceOf(Error);
        expect(calls.revoke).to.have.lengthOf(0);
    });

    it('keeps an invitation to a removed contest and surfaces other contest lookup failures', async (t) => {
        inboxPermits = [{ pid: 42, grantedBy: 8, viaContest: contestId }];
        const lookup = t.mock.method(hydroojStub.DocumentModel, 'getMulti', () => {
            const chain: any = {
                project: () => chain,
                limit: () => chain,
                toArray: async () => [],
            };
            return chain;
        });
        const handler = makeHandler('my_verify_inbox');
        await handler.get({ domainId: 'system' });
        expect(handler.response.body.permits).to.deep.equal(inboxPermits);
        expect(handler.response.body.tdict).to.deep.equal({});

        const failure = new Error('contest lookup failed');
        lookup.mock.mockImplementation(() => {
            const chain: any = {
                project: () => chain,
                limit: () => chain,
                toArray: async () => {
                    throw failure;
                },
            };
            return chain;
        });
        expect(await capture(() => makeHandler('my_verify_inbox').get({ domainId: 'system' }))).to.equal(failure);
    });

    it('rejects virtual account targets across problem permit, collaborator, contribution, bulk, and contest verifier grants', async () => {
        const virtualUid = 500;
        const resetCalls = () => {
            for (const entries of Object.values(calls)) entries.length = 0;
        };
        try {
            // 1. ProblemPermitGrantHandler.post
            resetCalls();
            userListOverride = (uids) =>
                Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}`, isVirtual: uid === virtualUid }]));
            const permitErr = await capture(() =>
                makeHandler('problem_permit_grant').post({ domainId: 'system' }, 42, virtualUid, undefined, 'verifier', '', 'v-permit'),
            );
            expect(permitErr).to.be.instanceOf(Error);
            expect(calls.grant).to.have.lengthOf(0);
            expect(calls.message).to.have.lengthOf(0);

            // 2. ProblemCollaboratorsHandler.post
            resetCalls();
            const collabErr = await capture(() =>
                makeHandler('problem_collaborators').post(
                    { domainId: 'system' },
                    42,
                    virtualUid,
                    undefined,
                    'verifier',
                    undefined,
                    undefined,
                    '',
                    'v-collab',
                ),
            );
            expect(collabErr).to.be.instanceOf(Error);
            expect(calls.grant).to.have.lengthOf(0);
            expect(calls.message).to.have.lengthOf(0);

            // 3. ProblemContributionHandler.post
            resetCalls();
            userGetResults = [{ _id: virtualUid, uname: 'v500', _udoc: { isVirtual: true } }];
            const contribErr = await capture(() =>
                makeHandler('problem_contribution').post({ domainId: 'system' }, 42, virtualUid, 'data', '', 'v-contrib'),
            );
            expect(contribErr).to.be.instanceOf(Error);
            expect(calls.contributionAssign).to.have.lengthOf(0);
            expect(calls.message).to.have.lengthOf(0);

            // 4. ProblemContributionBulkHandler.post
            resetCalls();
            userGetResults = [{ _id: virtualUid, uname: 'v500', isVirtual: true }];
            const bulkErr = await capture(() =>
                makeHandler('problem_contribution_bulk').post(
                    { domainId: 'system' },
                    [42],
                    JSON.stringify({ 42: 0 }),
                    virtualUid,
                    'data',
                    '',
                    'v-bulk',
                    undefined,
                    undefined,
                ),
            );
            expect(bulkErr).to.be.instanceOf(Error);
            expect(calls.contributionAssign).to.have.lengthOf(0);
            expect(calls.message).to.have.lengthOf(0);

            // 5. ContestVerifierAddHandler.post
            resetCalls();
            userGetResults = [{ _id: virtualUid, uname: 'v500', isVirtual: true }];
            const contestErr = await capture(() =>
                makeHandler('contest_verifier_add').post({ domainId: 'system' }, contestId, virtualUid, 'verifier', '', 'v-contest'),
            );
            expect(contestErr).to.be.instanceOf(Error);
            expect(calls.message).to.have.lengthOf(0);
        } finally {
            userListOverride = null;
            userGetResults = [];
        }
    });

    it('resolves practice viaContest permits in MyVerifyInboxHandler without ContestNotFoundError and clears teach.collaborators.syncProblemVerify on ContestVerifierRemoveHandler', async (t) => {
        const prevHydro = (global as any).Hydro;
        const practiceId = new ObjectId();
        const syncedContestId = new ObjectId();
        const collabDoc = {
            _id: new ObjectId(),
            domainId: 'system',
            docType: 30 as const,
            docId: syncedContestId,
            uid: 8,
            preset: 'ta',
            capabilities: ['view_set', 'verify_set'],
            syncProblemVerify: true,
            source: 'direct',
            revision: 3,
            grantedBy: 1,
            grantedAt: new Date(),
            updatedAt: new Date(),
        };
        const syncedEdits: any[] = [];
        const syncedVerifiersCalls: any[] = [];
        const revokedContestUsers: any[] = [];
        t.mock.method(permitsModel, 'revokeContestUser', async (...args: any[]) => {
            revokedContestUsers.push(args);
            return 1;
        });
        t.mock.method(permitsModel, 'syncContestCurrentPids', async (...args: any[]) => {
            syncedVerifiersCalls.push(args);
            return { added: 0, removed: 0 };
        });
        t.mock.method(hydroojStub.ContestModel, 'get', async (_domainId: string, tid: any) => {
            if (tid.toHexString() === syncedContestId.toHexString()) {
                return { _id: syncedContestId, domainId: 'system', owner: 1, pids: [42], title: 'Synced Contest', verifiers: [8] };
            }
            throw Object.assign(new Error('contest not found'), { name: 'ContestNotFoundError' });
        });
        const contestEditMock = t.mock.method(hydroojStub.ContestModel, 'edit', async (_domainId: string, tid: any, patch: any) => {
            const updated = { _id: tid, domainId: 'system', owner: 1, pids: [42], title: 'Synced Contest', verifiers: patch.verifiers || [] };
            syncedEdits.push(updated);
            // Simulate real contest/edit hook running immediately on ContestModel.edit
            const hook = hooks.get('contest/edit')!;
            await hook(updated, 'system', tid, null, { _id: tid, domainId: 'system', owner: 1, pids: [42], verifiers: [8] });
            return updated;
        });

        // Provide TYPE_CONTEST / TYPE_TRAINING on DocumentModel if queried
        (hydroojStub.DocumentModel as any).TYPE_CONTEST = 30;
        (hydroojStub.DocumentModel as any).TYPE_TRAINING = 40;
        t.mock.method(hydroojStub.DocumentModel, 'getMulti', (domainId: string, docType: number, query: any) => {
            const requested = (query?.docId?.$in || []).map((id: any) => id?.toHexString?.() || String(id));
            const rows =
                docType === 40 && requested.includes(practiceId.toHexString())
                    ? [{ _id: new ObjectId(), docId: practiceId, domainId, title: 'Practice Set A', kind: 'problem_set' }]
                    : [];
            const chain: any = {
                project: () => chain,
                limit: () => chain,
                toArray: async () => rows,
            };
            return chain;
        });

        (global as any).Hydro = {
            model: {
                teachCollaborator: {
                    async listActiveForUser() {
                        return [];
                    },
                    async getForUser(_d: string, docType: 30 | 40, docId: any, uid: number) {
                        if (docType === 30 && docId.toHexString() === syncedContestId.toHexString() && uid === 8 && collabDoc.syncProblemVerify) {
                            return { ...collabDoc };
                        }
                        if (docType === 30 && docId.toHexString() === syncedContestId.toHexString() && uid === 8) {
                            return { ...collabDoc };
                        }
                        return null;
                    },
                    async upsertCollaborator(input: any) {
                        collabDoc.syncProblemVerify = input.syncProblemVerify;
                        collabDoc.revision += 1;
                        return { doc: { ...collabDoc }, previous: null };
                    },
                    async listActiveSyncVerifyUids(_d: string, docType: 30 | 40, docId: any) {
                        if (docType === 30 && docId.toHexString() === syncedContestId.toHexString()) {
                            return {
                                activeUids: collabDoc.syncProblemVerify ? [collabDoc.uid] : [],
                                managedUids: [collabDoc.uid],
                            };
                        }
                        return { activeUids: [], managedUids: [] };
                    },
                },
            },
        };
        try {
            // 1) MyVerifyInboxHandler resolves practice viaContest cleanly in tdict
            inboxPermits = [{ pid: 42, grantedBy: 1, viaContest: practiceId }];
            const inboxHandler = makeHandler('my_verify_inbox');
            await inboxHandler.get({ domainId: 'system' });
            expect(inboxHandler.response.body.tdict[practiceId.toHexString()]).to.deep.include({
                title: 'Practice Set A',
                containerType: 'practice',
            });
            expect(inboxHandler.response.body.tdict[practiceId.toHexString()].url).to.include(practiceId.toHexString());

            // 2) ContestVerifierRemoveHandler clears syncProblemVerify so contest/edit hook does not re-grant uid=8
            const removeHandler = makeHandler('contest_verifier_remove');
            await removeHandler.post({ domainId: 'system' }, syncedContestId, 8, 'remove-synced');
            expect(collabDoc.syncProblemVerify).to.equal(false);
            expect(revokedContestUsers).to.have.lengthOf(1);
            expect(contestEditMock.mock.callCount()).to.equal(1);
            // If syncContestCurrentPids fired, effectiveVerifiers must NOT contain uid 8
            for (const callArgs of syncedVerifiersCalls) {
                expect(callArgs[3]).to.not.include(8);
            }
        } finally {
            (global as any).Hydro = prevHydro;
        }
    });
});
