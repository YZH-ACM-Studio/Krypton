import { expect } from 'chai';
import { createDraftConfig } from '@hydrooj/common';
import * as framework from '@hydrooj/framework';
import { ObjectId } from 'mongodb';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as contestLockout from '../src/lib/contest-lockout';
import { requirePublishedForStudent } from '../src/lib/set-publication';
import { usesAcmScoring } from '../src/model/contest-participation';

const finishRevocation = {
    operationId: 'undo-42', roundNo: 1, roundId: '64a000000000000000000888', closedAt: '2026-12-28T09:52:00.000Z',
    controlVersion: 1, closeReason: 'student_hand_in' as const,
};

describe('contest-lockout personal browser unlock window (LINK.1 Q6 / A06 / A19)', () => {
    const base = new Date('2026-12-28T10:00:00.000Z');
    const baseContest: any = {
        entryMode: 'client_required',
        beginAt: new Date('2026-12-28T08:00:00.000Z'),
        endAt: base,
        clientLoginBlockBeforeMinutes: 30,
        clientLoginBlockAfterMinutes: 10,
    };

    it('computes D + B for extended students while keeping T + B for unextended peers (A06)', () => {
        const fn = (contestLockout as any).effectiveStudentLockoutWindow;
        expect(fn).to.be.a('function');
        const extended = fn(baseContest, new Date('2026-12-28T10:20:00.000Z'));
        const peer = fn(baseContest, null);
        const shorter = fn(baseContest, new Date('2026-12-28T09:30:00.000Z'));
        expect(extended.blockStart.toISOString()).to.equal('2026-12-28T07:30:00.000Z');
        expect(extended.blockEnd.toISOString()).to.equal('2026-12-28T10:30:00.000Z');
        expect(peer.blockEnd.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
        expect(shorter.blockEnd.toISOString()).to.equal('2026-12-28T10:10:00.000Z');
    });

    it('preserves explicit 0 buffer and defaults unset buffer to 30 minutes (A19 / Q15)', () => {
        const fn = (contestLockout as any).effectiveStudentLockoutWindow;
        const zeroBuf = fn(
            { ...baseContest, clientLoginBlockAfterMinutes: 0 },
            new Date('2026-12-28T10:20:00.000Z'),
        );
        const defaultBuf = fn(
            { ...baseContest, clientLoginBlockAfterMinutes: undefined },
            new Date('2026-12-28T10:20:00.000Z'),
        );
        expect(zeroBuf.blockEnd.toISOString()).to.equal('2026-12-28T10:20:00.000Z');
        expect(defaultBuf.blockEnd.toISOString()).to.equal('2026-12-28T10:50:00.000Z');
        expect(fn({ ...baseContest, entryMode: 'open' }, new Date('2026-12-28T10:20:00.000Z'))).to.equal(null);
    });
});

describe('vigil-bridge personal deadline sync & lockout invalidation (LINK.1 Q3 / Q6 / A40-A41)', () => {
    const Module = require('module');
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    let bridge: any;
    const originalFetch = global.fetch;
    const originalHydro = (global as any).Hydro;
    const invalidations: Array<{ domainId?: string; uid?: number }> = [];
    let cacheGen = 10;

    before(() => {
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === bridgePath && request === '../model/system') {
                return {
                    __esModule: true,
                    default: {
                        get: (key: string) => (key === 'vigil.baseUrl' ? 'https://vigil.test' : 'svc-secret-token'),
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[bridgePath];
            bridge = require(bridgePath);
        } finally {
            Module._load = originalLoad;
        }
    });

    beforeEach(() => {
        invalidations.length = 0;
        cacheGen = 10;
        (global as any).Hydro = {
            model: {
                vigilguard: {
                    invalidateLockoutCache(domainId?: string, uid?: number) {
                        cacheGen += 1;
                        invalidations.push({ domainId, uid });
                    },
                    getLockoutCacheGeneration: () => cacheGen,
                },
            },
        };
    });

    after(() => {
        global.fetch = originalFetch;
        (global as any).Hydro = originalHydro;
        delete require.cache[bridgePath];
    });

    it('invalidates exact (domainId, uid) cache and syncs personal deadline without claiming clientConfirmed', async () => {
        const requests: Array<{ url: string; body: any; token: string | null }> = [];
        global.fetch = (async (url: string, init?: RequestInit) => {
            requests.push({
                url: String(url),
                body: init?.body ? JSON.parse(String(init.body)) : null,
                token: (init?.headers as Record<string, string>)?.['X-Service-Token'] ?? null,
            });
            return Response.json({
                ok: true,
                synced: true,
                sessionId: 'ses_a',
                machineId: 'm_1',
                controlVersion: 3,
                appliedPersonalEndAt: '2026-12-28T10:20:00.000Z',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            });
        }) as typeof fetch;

        const outcome = await bridge.syncExamControlChangeWithVigil({
            domainId: 'course',
            contestId: '64a000000000000000000799',
            ojUserId: 42,
            vigilEnabled: true,
            operationId: 'op_1',
            finishRevocation,
            action: 'extend_deadline',
            expectedSessionId: 'ses_a',
            effectiveDeadlineAt: new Date('2026-12-28T10:20:00.000Z'),
            baseDeadlineAt: new Date('2026-12-28T10:00:00.000Z'),
            paused: false,
            controlVersion: 3,
            roundNo: 1,
            seatLabel: 'A-12',
            actorUid: 2,
        });

        expect(invalidations).to.deep.equal([{ domainId: 'course', uid: 42 }]);
        expect(outcome.cacheInvalidated).to.equal(true);
        expect(outcome.cacheGeneration).to.equal(11);
        expect(outcome.ok).to.equal(true);
        expect(outcome.stage).to.equal('synced');
        expect(outcome.syncStatus).to.equal('synced');
        expect(outcome.clientConfirmed).to.equal(false);
        expect(outcome.sessionId).to.equal('ses_a');
        expect(requests).to.have.lengthOf(1);
        expect(requests[0].url).to.equal('https://vigil.test/api/integrations/oj/exam-sessions/personal-deadline');
        expect(requests[0].token).to.equal('svc-secret-token');
        expect(requests[0].body.expectedSessionId).to.equal('ses_a');
        expect(requests[0].body.controlVersion).to.equal(3);
        expect(requests[0].body.finishRevocation).to.deep.equal(finishRevocation);
    });

    it('reports HTTP 409 expected_session_mismatch as session_mismatch without retrying (A41)', async () => {
        let attempts = 0;
        global.fetch = (async () => {
            attempts += 1;
            return new Response(JSON.stringify({ detail: 'expected_session_mismatch' }), {
                status: 409,
                headers: { 'content-type': 'application/json' },
            });
        }) as typeof fetch;

        const outcome = await bridge.syncExamControlChangeWithVigil({
            domainId: 'course',
            contestId: '64a000000000000000000799',
            ojUserId: 42,
            vigilEnabled: true,
            action: 'extend_deadline',
            expectedSessionId: 'ses_stale',
            effectiveDeadlineAt: new Date('2026-12-28T10:20:00.000Z'),
            controlVersion: 4,
        });

        expect(attempts).to.equal(1);
        expect(outcome.ok).to.equal(false);
        expect(outcome.stage).to.equal('session_mismatch');
        expect(outcome.syncStatus).to.equal('failed');
        expect(outcome.conflictDetail).to.equal('expected_session_mismatch');
        expect(outcome.expectedControlVersion).to.equal(4);
    });

    it('classifies transient Vigil failures as pending with traceable expectedControlVersion', async () => {
        global.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
        const outcome = await bridge.syncExamControlChangeWithVigil({
            domainId: 'course',
            contestId: '64a000000000000000000799',
            ojUserId: 42,
            vigilEnabled: true,
            action: 'pause',
            effectiveDeadlineAt: new Date('2026-12-28T10:20:00.000Z'),
            paused: true,
            controlVersion: 5,
        });
        expect(outcome.ok).to.equal(false);
        expect(outcome.stage).to.equal('vigil_sync_failed');
        expect(outcome.syncStatus).to.equal('pending');
        expect(outcome.expectedControlVersion).to.equal(5);
        expect(outcome.failure?.httpStatus).to.equal(503);
    });

    it('rejects malformed responses that falsely claim clientConfirmed=true', async () => {
        global.fetch = (async () => Response.json({
            ok: true,
            synced: true,
            sessionId: 'ses_a',
            machineId: 'm_1',
            controlVersion: 3,
            appliedPersonalEndAt: '2026-12-28T10:20:00.000Z',
            clientConfirmed: true,
            deliveryState: 'session_updated',
        })) as typeof fetch;

        const outcome = await bridge.syncExamControlChangeWithVigil({
            domainId: 'course',
            contestId: '64a000000000000000000799',
            ojUserId: 42,
            vigilEnabled: true,
            effectiveDeadlineAt: new Date('2026-12-28T10:20:00.000Z'),
            controlVersion: 3,
        });
        expect(outcome.ok).to.equal(false);
        expect(outcome.failure?.reason).to.equal('vigil_protocol_invalid');
    });
});

describe('vigil-integration personal deadline, post-T relogin, seatLabel & canManageExamAnswers (LINK.1)', () => {
    const Module = require('module');
    const handlerPath = require.resolve('../src/handler/vigil-integration.ts');
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const rosterResolverPath = require.resolve('../src/model/exam-roster-resolver.ts');
    const paperHandlerPath = require.resolve('../src/handler/paper.ts');
    let savedRosterModule: NodeModule | undefined;
    let savedPaperModule: NodeModule | undefined;
    const endedTid = new ObjectId('64a000000000000000000801');
    const teamTid = new ObjectId('64a000000000000000000802');
    const legacyExamTid = new ObjectId('64a000000000000000000803');
    const now = Date.now();
    const contestEndAt = new Date(now - 5 * 60_000); // T already passed 5m ago
    const extendedDeadline = new Date(now + 15 * 60_000); // Student 42 extended +20m
    const publishedExamConfig = (() => {
        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        return cfg;
    })();

    const contestDocs: Record<string, any> = {
        [endedTid.toHexString()]: {
            _id: endedTid,
            docId: endedTid,
            docType: 30,
            domainId: 'course',
            owner: 9,
            maintainer: [],
            title: '延时重登考试',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            setConfig: publishedExamConfig,
            beginAt: new Date(now - 90 * 60_000),
            endAt: contestEndAt,
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
        },
        [teamTid.toHexString()]: {
            _id: teamTid,
            docId: teamTid,
            docType: 30,
            domainId: 'course',
            owner: 9,
            maintainer: [],
            title: '团队 ACM',
            rule: 'acm',
            participationMode: 'team',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: new Date(now - 30 * 60_000),
            endAt: new Date(now + 60 * 60_000),
        },
        [legacyExamTid.toHexString()]: {
            _id: legacyExamTid,
            docId: legacyExamTid,
            docType: 30,
            domainId: 'course',
            owner: 9,
            maintainer: [],
            title: '旧版可重考考试',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: new Date(now - 90 * 60_000),
            endAt: new Date(now + 30 * 60_000),
            duration: 1,
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
        },
    };
    const roundsByUid = new Map<number, Array<Record<string, unknown>>>();
    const controlsByUid = new Map<number, Record<string, unknown>>();
    const statusByUid = new Map<number, Record<string, unknown>>();
    const invalidations: Array<{ domainId?: string; uid?: number }> = [];
    const routes = new Map<string, new () => any>();
    const originalHydro = (global as any).Hydro;

    class MockHandler {
        response: { status?: number; body?: any; template?: string } = {};
        request: { headers: Record<string, string>; body: Record<string, unknown>; query: Record<string, unknown>; ip: string } = {
            headers: {},
            body: {},
            query: {},
            ip: '127.0.0.1',
        };

        session: Record<string, unknown> = {};

        user: any = {
            _id: 2,
            own: () => false,
            hasPerm: () => false,
            hasPriv: (p: number) => p === 42,
        };

        checkPriv(p: number) {
            if (!this.user.hasPriv(p)) throw new Error('PRIV_DENIED');
        }
    }

    before(async () => {
        (global as any).Hydro = {
            model: {
                vigilguard: {
                    invalidateLockoutCache(domainId?: string, uid?: number) {
                        invalidations.push({ domainId, uid });
                    },
                    hitsParticipantScope: async () => true,
                },
            },
            module: {},
            ui: {},
        };
        const originalLoad = Module._load;
        savedRosterModule = require.cache[rosterResolverPath];
        savedPaperModule = require.cache[paperHandlerPath];
        require.cache[paperHandlerPath] = {
            id: paperHandlerPath,
            filename: paperHandlerPath,
            loaded: true,
            exports: {
                finalizePaperForUser: async (_d: string, _tid: ObjectId, _uid: number, opts?: { markClientFinished?: () => Promise<void> }) => {
                    await opts?.markClientFinished?.();
                    return [];
                },
            },
        } as unknown as NodeModule;
        require.cache[rosterResolverPath] = {
            id: rosterResolverPath,
            filename: rosterResolverPath,
            loaded: true,
            exports: {
                resolvePublishedExamSeatRosterForContest: async (_d: string, tid: ObjectId) => (
                    tid.equals(endedTid)
                        ? {
                            status: 'published',
                            entries: [
                                {
                                    uid: 42,
                                    classroomId: 'c1',
                                    classroomName: '一号机房',
                                    sourceSeatId: 'seat_a12',
                                    seatLabel: 'A-12',
                                },
                            ],
                        }
                        : { status: 'none' }
                ),
            },
        } as unknown as NodeModule;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === bridgePath && request === '../model/system') {
                return { __esModule: true, default: { get: () => '' } };
            }
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: MockHandler,
                        OplogModel: { log: async () => {} },
                        UserModel: { coll: { updateOne: async () => ({}) } },
                        DomainModel: {},
                        PRIV: { PRIV_EDIT_SYSTEM: 42, PRIV_USER_PROFILE: 1 },
                        requireServiceToken: () => {},
                    };
                }
                if (request === '../model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            find: (filter: any) => ({
                                project: () => ({ sort: () => ({ toArray: async () => [] }) }),
                                toArray: async () => Object.values(contestDocs).filter((d) => {
                                    if (filter.domainId && d.domainId !== filter.domainId) return false;
                                    if (filter.docId?.$in) return filter.docId.$in.some((id: ObjectId) => id.equals(d.docId));
                                    if (filter.docId instanceof ObjectId) return filter.docId.equals(d.docId);
                                    if (filter.vigilEnabled !== undefined && !!d.vigilEnabled !== filter.vigilEnabled) return false;
                                    return true;
                                }),
                            }),
                            findOne: async (filter: any) => {
                                for (const d of Object.values(contestDocs)) {
                                    if (filter.docId instanceof ObjectId && !filter.docId.equals(d.docId)) continue;
                                    if (filter.domainId && d.domainId !== filter.domainId) continue;
                                    return d;
                                }
                                return null;
                            },
                        },
                    };
                }
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => {
                                if (name === 'document') {
                                    return {
                                        find: (filter: any) => ({
                                            toArray: async () => Object.values(contestDocs).filter((d) => {
                                                if (filter.domainId && d.domainId !== filter.domainId) return false;
                                                if (filter.docId?.$in) return filter.docId.$in.some((id: ObjectId) => id.equals(d.docId));
                                                if (filter.docId instanceof ObjectId) return filter.docId.equals(d.docId);
                                                if (filter.vigilEnabled !== undefined && !!d.vigilEnabled !== filter.vigilEnabled) return false;
                                                return true;
                                            }),
                                        }),
                                        findOne: async (filter: any) => {
                                            for (const d of Object.values(contestDocs)) {
                                                if (filter.docId instanceof ObjectId && !filter.docId.equals(d.docId)) continue;
                                                if (filter.domainId && d.domainId !== filter.domainId) continue;
                                                return d;
                                            }
                                            return null;
                                        },
                                    };
                                }
                                if (name === 'contest.rounds') {
                                    return {
                                        find: (filter: any) => ({
                                            project() {
                                                return this;
                                            },
                                            toArray: async () => {
                                                if (filter.participantKey?.$in) {
                                                    const out: any[] = [];
                                                    for (const pk of filter.participantKey.$in as string[]) {
                                                        const match = /^u:(\d+)$/.exec(String(pk));
                                                        if (!match) continue;
                                                        for (const row of roundsByUid.get(Number(match[1])) || []) {
                                                            out.push({ ...row, participantKey: pk });
                                                        }
                                                    }
                                                    return out;
                                                }
                                                const match = /^u:(\d+)$/.exec(String(filter.participantKey || ''));
                                                if (!match) return [];
                                                return (roundsByUid.get(Number(match[1])) || []).map((row) => ({
                                                    ...row,
                                                    participantKey: filter.participantKey,
                                                }));
                                            },
                                        }),
                                    };
                                }
                                if (name === 'exam.events') {
                                    const eventId = new ObjectId('64a000000000000000000891');
                                    return {
                                        find: (filter: any) => ({
                                            project() {
                                                return this;
                                            },
                                            toArray: async () => (
                                                filter?.contestId instanceof ObjectId && filter.contestId.equals(endedTid)
                                                    ? [{
                                                        _id: eventId,
                                                        domainId: 'course',
                                                        type: 'krypton',
                                                        contestId: endedTid,
                                                        lifecycle: 'scheduled',
                                                    }]
                                                    : []
                                            ),
                                        }),
                                    };
                                }
                                if (name === 'exam.seatAssignmentPublications') {
                                    const eventId = new ObjectId('64a000000000000000000891');
                                    const assignmentId = new ObjectId('64a000000000000000000892');
                                    return {
                                        findOne: async (filter: any) => (
                                            filter?.eventId instanceof ObjectId && filter.eventId.equals(eventId)
                                                ? {
                                                    domainId: 'course',
                                                    eventId,
                                                    revision: 1,
                                                    assignment: { assignmentId, revision: 1, fingerprint: 'f'.repeat(64) },
                                                }
                                                : null
                                        ),
                                    };
                                }
                                if (name === 'exam.seatAssignments') {
                                    const eventId = new ObjectId('64a000000000000000000891');
                                    const assignmentId = new ObjectId('64a000000000000000000892');
                                    const classroomId = new ObjectId('64a000000000000000000893');
                                    return {
                                        findOne: async (filter: any) => (
                                            filter?.eventId instanceof ObjectId && filter.eventId.equals(eventId)
                                                ? {
                                                    _id: assignmentId,
                                                    schemaVersion: 2,
                                                    domainId: 'course',
                                                    eventId,
                                                    revision: 1,
                                                    fingerprint: 'f'.repeat(64),
                                                    assignments: [{ boundUserId: 42, seat: { classroomId, sourceSeatId: 'seat_a12' } }],
                                                    seatFacts: [{ classroomId, sourceSeatId: 'seat_a12', label: 'A-12' }],
                                                }
                                                : null
                                        ),
                                    };
                                }
                                if (name === 'exam.classrooms') {
                                    const classroomId = new ObjectId('64a000000000000000000893');
                                    return {
                                        findOne: async (filter: any) => (
                                            filter?._id instanceof ObjectId && filter._id.equals(classroomId)
                                                ? { _id: classroomId, domainId: 'course', name: '一号机房' }
                                                : null
                                        ),
                                    };
                                }
                                if (name === 'vigil.client_sessions') {
                                    return {
                                        findOne: async ({ vigilSessionId }: { vigilSessionId: string }) => (
                                            vigilSessionId === 'ses_fin' ? { domainId: 'course', uid: 42 } : null
                                        ),
                                        deleteOne: async () => ({ deletedCount: 1 }),
                                        deleteMany: async () => ({ deletedCount: 1 }),
                                    };
                                }
                                return {
                                    find: () => ({ toArray: async () => [] }),
                                    findOne: async () => null,
                                };
                            },
                        },
                    };
                }
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent,
                        usesAcmScoring,
                        get: async (_domainId: string, tid: ObjectId) => contestDocs[tid.toHexString()] || null,
                        getParticipationMode: (doc: any) => doc.participationMode || 'individual',
                        isTeamBatchFinalizationPending: () => false,
                        isClientRequired: (doc: any) => doc.entryMode === 'client_required',
                        isClientFinished: (st: any) => Boolean(st?.clientFinishedAt),
                        getStatus: async (_domainId: string, _tid: ObjectId, uid: number) => statusByUid.get(uid) || null,
                        getMultiStatus: (_domainId: string, query: any) => ({
                            toArray: async () => {
                                const uidList: number[] = Array.isArray(query?.uid?.$in)
                                    ? query.uid.$in
                                    : (typeof query?.uid === 'number' ? [query.uid] : [...statusByUid.keys()]);
                                const rows: any[] = [];
                                for (const u of uidList) {
                                    const st = statusByUid.get(u);
                                    if (!st) continue;
                                    rows.push({
                                        ...st,
                                        uid: u,
                                        ...(query?.docId instanceof ObjectId ? { docId: query.docId } : {}),
                                    });
                                }
                                return rows;
                            },
                        }),
                        markClientFinished: async (_d: string, _tid: ObjectId, uid: number) => {
                            statusByUid.set(uid, { ...(statusByUid.get(uid) || {}), clientFinishedAt: new Date() });
                        },
                        clearClientFinished: async (_d: string, _tid: ObjectId, uid: number) => {
                            const prev = { ...(statusByUid.get(uid) || {}) };
                            delete prev.clientFinishedAt;
                            statusByUid.set(uid, prev);
                        },
                    };
                }
                if (request === '../model/contest-team') return {};
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
                if (request === '../service/student-directory') {
                    return {
                        studentDirectory: () => ({
                            lookupStudent: async (_domainId: string, studentId: string) => ({
                                found: true,
                                userId: studentId === 'S042' ? 42 : 43,
                                domainId: 'course',
                                eligibleContestIds: [], // Global T already passed -> userbind returns []
                                reason: null,
                            }),
                            findStudentRecordByUserId: async (_d: string, uid: number) => (
                                uid === 42 ? { studentId: 'S042', realName: '甲同学' } : null
                            ),
                        }),
                    };
                }
                if (request === '../model/exam-control') {
                    return {
                        getParticipantControl: async (_d: string, _tid: ObjectId, uid: number) => (
                            controlsByUid.get(uid) || {
                                firstEnteredAt: new Date(now - 60 * 60_000),
                                paused: false,
                                pausedAt: null,
                                pausedBy: null,
                                controlVersion: 0,
                                networkWait: { waiting: false, reason: null, since: null, expectedDeadline: null },
                                roundFeedbackFacts: {},
                            }
                        ),
                        listParticipantControls: async () => new Map(
                            [...controlsByUid.entries()].map(([u, v]) => [u, v]),
                        ),
                    };
                }
                if (request === '../model/exam-roster-resolver') {
                    return {
                        resolvePublishedExamSeatRosterForContest: async (_d: string, tid: ObjectId) => (
                            tid.equals(endedTid)
                                ? {
                                    status: 'published',
                                    entries: [
                                        {
                                            uid: 42,
                                            classroomId: 'c1',
                                            classroomName: '一号机房',
                                            sourceSeatId: 'seat_a12',
                                            seatLabel: 'A-12',
                                        },
                                    ],
                                }
                                : { status: 'none' }
                        ),
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        teachTypeForContestDoc: (doc: any) => (doc.rule === 'acm' ? 'acm' : 'exam'),
                        resolveTeachCapabilitiesForContestDoc: async (_d: string, actor: any) => ({
                            canManageExamAnswers: Boolean(actor.hasPriv(42)),
                        }),
                    };
                }
                if (request === '../model/exam-network-execution') return {};
                if (request === '../lib/exam-load') return { logExamLaunch: () => {} };
                if (request === '../lib/vigil-integration-attendance') return { ensureVigilContestParticipation: async () => {} };
                if (request === './paper') return { finalizePaperForUser: async () => [] };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[bridgePath];
            delete require.cache[handlerPath];
            const mod = require(handlerPath);
            await mod.apply({
                Route(name: string, _path: string, ctor: new () => any) {
                    routes.set(name, ctor);
                },
            });
        } finally {
            Module._load = originalLoad;
        }
    });

    beforeEach(() => {
        roundsByUid.clear();
        controlsByUid.clear();
        statusByUid.clear();
        invalidations.length = 0;
        (global as any).Hydro = {
            model: {
                vigilguard: {
                    invalidateLockoutCache(domainId?: string, uid?: number) {
                        invalidations.push({ domainId, uid });
                    },
                    hitsParticipantScope: async () => true,
                },
            },
        };
    });

    after(() => {
        (global as any).Hydro = originalHydro;
        delete require.cache[handlerPath];
        delete require.cache[bridgePath];
        if (savedRosterModule) require.cache[rosterResolverPath] = savedRosterModule;
        else delete require.cache[rosterResolverPath];
        if (savedPaperModule) require.cache[paperHandlerPath] = savedPaperModule;
        else delete require.cache[paperHandlerPath];
    });

    it('includes post-T extended contests in lookup-student while preserving global endAt and attaching studentControl + seatLabel (A03 / X14)', async () => {
        roundsByUid.set(42, [
            {
                roundNo: 1,
                state: 'open',
                startedAt: new Date(now - 55 * 60_000),
                baseDeadlineAt: contestEndAt,
                effectiveDeadlineAt: extendedDeadline,
                closedAt: null,
            },
        ]);
        controlsByUid.set(42, {
            finishRevocation,
            firstEnteredAt: new Date(now - 60 * 60_000),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 2,
            networkWait: { waiting: false, reason: null, since: null, expectedDeadline: null },
            roundFeedbackFacts: {},
        });
        roundsByUid.set(43, [
            {
                roundNo: 1,
                state: 'open',
                startedAt: new Date(now - 55 * 60_000),
                baseDeadlineAt: contestEndAt,
                effectiveDeadlineAt: contestEndAt, // NOT extended
                closedAt: null,
            },
        ]);

        const lookupA = new (routes.get('vigil_lookup_student')!)();
        await lookupA.post({}, 'course', 'S042', '甲同学', endedTid.toHexString());
        expect(lookupA.response.body.found).to.equal(true);
        expect(lookupA.response.body.eligibleContests).to.have.lengthOf(1);
        const entry = lookupA.response.body.eligibleContests[0];
        expect(entry.studentControl.finishRevocation).to.deep.equal(finishRevocation);
        // CRITICAL: global endAt MUST stay T, never overwritten with personal extension!
        expect(new Date(entry.endAt).getTime()).to.equal(contestEndAt.getTime());
        expect(entry.studentControl).to.include({
            effectiveDeadlineAt: extendedDeadline.toISOString(),
            baseDeadlineAt: contestEndAt.toISOString(),
            paused: false,
            controlVersion: 2,
            roundNo: 1,
            seatLabel: 'A-12',
            classroomName: '一号机房',
            canEnterAfterContestEnd: true,
        });

        // Student B (uid 43, not extended) MUST NOT be eligible after T.
        const lookupB = new (routes.get('vigil_lookup_student')!)();
        await lookupB.post({}, 'course', 'S043', '乙同学', endedTid.toHexString());
        expect(lookupB.response.body.eligibleContests).to.deep.equal([]);
    });

    it('serves authoritative single-student control state via /api/vigil/student-control-state', async () => {
        roundsByUid.set(42, [
            {
                roundNo: 1,
                state: 'open',
                startedAt: new Date(now - 55 * 60_000),
                baseDeadlineAt: contestEndAt,
                effectiveDeadlineAt: extendedDeadline,
                closedAt: null,
            },
        ]);
        controlsByUid.set(42, {
            firstEnteredAt: new Date(now - 60 * 60_000),
            paused: true,
            pausedAt: new Date(now - 60_000),
            pausedBy: 2,
            controlVersion: 4,
            networkWait: { waiting: false, reason: null, since: null, expectedDeadline: null },
            roundFeedbackFacts: {},
        });
        const Ctor = routes.get('vigil_student_control_state');
        expect(Ctor).to.be.a('function');
        const h = new Ctor!();
        await h.post({}, 'course', endedTid.toHexString(), 42, 'm_a12');
        expect(h.response.body.ok).to.equal(true);
        expect(h.response.body.studentControl).to.include({
            uid: 42,
            paused: true,
            controlVersion: 4,
            roundNo: 1,
            effectiveDeadlineAt: extendedDeadline.toISOString(),
            seatLabel: 'A-12',
        });
    });

    it('allows reset-student-finish on legacy non-exam-control contests and rejects exam-control contests with HTTP 409 (T10A-05)', async () => {
        const legacyAcmTid = new ObjectId('64a000000000000000000804');
        contestDocs[legacyAcmTid.toHexString()] = {
            _id: legacyAcmTid,
            docId: legacyAcmTid,
            docType: 30,
            domainId: 'course',
            owner: 9,
            maintainer: [],
            title: '个人 ACM 练习',
            rule: 'acm',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: new Date(now - 30 * 60_000),
            endAt: new Date(now + 60 * 60_000),
        };
        try {
            statusByUid.set(42, { clientFinishedAt: new Date(now - 60_000) });
            const acmHandler = new (routes.get('vigil_reset_student_finish')!)();
            await acmHandler.post({}, 'ses_acm', 42, legacyAcmTid.toHexString(), 2);
            expect(acmHandler.response.status ?? 200).to.equal(200);
            expect(acmHandler.response.body.ok).to.equal(true);
            expect(acmHandler.response.body.studentControl.clientFinished).to.equal(false);
            expect(invalidations).to.deep.equal([{ domainId: 'course', uid: 42 }]);

            invalidations.length = 0;
            statusByUid.set(42, { clientFinishedAt: new Date(now - 60_000) });
            const teamHandler = new (routes.get('vigil_reset_student_finish')!)();
            await teamHandler.post({}, 'ses_team', 42, teamTid.toHexString(), 2);
            expect(teamHandler.response.status ?? 200).to.equal(200);
            expect(teamHandler.response.body.ok).to.equal(true);
            expect(invalidations).to.deep.equal([{ domainId: 'course', uid: 42 }]);

            invalidations.length = 0;
            for (const targetTid of [endedTid, legacyExamTid]) {
                statusByUid.set(42, { clientFinishedAt: new Date(now - 60_000) });
                const h = new (routes.get('vigil_reset_student_finish')!)();
                await h.post({}, 'ses_1', 42, targetTid.toHexString(), 2);
                expect(h.response.status).to.equal(409);
                expect(h.response.body.error).to.equal('use_exam_control_undo_hand_in');
                expect(statusByUid.get(42)?.clientFinishedAt).to.be.instanceOf(Date);
                expect(invalidations).to.deep.equal([]);
            }
        } finally {
            delete contestDocs[legacyAcmTid.toHexString()];
        }
    });

    it('projects canManageExamAnswers on VigilAdminExamStudentControlsHandler without relaxing PRIV_EDIT_SYSTEM', async () => {
        const ControlsCtor = routes.get('admin_vigil_exam_student_controls')!;
        // Non-admin rejected at prepare() even if they own the contest (Q23 / Q25 never widens Vigil site gate)
        const nonAdmin = new ControlsCtor();
        nonAdmin.user = { _id: 9, own: () => true, hasPerm: () => true, hasPriv: () => false };
        let denied = false;
        try {
            await nonAdmin.prepare();
        } catch {
            denied = true;
        }
        expect(denied).to.equal(true);

        // Site admin on individual published exam -> canManageExamAnswers = true & examControlSupported = true
        const adminExam = new ControlsCtor();
        await adminExam.prepare();
        await adminExam.get({ domainId: 'course', examId: endedTid.toHexString() }, []);
        expect(adminExam.response.body.canManageExamAnswers).to.equal(true);
        expect(adminExam.response.body.examControlSupported).to.equal(true);
        expect(adminExam.response.body.contestDomainId).to.equal('course');
        expect(adminExam.response.body.contestType).to.equal('exam');
        expect(adminExam.response.body.clientLoginBlockAfterMinutes).to.equal(10);

        // Site admin on team ACM contest -> canManageExamAnswers = false & examControlSupported = false
        const adminTeam = new ControlsCtor();
        await adminTeam.prepare();
        await adminTeam.get({ domainId: 'course', examId: teamTid.toHexString() }, []);
        expect(adminTeam.response.body.canManageExamAnswers).to.equal(false);
        expect(adminTeam.response.body.examControlSupported).to.equal(false);
    });

    it('invalidates lockout cache and returns studentControl on student-finish and batched admin student-controls', async () => {
        roundsByUid.set(42, [
            {
                roundNo: 1,
                state: 'open',
                startedAt: new Date(now - 55 * 60_000),
                baseDeadlineAt: contestEndAt,
                effectiveDeadlineAt: extendedDeadline,
                closedAt: null,
            },
        ]);
        controlsByUid.set(42, {
            firstEnteredAt: new Date(now - 60 * 60_000),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 3,
            networkWait: { waiting: false, reason: null, since: null, expectedDeadline: null },
            roundFeedbackFacts: {},
        });

        const finishHandler = new (routes.get('vigil_student_finish')!)();
        await finishHandler.post({}, 'ses_fin', 42, endedTid.toHexString(), 'student_submit', 'm_a12', 'S042', '甲同学');
        expect(finishHandler.response.body.ok).to.equal(true);
        expect(finishHandler.response.body.studentControl).to.include({
            uid: 42,
            seatLabel: 'A-12',
            controlVersion: 3,
        });
        expect(invalidations).to.deep.equal([{ domainId: 'course', uid: 42 }]);

        const ControlsCtor = routes.get('admin_vigil_exam_student_controls')!;
        const controlsHandler = new ControlsCtor();
        await controlsHandler.prepare();
        await controlsHandler.get({ domainId: 'course', examId: endedTid.toHexString() }, ['42']);
        expect(controlsHandler.response.body.canManageExamAnswers).to.equal(true);
        expect(controlsHandler.response.body.seatRosterStatus).to.equal('published');
        expect(controlsHandler.response.body.byUid['42']).to.include({
            seatLabel: 'A-12',
            classroomName: '一号机房',
            controlVersion: 3,
        });
    });

    it('derives legacy rule=exam retake roundNo via examAttemptsUsed and projects vigilSync status', async () => {
        const StateCtor = routes.get('vigil_student_control_state')!;
        // Unstarted legacy exam (even if status doc has effectiveDeadlineAt override without startAt) -> roundNo MUST be null!
        statusByUid.set(42, { effectiveDeadlineAt: extendedDeadline });
        const unstarted = new StateCtor();
        await unstarted.post({}, 'course', legacyExamTid.toHexString(), 42, 'm_a12');
        expect(unstarted.response.body.studentControl.roundNo).to.equal(null);

        // Active 2nd retake: 1 attempt already used, second attempt currently open -> roundNo = 2
        statusByUid.set(42, {
            startAt: new Date(now - 10 * 60_000),
            examAttemptsUsed: 1,
        });
        const retakeOpen = new StateCtor();
        await retakeOpen.post({}, 'course', legacyExamTid.toHexString(), 42, 'm_a12');
        expect(retakeOpen.response.body.studentControl.roundNo).to.equal(2);
        expect(retakeOpen.response.body.studentControl.roundState).to.equal('open');

        // Finalized 2nd retake: 2 attempts used, paperFinalizedAt set -> roundNo = 2 (closed)
        statusByUid.set(42, {
            startAt: new Date(now - 20 * 60_000),
            paperFinalizedAt: new Date(now - 2 * 60_000),
            examAttemptsUsed: 2,
        });
        const syncUpdatedAt = new Date(now - 30_000);
        controlsByUid.set(42, {
            firstEnteredAt: new Date(now - 60 * 60_000),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 5,
            networkWait: { waiting: false, reason: null, since: null, expectedDeadline: null },
            roundFeedbackFacts: {},
            vigilSync: {
                syncStatus: 'pending',
                stage: 'vigil_sync_failed',
                expectedControlVersion: 5,
                sessionId: null,
                machineId: null,
                clientConfirmed: false,
                deliveryState: null,
                conflictDetail: null,
                errorReason: 'vigil_unreachable',
                httpStatus: 503,
                updatedAt: syncUpdatedAt,
            },
        });
        const retakeClosed = new StateCtor();
        await retakeClosed.post({}, 'course', legacyExamTid.toHexString(), 42, 'm_a12');
        expect(retakeClosed.response.body.studentControl.roundNo).to.equal(2);
        expect(retakeClosed.response.body.studentControl.roundState).to.equal('closed');
        expect(retakeClosed.response.body.studentControl.vigilSync).to.deep.equal({
            syncStatus: 'pending',
            stage: 'vigil_sync_failed',
            expectedControlVersion: 5,
            sessionId: null,
            machineId: null,
            clientConfirmed: false,
            deliveryState: null,
            conflictDetail: null,
            errorReason: 'vigil_unreachable',
            httpStatus: 503,
            updatedAt: syncUpdatedAt.toISOString(),
        });

        // Also exposed via admin batched student-controls for proctor UI!
        const ControlsCtor = routes.get('admin_vigil_exam_student_controls')!;
        const controlsHandler = new ControlsCtor();
        await controlsHandler.prepare();
        await controlsHandler.get({ domainId: 'course', examId: legacyExamTid.toHexString() }, ['42']);
        expect(controlsHandler.response.body.byUid['42'].vigilSync).to.include({
            syncStatus: 'pending',
            expectedControlVersion: 5,
            clientConfirmed: false,
            errorReason: 'vigil_unreachable',
            httpStatus: 503,
        });
    });
});

