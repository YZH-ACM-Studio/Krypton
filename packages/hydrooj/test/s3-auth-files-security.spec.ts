import { expect } from 'chai';
import { after, beforeEach, describe, it } from 'node:test';
import { Binary } from 'mongodb';

(global as any).Hydro ||= { model: {}, script: {}, locales: {}, ui: {}, error: {}, module: { hash: {} } };
const { PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

const Module = require('module');

interface TestUser {
    _id: number;
    uname: string;
    priv: number;
    banReason?: string;
    _files: Array<{ _id: string; name: string; size: number }>;
    _authenticators?: Array<{ credentialID: Binary; credentialPublicKey: Binary; counter: number }>;
    hasPriv: (...privs: number[]) => boolean;
    hasPerm: () => boolean;
    private: () => Promise<TestUser>;
}

function makeUser(uid: number, priv: number, extra: Partial<TestUser> = {}): TestUser {
    const u: TestUser = {
        _id: uid,
        uname: uid === 0 ? 'Guest' : `user${uid}`,
        priv,
        _files: [],
        hasPriv(...privs: number[]) {
            return privs.some((p) => (this.priv & p) === p);
        },
        hasPerm() {
            return false;
        },
        async private() {
            return this;
        },
        ...extra,
    };
    return u;
}

const credentialBuf = Buffer.from('cred-id-1234567890');
const credentialB64Url = credentialBuf.toString('base64url');

let usersById: Record<number, TestUser | null> = {};
let usersByEmail: Record<string, TestUser | null> = {};
let tokenStore: Record<string, any> = {};
let deletedTokens: string[] = [];
let oauthGetMap: Record<string, number | null> = {};
let oauthSetCalls: Array<{ type: string; id: string; uid: number }> = [];
let storagePutCalls: Array<{ path: string; uid: number }> = [];
let storageDelCalls: Array<{ paths: string[]; uid: number }> = [];
let userSetByIdCalls: Array<{ uid: number; set: any }> = [];

const userModelStub: any = {
    coll: {
        async findOne() {
            return usersById[5] ? { _id: 5 } : null;
        },
    },
    async getById(_domainId: string, uid: number) {
        return usersById[uid] ?? null;
    },
    async getByEmail(_domainId: string, email: string) {
        return usersByEmail[email] ?? null;
    },
    async getByUname() {
        return null;
    },
    async setById(uid: number, $set: any) {
        userSetByIdCalls.push({ uid, set: $set });
        return null;
    },
};

const tokenStub: any = {
    TYPE_WEBAUTHN: 4,
    TYPE_OAUTH: 5,
    TYPE_REGISTRATION: 1,
    async get(id: string) {
        return tokenStore[id] ?? null;
    },
    async del(id: string) {
        deletedTokens.push(id);
        delete tokenStore[id];
    },
    async update(id: string, _type: number, _exp: number, data: any) {
        tokenStore[id] = { ...(tokenStore[id] || {}), ...data };
    },
    async add() {
        return ['reg-token'];
    },
};

const storageStub: any = {
    async put(target: string, _filepath: string, uid: number) {
        storagePutCalls.push({ path: target, uid });
    },
    async getMeta() {
        return { size: 12, lastModified: new Date(), etag: 'etag-1' };
    },
    async del(paths: string[], uid: number) {
        storageDelCalls.push({ paths, uid });
    },
};

const systemStub = {
    get(key: string) {
        if (key === 'limit.user_files') return 10;
        if (key === 'limit.user_files_size') return 1024 * 1024;
        if (key === 'authn.host') return '';
        if (key === 'server.login') return true;
        if (key === 'session.unsaved_expire_seconds') return 3600;
        return '';
    },
};

const userHandlerPath = require.resolve('../src/handler/user.ts');
const miscHandlerPath = require.resolve('../src/handler/misc.ts');
const originalLoad = Module._load;
const cacheBefore = new Set(Object.keys(require.cache));

const registeredRoutes: Record<string, { path: string; handler: any; priv?: number }> = {};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const from = parent?.filename;
    if (from === userHandlerPath) {
        if (request === '@simplewebauthn/server') {
            return {
                generateAuthenticationOptions: async () => ({ challenge: 'ch-1' }),
                verifyAuthenticationResponse: async () => ({ verified: true, authenticationInfo: { newCounter: 2 } }),
            };
        }
        if (request === '../model/user') return { __esModule: true, default: userModelStub, deleteUserCache: () => true };
        if (request === '../model/token') return { __esModule: true, default: tokenStub };
        if (request === '../model/system') return { __esModule: true, default: systemStub };
        if (request === '../model/oplog') return { log: async () => undefined };
        if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => null } };
        if (request === '../model/domain') return { __esModule: true, default: {} };
        if (request === '../model/contest') return {};
        if (request === '../model/contextual-completion') return { contextualCompletionService: {} };
        if (request === '../model/practice-integrity') return { practiceIntegrityService: {} };
        if (request === '../model/problem') return { __esModule: true, default: {} };
        if (request === '../model/problem-set-access') return { problemSetAccessService: {} };
        if (request === '../model/record') return { __esModule: true, default: {} };
        if (request === '../model/schedule') return { __esModule: true, default: {} };
        if (request === '../model/solution') return { __esModule: true, default: {} };
        if (request === '../model/training') return {};
        if (request === '../model/virtual-account') return { isReservedVirtualAccountEmail: () => false, isVirtualAccountDoc: () => false };
        if (request === '../script/deleteUser') return { assertUserHasNoSharedAssets: async () => undefined };
        if (request === '../lib/mail') return { sendMail: async () => undefined };
        if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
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
    if (from === miscHandlerPath) {
        if (request === '../model/user') return { __esModule: true, default: userModelStub };
        if (request === '../model/storage') return { __esModule: true, default: storageStub };
        if (request === '../model/system') return { __esModule: true, default: systemStub };
        if (request === '../model/oplog') return { log: async () => undefined };
        if (request === '../service/storage') return { encodeRFC5987ValueChars: (s: string) => s };
        if (request === '../service/server') {
            const { param, post } = require('@hydrooj/framework/decorators');
            const { Types } = require('@hydrooj/framework/validator');
            return {
                Handler: class {},
                param,
                post,
                Types,
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let UserWebauthnHandler: any;
let OauthCallbackHandler: any;
let FilesHandler: any;

try {
    delete require.cache[userHandlerPath];
    delete require.cache[miscHandlerPath];
    const userMod = require(userHandlerPath);
    const miscMod = require(miscHandlerPath);
    userMod.apply({
        Route(name: string, path: string, handler: any, priv?: number) {
            registeredRoutes[name] = { path, handler, priv };
        },
        oauth: { provide() {} },
        inject: async () => undefined,
    });
    miscMod.apply({
        Route(name: string, path: string, handler: any, priv?: number) {
            registeredRoutes[name] = { path, handler, priv };
        },
    });
    UserWebauthnHandler = registeredRoutes.user_webauthn.handler;
    OauthCallbackHandler = registeredRoutes.user_oauth_callback.handler;
    FilesHandler = miscMod.FilesHandler;
} finally {
    Module._load = originalLoad;
}

after(() => {
    for (const key of Object.keys(require.cache)) {
        if (!cacheBefore.has(key)) delete require.cache[key];
    }
});

function attachHandlerRuntime(h: any, actor: TestUser) {
    const { PrivilegeError } = require('../src/error');
    (global as any).Hydro ||= { model: {} };
    (global as any).Hydro.model.builtin = { PRIV };
    h.user = actor;
    h.domain = { _id: 'system' };
    h.args = { domainId: 'system' };
    h.session = {};
    h.context = { HydroContext: {} };
    h.request = {
        ip: '127.0.0.1',
        hostname: 'oj.test',
        headers: { origin: 'https://oj.test' },
        referer: '/',
        files: {},
        body: {},
        query: {},
        params: {},
    };
    h.response = { body: {} };
    h.url = () => '/';
    h.back = () => undefined;
    h.limitRate = async () => undefined;
    h.checkPriv = (...privs: number[]) => {
        if (!h.user.hasPriv(...privs)) throw new PrivilegeError(...privs);
    };
    return h;
}

beforeEach(() => {
    usersById = {};
    usersByEmail = {};
    tokenStore = {};
    deletedTokens = [];
    oauthGetMap = {};
    oauthSetCalls = [];
    storagePutCalls = [];
    storageDelCalls = [];
    userSetByIdCalls = [];
});

describe('S3 ban bypass prevention and /file authorization', () => {
    it('rejects banned users on WebAuthn login callback and handles missing loginUser cleanly', async () => {
        const authenticator = {
            credentialID: new Binary(credentialBuf),
            credentialPublicKey: new Binary(Buffer.from('pub-key')),
            counter: 1,
        };
        usersById[5] = makeUser(5, PRIV.PRIV_NONE, {
            banReason: 'cheating',
            _authenticators: [authenticator],
        });
        tokenStore['ch-banned'] = { uid: 'login' };

        const h = attachHandlerRuntime(new UserWebauthnHandler(), makeUser(0, PRIV.PRIV_NONE));
        h.session.challenge = 'ch-banned';

        let err: any = null;
        try {
            await h.post({ domainId: 'system', result: { id: credentialB64Url }, redirect: '' });
        } catch (e) {
            err = e;
        }
        expect(err?.name).to.equal('BlacklistedError');
        expect(err?.code).to.equal(403);
        expect(h.session.uid).to.equal(undefined);
        expect(deletedTokens).to.include('ch-banned');

        // Also verify active user succeeds on WebAuthn login
        usersById[5] = makeUser(5, PRIV.PRIV_USER_PROFILE, { _authenticators: [authenticator] });
        tokenStore['ch-ok'] = { uid: 'login' };
        const hOk = attachHandlerRuntime(new UserWebauthnHandler(), makeUser(0, PRIV.PRIV_NONE));
        hOk.session.challenge = 'ch-ok';
        await hOk.post({ domainId: 'system', result: { id: credentialB64Url }, redirect: '' });
        expect(hOk.session.uid).to.equal(5);
    });

    it('rejects banned users and missing accounts in OAuth callback (both bound and email-matched)', async () => {
        const makeOauthHandler = (callbackResult: { _id: string; email: string }) => {
            const h = attachHandlerRuntime(new OauthCallbackHandler(), makeUser(0, PRIV.PRIV_NONE));
            h.ctx = {
                oauth: {
                    providers: {
                        github: {
                            canRegister: false,
                            async callback() {
                                return callbackResult;
                            },
                        },
                    },
                    async get(_type: string, id: string) {
                        return oauthGetMap[id] ?? null;
                    },
                    async set(type: string, id: string, uid: number) {
                        oauthSetCalls.push({ type, id, uid });
                    },
                },
            };
            return h;
        };

        // 1. Bound identity pointing to deleted user -> UserNotFoundError (404), not TypeError
        oauthGetMap['gh-deleted'] = 999;
        const hDeleted = makeOauthHandler({ _id: 'gh-deleted', email: 'gone@example.com' });
        let deletedErr: any = null;
        try {
            await hDeleted.get({ type: 'github', domainId: 'system' });
        } catch (e) {
            deletedErr = e;
        }
        expect(deletedErr?.name).to.equal('UserNotFoundError');
        expect(deletedErr?.code).to.equal(404);
        expect(hDeleted.session.uid).to.equal(undefined);

        // 2. Bound identity pointing to banned user -> BlacklistedError (403)
        oauthGetMap['gh-banned'] = 5;
        usersById[5] = makeUser(5, PRIV.PRIV_NONE, { banReason: 'banned' });
        const hBannedBound = makeOauthHandler({ _id: 'gh-banned', email: 'banned@example.com' });
        let bannedBoundErr: any = null;
        try {
            await hBannedBound.get({ type: 'github', domainId: 'system' });
        } catch (e) {
            bannedBoundErr = e;
        }
        expect(bannedBoundErr?.name).to.equal('BlacklistedError');
        expect(bannedBoundErr?.code).to.equal(403);
        expect(hBannedBound.session.uid).to.equal(undefined);

        // 3. Unbound identity matching email of banned user -> BlacklistedError (403) and no binding written
        usersByEmail['banned@example.com'] = makeUser(5, PRIV.PRIV_NONE, { banReason: 'banned' });
        const hBannedMail = makeOauthHandler({ _id: 'gh-new', email: 'banned@example.com' });
        let bannedMailErr: any = null;
        try {
            await hBannedMail.get({ type: 'github', domainId: 'system' });
        } catch (e) {
            bannedMailErr = e;
        }
        expect(bannedMailErr?.name).to.equal('BlacklistedError');
        expect(bannedMailErr?.code).to.equal(403);
        expect(oauthSetCalls).to.deep.equal([]);
        expect(hBannedMail.session.uid).to.equal(undefined);

        // 4. Active user logs in normally
        usersById[6] = makeUser(6, PRIV.PRIV_USER_PROFILE);
        oauthGetMap['gh-active'] = 6;
        const hActive = makeOauthHandler({ _id: 'gh-active', email: 'ok@example.com' });
        await hActive.get({ type: 'github', domainId: 'system' });
        expect(hActive.session.uid).to.equal(6);
    });

    it('enforces authentication and ownership on /file (FilesHandler) and blocks uid=0 operations', async () => {
        // Route itself requires PRIV_USER_PROFILE
        expect(registeredRoutes.home_files.priv).to.equal(PRIV.PRIV_USER_PROFILE);

        // 1. Unauthenticated guest (uid=0) cannot prepare, upload, or delete user/0/*
        const guest = makeUser(0, PRIV.PRIV_NONE);
        const hGuest = attachHandlerRuntime(new FilesHandler(), guest);

        for (const action of [
            () => hGuest.prepare({ domainId: 'system' }),
            () => hGuest.postDeleteFiles({ domainId: 'system' }, ['secret.txt']),
            () => hGuest.postUploadFile({ domainId: 'system' }, 'evil.txt'),
        ]) {
            let err: any = null;
            try {
                await action();
            } catch (e) {
                err = e;
            }
            expect(err?.name).to.equal('PrivilegeError');
            expect(err?.code).to.equal(403);
        }
        expect(storageDelCalls).to.deep.equal([]);
        expect(storagePutCalls).to.deep.equal([]);
        expect(userSetByIdCalls).to.deep.equal([]);

        // 2. Banned user (uid=5, priv=0) cannot upload or delete
        const banned = makeUser(5, PRIV.PRIV_NONE, { _files: [{ _id: 'a.txt', name: 'a.txt', size: 10 }] });
        const hBanned = attachHandlerRuntime(new FilesHandler(), banned);
        let banErr: any = null;
        try {
            await hBanned.postDeleteFiles({ domainId: 'system' }, ['a.txt']);
        } catch (e) {
            banErr = e;
        }
        expect(banErr?.name).to.equal('PrivilegeError');
        expect(banErr?.code).to.equal(403);
        expect(storageDelCalls).to.deep.equal([]);

        // 3. Authenticated user cannot target another user's files without PRIV_EDIT_SYSTEM
        const normalUser = makeUser(5, PRIV.PRIV_USER_PROFILE | PRIV.PRIV_CREATE_FILE, {
            _files: [{ _id: 'mine.txt', name: 'mine.txt', size: 10 }],
        });
        const hOther = attachHandlerRuntime(new FilesHandler(), normalUser);
        let otherErr: any = null;
        try {
            await hOther.prepare({ domainId: 'system', uid: '6' });
        } catch (e) {
            otherErr = e;
        }
        expect(otherErr?.name).to.equal('PrivilegeError');
        expect(otherErr?.code).to.equal(403);

        // 4. Even system admin cannot target uid=0
        const admin = makeUser(2, PRIV.PRIV_USER_PROFILE | PRIV.PRIV_EDIT_SYSTEM | PRIV.PRIV_CREATE_FILE);
        const hZero = attachHandlerRuntime(new FilesHandler(), admin);
        let zeroErr: any = null;
        try {
            await hZero.prepare({ domainId: 'system', uid: '0' });
        } catch (e) {
            zeroErr = e;
        }
        expect(zeroErr?.name).to.equal('UserNotFoundError');
        expect(zeroErr?.code).to.equal(404);

        // 5. Authenticated user with PRIV_CREATE_FILE can upload and delete their own files
        const hSelf = attachHandlerRuntime(new FilesHandler(), normalUser);
        hSelf.request.files = { file: { filepath: '/tmp/test.txt', size: 12 } };
        hSelf.request.body = { filename: 'new.txt' };
        await hSelf.prepare({ domainId: 'system' });
        await hSelf.postUploadFile({ domainId: 'system' });
        expect(storagePutCalls).to.deep.equal([{ path: 'user/5/new.txt', uid: 5 }]);

        hSelf.request.body = { files: ['new.txt'] };
        await hSelf.postDeleteFiles({ domainId: 'system' });
        expect(storageDelCalls).to.deep.equal([{ paths: ['user/5/new.txt'], uid: 5 }]);
    });

    it('sanitizes ClassSignin pullToken and pushToken in credential-sanitizer and OplogModel.log (T01A-02)', async () => {
        const { isCredentialSecretKey } = require('../src/lib/credential-sanitizer') as typeof import('../src/lib/credential-sanitizer');
        expect(isCredentialSecretKey('pullToken')).to.equal(true);
        expect(isCredentialSecretKey('pushToken')).to.equal(true);
        expect(isCredentialSecretKey('baseUrl')).to.equal(false);

        const insertedOplogs: any[] = [];
        const oplogPath = require.resolve('../src/model/oplog.ts');
        const dbPath = require.resolve('../src/service/db.ts');
        const busPath = require.resolve('../src/service/bus.ts');
        const savedOplog = require.cache[oplogPath];
        const savedDb = require.cache[dbPath];
        const savedBus = require.cache[busPath];
        delete require.cache[oplogPath];
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: {
                __esModule: true,
                default: {
                    collection: () => ({
                        insertOne: async (doc: any) => {
                            insertedOplogs.push(doc);
                            return { insertedId: doc._id };
                        },
                    }),
                },
            },
        } as unknown as NodeModule;
        require.cache[busPath] = {
            id: busPath,
            filename: busPath,
            loaded: true,
            exports: { __esModule: true, default: { parallel: async () => undefined } },
        } as unknown as NodeModule;

        try {
            const oplogMod = require(oplogPath) as typeof import('../src/model/oplog');
            await oplogMod.log(
                {
                    args: {
                        domainId: 'system',
                        baseUrl: 'https://signin.example.edu',
                        pullToken: 'secret-pull-token',
                        pushToken: 'secret-push-token',
                    },
                    request: { headers: {}, ip: '127.0.0.1', path: '/admin/userbind/classsignin', json: false },
                    user: { _id: 2 },
                } as any,
                'userbind.classsignin.save_config',
                { updatedPullToken: true, updatedPushToken: true },
            );
            expect(insertedOplogs).to.have.lengthOf(1);
            expect(insertedOplogs[0].args).to.deep.equal({
                domainId: 'system',
                baseUrl: 'https://signin.example.edu',
            });
            expect(JSON.stringify(insertedOplogs[0])).to.not.include('secret-pull-token');
            expect(JSON.stringify(insertedOplogs[0])).to.not.include('secret-push-token');
        } finally {
            if (savedOplog) require.cache[oplogPath] = savedOplog;
            else delete require.cache[oplogPath];
            if (savedDb) require.cache[dbPath] = savedDb;
            else delete require.cache[dbPath];
            if (savedBus) require.cache[busPath] = savedBus;
            else delete require.cache[busPath];
        }
    });
});
