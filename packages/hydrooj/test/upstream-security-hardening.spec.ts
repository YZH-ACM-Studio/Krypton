import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { expect } from 'chai';

(global as any).Hydro ||= { model: {}, script: {}, locales: {}, ui: {}, error: {}, module: { hash: {} } };

const Module = require('node:module');

describe('Upstream Hydro security hardening regressions (NoSQLi, CVE-2026-55617, Redirect, WebAuthn, Storage XSS)', () => {
    const cacheBefore = new Set(Object.keys(require.cache));

    after(() => {
        for (const key of Object.keys(require.cache)) {
            if (!cacheBefore.has(key)) delete require.cache[key];
        }
    });

    it('rejects non-string tokenId across TokenModel get/consume/update/del, scopes delByUid by tokenType, and rejects expired tokens before TTL', async () => {
        const tokenPath = require.resolve('../src/model/token.ts');
        const originalLoad = Module._load;
        const dbCalls: Array<{ op: string; filter: any }> = [];
        const storedDocs = new Map<string, any>();
        const matchesExpiry = (doc: any, filter: any) => {
            if (filter.expireAt?.$gt instanceof Date) {
                return doc.expireAt instanceof Date && doc.expireAt.getTime() > filter.expireAt.$gt.getTime();
            }
            return true;
        };
        const fakeColl = {
            async insertOne(doc: any) {
                dbCalls.push({ op: 'insertOne', filter: doc });
                storedDocs.set(doc._id, doc);
                return { insertedId: doc._id };
            },
            async findOne(filter: any) {
                dbCalls.push({ op: 'findOne', filter });
                if (typeof filter._id === 'string') {
                    const doc = storedDocs.get(filter._id);
                    if (doc && doc.tokenType === filter.tokenType && matchesExpiry(doc, filter)) return doc;
                    if (filter._id === 'valid-session-id') return { _id: filter._id, tokenType: filter.tokenType, uid: 9 };
                    return null;
                }
                for (const doc of storedDocs.values()) {
                    if (doc.tokenType === filter.tokenType && doc.uid === filter.uid && matchesExpiry(doc, filter)) return doc;
                }
                return null;
            },
            async findOneAndDelete(filter: any) {
                dbCalls.push({ op: 'findOneAndDelete', filter });
                return { _id: filter._id };
            },
            async findOneAndUpdate(filter: any, update: any) {
                dbCalls.push({ op: 'findOneAndUpdate', filter });
                const doc = storedDocs.get(filter._id);
                if (doc && doc.tokenType === filter.tokenType && matchesExpiry(doc, filter)) {
                    const next = { ...doc, ...(update.$set || {}) };
                    storedDocs.set(filter._id, next);
                    return next;
                }
                return null;
            },
            async deleteOne(filter: any) {
                dbCalls.push({ op: 'deleteOne', filter });
                return { deletedCount: 1 };
            },
            async deleteMany(filter: any) {
                dbCalls.push({ op: 'deleteMany', filter });
                return { deletedCount: 2 };
            },
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === tokenPath && request === '../service/db') {
                return { __esModule: true, default: { collection: () => fakeColl } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let TokenModel: any;
        try {
            delete require.cache[tokenPath];
            TokenModel = require(tokenPath).default;
        } finally {
            Module._load = originalLoad;
        }

        for (const bad of [{ $ne: '' }, { $regex: '^' }, ['arr'], 123, '', null, undefined]) {
            expect(await TokenModel.get(bad, 0)).to.equal(null);
            expect(await TokenModel.consume(bad, 0, {})).to.equal(null);
            expect(await TokenModel.update(bad, 0, 60, { ok: true })).to.equal(null);
            expect(await TokenModel.del(bad, 0)).to.equal(false);
        }
        expect(dbCalls).to.have.length(0);

        const valid = await TokenModel.get('valid-session-id', TokenModel.TYPE_SESSION);
        expect(valid).to.deep.equal({ _id: 'valid-session-id', tokenType: 0, uid: 9 });
        expect(dbCalls[0].filter.expireAt?.$gt).to.be.instanceOf(Date);
        await TokenModel.delByUid(2, TokenModel.TYPE_SESSION);
        await TokenModel.delByUid(2);
        expect(dbCalls.slice(1)).to.deep.equal([
            { op: 'deleteMany', filter: { uid: 2, tokenType: 0 } },
            { op: 'deleteMany', filter: { uid: 2 } },
        ]);

        storedDocs.set('expired-sess', {
            _id: 'expired-sess',
            tokenType: TokenModel.TYPE_SESSION,
            uid: 9,
            expireAt: new Date(Date.now() - 5000),
        });
        expect(await TokenModel.get('expired-sess', TokenModel.TYPE_SESSION)).to.equal(null);
        expect(await TokenModel.update('expired-sess', TokenModel.TYPE_SESSION, 3600, { uid: 9 })).to.equal(null);
        expect(storedDocs.get('expired-sess').expireAt.getTime()).to.be.lessThan(Date.now());
        const renewedId = await TokenModel.createOrUpdate(TokenModel.TYPE_LOSTPASS, 300, { uid: 9 });
        expect(renewedId).not.to.equal('expired-sess');
        expect(storedDocs.get(renewedId).expireAt.getTime()).to.be.greaterThan(Date.now());
    });

    it('blocks MongoDB operator injection on /websocket subscribe credential', async () => {
        const connPath = require.resolve('../src/handler/connection.ts');
        const originalLoad = Module._load;
        const tokenGets: unknown[] = [];
        const userLookups: number[] = [];
        const sent: any[] = [];

        class StubConnectionHandler {
            request = { headers: {}, ip: '127.0.0.1' };

            ctx = {
                async parallel() {
                    return undefined;
                },
                async bail(_event: string, channel: string, udoc: { _id: number }) {
                    if (channel === 'message' && udoc._id > 0) return { ok: true, channel: `message:${udoc._id}` };
                    return null;
                },
            };

            send(payload: any) {
                sent.push(payload);
            }
        }

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === connPath) {
                if (request === '../service/server') return { ConnectionHandler: StubConnectionHandler };
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
                if (request === '../model/token') {
                    return {
                        __esModule: true,
                        default: {
                            TYPE_SESSION: 0,
                            async get(cred: unknown) {
                                tokenGets.push(cred);
                                return cred === 'real-sid' ? { _id: 'real-sid', uid: 2 } : { _id: 'leaked', uid: 2 };
                            },
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async getById(_d: string, uid: number) {
                                userLookups.push(uid);
                                return { _id: uid };
                            },
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let Manager: any;
        try {
            delete require.cache[connPath];
            const routes: Record<string, any> = {};
            require(connPath).apply({ Connection: (_name: string, _path: string, cls: any) => { routes.ws = cls; } });
            Manager = routes.ws;
        } finally {
            Module._load = originalLoad;
        }

        const handler = new Manager();
        for (const badCred of [{ $ne: '' }, { $regex: '^a' }, ['real-sid'], 123, null]) {
            await handler.message({ operation: 'subscribe', credential: badCred, channels: ['message', { $ne: '' }], request_id: 'bad' });
        }
        expect(tokenGets).to.have.length(0);
        expect(userLookups).to.deep.equal([0, 0, 0, 0, 0]);
        for (const frame of sent) {
            expect(frame.accept).to.deep.equal([]);
            expect(frame.reject).to.have.length(2);
        }

        await handler.message({ operation: 'subscribe', credential: 'real-sid', channels: ['message'], request_id: 'ok' });
        expect(tokenGets).to.deep.equal(['real-sid']);
        expect(sent[sent.length - 1].accept).to.deep.equal(['message:2']);
    });

    it('deletes the previous session token on recreate (CVE-2026-55617) and ignores non-string query.sid', async () => {
        const basePath = require.resolve('../src/service/layers/base.ts');
        const originalLoad = Module._load;
        const events: Array<{ op: string; id?: unknown }> = [];
        let addSeq = 0;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === basePath) {
                if (request === '../../model/system') {
                    return {
                        __esModule: true,
                        default: {
                            get(key: string) {
                                if (key === 'server.ignoreUA') return '';
                                if (key === 'session.saved_expire_seconds') return 3600;
                                if (key === 'session.unsaved_expire_seconds') return 1800;
                                return '';
                            },
                        },
                    };
                }
                if (request === '../../model/token') {
                    return {
                        __esModule: true,
                        default: {
                            TYPE_SESSION: 0,
                            async get(id: unknown) {
                                events.push({ op: 'get', id });
                                return id === 'old-sid-123' ? { _id: 'old-sid-123', uid: 2, updateAt: new Date(0) } : null;
                            },
                            async del(id: unknown) {
                                events.push({ op: 'del', id });
                                return true;
                            },
                            async update(id: unknown) {
                                events.push({ op: 'update', id });
                            },
                            async add() {
                                const nextId = `new-sid-${++addSeq}`;
                                events.push({ op: 'add', id: nextId });
                                return [nextId];
                            },
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let baseLayer: any;
        try {
            delete require.cache[basePath];
            baseLayer = require(basePath).default;
        } finally {
            Module._load = originalLoad;
        }

        const cookiesSet: Array<{ name: string; val: string }> = [];
        const ctx: any = {
            domainId: 'system',
            domainInfo: { _id: 'system' },
            params: {},
            query: {},
            request: { headers: {}, body: {}, secure: false, host: 'oj.test' },
            cookies: {
                get: (name: string) => (name === 'sid' ? 'old-sid-123' : undefined),
                set: (name: string, val: string) => cookiesSet.push({ name, val }),
            },
            HydroContext: { request: { headers: {}, ip: '127.0.0.1', host: 'oj.test', websocket: false } },
        };

        await baseLayer(ctx, async () => {
            ctx.session.uid = 2;
            ctx.session.recreate = true;
        });

        expect(events).to.deep.equal([
            { op: 'get', id: 'old-sid-123' },
            { op: 'del', id: 'old-sid-123' },
            { op: 'add', id: 'new-sid-1' },
        ]);
        expect(cookiesSet).to.deep.equal([{ name: 'sid', val: 'new-sid-1' }]);

        events.length = 0;
        const badQueryCtx: any = {
            ...ctx,
            query: { sid: { $ne: '' } },
            cookies: { get: () => undefined, set: () => undefined },
            HydroContext: { request: { headers: {}, ip: '127.0.0.1', host: 'oj.test', websocket: false } },
        };
        await baseLayer(badQueryCtx, async () => {});
        expect(events.some((e) => e.op === 'get')).to.equal(false);
    });

    it('blocks open redirects, validates WebAuthn RPID/Origin/login-gate, and scopes HomeSecurity deleteAllTokens', async () => {
        const userPath = require.resolve('../src/handler/user.ts');
        const homePath = require.resolve('../src/handler/home.ts');
        const { PRIV } = require('../src/model/builtin');
        const { BuiltinLoginError } = require('../src/error');
        const originalLoad = Module._load;

        const authnHost = 'oj.edu.cn';
        let serverLogin = true;
        const verifyCalls: any[] = [];
        const deletedTokens: string[] = [];
        const delByUidCalls: any[] = [];

        const makeUserDoc = (uid: number, priv: number) => ({
            _id: uid,
            uname: `u${uid}`,
            mail: `u${uid}@oj.test`,
            priv,
            _tfa: '',
            _authenticators: [{ credentialID: Buffer.from('cred1'), credentialPublicKey: Buffer.from('pk1'), counter: 1 }],
            hasPriv: (...ps: number[]) => ps.some((p) => (priv & p) === p),
            hasPerm: () => false,
            checkPassword: async () => undefined,
        });

        const commonStubs = (request: string) => {
            if (request === '@simplewebauthn/server') {
                return {
                    generateAuthenticationOptions: async () => ({ challenge: 'ch-1' }),
                    generateRegistrationOptions: async () => ({ challenge: 'reg-1' }),
                    verifyAuthenticationResponse: async (opts: any) => {
                        verifyCalls.push({ kind: 'auth', opts });
                        return { verified: true, authenticationInfo: { newCounter: 2 } };
                    },
                    verifyRegistrationResponse: async (opts: any) => {
                        verifyCalls.push({ kind: 'reg', opts });
                        return {
                            verified: true,
                            registrationInfo: {
                                credential: { id: Buffer.from('newcred').toString('base64url'), counter: 1, publicKey: new Uint8Array([1]) },
                                attestationObject: new Uint8Array([2]),
                            },
                        };
                    },
                };
            }
            if (request === '@simplewebauthn/server/helpers') return { isoBase64URL: { fromBuffer: () => 'x', toBuffer: () => Buffer.from('x') }, isoUint8Array: { fromUTF8String: () => new Uint8Array() } };
            if (request === '../model/system') {
                return {
                    __esModule: true,
                    default: {
                        get(k: string) {
                            if (k === 'authn.host') return authnHost;
                            if (k === 'server.login') return serverLogin;
                            if (k === 'system.contestmode') return '';
                            return '';
                        },
                    },
                };
            }
            if (request === '../model/user') {
                return {
                    __esModule: true,
                    default: {
                        coll: { findOne: async () => ({ _id: 5 }) },
                        async getById(_d: string, uid: number) { return makeUserDoc(uid, uid === 0 ? PRIV.PRIV_NONE : PRIV.PRIV_USER_PROFILE); },
                        async getByEmail() { return null; },
                        async getByUname() { return makeUserDoc(5, PRIV.PRIV_USER_PROFILE); },
                        async setById() { return null; },
                    },
                    deleteUserCache: () => true,
                };
            }
            if (request === '../model/token') {
                return {
                    __esModule: true,
                    default: {
                        TYPE_SESSION: 0,
                        TYPE_WEBAUTHN: 8,
                        async get() { return { uid: 'login' }; },
                        async del(id: string) { deletedTokens.push(id); return true; },
                        async delByUid(uid: number, type?: number) { delByUidCalls.push({ uid, type }); },
                        async update() { return null; },
                    },
                };
            }
            if (request === './contest') return { canBrowseAssignRestrictedContests: () => false };
            if (request === '../lib/collect-signing-return') {
                return { parseCollectSigningReturn: () => null, withCollectSigningReturn: (_u: string, p: string) => p };
            }
            if (request === '../model/oplog') return { log: async () => undefined, add: async () => undefined, coll: {} };
            if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => null } };
            if (request === '../model/domain') return { __esModule: true, default: {} };
            if (request === '../model/virtual-account') {
                return { isVirtualAccountDoc: () => false, isReservedVirtualAccountEmail: () => false };
            }
            if (request === '../service/server') {
                return {
                    Handler: class {},
                    param: () => (_t: any, _k: any, d: any) => d,
                    post: () => (_t: any, _k: any, d: any) => d,
                    query: () => (_t: any, _k: any, d: any) => d,
                    requireSudo: (_t: any, _k: any, d: any) => d,
                    Query: require('@hydrooj/framework/api').Query,
                    Types: require('@hydrooj/framework/validator').Types,
                };
            }
            return undefined;
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === userPath || parent?.filename === homePath) {
                if (request === '../model/builtin') return originalLoad.call(this, request, parent, isMain);
                const stub = commonStubs(request);
                if (stub !== undefined) return stub;
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../script/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: () => () => ({}) });
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let userMod: any;
        const homeRoutes: Record<string, any> = {};
        const userRoutes: Record<string, any> = {};
        try {
            delete require.cache[userPath];
            delete require.cache[homePath];
            userMod = require(userPath);
            const homeMod = require(homePath);
            userMod.apply({ Route: (n: string, _p: string, h: any) => { userRoutes[n] = h; }, oauth: { provide() {} }, inject: async () => undefined });
            homeMod.apply({ Route: (n: string, _p: string, h: any) => { homeRoutes[n] = h; }, on() {} });
        } finally {
            Module._load = originalLoad;
        }

        expect(userMod.safeRedirect('//evil.com', '/')).to.equal('/');
        expect(userMod.safeRedirect('/\\evil.com', '/')).to.equal('/');
        expect(userMod.safeRedirect('https://evil.com', '/')).to.equal('/');
        expect(userMod.safeRedirect('/p/1001?a=1', '/')).to.equal('/p/1001?a=1');

        const mkRuntime = (HandlerCls: any, uid: number, hostname: string, referer: string) => {
            const h = new HandlerCls();
            h.user = makeUserDoc(uid, uid === 0 ? PRIV.PRIV_NONE : PRIV.PRIV_USER_PROFILE);
            h.domain = { _id: 'system' };
            h.args = {};
            h.session = {};
            h.ctx = { oauth: { providers: {} } };
            h.context = { HydroContext: {} };
            h.request = { ip: '127.0.0.1', hostname, host: hostname, headers: { origin: 'https://evil.com' }, referer };
            h.response = { body: {} };
            h.url = (name: string) => (name === 'user_login' ? '/login' : '/');
            h.back = () => undefined;
            h.limitRate = async () => undefined;
            return h;
        };

        const loginEvil = mkRuntime(userRoutes.user_login, 0, 'oj.edu.cn', 'https://evil.com/steal');
        await loginEvil.post('system', 'alice', 'pw', false, '//evil.com');
        expect(loginEvil.response.redirect).to.equal('/');

        const loginSameOriginRef = mkRuntime(userRoutes.user_login, 0, 'oj.edu.cn', 'https://oj.edu.cn/problem/1?k=1');
        await loginSameOriginRef.post('system', 'alice', 'pw', false, 'https://evil.com');
        expect(loginSameOriginRef.response.redirect).to.equal('/problem/1?k=1');

        const waSub = mkRuntime(userRoutes.user_webauthn, 0, 'sub.oj.edu.cn', '/');
        const waLookalike = mkRuntime(userRoutes.user_webauthn, 0, 'evil-oj.edu.cn', '/');
        const waSuffix = mkRuntime(userRoutes.user_webauthn, 0, 'oj.edu.cn.evil.com', '/');
        expect(waSub.getAuthnHost()).to.equal('oj.edu.cn');
        expect(waLookalike.getAuthnHost()).to.equal('evil-oj.edu.cn');
        expect(waSuffix.getAuthnHost()).to.equal('oj.edu.cn.evil.com');

        waSub.session.challenge = 'ch-webauthn';
        await waSub.post({ domainId: 'system', result: { id: Buffer.from('cred1').toString('base64url') }, redirect: '//evil.com' });
        expect(verifyCalls[0].opts.expectedOrigin).to.deep.equal(['https://sub.oj.edu.cn', 'http://sub.oj.edu.cn']);
        expect(waSub.session.challenge).to.equal(null);
        expect(waSub.response.redirect).to.equal('/');

        serverLogin = false;
        waSub.session.challenge = 'ch-disabled';
        let disabledErr: unknown = null;
        try {
            await waSub.post({ domainId: 'system', result: { id: Buffer.from('cred1').toString('base64url') } });
        } catch (err) {
            disabledErr = err;
        }
        expect(disabledErr).to.be.instanceOf(BuiltinLoginError);
        expect(deletedTokens).to.include('ch-disabled');

        const homeSec = mkRuntime(homeRoutes.home_security, 5, 'evil-oj.edu.cn', '/');
        expect(homeSec.getAuthnHost()).to.equal('evil-oj.edu.cn');
        homeSec.session.webauthnVerify = 'reg-ch';
        homeSec.args.result = { authenticatorAttachment: 'platform' };
        await homeSec.postEnableAuthn({}, 'mykey');
        expect(verifyCalls[2].opts.expectedOrigin).to.deep.equal(['https://evil-oj.edu.cn', 'http://evil-oj.edu.cn']);
        expect(homeSec.session.webauthnVerify).to.equal(null);

        await homeSec.postDeleteAllTokens();
        expect(delByUidCalls).to.deep.equal([{ uid: 5, type: 0 }]);
    });

    it('enforces nosniff, forced attachment on HTML/SVG, and timing-safe HMAC-SHA256 in storage', async () => {
        const { dispositionFilename, LocalStorageService } = require('../src/service/storage.ts');
        expect(dispositionFilename('user/1/payload.svg')).to.equal('payload.svg');
        expect(dispositionFilename('user/1/payload.html')).to.equal('payload.html');
        expect(dispositionFilename('user/1/photo.png')).to.equal(undefined);
        expect(dispositionFilename('user/1/photo.png', 'custom.png')).to.equal('custom.png');

        const svc = new LocalStorageService({ path: path.join(os.tmpdir(), 'hydro-sec-storage-test'), secret: 'top-secret' } as any);
        const signed = await svc.signDownloadLink('user/1/xss.svg', '', false);
        const parsed = new URL(`https://localhost${signed}`);
        const secret = parsed.searchParams.get('secret') || '';
        const expire = parsed.searchParams.get('expire') || '';
        expect(secret).to.match(/^[0-9a-f]{64}$/);
        expect(parsed.searchParams.get('filename')).to.equal('xss.svg');
        expect(await svc.isLinkValid(`user/1/xss.svg/${expire}/${secret}`)).to.equal(true);
        const legacyMd5 = createHash('md5').update(`user/1/xss.svg/${expire}/top-secret`).digest('hex');
        expect(await svc.isLinkValid(`user/1/xss.svg/${expire}/${legacyMd5}`)).to.equal(false);
        expect(await svc.isLinkValid(`user/1/xss.svg/${expire}/not-hex`)).to.equal(false);

        const miscPath = require.resolve('../src/handler/misc.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === miscPath) {
                if (request === '../model/storage') return { __esModule: true, default: { get: async () => Buffer.from('<svg/>') } };
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
                if (request === '../model/user') return { __esModule: true, default: {} };
                if (request === '../model/oplog') return { log: async () => undefined };
                if (request === '../service/server') {
                    const noopDec = () => (_t: any, _k: any, d: any) => d;
                    return {
                        Handler: class {},
                        param: noopDec,
                        post: noopDec,
                        query: noopDec,
                        Types: require('@hydrooj/framework/validator').Types,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let StorageHandler: any;
        try {
            delete require.cache[miscPath];
            StorageHandler = require(miscPath).StorageHandler;
        } finally {
            Module._load = originalLoad;
        }

        const headers: Record<string, string> = {};
        const h = new StorageHandler();
        h.ctx = { get: () => ({ isLinkValid: async () => true }) };
        h.response = {
            addHeader(k: string, v: string) {
                headers[k] = v;
            },
        };
        await h.get({}, 'user/1/evil.svg', '', Date.now() + 60_000, 'ok');
        expect(h.response.disposition).to.equal('attachment');
        expect(headers['X-Content-Type-Options']).to.equal('nosniff');
    });

    it('calls this.back() in ContestModeHandler.postReset()', async () => {
        const userPath = require.resolve('../src/handler/user.ts');
        const originalLoad = Module._load;
        let updatedMany = 0;
        let cacheDeleted = false;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === userPath) {
                if (request === '../model/builtin') return originalLoad.call(this, request, parent, isMain);
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {
                                async updateMany() {
                                    updatedMany += 1;
                                    return { modifiedCount: 1 };
                                },
                            },
                            async setById() {
                                return null;
                            },
                        },
                        deleteUserCache: () => {
                            cacheDeleted = true;
                        },
                    };
                }
                if (request === '../service/server') {
                    const noopDec = () => (_t: any, _k: any, d: any) => d;
                    return {
                        Handler: class {},
                        param: noopDec,
                        post: noopDec,
                        query: noopDec,
                        requireSudo: noopDec,
                        Query: require('@hydrooj/framework/api').Query,
                        Types: require('@hydrooj/framework/validator').Types,
                    };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../script/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: () => () => ({}) });
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let ContestModeHandler: any;
        try {
            delete require.cache[userPath];
            ContestModeHandler = require(userPath).ContestModeHandler;
        } finally {
            Module._load = originalLoad;
        }

        const handler = new ContestModeHandler();
        let backCalls = 0;
        handler.back = () => {
            backCalls += 1;
        };
        await handler.postReset('system', 0);
        expect(updatedMany).to.equal(1);
        expect(cacheDeleted).to.equal(true);
        expect(backCalls).to.equal(1);
    });
});