describe('exam-control post-commit hook invalidates lockout cache and pushes personal deadline to Vigil (LINK.1)', () => {
    const examControlPath = require.resolve('../src/model/exam-control.ts');
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const tid = new ObjectId('64a000000000000000000815');
    const base = new Date('2026-12-28T10:00:00.000Z');
    const cfg = (() => {
        const c = createDraftConfig('exam');
        c.publication = 'published';
        return c;
    })();
    const tdoc: any = {
        _id: tid,
        docId: tid,
        docType: 30,
        domainId: 'course',
        owner: 2,
        maintainer: [],
        title: '钩子联动考试',
        rule: 'exam',
        entryMode: 'client_required',
        vigilEnabled: true,
        setConfig: cfg,
        beginAt: new Date('2026-12-28T08:00:00.000Z'),
        endAt: base,
        clientLoginBlockBeforeMinutes: 30,
        clientLoginBlockAfterMinutes: 10,
    };
    const rounds: any[] = [];
    const controls: any[] = [];
    const ops: any[] = [];
    const sessions: any[] = [];
    const syncCalls: any[] = [];
    const invalidations: Array<{ domainId?: string; uid?: number }> = [];
    let customSyncBehavior: ((payload: any) => Promise<any>) | null = null;
    let examControl: typeof import('../src/model/exam-control');
    const originalHydro = (global as any).Hydro;
    const savedCache = new Map<string, NodeModule | undefined>();

    function makeMemColl(rows: any[]) {
        const matches = (row: any, filter: Record<string, any> = {}) => Object.entries(filter).every(([k, v]) => {
            if (v && typeof v === 'object' && '$ne' in v) return row[k] !== v.$ne;
            if (v instanceof ObjectId && row[k] instanceof ObjectId) return v.equals(row[k]);
            return row[k] === v;
        });
        return {
            find: (filter: Record<string, any> = {}) => {
                const filtered = rows.filter((row) => matches(row, filter));
                return {
                    sort: () => ({ limit: () => ({ toArray: async () => [...filtered] }) }),
                    toArray: async () => [...filtered],
                };
            },
            findOne: async (filter: Record<string, any>) => rows.find((row) => matches(row, filter)) ?? null,
            insertOne: async (doc: any) => {
                rows.push({ ...doc });
                return { insertedId: doc._id };
            },
            updateOne: async (filter: Record<string, any>, update: { $set?: Record<string, any> }) => {
                const row = rows.find((item) => Object.entries(filter).every(([k, v]) => (
                    v instanceof ObjectId && item[k] instanceof ObjectId ? v.equals(item[k]) : item[k] === v
                )));
                if (!row) return { matchedCount: 0 };
                if (update.$set) Object.assign(row, update.$set);
                return { matchedCount: 1 };
            },
        };
    }

    before(() => {
        (global as any).Hydro = {
            model: {
                vigilguard: {
                    invalidateLockoutCache(domainId?: string, uid?: number) {
                        invalidations.push({ domainId, uid });
                    },
                    getLockoutCacheGeneration: () => invalidations.length,
                },
            },
            module: {},
            ui: {},
        };
        const contestPath = require.resolve('../src/model/contest.ts');
        const setRoundPath = require.resolve('../src/model/set-round.ts');
        const permissionsPath = require.resolve('../src/lib/teach-permissions.ts');
        const participationPath = require.resolve('../src/model/contest-participation.ts');
        const documentPath = require.resolve('../src/model/document.ts');
        const oplogPath = require.resolve('../src/model/oplog.ts');

        const stubEntries: Array<[string, unknown]> = [
            [contestPath, {
                get: async () => tdoc,
                isClientRequired: () => true,
                getStatus: async () => ({ clientFinishedAt: new Date('2026-12-28T10:00:00Z'), clientFinishedSessionId: 'ses_deleted_old' }),
                clearClientFinished: async () => {},
                persistSetParticipantStatus: async () => {},
            }],
            [setRoundPath, {
                settleParticipant: async () => undefined,
                listRounds: async () => [...rounds],
                projectParticipantStatus: async () => ({}),
            }],
            [permissionsPath, {
                resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
            }],
            [participationPath, {
                getParticipationMode: () => 'individual',
            }],
            [documentPath, { TYPE_CONTEST: 30, collStatus: makeMemColl([]) }],
            [oplogPath, { log: async () => {} }],
            [bridgePath, {
                syncExamControlChangeWithVigil: async (payload: any) => {
                    syncCalls.push(payload);
                    (global as any).Hydro.model.vigilguard.invalidateLockoutCache(payload.domainId, payload.ojUserId);
                    if (customSyncBehavior) return await customSyncBehavior(payload);
                    return {
                        cacheInvalidated: true,
                        cacheGeneration: invalidations.length,
                        vigilRequired: payload.vigilEnabled,
                        ok: true,
                        stage: 'synced',
                        syncStatus: 'synced',
                        expectedControlVersion: payload.controlVersion,
                        sessionId: 'ses_live',
                        machineId: 'm_1',
                        clientConfirmed: false,
                        deliveryState: 'session_updated',
                    };
                },
            }],
        ];
        for (const [id, exportsObj] of stubEntries) {
            savedCache.set(id, require.cache[id]);
            require.cache[id] = { id, filename: id, loaded: true, exports: exportsObj } as unknown as NodeModule;
        }
        delete require.cache[examControlPath];
        examControl = require(examControlPath);
        examControl.setExamControlDbForTest({
            collection(name: string) {
                if (name === 'contest.rounds') return makeMemColl(rounds) as any;
                if (name === 'contest.examControls') return makeMemColl(controls) as any;
                if (name === 'contest.examControlOps') return makeMemColl(ops) as any;
                if (name === 'contest.examFeedbackFacts') return makeMemColl([]) as any;
                if (name === 'vigil.client_sessions') return makeMemColl(sessions) as any;
                return makeMemColl([]) as any;
            },
        });
    });

    beforeEach(() => {
        rounds.length = 0;
        controls.length = 0;
        ops.length = 0;
        sessions.length = 0;
        syncCalls.length = 0;
        invalidations.length = 0;
        customSyncBehavior = null;
        rounds.push({
            _id: new ObjectId(),
            domainId: 'course',
            tid,
            participantKey: 'u:42',
            roundNo: 1,
            state: 'open',
            startedAt: new Date('2026-12-28T09:00:00.000Z'),
            baseDeadlineAt: base,
            effectiveDeadlineAt: base,
            closedAt: null,
        });
    });

    after(() => {
        examControl?.setExamControlDbForTest(null);
        delete require.cache[examControlPath];
        for (const [id, mod] of savedCache.entries()) {
            if (mod) require.cache[id] = mod;
            else delete require.cache[id];
        }
        (global as any).Hydro = originalHydro;
    });

    it('invokes syncExamControlChangeWithVigil after committing extend_deadline and rejects seat-swapped expectedSessionId (A41)', async () => {
        const actor: any = { _id: 2, own: () => true, hasPerm: () => true, hasPriv: () => true };
        sessions.push({
            vigilSessionId: 'ses_a',
            domainId: 'course',
            contestId: tid,
            uid: 42,
            machineId: 'm_1',
            active: true,
        });

        const res = await examControl.applyExamControlAction({
            domainId: 'course',
            tid,
            actor,
            targetUid: 42,
            operationId: 'op_hook_ext_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 20,
            expectedSessionId: 'ses_a',
            now: new Date('2026-12-28T09:50:00.000Z'),
        });

        expect(res.ok).to.equal(true);
        expect(res.controlVersion).to.equal(1);
        expect(invalidations.length).to.be.greaterThan(0);
        for (const entry of invalidations) {
            expect(entry).to.deep.equal({ domainId: 'course', uid: 42 });
        }
        expect(syncCalls).to.have.lengthOf(1);
        expect(syncCalls[0]).to.include({
            domainId: 'course',
            contestId: tid.toHexString(),
            ojUserId: 42,
            vigilEnabled: true,
            action: 'extend_deadline',
            expectedSessionId: 'ses_a',
            controlVersion: 1,
            roundNo: 1,
        });
        expect(syncCalls[0].effectiveDeadlineAt.toISOString()).to.equal('2026-12-28T10:20:00.000Z');

        // Seat swap: student 99 takes over m_1 -> old expectedSessionId 'ses_a' MUST be rejected before commit!
        sessions.push({
            vigilSessionId: 'ses_b',
            domainId: 'course',
            contestId: tid,
            uid: 99,
            machineId: 'm_1',
            active: true,
        });
        let rejected: unknown = null;
        try {
            await examControl.applyExamControlAction({
                domainId: 'course',
                tid,
                actor,
                targetUid: 42,
                operationId: 'op_hook_ext_2',
                action: 'extend_deadline',
                expectedControlVersion: 1,
                expectedRoundNo: 1,
                extendMinutes: 10,
                expectedSessionId: 'ses_a',
                now: new Date('2026-12-28T09:55:00.000Z'),
            });
        } catch (err) {
            rejected = err;
        }
        expect(rejected).to.be.instanceOf(framework.ValidationError);
        expect(syncCalls).to.have.lengthOf(1);
    });

    it('rejects missing, inactive, expired, or superseded expectedSessionId before commit (P0 A41)', async () => {
        const actor: any = { _id: 2, own: () => true, hasPerm: () => true, hasPriv: () => true };
        const nowTs = new Date('2026-12-28T09:50:00.000Z');

        async function expectRejected(input: Partial<import('../src/model/exam-control').ApplyExamControlInput>) {
            let err: unknown = null;
            try {
                await examControl.applyExamControlAction({
                    domainId: 'course',
                    tid,
                    actor,
                    targetUid: 42,
                    operationId: `op_rej_${Math.random()}`,
                    action: 'extend_deadline',
                    expectedControlVersion: 0,
                    expectedRoundNo: 1,
                    extendMinutes: 10,
                    now: nowTs,
                    ...input,
                });
            } catch (caught) {
                err = caught;
            }
            expect(err).to.be.instanceOf(framework.ValidationError);
        }

        // 1. Non-reopen action with deleted/missing expectedSessionId MUST fail before commit!
        await expectRejected({ expectedSessionId: 'ses_deleted_already' });
        expect(controls).to.have.lengthOf(0);
        expect(syncCalls).to.have.lengthOf(0);

        // 2. Non-reopen action with active: false (transferred/ended) session MUST fail before commit!
        sessions.push({
            vigilSessionId: 'ses_inactive',
            domainId: 'course',
            contestId: tid,
            uid: 42,
            machineId: 'm_1',
            active: false,
        });
        await expectRejected({ expectedSessionId: 'ses_inactive' });
        expect(controls).to.have.lengthOf(0);

        // 3. Non-reopen action with expired expiresAt MUST fail before commit!
        sessions.push({
            vigilSessionId: 'ses_expired',
            domainId: 'course',
            contestId: tid,
            uid: 42,
            machineId: 'm_2',
            active: true,
            expiresAt: new Date('2026-12-28T09:49:00.000Z'),
        });
        await expectRejected({ expectedSessionId: 'ses_expired' });
        expect(controls).to.have.lengthOf(0);

        // 4. Reopen action: closed round with old session deleted AND student already has a DIFFERENT active session -> MUST fail!
        rounds[0].state = 'closed';
        rounds[0].closeReason = 'timeout';
        rounds[0].closedAt = new Date('2026-12-28T10:00:00.000Z');
        sessions.push({
            vigilSessionId: 'ses_new_active',
            domainId: 'course',
            contestId: tid,
            uid: 42,
            machineId: 'm_3',
            active: true,
        });
        await expectRejected({
            action: 'reopen_timeout_round',
            expectedSessionId: 'ses_deleted_old',
            now: new Date('2026-12-28T10:05:00.000Z'),
        });
        expect(controls).to.have.lengthOf(0);

        // 5. Reopen action: closed round with old session deleted and NO other active session -> ALLOWED!
        sessions.length = 0;
        const reopened = await examControl.applyExamControlAction({
            domainId: 'course',
            tid,
            actor,
            targetUid: 42,
            operationId: 'op_reopen_ok_1',
            action: 'reopen_timeout_round',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 15,
            expectedSessionId: 'ses_deleted_old',
            now: new Date('2026-12-28T10:05:00.000Z'),
        });
        expect(reopened.ok).to.equal(true);
        expect(reopened.controlVersion).to.equal(1);
        expect(controls[0].finishRevocation).to.include({
            operationId: 'op_reopen_ok_1', controlVersion: 1, roundNo: 1, sessionId: 'ses_deleted_old',
            closeReason: 'timeout', closedAt: '2026-12-28T10:00:00.000Z',
        });
    });

    it('persists vigilSync outcome monotonically, returns it on applyExamControlAction/snapshot, and exposes it via HTTP handler', async () => {
        const actor: any = { _id: 2, own: () => true, hasPerm: () => true, hasPriv: () => true };
        sessions.push({
            vigilSessionId: 'ses_sync_1',
            domainId: 'course',
            contestId: tid,
            uid: 42,
            machineId: 'm_1',
            active: true,
        });

        // 1. Outbound Vigil sync returns 503 pending -> outcome MUST NOT be discarded!
        customSyncBehavior = async (payload: any) => ({
            cacheInvalidated: true,
            cacheGeneration: invalidations.length,
            vigilRequired: true,
            ok: false,
            stage: 'vigil_sync_failed',
            syncStatus: 'pending',
            expectedControlVersion: payload.controlVersion,
            sessionId: null,
            machineId: null,
            clientConfirmed: false,
            deliveryState: null,
            conflictDetail: null,
            failure: { reason: 'vigil_unreachable', httpStatus: 503, deliveryUnknown: true },
        });
        const r1 = await examControl.applyExamControlAction({
            domainId: 'course',
            tid,
            actor,
            targetUid: 42,
            operationId: 'op_sync_pending_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 10,
            expectedSessionId: 'ses_sync_1',
            now: new Date('2026-12-28T09:50:00.000Z'),
        });
        expect(r1.vigilSync).to.include({
            syncStatus: 'pending',
            stage: 'vigil_sync_failed',
            expectedControlVersion: 1,
            clientConfirmed: false,
            errorReason: 'vigil_unreachable',
            httpStatus: 503,
        });

        // Persisted on examControls & readable via readStudentControlSnapshot!
        const snap1 = await examControl.readStudentControlSnapshot('course', tid, 42, {
            now: new Date('2026-12-28T09:50:00.000Z'),
        });
        expect(snap1.vigilSync).to.include({
            syncStatus: 'pending',
            expectedControlVersion: 1,
            errorReason: 'vigil_unreachable',
            httpStatus: 503,
        });

        // 2. Out-of-order concurrency guard: v2 finishes slowly (failed) while v3 already persisted synced!
        let releaseV2!: () => void;
        const v2Gate = new Promise<void>((resolve) => { releaseV2 = resolve; });
        customSyncBehavior = async (payload: any) => {
            if (payload.controlVersion === 2) {
                await v2Gate;
                return {
                    cacheInvalidated: true,
                    cacheGeneration: invalidations.length,
                    vigilRequired: true,
                    ok: false,
                    stage: 'vigil_sync_failed',
                    syncStatus: 'failed',
                    expectedControlVersion: 2,
                    sessionId: null,
                    machineId: null,
                    clientConfirmed: false,
                    deliveryState: null,
                    conflictDetail: null,
                    failure: { reason: 'vigil_http_error', httpStatus: 500, deliveryUnknown: false },
                };
            }
            return {
                cacheInvalidated: true,
                cacheGeneration: invalidations.length,
                vigilRequired: true,
                ok: true,
                stage: 'synced',
                syncStatus: 'synced',
                expectedControlVersion: payload.controlVersion,
                sessionId: 'ses_sync_1',
                machineId: 'm_1',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            };
        };

        // Start v2 (pauses while HTTP is in flight, AFTER releasing contest/participant lock!)
        const p2 = examControl.applyExamControlAction({
            domainId: 'course',
            tid,
            actor,
            targetUid: 42,
            operationId: 'op_sync_v2',
            action: 'pause',
            expectedControlVersion: 1,
            expectedRoundNo: 1,
            expectedSessionId: 'ses_sync_1',
            now: new Date('2026-12-28T09:51:00.000Z'),
        });
        // Wait until v2 enters HTTP call (controlVersion in DB is now 2)
        while (syncCalls.length < 2) await new Promise((r) => setTimeout(r, 5));

        // Now v3 commits & syncs successfully BEFORE v2's slow HTTP fails!
        const r3 = await examControl.applyExamControlAction({
            domainId: 'course',
            tid,
            actor,
            targetUid: 42,
            operationId: 'op_sync_v3',
            action: 'resume',
            expectedControlVersion: 2,
            expectedRoundNo: 1,
            expectedSessionId: 'ses_sync_1',
            now: new Date('2026-12-28T09:52:00.000Z'),
        });
        expect(r3.vigilSync).to.include({ syncStatus: 'synced', expectedControlVersion: 3 });

        releaseV2();
        await p2;

        // Persisted vigilSync MUST still be v3 'synced' — late v2 failure MUST NOT clobber v3!
        const snap3 = await examControl.readStudentControlSnapshot('course', tid, 42, {
            now: new Date('2026-12-28T09:52:00.000Z'),
        });
        expect(snap3.vigilSync).to.include({
            syncStatus: 'synced',
            expectedControlVersion: 3,
            sessionId: 'ses_sync_1',
            clientConfirmed: false,
        });

        // 3. TeachExamControlActionHandler HTTP response exposes vigilSync cleanly!
        const examControlHandlerPath = require.resolve('../src/handler/exam-control.ts');
        const teachAccessPath = require.resolve('../src/lib/teach-access.ts');
        const serverServicePath = require.resolve('../src/service/server.ts');
        const savedHandler = require.cache[examControlHandlerPath];
        const savedTeachAccess = require.cache[teachAccessPath];
        const savedServer = require.cache[serverServicePath];
        try {
            require.cache[teachAccessPath] = {
                id: teachAccessPath,
                filename: teachAccessPath,
                loaded: true,
                exports: { assertTeachAccess: async () => {} },
            } as unknown as NodeModule;
            require.cache[serverServicePath] = {
                id: serverServicePath,
                filename: serverServicePath,
                loaded: true,
                exports: { Handler: class {} },
            } as unknown as NodeModule;
            delete require.cache[examControlHandlerPath];
            const { TeachExamControlActionHandler } = require(examControlHandlerPath);
            const h = new TeachExamControlActionHandler();
            h.domain = { _id: 'course' };
            h.user = actor;
            h.request = {
                params: { type: 'exam', id: tid.toHexString() },
                body: {
                    operationId: 'op_http_vigil_sync_4',
                    targetUid: 42,
                    action: 'pause',
                    expectedControlVersion: 3,
                    expectedRoundNo: 1,
                    expectedSessionId: 'ses_sync_1',
                },
            };
            h.response = {};
            await h.post();
            expect(h.response.body.ok).to.equal(true);
            expect(h.response.body.vigilSync).to.include({
                syncStatus: 'synced',
                expectedControlVersion: 4,
                clientConfirmed: false,
            });
            expect(h.response.body.result.vigilSync).to.include({
                syncStatus: 'synced',
                expectedControlVersion: 4,
            });
        } finally {
            delete require.cache[examControlHandlerPath];
            if (savedHandler) require.cache[examControlHandlerPath] = savedHandler;
            if (savedTeachAccess) require.cache[teachAccessPath] = savedTeachAccess;
            else delete require.cache[teachAccessPath];
            if (savedServer) require.cache[serverServicePath] = savedServer;
            else delete require.cache[serverServicePath];
        }
    });
});
