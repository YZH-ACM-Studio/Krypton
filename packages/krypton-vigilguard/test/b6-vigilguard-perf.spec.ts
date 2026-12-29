import { expect } from 'chai';
import { createDraftConfig, PERM } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, it } from 'node:test';

const Module = require('node:module');

const contestId = new ObjectId('64a000000000000000000901');
const contests: any[] = [];
const attended = new Set<string>();
const clientSessions = new Map<string, any>();
const statusDocs: Array<Record<string, unknown>> = [];

let clientSessionFindOneCalls = 0;
let contestScanCount = 0;
let statusFindCalls = 0;
let getStatusCalls = 0;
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
    effectiveLockoutWindow: (tdoc: any) => {
        if (tdoc?.blockStart instanceof Date && tdoc?.blockEnd instanceof Date) {
            return { blockStart: tdoc.blockStart, blockEnd: tdoc.blockEnd };
        }
        return {
            blockStart: new Date(Date.now() - 60_000),
            blockEnd: new Date(Date.now() + 60_000),
        };
    },
    getParticipationMode: () => 'individual',
    isTeamBatchFinalizationPending: () => false,
    hasParticipantScope: (tdoc: any) => tdoc?.participantScopeMode === 'schools' || tdoc?.participantScopeMode === 'groups',
    getStatus: async (_domainId: string, tid: ObjectId, uid: number) => {
        getStatusCalls += 1;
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
    collStatus: {
        find(filter: Record<string, any>) {
            statusFindCalls += 1;
            const matched = statusDocs.filter((row) => {
                if (filter.domainId && row.domainId !== filter.domainId) return false;
                if (filter.docType !== undefined && row.docType !== filter.docType) return false;
                if (filter.uid !== undefined && row.uid !== filter.uid) return false;
                if (filter.docId?.$in) {
                    const list = filter.docId.$in as ObjectId[];
                    if (!list.some((id) => id.equals(row.docId as ObjectId))) return false;
                }
                if (filter.effectiveDeadlineAt?.$gt instanceof Date) {
                    const d = row.effectiveDeadlineAt;
                    if (!(d instanceof Date) || d.getTime() <= filter.effectiveDeadlineAt.$gt.getTime()) return false;
                }
                return true;
            });
            return {
                project() {
                    return this;
                },
                toArray: async () => matched,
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
        statusDocs.length = 0;
        clientSessionFindOneCalls = 0;
        contestScanCount = 0;
        statusFindCalls = 0;
        getStatusCalls = 0;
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

    it('OJ-01: avoids per-contest N+1 queries across 7-day ended contests for unextended users while preserving active & buffer-window personal extensions', async () => {
        const now = Date.now();
        const publishedConfig = { ...createDraftConfig('exam'), publication: 'published' as const };
        const configIds = Array.from({ length: 6 }, () => new ObjectId());
        const legacyIds = Array.from({ length: 4 }, () => new ObjectId());
        const roundRows: Array<Record<string, unknown>> = [];
        let roundsFindCalls = 0;
        let collabCalls = 0;
        const origHydro = (globalThis as { Hydro?: unknown }).Hydro;

        for (const cid of configIds) {
            const endAt = new Date(now - 2 * 60 * 60_000); // ended 2h ago
            contests.push({
                _id: cid,
                docId: cid,
                domainId: 'system',
                title: `已结束配置考试 ${cid.toHexString().slice(-4)}`,
                owner: 2,
                maintainer: [],
                rule: 'exam',
                entryMode: 'client_required',
                vigilEnabled: true,
                setConfig: publishedConfig,
                beginAt: new Date(now - 4 * 60 * 60_000),
                endAt,
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: new Date(now - 4.5 * 60 * 60_000),
                blockEnd: new Date(endAt.getTime() + 10 * 60_000),
                participantScopeMode: 'none',
                assign: [],
            });
        }
        for (const cid of legacyIds) {
            const endAt = new Date(now - 3 * 60 * 60_000); // ended 3h ago
            contests.push({
                _id: cid,
                docId: cid,
                domainId: 'system',
                title: `已结束旧版考试 ${cid.toHexString().slice(-4)}`,
                owner: 2,
                maintainer: [],
                rule: 'exam',
                entryMode: 'client_required',
                vigilEnabled: true,
                beginAt: new Date(now - 5 * 60 * 60_000),
                endAt,
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: new Date(now - 5.5 * 60 * 60_000),
                blockEnd: new Date(endAt.getTime() + 10 * 60_000),
                participantScopeMode: 'none',
                assign: [],
            });
        }

        // Student 501: extended on configIds[0], currently in post-deadline buffer window (D = now - 4m, B = 10m -> blockEnd = now + 6m)
        const bufferExtDeadline = new Date(now - 4 * 60_000);
        roundRows.push({
            domainId: 'system',
            tid: configIds[0],
            participantKey: 'u:501',
            roundNo: 1,
            state: 'open',
            startedAt: new Date(now - 4 * 60 * 60_000),
            baseDeadlineAt: new Date(now - 2 * 60 * 60_000),
            effectiveDeadlineAt: bufferExtDeadline,
            closedAt: null,
        });
        attended.add(`${configIds[0].toHexString()}:501`);

        // Student 502: round 1 extended (closed) + round 2 unextended (open) -> latest round 2 applies (unlocked, Q20)
        roundRows.push(
            {
                domainId: 'system',
                tid: configIds[1],
                participantKey: 'u:502',
                roundNo: 1,
                state: 'closed',
                startedAt: new Date(now - 4 * 60 * 60_000),
                baseDeadlineAt: new Date(now - 2 * 60 * 60_000),
                effectiveDeadlineAt: new Date(now + 20 * 60_000),
                closedAt: new Date(now - 3 * 60 * 60_000),
            },
            {
                domainId: 'system',
                tid: configIds[1],
                participantKey: 'u:502',
                roundNo: 2,
                state: 'open',
                startedAt: new Date(now - 3 * 60 * 60_000),
                baseDeadlineAt: new Date(now - 2 * 60 * 60_000),
                effectiveDeadlineAt: new Date(now - 2 * 60 * 60_000),
                closedAt: null,
            },
        );
        attended.add(`${configIds[1].toHexString()}:502`);

        // Student 503: extended on legacyIds[0] (D = now + 15m, B = 10m -> blockEnd = now + 25m)
        const legacyExtDeadline = new Date(now + 15 * 60_000);
        statusDocs.push({
            domainId: 'system',
            docType: 30,
            docId: legacyIds[0],
            uid: 503,
            attend: 1,
            startAt: new Date(now - 5 * 60 * 60_000),
            effectiveDeadlineAt: legacyExtDeadline,
        });

        (globalThis as { Hydro?: unknown }).Hydro = {
            model: {
                teachCollaborator: {
                    getCollaboratorStateForUser: async () => {
                        collabCalls += 1;
                        return 'none';
                    },
                },
            },
        };
        lockout.setLockoutDbForTest({
            collection(name: string) {
                if (name !== 'contest.rounds') throw new Error(`unexpected collection ${name}`);
                return {
                    find(filter: Record<string, any>) {
                        roundsFindCalls += 1;
                        const matched = roundRows.filter((row) => {
                            if (filter.domainId && row.domainId !== filter.domainId) return false;
                            if (filter.participantKey && row.participantKey !== filter.participantKey) return false;
                            if (filter.tid instanceof ObjectId && !(row.tid as ObjectId).equals(filter.tid)) return false;
                            if (filter.tid?.$in) {
                                const list = filter.tid.$in as ObjectId[];
                                if (!list.some((id) => id.equals(row.tid as ObjectId))) return false;
                            }
                            if (filter.effectiveDeadlineAt?.$gt instanceof Date) {
                                const d = row.effectiveDeadlineAt;
                                if (!(d instanceof Date) || d.getTime() <= filter.effectiveDeadlineAt.$gt.getTime()) return false;
                            }
                            return true;
                        });
                        return {
                            project() {
                                return this;
                            },
                            toArray: async () => matched,
                        };
                    },
                };
            },
        });

        try {
            // 1. Ordinary unextended browser user (uid=500): ZERO collaborator calls, ZERO per-contest getStatus,
            //    at most 1 lightweight $in probe on contest.rounds and 1 on document.status!
            const d500 = await lockout.getBrowserLockoutDecision('system', 500);
            expect(d500).to.equal(null);
            expect(collabCalls).to.equal(0);
            expect(getStatusCalls).to.equal(0);
            expect(roundsFindCalls).to.equal(1);
            expect(statusFindCalls).to.equal(1);

            // 2. Extended student in buffer window D .. D + B (uid=501): ONLY the 1 hit contest is checked!
            collabCalls = 0;
            roundsFindCalls = 0;
            statusFindCalls = 0;
            getStatusCalls = 0;
            const d501 = await lockout.getBrowserLockoutDecision('system', 501);
            expect(d501?.contestId).to.equal(configIds[0].toHexString());
            expect(d501?.blockEnd).to.equal(bufferExtDeadline.getTime() + 10 * 60_000);
            expect(collabCalls).to.equal(1);

            // 3. Retake student (uid=502): round 1 extended, round 2 unextended -> unlocked accurately!
            collabCalls = 0;
            const d502 = await lockout.getBrowserLockoutDecision('system', 502);
            expect(d502).to.equal(null);
            expect(collabCalls).to.equal(1);

            // 4. Legacy extended student (uid=503): ONLY the 1 hit legacy exam is checked and locked!
            collabCalls = 0;
            getStatusCalls = 0;
            const d503 = await lockout.getBrowserLockoutDecision('system', 503);
            expect(d503?.contestId).to.equal(legacyIds[0].toHexString());
            expect(d503?.blockEnd).to.equal(legacyExtDeadline.getTime() + 10 * 60_000);
            expect(collabCalls).to.equal(1);
            expect(getStatusCalls).to.equal(0);
        } finally {
            lockout.setLockoutDbForTest(null);
            (globalThis as { Hydro?: unknown }).Hydro = origHydro;
        }
    });
});
