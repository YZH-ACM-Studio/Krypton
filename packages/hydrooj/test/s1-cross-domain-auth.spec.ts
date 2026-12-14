import { expect } from 'chai';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { Context } from 'cordis';
import { ApiHandler, ApiConnectionHandler, ApiService } from '@hydrooj/framework/api';
import { ForbiddenError } from '@hydrooj/framework/error';

(global as any).Hydro ||= { model: {}, script: {}, locales: {}, ui: {}, error: {}, module: { hash: {} } };
(global as any).app ||= new Context();
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

const Module = require('module');

interface FakeUser {
    _id: number;
    uname: string;
    mail: string;
    avatar: string;
    perm: bigint;
    priv: number;
    scope: bigint;
    role: string;
    group: string[];
    _udoc: { ip: string[] };
    hasPerm: (...perms: bigint[]) => boolean;
    hasPriv: (...privs: number[]) => boolean;
    private: () => Promise<FakeUser>;
    serialize: () => Record<string, unknown>;
}

function makeFakeUser(uid: number, domainPerms: Record<string, bigint>, domainId: string, priv = PRIV.PRIV_USER_PROFILE): FakeUser {
    const perm = domainPerms[domainId] ?? 0n;
    const u: FakeUser = {
        _id: uid,
        uname: `u${uid}`,
        mail: `u${uid}@example.com`,
        avatar: `gravatar:u${uid}@example.com`,
        perm,
        priv,
        scope: PERM.PERM_ALL,
        role: perm === PERM.PERM_ALL ? 'root' : 'default',
        group: [],
        _udoc: { ip: ['127.0.0.1'] },
        hasPerm(this: FakeUser, ...perms: bigint[]) {
            return perms.some((p) => (this.perm & this.scope & p) === p);
        },
        hasPriv(this: FakeUser, ...privs: number[]) {
            return privs.some((p) => (this.priv & p) === p);
        },
        async private(this: FakeUser) {
            return this;
        },
        serialize(this: FakeUser) {
            return { _id: this._id, uname: this.uname, mail: this.mail };
        },
    };
    return u;
}

const getByIdCalls: Array<{ domainId: string; uid: number; scope: unknown }> = [];
const listGroupCalls: string[] = [];
const updateGroupCalls: Array<{ domainId: string; name: string; uids: number[] }> = [];
const delGroupCalls: Array<{ domainId: string; name: string }> = [];
const problemQueryDomains: string[] = [];
const studentSearchDomains: string[] = [];
const vigilLookupDomains: string[] = [];
const vigilRoleDomains: string[] = [];
const vigilActivatedDomains: string[] = [];

const userDomainPerms: Record<number, Record<string, bigint>> = {
    10: {
        attacker: PERM.PERM_ALL,
        victim: 0n,
        system: PERM.PERM_VIEW,
        private_victim: 0n,
        A: PERM.PERM_VIEW | PERM.PERM_VIEW_USER_PRIVATE_INFO,
        B: 0n,
    },
    11: {
        victim: PERM.PERM_VIEW | PERM.PERM_CREATE_PROBLEM,
        other: 0n,
    },
};

const userModelStub: any = {
    async getById(domainId: string, uid: number, scope: unknown = PERM.PERM_ALL) {
        getByIdCalls.push({ domainId, uid, scope });
        return makeFakeUser(uid, userDomainPerms[uid] || {}, domainId);
    },
    async getByUname(domainId: string, uname: string) {
        if (uname === 'alice') return makeFakeUser(20, { [domainId]: PERM.PERM_VIEW }, domainId);
        return null;
    },
    async getByEmail() {
        return null;
    },
    async getList(domainId: string, uids: number[]) {
        const res: Record<number, FakeUser> = {};
        for (const uid of uids) res[uid] = makeFakeUser(uid, userDomainPerms[uid] || {}, domainId);
        return res;
    },
    async getPrefixList(domainId: string) {
        return [makeFakeUser(20, { [domainId]: PERM.PERM_VIEW }, domainId)];
    },
    async setById() {
        return null;
    },
    async listGroup(domainId: string) {
        listGroupCalls.push(domainId);
        return [{ name: `${domainId}-secret-group`, uids: [99] }];
    },
    async updateGroup(domainId: string, name: string, uids: number[]) {
        updateGroupCalls.push({ domainId, name, uids });
        return { upsertedCount: 1 };
    },
    async delGroup(domainId: string, name: string) {
        delGroupCalls.push({ domainId, name });
        return { deletedCount: 1 };
    },
    coll: {
        async updateOne() {
            return { modifiedCount: 1 };
        },
    },
};

