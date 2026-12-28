import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';

const Module = require('module');

describe('vigilguard lockout collaborator per-contest isolation (Layer 2)', () => {
    const domainId = 'system';
    const taUid = 77;
    const contestA = new ObjectId();
    const contestB = new ObjectId();

    let lockout: typeof import('../src/lockout');
    let contests: Array<Record<string, unknown>>;
    let collabStates: Map<string, 'active' | 'revoked' | 'none'>;
    let savedHydro: unknown;

    beforeEach(() => {
        contests = [];
        collabStates = new Map();
        savedHydro = (globalThis as { Hydro?: unknown }).Hydro;
        (globalThis as { Hydro?: unknown }).Hydro = {
            model: {
                teachCollaborator: {
                    async getCollaboratorStateForUser(d: string, docType: 30 | 40, docId: ObjectId, uid: number) {
                        return collabStates.get(`${d}:${docType}:${docId.toHexString()}:${uid}`) ?? 'none';
                    },
                },
            },
        };

        const lockoutPath = require.resolve('../src/lockout.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === lockoutPath) {
                if (request === 'hydrooj/src/model/builtin') {
                    return {
                        PERM: { PERM_EDIT_CONTEST: PERM.PERM_EDIT_CONTEST, PERM_ALL: PERM.PERM_ALL },
                        PRIV: { PRIV_EDIT_SYSTEM: PRIV.PRIV_EDIT_SYSTEM },
                    };
                }
                if (request === 'hydrooj/src/model/contest') {
                    return {
                        isInLockoutWindow: () => true,
                        effectiveLockoutWindow: (tdoc: { beginAt: Date; endAt: Date }) => ({
                            blockStart: new Date(tdoc.beginAt.getTime() - 10 * 60_000),
                            blockEnd: new Date(tdoc.endAt.getTime() + 10 * 60_000),
                        }),
                        getParticipationMode: () => 'individual',
                        isTeamBatchFinalizationPending: () => false,
                        hasParticipantScope: () => false,
                        getStatus: async () => ({ attend: 1 }),
                    };
                }
                if (request === 'hydrooj/src/model/contest-team') {
                    return {
                        getTeamByMember: async () => null,
                    };
                }
                if (request === 'hydrooj/src/model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            find() {
                                return {
                                    async *[Symbol.asyncIterator]() {
                                        for (const c of contests) yield c;
                                    },
                                };
                            },
                        },
                    };
                }
                if (request === 'hydrooj/src/model/user') {
                    return {
                        __esModule: true,
                        default: {
                            listGroup: async () => [],
                        },
                    };
                }
                if (request === './helpers') {
                    return {
                        clientSessionKeyFromSession: () => '',
                        currentClientSession: async () => null,
                        hitsParticipantScope: async () => true,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[lockoutPath];
            lockout = require(lockoutPath);
        } finally {
            Module._load = originalLoad;
        }
        lockout.invalidateLockoutCache(domainId);
    });

    afterEach(() => {
        lockout?.invalidateLockoutCache?.(domainId);
        (globalThis as { Hydro?: unknown }).Hydro = savedHydro;
    });

    function liveContest(id: ObjectId, title: string, extra: Record<string, unknown> = {}) {
        const now = Date.now();
        return {
            _id: id,
            docId: id,
            domainId,
            owner: 10,
            maintainer: [],
            title,
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: new Date(now - 5 * 60_000),
            endAt: new Date(now + 60 * 60_000),
            ...extra,
        };
    }

    it('exempts an active student TA ONLY for Contest A and STILL locks them out for Contest B', async () => {
        contests.push(liveContest(contestA, 'A 场（助教）'));
        collabStates.set(`${domainId}:30:${contestA.toHexString()}:${taUid}`, 'active');

        // Only Contest A running -> exempted
        const decisionOnlyA = await lockout.getBrowserLockoutDecision(domainId, taUid);
        expect(decisionOnlyA).to.equal(null);

        // Now Contest B (where the same student TA is NOT a collaborator) is also running -> MUST lock out for Contest B!
        contests.push(liveContest(contestB, 'B 场（正式考生）'));
        lockout.invalidateLockoutCache(domainId, taUid);

        const decisionWithB = await lockout.getBrowserLockoutDecision(domainId, taUid);
        expect(decisionWithB).to.not.equal(null);
        expect(decisionWithB!.contestId).to.equal(contestB.toHexString());
        expect(decisionWithB!.title).to.equal('B 场（正式考生）');
    });

    it('never bypasses the global middleware (L508-514) for a student TA collaborator', async () => {
        contests.push(liveContest(contestA, 'A 场（助教）'), liveContest(contestB, 'B 场（正式考生）'));
        collabStates.set(`${domainId}:30:${contestA.toHexString()}:${taUid}`, 'active');

        const response: Record<string, unknown> = {};
        const ctx = {
            request: { path: '/p' },
            session: {},
            HydroContext: {
                domain: { _id: domainId },
                user: {
                    _id: taUid,
                    _hasTeachCollaboration: true,
                    hasPriv: () => false,
                    hasPerm: () => false,
                },
                response,
            },
        };
        let nextCalled = false;
        await lockout.vigilGuardLockoutLayer(ctx as never, async () => {
            nextCalled = true;
        });
        expect(nextCalled).to.equal(true);
        expect(response.status).to.equal(302);
        expect(String(response.redirect)).to.include(contestB.toHexString());
    });

    it('does NOT exempt a revoked collaborator even if legacy tdoc.maintainer still contains their UID, and reflects invalidateLockoutCache immediately', async () => {
        contests.push(liveContest(contestA, 'A 场', { maintainer: [taUid] }));
        collabStates.set(`${domainId}:30:${contestA.toHexString()}:${taUid}`, 'active');

        expect(await lockout.getBrowserLockoutDecision(domainId, taUid)).to.equal(null);

        // Revoke collaborator + invalidate cache -> MUST immediately lock out even though legacy maintainer[] still has taUid
        collabStates.set(`${domainId}:30:${contestA.toHexString()}:${taUid}`, 'revoked');
        lockout.invalidateLockoutCache(domainId, taUid);

        const afterRevoke = await lockout.getBrowserLockoutDecision(domainId, taUid);
        expect(afterRevoke).to.not.equal(null);
        expect(afterRevoke!.contestId).to.equal(contestA.toHexString());
    });

    it('still locks a Contest A TA past Contest B global T+B when they hold a personal extension on Contest B (LINK.1 X14)', async () => {
        const now = Date.now();
        const endedB = new Date(now - 20 * 60_000); // T = now - 20m, B = 10m -> global blockEnd = now - 10m
        contests.push(
            liveContest(contestA, 'A 场（助教）'),
            liveContest(contestB, 'B 场（延时考生）', {
                rule: 'exam',
                beginAt: new Date(now - 90 * 60_000),
                endAt: endedB,
                clientLoginBlockBeforeMinutes: 10,
                clientLoginBlockAfterMinutes: 10,
            }),
        );
        collabStates.set(`${domainId}:30:${contestA.toHexString()}:${taUid}`, 'active');

        const lockoutPath = require.resolve('../src/lockout.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === lockoutPath && request === 'hydrooj/src/model/contest') {
                return {
                    isInLockoutWindow: () => true,
                    effectiveLockoutWindow: (tdoc: { beginAt: Date; endAt: Date; clientLoginBlockAfterMinutes?: number }) => ({
                        blockStart: new Date(tdoc.beginAt.getTime() - 10 * 60_000),
                        blockEnd: new Date(tdoc.endAt.getTime() + (tdoc.clientLoginBlockAfterMinutes ?? 10) * 60_000),
                    }),
                    getParticipationMode: () => 'individual',
                    isTeamBatchFinalizationPending: () => false,
                    hasParticipantScope: () => false,
                    getStatus: async (_d: string, tid: ObjectId) => (
                        tid.equals(contestB)
                            ? { attend: 1, startAt: new Date(now - 85 * 60_000), effectiveDeadlineAt: new Date(now + 15 * 60_000) }
                            : { attend: 1 }
                    ),
                };
            }
            if (parent?.filename === lockoutPath && request === 'hydrooj/src/model/builtin') {
                return {
                    PERM: { PERM_EDIT_CONTEST: PERM.PERM_EDIT_CONTEST, PERM_ALL: PERM.PERM_ALL },
                    PRIV: { PRIV_EDIT_SYSTEM: PRIV.PRIV_EDIT_SYSTEM },
                };
            }
            if (parent?.filename === lockoutPath && request === 'hydrooj/src/model/contest-team') {
                return { getTeamByMember: async () => null };
            }
            if (parent?.filename === lockoutPath && request === 'hydrooj/src/model/document') {
                return {
                    TYPE_CONTEST: 30,
                    coll: {
                        find() {
                            return {
                                async *[Symbol.asyncIterator]() {
                                    for (const c of contests) yield c;
                                },
                            };
                        },
                    },
                };
            }
            if (parent?.filename === lockoutPath && request === 'hydrooj/src/model/user') {
                return { __esModule: true, default: { listGroup: async () => [] } };
            }
            if (parent?.filename === lockoutPath && request === './helpers') {
                return {
                    clientSessionKeyFromSession: () => '',
                    currentClientSession: async () => null,
                    hitsParticipantScope: async () => true,
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[lockoutPath];
            lockout = require(lockoutPath);
        } finally {
            Module._load = originalLoad;
        }
        lockout.invalidateLockoutCache(domainId);

        const decision = await lockout.getBrowserLockoutDecision(domainId, taUid);
        expect(decision).to.not.equal(null);
        expect(decision!.contestId).to.equal(contestB.toHexString());
        expect(decision!.blockEnd).to.be.greaterThan(now + 20 * 60_000);
    });
});
