import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ForbiddenError } from '@hydrooj/framework';
import { PRIV } from '@hydrooj/common';
import { assertImpersonationActorPrivileges, resolveSudoAuthenticationUser } from '../src/lib/sudo-auth';

const Module = require('node:module');

(global as any).Hydro ||= { model: {}, script: {}, locales: {}, ui: {}, error: {}, module: { hash: {} } };

async function captureError(work: () => Promise<unknown>) {
    try {
        await work();
    } catch (error) {
        return error as Error;
    }
    throw new Error('Expected operation to fail');
}

describe('sudo authentication while impersonating another account', () => {
    it('uses the original administrator identity recorded in sudoUid', async () => {
        const target = { _id: 73, uname: 'student' };
        const administrator = { _id: 2, uname: 'root' };
        const loaded: number[] = [];

        const resolved = await resolveSudoAuthenticationUser(target, 2, async (uid) => {
            loaded.push(uid);
            return uid === 2 ? administrator : null;
        });

        expect(resolved).to.deep.equal({ user: administrator, impersonated: true });
        expect(loaded).to.deep.equal([2]);
    });

    it('keeps normal sudo bound to the current account without a lookup', async () => {
        const current = { _id: 73, uname: 'student' };
        let loads = 0;

        const resolved = await resolveSudoAuthenticationUser(current, null, async () => {
            loads++;
            return null;
        });

        expect(resolved).to.deep.equal({ user: current, impersonated: false });
        expect(loads).to.equal(0);
    });

    it('fails closed when the impersonation actor identity is invalid or missing', async () => {
        const current = { _id: 73, uname: 'student' };
        const invalid = await captureError(() => resolveSudoAuthenticationUser(current, 'not-a-uid', async () => null));
        const missing = await captureError(() => resolveSudoAuthenticationUser(current, 2, async () => null));

        expect(`${invalid.message} ${((invalid as any).params || []).join(' ')}`).to.match(/impersonation|proxy|代理/i);
        expect(`${missing.message} ${((missing as any).params || []).join(' ')}`).to.match(/not found|不存在|2/i);
    });

    it('fails closed when an established impersonation actor loses either required privilege', () => {
        const privileges = new Set([1, 2]);
        const actor = { _id: 2, hasPriv: (privilege: number) => privileges.has(privilege) };

        expect(() => assertImpersonationActorPrivileges(actor, [1, 2])).not.to.throw();
        privileges.delete(1);
        let revoked: Error | null = null;
        try {
            assertImpersonationActorPrivileges(actor, [1, 2]);
        } catch (error) {
            revoked = error as Error;
        }
        expect(revoked).not.to.equal(null);
        expect(`${revoked!.message} ${((revoked as any).params || []).join(' ')}`).to.match(/no longer|无权|权限/i);
    });

    it('wires proxy sudo to password-only authentication of the resolved actor', () => {
        const handler = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/user.ts'), 'utf8');
        const start = handler.indexOf('class UserSudoHandler');
        const end = handler.indexOf('class UserTFAHandler', start);
        expect(start).to.be.greaterThan(-1);
        expect(end).to.be.greaterThan(start);
        const sudoHandler = handler.slice(start, end);

        expect(handler).to.include('resolveSudoAuthenticationUser');
        expect(sudoHandler).to.include('actorUid');
        expect(sudoHandler).to.include('targetUid');
        expect(sudoHandler).to.match(/if \(impersonated\)[\s\S]*authUser\.checkPassword\(password\)/);
        expect(handler).to.include('assertImpersonationActorPrivileges');
    });

    it('rejects postChangePassword and postChangeMail when impersonation sudoUid actor lacks required privileges', async () => {
        const homePath = require.resolve('../src/handler/home.ts');
        const originalLoad = Module._load;
        let actorPrivs = new Set<number>([PRIV.PRIV_USER_PROFILE]);
        let setPasswordCalls = 0;
        let sendMailCalls = 0;
        let tokenAddCalls = 0;
        let delByUidCalls = 0;
        const registeredRoutes: Record<string, any> = {};

        class StubHandler {
            domain = { _id: 'system', host: ['https://oj.example.com'] };
            user = {
                _id: 73,
                uname: 'student',
                checkPassword: async () => undefined,
                hasPriv: () => false,
                hasPerm: () => false,
            };

            session: Record<string, any> = { sudoUid: 2, sudo: Date.now() };
            request = { headers: {}, ip: '127.0.0.1', path: '/home/security' };
            response: Record<string, any> = { body: {} };
            url(name: string) {
                return `/${name}`;
            }

            renderHTML = async () => '';
            limitRate = async () => undefined;
        }

        const noopDec = () => (_t: any, _k: any, d: any) => d;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === homePath) {
                if (request === '../model/builtin') return originalLoad.call(this, request, parent, isMain);
                if (request === '../lib/sudo-auth') return originalLoad.call(this, request, parent, isMain);
                if (request === '../error') {
                    return {
                        ...require('@hydrooj/framework/error'),
                        localizeError: (err: any) => err,
                        localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) =>
                            String.raw({ raw: strings }, ...vals),
                    };
                }
                if (request === '../service/server') {
                    return {
                        Handler: StubHandler,
                        param: noopDec,
                        query: noopDec,
                        requireSudo: noopDec,
                        Types: require('@hydrooj/framework/validator').Types,
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            coll: { findOne: async () => ({ _id: 73, uname: 'student' }) },
                            async getById(_d: string, uid: number) {
                                if (uid !== 2) return null;
                                return {
                                    _id: 2,
                                    uname: 'root',
                                    hasPriv: (p: number) => actorPrivs.has(p),
                                    async checkPassword() {
                                        return undefined;
                                    },
                                };
                            },
                            async getByEmail() {
                                return null;
                            },
                            async setPassword() {
                                setPasswordCalls += 1;
                            },
                        },
                    };
                }
                if (request === '../model/token') {
                    return {
                        __esModule: true,
                        default: {
                            TYPE_CHANGEMAIL: 3,
                            async add() {
                                tokenAddCalls += 1;
                                return ['code-1'];
                            },
                            async delByUid() {
                                delByUidCalls += 1;
                            },
                        },
                    };
                }
                if (request === '../model/blacklist') {
                    return { __esModule: true, default: { async get() { return null; } } };
                }
                if (request === '../model/system') {
                    return { __esModule: true, default: { get: () => 3600 } };
                }
                if (request === '../lib/mail') {
                    return {
                        async sendMail() {
                            sendMailCalls += 1;
                        },
                    };
                }
                if (
                    request.startsWith('../model/') ||
                    request.startsWith('../lib/') ||
                    request.startsWith('./')
                ) {
                    return new Proxy({}, { get: () => () => ({}) });
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[homePath];
            const homeMod = require(homePath) as typeof import('../src/handler/home');
            homeMod.apply({
                Route: (name: string, _path: string, ctor: any) => {
                    registeredRoutes[name] = ctor;
                },
                on: () => undefined,
            } as any);
        } finally {
            Module._load = originalLoad;
            delete require.cache[homePath];
        }

        const HomeSecurityCtor = registeredRoutes.home_security;
        // 1) Missing PRIV_EDIT_SYSTEM
        actorPrivs = new Set<number>([PRIV.PRIV_USER_PROFILE]);
        const h1 = new HomeSecurityCtor();
        const errPw1 = await captureError(() => h1.postChangePassword('system', 'pw', 'newpw123', 'newpw123'));
        const errMail1 = await captureError(() => h1.postChangeMail('system', 'pw', 'new@example.com'));
        expect(errPw1).to.be.instanceOf(ForbiddenError);
        expect(errMail1).to.be.instanceOf(ForbiddenError);

        // 2) Missing PRIV_USER_PROFILE (banned/disabled actor)
        actorPrivs = new Set<number>([PRIV.PRIV_EDIT_SYSTEM]);
        const h2 = new HomeSecurityCtor();
        const errPw2 = await captureError(() => h2.postChangePassword('system', 'pw', 'newpw123', 'newpw123'));
        const errMail2 = await captureError(() => h2.postChangeMail('system', 'pw', 'new@example.com'));
        expect(errPw2).to.be.instanceOf(ForbiddenError);
        expect(errMail2).to.be.instanceOf(ForbiddenError);
        expect(setPasswordCalls).to.equal(0);
        expect(delByUidCalls).to.equal(0);
        expect(tokenAddCalls).to.equal(0);
        expect(sendMailCalls).to.equal(0);

        // 3) Both required privileges intact succeeds
        actorPrivs = new Set<number>([PRIV.PRIV_EDIT_SYSTEM, PRIV.PRIV_USER_PROFILE]);
        const h3 = new HomeSecurityCtor();
        await h3.postChangePassword('system', 'pw', 'newpw123', 'newpw123');
        await h3.postChangeMail('system', 'pw', 'new@example.com');
        expect(setPasswordCalls).to.equal(1);
        expect(delByUidCalls).to.equal(1);
        expect(tokenAddCalls).to.equal(1);
        expect(sendMailCalls).to.equal(1);
    });
});
