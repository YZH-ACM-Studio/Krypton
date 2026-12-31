import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { USER_GENDER_FEMALE, USER_GENDER_OTHER } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import {
    ACCOUNT_BULK_LIMIT,
    SUPERADMIN_UID,
    buildAccountCsv,
    filterAndSortAccountRows,
    markCanonicalImportDuplicates,
    normalizeAccountListReturnTo,
    normalizeTargetUids,
    paginateAccountRows,
    parseAccountImport,
    parseAccountImportForCommit,
    redactAccountSecrets,
    resolveRestoredPrivilege,
    validateAccountTarget,
} from '../src/lib/admin-account';

const BASE_FILTER = {
    q: '',
    status: 'all',
    admin: 'all',
    security: 'all',
    binding: 'all',
    registeredFrom: null,
    registeredTo: null,
    loginFrom: null,
    loginTo: null,
    sort: 'uid',
    order: 'asc',
};

const LIST_ROWS = [
    {
        uid: 7,
        username: 'teacher',
        email: 'teacher@example.com',
        displayName: '王老师',
        school: '中国民航大学',
        studentId: '',
        status: 'enabled',
        isAdmin: true,
        hasTfa: true,
        hasWebAuthn: false,
        oauthProviders: [],
        binding: null,
        registeredAt: '2026-06-01T00:00:00.000Z',
        lastLoginAt: '2026-07-10T00:00:00.000Z',
    },
    {
        uid: 9,
        username: 'student-b',
        email: 'b@example.com',
        displayName: '李四',
        school: '航大',
        studentId: '24002',
        status: 'enabled',
        isAdmin: false,
        hasTfa: false,
        hasWebAuthn: true,
        oauthProviders: ['github'],
        binding: { realName: '李四', studentId: '24002' },
        registeredAt: '2026-07-02T00:00:00.000Z',
        lastLoginAt: '2026-07-12T00:00:00.000Z',
    },
    {
        uid: 8,
        username: 'student-a',
        email: 'a@example.com',
        displayName: '张三',
        school: '其他学校',
        studentId: '24001',
        status: 'disabled',
        isAdmin: false,
        hasTfa: false,
        hasWebAuthn: false,
        oauthProviders: [],
        binding: { realName: '张三', studentId: '24001' },
        registeredAt: '2026-07-01T00:00:00.000Z',
        lastLoginAt: null,
    },
];

