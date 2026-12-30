import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV, STATUS } from '@hydrooj/common';
import frameworkBaseLayer from '@hydrooj/framework/base';

const Module = require('module');

(global as any).Hydro ||= {
    model: {},
    script: {},
    locales: {},
    ui: {},
    error: {},
    module: { hash: {} },
};

function loadIsolated<T>(
    targetPath: string,
    stubs: Record<string, any>,
    options: { clearPaths?: string[] } = {},
): T {
    const resolvedTarget = require.resolve(targetPath);
    const resolvedStubs = new Map<string, any>();
    for (const [key, value] of Object.entries(stubs)) {
        resolvedStubs.set(key, value);
    }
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

describe('Wave 0 OJ auth & plugin security fixes', () => {
    describe('1. HomeSettingsHandler.post category isolation & booleanKeys whitelist', () => {
        function setupHomeSettings() {
            const userWrites: Array<{ uid: number; set: Record<string, any> }> = [];
            const domainUserWrites: Array<{ domainId: string; uid: number; set: Record<string, any> }> = [];

            const FLAG_HIDDEN = 1;
            const FLAG_DISABLED = 2;
            const FLAG_SECRET = 4;

            const preferenceSettings = [
                { key: 'viewLang', type: 'select', flag: 0, family: 'setting_display' },
                { key: 'rounded', type: 'boolean', flag: 0, family: 'setting_display' },
                { key: 'hiddenPrefBool', type: 'boolean', flag: FLAG_HIDDEN, family: 'setting_display' },
            ];
            const accountSettings = [
                { key: 'bio', type: 'markdown', flag: 0, family: 'setting_info' },
                { key: 'school', type: 'text', flag: FLAG_HIDDEN | FLAG_DISABLED, family: 'setting_info' },
                { key: 'contestMode', type: 'boolean', flag: FLAG_DISABLED, family: 'setting_info' },
                { key: 'secretBool', type: 'boolean', flag: FLAG_SECRET, family: 'setting_info' },
            ];
            const domainUserSettings = [
                { key: 'displayName', type: 'text', flag: 32, family: 'setting_info' },
                { key: 'join', type: 'number', flag: FLAG_DISABLED | FLAG_HIDDEN, family: 'setting_storage' },
            ];

            class FakeHandler {
                user: any = { _id: 42 };
                domain: any = { _id: 'schoolA' };
                session: any = { viewLang: 'en' };
                response: any = { body: {} };
                backCalled = false;
                back() {
                    this.backCalled = true;
                }
            }

            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const mod = loadIsolated<typeof import('../src/handler/home')>('../src/handler/home.ts', {
                '../model/setting': {
                    FLAG_HIDDEN,
                    FLAG_DISABLED,
                    FLAG_SECRET,
                    PREFERENCE_SETTINGS: preferenceSettings,
                    ACCOUNT_SETTINGS: accountSettings,
                    DOMAIN_USER_SETTINGS: domainUserSettings,
                    DOMAIN_USER_SETTINGS_BY_KEY: Object.fromEntries(domainUserSettings.map((s) => [s.key, s])),
                    SETTINGS_BY_KEY: Object.fromEntries([...preferenceSettings, ...accountSettings].map((s) => [s.key, s])),
                },
                '../model/user': {
                    __esModule: true,
                    default: {
                        setById: async (uid: number, set: Record<string, any>) => {
                            userWrites.push({ uid, set });
                        },
                    },
                },
                '../model/domain': {
                    __esModule: true,
                    default: {
                        setUserInDomain: async (domainId: string, uid: number, set: Record<string, any>) => {
                            domainUserWrites.push({ domainId, uid, set });
                        },
                    },
                },
                '../service/server': {
                    Handler: FakeHandler,
                    param: noopDec,
                    query: noopDec,
                    requireSudo: (_t: any, _k: any, d: any) => d,
                    Types: {
                        String: [String, () => true],
                        Username: [String, () => true],
                        Password: [String, () => true],
                        Email: [String, () => true],
                        DomainId: [String, () => true],
                        Boolean: [Boolean, () => true],
                        Title: [String, () => true],
                        Content: [String, () => true],
                        ShortString: [String, () => true],
                        Int: [Number, () => true],
                        ObjectId: [(v: any) => v, () => true],
                        Range: () => [String, () => true],
                        ArrayOf: () => [(v: any) => v, () => true],
                    },
                },
                './contest': { canBrowseAssignRestrictedContests: () => false },
                '../model/blacklist': { __esModule: true, default: {} },
                '../model/contest': {},
                '../model/contextual-completion': { contextualCompletionService: {} },
                '../model/discussion': {},
                '../model/homework-access': {},
                '../model/message': { __esModule: true, default: {} },
                '../model/oplog': {},
                '../model/problem': { __esModule: true, default: {} },
                '../model/problem-set-access': { problemSetAccessService: {} },
                '../model/practice-integrity': { practiceIntegrityService: {} },
                '../model/storage': { __esModule: true, default: {} },
                '../model/system': { __esModule: true, default: { get: () => '' } },
                '../model/token': { __esModule: true, default: {} },
                '../model/training': {},
                '../lib/mail': {},
                '../lib/avatar': { __esModule: true, default: () => '', validate: () => true },
                '../lib/verifyTFA': { verifyTFA: () => true },
                '../lib/container-visibility': {},
                '../lib/exam-paper': {},
                '../lib/sudo-auth': {},
                '../lib/user-rename': {},
                '../lib/training-kind': {},
            });
            return { HomeSettingsHandler: mod.HomeSettingsHandler, userWrites, domainUserWrites };
        }

        it('rejects invalid category and blocks arbitrary booleanKeys injection', async () => {
            const { HomeSettingsHandler, userWrites, domainUserWrites } = setupHomeSettings();
            const HomeSettingsCtor = HomeSettingsHandler as any;
            const h1 = new HomeSettingsCtor();
            await expectReject(h1.post({ category: 'evil' }), (err) => {
                expect(err.name).to.equal('NotFoundError');
            });

            // account category: cannot write preference key `rounded`, nor forbidden booleanKeys
            const h2 = new HomeSettingsCtor();
            await h2.post({
                category: 'account',
                bio: 'hello',
                rounded: 'on',
                school: 'FORGED',
                booleanKeys: {
                    tfa: '1',
                    role: '1',
                    externalRating: '1',
                    externalRatingLastAttemptAt: '1',
                    contestMode: '1',
                    secretBool: '1',
                    rounded: '1',
                    bio: '1',
                },
            });
            expect(userWrites).to.deep.equal([{ uid: 42, set: { bio: 'hello' } }]);

            // preference category: allows legitimate booleanKeys `rounded`, rejects hidden/non-boolean/unknown
            const h3 = new HomeSettingsCtor();
            await h3.post({
                category: 'preference',
                booleanKeys: {
                    rounded: '1',
                    hiddenPrefBool: '1',
                    tfa: '1',
                    viewLang: '1',
                },
            });
            expect(userWrites[1]).to.deep.equal({ uid: 42, set: { rounded: false } });

            // domain category: uses authoritative this.domain._id and rejects forged args.domainId & arbitrary booleanKeys
            const h4 = new HomeSettingsCtor();
            await h4.post({
                category: 'domain',
                domainId: 'victimDomain',
                displayName: 'Student A',
                booleanKeys: { role: '1', join: '1', displayName: '1' },
            });
            expect(domainUserWrites).to.deep.equal([{ domainId: 'schoolA', uid: 42, set: { displayName: 'Student A' } }]);
        });
    });

    describe('2. krypton-external-rating unconditional HomeSettings#post stripping', () => {
        it('strips managed external rating fields and booleanKeys regardless of category or handle presence', async () => {
            const hooks = new Map<string, (h: any) => Promise<void>>();
            let saveCalls = 0;
            const mod = loadIsolated<any>(
                '../../krypton-external-rating/src/handler.ts',
                {
                    hydrooj: {
                        ForbiddenError: class ForbiddenError extends Error {},
                        Handler: class {},
                        OplogModel: { log: async () => undefined },
                        param: () => (_t: any, _k: any, d: any) => d,
                        PRIV,
                        Types: { Int: [Number, () => true] },
                        UserModel: {},
                        ValidationError: class ValidationError extends Error {},
                        LocalizedErrorText: class LocalizedErrorText {},
                        localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    },
                    './model': {
                        EXTERNAL_RATING_LAST_ATTEMPT_KEY: 'externalRatingLastAttemptAt',
                        ExternalRatingUnboundError: class ExternalRatingUnboundError extends Error {},
                        canEditOthersExternalRating: () => false,
                        loadState: async () => ({}),
                        refreshRatings: async () => ({}),
                        saveHandlesAndFlags: async () => {
                            saveCalls += 1;
                            return {};
                        },
                    },
                    './fetch': {
                        assertManualRefreshAllowed: () => undefined,
                        ExternalRatingRefreshRateLimitError: class extends Error {},
                        MANUAL_REFRESH_MIN_INTERVAL_MS: 60_000,
                    },
                    './history': { listHistory: async () => [] },
                },
            );

            mod.applyHandlers({
                Route() {},
                inject() {},
                on(event: string, fn: any) {
                    hooks.set(event, fn);
                },
            } as any);

            const beforePost = hooks.get('handler/before/HomeSettings#post')!;
            expect(beforePost).to.be.a('function');

            // Case A: category !== 'account' still strips managed fields & booleanKeys
            const prefHandler: any = {
                user: { _id: 42, hasPriv: () => true, hasPerm: () => false },
                domain: { _id: 'system' },
                args: {
                    category: 'preference',
                    externalRating: { forged: true },
                    externalRatingLastAttemptAt: new Date(),
                    codeforcesHandle: 'tourist',
                    booleanKeys: {
                        externalRating: 'on',
                        externalRatingLastAttemptAt: 'on',
                        codeforcesRatingPublic: 'on',
                        rounded: 'on',
                    },
                },
                request: {
                    body: {
                        externalRating: { forged: true },
                        booleanKeys: { externalRating: 'on', rounded: 'on' },
                    },
                },
            };
            await beforePost(prefHandler);
            expect(saveCalls).to.equal(0);
            expect(prefHandler.args.externalRating).to.equal(undefined);
            expect(prefHandler.args.externalRatingLastAttemptAt).to.equal(undefined);
            expect(prefHandler.args.codeforcesHandle).to.equal(undefined);
            expect(prefHandler.args.booleanKeys).to.deep.equal({ rounded: 'on' });
            expect(prefHandler.request.body.externalRating).to.equal(undefined);
            expect(prefHandler.request.body.booleanKeys).to.deep.equal({ rounded: 'on' });

            // Case B: category === 'account' without handle/publicShow still strips booleanKeys injection
            const acctHandler: any = {
                user: { _id: 42, hasPriv: () => true, hasPerm: () => false },
                domain: { _id: 'system' },
                args: {
                    category: 'account',
                    bio: 'ok',
                    externalRating: 'forged',
                    'externalRating.codeforces': 'forged',
                    booleanKeys: {
                        externalRating: 'on',
                        externalRatingLastAttemptAt: 'on',
                    },
                },
                request: { body: { externalRatingLastAttemptAt: 'forged' } },
            };
            await beforePost(acctHandler);
            expect(saveCalls).to.equal(0);
            expect(acctHandler.args.bio).to.equal('ok');
            expect(acctHandler.args.externalRating).to.equal(undefined);
            expect(acctHandler.args['externalRating.codeforces']).to.equal(undefined);
            expect(acctHandler.args.booleanKeys).to.deep.equal({});
            expect(acctHandler.request.body.externalRatingLastAttemptAt).to.equal(undefined);
        });
    });

    describe('3. DomainEditHandler & DomainJoinHandler hardening', () => {
        function setupDomainHandlers() {
            const edits: Array<{ domainId: string; set: Record<string, any> }> = [];
            const FLAG_HIDDEN = 1;
            const FLAG_DISABLED = 2;
            const FLAG_SECRET = 4;

            const domainSettings = [
                { key: 'name', type: 'text', flag: 0 },
                { key: 'allowPublic', type: 'boolean', flag: 0 },
                { key: 'host', type: 'text', flag: FLAG_HIDDEN | FLAG_DISABLED },
                { key: 'hiddenFlag', type: 'text', flag: FLAG_HIDDEN },
                { key: 'hiddenBool', type: 'boolean', flag: FLAG_HIDDEN },
                { key: 'secretKey', type: 'text', flag: FLAG_SECRET },
            ];

            class FakeHandler {
                user: any = { _id: 10, hasPriv: () => false, hasPerm: () => true };
                domain: any = { _id: 'realDomain' };
                response: any = { body: {} };
                url(name: string) {
                    return `/${name}`;
                }
            }
            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const mod = loadIsolated<typeof import('../src/handler/domain')>('../src/handler/domain.ts', {
                '../model/setting': {
                    FLAG_HIDDEN,
                    FLAG_DISABLED,
                    FLAG_SECRET,
                    DOMAIN_SETTINGS: domainSettings,
                    DOMAIN_SETTINGS_BY_KEY: Object.fromEntries(domainSettings.map((s) => [s.key, s])),
                },
                '../model/domain': {
                    __esModule: true,
                    default: {
                        JOIN_METHOD_CODE: 2,
                        JOIN_METHOD_NONE: 0,
                        JOIN_METHOD_ALL: 1,
                        edit: async (domainId: string, set: Record<string, any>) => {
                            edits.push({ domainId, set });
                        },
                        setUserInDomain: async () => undefined,
                        get: async (id: string) => ({
                            _id: id,
                            name: 'Test Domain',
                            owner: 2,
                            avatar: '',
                            showBulletin: false,
                            bulletin: '',
                        }),
                    },
                },
                '../model/user': {
                    __esModule: true,
                    default: { getById: async () => ({ _id: 2, uname: 'owner' }) },
                },
                '../model/discussion': {},
                '../model/message': { __esModule: true, default: {} },
                '../model/oplog': { log: async () => undefined },
                '../model/system': { __esModule: true, default: { get: () => '' } },
                '../service/server': {
                    Handler: FakeHandler,
                    param: noopDec,
                    post: noopDec,
                    requireSudo: (_t: any, _k: any, d: any) => d,
                    Query: () => ({}),
                    Mutation: () => ({}),
                    Types: {
                        DomainId: [String, () => true],
                        Content: [String, () => true],
                        Role: [String, () => true],
                        Name: [String, () => true],
                        Int: [Number, () => true],
                        Boolean: [Boolean, () => true],
                        NumericArray: [(v: any) => v, () => true],
                        String: [String, () => true],
                        Range: () => [String, () => true],
                    },
                },
            });
            return { DomainEditHandler: mod.DomainEditHandler, DomainJoinHandler: mod.DomainJoinHandler, edits };
        }

        it('enforces setting flags/privs, booleanKeys whitelist, and uses this.domain._id', async () => {
            const { DomainEditHandler, edits } = setupDomainHandlers();
            const DomainEditCtor = DomainEditHandler as any;
            const domainAdmin = new DomainEditCtor();
            await domainAdmin.post({
                domainId: 'forgedOtherDomain',
                name: 'Updated Name',
                host: ['evil.example'],
                hiddenFlag: 'nope',
                secretKey: 'nope',
                booleanKeys: {
                    allowPublic: '1',
                    hiddenBool: '1',
                    owner: '1',
                    roles: '1',
                    name: '1',
                },
            });
            expect(edits).to.deep.equal([
                {
                    domainId: 'realDomain',
                    set: { name: 'Updated Name', allowPublic: false },
                },
            ]);

            // System admin may edit FLAG_HIDDEN-only settings, still cannot edit FLAG_DISABLED (host) or FLAG_SECRET
            const sysAdmin = new DomainEditCtor();
            sysAdmin.user = { _id: 2, hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM, hasPerm: () => true };
            await sysAdmin.post({
                domainId: 'forgedOtherDomain',
                host: ['still-disabled.example'],
                hiddenFlag: 'allowed',
                secretKey: 'still-secret',
                booleanKeys: { hiddenBool: '1', owner: '1' },
            });
            expect(edits[1]).to.deep.equal([
                {
                    domainId: 'realDomain',
                    set: { hiddenFlag: 'allowed', hiddenBool: false },
                },
            ][0]);
        });

        it('strips plaintext invitation code from DomainJoinHandler.get response while keeping UI fields', async () => {
            const { DomainJoinHandler } = setupDomainHandlers();
            const DomainJoinCtor = DomainJoinHandler as any;
            const h = new DomainJoinCtor();
            const expire = new Date('2027-01-01T00:00:00Z');
            h.joinSettings = { method: 2, role: 'default', group: 'g1', expire, code: 'TOP-SECRET-CODE' };
            await h.get({ domainId: 'realDomain' }, '', 'realDomain', '');
            expect(h.response.body.joinSettings).to.deep.equal({
                method: 2,
                role: 'default',
                group: 'g1',
                expire,
            });
            expect(Object.hasOwn(h.response.body.joinSettings, 'code')).to.equal(false);
            // Instance property remains intact
            expect(h.joinSettings.code).to.equal('TOP-SECRET-CODE');
        });

        it('sanitizes redirect targets in DomainJoinHandler.get and post against off-site open redirects', async () => {
            const { DomainJoinHandler } = setupDomainHandlers();
            const DomainJoinCtor = DomainJoinHandler as any;
            for (const badRedirect of ['https://evil.example/phish', '//evil.example', '/\\evil.example']) {
                const gh = new DomainJoinCtor();
                gh.joinSettings = { method: 1, role: 'default' };
                await gh.get({ domainId: 'realDomain' }, '', 'realDomain', badRedirect);
                expect(gh.response.body.redirect).to.equal('');

                const ph = new DomainJoinCtor();
                ph.joinSettings = { method: 1, role: 'default' };
                await ph.post({ domainId: 'realDomain' }, '', 'realDomain', badRedirect);
                expect(ph.response.redirect).to.equal('/homepage');
            }

            const okGet = new DomainJoinCtor();
            okGet.joinSettings = { method: 1, role: 'default' };
            await okGet.get({ domainId: 'realDomain' }, '', 'realDomain', '/p/1001?tab=1');
            expect(okGet.response.body.redirect).to.equal('/p/1001?tab=1');

            const okPost = new DomainJoinCtor();
            okPost.joinSettings = { method: 1, role: 'default' };
            await okPost.post({ domainId: 'realDomain' }, '', 'realDomain', '/p/1001?tab=1');
            expect(okPost.response.redirect).to.equal('/p/1001?tab=1');
        });
    });

    describe('4. DomainModel.setUserRole array branch writes before cache invalidation', () => {
        it('does not invalidate cache when bulkWrite fails and invalidates only after bulkWrite succeeds', async () => {
            const order: string[] = [];
            let shouldFailBulk = true;
            const mod = loadIsolated<typeof import('../src/model/domain')>('../src/model/domain.ts', {
                '../service/db': {
                    __esModule: true,
                    default: {
                        collection(name: string) {
                            if (name === 'domain.user') {
                                return {
                                    async bulkWrite() {
                                        order.push('bulkWrite');
                                        if (shouldFailBulk) throw new Error('bulk failed');
                                        return { acknowledged: true };
                                    },
                                };
                            }
                            return {};
                        },
                    },
                },
                '../service/bus': {
                    __esModule: true,
                    default: { parallel: async () => undefined, broadcast: () => undefined },
                    parallelAllSettled: async () => undefined,
                },
                './user': {
                    __esModule: true,
                    default: {
                        getMulti: () => ({
                            project: () => ({
                                toArray: async () => [
                                    { _id: 11, uname: 'u11', mail: 'u11@test' },
                                    { _id: 12, uname: 'u12', mail: 'u12@test' },
                                ],
                            }),
                        }),
                    },
                    deleteUserCache: (target: any) => {
                        order.push(`deleteUserCache:${Array.isArray(target) ? target.length : 'single'}`);
                    },
                },
            });

            await expectReject(mod.default.setUserRole('d1', [11, 12], 'default'), (err) => {
                expect(err.message).to.equal('bulk failed');
            });
            expect(order).to.deep.equal(['bulkWrite']);

            order.length = 0;
            shouldFailBulk = false;
            await mod.default.setUserRole('d1', [11, 12], 'default');
            expect(order).to.deep.equal(['bulkWrite', 'deleteUserCache:2']);
        });
    });

    describe('5. resolveAuthToken, contestops & ScoresApiBase domain & principal isolation', () => {
        it('rejects cross-domain tokens and replaces handler.user for uid=null service tokens', async () => {
            const { createHash } = require('node:crypto');
            const tokenSecret = 'kat_test_service_token_secret';
            const tokenHash = createHash('sha256').update(tokenSecret, 'utf8').digest('hex');
            const storedDoc: any = {
                _id: new ObjectId(),
                hash: tokenHash,
                display: 'kat_test_ser…',
                domainId: 'schoolA',
                uid: null,
                channels: ['contest'],
                scopeMask: null,
                scopeFilters: {},
                revoked: false,
                expiresAt: null,
            };

            class FakeUser {
                _id: number;
                uname: string;
                priv: number;
                perm: bigint;
                scope: bigint;
                role: string;
                constructor(udoc: any, dudoc: any, scope = PERM.PERM_ALL) {
                    this._id = udoc._id;
                    this.uname = udoc.uname;
                    this.priv = udoc.priv;
                    this.perm = dudoc.perm ?? 0n;
                    this.scope = typeof scope === 'string' ? BigInt(scope) : scope;
                    this.role = dudoc.role || 'guest';
                }

                async init() {
                    return this;
                }

                hasPerm(...perms: bigint[]) {
                    return perms.some((p) => (this.perm & this.scope & p) === p);
                }

                hasPriv(...privs: number[]) {
                    return privs.some((p) => (this.priv & p) === p);
                }
            }

            const mod = loadIsolated<typeof import('../src/lib/auth-token')>('../src/lib/auth-token.ts', {
                '../service/db': {
                    __esModule: true,
                    default: {
                        collection: () => ({
                            findOne: async ({ hash }: any) => (hash === tokenHash ? storedDoc : null),
                            updateOne: async () => ({ matchedCount: 1 }),
                        }),
                        ensureIndexes: async () => undefined,
                    },
                },
                '../model/user': {
                    __esModule: true,
                    default: {
                        defaultUser: { _id: 0, uname: 'Unknown User', unameLower: 'unknown user', mail: '', mailLower: '', priv: 0 },
                        getById: async () => null,
                    },
                    User: FakeUser,
                },
            });

            // Cross-domain mismatch -> AuthTokenRejectedError
            const wrongDomainHandler: any = {
                request: { headers: { 'x-service-token': tokenSecret } },
                domain: { _id: 'system' },
                user: { _id: 2, uname: 'root', hasPerm: () => true, hasPriv: () => true },
            };
            await expectReject(mod.resolveAuthToken(wrongDomainHandler), (err) => {
                expect(err.name).to.equal('AuthTokenRejectedError');
            });

            // Matching domain with uid=null -> replaces ambient root sid-cookie user with zero-privilege service principal
            const serviceHandler: any = {
                request: { headers: { 'x-service-token': tokenSecret } },
                domain: { _id: 'schoolA' },
                user: { _id: 2, uname: 'root', hasPerm: () => true, hasPriv: () => true },
            };
            await mod.resolveAuthToken(serviceHandler);
            expect(serviceHandler.user._id).to.equal(0);
            expect(serviceHandler.user.uname).to.equal('service:kat_test_ser…');
            expect(serviceHandler.user.hasPerm(PERM.PERM_EDIT_CONTEST)).to.equal(false);
            expect(serviceHandler.user.hasPriv(PRIV.PRIV_USER_PROFILE)).to.equal(false);
        });

        it('contestops uses handler.domain._id, preserves vigilEnabled/entryMode on individual clone, and guards null endAt', async () => {
            const addedContests: any[] = [];
            const listedDomains: string[] = [];
            const editedLocks: any[] = [];
            const srcTid = new ObjectId();
            const newTid = new ObjectId();
            const mockContest: any = {
                docId: srcTid,
                title: 'Individual Exam',
                content: 'rules',
                rule: 'acm',
                pids: [101],
                vigilEnabled: true,
                entryMode: 'client_required',
                // participationMode deliberately omitted (individual contest)
                endAt: null,
            };

            class FakeHandler {
                user: any = { _id: 5, uname: 'teacher', hasPerm: () => true, hasPriv: () => false };
                domain: any = { _id: 'schoolB' };
                response: any = { status: 200, body: {} };
                checkPerm() {}
            }
            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const mod = loadIsolated<typeof import('../src/handler/contestops')>('../src/handler/contestops.ts', {
                hydrooj: {
                    Handler: FakeHandler,
                    OplogModel: { log: async () => undefined },
                    param: noopDec,
                    Types: { ObjectId: [(v: any) => v, () => true], Title: [String, () => true], Int: [Number, () => true] },
                },
                '../lib/auth-token': { requireAuthToken: async () => ({ doc: { domainId: 'schoolB' } }) },
                '../model/contest': {
                    getMulti: (domainId: string) => {
                        listedDomains.push(domainId);
                        return { limit: () => ({ toArray: async () => [] }) };
                    },
                    get: async (domainId: string) => ({ ...mockContest, domainId }),
                    getParticipationMode: (t: any) => (t.participationMode === 'team' ? 'team' : 'individual'),
                    add: async (...args: any[]) => {
                        addedContests.push(args);
                        return newTid;
                    },
                    edit: async (domainId: string, tid: ObjectId, patch: any) => {
                        editedLocks.push({ domainId, tid, patch });
                    },
                    recalcStatus: async () => undefined,
                    unlockScoreboard: async () => undefined,
                },
            });

            const ContestListCtor = mod.ContestListHandler as any;
            const ContestCloneCtor = mod.ContestCloneHandler as any;
            const ContestLockCtor = mod.ContestLockHandler as any;

            const listHandler = new ContestListCtor();
            await listHandler.get();
            expect(listedDomains).to.deep.equal(['schoolB']);
            expect(listHandler.response.body.domainId).to.equal('schoolB');

            const cloneHandler = new ContestCloneCtor();
            await cloneHandler.post({}, srcTid, 'Cloned Exam', 1_700_000_000_000, 1_700_003_600_000);
            expect(addedContests).to.have.length(1);
            expect(addedContests[0][0]).to.equal('schoolB');
            expect(addedContests[0][9]).to.deep.equal({
                vigilEnabled: true,
                entryMode: 'client_required',
            });

            // Null endAt with lockMinutes > 0 fails cleanly with 400 instead of throwing TypeError
            const lockHandler = new ContestLockCtor();
            await lockHandler.post({}, srcTid, 30);
            expect(lockHandler.response.status).to.equal(400);
            expect(lockHandler.response.body).to.deep.equal({ error: 'missing_end_at' });
            expect(editedLocks).to.have.length(0);

            // lockMinutes === 0 still clears lock even when endAt is null
            const clearLockHandler = new ContestLockCtor();
            await clearLockHandler.post({}, srcTid, 0);
            expect(clearLockHandler.response.body).to.deep.equal({ ok: true });
            expect(editedLocks[0].patch).to.deep.equal({ lockAt: null, unlocked: false });
        });

        it('ScoresApiBase.prepare validates token domainId against this.domain._id and ignores spoofed args.domainId', async () => {
            const routes: Record<string, new () => any> = {};
            const queriedFilters: any[] = [];
            let tokenReturn: any = { doc: { uid: 7, domainId: 'schoolA' }, scopeFilters: { years: [2026] } };

            class FakeForbiddenError extends Error {
                constructor(msg?: any) {
                    super(String(msg || 'forbidden'));
                    this.name = 'ForbiddenError';
                }
            }
            class FakeHandler {
                user: any = { _id: 7, uname: 'scorer' };
                domain: any = { _id: 'schoolA' };
                response: any = { body: {} };
            }
            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const mod = loadIsolated<any>('../../krypton-tasks/src/handler.ts', {
                hydrooj: {
                    localizeError: (e: any) => e,
                    localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    ForbiddenError: FakeForbiddenError,
                    Handler: FakeHandler,
                    NotFoundError: class extends Error {},
                    ObjectId,
                    OplogModel: { log: async () => undefined },
                    param: noopDec,
                    PRIV,
                    ProblemModel: {},
                    requireAuthToken: async () => tokenReturn,
                    Types: {
                        ObjectId: [(v: any) => v, () => true],
                        String: [String, () => true],
                        Int: [Number, () => true],
                        Float: [Number, () => true],
                        Boolean: [Boolean, () => true],
                        PositiveInt: [Number, () => true],
                        Title: [String, () => true],
                        Content: [String, () => true],
                    },
                    UserModel: {},
                    ValidationError: class extends Error {},
                    DocumentModel: {},
                    assertGroupsAttachable: async () => undefined,
                    describeGroupRefs: async () => [],
                    listAttachableGroups: async () => [],
                    parseGroupIdList: () => [],
                },
                '@hydrooj/krypton-userbind': {
                    userBindModel: { getStudentsByIds: async () => ({}) },
                },
                './db': {
                    assignmentsColl: {},
                    caccScoreColl: {},
                    cspScoreColl: {},
                    gpltScoreColl: {
                        find: (filter: any) => {
                            queriedFilters.push(filter);
                            return { sort: () => ({ limit: () => ({ toArray: async () => [] }) }) };
                        },
                    },
                    patScoreColl: {},
                    tasksColl: {},
                },
                './model': { taskModel: {}, TaskAssignmentTransitionError: class extends Error {} },
                './presets': {
                    createTaskBatchCache: () => ({}),
                    isLivePreset: () => false,
                    listTagAcCountOptions: async () => [],
                    presetSummaries: () => [],
                    validateTagAcCountGraph: async () => undefined,
                },
                './stats-export': { buildTaskStatsCsv: () => '', defaultTaskGroupName: () => '' },
                './auth': { canCreateTask: () => false, canManageAllTasks: () => false, canModifyTask: () => false },
                './cacc': {},
                './types': { emptyTaskGraph: () => ({ nodes: [], edges: [] }) },
            });

            mod.applyHandlers({
                Route(name: string, _path: string, ctor: any) {
                    routes[name] = ctor;
                },
            } as any);

            // Domain mismatch fails closed
            tokenReturn = { doc: { uid: 7, domainId: 'otherDomain' }, scopeFilters: {} };
            const GpltScoresHandler = routes.scores_api_gplt;
            const bad = new GpltScoresHandler();
            await expectReject(bad.prepare(), (err) => {
                expect(err.name).to.equal('ForbiddenError');
            });

            // Matching domain ignores spoofed args.domainId
            tokenReturn = { doc: { uid: 7, domainId: 'schoolA' }, scopeFilters: { years: [2026] } };
            const good = new GpltScoresHandler();
            await good.prepare();
            await good.get({ domainId: 'spoofedDomain' }, 2026, '');
            expect(queriedFilters[0].domainId).to.equal('schoolA');
            expect(good.response.body.domainId).to.equal('schoolA');
        });
    });

    describe('6. UserModel.getListForRender privacy boundary', () => {
        it('decouples displayName from showPrivateInfo and never leaks phone/mail/studentId/school', async () => {
            const userProjections: any[] = [];
            const domainProjections: any[] = [];
            const makeCursor = (rows: any[], sink: any[]) => {
                const cursor: any = {
                    project(proj: any) {
                        sink.push(proj);
                        return cursor;
                    },
                    async toArray() {
                        return rows.map((r) => ({ ...r }));
                    },
                };
                return cursor;
            };

            const mod = loadIsolated<typeof import('../src/model/user')>('../src/model/user.ts', {
                '../service/db': {
                    __esModule: true,
                    default: {
                        collection(name: string) {
                            if (name === 'user') {
                                return {
                                    find: () =>
                                        makeCursor(
                                            [
                                                {
                                                    _id: 5,
                                                    uname: 'alice',
                                                    mail: 'alice@secret.edu',
                                                    phone: '13800138000',
                                                    studentId: '20260001',
                                                    school: 'CAUC',
                                                    avatar: 'url:/a.png',
                                                },
                                            ],
                                            userProjections,
                                        ),
                                };
                            }
                            return { find: () => makeCursor([], []) };
                        },
                    },
                },
                './domain': {
                    __esModule: true,
                    default: {
                        getDomainUserMulti: () =>
                            makeCursor(
                                [{ _id: new ObjectId(), uid: 5, displayName: 'Alice Nick', school: 'LEAK', studentId: 'LEAK', phone: 'LEAK' }],
                                domainProjections,
                            ),
                    },
                },
                '../service/bus': { __esModule: true, default: { on() {}, parallel: async () => undefined } },
                './system': { __esModule: true, default: { get: () => 0 } },
                './setting': { SETTINGS_BY_KEY: {}, DOMAIN_USER_SETTINGS_BY_KEY: {}, FLAG_PUBLIC: 16, FLAG_PRIVATE: 32 },
                './token': { __esModule: true, default: {} },
            });

            const UserModel = mod.default;
            UserModel.getById = (async () => ({
                getFields: (mode: string) =>
                    mode === 'private'
                        ? ['_id', 'uname', 'mail', 'avatar', 'phone', 'studentId', 'school', 'displayName']
                        : ['_id', 'uname', 'mail', 'avatar'],
            })) as any;

            // Public render requesting displayName only
            const res = await UserModel.getListForRender('system', [5], ['displayName']);
            expect(userProjections[0]).to.not.have.property('phone');
            expect(userProjections[0]).to.not.have.property('mail');
            expect(userProjections[0]).to.not.have.property('studentId');
            expect(userProjections[0]).to.not.have.property('school');
            expect(domainProjections[0]).to.deep.equal({ uid: true, displayName: true });
            expect(res[5].displayName).to.equal('Alice Nick');
            expect((res[5] as any).phone).to.equal(undefined);
            expect(res[5].mail).to.equal(undefined);
            expect(res[5].studentId).to.equal(undefined);
            expect(res[5].school).to.equal(undefined);

            // Private render still gets private info
            userProjections.length = 0;
            domainProjections.length = 0;
            const privRes = await UserModel.getListForRender('system', [5], true);
            expect(privRes[5].mail).to.equal('alice@secret.edu');
            expect((privRes[5] as any).phone).to.equal('LEAK');
            expect(privRes[5].displayName).to.equal('Alice Nick');
            expect(privRes[5].school).to.equal('LEAK');
            expect(privRes[5].studentId).to.equal('LEAK');
        });
    });

    describe('7. krypton-tasks FORMAL_RECORD_FILTER & student postRecheck force=false', () => {
        it('applies FORMAL_RECORD_FILTER across all RecordModel.coll presets', async () => {
            const PRETEST = new ObjectId('000000000000000000000000');
            const GENERATE = new ObjectId('000000000000000000000001');
            const VERIFY = new ObjectId('000000000000000000000002');
            const queries: Array<{ op: string; filter: any }> = [];

            const mod = loadIsolated<any>('../../krypton-tasks/src/presets.ts', {
                hydrooj: {
                    ContestModel: { RULES: {} },
                    ContestNotFoundError: class extends Error {},
                    DocumentModel: {
                        TYPE_CONTEST: 30,
                        TYPE_PROBLEM: 10,
                        TYPE_TRAINING: 40,
                        coll: { distinct: async () => [101] },
                        collStatus: { findOne: async () => ({ attend: 1 }) },
                    },
                    listCanonicalProblemTagOptions: async () => [],
                    localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    ObjectId,
                    RecordModel: {
                        RECORD_PRETEST: PRETEST,
                        RECORD_GENERATE: GENERATE,
                        RECORD_VERIFY: VERIFY,
                        coll: {
                            distinct: async (_f: string, filter: any) => {
                                queries.push({ op: 'distinct', filter });
                                return [];
                            },
                            countDocuments: async (filter: any) => {
                                queries.push({ op: 'countDocuments', filter });
                                return 0;
                            },
                            findOne: async (filter: any) => {
                                queries.push({ op: 'findOne', filter });
                                return null;
                            },
                            find: (filter: any) => {
                                queries.push({ op: 'find', filter });
                                return {
                                    sort: () => ({ limit: () => ({ project: () => ({ toArray: async () => [] }) }) }),
                                    project: () => ({ toArray: async () => [] }),
                                };
                            },
                        },
                    },
                    STATUS,
                    ValidationError: class extends Error {},
                },
                '@hydrooj/krypton-userbind': { userBindModel: {} },
                './db': { caccScoreColl: {}, cspScoreColl: {}, gpltScoreColl: {}, patScoreColl: {}, stayEventsColl: {} },
            });

            const ctx = { domainId: 'system', userId: 7 };
            await mod.taskPointPresets.ac_count.checker(ctx, { count: 1 });
            await mod.taskPointPresets.tag_ac_count.checker(ctx, { tag: 'DP', count: 1 });
            await mod.taskPointPresets.submit_count.checker(ctx, { count: 1 });
            await mod.taskPointPresets.continuous_checkin.checker(ctx, { days: 1 });
            await mod.taskPointPresets.total_score.checker(ctx, { score: 100 });

            expect(queries).to.have.length(5);
            for (const q of queries) {
                expect(q.filter.contest.$nin.map((x: ObjectId) => x.toHexString())).to.deep.equal([
                    PRETEST.toHexString(),
                    GENERATE.toHexString(),
                    VERIFY.toHexString(),
                ]);
            }
            // Non-AC presets explicitly exclude STATUS_CANCELED
            expect(queries[2].filter.status).to.deep.equal({ $ne: STATUS.STATUS_CANCELED });
            expect(queries[3].filter.status).to.deep.equal({ $ne: STATUS.STATUS_CANCELED });
            expect(queries[4].filter.status).to.deep.equal({ $ne: STATUS.STATUS_CANCELED });

            // specific_contest rejects sentinel contest ids directly
            const sentinelRes = await mod.taskPointPresets.specific_contest.checker(ctx, { contestId: PRETEST.toHexString() });
            expect(sentinelRes.completed).to.equal(false);
        });

        it('postRecheck passes force=false for students and force=true for task managers', async () => {
            const routes: Record<string, new () => any> = {};
            const checkCalls: Array<{ aid: ObjectId; opts: any }> = [];
            const aid = new ObjectId();

            class FakeHandler {
                user: any;
                response: any = {};
                checkPriv() {}
                url(name: string) {
                    return `/${name}`;
                }
            }
            const noopDec = () => (_t: any, _k: any, d: any) => d;
            const mod = loadIsolated<any>('../../krypton-tasks/src/handler.ts', {
                hydrooj: {
                    localizeError: (e: any) => e,
                    localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    ForbiddenError: class extends Error {},
                    Handler: FakeHandler,
                    NotFoundError: class extends Error {},
                    ObjectId,
                    OplogModel: { log: async () => undefined },
                    param: noopDec,
                    PRIV,
                    ProblemModel: {},
                    requireAuthToken: async () => ({}),
                    Types: {
                        ObjectId: [(v: any) => v, () => true],
                        String: [String, () => true],
                        Int: [Number, () => true],
                        Float: [Number, () => true],
                        Boolean: [Boolean, () => true],
                        PositiveInt: [Number, () => true],
                        Title: [String, () => true],
                        Content: [String, () => true],
                    },
                    UserModel: {},
                    ValidationError: class extends Error {},
                    DocumentModel: {},
                    assertGroupsAttachable: async () => undefined,
                    describeGroupRefs: async () => [],
                    listAttachableGroups: async () => [],
                    parseGroupIdList: () => [],
                },
                '@hydrooj/krypton-userbind': { userBindModel: {} },
                './db': { assignmentsColl: {}, caccScoreColl: {}, cspScoreColl: {}, gpltScoreColl: {}, patScoreColl: {}, tasksColl: {} },
                './model': {
                    taskModel: {
                        getAssignment: async () => ({ _id: aid, userId: 7 }),
                        checkTaskCompletion: async (_d: string, id: ObjectId, opts: any) => {
                            checkCalls.push({ aid: id, opts });
                        },
                    },
                    TaskAssignmentTransitionError: class extends Error {},
                },
                './presets': {
                    createTaskBatchCache: () => ({}),
                    isLivePreset: () => false,
                    listTagAcCountOptions: async () => [],
                    presetSummaries: () => [],
                    validateTagAcCountGraph: async () => undefined,
                },
                './stats-export': { buildTaskStatsCsv: () => '', defaultTaskGroupName: () => '' },
                './auth': {
                    canCreateTask: () => false,
                    canManageAllTasks: (u: any) => u.isManager === true,
                    canModifyTask: () => false,
                },
                './cacc': {},
                './types': { emptyTaskGraph: () => ({ nodes: [], edges: [] }) },
            });

            mod.applyHandlers({
                Route(name: string, _path: string, ctor: any) {
                    routes[name] = ctor;
                },
            } as any);

            const AssignmentActionHandler = routes.tasks_assignment_actions;
            const studentHandler = new AssignmentActionHandler();
            studentHandler.user = { _id: 7, isManager: false };
            await studentHandler.postRecheck({ domainId: 'system' }, aid);
            expect(checkCalls[0].opts).to.deep.equal({ force: false });

            const managerHandler = new AssignmentActionHandler();
            managerHandler.user = { _id: 2, isManager: true };
            await managerHandler.postRecheck({ domainId: 'system' }, aid);
            expect(checkCalls[1].opts).to.deep.equal({ force: true });
        });
    });

    describe('8. krypton-permits self-reopen contribution status claim capability', () => {
        it('allows manager self-reopen under capability=contributions and enforces actor===uid on completion', async () => {
            const rows: any[] = [];
            let activeClaim: any = {
                requestId: 'assign-claim',
                actor: 42,
                operation: 'contribution-assign',
                capability: 'contributions',
                state: 'active',
            };
            const contributions = loadIsolated<any>(
                '../../krypton-permits/src/contributions.ts',
                {
                    hydrooj: {
                        ObjectId,
                        ProblemContributionConflictError: class ProblemContributionConflictError extends Error {},
                    },
                    './db': {
                        contributionsColl: {
                            findOne: async (filter: any) =>
                                rows.find((r) => Object.entries(filter).every(([k, v]) => r[k] === v)) || null,
                            insertOne: async (doc: any) => {
                                rows.push({ ...doc, history: [...doc.history] });
                            },
                            findOneAndUpdate: async (filter: any, update: any) => {
                                const row = rows.find((r) => String(r._id) === String(filter._id) && r.lastRequestId === filter.lastRequestId);
                                if (!row) return null;
                                Object.assign(row, update.$set);
                                row.history.push(update.$push.history);
                                return { ...row, history: [...row.history] };
                            },
                        },
                    },
                    './repository': {
                        mongoAclRepository: {
                            getProblemWriteClaim: async () => activeClaim,
                        },
                    },
                },
            );

            await contributions.assignContribution({
                domainId: 'system',
                pid: 7,
                uid: 42,
                scope: 'data',
                actor: 42,
                requestId: 'assign-1',
                writeClaimRequestId: 'assign-claim',
            });

            // Self-complete requires scope capability ('data') and actor === uid
            activeClaim = {
                requestId: 'complete-claim',
                actor: 42,
                operation: 'contribution-status',
                capability: 'data',
                state: 'active',
            };
            const done = await contributions.setContributionStatus({
                domainId: 'system',
                pid: 7,
                uid: 42,
                scope: 'data',
                status: 'completed',
                actor: 42,
                requestId: 'complete-1',
                writeClaimRequestId: 'complete-claim',
            });
            expect(done.status).to.equal('completed');

            // Cross-user completion rejected even with contributions capability
            activeClaim = {
                requestId: 'cross-complete-claim',
                actor: 2,
                operation: 'contribution-status',
                capability: 'contributions',
                state: 'active',
            };
            await expectReject(
                contributions.setContributionStatus({
                    domainId: 'system',
                    pid: 7,
                    uid: 42,
                    scope: 'data',
                    status: 'completed',
                    actor: 2,
                    requestId: 'cross-complete-1',
                    writeClaimRequestId: 'cross-complete-claim',
                }),
                (err) => expect(err.message).to.match(/actor === uid/),
            );

            // Manager self-reopen (actor === uid, status === 'pending') succeeds under capability='contributions'
            activeClaim = {
                requestId: 'self-reopen-claim',
                actor: 42,
                operation: 'contribution-status',
                capability: 'contributions',
                state: 'active',
            };
            const reopened = await contributions.setContributionStatus({
                domainId: 'system',
                pid: 7,
                uid: 42,
                scope: 'data',
                status: 'pending',
                actor: 42,
                requestId: 'reopen-1',
                writeClaimRequestId: 'self-reopen-claim',
            });
            expect(reopened.status).to.equal('pending');
        });
    });

    describe('9. vigilguard ordinary-browser lockout produces real HTTP 302 through @hydrooj/framework base layer', () => {
        it('emits 302 redirect (never 200 OK {}) and drops session uid=0 through real framework/base.ts', async () => {
            const contestId = new ObjectId('64a000000000000000000799');
            const lockout = loadIsolated<any>(
                '../../krypton-vigilguard/src/lockout.ts',
                {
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
                                        domainId: 'system',
                                        title: 'Final Exam',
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
                        clientSessionKeyFromSession: () => '',
                        currentClientSession: async () => null,
                        hitsParticipantScope: async () => true,
                    },
                },
            );

            const baseMiddleware = frameworkBaseLayer({ error() {} }, '', '');
            const redirects: string[] = [];
            let businessLogicRan = false;
            const koaCtx: any = {
                request: {
                    method: 'GET',
                    host: 'oj.test',
                    hostname: 'oj.test',
                    ip: '127.0.0.1',
                    headers: { accept: 'text/html' },
                    body: {},
                    path: '/record',
                },
                response: { status: 404, type: '', get: () => '', remove() {} },
                params: {},
                query: {},
                cookies: {},
                path: '/record',
                originalPath: '/record',
                querystring: '',
                session: { uid: 70, scope: PERM.PERM_ALL.toString() },
                body: null,
                vary() {},
                set() {},
                redirect(url: string) {
                    redirects.push(url);
                },
            };

            await baseMiddleware(koaCtx, async () => {
                koaCtx.HydroContext.user = { _id: 70, hasPriv: () => false, hasPerm: () => false };
                koaCtx.HydroContext.domain = { _id: 'system' };
                await lockout.vigilGuardLockoutLayer(koaCtx, async () => {
                    // Simulate Hydro handleHttp creating ctx.handler and invoking handler/before-prepare
                    const handler: any = {
                        context: koaCtx,
                        session: koaCtx.session,
                        response: koaCtx.HydroContext.response,
                        request: koaCtx.HydroContext.request,
                        user: koaCtx.HydroContext.user,
                        domain: koaCtx.HydroContext.domain,
                    };
                    koaCtx.handler = handler;
                    const control = lockout.enforceBoundClientHandler(handler);
                    if (control !== 'cleanup') {
                        businessLogicRan = true;
                    }
                });
            });

            expect(businessLogicRan).to.equal(false);
            expect(koaCtx.session.uid).to.equal(0);
            expect(koaCtx.response.status).to.equal(302);
            expect(redirects).to.deep.equal([`/client-required-notice?tid=${contestId.toHexString()}`]);
        });
    });
});
