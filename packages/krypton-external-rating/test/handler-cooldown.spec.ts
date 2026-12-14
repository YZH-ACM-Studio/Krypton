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
let storedLastAttemptAt: Date | null = null;
let storedState: any;
let refreshCalls = 0;
let limitRateCalls = 0;

function resetState() {
    storedLastAttemptAt = null;
    refreshCalls = 0;
    limitRateCalls = 0;
    storedState = {
        codeforces: { handle: 'tourist', rating: 3300, fetchedAt: new Date('2026-01-01T00:00:00Z'), lastError: null, publicShow: true },
        nowcoder: { handle: '', rating: null, fetchedAt: null, lastError: null, publicShow: false },
    };
}

const UserModel = {
    coll: {
        async findOne(filter: { _id?: number }) {
            if (filter._id !== UID) return null;
            return {
                _id: UID,
                externalRating: structuredClone(storedState),
                externalRatingLastAttemptAt: storedLastAttemptAt,
            };
        },
        async findOneAndUpdate(_filter: unknown, update: { $set?: Record<string, unknown> }) {
            const set = update.$set || {};
            for (const [k, v] of Object.entries(set)) {
                if (k === 'externalRating') storedState = structuredClone(v);
                else if (k.startsWith('externalRating.')) {
                    const [, site, field] = k.split('.');
                    storedState[site][field] = v;
                }
            }
            return { _id: UID, externalRating: structuredClone(storedState) };
        },
    },
    _deleteUserCache() {},
    async setById(uid: number, patch: Record<string, unknown>) {
        if (uid !== UID) return null;
        if ('externalRatingLastAttemptAt' in patch) {
            storedLastAttemptAt = patch.externalRatingLastAttemptAt as Date;
        }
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
    OplogModel: { log: async () => undefined },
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
                return u === UID ? { boundUserId: UID } : null;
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
});
