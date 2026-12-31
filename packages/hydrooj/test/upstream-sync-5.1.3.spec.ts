import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { omit } from 'lodash';
import { PERM, PRIV } from '@hydrooj/common';
import { randomstring, sortFiles } from '@hydrooj/utils/lib/common';
import { errorMessage, unwrapAggregateError } from '@hydrooj/utils/lib/utils';

(globalThis as any).Hydro ||= { model: {}, script: {}, locales: {}, ui: {}, error: {}, module: { hash: {} } };
const errors = require('../src/error');

const Module = require('node:module');

describe('Upstream Hydro 5.1.3 core sync regressions', () => {
    const cacheBefore = new Set(Object.keys(require.cache));

    after(() => {
        for (const key of Object.keys(require.cache)) {
            if (!cacheBefore.has(key)) delete require.cache[key];
        }
    });

    it('generates unbiased randomstring, safely sorts files without digits, and unwraps AggregateError', () => {
        const s = randomstring(32);
        assert.equal(s.length, 32);
        assert.match(s, /^[A-Za-z0-9]+$/);
        assert.match(randomstring(24, 'ab'), /^[ab]{24}$/);
        assert.equal(randomstring(8, ''), '');
        assert.equal(randomstring(0), '');

        assert.deepEqual(sortFiles(['a10.in', 'a2.in', 'a1.in']), ['a1.in', 'a2.in', 'a10.in']);
        const nonNumeric = sortFiles(['zeta.in', 'alpha.in', 'mid.in']);
        assert.equal(nonNumeric.length, 3);
        assert.deepEqual([...nonNumeric].sort(), ['alpha.in', 'mid.in', 'zeta.in']);

        const root = new Error('inner root cause');
        const nested = new AggregateError([new AggregateError([root], 'mid')], 'outer');
        assert.equal(unwrapAggregateError(nested), root);
        const emptyAgg = new AggregateError([], 'outer fallback');
        assert.equal(unwrapAggregateError(emptyAgg), emptyAgg);
        const unwrappedErr = errorMessage(nested) as Error;
        assert.equal(unwrappedErr, root);
        assert.ok((unwrappedErr.stack || unwrappedErr.message).includes('inner root cause'));
        const emptyFormatted = errorMessage(emptyAgg) as Error;
        assert.equal(emptyFormatted, emptyAgg);
        assert.ok((emptyFormatted.stack || emptyFormatted.message).includes('outer fallback'));
        assert.equal(errorMessage('plain error line'), 'plain error line');
    });

    it('skips empty bulkWrite in DomainModel.setUserRole and deduplicates uids', async () => {
        const domainPath = require.resolve('../src/model/domain.ts');
        const originalLoad = Module._load;
        const bulkCalls: Array<{ ops: any[] }> = [];
        const collUser = {
            bulkWrite: async (ops: any[]) => {
                bulkCalls.push({ ops });
                return { ok: 1 };
            },
            updateOne: async () => ({}),
        };
        const coll = { findOne: async () => null };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === domainPath) {
                if (request === '../service/db') {
                    return { __esModule: true, default: { collection: (name: string) => (name === 'domain.user' ? collUser : coll) } };
                }
                if (request === '../service/bus') {
                    return {
                        __esModule: true,
                        default: { broadcast: () => undefined, parallel: async () => undefined },
                        parallelAllSettled: async () => [],
                    };
                }
                if (request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            getMulti: () => ({
                                project: () => ({ toArray: async () => [] }),
                                toArray: async () => [],
                            }),
                        },
                        deleteUserCache: () => undefined,
                    };
                }
                if (request === './domain-lifecycle-boundary') {
                    return { settleDeletedDomainOperations: async () => undefined, withDomainLifecycleDeletion: async (fn: any) => fn() };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let DomainModel: any;
        try {
            delete require.cache[domainPath];
            DomainModel = require(domainPath).default;
        } finally {
            Module._load = originalLoad;
            delete require.cache[domainPath];
        }

        const emptyRes = await DomainModel.setUserRole('system', [], 'guest');
        assert.equal(emptyRes, undefined);
        assert.equal(bulkCalls.length, 0);

        await DomainModel.setUserRole('system', [10, 11, 10], 'admin');
        assert.equal(bulkCalls.length, 1);
        assert.equal(bulkCalls[0].ops.length, 2);
        assert.deepEqual(bulkCalls[0].ops[0].updateOne.filter, { domainId: 'system', uid: 10 });
        assert.deepEqual(bulkCalls[0].ops[1].updateOne.filter, { domainId: 'system', uid: 11 });
    });

    it('projects only _id, name, avatar on User.private().domains', async () => {
        const userPath = require.resolve('../src/model/user.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === userPath) {
                if (request === '../service/db') {
                    return { __esModule: true, default: { collection: () => ({}) } };
                }
                if (request === '../service/bus') {
                    return { __esModule: true, default: { broadcast: () => undefined, on: () => undefined, parallel: async () => undefined } };
                }
                if (request === './domain') {
                    return {
                        __esModule: true,
                        default: {
                            get: async (id: string) => ({
                                _id: id,
                                name: `Domain ${id}`,
                                avatar: `av:${id}`,
                                host: [`${id}.internal.local`],
                                owner: 2,
                                secretField: 'sensitive',
                            }),
                        },
                    };
                }
                if (request === './system') {
                    return { __esModule: true, default: { get: () => '' } };
                }
                if (request === '../lib/avatar') {
                    return { __esModule: true, default: (v: string) => `/avatar/${v || 'default'}` };
                }
                if (request === './setting') {
                    return {
                        FLAG_PUBLIC: 1,
                        FLAG_PRIVATE: 2,
                        SETTINGS_BY_KEY: { pinnedDomains: { flag: 2 } },
                        DOMAIN_USER_SETTINGS_BY_KEY: {},
                    };
                }
                if (request === './token') {
                    return { __esModule: true, default: {} };
                }
                if (request === '../lib/user-rename') return { renameUsernameRecord: async () => undefined };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let User: any;
        try {
            delete require.cache[userPath];
            ({ User } = require(userPath));
        } finally {
            Module._load = originalLoad;
            delete require.cache[userPath];
        }

        const inst = new User(
            {
                _id: 5,
                uname: 'alice',
                unameLower: 'alice',
                mail: 'alice@example.com',
                mailLower: 'alice@example.com',
                salt: 's',
                hash: 'h',
                hashType: 'hydro',
                priv: PRIV.PRIV_USER_PROFILE,
                regat: new Date(),
                loginat: new Date(),
                regip: '127.0.0.1',
                loginip: '127.0.0.1',
                avatar: '',
                pinnedDomains: ['d1'],
            },
            { role: 'default', perm: PERM.PERM_DEFAULT },
        );
        const privUser = await inst.private();
        assert.deepEqual(privUser.domains, [{ _id: 'd1', name: 'Domain d1', avatar: 'av:d1' }]);
    });

    it('enforces SystemScriptHandler @requireSudo on both get and post', () => {
        const managePath = require.resolve('../src/handler/manage.ts');
        const originalLoad = Module._load;
        const sudoTargets: Array<{ cls: string; method: string }> = [];
        const baseDecorator = () => (_target: any, _key: string, desc: PropertyDescriptor) => desc;
        class StubHandler {}
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === managePath) {
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: StubHandler,
                        Handler: StubHandler,
                        param: baseDecorator,
                        Types: require('@hydrooj/framework/validator').Types,
                        requireSudo(target: any, key: string, desc: PropertyDescriptor) {
                            sudoTargets.push({ cls: target.constructor.name, method: key });
                            return desc;
                        },
                    };
                }
                if (request === '../model/builtin') return { PRIV, STATUS: {} };
                if (request === './judge') return { JudgeResultCallbackContext: class {} };
                if (request === '../error') return errors;
                if (request.startsWith('../model/') || request === '../service/bus' || request === '../utils') return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[managePath];
            require(managePath);
        } finally {
            Module._load = originalLoad;
            delete require.cache[managePath];
        }

        const hasGet = sudoTargets.some((t) => t.cls === 'SystemScriptHandler' && t.method === 'get');
        const hasPost = sudoTargets.some((t) => t.cls === 'SystemScriptHandler' && t.method === 'post');
        assert.equal(hasGet, true);
        assert.equal(hasPost, true);
    });

    describe('auth & oauth upstream behavior', () => {
        const handlerPath = require.resolve('../src/handler/user.ts');
        let apply: (ctx: any) => Promise<void>;
        const routes = new Map<string, any>();
        const settings = new Map<string, unknown>();
        const tokens = new Map<string, any>();
        const accounts = new Map<number, any>();
        const links = new Map<string, number>();
        const busEvents: string[] = [];
        let seq = 0;

        function makeAccount(uid: number, uname: string, priv = PRIV.PRIV_USER_PROFILE) {
            return {
                _id: uid,
                uname,
                tfa: false,
                authn: false,
                hasPriv: (p: number) => Boolean(priv & p),
                hasPerm: () => false,
                async checkPassword(password: string) {
                    if (password !== 'secret-pass') throw new errors.VerifyPasswordError();
                },
            };
        }

        class HandlerStub {
            args: Record<string, unknown> = { domainId: 'system' };
            domain = { _id: 'system', registerRedirect: '/welcome' };
            user = makeAccount(0, 'Guest', 0);
            session: Record<string, unknown> = {};
            context = { HydroContext: { user: makeAccount(0, 'Guest', 0) } };
            request = { referer: '/login', ip: '127.0.0.1', headers: { origin: 'https://oj.test' } };
            response = { body: {} as Record<string, unknown>, template: '', redirect: undefined as string | undefined };
            loginMethods = [{ id: 'sso', text: 'SSO' }];
            ctx = {
                oauth: {
                    providers: {} as Record<string, any>,
                    get: async (type: string, id: string) => links.get(`${type}:${id}`),
                    set: async (type: string, id: string, uid: number) => {
                        links.set(`${type}:${id}`, uid);
                    },
                },
                serial: async (event: string) => {
                    busEvents.push(event);
                },
            };

            url(name: string, args: Record<string, unknown> = {}) {
                const map: Record<string, string> = {
                    homepage: '/',
                    home_security: '/home/security',
                    user_login: '/login',
                    user_register: '/register',
                    user_lostpass: '/lostpass',
                    user_oauth: `/oauth/${args.type}/login`,
                    user_register_with_code: `/register/${args.code}`,
                    collect_sign: `${args.domainId ? `/d/${args.domainId}` : ''}/collect/${args.id}/sign`,
                };
                return map[name] || '/';
            }

            checkPriv() { /* stubbed permission check */ }
            async limitRate() { /* stubbed rate limit */ }
            async renderHTML() {
                return Buffer.from('ok');
            }
        }

        const tokenModel = {
            TYPE_REGISTRATION: 2,
            TYPE_OAUTH: 4,
            TYPE_SESSION: 0,
            add: async (tokenType: number, sec: number, data: any) => {
                const id = `tok-${++seq}`;
                const doc = { ...data, _id: id, tokenType, expireAt: new Date(Date.now() + sec * 1000) };
                tokens.set(id, doc);
                return [id, structuredClone(doc)];
            },
            get: async (id: string, type: number) => {
                const doc = tokens.get(id);
                return doc?.tokenType === type ? structuredClone(doc) : null;
            },
            update: async (id: string, type: number, _sec: number, data: any) => {
                const doc = tokens.get(id);
                assert.equal(doc?.tokenType, type);
                Object.assign(doc, data);
                return structuredClone(doc);
            },
            del: async (id: string) => {
                tokens.delete(id);
            },
        };

        const providers: Record<string, any> = {
            sso: {
                text: 'SSO',
                name: 'sso',
                canRegister: true,
                lockUsername: true,
                async get(this: HandlerStub) {
                    const [state] = await tokenModel.add(tokenModel.TYPE_OAUTH, 600, {});
                    this.response.redirect = `https://sso.example/auth?state=${state}`;
                },
                async callback(this: HandlerStub, args: any) {
                    return {
                        _id: args.externalId || 'ext-1',
                        email: args.email || 'user@example.com',
                        uname: ['oauth_u'],
                    };
                },
            },
        };

        const userModel = {
            getByEmail: async (_d: string, mail: string) => [...accounts.values()].find((u) => u.mail === mail) || null,
            getByUname: async (_d: string, uname: string) => [...accounts.values()].find((u) => u.uname === uname) || null,
            getById: async (_d: string, uid: number) => accounts.get(uid) || null,
            create: async (mail: string, uname: string) => {
                const uid = 200 + accounts.size;
                accounts.set(uid, { ...makeAccount(uid, uname), mail });
                return uid;
            },
            setById: async () => undefined,
            setPassword: async () => undefined,
        };

        before(() => {
            const originalLoad = Module._load;
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === handlerPath) {
                    if (request === '../service/server') {
                        return {
                            Handler: HandlerStub,
                            Query: () => ({}),
                            param: () => (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                            post: () => (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                            Types: require('@hydrooj/framework/validator').Types,
                        };
                    }
                    if (request === '../error') return errors;
                    if (request === '../model/builtin') return { PERM, PRIV, STATUS: {} };
                    if (request === '../model/user') return { __esModule: true, default: userModel };
                    if (request === '../model/token') return { __esModule: true, default: tokenModel };
                    if (request === '../model/system') return { __esModule: true, default: { get: (k: string) => settings.get(k) } };
                    if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => false } };
                    if (request === '../model/oplog') return { log: async () => undefined };
                    if (request === '../model/virtual-account') {
                        return {
                            isVirtualAccountDoc: (udoc: any) =>
                                Boolean(udoc && (udoc.isVirtual === true || udoc._udoc?.isVirtual === true)),
                            isReservedVirtualAccountEmail: (mail: unknown) => {
                                if (typeof mail !== 'string') return false;
                                const lower = mail.trim().toLowerCase();
                                const at = lower.lastIndexOf('@');
                                if (at <= 0) return false;
                                const dom = lower.slice(at + 1);
                                return dom === 'virtual.krypton.invalid' || dom.endsWith('.virtual.krypton.invalid');
                            },
                        };
                    }
                    if (request === '../script/deleteUser') return { assertUserHasNoSharedAssets: async () => undefined };
                    if (request.startsWith('../model/') || (request.startsWith('../lib/') && request !== '../lib/collect-signing-return')) {
                        return {};
                    }
                    if (request === '../service/student-directory') return {};
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            try {
                delete require.cache[handlerPath];
                ({ apply } = require(handlerPath));
            } finally {
                Module._load = originalLoad;
                delete require.cache[handlerPath];
            }
        });

        beforeEach(async () => {
            routes.clear();
            settings.clear();
            tokens.clear();
            accounts.clear();
            links.clear();
            busEvents.length = 0;
            accounts.set(1, { ...makeAccount(1, 'normal', PRIV.PRIV_USER_PROFILE), mail: 'normal@example.com' });
            accounts.set(2, { ...makeAccount(2, 'judger', PRIV.PRIV_USER_PROFILE | PRIV.PRIV_JUDGE), mail: 'judge@example.com' });
            await apply({
                Route(name: string, _path: string, cls: any) {
                    routes.set(name, cls);
                },
                oauth: {
                    providers,
                    provide() {},
                    get: async (t: string, id: string) => links.get(`${t}:${id}`),
                    set: async (t: string, id: string, uid: number) => {
                        links.set(`${t}:${id}`, uid);
                    },
                },
                async inject(_names: string[], cb: any) {
                    await cb({ api: { provide() {} } });
                },
            });
        });

        function instantiate(routeName: string) {
            const Cls = routes.get(routeName);
            assert.ok(Cls, `Missing route ${routeName}`);
            const h = new Cls();
            h.ctx = {
                oauth: {
                    providers,
                    get: async (t: string, id: string) => links.get(`${t}:${id}`),
                    set: async (t: string, id: string, uid: number) => {
                        links.set(`${t}:${id}`, uid);
                    },
                },
                serial: async (event: string) => {
                    busEvents.push(event);
                },
            };
            return h;
        }

        it('allows GET /login when builtin login is disabled and restricts POST judge=true to PRIV_JUDGE (#1155)', async () => {
            settings.set('server.login', false);
            const hGet = instantiate('user_login');
            hGet.args.collectSign = '/collect/0123456789abcdef01234567/sign';
            assert.equal(hGet.prepare, undefined);
            await hGet.get('system', '/p/1001');
            assert.equal(hGet.response.body.builtInLogin, false);
            assert.equal(hGet.response.body.redirect, '/p/1001');
            assert.ok(Array.isArray(hGet.response.body.loginMethods));
            assert.equal(hGet.response.body.signingReturn, '/collect/0123456789abcdef01234567/sign');

            const hPostNonJudge = instantiate('user_login');
            await assert.rejects(
                () => hPostNonJudge.post('system', 'normal', 'secret-pass', false, '', '', '', true),
                errors.BuiltinLoginError,
            );

            const hPostJudgeFalse = instantiate('user_login');
            await assert.rejects(
                () => hPostJudgeFalse.post('system', 'judger', 'secret-pass', false, '', '', '', false),
                errors.BuiltinLoginError,
            );

            const hPostJudge = instantiate('user_login');
            await hPostJudge.post('system', 'judger', 'secret-pass', false, '', '', '', true);
            assert.equal(hPostJudge.session.uid, 2);
            assert.deepEqual(busEvents, ['auth/before-login', 'auth/login']);
        });

        it('exposes lockUsername on UserRegisterWithCodeHandler and enforces tdoc.username', async () => {
            const [code, tdoc] = await tokenModel.add(tokenModel.TYPE_REGISTRATION, 300, {
                identity: { provider: 'sso', id: 'ext-new' },
                username: 'canonical_sso_user',
                mail: 'sso_new@example.com',
                set: {},
            });
            const hGet = instantiate('user_register_with_code');
            hGet.tdoc = tdoc;
            hGet.args.code = code;
            await hGet.get();
            assert.equal(hGet.response.body.lockUsername, true);

            const hPost = instantiate('user_register_with_code');
            hPost.tdoc = tdoc;
            hPost.args.code = code;
            await hPost.post('system', 'pw123456', 'pw123456', 'spoofed_name', code);
            assert.ok(accounts.size >= 3);
            const created = await userModel.getByUname('system', 'canonical_sso_user');
            assert.ok(created, 'Expected user created with canonical tdoc.username');
            assert.equal(await userModel.getByUname('system', 'spoofed_name'), null);
        });

        it('sanitizes oauthRedirect across OAuth get/callback while letting signingPath take priority', async () => {
            const hStartEvil = instantiate('user_oauth');
            await hStartEvil.get('system', 'sso', '//evil.example/phish');
            assert.equal(hStartEvil.session.oauthRedirect, '');

            const hStartGood = instantiate('user_oauth');
            await hStartGood.get('system', 'sso', '/p/42?tab=sub');
            assert.equal(hStartGood.session.oauthRedirect, '/p/42?tab=sub');

            // Bind branch honors sanitized oauthRedirect
            const hBind = instantiate('user_oauth_callback');
            hBind.user = makeAccount(1, 'normal');
            hBind.session = { oauthBind: 'sso', oauthRedirect: '/home/profile' };
            await hBind.get({ domainId: 'system', type: 'sso', externalId: 'ext-bind' });
            assert.equal(hBind.response.redirect, '/home/profile');
            assert.equal(hBind.session.oauthRedirect, null);
            assert.equal(hBind.session.oauthBind, null);

            // Linked login honors oauthRedirect
            links.set('sso:ext-linked', 1);
            const hLogin = instantiate('user_oauth_callback');
            hLogin.session = { oauthRedirect: '/d/algo/p/100' };
            await hLogin.get({ domainId: 'system', type: 'sso', externalId: 'ext-linked' });
            assert.equal(hLogin.response.redirect, '/d/algo/p/100');

            // Signing path takes priority over oauthRedirect via verified OAuth state token
            const signingDest = '/collect/0123456789abcdef01234567/sign';
            const hStartSign = instantiate('user_oauth');
            hStartSign.args.collectSign = signingDest;
            await hStartSign.get('system', 'sso', '/d/algo/p/100');
            const stateId = new URL(hStartSign.response.redirect).searchParams.get('state');
            assert.ok(stateId);
            const hSigning = instantiate('user_oauth_callback');
            hSigning.session = { oauthRedirect: '/d/algo/p/100' };
            await hSigning.get({ domainId: 'system', type: 'sso', state: stateId, externalId: 'ext-linked' });
            assert.equal(hSigning.response.redirect, `/d/system${signingDest}`);
        });

        it('clears oauthBind and oauthRedirect on prototype-backed sessions and recreated sessions (CR-O4-F1)', async () => {
            const persistedBind = {
                _id: 'sid-bind',
                uid: 1,
                oauthBind: 'sso',
                oauthRedirect: '/home/profile',
                updateAt: new Date(),
            };
            const hBind = instantiate('user_oauth_callback');
            hBind.user = makeAccount(1, 'normal');
            hBind.session = Object.create(persistedBind);
            await hBind.get({ domainId: 'system', type: 'sso', externalId: 'ext-proto-bind' });
            assert.equal(hBind.response.redirect, '/home/profile');
            assert.ok(Object.getOwnPropertyNames(hBind.session).length > 0);

            const persistedAfterBind = omit(hBind.session, ['_id', 'recreate']);
            assert.equal(persistedAfterBind.oauthBind, null);
            assert.equal(persistedAfterBind.oauthRedirect, null);

            // Subsequent OAuth callback in the same session must not re-enter bind branch
            links.set('sso:ext-other-login', 2);
            const hNext = instantiate('user_oauth_callback');
            hNext.user = makeAccount(1, 'normal');
            hNext.session = Object.create({ _id: 'sid-bind', ...persistedAfterBind });
            await hNext.get({ domainId: 'system', type: 'sso', externalId: 'ext-other-login' });
            assert.equal(hNext.session.uid, 2);

            // Recreated session after guest login must not inherit stale oauthRedirect
            links.set('sso:ext-proto-login', 1);
            const persistedGuest = {
                _id: 'sid-guest',
                uid: 0,
                oauthRedirect: '/contest/123',
                updateAt: new Date(),
            };
            const hLogin = instantiate('user_oauth_callback');
            hLogin.session = Object.create(persistedGuest);
            await hLogin.get({ domainId: 'system', type: 'sso', externalId: 'ext-proto-login' });
            assert.equal(hLogin.response.redirect, '/contest/123');
            assert.equal(hLogin.session.recreate, true);

            const recreatedSession = omit(hLogin.session, ['_id', 'recreate']);
            assert.equal(recreatedSession.oauthRedirect, null);
            assert.equal(recreatedSession.oauthBind, null);
        });
    });
});
