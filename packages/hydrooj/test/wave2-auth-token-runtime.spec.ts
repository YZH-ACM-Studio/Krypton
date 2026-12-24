import { expect } from 'chai';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';
import { ForbiddenError } from '@hydrooj/framework';

const Module = require('module');

(global as any).Hydro ||= {
    model: {},
    script: {},
    locales: {},
    ui: {},
    error: {},
    module: { hash: {} },
};
(global as any).Hydro.model.builtin ||= { PERM, PRIV };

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

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        const actual = doc[key];
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            if ('$ne' in expected && actual === expected.$ne) return false;
            continue;
        }
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function loadRealUserClass() {
    const mod = loadIsolated<typeof import('../src/model/user')>('../src/model/user.ts', {
        '../service/db': {
            __esModule: true,
            default: {
                collection: () => ({}),
            },
        },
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

function createAuthTokenHarness() {
    const RealUser = loadRealUserClass();
    const docs: any[] = [];
    const users = new Map<string, any>();
    let ensureIndexesCalls = 0;

    const coll = {
        async insertOne(doc: any) {
            docs.push({ ...doc });
            return { acknowledged: true, insertedId: doc._id };
        },
        async findOne(filter: Record<string, any>) {
            const found = docs.find((d) => matchesFilter(d, filter));
            return found ? { ...found } : null;
        },
        async updateOne(filter: Record<string, any>, update: { $set?: Record<string, any> }) {
            const target = docs.find((d) => matchesFilter(d, filter));
            if (!target) return { matchedCount: 0, modifiedCount: 0 };
            if (update.$set) Object.assign(target, update.$set);
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter: Record<string, any>, update: { $set?: Record<string, any> }) {
            let modifiedCount = 0;
            for (const doc of docs) {
                if (matchesFilter(doc, filter)) {
                    if (update.$set) Object.assign(doc, update.$set);
                    modifiedCount += 1;
                }
            }
            return { matchedCount: modifiedCount, modifiedCount };
        },
        find(filter: Record<string, any>, opts?: { projection?: Record<string, number> }) {
            let result = docs.filter((d) => matchesFilter(d, filter)).map((d) => {
                const copy = { ...d };
                if (opts?.projection?.hash === 0) delete copy.hash;
                return copy;
            });
            return {
                sort(spec: Record<string, number>) {
                    if (spec.createdAt === -1) {
                        result = result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
                    }
                    return this;
                },
                limit(n: number) {
                    result = result.slice(0, n);
                    return this;
                },
                async toArray() {
                    return result;
                },
            };
        },
    };

    const defaultUser = {
        _id: 0,
        uname: 'Unknown User',
        unameLower: 'unknown user',
        mail: '',
        mailLower: '',
        priv: 0,
    };

    const authTokenMod = loadIsolated<typeof import('../src/lib/auth-token')>('../src/lib/auth-token.ts', {
        '../service/db': {
            __esModule: true,
            default: {
                collection: (name: string) => {
                    if (name !== 'authtoken.tokens') throw new Error(`Unexpected collection ${name}`);
                    return coll;
                },
                ensureIndexes: async () => {
                    ensureIndexesCalls += 1;
                },
            },
        },
        '../model/user': {
            __esModule: true,
            default: {
                defaultUser,
                getById: async (domainId: string, uid: number) => users.get(`${domainId}:${uid}`) ?? null,
            },
            User: RealUser,
        },
    });

    async function registerUser(opts: {
        domainId: string;
        uid: number;
        uname: string;
        priv: number;
        perm: bigint;
        role?: string;
    }) {
        const udoc: any = {
            _id: opts.uid,
            uname: opts.uname,
            unameLower: opts.uname.toLowerCase(),
            mail: `${opts.uname}@test.local`,
            mailLower: `${opts.uname}@test.local`,
            priv: opts.priv,
        };
        const dudoc: any = {
            domainId: opts.domainId,
            uid: opts.uid,
            role: opts.role || 'default',
            perm: opts.perm,
        };
        const instance = await new RealUser(udoc, dudoc, PERM.PERM_ALL).init();
        users.set(`${opts.domainId}:${opts.uid}`, instance);
        return instance;
    }

    function makeHandler(opts: {
        token?: string | string[];
        domainId?: string;
        ambientUser?: any;
    } = {}): any {
        const headers: Record<string, any> = {};
        if (opts.token !== undefined) headers['x-service-token'] = opts.token;
        return {
            request: { headers },
            domain: { _id: opts.domainId ?? 'system' },
            user: opts.ambientUser ?? null,
        };
    }

    return {
        authTokenMod,
        RealUser,
        docs,
        registerUser,
        makeHandler,
        getEnsureIndexesCalls: () => ensureIndexesCalls,
    };
}

describe('Wave 2 TG-06: auth-token.ts runtime verification & principal isolation', () => {
    it('hashToken computes trimmed SHA-256 hex digest and issueAuthToken stores only hash', async () => {
        const { authTokenMod, docs, getEnsureIndexesCalls } = createAuthTokenHarness();
        const raw = '  kat_example_secret_12345  ';
        const expectedDigest = createHash('sha256').update('kat_example_secret_12345', 'utf8').digest('hex');

        expect(authTokenMod.hashToken(raw)).to.equal(expectedDigest);
        expect(authTokenMod.hashToken('kat_example_secret_12345')).to.equal(expectedDigest);
        expect(authTokenMod.hashToken('kat_other_secret')).to.not.equal(expectedDigest);

        const issued = await authTokenMod.issueAuthToken({
            uid: 42,
            domainId: 'schoolA',
            channels: ['contest', ' contest ', ''],
            scopeFilters: {
                years: [2025, 'bad' as any, 2026],
                schools: ['CAUC', '', 123 as any],
                scoreLevels: ['A', null as any],
            },
            label: 'desktop-tagger',
            createdBy: 2,
        });

        expect(getEnsureIndexesCalls()).to.equal(1);
        expect(issued.token.startsWith('kat_')).to.equal(true);
        expect(docs).to.have.length(1);
        expect(docs[0].hash).to.equal(authTokenMod.hashToken(issued.token));
        expect(JSON.stringify(docs[0])).to.not.include(issued.token);
        expect(docs[0].channels).to.deep.equal(['contest']);
        expect(docs[0].scopeFilters).to.deep.equal({
            years: [2025, 2026],
            schools: ['CAUC'],
            scoreLevels: ['A'],
        });

        // Empty channels must be rejected
        await expectReject(
            authTokenMod.issueAuthToken({
                uid: 42,
                channels: ['  ', ''],
                createdBy: 2,
            }),
            (err) => {
                expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError);
                expect(err).to.be.instanceOf(ForbiddenError);
            },
        );

        // listAuthTokens never exposes stored hashes
        const listed = await authTokenMod.listAuthTokens({ domainId: 'schoolA' });
        expect(listed).to.have.length(1);
        expect(Object.hasOwn(listed[0], 'hash')).to.equal(false);
    });

    it('rejects missing header, unknown/malformed token, revoked token, and expired token', async () => {
        const { authTokenMod, docs, registerUser, makeHandler } = createAuthTokenHarness();
        await registerUser({
            domainId: 'system',
            uid: 10,
            uname: 'teacher',
            priv: PRIV.PRIV_USER_PROFILE,
            perm: PERM.PERM_EDIT_CONTEST,
        });

        // Missing header
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ domainId: 'system' }), 'contest'),
            (err) => {
                expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError);
                expect(err).to.be.instanceOf(ForbiddenError);
            },
        );

        // Empty header
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: '', domainId: 'system' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Unknown / malformed token
        expect(await authTokenMod.verifyAuthToken('')).to.equal(null);
        expect(await authTokenMod.verifyAuthToken('not-a-valid-token')).to.equal(null);
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: 'kat_unknown_garbage', domainId: 'system' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Revoked token -> immediately rejected
        const live = await authTokenMod.issueAuthToken({
            uid: 10,
            domainId: 'system',
            channels: ['contest'],
            createdBy: 2,
        });
        expect(await authTokenMod.verifyAuthToken(live.token)).to.not.equal(null);
        expect(await authTokenMod.revokeAuthToken(live.doc._id)).to.equal(true);
        expect(await authTokenMod.verifyAuthToken(live.token)).to.equal(null);
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: live.token, domainId: 'system' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Expired token -> rejected even before Mongo TTL deletes the row
        const expired = await authTokenMod.issueAuthToken({
            uid: 10,
            domainId: 'system',
            channels: ['contest'],
            createdBy: 2,
            expiresAt: new Date(Date.now() - 1000),
        });
        expect(docs.some((d) => d._id.equals(expired.doc._id))).to.equal(true);
        expect(await authTokenMod.verifyAuthToken(expired.token)).to.equal(null);
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: expired.token, domainId: 'system' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );
    });

    it('rejects wrong channel and cross-domain tokens', async () => {
        const { authTokenMod, registerUser, makeHandler } = createAuthTokenHarness();
        await registerUser({
            domainId: 'schoolA',
            uid: 11,
            uname: 'teacherA',
            priv: PRIV.PRIV_USER_PROFILE,
            perm: PERM.PERM_EDIT_CONTEST,
        });

        const issued = await authTokenMod.issueAuthToken({
            uid: 11,
            domainId: 'schoolA',
            channels: ['contest'],
            createdBy: 2,
            expiresAt: new Date(Date.now() + 60_000),
        });

        // Wrong channel on matching domain -> rejected
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: issued.token, domainId: 'schoolA' }), 'scores'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Cross-domain mismatch (schoolA token used on schoolB and system) -> rejected
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: issued.token, domainId: 'schoolB' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: issued.token, domainId: 'system' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Matching domain + matching channel succeeds (including array header & trimmed whitespace)
        const handler = makeHandler({ token: [` ${issued.token} `, 'ignored'], domainId: 'schoolA' });
        const resolved = await authTokenMod.requireAuthToken(handler, 'contest');
        expect(resolved.doc._id.equals(issued.doc._id)).to.equal(true);
        expect(resolved.channels).to.deep.equal(['contest']);
        expect(handler.user._id).to.equal(11);
        expect(handler.tokenDoc._id.equals(issued.doc._id)).to.equal(true);
    });

    it('enforces scopeMask permission cap without poisoning cached base user and rejects banned/missing/malformed users', async () => {
        const { authTokenMod, docs, registerUser, makeHandler } = createAuthTokenHarness();
        const baseUser = await registerUser({
            domainId: 'schoolA',
            uid: 20,
            uname: 'scoped-teacher',
            priv: PRIV.PRIV_USER_PROFILE,
            perm: PERM.PERM_VIEW | PERM.PERM_EDIT_CONTEST | PERM.PERM_VIEW_CONTEST_SCOREBOARD,
        });

        // Narrow scopeMask to PERM_VIEW | PERM_VIEW_CONTEST_SCOREBOARD (excluding PERM_EDIT_CONTEST)
        const scoped = await authTokenMod.issueAuthToken({
            uid: 20,
            domainId: 'schoolA',
            channels: ['contest'],
            scopeMask: PERM.PERM_VIEW | PERM.PERM_VIEW_CONTEST_SCOREBOARD,
            createdBy: 2,
        });

        const handler = makeHandler({ token: scoped.token, domainId: 'schoolA' });
        await authTokenMod.requireAuthToken(handler, 'contest');
        expect(handler.user._id).to.equal(20);
        expect(handler.user.hasPerm(PERM.PERM_VIEW_CONTEST_SCOREBOARD)).to.equal(true);
        expect(handler.user.hasPerm(PERM.PERM_VIEW)).to.equal(true);
        expect(handler.user.hasPerm(PERM.PERM_EDIT_CONTEST)).to.equal(false);
        // Base cached user instance must remain unmutated
        expect(baseUser.hasPerm(PERM.PERM_EDIT_CONTEST)).to.equal(true);
        // lastUsedAt touched asynchronously
        await Promise.resolve();
        expect(docs.find((d) => d._id.equals(scoped.doc._id))?.lastUsedAt).to.be.instanceOf(Date);

        // Uncapped user-bound token keeps full user permissions
        const uncapped = await authTokenMod.issueAuthToken({
            uid: 20,
            domainId: 'schoolA',
            channels: ['contest'],
            createdBy: 2,
        });
        const fullHandler = makeHandler({ token: uncapped.token, domainId: 'schoolA' });
        await authTokenMod.requireAuthToken(fullHandler, 'contest');
        expect(fullHandler.user.hasPerm(PERM.PERM_EDIT_CONTEST)).to.equal(true);

        // Malformed scopeMask in DB -> rejected
        const badMaskDoc = docs.find((d) => d._id.equals(scoped.doc._id));
        badMaskDoc.scopeMask = 'not-a-valid-bigint';
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: scoped.token, domainId: 'schoolA' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Banned/deactivated bound user (priv=0, missing PRIV_USER_PROFILE) -> rejected
        await registerUser({
            domainId: 'schoolA',
            uid: 21,
            uname: 'banned-teacher',
            priv: PRIV.PRIV_NONE,
            perm: PERM.PERM_EDIT_CONTEST,
        });
        const bannedToken = await authTokenMod.issueAuthToken({
            uid: 21,
            domainId: 'schoolA',
            channels: ['contest'],
            createdBy: 2,
        });
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: bannedToken.token, domainId: 'schoolA' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Missing bound user -> rejected
        const orphanToken = await authTokenMod.issueAuthToken({
            uid: 9999,
            domainId: 'schoolA',
            channels: ['contest'],
            createdBy: 2,
        });
        await expectReject(
            authTokenMod.requireAuthToken(makeHandler({ token: orphanToken.token, domainId: 'schoolA' }), 'contest'),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );
    });

    it('replaces ambient root cookie user with zero-permission service principal for uid=null tokens', async () => {
        const { authTokenMod, RealUser, makeHandler } = createAuthTokenHarness();
        const ambientRoot = await new RealUser(
            {
                _id: 2,
                uname: 'root',
                unameLower: 'root',
                mail: 'root@test.local',
                mailLower: 'root@test.local',
                priv: PRIV.PRIV_ALL,
            } as any,
            { domainId: 'schoolA', uid: 2, role: 'root', perm: PERM.PERM_ALL },
            PERM.PERM_ALL,
        ).init();

        const serviceIssued = await authTokenMod.issueAuthToken({
            uid: null,
            domainId: 'schoolA',
            channels: ['vigil'],
            createdBy: 2,
        });

        const handler = makeHandler({
            token: serviceIssued.token,
            domainId: 'schoolA',
            ambientUser: ambientRoot,
        });
        const resolved = await authTokenMod.requireAuthToken(handler, 'vigil');
        expect(resolved.doc.uid).to.equal(null);
        expect(handler.user._id).to.equal(0);
        expect(handler.user.uname).to.equal(`service:${serviceIssued.doc.display}`);
        expect(handler.user.hasPerm(PERM.PERM_VIEW)).to.equal(false);
        expect(handler.user.hasPerm(PERM.PERM_EDIT_CONTEST)).to.equal(false);
        expect(handler.user.hasPriv(PRIV.PRIV_USER_PROFILE)).to.equal(false);
        expect(handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)).to.equal(false);
    });

    it('revokes per-uid tokens and blocks resurrection via renewAuthToken or updateAuthToken', async () => {
        const { authTokenMod } = createAuthTokenHarness();
        const t1 = await authTokenMod.issueAuthToken({ uid: 55, channels: ['contest'], createdBy: 2 });
        const t2 = await authTokenMod.issueAuthToken({ uid: 55, channels: ['scores'], createdBy: 2 });
        const tOther = await authTokenMod.issueAuthToken({ uid: 56, channels: ['contest'], createdBy: 2 });
        const tSvc = await authTokenMod.issueAuthToken({ uid: null, channels: ['vigil'], createdBy: 2 });

        // Live token can be renewed and updated
        expect(await authTokenMod.renewAuthToken(tOther.doc._id, new Date(Date.now() + 120_000))).to.equal(true);
        expect(await authTokenMod.updateAuthToken(tOther.doc._id, { channels: ['contest', 'scores'], label: 'updated' })).to.equal(true);
        await expectReject(
            authTokenMod.updateAuthToken(tOther.doc._id, { channels: [] }),
            (err) => expect(err).to.be.instanceOf(authTokenMod.AuthTokenRejectedError),
        );

        // Revoke all tokens for uid 55
        expect(await authTokenMod.revokeAuthTokensByUid(55)).to.equal(2);
        expect(await authTokenMod.verifyAuthToken(t1.token)).to.equal(null);
        expect(await authTokenMod.verifyAuthToken(t2.token)).to.equal(null);
        expect(await authTokenMod.verifyAuthToken(tOther.token)).to.not.equal(null);
        expect(await authTokenMod.verifyAuthToken(tSvc.token)).to.not.equal(null);

        // Revoked tokens cannot be resurrected
        expect(await authTokenMod.renewAuthToken(t1.doc._id, new Date(Date.now() + 3600_000))).to.equal(false);
        expect(await authTokenMod.updateAuthToken(t1.doc._id, { channels: ['contest'] })).to.equal(false);
        expect(await authTokenMod.verifyAuthToken(t1.token)).to.equal(null);
    });
});
