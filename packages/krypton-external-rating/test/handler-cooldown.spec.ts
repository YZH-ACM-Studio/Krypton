import { expect } from 'chai';
import { PERM, PRIV } from '@hydrooj/common';
import {
    CreateError,
    ForbiddenError,
    NotFoundError,
    ValidationError,
    localizedErrorText,
} from '@hydrooj/framework';
import { after, beforeEach, describe, it } from 'node:test';
import { sep } from 'node:path';

const Module = require('node:module');
const originalLoad = Module._load;

class PermissionError extends ForbiddenError {
    name = 'PermissionError';
}
// eslint-disable-next-line unicorn/throw-new-error
const UserNotFoundError = CreateError('UserNotFoundError', NotFoundError, 'User {0} not found.');
// eslint-disable-next-line unicorn/throw-new-error
const AccountStateConflictError = CreateError('AccountStateConflictError', ForbiddenError, 'Conflict');

const UID = 10;
const UNBOUND_UID = 20;
const MISSING_UID = 999;
let storedLastAttemptAt: Date | null | undefined = null;
let storedState: any;
let refreshCalls = 0;
let refreshedHandles: string[] = [];
let limitRateCalls = 0;
let deleteUserCacheCalls = 0;
let findStudentCalls = 0;
let findOneAndUpdateCalls = 0;
let oplogCalls = 0;
let omitFindOneAndUpdate = false;
let disappearAfterLoad = false;
let delayRefresh: (() => Promise<void>) | null = null;

function resetState() {
    storedLastAttemptAt = null;
    refreshCalls = 0;
    refreshedHandles = [];
    limitRateCalls = 0;
    deleteUserCacheCalls = 0;
    findStudentCalls = 0;
    findOneAndUpdateCalls = 0;
    oplogCalls = 0;
    omitFindOneAndUpdate = false;
    disappearAfterLoad = false;
    delayRefresh = null;
    storedState = {
        codeforces: { handle: 'tourist', rating: 3300, fetchedAt: new Date('2026-01-01T00:00:00Z'), lastError: null, publicShow: true },
        nowcoder: { handle: '', rating: null, fetchedAt: null, lastError: null, publicShow: false },
    };
}

function matchesCooldownClause(clause: Record<string, unknown>): boolean {
    if (!Object.hasOwn(clause, 'externalRatingLastAttemptAt')) return true;
    const cond = clause.externalRatingLastAttemptAt;
    if (cond === null) return storedLastAttemptAt == null;
    if (cond && typeof cond === 'object') {
        const op = cond as Record<string, unknown>;
        if ('$exists' in op) return op.$exists === false ? storedLastAttemptAt === undefined : storedLastAttemptAt !== undefined;
        if ('$lte' in op && op.$lte instanceof Date) {
            return storedLastAttemptAt instanceof Date && storedLastAttemptAt.getTime() <= op.$lte.getTime();
        }
    }
    return false;
}

function applySetFields(set: Record<string, unknown>) {
    for (const [k, v] of Object.entries(set)) {
        if (k === 'externalRatingLastAttemptAt') {
            storedLastAttemptAt = v as Date;
        } else if (k === 'externalRating') {
            storedState = structuredClone(v);
        } else if (k.startsWith('externalRating.')) {
            const [, site, field] = k.split('.');
            storedState[site][field] = v;
        }
    }
}

const realFindOneAndUpdate = async (filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }) => {
    findOneAndUpdateCalls += 1;
    if (filter._id !== UID || disappearAfterLoad) return null;
    for (const [k, expected] of Object.entries(filter)) {
        if (k === '_id' || k === '$or') continue;
        if (k === 'externalRating') {
            if (expected === null && storedState != null) return null;
        } else if (k.startsWith('externalRating.')) {
            const [, site, field] = k.split('.');
            if (storedState?.[site]?.[field] !== expected) return null;
        }
    }
    if (Array.isArray(filter.$or)) {
        const matched = (filter.$or as Array<Record<string, unknown>>).some(matchesCooldownClause);
        if (!matched) return null;
    }
    applySetFields(update.$set || {});
    return {
        _id: UID,
        uname: 'student10',
        mail: 'student10@example.com',
        unameLower: 'student10',
        mailLower: 'student10@example.com',
        externalRating: structuredClone(storedState),
        externalRatingLastAttemptAt: storedLastAttemptAt,
    };
};

