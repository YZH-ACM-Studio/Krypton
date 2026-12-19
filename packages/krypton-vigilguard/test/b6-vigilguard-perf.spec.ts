import { expect } from 'chai';
import { PERM } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, it } from 'node:test';

const Module = require('node:module');

const contestId = new ObjectId('64a000000000000000000901');
const contests: any[] = [];
const attended = new Set<string>();
const clientSessions = new Map<string, any>();

let clientSessionFindOneCalls = 0;
let contestScanCount = 0;
let beforeStatusReturn: ((attemptIndex: number) => Promise<void>) | null = null;
let statusAttemptIndex = 0;

const clientSessionsColl = {
    async findOne(filter: { sid?: string }) {
        clientSessionFindOneCalls += 1;
        return filter?.sid ? clientSessions.get(filter.sid) || null : null;
    },
    async updateMany() {
        return { modifiedCount: 0 };
    },
    find() {
        return { toArray: async () => [] };
    },
    async deleteOne() {
        return { deletedCount: 0 };
    },
};

const contestModel = {
    effectiveLockoutWindow: () => ({
        blockStart: new Date(Date.now() - 60_000),
        blockEnd: new Date(Date.now() + 60_000),
    }),
    getParticipationMode: () => 'individual',
    isTeamBatchFinalizationPending: () => false,
    hasParticipantScope: () => false,
    getStatus: async (_domainId: string, tid: ObjectId, uid: number) => {
        statusAttemptIndex += 1;
        if (beforeStatusReturn) await beforeStatusReturn(statusAttemptIndex);
        return attended.has(`${tid.toHexString()}:${uid}`) ? { attend: 1 } : null;
    },
};

const documentModel = {
    TYPE_CONTEST: 30,
    coll: {
        find() {
            contestScanCount += 1;
            return {
                async *[Symbol.asyncIterator]() {
                    for (const c of contests) yield c;
                },
            };
        },
    },
};