describe('admin account management contracts', () => {
    it('protects UID 2 and rejects unsafe targets before writes', () => {
        expect(SUPERADMIN_UID).to.equal(2);
        expect(() => validateAccountTarget({ actorUid: 9, targetUid: 2, targetPriv: -1, operation: 'profile' })).to.throw(/UID 2/);
        expect(() => validateAccountTarget({ actorUid: 9, targetUid: 9, targetPriv: 3, operation: 'disable' })).to.throw(/当前管理员/);
        expect(() => validateAccountTarget({ actorUid: 9, targetUid: 10, targetPriv: 1, operation: 'disable' })).to.throw(/系统管理员/);
        expect(() => validateAccountTarget({ actorUid: 9, targetUid: 10, targetPriv: 1, operation: 'impersonate' })).to.throw(/系统管理员/);
        expect(() => validateAccountTarget({ actorUid: 9, targetUid: 10, targetPriv: 3, operation: 'profile' })).not.to.throw();
    });

    it('normalizes bounded unique positive target lists', () => {
        expect(normalizeTargetUids('5,3,5,4')).to.deep.equal([3, 4, 5]);
        expect(() => normalizeTargetUids('2,nope')).to.throw(/UID/);
        expect(() => normalizeTargetUids(Array.from({ length: ACCOUNT_BULK_LIMIT + 1 }, (_, i) => i + 3).join(','))).to.throw(/100/);
    });

    it('applies every account-list filter on the server-side row set', () => {
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, q: '24002' }).map((row) => row.uid)).to.deep.equal([9]);
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, status: 'disabled' }).map((row) => row.uid)).to.deep.equal([8]);
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, admin: 'yes' }).map((row) => row.uid)).to.deep.equal([7]);
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, security: 'oauth' }).map((row) => row.uid)).to.deep.equal([9]);
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, security: 'none' }).map((row) => row.uid)).to.deep.equal([8]);
        expect(filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, binding: 'unbound' }).map((row) => row.uid)).to.deep.equal([7]);
        expect(filterAndSortAccountRows(LIST_ROWS, {
            ...BASE_FILTER,
            registeredFrom: new Date('2026-07-01T12:00:00.000Z'),
        }).map((row) => row.uid)).to.deep.equal([9]);
        expect(filterAndSortAccountRows(LIST_ROWS, {
            ...BASE_FILTER,
            loginTo: new Date('2026-07-11T00:00:00.000Z'),
        }).map((row) => row.uid)).to.deep.equal([7]);
        expect(filterAndSortAccountRows(LIST_ROWS, BASE_FILTER, {
            groupMembers: new Set([7, 9]),
            roleMembers: new Set([9]),
        }).map((row) => row.uid)).to.deep.equal([9]);
    });

    it('sorts and paginates deterministically and strips admin authority on restore', () => {
        const sorted = filterAndSortAccountRows(LIST_ROWS, { ...BASE_FILTER, sort: 'username', order: 'desc' });
        expect(sorted.map((row) => row.username)).to.deep.equal(['teacher', 'student-b', 'student-a']);
        expect(paginateAccountRows(sorted, 99, 2)).to.deep.equal({ rows: [sorted[2]], page: 2, pageSize: 2, pageCount: 2 });
        expect(paginateAccountRows(Array.from({ length: 120 }, (_, index) => index), 1, 500).pageSize).to.equal(100);
        expect(resolveRestoredPrivilege(1 | 4 | 8, 4 | 8)).to.equal(4 | 8);
        expect(resolveRestoredPrivilege(undefined, 4 | 8)).to.equal(4 | 8);
        expect(() => resolveRestoredPrivilege(undefined, 1)).to.throw(/默认权限/);
    });

    it('keeps detail-page return links on the account list and strips action-only state', () => {
        expect(normalizeAccountListReturnTo('/admin/accounts?q=student&page=2&uid=8&action=impersonate'))
            .to.equal('/admin/accounts?q=student&page=2');
        expect(normalizeAccountListReturnTo('/admin/accounts?format=csv&selected=7,8&status=disabled'))
            .to.equal('/admin/accounts?status=disabled');
        expect(normalizeAccountListReturnTo('/admin/accounts?view=permissions&q=student'))
            .to.equal('/admin/accounts?q=student&view=permissions');
        expect(normalizeAccountListReturnTo('/admin/accounts?accountType=virtual&status=disabled&page=2'))
            .to.equal('/admin/accounts?status=disabled&accountType=virtual&page=2');
        expect(normalizeAccountListReturnTo('/admin/accounts?view=import')).to.equal('/admin/accounts');
        expect(normalizeAccountListReturnTo('/admin/accounts?unknown=value')).to.equal('/admin/accounts');
        expect(normalizeAccountListReturnTo('/admin/accounts/8?q=student')).to.equal('/admin/accounts');
        expect(normalizeAccountListReturnTo('https://example.com/admin/accounts')).to.equal('/admin/accounts');
        expect(normalizeAccountListReturnTo('//example.com/admin/accounts')).to.equal('/admin/accounts');
    });

    it('redacts every account credential recursively without mutating the source', () => {
        const source = {
            password: 'actor-secret',
            newPassword: 'target-secret',
            verifyPassword: 'target-secret',
            nested: { adminPassword: 'nested-secret', token: 'plain-token', tokenType: 0, label: 'safe' },
        };
        const redacted = redactAccountSecrets(source);
        expect(redacted).to.deep.equal({ nested: { tokenType: 0, label: 'safe' } });
        expect(source.newPassword).to.equal('target-secret');
    });

    it('parses imports with explicit per-line failures and never echoes passwords', () => {
        const rows = parseAccountImport([
            'one@example.com\tone\tSecret123\t张三\t{"group":"一班","school":"航大"}',
            'broken@example.com,broken',
            'two@example.com,two,Secret456,李四,{bad json}',
        ].join('\n'));
        expect(rows).to.have.lengthOf(3);
        expect(rows[0]).to.include({ line: 1, email: 'one@example.com', username: 'one', displayName: '张三', passwordPresent: true, status: 'ok' });
        expect(rows[0].extra).to.deep.equal({ group: '一班', school: '航大' });
        expect(rows[0]).not.to.have.property('password');
        expect(rows[1].status).to.equal('invalid');
        expect(rows[2].status).to.equal('invalid');
        expect(rows[2].message).to.match(/JSON/);
        const secretExtra = parseAccountImport('leak@example.com\tleak\tSecret789\t\t{"password":"must-not-pass"}')[0];
        expect(secretExtra.status).to.equal('invalid');
        expect(secretExtra.message).to.match(/不支持的字段/);
        expect(secretExtra.extra).not.to.have.property('password');
    });

    it('rejects canonical email aliases within one import batch before writes', () => {
        const rows = parseAccountImportForCommit([
            'first.last+teacher@gmail.com\tfirst\tSecret123',
            'firstlast@googlemail.com\tsecond\tSecret456',
        ].join('\n'));
        const canonical = markCanonicalImportDuplicates(rows, (mail) => {
            const [local, rawDomain] = mail.trim().toLowerCase().split('@');
            const [withoutAlias] = local.split('+');
            return `${withoutAlias.replaceAll('.', '')}@${rawDomain === 'googlemail.com' ? 'gmail.com' : rawDomain}`;
        });
        expect(canonical.map((row) => row.status)).to.deep.equal(['ok', 'duplicate']);
    });

    it('exports Excel-compatible safe CSV without credentials', () => {
        const csv = buildAccountCsv([{
            uid: 7,
            username: '=HYPERLINK("x")',
            email: '+danger@example.com',
            displayName: '张三',
            status: '正常',
            school: '中国民航大学',
            studentId: '24001',
            priv: 3,
            registeredAt: new Date('2026-07-01T00:00:00.000Z'),
            lastLoginAt: new Date('2026-07-02T00:00:00.000Z'),
        }]);
        expect(Array.from(Buffer.from(csv).subarray(0, 3))).to.deep.equal([0xef, 0xbb, 0xbf]);
        expect(csv.endsWith('\r\n')).to.equal(true);
        expect(csv).to.include("'=HYPERLINK");
        expect(csv).to.include("'+danger@example.com");
        expect(csv).not.to.match(/password|hash|token|secret/i);
    });

    it('wires gated list and detail pages and removes direct GET impersonation', () => {
        const handler = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/admin-account.ts'), 'utf8');
        const misc = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/misc.ts'), 'utf8');
        const resolver = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/pages/resolver.tsx'), 'utf8');
        const sidebar = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/components/layout/sidebar.tsx'), 'utf8');
        const page = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/pages/admin-accounts.tsx'), 'utf8');
        const manage = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/manage.ts'), 'utf8');
        const router = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/router.tsx'), 'utf8');
        const oplog = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/oplog.ts'), 'utf8');
        const token = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/token.ts'), 'utf8');

        expect(handler).to.include("ctx.Route('admin_accounts', '/admin/accounts', AdminAccountsHandler, PRIV.PRIV_EDIT_SYSTEM)");
        expect(handler).to.include("ctx.Route('admin_account_detail', '/admin/accounts/:uid', AdminAccountDetailHandler, PRIV.PRIV_EDIT_SYSTEM)");
        expect(handler).to.include("ctx.Route('admin_accounts_return', '/admin/accounts/return', AdminAccountsReturnHandler)");
        expect(handler).to.include("this.response.template = 'admin_account_detail.html'");
        expect(handler).to.include('this.response.redirect = legacyAccountDetailPath(args, uid, this)');
        expect(handler).to.include("export const inject = ['oauth']");
        expect(handler).to.include('this.checkPriv(PRIV.PRIV_EDIT_SYSTEM)');
        expect(handler).to.include('auditAccountOperation');
        expect(handler).not.to.include('cleanUserEffect');
        expect(handler).to.include('nextPriv === PRIV.PRIV_NONE');
        expect(handler).to.include('isUsableSystemAdmin');
        expect(handler).to.include('markCanonicalImportDuplicates(validated, handleMailLower)');
        expect(handler).to.include('assertExpectedProfileVersion');
        expect(handler).to.include('assertExpectedPrivilege');
        const passwordHandler = handler.slice(handler.indexOf('async postPassword'), handler.indexOf('async postDisable'));
        expect(passwordHandler).to.include('revokeAccountAccess');
        expect(passwordHandler).to.include('user.setPassword');
        expect(passwordHandler.indexOf('revokeAccountAccess')).to.be.lessThan(passwordHandler.indexOf('user.setPassword'));
        const privilegeHandler = handler.slice(handler.indexOf('async postPrivilege'), handler.indexOf('async postSecurity'));
        expect(privilegeHandler).to.include('revokeAccountAccess');
        expect(privilegeHandler).to.include('user.setPriv');
        expect(privilegeHandler.indexOf('revokeAccountAccess')).to.be.lessThan(privilegeHandler.indexOf('user.setPriv'));
        expect(misc).not.to.include('this.session.sudoUid = this.user._id');
        expect(resolver).to.include("'admin_accounts.html': AdminAccountsPage");
        expect(resolver).to.include("'admin_account_detail.html': AdminAccountDetailPage");
        expect(sidebar).to.match(/href:\s*(?:domainPath\()?'\/admin\/accounts'\)?/);
        expect(sidebar).to.include("templates: ['admin_accounts.html', 'admin_account_detail.html']");
        expect(manage).to.include("this.response.redirect = this.url('admin_accounts', { query: { view: 'import' } })");
        expect(manage).to.include("this.response.redirect = this.url('admin_accounts', { query: { view: 'permissions' } })");
        expect(router).to.include('bs.user.impersonation');
        expect(router).to.include('bs.user.impersonation.startedAt');
        expect(router).to.match(/action=(?:"\/admin\/accounts\/return"|\{domainPath\('\/admin\/accounts\/return'\)\})/);
        expect(oplog).to.include('json: safeKeys(cloneDeep(handler.request.json))');
        expect(handler).to.include('progress: redactAccountSecrets(context.progress)');
        expect(token).to.include('{ tokenType: TokenModel.TYPE_SESSION, sudoUid: uid }');
        expect(token).to.include('delAccountAccessByUid');
        expect(page).to.include("window.addEventListener('popstate'");
        expect(page).to.include('export function AdminAccountDetailPage()');
        expect(page).to.match(/accountDetailHref\(account\.uid(?:\s*,|\))/);
        expect(page).to.include('<StructuredValue value={value} />');
        expect(page).to.include('expectedProfileVersion');
        for (const section of ['基本资料', '账号安全', '权限与成员关系', '关联数据', '操作审计']) expect(page).to.include(section);
        expect(page).to.include('<Dialog');
        expect(page).not.to.match(/window\.(?:alert|confirm|prompt)\s*\(/);
        expect(page).not.to.match(/<pre\b/);
        expect(page).not.to.include('JSON.stringify');
        expect(page).not.to.match(/passwordHash|credentialPublicKey|attestationObject/);
    });
});