const UserModel: any = {
    coll: {
        async findOne(filter: { _id?: number }, options?: { projection?: Record<string, number> }) {
            if (filter._id !== UID) return null;
            if (disappearAfterLoad && options?.projection && Object.keys(options.projection).length === 1 && options.projection._id === 1) {
                return null;
            }
            return {
                _id: UID,
                externalRating: structuredClone(storedState),
                ...(storedLastAttemptAt !== undefined ? { externalRatingLastAttemptAt: storedLastAttemptAt } : {}),
            };
        },
        get findOneAndUpdate() {
            return omitFindOneAndUpdate ? undefined : realFindOneAndUpdate;
        },
    },
    _deleteUserCache() {
        deleteUserCacheCalls += 1;
    },
    async setById(uid: number, patch: Record<string, unknown>) {
        if (uid !== UID) return null;
        applySetFields(patch);
        return { _id: uid };
    },
};

class BaseHandler {
    user: any;
    domain = { _id: 'system' };
    args: Record<string, unknown> = { domainId: 'system' };
    request: { body: Record<string, unknown>; json?: boolean } = { body: {}, json: true };
    response: { body?: Record<string, unknown> } = {};
    checkPriv() {}
    back() {}
    async limitRate() {
        limitRateCalls += 1;
    }
}

const hydroojStub = {
    AccountStateConflictError,
    Context: class {},
    CreateError,
    ForbiddenError,
    Handler: BaseHandler,
    OplogModel: {
        log: async () => {
            oplogCalls += 1;
        },
    },
    PERM,
    PRIV,
    PermissionError,
    Types: { Int: 'int' },
    UserModel,
    UserNotFoundError,
    ValidationError,
    db: {
        collection() {
            return {
                createIndex: async () => undefined,
                find: () => ({ sort: () => ({ toArray: async () => [] }) }),
                bulkWrite: async () => undefined,
            };
        },
    },
    localizedErrorText,
    param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
};

const handlerPath = require.resolve('../src/handler.ts');
const modelPath = require.resolve('../src/model.ts');
const prevHydro = (globalThis as any).Hydro;
(globalThis as any).Hydro = {
    model: {
        userbind: {
            async findStudentByUserId(_d: string, u: number) {
                findStudentCalls += 1;
                return u === UID || u === MISSING_UID ? { boundUserId: u } : null;
            },
        },
    },
};

