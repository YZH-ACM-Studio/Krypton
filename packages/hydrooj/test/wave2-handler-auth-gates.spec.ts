import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';
import { ForbiddenError, Handler as FrameworkHandler } from '@hydrooj/framework';
import frameworkBaseLayer from '@hydrooj/framework/base';
import { LoginError, PermissionError, PrivilegeError } from '../src/error';

const Module = require('module');

(global as any).Hydro ||= {
    model: {},
    script: {},
    locales: {},
    ui: {},
    error: {},
    module: { hash: {} },
};
(global as any).Hydro.model.builtin = { PERM, PRIV };

function loadIsolated<T>(
    targetPath: string,
    stubs: Record<string, any>,
    options: { clearPaths?: string[] } = {},
): T {
    const resolvedTarget = require.resolve(targetPath);
    const resolvedStubs = new Map<string, any>(Object.entries(stubs));
    const prevLoad = Module._load;
    const prevCache = new Map<string, NodeModule | undefined>();
    const toClear = [resolvedTarget, ...(options.clearPaths || []).map((p) => require.resolve(p))];
    for (const p of toClear) {
        prevCache.set(p, require.cache[p]);
        delete require.cache[p];
    }
    Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename && toClear.includes(parent.filename) && resolvedStubs.has(request)) {
            return resolvedStubs.get(request);
        }
        return prevLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedTarget) as T;
    } finally {
        Module._load = prevLoad;
        for (const [p, entry] of prevCache.entries()) {
            if (entry) require.cache[p] = entry;
            else delete require.cache[p];
        }
    }
}

async function expectReject(work: Promise<unknown>, check: (error: any) => void) {
    try {
        await work;
    } catch (error) {
        check(error);
        return;
    }
    expect.fail('Expected promise to reject');
}

function loadRealUserClass() {
    const mod = loadIsolated<typeof import('../src/model/user')>('../src/model/user.ts', {
        '../service/db': { __esModule: true, default: { collection: () => ({}) } },
        '../service/bus': {
            __esModule: true,
            default: {
                on() {},
                broadcast() {},
                parallel: async () => undefined,
            },
        },
        './domain': { __esModule: true, default: {} },
        './setting': {
            SETTINGS_BY_KEY: {},
            DOMAIN_USER_SETTINGS_BY_KEY: {},
            FLAG_PUBLIC: 16,
            FLAG_PRIVATE: 32,
        },
        './system': { __esModule: true, default: { get: () => '' } },
        './token': { __esModule: true, default: {} },
    });
    return mod.User;
}

const RealUser = loadRealUserClass();

async function makeRealUser(opts: {
    uid: number;
    uname: string;
    priv: number;
    perm: bigint;
    domainId?: string;
    role?: string;
    scope?: bigint;
    password?: string;
}) {
    const udoc: any = {
        _id: opts.uid,
        uname: opts.uname,
        unameLower: opts.uname.toLowerCase(),
        mail: `${opts.uname}@test.local`,
        mailLower: `${opts.uname}@test.local`,
        priv: opts.priv,
        hashType: 'hydro',
        salt: 'salt',
        hash: opts.password ?? 'secret-pass',
    };
    const dudoc: any = {
        domainId: opts.domainId ?? 'system',
        uid: opts.uid,
        role: opts.role ?? 'default',
        perm: opts.perm,
    };
    const u = await new RealUser(udoc, dudoc, opts.scope ?? PERM.PERM_ALL).init();
    return u;
}

