import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';

const handlerSource = readFileSync(resolve(__dirname, '../src/handler.ts'), 'utf8');
const indexSource = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
const forceBindSource = readFileSync(resolve(__dirname, '../src/force-bind.ts'), 'utf8');
const bindingSource = readFileSync(resolve(__dirname, '../src/binding.ts'), 'utf8');

function sliceBetween(text: string, startMarker: string, endMarker: string) {
    const start = text.indexOf(startMarker);
    const end = text.indexOf(endMarker, start + startMarker.length);
    expect(start, `missing ${startMarker}`).to.be.at.least(0);
    expect(end, `missing ${endMarker} after ${startMarker}`).to.be.greaterThan(start);
    return text.slice(start, end);
}

function quotedStringsInArray(source: string, name: string): string[] {
    const match = source.match(new RegExp(`${name}\\s*=\\s*\\[([\\s\\S]*?)\\]`));
    expect(match, `missing ${name}`).to.not.equal(null);
    return [...(match?.[1].matchAll(/['"]([^'"]+)['"]/g) ?? [])].map((item) => item[1]);
}

describe('force-bind handler invariants', () => {
    it('excludes legacy bypass prefixes, studentId shortcut gates, return true hooks, and legacy userbind perms', () => {
        expect(handlerSource).to.not.match(/return true\s*;/);
        expect(handlerSource).to.not.include('shouldEnforceBindFor');
        expect(handlerSource).to.not.include('if ((handler.user as any).studentId) return false');
        expect(handlerSource).to.not.include('FORCE_BIND_BYPASS_PREFIX');
        expect(handlerSource).to.not.include('PERM_USERBIND_MANAGE_STUDENTS');
        expect(handlerSource).to.not.include('PERM.PERM_USERBIND');

        const prefixes = quotedStringsInArray(forceBindSource, 'PREFIX_ALLOWED_PATHS');
        expect(prefixes).to.not.include('/api');
        expect(prefixes.some((prefix) => prefix === '/api' || prefix.startsWith('/api/'))).to.equal(false);
    });

    it('consumes student invite tokens through bindMatchedStudent CAS', () => {
        const consume = sliceBetween(
            bindingSource,
            'export async function consumeStudentInviteToken',
            'export async function bindMatchedStudent',
        );
        expect(consume).to.include('bindMatchedStudent');
        expect(consume).to.not.include('existing?.studentId');
        expect(consume).to.not.include('studentsColl.updateOne');
    });

    it('registers userbind.forceBind as a boolean system setting defaulting to true', () => {
        expect(indexSource).to.include("ctx.inject(['setting']");
        expect(indexSource).to.include('SystemSetting');
        expect(indexSource).to.match(/'userbind\.forceBind',\s*true,\s*'boolean'/);
    });
});