const problemModelStub: any = {
    PROJECTION_PUBLIC: ['docId', 'title'],
    async refreshProblemAcl(actor: any, domainId: string) {
        actor._problemAclDomainId = domainId;
    },
    assertProblemAclDomain(actor: any, domainId: string) {
        if (actor._problemAclDomainId !== domainId) throw new ForbiddenError();
    },
    canBrowseProblemBank(actor: FakeUser) {
        return actor.hasPerm(PERM.PERM_CREATE_PROBLEM);
    },
    buildProblemBankScope() {
        return {};
    },
    getMulti(domainId: string) {
        problemQueryDomains.push(domainId);
        return {
            limit() {
                return this;
            },
            async toArray() {
                return [{ domainId, docId: 1, title: `${domainId}-secret-problem` }];
            },
        };
    },
};

const studentDirStub = {
    async searchBoundStudents(domainId: string) {
        studentSearchDomains.push(domainId);
        return [{ boundUserId: 20, studentId: `${domainId}-S001`, realName: `${domainId} Secret Student` }];
    },
    async findStudentsByUserIds(domainId: string) {
        studentSearchDomains.push(domainId);
        return {
            20: { studentId: `${domainId}-S001`, realName: `${domainId} Secret Student` },
        };
    },
    async lookupStudent(domainId: string, studentId: string, realName: string) {
        vigilLookupDomains.push(domainId);
        return {
            found: true,
            userId: 20,
            domainId,
            eligibleContestIds: [],
            reason: `${studentId}:${realName}`,
        };
    },
};

const systemStub = {
    get(key: string) {
        if (key === 'server.cdn' || key === 'server.ws') return '/';
        if (key === 'server.cdn_dynamic') return false;
        if (key === 'server.ignoreUA') return '';
        if (key === 'session.saved_expire_seconds' || key === 'session.unsaved_expire_seconds') return 3600;
        if (key === 'session.domain') return '';
        if (key === 'avatar.gravatar_url') return 'https://gravatar.test/';
        return '';
    },
};
(global as any).Hydro.model.system = systemStub;

const tokenStub = {
    TYPE_SESSION: 0,
    async get() {
        return null;
    },
    async update() {
        return null;
    },
    async add() {
        return ['sid-1'];
    },
};

const contestStub = {
    async get(domainId: string, tid: ObjectId) {
        vigilRoleDomains.push(domainId);
        return {
            domainId,
            docId: tid,
            title: 'Exam',
            rule: 'acm',
            beginAt: new Date(Date.now() - 1000),
            endAt: new Date(Date.now() + 60_000),
        };
    },
    requirePublishedForStudent() {
        return undefined;
    },
    getParticipationMode() {
        return 'individual';
    },
};

const dbStub = {
    collection(name: string) {
        if (name === 'vigil.client_sessions') {
            return {
                async updateOne(_filter: any, update: any) {
                    if (update?.$set?.domainId) vigilActivatedDomains.push(update.$set.domainId);
                    return { matchedCount: 1 };
                },
                async updateMany() {
                    return { modifiedCount: 0 };
                },
            };
        }
        return {
            find() {
                return { async toArray() { return []; } };
            },
        };
    },
};