async function loadRealServerRuntime() {
    const capturedMixins: Array<Record<string, any>> = [];
    const serverMod = loadIsolated<typeof import('../src/service/server')>('../src/service/server.ts', {
        './db': { __esModule: true, default: { paginate: async () => [[], 0, 0] } },
        './layers/base': { __esModule: true, default: async (_c: any, next: any) => next() },
        './layers/domain': { __esModule: true, default: async (_c: any, next: any) => next() },
        './layers/user': { __esModule: true, default: async (_c: any, next: any) => next() },
        '../model/opcount': { inc: async () => undefined },
        '../model/oplog': { log: async () => new ObjectId() },
        '../model/system': { __esModule: true, default: { get: () => '' } },
        'koa-static-cache': () => async (_c: any, next: any) => next(),
    });

    const prevAddons = (global as any).addons;
    (global as any).addons = {};
    try {
        await serverMod.apply({
            i18n: { translate: (s: string) => s },
            plugin() {},
            async inject(_deps: string[], fn: (c: any) => void) {
                fn({
                    plugin() {},
                    inject: async () => undefined,
                    server: {
                        router: { url: (name: string) => `/${name}` },
                        addHandlerLayer() {},
                        addServerLayer() {},
                        addWSLayer() {},
                        addLayer() {},
                        setDefaultContext() {},
                        setEarlyErrorTransportResolver() {},
                        handlerMixin(mixin: Record<string, any>) {
                            capturedMixins.push(mixin);
                        },
                        httpHandlerMixin() {},
                        wsHandlerMixin() {},
                    },
                    on() {},
                    oauth: { providers: {} },
                });
            },
        } as any);
    } finally {
        (global as any).addons = prevAddons;
    }

    const realHandlerMixin = Object.assign({}, ...capturedMixins);
    expect(realHandlerMixin.checkPerm).to.be.a('function');
    expect(realHandlerMixin.checkPriv).to.be.a('function');

    class RealAuthHandler extends FrameworkHandler {
        domain: any;

        constructor(init?: {
            user?: any;
            domainId?: string;
            session?: Record<string, any>;
            args?: Record<string, any>;
            method?: string;
            path?: string;
            headers?: Record<string, any>;
            ip?: string;
        }) {
            const response: any = { status: 200, body: {}, template: null, redirect: null };
            const request: any = {
                method: init?.method ?? 'get',
                path: init?.path ?? '/',
                originalPath: init?.path ?? '/',
                headers: init?.headers ?? {},
                ip: init?.ip ?? '127.0.0.1',
                host: 'oj.test',
                hostname: 'oj.test',
                query: {},
                body: {},
                params: {},
                json: true,
                websocket: false,
            };
            const koaCtx: any = {
                session: init?.session ?? {},
                HydroContext: {
                    args: init?.args ?? {},
                    request,
                    response,
                    UiContext: {},
                    domain: { _id: init?.domainId ?? 'system' },
                    user: init?.user ?? null,
                },
            };
            super(koaCtx, { serial: async () => undefined, oauth: { list: async () => [], coll: { find: () => ({ toArray: async () => [] }) } } } as any);
            this.user = init?.user ?? null;
            this.domain = { _id: init?.domainId ?? 'system' };
        }

        url(name: string) {
            return `/${name}`;
        }

        async limitRate() {
            return undefined;
        }
    }

    RealAuthHandler.prototype.checkPerm = realHandlerMixin.checkPerm;
    RealAuthHandler.prototype.checkPriv = realHandlerMixin.checkPriv;

    return {
        RealAuthHandler,
        realHandlerMixin,
        requireSudo: serverMod.requireSudo,
    };
}