const helpersPath = require.resolve('../src/helpers.ts');
const lockoutPath = require.resolve('../src/lockout.ts');
const lockoutCachePath = require.resolve('../src/lockout-cache.ts');
const originalLoad = Module._load;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === helpersPath) {
        if (request === './db') return { clientSessionsColl };
        if (request === 'hydrooj/src/model/contest') return contestModel;
    }
    if (parent?.filename === lockoutPath) {
        if (request === 'hydrooj/src/model/builtin') {
            return {
                PERM: { PERM_EDIT_CONTEST: 2, PERM_ALL: PERM.PERM_ALL },
                PRIV: { PRIV_EDIT_SYSTEM: 1 },
            };
        }
        if (request === 'hydrooj/src/model/contest') return contestModel;
        if (request === 'hydrooj/src/model/contest-team') return { getTeamByMember: async () => null };
        if (request === 'hydrooj/src/model/document') return documentModel;
        if (request === 'hydrooj/src/model/user') return { __esModule: true, default: { listGroup: async () => [] } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let helpers: typeof import('../src/helpers');
let lockout: typeof import('../src/lockout');
let lockoutCache: typeof import('../src/lockout-cache');
try {
    delete require.cache[helpersPath];
    delete require.cache[lockoutPath];
    delete require.cache[lockoutCachePath];
    lockoutCache = require(lockoutCachePath);
    helpers = require(helpersPath);
    lockout = require(lockoutPath);
} finally {
    Module._load = originalLoad;
}

function contestDoc() {
    return {
        _id: contestId,
        docId: contestId,
        domainId: 'system',
        title: 'Exam',
        owner: 2,
        maintainer: [],
        participantScopeMode: 'none',
        assign: [],
    };
}

describe('PERF-189 & PERF-190 vigilguard lockout cache and session lookup', () => {
    beforeEach(() => {
        contests.length = 0;
        attended.clear();
        clientSessions.clear();
        clientSessionFindOneCalls = 0;
        contestScanCount = 0;
        beforeStatusReturn = null;
        statusAttemptIndex = 0;
        lockoutCache.invalidateLockoutCache();
    });

    it('extracts only explicit Vigil session markers and never falls back to Hydro cookie session._id (PERF-190)', () => {
        expect(helpers.clientSessionKeyFromSession(null)).to.equal('');
        expect(helpers.clientSessionKeyFromSession(undefined)).to.equal('');
        expect(helpers.clientSessionKeyFromSession({})).to.equal('');
        expect(helpers.clientSessionKeyFromSession({ _id: 'hydro-cookie-token', uid: 70 })).to.equal('');
        expect(helpers.clientSessionKeyFromSession({ _id: 'hydro-cookie-token', sessionId: 'vigil-hex-sid' })).to.equal('vigil-hex-sid');
        expect(helpers.clientSessionKeyFromSession({ _id: 'hydro-cookie-token', sid: 'test-sid' })).to.equal('test-sid');
        expect(helpers.clientSessionKeyFromSession({ _id: 'hydro-cookie-token', examSessionId: 'exam-42' })).to.equal('vigil:exam-42');
    });

    it('skips vigil.client_sessions DB query for anonymous and ordinary browser requests while preserving Vigil confinement (PERF-190)', async () => {
        // 1. Anonymous user with stale Vigil sessionId must skip DB lookup completely.
        let continued = false;
        await lockout.vigilGuardLockoutLayer(
            {
                request: { path: '/p', method: 'GET' },
                session: { _id: 'anon-cookie', sessionId: 'stale-vigil-sid', uid: 0 },
                HydroContext: {
                    user: { _id: 0, hasPriv: () => false, hasPerm: () => false },
                    domain: { _id: 'system' },
                },
            } as any,
            async () => {
                continued = true;
            },
        );
        expect(continued).to.equal(true);
        expect(clientSessionFindOneCalls).to.equal(0);

        // 2. Ordinary authenticated browser session with only session._id must skip vigil.client_sessions query.
        continued = false;
        await lockout.vigilGuardLockoutLayer(
            {
                request: { path: '/p', method: 'GET' },
                session: { _id: 'ordinary-hydro-cookie-sid', uid: 70 },
                HydroContext: {
                    user: { _id: 70, hasPriv: () => false, hasPerm: () => false },
                    domain: { _id: 'system' },
                },
            } as any,
            async () => {
                continued = true;
            },
        );
        expect(continued).to.equal(true);
        expect(clientSessionFindOneCalls).to.equal(0);

        // 3. Vigil-launched session carrying session.sessionId queries vigil.client_sessions and confines routes.
        clientSessions.set('vigil-sid-62', {
            sid: 'vigil-sid-62',
            uid: 62,
            domainId: 'system',
            contestId,
            active: true,
            expiresAt: new Date(Date.now() + 60_000),
        });
        const response = { status: null as number | null, template: null as string | null, body: {}, redirect: null as string | null };
        const ctx: any = {
            request: { path: '/p', method: 'GET', query: {} },
            query: {},
            session: { _id: 'cookie-62', sessionId: 'vigil-sid-62', examSessionId: 'ex-62', uid: 62 },
            HydroContext: {
                request: { path: '/p', method: 'get', json: false },
                response,
                user: { _id: 62, hasPriv: () => false, hasPerm: () => false },
                domain: { _id: 'system' },
            },
        };
        let control: string | undefined;
        await lockout.vigilGuardLockoutLayer(ctx, async () => {
            control = lockout.enforceBoundClientHandler({ context: ctx, response });
        });
        expect(clientSessionFindOneCalls).to.equal(1);
        expect(control).to.equal('cleanup');
        expect(response.status).to.equal(302);
        expect(response.redirect).to.equal(`/d/system/exam-mode/${contestId.toHexString()}`);
    });

    it('commits without retry when an unrelated user is invalidated mid-flight (PERF-189)', async () => {
        contests.push(contestDoc());
        attended.add(`${contestId.toHexString()}:10`);
        beforeStatusReturn = async () => {
            // Unrelated user invalidation during uid=10 computation must not cause retry.
            lockoutCache.invalidateLockoutCache('system', 999);
            lockoutCache.invalidateLockoutCache('other-domain');
        };

        const decision = await lockout.getBrowserLockoutDecision('system', 10);
        expect(decision).to.include({ contestId: contestId.toHexString() });
        expect(contestScanCount).to.equal(1);
        expect(lockoutCache.readLockoutCache('system', 10)?.decision).to.include({ contestId: contestId.toHexString() });
    });

    it('bounds retries to 3 under continuous same-key contention and returns latest decision without caching stale entry (PERF-189)', async () => {
        contests.push(contestDoc());
        beforeStatusReturn = async (attempt) => {
            if (attempt === 3) attended.add(`${contestId.toHexString()}:20`);
            // Continuously invalidate the exact same key on every attempt.
            lockoutCache.invalidateLockoutCache('system', 20);
        };

        const decision = await lockout.getBrowserLockoutDecision('system', 20);
        expect(contestScanCount).to.equal(3);
        expect(decision).to.include({ contestId: contestId.toHexString() });
        expect(lockoutCache.readLockoutCache('system', 20)).to.equal(null);
    });
});