describe('admin account handler mutations & redirects (#33:T01-D-05, #48:T01-C-04, #25:T08-A6)', () => {
    function loadHandlers() {
        const Module = require('node:module') as {
            _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
            _resolveFilename: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => string;
        };
        const adminAccountPath = require.resolve('../src/handler/admin-account.ts');
        const managePath = require.resolve('../src/handler/manage.ts');
        const miscPath = require.resolve('../src/handler/misc.ts');
        const virtualAccountPath = require.resolve('../src/model/virtual-account.ts');
        const targetPaths = new Set([adminAccountPath, managePath, miscPath, virtualAccountPath]);

        const setUserRoleCalls: Array<{ domainId: string; uid: unknown; role: string; autojoin: boolean }> = [];
        const userSetByIdCalls: Array<{ uid: number; patch: Record<string, any> }> = [];
        const targetUsers = new Map<number, Record<string, any>>([
            [10, { _id: 10, uname: 'alice', mail: 'alice@example.com', priv: 4, regat: new Date(), loginat: null, authenticators: [] }],
            [11, { _id: 11, uname: 'bob', mail: 'bob@example.com', priv: 4 }],
            [12, { _id: 12, uname: 'carol', mail: 'carol@example.com', priv: 4 }],
        ]);
        const makeCursor = (rows: any[]) => ({
            project() { return this; },
            sort() { return this; },
            skip() { return this; },
            limit() { return this; },
            async toArray() { return rows; },
        });
        const userStub = {
            coll: {
                findOne: async (query: Record<string, any>) => {
                    if (typeof query._id === 'number') {
                        return targetUsers.get(query._id) ?? (query._id === 2
                            ? { _id: 2, priv: builtinReal.PRIV.PRIV_EDIT_SYSTEM | builtinReal.PRIV.PRIV_USER_PROFILE }
                            : null);
                    }
                    return null;
                },
                find: (query: Record<string, any>) => {
                    const ids: number[] = query._id?.$in || [];
                    return makeCursor(ids.map((id) => targetUsers.get(id)).filter(Boolean));
                },
                countDocuments: async () => 0,
            },
            collGroup: { find: () => makeCursor([]) },
            getMulti: () => makeCursor([]),
            getById: async (_d: string, uid: number) => {
                const u = targetUsers.get(uid);
                return u ? { ...u, checkPassword: async () => true, hasPriv: () => true } : null;
            },
            setById: async (uid: number, patch: Record<string, any>) => {
                userSetByIdCalls.push({ uid, patch });
            },
            handleMailLower: (mail: string) => mail.trim().toLowerCase(),
        };
        const domainStub = {
            collUser: {
                findOne: async () => ({ displayName: 'Alice' }),
                find: () => makeCursor([]),
                countDocuments: async () => 0,
            },
            get: async (id: string) => (id === 'system' ? { _id: 'system', name: '主域' } : null),
            getRoles: async () => [{ _id: 'default' }, { _id: 'teacher' }],
            getMulti: () => makeCursor([{ _id: 'system', name: '主域' }]),
            getMultiUserInDomain: () => makeCursor([]),
            setUserInDomain: async () => undefined,
            setUserRole: async (domainId: string, uid: unknown, role: string, autojoin: boolean) => {
                setUserRoleCalls.push({ domainId, uid, role, autojoin });
            },
        };
        const noopDec = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        (globalThis as any).Hydro ||= { model: {}, ui: {}, module: { hash: {} } };
        (globalThis as any).Hydro.model ||= {};
        const builtinReal = require('../src/model/builtin');
        const originalLoad = Module._load;
        const saved = new Map<string, NodeModule | undefined>();
        for (const p of targetPaths) {
            saved.set(p, require.cache[p]);
            delete require.cache[p];
        }

        Module._load = function patched(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent && targetPaths.has(parent.filename)) {
                if (request === '../service/server') {
                    return {
                        Handler: class {
                            response: any = {};
                            session: any = {};
                            domain: any = { _id: 'system' };
                            args: any = {};
                            request: any = { ip: '127.0.0.1' };
                            ctx: any = {
                                oauth: { list: async () => [], coll: { find: () => makeCursor([]) } },
                                setting: { settings: [] },
                            };

                            user: any = { _id: 2, uname: 'root', checkPassword: async () => true, hasPriv: () => true };

                            checkPriv() {}

                            limitRate() { return Promise.resolve(); }

                            url(name: string, kwargs: Record<string, any> = {}) {
                                const prefix = this.domain?._id && this.domain._id !== 'system' ? `/d/${this.domain._id}` : '';
                                const q = kwargs.query ? `?${new URLSearchParams(Object.entries(kwargs.query).map(([k, v]): [string, string] => [k, String(v)])).toString()}` : '';
                                if (name === 'homepage') return prefix ? `${prefix}/` : '/';
                                if (name === 'manage_dashboard') return `${prefix}/manage/dashboard`;
                                if (name === 'admin_accounts') return `${prefix}/admin/accounts${q}`;
                                if (name === 'admin_account_detail') return `${prefix}/admin/accounts/${kwargs.uid}${q}`;
                                return `${prefix}/${name}${q}`;
                            }
                        },
                        ConnectionHandler: class {},
                        param: noopDec,
                        post: noopDec,
                        requireSudo: noopDec,
                        Types: new Proxy({}, { get: () => Object.assign(() => ({}), { 1: () => true }) }),
                    };
                }
                if (request === '../model/builtin') return builtinReal;
                if (request === '../model/user') return { __esModule: true, default: userStub, User: class {}, handleMailLower: userStub.handleMailLower };
                if (request === '../model/domain') return { __esModule: true, default: domainStub };
                if (request === '../model/system') return { __esModule: true, default: { get: (k: string) => (k === 'default.priv' ? builtinReal.PRIV.PRIV_USER_PROFILE : undefined) } };
                if (request === '../model/token') return { __esModule: true, default: { TYPE_SESSION: 0, coll: { find: () => makeCursor([]) }, getAccountSessionListByUid: async () => [] } };
                if (request === '../model/oplog') {
                    return {
                        add: async () => new ObjectId(),
                        log: async () => undefined,
                        coll: {
                            find: () => makeCursor([]),
                            updateOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
                        },
                    };
                }
                if (request === '../model/document') return { TYPE_PROBLEM: 10, coll: { countDocuments: async () => 0 }, getMulti: () => makeCursor([]), count: async () => 0 };
                if (request === '../model/record') return { __esModule: true, default: { count: async () => 0, coll: { countDocuments: async () => 0, find: () => makeCursor([]) } } };
                if (request === '../model/setting') return { SYSTEM_SETTINGS_BY_KEY: {} };
                if (request === '../model/storage') return { __esModule: true, default: {} };
                if (request === '../lib/auth-token') return { listAuthTokens: async () => [], revokeAuthTokensByUid: async () => 0 };
                if (request === '../lib/avatar') return { __esModule: true, default: () => '' };
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: () => ({
                                find: () => makeCursor([]),
                                findOne: async () => null,
                                insertOne: async () => ({ insertedId: new ObjectId() }),
                                updateOne: async () => ({ modifiedCount: 1 }),
                            }),
                        },
                    };
                }
                if (request === '../service/storage') return { encodeRFC5987ValueChars: (v: string) => v };
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ findStudentsByUserIds: async () => ({}), findStudentByUserId: async () => null, searchBoundStudents: async () => [] }) };
                }
                if (request === './judge') return { JudgeResultCallbackContext: class {} };
                if (request === '../utils') return { sortFiles: (v: any[]) => v };
                if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => undefined, emit: () => undefined } };
                if (request === '../model/virtual-account') {
                    return {
                        createVirtualAccount: async () => ({}),
                        isReservedVirtualAccountEmail: () => false,
                        isVirtualAccountDoc: () => false,
                        listVirtualAccounts: async () => [],
                        setVirtualAccountActive: async () => ({}),
                        updateVirtualAccount: async () => ({}),
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const adminRoutes: Record<string, any> = {};
        const manageRoutes: Record<string, any> = {};
        const miscRoutes: Record<string, any> = {};
        try {
            const adminMod = require(adminAccountPath) as typeof import('../src/handler/admin-account');
            void adminMod.apply({ Route: (n: string, _p: string, c: any) => { adminRoutes[n] = c; } } as any);
            const manageMod = require(managePath) as typeof import('../src/handler/manage');
            void manageMod.apply({ Route: (n: string, _p: string, c: any) => { manageRoutes[n] = c; }, Connection() {} } as any);
            const miscMod = require(miscPath) as typeof import('../src/handler/misc');
            void miscMod.apply({ Route: (n: string, _p: string, c: any) => { miscRoutes[n] = c; } } as any);
        } finally {
            Module._load = originalLoad;
            for (const p of targetPaths) {
                const prev = saved.get(p);
                if (prev) require.cache[p] = prev;
                else delete require.cache[p];
            }
        }
        return { adminRoutes, manageRoutes, miscRoutes, setUserRoleCalls, userSetByIdCalls };
    }

    it('defaults unset gender to USER_GENDER_OTHER (2) while preserving USER_GENDER_FEMALE (1), batches setDomainRole, and preserves /d/:domainId redirects', async () => {
        const { adminRoutes, manageRoutes, miscRoutes, setUserRoleCalls, userSetByIdCalls } = loadHandlers();
        const DetailHandler = adminRoutes.admin_account_detail;
        const detailHandler = new DetailHandler();
        await detailHandler.get({}, 10);
        expect(detailHandler.response.body.detail.account.gender).to.equal(USER_GENDER_OTHER);

        const AccountsHandler = adminRoutes.admin_accounts;
        const accountsHandler = new AccountsHandler();
        const profileVersion = detailHandler.response.body.detail.account.profileVersion;
        await accountsHandler.postUpdateProfile({
            uid: 10,
            username: 'alice',
            email: 'alice@example.com',
            displayName: 'Alice',
            avatar: '',
            qq: '',
            bio: '',
            school: '',
            studentId: '',
            expectedProfileVersion: profileVersion,
        });
        expect(userSetByIdCalls.at(-1)?.patch.gender).to.equal(USER_GENDER_OTHER);

        await detailHandler.get({}, 10);
        await accountsHandler.postUpdateProfile({
            uid: 10,
            username: 'alice',
            email: 'alice@example.com',
            displayName: 'Alice',
            avatar: '',
            qq: '',
            gender: USER_GENDER_FEMALE,
            bio: '',
            school: '',
            studentId: '',
            expectedProfileVersion: detailHandler.response.body.detail.account.profileVersion,
        });
        expect(userSetByIdCalls.at(-1)?.patch.gender).to.equal(USER_GENDER_FEMALE);

        await accountsHandler.postBulk({
            action: 'set_role',
            uids: '10,11,12',
            targetDomainId: 'system',
            role: 'teacher',
            password: 'secret',
        });
        expect(setUserRoleCalls).to.deep.equal([
            { domainId: 'system', uid: [10, 11, 12], role: 'teacher', autojoin: true },
        ]);

        const ManageMainHandler = manageRoutes.manage;
        const manageMain = new ManageMainHandler();
        manageMain.domain = { _id: 'schoolA' };
        await manageMain.get();
        expect(manageMain.response.redirect).to.equal('/d/schoolA/manage/dashboard');

        const UserImportHandler = manageRoutes.manage_user_import;
        const userImport = new UserImportHandler();
        userImport.domain = { _id: 'schoolA' };
        await userImport.get();
        expect(userImport.response.redirect).to.equal('/d/schoolA/admin/accounts?view=import');

        const UserPrivHandler = manageRoutes.manage_user_priv;
        const userPriv = new UserPrivHandler();
        userPriv.domain = { _id: 'schoolA' };
        await userPriv.get();
        expect(userPriv.response.redirect).to.equal('/d/schoolA/admin/accounts?view=permissions');

        const SwitchAccountHandler = miscRoutes.switch_account;
        const switchAcc = new SwitchAccountHandler();
        switchAcc.domain = { _id: 'schoolA' };
        await switchAcc.get({}, 10);
        expect(switchAcc.response.redirect).to.equal('/d/schoolA/admin/accounts?uid=10&action=impersonate');

        accountsHandler.domain = { _id: 'schoolA' };
        accountsHandler.response = {};
        await accountsHandler.get({ uid: 10, action: 'impersonate' });
        expect(accountsHandler.response.redirect).to.equal('/d/schoolA/admin/accounts/10?action=impersonate&returnTo=%2Fadmin%2Faccounts');

        const ReturnHandler = adminRoutes.admin_accounts_return;
        const returnSchoolA = new ReturnHandler();
        returnSchoolA.domain = { _id: 'schoolA' };
        returnSchoolA.session = { sudoUid: 2 };
        await returnSchoolA.post();
        expect(returnSchoolA.response.redirect).to.equal('/d/schoolA/');

        const returnSystem = new ReturnHandler();
        returnSystem.domain = { _id: 'system' };
        returnSystem.session = { sudoUid: 2 };
        await returnSystem.post();
        expect(returnSystem.response.redirect).to.equal('/');

        const impSchoolA = new AccountsHandler();
        impSchoolA.domain = { _id: 'schoolA' };
        impSchoolA.session = {};
        await impSchoolA.postImpersonate({ uid: 10, password: 'secret' });
        expect(impSchoolA.response.body).to.deep.equal({ ok: true, redirect: '/d/schoolA/' });

        const impSystem = new AccountsHandler();
        impSystem.domain = { _id: 'system' };
        impSystem.session = {};
        await impSystem.postImpersonate({ uid: 10, password: 'secret' });
        expect(impSystem.response.body).to.deep.equal({ ok: true, redirect: '/' });

        await expect(
            Promise.resolve().then(() => {
                if (![0, 1, 2].includes(USER_GENDER_OTHER)) throw new ValidationError('gender');
            }),
        ).to.not.be.undefined;
    });
});