describe('Wave 2 TG-04 & TG-05: real handler auth, sudo, privilege & lockout gates', () => {
    describe('1. Real @hydrooj/framework Handler + server.ts checkPerm / checkPriv / requireSudo', () => {
        it('enforces real PermissionError / PrivilegeError without no-op stubs', async () => {
            // Raw framework Handler fails closed before mixin is installed
            const rawCtx: any = {
                session: {},
                HydroContext: { args: {}, request: {}, response: {}, UiContext: {} },
            };
            const rawHandler = new FrameworkHandler(rawCtx, {} as any);
            expect(() => rawHandler.checkPerm(PERM.PERM_EDIT_CONTEST)).to.throw('checkPerm was not implemented');
            expect(() => rawHandler.checkPriv(PRIV.PRIV_EDIT_SYSTEM)).to.throw('checkPriv was not implemented');

            const { RealAuthHandler } = await loadRealServerRuntime();

            // Logged-in user lacking PERM_EDIT_CONTEST -> PermissionError
            const regularUser = await makeRealUser({
                uid: 10,
                uname: 'student',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_VIEW,
            });
            const hPermFail = new RealAuthHandler({ user: regularUser });
            expect(() => hPermFail.checkPerm(PERM.PERM_EDIT_CONTEST)).to.throw(PermissionError);
            expect(() => hPermFail.checkPriv(PRIV.PRIV_EDIT_SYSTEM)).to.throw(PrivilegeError);

            // Anonymous / deactivated user lacking PRIV_USER_PROFILE -> PrivilegeError(PRIV_USER_PROFILE)
            const anonUser = await makeRealUser({
                uid: 0,
                uname: 'guest',
                priv: PRIV.PRIV_NONE,
                perm: 0n,
            });
            const hAnon = new RealAuthHandler({ user: anonUser });
            let caughtAnon: any;
            try {
                hAnon.checkPerm(PERM.PERM_EDIT_CONTEST);
            } catch (err) {
                caughtAnon = err;
            }
            expect(caughtAnon).to.be.instanceOf(PrivilegeError);
            expect(caughtAnon.params).to.include(PRIV.PRIV_USER_PROFILE);

            // Authorized user passes both checks
            const adminUser = await makeRealUser({
                uid: 2,
                uname: 'admin',
                priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM,
                perm: PERM.PERM_EDIT_CONTEST,
            });
            const hOk = new RealAuthHandler({ user: adminUser });
            expect(() => hOk.checkPerm(PERM.PERM_EDIT_CONTEST)).to.not.throw();
            expect(() => hOk.checkPriv(PRIV.PRIV_EDIT_SYSTEM)).to.not.throw();
        });

        it('enforces real requireSudo decorator against missing, expired, and fresh sudo timestamps', async () => {
            const { RealAuthHandler, requireSudo } = await loadRealServerRuntime();
            let executed = 0;

            class SudoProtectedHandler extends RealAuthHandler {
                @requireSudo
                postSensitive() {
                    executed += 1;
                    return 'ok';
                }
            }

            // Missing session.sudo -> blocked, redirects to user_sudo, returns 'cleanup'
            const noSudo = new SudoProtectedHandler({
                session: {},
                method: 'post',
                path: '/admin/danger',
                args: { action: 'reset' },
                headers: { referer: '/admin' },
            });
            expect(noSudo.postSensitive()).to.equal('cleanup');
            expect(executed).to.equal(0);
            expect(noSudo.response.redirect).to.equal('/user_sudo');
            expect(noSudo.session.sudoArgs).to.deep.equal({
                method: 'post',
                referer: '/admin',
                args: { action: 'reset' },
                redirect: '/admin/danger',
            });

            // Expired session.sudo (> 1 hour ago) -> still blocked
            const expiredSudo = new SudoProtectedHandler({
                session: { sudo: Date.now() - 3600_000 - 10_000 },
                method: 'post',
                path: '/admin/danger',
            });
            expect(expiredSudo.postSensitive()).to.equal('cleanup');
            expect(executed).to.equal(0);
            expect(expiredSudo.response.redirect).to.equal('/user_sudo');

            // Fresh session.sudo -> executes underlying method & consumes sudoArgs
            const freshSudo = new SudoProtectedHandler({
                session: {
                    sudo: Date.now() - 10_000,
                    sudoArgs: { referer: '/restored-referer' },
                },
                method: 'post',
                path: '/admin/danger',
            });
            expect(freshSudo.postSensitive()).to.equal('ok');
            expect(executed).to.equal(1);
            expect(freshSudo.request.headers.referer).to.equal('/restored-referer');
            expect(freshSudo.session.sudoArgs).to.equal(null);
        });
    });

    describe('2. contestops.ts real PermissionError, bad_time_window, and authoritativeDomainId gates', () => {
        async function setupContestOps() {
            const { RealAuthHandler } = await loadRealServerRuntime();
            const calls: Array<{ op: string; domainId: string; args: any[] }> = [];
            const srcTid = new ObjectId('650000000000000000000001');
            const clonedTid = new ObjectId('650000000000000000000002');
            const noopDec = () => (_t: any, _k: any, d: any) => d;

            const mod = loadIsolated<typeof import('../src/handler/contestops')>('../src/handler/contestops.ts', {
                hydrooj: {
                    Handler: RealAuthHandler,
                    OplogModel: { log: async () => undefined },
                    param: noopDec,
                    Types: {
                        ObjectId: [(v: any) => v, () => true],
                        Title: [String, () => true],
                        Int: [Number, () => true],
                    },
                },
                '../lib/auth-token': {
                    requireAuthToken: async () => ({ doc: { domainId: 'schoolA' } }),
                },
                '../model/contest': {
                    getMulti: (domainId: string) => {
                        calls.push({ op: 'getMulti', domainId, args: [] });
                        return {
                            limit: () => ({
                                toArray: async () => [
                                    {
                                        docId: srcTid,
                                        title: 'Spring Contest',
                                        rule: 'acm',
                                        beginAt: new Date(1_700_000_000_000),
                                        endAt: new Date(1_700_007_200_000),
                                        attend: 5,
                                        pids: [1001, 1002],
                                        lockAt: null,
                                    },
                                ],
                            }),
                        };
                    },
                    get: async (domainId: string, tid: ObjectId) => {
                        calls.push({ op: 'get', domainId, args: [tid] });
                        return {
                            docId: tid,
                            domainId,
                            title: 'Spring Contest',
                            content: 'statement',
                            rule: 'acm',
                            pids: [1001],
                            endAt: new Date(1_700_007_200_000),
                            lockAt: null,
                        };
                    },
                    getParticipationMode: () => 'individual',
                    add: async (domainId: string, ...rest: any[]) => {
                        calls.push({ op: 'add', domainId, args: rest });
                        return clonedTid;
                    },
                    edit: async (domainId: string, tid: ObjectId, patch: any) => {
                        calls.push({ op: 'edit', domainId, args: [tid, patch] });
                    },
                    recalcStatus: async (domainId: string, tid: ObjectId) => {
                        calls.push({ op: 'recalcStatus', domainId, args: [tid] });
                    },
                    unlockScoreboard: async (domainId: string, tid: ObjectId) => {
                        calls.push({ op: 'unlockScoreboard', domainId, args: [tid] });
                    },
                    getScoreboard: async function getScoreboard(domainId: string, tid: ObjectId, config: any) {
                        calls.push({ op: 'getScoreboard', domainId, args: [tid, config] });
                        return [
                            null,
                            [
                                [{ value: 'Rank' }, { value: 'User' }],
                                [{ value: '1' }, { value: 'alice' }],
                            ],
                        ];
                    },
                },
            });

            return { mod, calls, srcTid, clonedTid };
        }

        it('throws real PermissionError when PERM_EDIT_CONTEST is absent on list, clone, lock, unlock', async () => {
            const { mod, calls, srcTid } = await setupContestOps();
            const unprivileged = await makeRealUser({
                uid: 30,
                uname: 'viewer',
                domainId: 'schoolA',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_VIEW,
            });

            const ListCtor = mod.ContestListHandler as any;
            const CloneCtor = mod.ContestCloneHandler as any;
            const LockCtor = mod.ContestLockHandler as any;
            const UnlockCtor = mod.ContestUnlockHandler as any;

            await expectReject(new ListCtor({ user: unprivileged, domainId: 'schoolA' }).get(), (err) => {
                expect(err).to.be.instanceOf(PermissionError);
            });
            await expectReject(
                new CloneCtor({ user: unprivileged, domainId: 'schoolA' }).post({}, srcTid, 'Clone', 1000, 2000),
                (err) => expect(err).to.be.instanceOf(PermissionError),
            );
            await expectReject(
                new LockCtor({ user: unprivileged, domainId: 'schoolA' }).post({}, srcTid, 30),
                (err) => expect(err).to.be.instanceOf(PermissionError),
            );
            await expectReject(
                new UnlockCtor({ user: unprivileged, domainId: 'schoolA' }).post({}, srcTid),
                (err) => expect(err).to.be.instanceOf(PermissionError),
            );

            // No model operation may run before checkPerm succeeds
            expect(calls).to.have.length(0);
        });

        it('enforces PERM_VIEW_CONTEST_SCOREBOARD fallback and allows editors/admins on ContestScoreboardHandler', async () => {
            const { mod, calls, srcTid } = await setupContestOps();
            const ScoreboardCtor = mod.ContestScoreboardHandler as any;

            const noScoreboardPerm = await makeRealUser({
                uid: 31,
                uname: 'regular',
                domainId: 'schoolA',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_VIEW,
            });
            await expectReject(
                new ScoreboardCtor({ user: noScoreboardPerm, domainId: 'schoolA' }).get({ domainId: 'victimDomain' }, srcTid),
                (err) => expect(err).to.be.instanceOf(PermissionError),
            );
            expect(calls).to.have.length(0);

            const scoreboardOnly = await makeRealUser({
                uid: 32,
                uname: 'observer',
                domainId: 'schoolA',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_VIEW_CONTEST_SCOREBOARD,
            });
            const okHandler = new ScoreboardCtor({ user: scoreboardOnly, domainId: 'schoolA' });
            await okHandler.get({ domainId: 'victimDomain' }, srcTid);
            expect(okHandler.response.body.title).to.equal('Spring Contest');
            expect(okHandler.response.body.csv).to.include('Rank,User');
            expect(calls.map((c) => [c.op, c.domainId])).to.deep.equal([
                ['get', 'schoolA'],
                ['getScoreboard', 'schoolA'],
            ]);
        });

        it('rejects beginAt >= endAt with 400 bad_time_window and scopes all contestops mutations to authoritativeDomainId', async () => {
            const { mod, calls, srcTid, clonedTid } = await setupContestOps();
            const editor = await makeRealUser({
                uid: 33,
                uname: 'editor',
                domainId: 'schoolA',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_EDIT_CONTEST,
            });

            const ListCtor = mod.ContestListHandler as any;
            const CloneCtor = mod.ContestCloneHandler as any;
            const LockCtor = mod.ContestLockHandler as any;
            const UnlockCtor = mod.ContestUnlockHandler as any;

            // beginAt === endAt -> 400 bad_time_window
            const equalWin = new CloneCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await equalWin.post({ domainId: 'victimDomain' }, srcTid, 'Equal Window', 1_700_000_000_000, 1_700_000_000_000);
            expect(equalWin.response.status).to.equal(400);
            expect(equalWin.response.body).to.deep.equal({ error: 'bad_time_window' });

            // beginAt > endAt -> 400 bad_time_window
            const reversedWin = new CloneCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await reversedWin.post({ domainId: 'victimDomain' }, srcTid, 'Reversed Window', 1_700_005_000_000, 1_700_000_000_000);
            expect(reversedWin.response.status).to.equal(400);
            expect(reversedWin.response.body).to.deep.equal({ error: 'bad_time_window' });
            expect(calls.filter((c) => c.op === 'add')).to.have.length(0);

            // Valid list, clone, lock, unlock all scope to authoritative domain 'schoolA' (never spoofed 'victimDomain')
            calls.length = 0;
            const listH = new ListCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await listH.get();
            expect(listH.response.body.domainId).to.equal('schoolA');

            const cloneH = new CloneCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await cloneH.post({ domainId: 'victimDomain' }, srcTid, 'Valid Clone', 1_700_000_000_000, 1_700_003_600_000);
            expect(cloneH.response.body).to.deep.equal({ tid: clonedTid.toHexString() });

            const lockH = new LockCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await lockH.post({ domainId: 'victimDomain' }, srcTid, 60);
            expect(lockH.response.body).to.deep.equal({ ok: true });

            const unlockH = new UnlockCtor({ user: editor, domainId: 'schoolA', args: { domainId: 'victimDomain' } });
            await unlockH.post({ domainId: 'victimDomain' }, srcTid);
            expect(unlockH.response.body).to.deep.equal({ ok: true });

            expect(calls.every((c) => c.domainId === 'schoolA')).to.equal(true);
            expect(calls.map((c) => c.op)).to.deep.equal([
                'getMulti',
                'get',
                'add',
                'get',
                'edit',
                'recalcStatus',
                'unlockScoreboard',
            ]);
        });

        it('P1 #54:T06-D-07 / #85:T06-B-6: filters configured/contest-rule sets from list, rejects cloning them or legacy quota exams, and copies legacy exam score', async () => {
            const { RealAuthHandler } = await loadRealServerRuntime();
            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const { createDraftConfig } = require('@hydrooj/common') as typeof import('@hydrooj/common');
            const addedExtra: Array<Record<string, unknown>> = [];
            const legacyAcmTid = new ObjectId();
            const legacyExamTid = new ObjectId();
            const legacyQuotaExamTid = new ObjectId();
            const configuredContestTid = new ObjectId();
            const configuredExamTid = new ObjectId();

            const contestRows: Record<string, any> = {
                [legacyAcmTid.toHexString()]: {
                    docId: legacyAcmTid,
                    domainId: 'schoolA',
                    title: 'Legacy ACM',
                    content: 'acm',
                    rule: 'acm',
                    pids: [1],
                    beginAt: new Date(1_700_000_000_000),
                    endAt: new Date(1_700_007_200_000),
                    attend: 1,
                },
                [legacyExamTid.toHexString()]: {
                    docId: legacyExamTid,
                    domainId: 'schoolA',
                    title: 'Legacy Fixed Exam',
                    content: 'exam',
                    rule: 'exam',
                    pids: [1, 2],
                    score: { 1: 40, 2: 60 },
                    beginAt: new Date(1_700_000_000_000),
                    endAt: new Date(1_700_007_200_000),
                    attend: 2,
                },
                [legacyQuotaExamTid.toHexString()]: {
                    docId: legacyQuotaExamTid,
                    domainId: 'schoolA',
                    title: 'Legacy Quota Exam',
                    content: 'quota',
                    rule: 'exam',
                    pids: [1, 2],
                    examPaperQuotas: { single: 1 },
                    beginAt: new Date(1_700_000_000_000),
                    endAt: new Date(1_700_007_200_000),
                    attend: 3,
                },
                [configuredContestTid.toHexString()]: {
                    docId: configuredContestTid,
                    domainId: 'schoolA',
                    title: 'Configured Contest',
                    content: 'cfg',
                    rule: 'contest',
                    setConfig: createDraftConfig('contest'),
                    pids: [1],
                    beginAt: new Date(1_700_000_000_000),
                    endAt: new Date(1_700_007_200_000),
                    attend: 4,
                },
                [configuredExamTid.toHexString()]: {
                    docId: configuredExamTid,
                    domainId: 'schoolA',
                    title: 'Configured Exam',
                    content: 'cfg-exam',
                    rule: 'exam',
                    setConfig: createDraftConfig('exam'),
                    pids: [1],
                    beginAt: new Date(1_700_000_000_000),
                    endAt: new Date(1_700_007_200_000),
                    attend: 5,
                },
            };

            const mod = loadIsolated<typeof import('../src/handler/contestops')>('../src/handler/contestops.ts', {
                hydrooj: {
                    Handler: RealAuthHandler,
                    OplogModel: { log: async () => undefined },
                    param: noopDec,
                    Types: {
                        ObjectId: [(v: any) => v, () => true],
                        Title: [String, () => true],
                        Int: [Number, () => true],
                    },
                },
                '../lib/auth-token': {
                    requireAuthToken: async () => ({ doc: { domainId: 'schoolA' } }),
                },
                '../model/contest': {
                    getMulti: () => ({ limit: () => ({ toArray: async () => Object.values(contestRows) }) }),
                    get: async (_d: string, tid: ObjectId) => contestRows[tid.toHexString()],
                    getParticipationMode: () => 'individual',
                    add: async (_d: string, _title: string, _c: string, _o: number, _rule: string, _b: Date, _e: Date, _p: number[], _r: boolean, extra: any) => {
                        addedExtra.push(extra);
                        return new ObjectId();
                    },
                    edit: async () => undefined,
                    recalcStatus: async () => undefined,
                    unlockScoreboard: async () => undefined,
                    getScoreboard: async () => [null, []],
                },
            });

            const editor = await makeRealUser({
                uid: 35,
                uname: 'editor35',
                domainId: 'schoolA',
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_EDIT_CONTEST,
            });
            const ListCtor = mod.ContestListHandler as any;
            const CloneCtor = mod.ContestCloneHandler as any;

            const listH = new ListCtor({ user: editor, domainId: 'schoolA' });
            await listH.get();
            const listedTids = (listH.response.body.contests as Array<{ tid: string }>).map((c) => c.tid);
            expect(listedTids).to.include(legacyAcmTid.toHexString());
            expect(listedTids).to.include(legacyExamTid.toHexString());
            expect(listedTids).not.to.include(configuredContestTid.toHexString());
            expect(listedTids).not.to.include(configuredExamTid.toHexString());

            // Rejects configured contest/exam and legacy quota exam with ValidationError (not rule crash) and 0 add calls
            for (const badTid of [configuredContestTid, configuredExamTid, legacyQuotaExamTid]) {
                await expectReject(
                    new CloneCtor({ user: editor, domainId: 'schoolA' }).post({}, badTid, 'Clone', 1_700_000_000_000, 1_700_003_600_000),
                    (err) => {
                        expect(err?.name).to.equal('ValidationError');
                        expect((err as { params?: unknown[] }).params?.[0]).not.to.equal('rule');
                    },
                );
            }
            expect(addedExtra).to.have.length(0);

            // Legacy fixed exam clone preserves score
            const okClone = new CloneCtor({ user: editor, domainId: 'schoolA' });
            await okClone.post({}, legacyExamTid, 'Cloned Fixed Exam', 1_700_000_000_000, 1_700_003_600_000);
            expect(addedExtra).to.have.length(1);
            expect(addedExtra[0].score).to.deep.equal({ 1: 40, 2: 60 });
        });
    });

    describe('3. admin-account.ts real PrivilegeError, impersonation guard & re-auth gates', () => {
        async function setupAdminAccount() {
            const { RealAuthHandler } = await loadRealServerRuntime();
            const registeredRoutes: Array<{ name: string; path: string; ctor: any; priv?: number }> = [];
            const dbUsers = new Map<number, any>();
            let userMutations = 0;
            const noopDec = () => (_t: any, _k: any, d: any) => d;

            const prevHydroHash = (global as any).Hydro.module.hash.hydro;
            (global as any).Hydro.module.hash.hydro = async (password: string, _salt: string, u: any) => password === u._hash;
            const restoreHash = () => {
                if (prevHydroHash === undefined) delete (global as any).Hydro.module.hash.hydro;
                else (global as any).Hydro.module.hash.hydro = prevHydroHash;
            };

            const mod = loadIsolated<typeof import('../src/handler/admin-account')>('../src/handler/admin-account.ts', {
                '../service/server': {
                    Handler: RealAuthHandler,
                    param: noopDec,
                    Types: {
                        Int: [Number, () => true],
                        Username: [String, () => true],
                        Email: [String, () => true],
                        Password: [String, () => true],
                    },
                },
                '../service/db': { __esModule: true, default: { collection: () => ({}) } },
                './oplog': { add: async () => { throw new Error('Denied account changes must not write an audit record'); } },
                '../service/student-directory': { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}) }) },
                '../lib/avatar': { __esModule: true, default: () => '' },
                '../lib/auth-token': {
                    listAuthTokens: async () => [],
                    revokeAuthTokensByUid: async () => 0,
                },
                '../model/document': { TYPE_PROBLEM: 10, coll: { countDocuments: async () => 0 } },
                '../model/domain': { __esModule: true, default: { collUser: {} } },
                '../model/oplog': {
                    add: async () => new ObjectId(),
                    coll: { updateOne: async () => ({ matchedCount: 1 }) },
                },
                '../model/record': { __esModule: true, default: { coll: { countDocuments: async () => 0 } } },
                '../model/system': { __esModule: true, default: { get: () => PRIV.PRIV_USER_PROFILE } },
                '../model/token': { __esModule: true, default: { delAccountAccessByUid: async () => ({ deletedCount: 0 }) } },
                '../model/user': {
                    __esModule: true,
                    default: {
                        coll: {
                            findOne: async (filter: any) => dbUsers.get(filter._id) ?? null,
                        },
                        setById: async () => {
                            userMutations += 1;
                        },
                    },
                    handleMailLower: (m: string) => m.trim().toLowerCase(),
                },
            }, { clearPaths: ['../src/model/virtual-account'] });

            await mod.apply({
                Route(name: string, path: string, ctor: any, priv?: number) {
                    registeredRoutes.push({ name, path, ctor, priv });
                },
            } as any);

            return { mod, registeredRoutes, dbUsers, getUserMutations: () => userMutations, restoreHash };
        }

        it('rejects unprivileged and impersonating callers with real PrivilegeError / ForbiddenError', async () => {
            const { registeredRoutes, restoreHash } = await setupAdminAccount();
            try {
                const listRoute = registeredRoutes.find((r) => r.name === 'admin_accounts')!;
                const detailRoute = registeredRoutes.find((r) => r.name === 'admin_account_detail')!;
                const returnRoute = registeredRoutes.find((r) => r.name === 'admin_accounts_return')!;
                const ListHandler = listRoute.ctor;
                const DetailHandler = detailRoute.ctor;
                const ReturnHandler = returnRoute.ctor;

                expect(listRoute.priv).to.equal(PRIV.PRIV_EDIT_SYSTEM);
                expect(detailRoute.priv).to.equal(PRIV.PRIV_EDIT_SYSTEM);

                const regularUser = await makeRealUser({
                    uid: 40,
                    uname: 'student',
                    priv: PRIV.PRIV_USER_PROFILE,
                    perm: PERM.PERM_ALL,
                });
                const guestUser = await makeRealUser({
                    uid: 0,
                    uname: 'guest',
                    priv: PRIV.PRIV_NONE,
                    perm: 0n,
                });
                const sysAdmin = await makeRealUser({
                    uid: 5,
                    uname: 'sysadmin',
                    priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM,
                    perm: PERM.PERM_ALL,
                    password: 'correct-admin-password',
                });

                // Non-admin throws real PrivilegeError in prepare()
                await expectReject(new ListHandler({ user: regularUser }).prepare(), (err) => {
                    expect(err).to.be.instanceOf(PrivilegeError);
                });
                await expectReject(new DetailHandler({ user: guestUser }).prepare(), (err) => {
                    expect(err).to.be.instanceOf(PrivilegeError);
                });

                // Impersonating system admin (session.sudoUid set) throws real ForbiddenError
                await expectReject(
                    new ListHandler({ user: sysAdmin, session: { sudoUid: 2 } }).prepare(),
                    (err) => {
                        expect(err).to.be.instanceOf(ForbiddenError);
                    },
                );

                // Clean system admin passes prepare()
                await new ListHandler({ user: sysAdmin, session: {} }).prepare();

                // AdminAccountsReturnHandler rejects non-impersonating session
                await expectReject(
                    new ReturnHandler({ user: regularUser, session: {} }).post(),
                    (err) => {
                        expect(err).to.be.instanceOf(ForbiddenError);
                    },
                );
            } finally {
                restoreHash();
            }
        });

        it('rejects wrong admin password and revoked admin privilege before mutating target account', async () => {
            const { registeredRoutes, dbUsers, getUserMutations, restoreHash } = await setupAdminAccount();
            try {
                const listRoute = registeredRoutes.find((r) => r.name === 'admin_accounts')!;
                const ListHandler = listRoute.ctor;

                const sysAdmin = await makeRealUser({
                    uid: 5,
                    uname: 'sysadmin',
                    priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM,
                    perm: PERM.PERM_ALL,
                    password: 'correct-admin-password',
                });
                dbUsers.set(5, { _id: 5, uname: 'sysadmin', priv: PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM });
                dbUsers.set(99, { _id: 99, uname: 'target', priv: PRIV.PRIV_USER_PROFILE });

                // Wrong password -> real LoginError, zero mutations
                const badPwHandler = new ListHandler({ user: sysAdmin, session: {} });
                await expectReject(
                    badPwHandler.postDisable({ uid: 99, expectedPriv: PRIV.PRIV_USER_PROFILE, password: 'wrong-password' }),
                    (err) => {
                        expect(err).to.be.instanceOf(LoginError);
                    },
                );
                expect(getUserMutations()).to.equal(0);

                // Admin privilege revoked in DB -> real ForbiddenError even with correct password
                dbUsers.set(5, { _id: 5, uname: 'sysadmin', priv: PRIV.PRIV_USER_PROFILE });
                const revokedAdminHandler = new ListHandler({ user: sysAdmin, session: {} });
                await expectReject(
                    revokedAdminHandler.postDisable({
                        uid: 99,
                        expectedPriv: PRIV.PRIV_USER_PROFILE,
                        password: 'correct-admin-password',
                    }),
                    (err) => {
                        expect(err).to.be.instanceOf(ForbiddenError);
                    },
                );
                expect(getUserMutations()).to.equal(0);
            } finally {
                restoreHash();
            }
        });
    });

    describe('4. krypton-vigilguard lockout.ts blocks non-KVS browser requests (never 200 {})', () => {
        function setupLockout(contestId: ObjectId, domainId = 'system', clientSession: any = null) {
            return loadIsolated<any>('../../krypton-vigilguard/src/lockout.ts', {
                'hydrooj/src/model/builtin': {
                    PERM: { PERM_EDIT_CONTEST: PERM.PERM_EDIT_CONTEST, PERM_ALL: PERM.PERM_ALL },
                    PRIV: { PRIV_EDIT_SYSTEM: PRIV.PRIV_EDIT_SYSTEM },
                },
                'hydrooj/src/model/contest': {
                    effectiveLockoutWindow: () => ({
                        blockStart: new Date(Date.now() - 60_000),
                        blockEnd: new Date(Date.now() + 60_000),
                    }),
                    getParticipationMode: () => 'individual',
                    isTeamBatchFinalizationPending: () => false,
                    hasParticipantScope: () => false,
                    getStatus: async () => ({ attend: 1 }),
                },
                'hydrooj/src/model/contest-team': { getTeamByMember: async () => null },
                'hydrooj/src/model/document': {
                    TYPE_CONTEST: 30,
                    coll: {
                        find: () => ({
                            async *[Symbol.asyncIterator]() {
                                yield {
                                    _id: contestId,
                                    docId: contestId,
                                    domainId,
                                    title: 'Locked Exam',
                                    owner: 2,
                                    maintainer: [],
                                    participantScopeMode: 'none',
                                    assign: [],
                                };
                            },
                        }),
                    },
                },
                'hydrooj/src/model/user': { __esModule: true, default: { listGroup: async () => [] } },
                './helpers': {
                    clientSessionKeyFromSession: () => (clientSession ? 'sid-kvs' : ''),
                    currentClientSession: async () => clientSession,
                    hitsParticipantScope: async () => true,
                },
            });
        }

        async function runThroughBaseLayer(opts: {
            lockout: any;
            path: string;
            originalPath?: string;
            domainId?: string;
            accept: string;
            uid?: number;
            runHandlerBeforePrepare?: boolean;
        }) {
            const baseMiddleware = frameworkBaseLayer({ error() {} }, '', '');
            const redirects: string[] = [];
            let businessLogicRan = false;
            const domainId = opts.domainId ?? 'system';
            const uid = opts.uid ?? 77;
            const student = await makeRealUser({
                uid,
                uname: 'exam-student',
                domainId,
                priv: PRIV.PRIV_USER_PROFILE,
                perm: PERM.PERM_VIEW,
            });
            const koaCtx: any = {
                request: {
                    method: 'GET',
                    host: 'oj.test',
                    hostname: 'oj.test',
                    ip: '127.0.0.1',
                    headers: { accept: opts.accept },
                    body: {},
                    path: opts.path,
                },
                response: { status: 404, type: '', get: () => '', remove() {} },
                params: {},
                query: {},
                cookies: {},
                path: opts.path,
                originalPath: opts.originalPath ?? opts.path,
                querystring: '',
                session: { uid, scope: PERM.PERM_ALL.toString() },
                body: null,
                vary() {},
                set() {},
                redirect(url: string) {
                    redirects.push(url);
                },
            };

            await baseMiddleware(koaCtx, async () => {
                koaCtx.HydroContext.user = student;
                koaCtx.HydroContext.domain = { _id: domainId };
                await opts.lockout.vigilGuardLockoutLayer(koaCtx, async () => {
                    const handler: any = {
                        context: koaCtx,
                        session: koaCtx.session,
                        response: koaCtx.HydroContext.response,
                        request: koaCtx.HydroContext.request,
                        user: koaCtx.HydroContext.user,
                        domain: koaCtx.HydroContext.domain,
                    };
                    koaCtx.handler = handler;
                    if (opts.runHandlerBeforePrepare !== false) {
                        const control = opts.lockout.enforceBoundClientHandler(handler);
                        if (control === 'cleanup') return;
                    }
                    businessLogicRan = true;
                });
            });

            return { koaCtx, redirects, businessLogicRan };
        }

        it('blocks ordinary HTML and domain-prefixed non-KVS browser requests with 302 redirect (never 200 {})', async () => {
            const contestId = new ObjectId('650000000000000000000901');
            const lockout = setupLockout(contestId, 'schoolA');

            const htmlRes = await runThroughBaseLayer({
                lockout,
                path: '/record',
                originalPath: '/d/schoolA/record',
                domainId: 'schoolA',
                accept: 'text/html',
            });

            expect(htmlRes.businessLogicRan).to.equal(false);
            expect(htmlRes.koaCtx.session.uid).to.equal(0);
            expect(htmlRes.koaCtx.response.status).to.not.equal(200);
            expect(htmlRes.koaCtx.response.status).to.equal(302);
            expect(htmlRes.redirects).to.deep.equal([`/d/schoolA/client-required-notice?tid=${contestId.toHexString()}`]);
        });

        it('blocks non-KVS JSON browser requests with non-200 lockout response (never 200 {})', async () => {
            const contestId = new ObjectId('650000000000000000000902');
            const lockout = setupLockout(contestId, 'system');

            const jsonRes = await runThroughBaseLayer({
                lockout,
                path: '/record',
                domainId: 'system',
                accept: 'application/json',
            });

            expect(jsonRes.businessLogicRan).to.equal(false);
            expect(jsonRes.koaCtx.session.uid).to.equal(0);
            expect(jsonRes.koaCtx.response.status).to.not.equal(200);
            expect(jsonRes.koaCtx.response.status).to.equal(302);
            expect(jsonRes.koaCtx.body).to.not.equal('{}');
            expect(JSON.parse(jsonRes.koaCtx.body)).to.deep.equal({
                url: `/client-required-notice?tid=${contestId.toHexString()}`,
            });
        });

        it('confines bound KVS client session to its exam workspace and blocks out-of-workspace navigation', async () => {
            const contestId = new ObjectId('650000000000000000000903');
            const lockout = setupLockout(contestId, 'schoolA', {
                contestId,
                domainId: 'schoolA',
                uid: 77,
            });

            const blocked = await runThroughBaseLayer({
                lockout,
                path: '/d/schoolA/p/P1001',
                domainId: 'schoolA',
                accept: 'text/html',
                uid: 77,
            });
            expect(blocked.businessLogicRan).to.equal(false);
            expect(blocked.koaCtx.response.status).to.equal(302);
            expect(blocked.redirects).to.deep.equal([`/d/schoolA/exam-mode/${contestId.toHexString()}`]);

            const allowed = await runThroughBaseLayer({
                lockout,
                path: `/d/schoolA/exam-mode/${contestId.toHexString()}/problem/1001`,
                domainId: 'schoolA',
                accept: 'text/html',
                uid: 77,
            });
            expect(allowed.businessLogicRan).to.equal(true);
            expect(allowed.redirects).to.deep.equal([]);
        });
    });
});