const routes = new Map<string, any>();

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj' && typeof parent?.filename === 'string' && parent.filename.includes(`${sep}krypton-external-rating${sep}`)) {
        return hydroojStub;
    }
    if (request === './model' && parent?.filename === handlerPath) {
        const realModel = originalLoad.call(this, request, parent, isMain);
        return {
            ...realModel,
            async refreshRatings(_uid: number, state: any) {
                refreshCalls += 1;
                refreshedHandles.push(state?.codeforces?.handle ?? '');
                if (delayRefresh) await delayRefresh();
                return state;
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

for (const rel of ['../src/handler.ts', '../src/model.ts', '../src/history.ts', '../src/db.ts']) {
    delete require.cache[require.resolve(rel)];
}

try {
    const { applyHandlers } = require(handlerPath);
    applyHandlers({
        Route(name: string, _path: string, Cls: any) {
            routes.set(name, Cls);
        },
        inject() {},
        on() {},
    });
} finally {
    Module._load = originalLoad;
    delete require.cache[handlerPath];
    delete require.cache[modelPath];
}

after(() => {
    (globalThis as any).Hydro = prevHydro;
});

describe('krypton-external-rating single-source cooldown (F35)', () => {
    beforeEach(resetState);

    function makeHandler(routeName: string, body: Record<string, unknown> = {}) {
        const Cls = routes.get(routeName);
        const h = new Cls();
        h.user = { _id: UID, hasPerm: () => false, hasPriv: () => true };
        h.request = { body, json: true };
        h.args = { domainId: 'system' };
        return h;
    }

    it('enforces single-source persisted cooldown across both repeated identical handle submit and manual refresh without limitRate', async () => {
        const save1 = makeHandler('user_external_rating', { codeforces: { handle: 'tourist' } });
        await save1.post();
        expect(refreshCalls).to.equal(1);
        expect(limitRateCalls).to.equal(0);
        expect(storedLastAttemptAt).to.be.instanceOf(Date);

        // Immediately re-submitting the SAME handle must be rejected by the same cooldown
        const save2 = makeHandler('user_external_rating', { codeforces: { handle: 'tourist' } });
        let saveErr: unknown = null;
        try {
            await save2.post();
        } catch (err) {
            saveErr = err;
        }
        expect(saveErr).to.be.instanceOf(ForbiddenError);
        expect(refreshCalls).to.equal(1);
        expect(limitRateCalls).to.equal(0);

        // Rate-limited self-save with a different handle and publicShow change must fail closed without mutating DB
        const snapshotBefore = structuredClone(storedState);
        const lastAttemptBefore = storedLastAttemptAt;
        const oplogsBefore = oplogCalls;
        const diffSave = makeHandler('user_external_rating', { codeforces: { handle: 'Petr', publicShow: false } });
        let diffSaveErr: unknown = null;
        try {
            await diffSave.post();
        } catch (err) {
            diffSaveErr = err;
        }
        expect(diffSaveErr).to.be.instanceOf(ForbiddenError);
        expect(storedState).to.deep.equal(snapshotBefore);
        expect(storedLastAttemptAt).to.equal(lastAttemptBefore);
        expect(refreshCalls).to.equal(1);
        expect(oplogCalls).to.equal(oplogsBefore);

        // Manual refresh within the same cooldown window is also rejected via the single persisted timestamp
        const refresh1 = makeHandler('user_external_rating_refresh');
        let refreshErr: unknown = null;
        try {
            await refresh1.post();
        } catch (err) {
            refreshErr = err;
        }
        expect(refreshErr).to.be.instanceOf(ForbiddenError);
        expect(refreshCalls).to.equal(1);
        expect(limitRateCalls).to.equal(0);

        // Toggling publicShow only (no handle submit) is NOT blocked by cooldown and does not fetch
        const flagOnly = makeHandler('user_external_rating', { codeforces: { publicShow: false } });
        await flagOnly.post();
        expect(refreshCalls).to.equal(1);
        expect(storedState.codeforces.publicShow).to.equal(false);

        // After cooldown elapses, manual refresh succeeds without calling handler.limitRate
        storedLastAttemptAt = new Date(Date.now() - 61_000);
        const refresh2 = makeHandler('user_external_rating_refresh');
        await refresh2.post();
        expect(refreshCalls).to.equal(2);
        expect(limitRateCalls).to.equal(0);
    });

    it('atomically claims cooldown under concurrent manual refresh and save bursts (ARCH-079)', async () => {
        storedLastAttemptAt = undefined;
        let releaseFetch!: () => void;
        const fetchGate = new Promise<void>((resolve) => {
            releaseFetch = resolve;
        });
        delayRefresh = () => fetchGate;

        const r1 = makeHandler('user_external_rating_refresh');
        const r2 = makeHandler('user_external_rating_refresh');
        const settledPromise = Promise.allSettled([r1.post(), r2.post()]);
        // Let both concurrent requests race to the atomic claim.
        await new Promise((resolve) => setImmediate(resolve));
        releaseFetch();
        const outcomes = await settledPromise;
        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
        expect(fulfilled).to.have.length(1);
        expect(rejected).to.have.length(1);
        expect(rejected[0].reason).to.be.instanceOf(ForbiddenError);
        expect(refreshCalls).to.equal(1);
        expect(deleteUserCacheCalls).to.equal(1);

        // Concurrent saves with DIFFERENT handles permit only the winner to persist and refresh; loser gets ForbiddenError without overwriting DB.
        storedLastAttemptAt = new Date(Date.now() - 61_000);
        refreshCalls = 0;
        refreshedHandles = [];
        delayRefresh = null;
        const s1 = makeHandler('user_external_rating', { codeforces: { handle: 'tourist_next' } });
        const s2 = makeHandler('user_external_rating', { codeforces: { handle: 'Petr' } });
        const saveOutcomes = await Promise.allSettled([s1.post(), s2.post()]);
        expect(saveOutcomes.filter((o) => o.status === 'fulfilled')).to.have.length(1);
        const saveRejected = saveOutcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
        expect(saveRejected).to.have.length(1);
        expect(saveRejected[0].reason).to.be.instanceOf(ForbiddenError);
        expect(refreshCalls).to.equal(1);
        expect(refreshedHandles).to.have.length(1);
        expect(storedState.codeforces.handle).to.equal(refreshedHandles[0]);
        expect(['tourist_next', 'Petr']).to.include(storedState.codeforces.handle);
    });

    it('rejects unbound user self-save with 1 findStudentByUserId lookup, 0 DB writes, and no cooldown consumed (ARCH-079)', async () => {
        const Cls = routes.get('user_external_rating');
        const h = new Cls();
        h.user = { _id: UNBOUND_UID, hasPerm: () => false, hasPriv: () => true };
        h.request = { body: { codeforces: { handle: 'Petr' } }, json: true };
        h.args = { domainId: 'system' };

        let err: unknown = null;
        try {
            await h.post();
        } catch (caught) {
            err = caught;
        }
        expect(err).to.be.instanceOf(ForbiddenError);
        expect((err as Error).name).to.equal('ExternalRatingUnboundError');
        expect(findStudentCalls).to.equal(1);
        expect(findOneAndUpdateCalls).to.equal(0);
        expect(storedLastAttemptAt).to.equal(null);
        expect(refreshCalls).to.equal(0);
    });

    it('rejects validation-failing self-save without consuming cooldown or mutating DB (ARCH-079)', async () => {
        const snapshotBefore = structuredClone(storedState);
        const invalidSave = makeHandler('user_external_rating', {
            codeforces: { handle: 'Petr' },
            nowcoder: { publicShow: true },
        });
        let err: unknown = null;
        try {
            await invalidSave.post();
        } catch (caught) {
            err = caught;
        }
        expect(err).to.be.instanceOf(ValidationError);
        expect(findStudentCalls).to.equal(1);
        expect(findOneAndUpdateCalls).to.equal(0);
        expect(storedLastAttemptAt).to.equal(null);
        expect(storedState).to.deep.equal(snapshotBefore);
        expect(refreshCalls).to.equal(0);
    });

    it('eliminates redundant findStudentByUserId lookup on self save and reports ValidationError when user is missing (ARCH-079)', async () => {
        findStudentCalls = 0;
        const save = makeHandler('user_external_rating', { codeforces: { handle: 'tourist' } });
        await save.post();
        expect(findStudentCalls).to.equal(1);
        expect(findOneAndUpdateCalls).to.be.greaterThan(0);

        // Non-existent user fails with UserNotFoundError on loadState or ValidationError on claim miss.
        const Cls = routes.get('user_external_rating_refresh');
        const missing = new Cls();
        missing.user = { _id: MISSING_UID, hasPerm: () => false, hasPriv: () => true };
        missing.request = { body: {}, json: true };
        missing.args = { domainId: 'system' };
        let err: unknown = null;
        try {
            await missing.post();
        } catch (caught) {
            err = caught;
        }
        expect(err).to.be.instanceOf(UserNotFoundError);

        // If the user document disappears before claimSelfRefreshCooldown runs, report ValidationError('uid'), not rate-limit.
        disappearAfterLoad = true;
        const vanished = makeHandler('user_external_rating_refresh');
        let vanishedErr: unknown = null;
        try {
            await vanished.post();
        } catch (caught) {
            vanishedErr = caught;
        }
        expect(vanishedErr).to.be.instanceOf(ValidationError);
        expect(refreshCalls).to.equal(1);
    });

    it('retains compatibility when UserModel.coll omits findOneAndUpdate (ARCH-079)', async () => {
        omitFindOneAndUpdate = true;
        const refresh1 = makeHandler('user_external_rating_refresh');
        await refresh1.post();
        expect(refreshCalls).to.equal(1);
        expect(storedLastAttemptAt).to.be.instanceOf(Date);

        const refresh2 = makeHandler('user_external_rating_refresh');
        let err: unknown = null;
        try {
            await refresh2.post();
        } catch (caught) {
            err = caught;
        }
        expect(err).to.be.instanceOf(ForbiddenError);
        expect(refreshCalls).to.equal(1);

        // Fallback self-save under active cooldown also rejects without mutating stored handle.
        const snapshotBefore = structuredClone(storedState);
        const blockedSave = makeHandler('user_external_rating', { codeforces: { handle: 'Petr' } });
        let saveErr: unknown = null;
        try {
            await blockedSave.post();
        } catch (caught) {
            saveErr = caught;
        }
        expect(saveErr).to.be.instanceOf(ForbiddenError);
        expect(storedState).to.deep.equal(snapshotBefore);
        expect(refreshCalls).to.equal(1);
    });
});