describe('force-bind handler before-prepare pre-gating (F29)', () => {
    it('skips findStudentByUserId for all 4 exempt scenarios and preserves forceBindRequired on / for unbound default students', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        let forceBindSetting: unknown = true;
        let findCalls = 0;

        class StubHandler {}
        const mockModel = {
            findStudentByUserId: async () => {
                findCalls += 1;
                return null;
            },
        };
        const framework = require('@hydrooj/framework');
        const hydroojMock = {
            ...framework,
            Handler: StubHandler,
            db: { collection: () => ({}) },
            PRIV: { PRIV_EDIT_SYSTEM: 1 << 20, PRIV_USER_PROFILE: 1 },
            PERM: {},
            ObjectId: class {},
            UserModel: {},
            OplogModel: {},
            SystemModel: {},
        };

        (global as any).Hydro = {
            model: {
                system: {
                    get: (key: string) => (key === 'userbind.forceBind' ? forceBindSetting : undefined),
                },
            },
        };

        let beforePrepareHook: ((h: any) => Promise<unknown>) | undefined;
        const handlerPath = resolve(__dirname, '../src/handler.ts');
        delete require.cache[handlerPath];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            if (request === './model' && parent?.filename === handlerPath) return { userBindModel: mockModel };
            if (request === './db' && parent?.filename === handlerPath) return { bindingRequestsColl: {} };
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            const { applyHandlers } = require(handlerPath);
            applyHandlers({
                Route: () => {},
                on: (event: string, fn: any) => {
                    if (event === 'handler/before-prepare') beforePrepareHook = fn;
                },
            });
        } finally {
            Module._load = originalLoad;
            delete require.cache[handlerPath];
        }

        expect(beforePrepareHook).to.be.a('function');
        const runHook = async (overrides: {
            enabled?: boolean;
            uid?: number;
            role?: string;
            isTemporary?: boolean;
            hasEditSystem?: boolean;
            path?: string;
            method?: string;
        }) => {
            forceBindSetting = overrides.enabled ?? true;
            const h: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: {
                    _id: overrides.uid ?? 100,
                    role: overrides.role ?? 'default',
                    _udoc: { isTemporary: overrides.isTemporary ?? false },
                    hasPriv: () => overrides.hasEditSystem ?? false,
                },
                request: { method: overrides.method ?? 'GET', path: overrides.path ?? '/p/1', headers: { accept: 'text/html' }, json: false },
                response: { status: 200, template: null, body: {}, redirect: '' },
                url: (name: string) => (name === 'user_bind' ? '/userbind' : '/'),
            };
            const ret = await beforePrepareHook!(h);
            return { h, ret };
        };

        try {
            // 1) forceBind disabled -> 0 lookups
            await runHook({ enabled: false });
            // 2) non-default role (teacher) -> 0 lookups
            await runHook({ role: 'teacher' });
            // 3) PRIV_EDIT_SYSTEM -> 0 lookups
            await runHook({ hasEditSystem: true });
            // 4) temporary account -> 0 lookups
            await runHook({ isTemporary: true });
            expect(findCalls).to.equal(0);

            // 5) unbound default student on '/' -> 1 lookup, allowed, forceBindRequired = true
            const homeRes = await runHook({ path: '/' });
            expect(findCalls).to.equal(1);
            expect(homeRes.ret).to.equal(undefined);
            expect(homeRes.h.forceBindRequired).to.equal(true);

            // 6) GET/POST /user/sudo and POST /admin/accounts/return remain allowed for unbound students (T01-D-02 / T01A-03)
            const getSudo = await runHook({ path: '/user/sudo', method: 'GET' });
            expect(getSudo.ret).to.equal(undefined);
            expect(getSudo.h.response.redirect).to.equal('');
            const postSudo = await runHook({ path: '/user/sudo', method: 'POST' });
            expect(postSudo.ret).to.equal(undefined);
            const postReturn = await runHook({ path: '/admin/accounts/return', method: 'POST' });
            expect(postReturn.ret).to.equal(undefined);
        } finally {
            (global as any).Hydro = previousHydro;
        }
    });

    it('enforces redirect cleanup, API BindingRequiredError, canonical binding lookup, route privilege gates, and UserBindHandler flows at runtime', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        const { ObjectId } = require('mongodb');
        const framework = require('@hydrooj/framework');

        let boundStudent: Record<string, unknown> | null = null;
        let findStudentCalls = 0;
        let addSchoolStaffCalls = 0;
        const usersById = new Map<number, Record<string, unknown>>();
        let pendingCountCalls = 0;
        let bindByRosterOrQueueOutcome: Record<string, unknown> = {
            kind: 'bound',
            studentRecord: { _id: new ObjectId(), studentId: '20260001', realName: 'Alice' },
            school: { _id: new ObjectId(), name: 'School A' },
        };
        const privChecked: number[] = [];

        class StubHandler {
            args: any = { domainId: 'system' };
            domain: any = { _id: 'system' };
            user: any = { _id: 100, hasPriv: () => false };
            request: any = { method: 'GET', path: '/userbind', headers: {}, body: {}, query: {}, params: {} };
            response: any = { status: 200, template: null, body: {}, redirect: '' };
            checkPriv(priv: number) {
                privChecked.push(priv);
                if (!this.user?.hasPriv?.(priv)) throw new Error(`missing_priv_${priv}`);
            }

            url(name: string) {
                if (name === 'user_bind') return '/userbind';
                if (name === 'user_bind_applications') return '/userbind/applications';
                return '/';
            }
        }

        const PRIV = { PRIV_EDIT_SYSTEM: 1 << 20, PRIV_USER_PROFILE: 1 };
        const hydroojMock = {
            ...framework,
            Handler: StubHandler,
            db: { collection: () => ({}) },
            PRIV,
            PERM: {},
            ObjectId,
            UserModel: {
                getById: async (_d: string, uid: number) => usersById.get(uid) ?? null,
            },
            OplogModel: { log: async () => new ObjectId() },
            SystemModel: {},
        };

        (global as any).Hydro = {
            model: {
                system: {
                    get: (key: string) => (key === 'userbind.forceBind' ? true : undefined),
                },
            },
        };

        const mockModel = {
            findStudentByUserId: async () => {
                findStudentCalls += 1;
                return boundStudent;
            },
            getSchool: async () => null,
            addSchoolStaff: async () => {
                addSchoolStaffCalls += 1;
            },
            bindByRosterOrQueue: async () => bindByRosterOrQueueOutcome,
        };

        const routes: Array<{ name: string; path: string; cls: any; priv: unknown }> = [];
        const hooks = new Map<string, (h: any) => Promise<unknown>>();
        const handlerPath = resolve(__dirname, '../src/handler.ts');
        const errorsPath = resolve(__dirname, '../src/errors.ts');
        delete require.cache[handlerPath];
        delete require.cache[errorsPath];
        let BindingRequiredError: any;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            if (request === './model' && parent?.filename === handlerPath) return { userBindModel: mockModel };
            if (request === './db' && parent?.filename === handlerPath) {
                return {
                    bindingRequestsColl: {
                        countDocuments: async () => {
                            pendingCountCalls += 1;
                            return 3;
                        },
                    },
                    schoolsColl: {},
                    userGroupsColl: {},
                    bindTokensColl: {},
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            ({ BindingRequiredError } = require(errorsPath));
            const { applyHandlers } = require(handlerPath);
            applyHandlers({
                Route: (name: string, path: string, cls: any, priv?: unknown) => routes.push({ name, path, cls, priv }),
                on: (event: string, fn: any) => hooks.set(event, fn),
            });
        } finally {
            Module._load = originalLoad;
            delete require.cache[handlerPath];
            delete require.cache[errorsPath];
        }

        try {
            // 1) All /admin/userbind* routes require PRIV_EDIT_SYSTEM; student routes require PRIV_USER_PROFILE
            const adminRoutes = routes.filter((r) => r.path.startsWith('/admin/userbind'));
            expect(adminRoutes.length).to.be.greaterThanOrEqual(9);
            for (const route of adminRoutes) {
                expect(route.priv, route.path).to.equal(PRIV.PRIV_EDIT_SYSTEM);
            }
            const byName = new Map(routes.map((r) => [r.name, r]));
            expect(byName.get('user_bind')!.priv).to.equal(PRIV.PRIV_USER_PROFILE);
            expect(byName.get('user_bind_applications')!.priv).to.equal(PRIV.PRIV_USER_PROFILE);
            expect(byName.get('user_bind_claim')!.priv).to.equal(PRIV.PRIV_USER_PROFILE);
            expect(byName.get('user_bind_landing')!.priv).to.equal(undefined);

            const beforePrepare = hooks.get('handler/before-prepare')!;
            const afterHook = hooks.get('handler/after')!;

            // 2) Unbound student on HTML route redirects with 'cleanup' even if legacy user.studentId is forged
            const htmlHandler: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, role: 'default', studentId: 'FORGED-123', _udoc: { isTemporary: false }, hasPriv: () => false },
                request: { method: 'GET', path: '/p/1001', headers: { accept: 'text/html' }, json: false },
                response: { status: 200, template: 'problem.html', body: { secret: true }, redirect: '' },
                url: (name: string) => (name === 'user_bind' ? '/userbind' : '/'),
            };
            const htmlRet = await beforePrepare(htmlHandler);
            expect(htmlRet).to.equal('cleanup');
            expect(htmlHandler.response.status).to.equal(302);
            expect(htmlHandler.response.template).to.equal(null);
            expect(htmlHandler.response.body).to.deep.equal({});
            expect(htmlHandler.response.redirect).to.equal('/userbind');
            expect(htmlHandler.forceBindRequired).to.equal(true);

            // 3) Unbound student on non-allowlisted /api/* route throws BindingRequiredError (no blanket /api bypass)
            const apiHandler: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, role: 'default', _udoc: { isTemporary: false }, hasPriv: () => false },
                request: { method: 'GET', path: '/api/private/resource', headers: { accept: 'application/json' }, json: true },
                response: { status: 200, template: null, body: {}, redirect: '' },
                url: () => '/userbind',
            };
            let apiErr: unknown = null;
            try {
                await beforePrepare(apiHandler);
            } catch (error) {
                apiErr = error;
            }
            expect(apiErr).to.be.instanceOf(BindingRequiredError);

            // 4) Explicitly allowlisted read endpoints remain accessible to unbound students
            for (const allowedPath of ['/api/collect/pending', '/api/announce/unread', '/api/announce/homepage', '/home/messages']) {
                const allowedHandler: any = {
                    args: { domainId: 'system' },
                    domain: { _id: 'system' },
                    user: { _id: 100, role: 'default', _udoc: { isTemporary: false }, hasPriv: () => false },
                    request: { method: 'GET', path: allowedPath, headers: { accept: 'application/json' }, json: true },
                    response: { status: 200, template: null, body: {}, redirect: '' },
                    url: () => '/userbind',
                };
                expect(await beforePrepare(allowedHandler), allowedPath).to.equal(undefined);
            }

            // 5) Bound student passes protected /api/* route with forceBindRequired = false
            boundStudent = { _id: new ObjectId(), boundUserId: 100 };
            const boundHandler: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, role: 'default', _udoc: { isTemporary: false }, hasPriv: () => false },
                request: { method: 'GET', path: '/api/private/resource', headers: { accept: 'application/json' }, json: true },
                response: { status: 200, template: null, body: {}, redirect: '' },
                url: () => '/userbind',
            };
            expect(await beforePrepare(boundHandler)).to.equal(undefined);
            expect(boundHandler.forceBindRequired).to.equal(false);

            // 6) UserBindHandler enforces PRIV_USER_PROFILE in prepare() and handles roster match vs queued outcomes in post()
            const UserBindHandler = byName.get('user_bind')!.cls;
            const guestBind = new UserBindHandler();
            guestBind.user = { _id: 0, hasPriv: () => false };
            let guestErr: unknown = null;
            try {
                await guestBind.prepare();
            } catch (error) {
                guestErr = error;
            }
            expect(guestErr).to.be.instanceOf(Error);
            expect(privChecked).to.include(PRIV.PRIV_USER_PROFILE);

            const studentBind = new UserBindHandler();
            studentBind.user = { _id: 100, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE };
            await studentBind.prepare();
            const schoolId = new ObjectId();
            await studentBind.post({ domainId: 'system', schoolId: schoolId.toHexString(), studentId: '20260001', realName: 'Alice' });
            expect(studentBind.response.template).to.equal('user_bind_success.html');

            bindByRosterOrQueueOutcome = { kind: 'queued', request: { _id: new ObjectId() } };
            await studentBind.post({ domainId: 'system', schoolId: schoolId.toHexString(), studentId: '20260002', realName: 'Bob' });
            expect(studentBind.response.redirect).to.equal('/userbind/applications');

            // 7) handler/after pendingBindingRequests only queries for PRIV_EDIT_SYSTEM admins
            const nonAdminAfter: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, hasPriv: () => false },
                response: { template: 'home.html', body: {} },
            };
            await afterHook(nonAdminAfter);
            expect(pendingCountCalls).to.equal(0);
            expect(nonAdminAfter.response.body.pendingBindingRequests).to.equal(undefined);

            const adminAfter: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 2, hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM },
                response: { template: 'home.html', body: {} },
            };
            await afterHook(adminAfter);
            expect(pendingCountCalls).to.equal(1);
            expect(adminAfter.response.body.pendingBindingRequests).to.equal(3);

            // 8) handler/after/UserDetail#get returns early on virtual accounts without calling udoc.serialize() or userbind
            const userDetailAfter = hooks.get('handler/after/UserDetail#get')!;
            expect(userDetailAfter).to.be.a('function');
            findStudentCalls = 0;
            const virtualDetailByFlag: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE },
                response: {
                    body: {
                        isVirtualAccount: true,
                        udoc: { _id: 500, uname: '算法课程组', role: 'virtual', isVirtual: true },
                    },
                },
            };
            await userDetailAfter(virtualDetailByFlag);
            expect(findStudentCalls).to.equal(0);
            expect(virtualDetailByFlag.response.body).to.not.have.property('studentBinding');

            const virtualDetailByUdoc: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE },
                response: {
                    body: {
                        udoc: { _id: 500, uname: '算法课程组', isVirtual: true },
                    },
                },
            };
            await userDetailAfter(virtualDetailByUdoc);
            expect(findStudentCalls).to.equal(0);
            expect(virtualDetailByUdoc.response.body).to.not.have.property('studentBinding');

            // Regular user still runs udoc.serialize(h) and attaches studentBinding
            const regularDetail: any = {
                args: { domainId: 'system' },
                domain: { _id: 'system' },
                user: { _id: 100, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE },
                response: {
                    body: {
                        udoc: {
                            _id: 100,
                            serialize: () => ({ _id: 100, uname: 'alice', studentId: 'legacy-leak' }),
                        },
                    },
                },
            };
            await userDetailAfter(regularDetail);
            expect(findStudentCalls).to.equal(1);
            expect(regularDetail.response.body.udoc).to.deep.equal({ _id: 100, uname: 'alice' });
            expect(regularDetail.response.body.studentBinding).to.be.an('object');

            // 9) AdminSchoolDetailHandler.postAddStaff rejects virtual accounts fail-closed
            const AdminSchoolDetailHandler = byName.get('admin_userbind_school_detail')!.cls;
            usersById.set(500, { _id: 500, uname: '算法课程组', isVirtual: true, _udoc: { isVirtual: true } });
            const schoolDetail = new AdminSchoolDetailHandler();
            schoolDetail.user = { _id: 2, hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM };
            let addStaffErr: unknown = null;
            try {
                await schoolDetail.postAddStaff({ domainId: 'system' }, schoolId, 500);
            } catch (error) {
                addStaffErr = error;
            }
            expect((addStaffErr as { name?: string })?.name).to.equal('ValidationError');
            expect(addSchoolStaffCalls).to.equal(0);
        } finally {
            (global as any).Hydro = previousHydro;
        }
    });
});