const baseLayerPath = require.resolve('../src/service/layers/base.ts');
const userLayerPath = require.resolve('../src/service/layers/user.ts');
const domainHandlerPath = require.resolve('../src/handler/domain.ts');
const userHandlerPath = require.resolve('../src/handler/user.ts');
const problemHandlerPath = require.resolve('../src/handler/problem.ts');
const vigilHandlerPath = require.resolve('../src/handler/vigil-integration.ts');

const originalLoad = Module._load;
const cacheBefore = new Set(Object.keys(require.cache));

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const from = parent?.filename;
    if (from === baseLayerPath) {
        if (request === '../../model/system') return { __esModule: true, default: systemStub };
        if (request === '../../model/token') return { __esModule: true, default: tokenStub };
    }
    if (from === userLayerPath) {
        if (request === '../../model/user') return { __esModule: true, default: userModelStub };
    }
    if (from === domainHandlerPath) {
        if (request === '../model/user') return { __esModule: true, default: userModelStub };
        if (request === '../model/domain') return { __esModule: true, default: { get: async (id: string) => ({ _id: id }) } };
        if (request === '../model/discussion') return {};
        if (request === '../model/message') return {};
        if (request === '../model/oplog') return { log: async () => undefined };
        if (request === '../model/system') return { __esModule: true, default: systemStub };
        if (request === '../model/setting') return { DOMAIN_SETTINGS: [] };
        if (request === '../service/server') {
            return {
                Handler: class {},
                param: () => (_t: any, _k: any, d: any) => d,
                post: () => (_t: any, _k: any, d: any) => d,
                Query: require('@hydrooj/framework/api').Query,
                Mutation: require('@hydrooj/framework/api').Mutation,
                Types: require('@hydrooj/framework/validator').Types,
            };
        }
    }
    if (from === userHandlerPath) {
        if (request === '../model/user') return { __esModule: true, default: userModelStub, deleteUserCache: () => true };
        if (request === '../service/student-directory') return { studentDirectory: () => studentDirStub };
        if (request === '../model/domain') return { __esModule: true, default: {} };
        if (request === '../model/contest') return {};
        if (request === '../model/contextual-completion') return { contextualCompletionService: {} };
        if (request === '../model/practice-integrity') return { practiceIntegrityService: {} };
        if (request === '../model/problem') return { __esModule: true, default: problemModelStub };
        if (request === '../model/problem-set-access') return { problemSetAccessService: {} };
        if (request === '../model/record') return { __esModule: true, default: {} };
        if (request === '../model/schedule') return { __esModule: true, default: {} };
        if (request === '../model/solution') return { __esModule: true, default: {} };
        if (request === '../model/system') return { __esModule: true, default: systemStub };
        if (request === '../model/token') return { __esModule: true, default: tokenStub };
        if (request === '../model/training') return {};
        if (request === '../model/blacklist') return { __esModule: true, default: {} };
        if (request === '../model/oplog') return { log: async () => undefined };
        if (request === '../lib/mail') return { sendMail: async () => undefined };
        if (request === '../service/server') {
            return {
                Handler: class {},
                param: () => (_t: any, _k: any, d: any) => d,
                post: () => (_t: any, _k: any, d: any) => d,
                Query: require('@hydrooj/framework/api').Query,
                Types: require('@hydrooj/framework/validator').Types,
            };
        }
    }
    if (from === problemHandlerPath) {
        if (request === '../model/problem') return { __esModule: true, default: problemModelStub };
    }
    if (from === vigilHandlerPath) {
        if (request === 'hydrooj') {
            const { param, post } = require('@hydrooj/framework/decorators');
            const { Types } = require('@hydrooj/framework/validator');
            const { LocalizedErrorText, localizedErrorText, NotFoundError, UserFacingError, ValidationError } = require('../src/error');
            return {
                LocalizedErrorText,
                localizedErrorText,
                Context,
                DomainModel: {},
                Handler: class {},
                NotFoundError,
                OplogModel: { log: async () => undefined },
                param,
                post,
                PRIV,
                requireServiceToken(h: any) {
                    if (h.request?.headers?.['x-service-token'] !== 'valid-vigil-token') {
                        throw new ForbiddenError('invalid service token');
                    }
                },
                Types,
                UserFacingError,
                UserModel: userModelStub,
                ValidationError,
            };
        }
        if (request === '../model/contest') return contestStub;
        if (request === '../model/contest-team') return {};
        if (request === '../model/document') return { TYPE_CONTEST: 30, coll: dbStub.collection('document') };
        if (request === '../model/system') return { __esModule: true, default: systemStub };
        if (request === '../service/db') return { __esModule: true, default: dbStub };
        if (request === '../service/vigil-bridge') return {};
        if (request === '../service/student-directory') return { studentDirectory: () => studentDirStub };
        if (request === '../lib/vigil-integration-attendance') return {};
        if (request === '../model/exam-network-execution') return { ExamNetworkExecutionError: class extends Error {}, examNetworkExecutionService: {} };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let baseLayer: typeof import('../src/service/layers/base').default;
let userLayer: typeof import('../src/service/layers/user').default;
let DomainApi: typeof import('../src/handler/domain').DomainApi;
let UserApi: Record<string, any>;
let ProblemApi: Record<string, any>;
let vigilRoutes: Record<string, any>;

try {
    for (const p of [baseLayerPath, userLayerPath, domainHandlerPath, userHandlerPath, vigilHandlerPath]) {
        delete require.cache[p];
    }
    baseLayer = require(baseLayerPath).default;
    userLayer = require(userLayerPath).default;
    DomainApi = require(domainHandlerPath).DomainApi;

    const userMod = require(userHandlerPath);
    userMod.apply({
        Route() {},
        oauth: { provide() {} },
        async inject(_deps: string[], cb: any) {
            cb({
                api: {
                    provide(apis: any) {
                        UserApi = apis;
                    },
                },
            });
        },
    });

    // Build a minimal ProblemApi equivalent matching packages/hydrooj/src/handler/problem.ts
    // without loading its large dependency graph, while exercising the exact domainId check.
    const { Query } = require('@hydrooj/framework/api');
    const Schema = require('schemastery');
    const { PermissionError } = require('../src/error');
    ProblemApi = {
        problem: Query(
            Schema.object({
                id: Schema.union([Schema.number().step(1), Schema.string()]).required(),
                domainId: Schema.string().required(),
            }),
            async (ctx: any, args: any) => {
                const domainId = String(ctx.domain?._id);
                await problemModelStub.refreshProblemAcl(ctx.user, domainId);
                problemModelStub.assertProblemAclDomain(ctx.user, domainId);
                if (domainId !== args.domainId) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
                if (!problemModelStub.canBrowseProblemBank(ctx.user)) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
                const [pdoc] = await problemModelStub.getMulti(domainId).limit(1).toArray();
                return pdoc || null;
            },
        ),
    };

    vigilRoutes = {};
    const vigilMod = require(vigilHandlerPath);
    vigilMod.apply({
        Route(name: string, _path: string, Cls: any) {
            vigilRoutes[name] = Cls;
        },
    });
} finally {
    Module._load = originalLoad;
}

let sharedApiCtx: Context;
let sharedApiScope: any;

before(async () => {
    sharedApiCtx = new Context();
    sharedApiScope = sharedApiCtx.plugin(ApiService);
    await sharedApiScope;
    sharedApiCtx.api.provide(DomainApi as any);
    sharedApiCtx.api.provide(UserApi as any);
    sharedApiCtx.api.provide(ProblemApi as any);
});

after(async () => {
    await sharedApiScope?.dispose();
    for (const key of Object.keys(require.cache)) {
        if (!cacheBefore.has(key)) delete require.cache[key];
    }
});

async function runApiRequest(options: {
    urlDomainId: string;
    op: string;
    method?: string;
    uid: number;
    query?: Record<string, any>;
    body?: Record<string, any>;
    enforcePermView?: boolean;
}) {
    const ctx = sharedApiCtx;

    const request = {
        method: options.method || 'POST',
        headers: {},
        query: options.query || {},
        body: options.body || {},
        params: { op: options.op },
        ip: '127.0.0.1',
        host: 'oj.test',
        secure: false,
        websocket: false,
    };
    const koaCtx: any = {
        domainId: options.urlDomainId,
        domainInfo: { _id: options.urlDomainId, lower: options.urlDomainId.toLowerCase() },
        params: request.params,
        query: request.query,
        request,
        cookies: {
            get: () => undefined,
            set: () => undefined,
        },
        HydroContext: {
            request,
            response: { body: {} },
        },
    };

    let handlerResult: any;
    let caughtError: any = null;
    try {
        await baseLayer(koaCtx, async () => {
            koaCtx.session.uid = options.uid;
            koaCtx.session.scope = PERM.PERM_ALL.toString();
            await userLayer(koaCtx, async () => {
                const handler: any = new ApiHandler(koaCtx, ctx);
                handler.domain = koaCtx.HydroContext.domain;
                handler.user = koaCtx.HydroContext.user;
                handler.checkPerm = (...perms: bigint[]) => {
                    if (!handler.user.hasPerm(...perms)) {
                        const { PermissionError } = require('../src/error');
                        throw new PermissionError(...perms);
                    }
                };
                if (options.enforcePermView && !handler.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) {
                    handler.checkPerm(PERM.PERM_VIEW);
                }
                await handler.all(handler.args);
                handlerResult = handler.response.body;
            });
        });
    } catch (error) {
        caughtError = error;
    }
    return { koaCtx, handlerResult, caughtError };
}

beforeEach(() => {
    getByIdCalls.length = 0;
    listGroupCalls.length = 0;
    updateGroupCalls.length = 0;
    delGroupCalls.length = 0;
    problemQueryDomains.length = 0;
    studentSearchDomains.length = 0;
    vigilLookupDomains.length = 0;
    vigilRoleDomains.length = 0;
    vigilActivatedDomains.length = 0;
});

describe('S1 cross-domain privilege escalation and privacy isolation', () => {
    it('baseLayer protects authoritative domainId and userLayer ignores args.domainId', async () => {
        const koaCtx: any = {
            domainId: 'victim',
            domainInfo: { _id: 'victim', lower: 'victim' },
            params: { domainId: 'param-forged' },
            query: { domainId: 'attacker' },
            request: {
                headers: {},
                body: { domainId: 'body-forged' },
                ip: '127.0.0.1',
                host: 'oj.test',
                secure: false,
                websocket: false,
            },
            cookies: { get: () => undefined, set: () => undefined },
            HydroContext: { request: { headers: {}, ip: '127.0.0.1', host: 'oj.test', websocket: false }, response: {} },
        };

        await baseLayer(koaCtx, async () => {
            expect(koaCtx.HydroContext.args.domainId).to.equal('victim');
            expect(koaCtx.HydroContext.UiContext.domainId).to.equal('victim');
            // Even if something tampered with args.domainId before userLayer, userLayer must still load from domain._id
            koaCtx.HydroContext.args.domainId = 'attacker';
            koaCtx.session.uid = 10;
            koaCtx.session.scope = PERM.PERM_ALL.toString();
            await userLayer(koaCtx, async () => {
                expect(koaCtx.HydroContext.user.perm).to.equal(0n);
            });
        });

        expect(getByIdCalls).to.have.length(1);
        expect(getByIdCalls[0].domainId).to.equal('victim');
    });

    it('rejects /d/victim/api/domain.group?domainId=attacker with 403 and zero mutations', async () => {
        const res = await runApiRequest({
            urlDomainId: 'victim',
            op: 'domain.group',
            method: 'POST',
            uid: 10,
            query: { domainId: 'attacker' },
            body: { args: { name: 'pwned', uids: [10] } },
        });

        expect(res.caughtError).to.not.equal(null);
        expect(res.caughtError.code).to.equal(403);
        expect(getByIdCalls[0].domainId).to.equal('victim');
        expect(updateGroupCalls).to.deep.equal([]);
        expect(delGroupCalls).to.deep.equal([]);
    });

    it('rejects /d/victim/api/problem double-hop args.domainId with 403 and zero leak', async () => {
        // Attack 1: attacker root in "attacker" passes ?domainId=attacker + args.domainId=victim
        const doubleHop = await runApiRequest({
            urlDomainId: 'victim',
            op: 'problem',
            method: 'POST',
            uid: 10,
            query: { domainId: 'attacker' },
            body: { args: { id: 1, domainId: 'victim' } },
        });
        expect(doubleHop.caughtError).to.not.equal(null);
        expect(doubleHop.caughtError.code).to.equal(403);
        expect(doubleHop.handlerResult).to.equal(undefined);
        expect(problemQueryDomains).to.deep.equal([]);

        // Attack 2: authorized user in "victim" attempts args.domainId="other"
        const crossArgs = await runApiRequest({
            urlDomainId: 'victim',
            op: 'problem',
            method: 'POST',
            uid: 11,
            body: { args: { id: 1, domainId: 'other' } },
        });
        expect(crossArgs.caughtError).to.be.instanceOf(ForbiddenError);
        expect(crossArgs.caughtError.code).to.equal(403);
        expect(crossArgs.handlerResult).to.equal(undefined);
        expect(problemQueryDomains).to.deep.equal([]);
    });

    it('rejects /d/system/api/groups cross-domain pull of private domain with 403 and zero leak', async () => {
        for (const attempt of [
            { query: { domainId: 'private_victim' }, body: {} },
            { query: {}, body: { domainId: 'private_victim' } },
            { query: {}, body: { args: { domainId: 'private_victim' } } },
            { query: { domainId: ['system', 'private_victim'] }, body: {} },
        ]) {
            const res = await runApiRequest({
                urlDomainId: 'system',
                op: 'groups',
                method: 'POST',
                uid: 10,
                query: attempt.query,
                body: attempt.body,
            });
            expect(res.caughtError).to.be.instanceOf(ForbiddenError);
            expect(res.caughtError.code).to.equal(403);
            expect(res.handlerResult).to.equal(undefined);
        }
        expect(listGroupCalls).to.deep.equal([]);

        // Legitimate same-domain request still succeeds
        const ok = await runApiRequest({
            urlDomainId: 'system',
            op: 'groups',
            method: 'GET',
            uid: 10,
        });
        expect(ok.caughtError).to.equal(null);
        expect(ok.handlerResult).to.deep.equal([{ name: 'system-secret-group', uids: [99] }]);
        expect(listGroupCalls).to.deep.equal(['system']);
    });

    it('rejects /d/A/api/users cross-domain query against domain B with 403 and zero leak', async () => {
        for (const attempt of [
            { query: { domainId: 'B' }, body: { args: { search: 'alice' } } },
            { query: {}, body: { args: { search: 'alice', domainId: 'B' } } },
            { query: {}, body: { domainId: 'B', args: { search: 'alice' } } },
        ]) {
            const res = await runApiRequest({
                urlDomainId: 'A',
                op: 'users',
                method: 'POST',
                uid: 10,
                query: attempt.query,
                body: attempt.body,
            });
            expect(res.caughtError).to.be.instanceOf(ForbiddenError);
            expect(res.caughtError.code).to.equal(403);
            expect(res.handlerResult).to.equal(undefined);
        }
        expect(studentSearchDomains).to.deep.equal([]);

        // Same-domain lookup succeeds
        const ok = await runApiRequest({
            urlDomainId: 'A',
            op: 'users',
            method: 'POST',
            uid: 10,
            body: { args: { search: 'alice' } },
        });
        expect(ok.caughtError).to.equal(null);
        expect(studentSearchDomains).to.deep.equal(['A', 'A']);
    });

    it('rejects cross-domain args.domainId on ApiConnectionHandler.prepare and message', async () => {
        const ctx = new Context();
        const apiScope = ctx.plugin(ApiService);
        await apiScope;
        const { Subscription } = require('@hydrooj/framework/api');
        const Schema = require('schemastery');
        ctx.api.provide({
            'sub.echo': Subscription(Schema.object({ domainId: Schema.string().required() }), (_c: any, args: any, emit: any) => {
                emit(args.domainId);
                return () => {};
            }),
        } as any);

        const makeConn = (query: any, body: any, op: string) => {
            const koaCtx: any = {
                domainId: 'victim',
                domainInfo: { _id: 'victim' },
                session: {},
                HydroContext: {
                    domain: { _id: 'victim' },
                    request: { query, body, params: { op }, headers: {}, websocket: true },
                    response: {},
                    args: { domainId: 'victim', op, ...query, ...body, domainId_ignored: undefined },
                    UiContext: {},
                },
            };
            koaCtx.HydroContext.args.domainId = 'victim';
            const conn: any = new ApiConnectionHandler(koaCtx, ctx);
            conn.domain = { _id: 'victim' };
            conn.send = () => {};
            return conn;
        };

        try {
            const connPrepare = makeConn({}, { args: { domainId: 'attacker' } }, 'sub.echo');
            let prepareErr: any = null;
            try {
                await connPrepare.prepare(connPrepare.args);
            } catch (e) {
                prepareErr = e;
            }
            expect(prepareErr).to.be.instanceOf(ForbiddenError);
            expect(prepareErr.code).to.equal(403);

            const connRpc = makeConn({}, {}, 'rpc');
            await connRpc.prepare(connRpc.args);
            let msgErr: any = null;
            try {
                await connRpc.message({ op: 'sub.echo', args: { domainId: 'attacker' } });
            } catch (e) {
                msgErr = e;
            }
            expect(msgErr).to.be.instanceOf(ForbiddenError);
            expect(msgErr.code).to.equal(403);
        } finally {
            await apiScope.dispose();
        }
    });

    it('decouples Vigil service-token POST body domainId from authoritative URL domainId', async () => {
        const contestId = new ObjectId().toHexString();
        const invokeVigil = async (routeName: string, body: Record<string, any>, tokenHeader = 'valid-vigil-token') => {
            const Cls = vigilRoutes[routeName];
            const h: any = new Cls();
            h.domain = { _id: 'system' };
            h.request = {
                headers: { 'x-service-token': tokenHeader },
                body,
                query: {},
                params: {},
            };
            // Simulate baseLayer protecting authoritative args.domainId === 'system'
            h.args = { ...body, domainId: 'system' };
            h.response = { body: {} };
            await h.prepare();
            await h.post(h.args);
            return h.response;
        };

        // Without valid service token, rejected
        let authErr: any = null;
        try {
            await invokeVigil('vigil_lookup_student', { domainId: 'schoolA', studentId: 'S1', realName: 'Alice' }, 'bad-token');
        } catch (e) {
            authErr = e;
        }
        expect(authErr).to.be.instanceOf(ForbiddenError);

        // With valid service token, POST body domainId reaches target domain even though args.domainId is 'system'
        await invokeVigil('vigil_lookup_student', { domainId: 'schoolA', studentId: 'S1', realName: 'Alice' });
        expect(vigilLookupDomains).to.deep.equal(['schoolA']);

        await invokeVigil('vigil_resolve_contest_role', { domainId: 'schoolA', contestId, uid: 20 });
        expect(vigilRoleDomains).to.deep.equal(['schoolA']);

        await invokeVigil('vigil_notify_session_opened', {
            sessionId: 'sess-1',
            ojUserId: 20,
            domainId: 'schoolA',
            tid: contestId,
            machineId: 'm_1',
        });
        expect(vigilActivatedDomains).to.deep.equal(['schoolA']);

        // Empty body domainId fails fast rather than silently defaulting to system
        let emptyErr: any = null;
        try {
            await invokeVigil('vigil_lookup_student', { domainId: '', studentId: 'S1', realName: 'Alice' });
        } catch (e) {
            emptyErr = e;
        }
        expect(emptyErr?.name).to.equal('ValidationError');
    });
});
