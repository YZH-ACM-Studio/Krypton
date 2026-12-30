import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import * as framework from '@hydrooj/framework';
import { ObjectId } from 'mongodb';
import { requirePublishedForStudent } from '../src/lib/set-publication';
import { usesAcmScoring } from '../src/model/contest-participation';

const Module = require('node:module');

(global as unknown as { Hydro: { model: Record<string, unknown>; ui: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= {
    model: {},
    ui: {},
    module: {},
};

function makeBaseNetworkProjection() {
    return {
        requestId: 'exam-network:execution:1:apply',
        idempotencyKey: 'exam-network:execution:1:apply',
        domainId: 'system',
        eventId: '66b800000000000000000901',
        executionId: '66b800000000000000000902',
        executionRevision: 1,
        operation: 'apply',
        activityId: 'exam:66b800000000000000000901',
        networkPolicyRevision: 1,
        policyRef: { id: '66b800000000000000000903', revision: 1, fingerprint: 'a'.repeat(64) },
        targetRef: { id: '66b800000000000000000904', revision: 1, fingerprint: 'b'.repeat(64) },
        hardEndAt: '2026-08-11T08:00:00.000Z',
        projectionRevision: 1,
        dispatchStatus: 'complete',
        summary: { applied: 1 },
        items: [
            {
                commandId: 'examnet_1',
                endpointId: 'ep_one',
                executionSessionId: 'session_one',
                commandRevision: 1,
                command: 'apply_network_policy',
                previousPolicyRevision: null,
                expectedPolicyRevision: 1,
                appliedPolicyRevision: 1,
                status: 'applied',
                createdAt: '2026-08-11T02:00:00+00:00',
                updatedAt: '2026-08-11T02:00:00+00:00',
                expiresAt: '2026-08-11T02:01:00+00:00',
                sentAt: '2026-08-11T02:00:00+00:00',
                appliedAt: '2026-08-11T02:00:01+00:00',
                failedAt: null,
                failureReason: null,
                online: true,
                networkPolicyState: {
                    endpointId: 'ep_one',
                    state: 'applied',
                    reason: 'window_adjusted',
                    activityId: 'exam:66b800000000000000000901',
                    policyRevision: 1,
                    permitRuleCount: 4,
                } as Record<string, unknown>,
            },
        ],
    };
}

function loadBridge() {
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === bridgePath && request === '../model/system') {
            return {
                __esModule: true,
                default: {
                    get: (key: string) => (key === 'vigil.baseUrl' ? 'https://vigil.example.edu/' : 'oj-service-token'),
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[bridgePath];
        return require(bridgePath) as typeof import('../src/service/vigil-bridge');
    } finally {
        Module._load = originalLoad;
    }
}

describe('XSVC-01: parseNetworkState accepts single-machine window fields with strict validation', () => {
    it('accepts windowRevision, baseHardEndAt, and acknowledgedWindowRevision in networkPolicyState', () => {
        const bridge = loadBridge();

        const adjusted = makeBaseNetworkProjection();
        adjusted.items[0].networkPolicyState = {
            endpointId: 'ep_one',
            state: 'applied',
            reason: 'window_adjusted',
            activityId: 'exam:66b800000000000000000901',
            policyRevision: 1,
            windowRevision: 2,
            baseHardEndAt: '2026-08-11T08:00:00.000Z',
            permitRuleCount: 4,
        };
        const parsedAdjusted = bridge.parseVigilExamNetworkProjection(adjusted);
        assert.deepEqual(parsedAdjusted.items[0].networkPolicyState, {
            state: 'applied',
            reason: 'window_adjusted',
            activityId: 'exam:66b800000000000000000901',
            policyRevision: 1,
            windowRevision: 2,
            baseHardEndAt: '2026-08-11T08:00:00.000Z',
            permitRuleCount: 4,
        });

        const released = makeBaseNetworkProjection();
        released.items[0].networkPolicyState = {
            endpointId: 'ep_one',
            state: 'inactive',
            reason: 'window_released',
            permitRuleCount: 0,
            acknowledgedActivityId: 'exam:66b800000000000000000901',
            acknowledgedPolicyRevision: 1,
            acknowledgedWindowRevision: 3,
            acknowledgedCommandId: 'cmd_rel_3',
            acknowledgedCommandRevision: 4,
        };
        const parsedReleased = bridge.parseVigilExamNetworkProjection(released);
        assert.deepEqual(parsedReleased.items[0].networkPolicyState, {
            state: 'inactive',
            reason: 'window_released',
            permitRuleCount: 0,
            acknowledgedActivityId: 'exam:66b800000000000000000901',
            acknowledgedPolicyRevision: 1,
            acknowledgedWindowRevision: 3,
            acknowledgedCommandId: 'cmd_rel_3',
            acknowledgedCommandRevision: 4,
        });
    });

    it('rejects invalid windowRevision, baseHardEndAt, acknowledgedWindowRevision, and unknown keys', () => {
        const bridge = loadBridge();
        const badStates: Array<Record<string, unknown>> = [
            { state: 'applied', windowRevision: -1 },
            { state: 'applied', windowRevision: 1.5 },
            { state: 'applied', windowRevision: '1' },
            { state: 'inactive', acknowledgedWindowRevision: -2 },
            { state: 'inactive', acknowledgedWindowRevision: 2.2 },
            { state: 'applied', baseHardEndAt: '2026-08-11T08:00:00' }, // missing UTC suffix
            { state: 'applied', baseHardEndAt: '2026-08-11T16:00:00+08:00' }, // non-UTC offset
            { state: 'applied', baseHardEndAt: '2026-02-30T08:00:00.000Z' }, // impossible calendar date
            { state: 'applied', baseHardEndAt: 'not-a-timestamp' },
            { state: 'applied', unknownExtraField: true },
        ];
        for (const badState of badStates) {
            const payload = makeBaseNetworkProjection();
            payload.items[0].networkPolicyState = badState;
            assert.throws(
                () => bridge.parseVigilExamNetworkProjection(payload),
                /malformed/i,
                `expected rejection for ${JSON.stringify(badState)}`,
            );
        }
    });
});

function cloneDoc<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map(cloneDoc) as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = cloneDoc(v);
        return out as T;
    }
    return value;
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
    if (a instanceof Date || b instanceof Date) return Number(a) === Number(b);
    return a === b;
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        const actual = doc[key];
        if (
            expected
            && typeof expected === 'object'
            && !(expected instanceof ObjectId)
            && !(expected instanceof Date)
            && !Array.isArray(expected)
        ) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops) {
                const list = ops.$in as unknown[];
                if (!list.some((item) => sameValue(actual, item))) return false;
            }
            if ('$ne' in ops && sameValue(actual, ops.$ne)) return false;
            if ('$lt' in ops && (!(actual instanceof Date) || !(ops.$lt instanceof Date) || actual.getTime() >= ops.$lt.getTime())) return false;
            if ('$gte' in ops && (!(actual instanceof Date) || !(ops.$gte instanceof Date) || actual.getTime() < ops.$gte.getTime())) return false;
            if ('$gt' in ops && (!(actual instanceof Date) || !(ops.$gt instanceof Date) || actual.getTime() <= ops.$gt.getTime())) return false;
            continue;
        }
        if (!sameValue(actual, expected)) return false;
    }
    return true;
}

class TrackedMemoryColl {
    docs: Array<Record<string, unknown>> = [];
    findCalls = 0;
    findOneCalls = 0;
    updateOneCalls = 0;
    updateManyCalls = 0;
    deleteOneCalls = 0;

    async findOne(filter: Record<string, unknown>, options?: { projection?: Record<string, unknown> }) {
        this.findOneCalls += 1;
        const hit = this.docs.find((doc) => matchesFilter(doc, filter));
        if (!hit) return null;
        const copy = cloneDoc(hit);
        const elemMatch = options?.projection?.assignments as { $elemMatch?: { boundUserId?: number } } | undefined;
        if (elemMatch?.$elemMatch && Array.isArray(copy.assignments)) {
            const matched = (copy.assignments as Array<{ boundUserId?: number }>).find(
                (row) => row.boundUserId === elemMatch.$elemMatch!.boundUserId,
            );
            copy.assignments = matched ? [matched] : [];
        }
        return copy;
    }

    find(filter: Record<string, unknown> = {}) {
        this.findCalls += 1;
        let items = this.docs.filter((doc) => matchesFilter(doc, filter)).map(cloneDoc);
        const cursor = {
            project() {
                return cursor;
            },
            sort() {
                return cursor;
            },
            limit(n: number) {
                items = items.slice(0, n);
                return cursor;
            },
            async toArray() {
                return items;
            },
        };
        return cursor;
    }

    async updateOne(
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> },
        options?: { upsert?: boolean },
    ) {
        this.updateOneCalls += 1;
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) {
            if (!options?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            const inserted: Record<string, unknown> = { _id: new ObjectId(), ...cloneDoc(filter) };
            if (update.$setOnInsert) Object.assign(inserted, cloneDoc(update.$setOnInsert));
            if (update.$set) Object.assign(inserted, cloneDoc(update.$set));
            this.docs.push(inserted);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        if (update.$set) Object.assign(this.docs[idx], cloneDoc(update.$set));
        return { matchedCount: 1, modifiedCount: 1 };
    }

    async updateMany(filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }) {
        this.updateManyCalls += 1;
        let count = 0;
        for (const doc of this.docs) {
            if (!matchesFilter(doc, filter)) continue;
            count += 1;
            if (update.$set) Object.assign(doc, cloneDoc(update.$set));
        }
        return { matchedCount: count, modifiedCount: count };
    }

    async deleteOne(filter: Record<string, unknown>) {
        this.deleteOneCalls += 1;
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) return { deletedCount: 0 };
        this.docs.splice(idx, 1);
        return { deletedCount: 1 };
    }
}

describe('XSVC-04, VGL-03, and XSVC-06 in vigil-integration handlers', () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
        while (cleanups.length) cleanups.pop()!();
    });

    function setupIntegrationHarness(options: {
        policyLoadFails?: boolean;
        reconcileFails?: boolean;
        serviceTokenValid?: boolean;
        rosterResolverShouldThrow?: boolean;
    } = {}) {
        const collections = new Map<string, TrackedMemoryColl>();
        const getColl = (name: string) => {
            let c = collections.get(name);
            if (!c) {
                c = new TrackedMemoryColl();
                collections.set(name, c);
            }
            return c;
        };
        const db = { collection: getColl };
        const now = new Date('2026-12-28T02:05:00.000Z');
        const activeTid = new ObjectId('64a000000000000000000a01');
        const schoolId = new ObjectId('64a000000000000000000b01');
        const eventId = new ObjectId('64a000000000000000000c01');
        const executionId = new ObjectId('64a000000000000000000d01');
        const assignmentId = new ObjectId('64a000000000000000000e01');
        const policyId = new ObjectId('64a000000000000000000f01');
        const publishedConfig = { ...createDraftConfig('exam'), publication: 'published' as const };
        const activeTdoc = {
            _id: activeTid,
            docId: activeTid,
            docType: 30,
            domainId: 'course',
            owner: 2,
            maintainer: [],
            title: '实时考场考试',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            setConfig: publishedConfig,
            beginAt: new Date(now.getTime() - 60 * 60_000),
            endAt: new Date(now.getTime() + 60 * 60_000),
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
        };
        getColl('document').docs.push(activeTdoc);

        // Seed 5 ended Vigil contests within the past 7 days
        for (let i = 0; i < 5; i += 1) {
            const endedId = new ObjectId();
            getColl('document').docs.push({
                _id: endedId,
                docId: endedId,
                docType: 30,
                domainId: 'course',
                owner: 2,
                maintainer: [],
                title: `历史结束考试 ${i + 1}`,
                rule: 'exam',
                entryMode: 'client_required',
                vigilEnabled: true,
                setConfig: publishedConfig,
                beginAt: new Date(now.getTime() - (i + 2) * 24 * 60 * 60_000),
                endAt: new Date(now.getTime() - (i + 1) * 24 * 60 * 60_000),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
            });
        }

        // Seed 10 classrooms + 50 students in published V2 seat assignment for activeTid
        const classroomIds = Array.from({ length: 10 }, () => new ObjectId());
        classroomIds.forEach((cid, idx) => {
            getColl('exam.classrooms').docs.push({
                _id: cid,
                domainId: 'course',
                name: `机房 ${idx + 1}`,
            });
        });
        const assignments: Array<{ boundUserId: number; seat: { classroomId: ObjectId; sourceSeatId: string } }> = [];
        const seatFacts: Array<{ classroomId: ObjectId; sourceSeatId: string; label: string }> = [];
        const rosterEntries: Array<{
            uid: number;
            studentRecordId: string | null;
            studentId: string;
            realName: string;
            classroomId: string;
            classroomName: string;
            sourceSeatId: string;
            seatLabel: string;
        }> = [];
        for (let i = 0; i < 50; i += 1) {
            const uid = 1000 + i;
            const roomIdx = i % classroomIds.length;
            const classroomId = classroomIds[roomIdx];
            const sourceSeatId = `seat_${uid}`;
            const seatLabel = `R${roomIdx + 1}-${i + 1}`;
            assignments.push({ boundUserId: uid, seat: { classroomId, sourceSeatId } });
            seatFacts.push({ classroomId, sourceSeatId, label: seatLabel });
            rosterEntries.push({
                uid,
                studentRecordId: null,
                studentId: `S${uid}`,
                realName: `学生${uid}`,
                classroomId: classroomId.toHexString(),
                classroomName: `机房 ${roomIdx + 1}`,
                sourceSeatId,
                seatLabel,
            });
            getColl('contest.rounds').docs.push({
                _id: new ObjectId(),
                domainId: 'course',
                tid: activeTid,
                participantKey: `u:${uid}`,
                roundNo: 1,
                state: 'open',
                startedAt: new Date(now.getTime() - 30 * 60_000),
                baseDeadlineAt: activeTdoc.endAt,
                effectiveDeadlineAt: new Date(activeTdoc.endAt.getTime() + (i === 0 ? 20 * 60_000 : 0)),
                closedAt: null,
            });
            getColl('contest.examControls').docs.push({
                _id: new ObjectId(),
                domainId: 'course',
                tid: activeTid,
                uid,
                firstEnteredAt: new Date(now.getTime() - 35 * 60_000),
                paused: i === 1,
                pausedAt: i === 1 ? now : null,
                pausedBy: i === 1 ? 2 : null,
                controlVersion: i === 0 ? 3 : i === 1 ? 2 : 0,
                networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null, endpointId: null },
                roundFeedbackFacts: {},
            });
        }
        getColl('exam.events').docs.push({
            _id: eventId,
            domainId: 'course',
            type: 'krypton',
            contestId: activeTid,
            schoolId,
            lifecycle: 'scheduled',
            title: '实时考场活动',
        });
        getColl('exam.seatAssignmentPublications').docs.push({
            _id: new ObjectId(),
            domainId: 'course',
            eventId,
            revision: 1,
            assignment: { assignmentId, revision: 1, fingerprint: 'f'.repeat(64) },
        });
        getColl('exam.seatAssignments').docs.push({
            _id: assignmentId,
            schemaVersion: 2,
            domainId: 'course',
            eventId,
            revision: 1,
            fingerprint: 'f'.repeat(64),
            assignments,
            seatFacts,
        });

        let getParticipantControlCalls = 0;
        let listParticipantControlsCalls = 0;
        let getStatusCalls = 0;
        let getMultiStatusCalls = 0;
        let rosterResolverCalls = 0;
        let latchCalls = 0;

        const vigilIntegrationPath = require.resolve('../src/handler/vigil-integration.ts');
        const rosterResolverPath = require.resolve('../src/model/exam-roster-resolver.ts');
        const examNetworkConfigPath = require.resolve('../src/model/exam-network-config.ts');
        const savedIntegration = require.cache[vigilIntegrationPath];
        const savedRoster = require.cache[rosterResolverPath];
        const savedNetConfig = require.cache[examNetworkConfigPath];
        const origLoad = Module._load;
        const origHydro = (global as unknown as { Hydro?: unknown }).Hydro;

        (global as unknown as { Hydro?: unknown }).Hydro = {
            model: { vigilguard: { invalidateLockoutCache: () => undefined } },
            module: {},
            ui: {},
        };

        class MockHandler {
            response: { status?: number; body?: unknown } = { status: 200, body: null };

            request: { headers: Record<string, string>; body: Record<string, unknown>; query: Record<string, unknown>; ip: string } = {
                headers: {},
                body: {},
                query: {},
                ip: '127.0.0.1',
            };

            session: Record<string, unknown> = {};

            user: Record<string, unknown> = {
                _id: 2,
                own: () => false,
                hasPerm: () => false,
                hasPriv: (p: number) => p === 42,
            };

            checkPriv(p: number) {
                if (!(this.user.hasPriv as (v: number) => boolean)(p)) throw new Error('PRIV_DENIED');
            }
        }

        require.cache[rosterResolverPath] = {
            id: rosterResolverPath,
            filename: rosterResolverPath,
            loaded: true,
            exports: {
                resolvePublishedExamSeatRosterForContest: async (_d: string, tid: ObjectId) => {
                    rosterResolverCalls += 1;
                    if (options.rosterResolverShouldThrow) {
                        throw new Error('should_not_rebuild_full_seat_roster');
                    }
                    if (tid.equals(activeTid)) {
                        return {
                            status: 'published',
                            eventId: eventId.toHexString(),
                            eventTitle: '实时考场活动',
                            assignmentId: assignmentId.toHexString(),
                            assignmentRevision: 1,
                            publicationRevision: 1,
                            entries: rosterEntries,
                            warnings: [],
                        };
                    }
                    return { status: 'none' };
                },
            },
        } as unknown as NodeModule;

        require.cache[examNetworkConfigPath] = {
            id: examNetworkConfigPath,
            filename: examNetworkConfigPath,
            loaded: true,
            exports: {
                loadExamPolicyRevisionByFrozenRef: async () => {
                    if (options.policyLoadFails) throw new Error('frozen_policy_unavailable');
                    return { policy: { hosts: ['oj.example.edu'], ips: [], ports: [443] } };
                },
            },
        } as unknown as NodeModule;

        Module._load = function load(request: string, parent: NodeModule | null, isMain: boolean) {
            if (parent?.filename === vigilIntegrationPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: MockHandler,
                        OplogModel: { log: async () => undefined },
                        UserModel: { coll: getColl('user') },
                        DomainModel: {},
                        PRIV: { PRIV_EDIT_SYSTEM: 42, PRIV_USER_PROFILE: 1 },
                        requireServiceToken: () => {
                            if (options.serviceTokenValid === false) throw new Error('SERVICE_TOKEN_DENIED');
                        },
                    };
                }
                if (request === '../service/db') return { __esModule: true, default: db };
                if (request === '../model/document') {
                    return { TYPE_CONTEST: 30, coll: getColl('document'), collStatus: getColl('document.status') };
                }
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent,
                        usesAcmScoring,
                        get: async (_d: string, tid: ObjectId) => getColl('document').findOne({ docId: tid }),
                        getParticipationMode: () => 'individual',
                        isTeamBatchFinalizationPending: () => false,
                        isClientRequired: () => true,
                        isClientFinished: (st: Record<string, unknown> | null) => Boolean(st?.clientFinishedAt),
                        getStatus: async (_d: string, tid: ObjectId, uid: number) => {
                            getStatusCalls += 1;
                            return getColl('document.status').findOne({ docId: tid, uid });
                        },
                        getMultiStatus: (_d: string, query: Record<string, unknown>) => {
                            getMultiStatusCalls += 1;
                            return getColl('document.status').find(query);
                        },
                    };
                }
                if (request === '../model/contest-team') return {};
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
                if (request === '../service/student-directory') {
                    return {
                        studentDirectory: () => ({
                            lookupStudent: async () => ({
                                found: true,
                                userId: 1000,
                                domainId: 'course',
                                eligibleContestIds: [activeTid],
                                reason: null,
                            }),
                        }),
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        teachTypeForContestDoc: () => 'exam',
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
                    };
                }
                if (request === '../model/exam-network-execution') {
                    return { ExamNetworkExecutionError: Error, examNetworkExecutionService: {} };
                }
                if (request === '../lib/exam-load') return { logExamLaunch: () => undefined };
                if (request === '../lib/vigil-integration-attendance') {
                    return { ensureVigilContestParticipation: async () => undefined };
                }
                if (request === '../model/exam-control') {
                    return {
                        computeEffectiveNetworkWait: (ctrl: { networkWait: unknown }) => ctrl.networkWait,
                        getParticipantControl: async (_d: string, tid: ObjectId, uid: number) => {
                            getParticipantControlCalls += 1;
                            const row = await getColl('contest.examControls').findOne({ tid, uid });
                            return row || {
                                firstEnteredAt: null,
                                paused: false,
                                controlVersion: 0,
                                pendingReleaseEndpoints: [],
                                networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null, endpointId: null },
                                networkWindow: null,
                                vigilSync: null,
                            };
                        },
                        listParticipantControls: async (_d: string, tid: ObjectId, uids?: readonly number[]) => {
                            listParticipantControlsCalls += 1;
                            const rows = await getColl('contest.examControls')
                                .find({ tid, ...(uids ? { uid: { $in: [...uids] } } : {}) })
                                .toArray();
                            return new Map(rows.map((r) => [Number(r.uid), r]));
                        },
                        verifyContestSwitchEndpointEligibility: async () => ({
                            eligible: true,
                            networkLockActive: true,
                            isSpare: true,
                            event: { _id: eventId },
                            execution: {
                                _id: executionId,
                                activityId: `exam-event:${eventId.toHexString()}`,
                                schoolId,
                                networkPolicyRevision: 1,
                                hardEndAt: activeTdoc.endAt,
                                policyRef: { id: policyId, revision: 1, fingerprint: 'a'.repeat(64) },
                            },
                            reason: null,
                            message: null,
                        }),
                        reconcileStudentMachineSwitchNetworkLock: async () => {
                            if (options.reconcileFails) throw new Error('window_reconcile_failed');
                            return { active: true, isSpare: true, adjusted: true, releasedEndpoints: [], pendingReleaseEndpoints: [], networkWindow: null };
                        },
                        latchMachineSwitchLockApplyFailed: async () => {
                            latchCalls += 1;
                        },
                        reconcileParticipantNetworkWindowProjection: async () => ({ changed: false }),
                    };
                }
                if (request === '../service/vigil-bridge') {
                    return {
                        buildContestNetworkSyncPayload: () => ({}),
                        classifyVigilBridgeFailure: () => ({ deliveryUnknown: false, reason: 'vigil_http_rejected', errorName: 'Error' }),
                        closeSessionOnVigil: async () => undefined,
                        executeRecordingDelete: async () => ({}),
                        parseVigilExamNetworkProjection: () => ({}),
                        parseVigilSingleMachineWindowProjection: () => ({}),
                        previewRecordingDelete: async () => ({}),
                        syncStudentPersonalDeadlineOnVigil: async () => ({}),
                        verifyAccessTokenWithVigil: async () => ({ valid: false }),
                        vigilProtocolLocalizedMessage: () => undefined,
                    };
                }
            }
            return origLoad.call(this, request, parent, isMain);
        };

        delete require.cache[vigilIntegrationPath];
        const integration = require(vigilIntegrationPath) as typeof import('../src/handler/vigil-integration');
        const routes = new Map<string, { path: string; ctor: new () => any }>();
        integration.apply({
            Route(name: string, path: string, ctor: new () => any) {
                routes.set(name, { path, ctor });
            },
        } as never);

        cleanups.push(() => {
            Module._load = origLoad;
            (global as unknown as { Hydro?: unknown }).Hydro = origHydro;
            if (savedIntegration) require.cache[vigilIntegrationPath] = savedIntegration;
            else delete require.cache[vigilIntegrationPath];
            if (savedRoster) require.cache[rosterResolverPath] = savedRoster;
            else delete require.cache[rosterResolverPath];
            if (savedNetConfig) require.cache[examNetworkConfigPath] = savedNetConfig;
            else delete require.cache[examNetworkConfigPath];
        });

        return {
            db,
            getColl,
            routes,
            activeTid,
            activeTdoc,
            counters: () => ({
                getParticipantControlCalls,
                listParticipantControlsCalls,
                getStatusCalls,
                getMultiStatusCalls,
                rosterResolverCalls,
                latchCalls,
                roundsFindCalls: getColl('contest.rounds').findCalls,
                classroomsFindOneCalls: getColl('exam.classrooms').findOneCalls,
                seatAssignmentsFindOneCalls: getColl('exam.seatAssignments').findOneCalls,
            }),
        };
    }

    it('XSVC-04: pre-checks frozen network policy before activating session so M1 stays active on policy load 503', async () => {
        const harness = setupIntegrationHarness({ policyLoadFails: true });
        const sessionsColl = harness.getColl('vigil.client_sessions');
        const originalExpiresAt = new Date('2026-12-28T10:00:00.000Z');
        sessionsColl.docs.push({
            _id: new ObjectId(),
            sid: 'sid_m1',
            vigilSessionId: 'ses_old_m1',
            domainId: 'course',
            contestId: harness.activeTid,
            uid: 1000,
            machineId: 'ep_m1',
            active: true,
            expiresAt: originalExpiresAt,
        });

        const NotifyCtor = harness.routes.get('vigil_notify_session_opened')!.ctor;
        const handler = new NotifyCtor();
        await handler.post({}, 'ses_new_m2', 1000, 'course', harness.activeTid.toHexString(), 'ep_m2', 2, '1.0.0');

        assert.equal(handler.response.status, 503);
        assert.equal((handler.response.body as { error?: string })?.error, 'exam_network_lock_unavailable');
        // M1 session MUST NEVER have been deactivated, and M2 session MUST NEVER have been inserted
        assert.equal(sessionsColl.updateManyCalls, 0);
        assert.equal(sessionsColl.updateOneCalls, 0);
        const m1 = await sessionsColl.findOne({ vigilSessionId: 'ses_old_m1' });
        assert.equal(m1?.active, true);
        assert.equal((m1?.expiresAt as Date).toISOString(), originalExpiresAt.toISOString());
        assert.equal(await sessionsColl.findOne({ vigilSessionId: 'ses_new_m2' }), null);
        // Controls on M1 must not be overwritten with lock_apply_failed
        assert.equal(harness.counters().latchCalls, 0);
    });

    it('XSVC-04: compensates and restores M1 active session when post-activation window reconcile fails with 503', async () => {
        const harness = setupIntegrationHarness({ reconcileFails: true });
        const sessionsColl = harness.getColl('vigil.client_sessions');
        const originalExpiresAt = new Date('2026-12-28T10:00:00.000Z');
        sessionsColl.docs.push({
            _id: new ObjectId(),
            sid: 'sid_m1',
            vigilSessionId: 'ses_old_m1',
            domainId: 'course',
            contestId: harness.activeTid,
            uid: 1000,
            machineId: 'ep_m1',
            active: true,
            expiresAt: originalExpiresAt,
        });

        const NotifyCtor = harness.routes.get('vigil_notify_session_opened')!.ctor;
        const handler = new NotifyCtor();
        await handler.post({}, 'ses_new_m2', 1000, 'course', harness.activeTid.toHexString(), 'ep_m2', 2, '1.0.0');

        assert.equal(handler.response.status, 503);
        assert.equal((handler.response.body as { error?: string })?.error, 'exam_network_lock_reconcile_failed');
        // M2 session MUST be rolled back, and M1 session MUST be restored to active=true with original expiry!
        assert.equal(await sessionsColl.findOne({ vigilSessionId: 'ses_new_m2' }), null);
        const m1 = await sessionsColl.findOne({ vigilSessionId: 'ses_old_m1' });
        assert.equal(m1?.active, true);
        assert.equal((m1?.expiresAt as Date).toISOString(), originalExpiresAt.toISOString());
    });

    it('VGL-03: POST /api/vigil/student-control-states-batch resolves 50 students via batched $in queries and enforces 1000-uid limit', async () => {
        const harness = setupIntegrationHarness();
        const route = harness.routes.get('vigil_student_control_states_batch');
        assert.ok(route, 'expected POST /api/vigil/student-control-states-batch route to be registered');
        assert.equal(route.path, '/api/vigil/student-control-states-batch');

        const BatchCtor = route.ctor;
        const uids = Array.from({ length: 50 }, (_, idx) => 1000 + idx);
        const handler = new BatchCtor();
        handler.request.body = {
            contestId: harness.activeTid.toHexString(),
            domainId: 'course',
            uids: [...uids, 1000, 1001], // include duplicates to verify dedup
        };
        await handler.post({});

        assert.equal(handler.response.status, 200);
        const body = handler.response.body as { ok: boolean; states: Record<string, any> };
        assert.equal(body.ok, true);
        assert.equal(Object.keys(body.states).length, 50);
        assert.equal(body.states['1000'].controlVersion, 3);
        assert.equal(body.states['1000'].seatLabel, 'R1-1');
        assert.equal(body.states['1000'].classroomName, '机房 1');
        assert.equal(body.states['1001'].paused, true);
        assert.equal(body.states['1001'].seatLabel, 'R2-2');

        // Verify batched O(1) MongoDB queries instead of 50x N+1 queries!
        const c = harness.counters();
        assert.equal(c.getParticipantControlCalls, 0);
        assert.equal(c.listParticipantControlsCalls, 1);
        assert.equal(c.getStatusCalls, 0);
        assert.equal(c.getMultiStatusCalls, 1);
        assert.equal(c.roundsFindCalls, 1);
        assert.equal(c.rosterResolverCalls, 1);

        // Enforce 1000-student limit (after deduplication)
        const tooMany = new BatchCtor();
        tooMany.request.body = {
            contestId: harness.activeTid.toHexString(),
            domainId: 'course',
            uids: Array.from({ length: 1001 }, (_, idx) => idx + 1),
        };
        await tooMany.post({});
        assert.equal(tooMany.response.status, 400);
        assert.equal((tooMany.response.body as { error?: string })?.error, 'student_control_batch_limit_exceeded');
    });

    it('XSVC-06: VigilAdminExamStudentControlsHandler batches controls/rounds/status with $in instead of N+1', async () => {
        const harness = setupIntegrationHarness();
        const ControlsCtor = harness.routes.get('admin_vigil_exam_student_controls')!.ctor;
        const handler = new ControlsCtor();
        await handler.prepare();
        const uids = Array.from({ length: 50 }, (_, idx) => String(1000 + idx));
        await handler.get({ domainId: 'course', examId: harness.activeTid.toHexString() }, uids);

        assert.equal(handler.response.status, 200);
        const body = handler.response.body as { byUid: Record<string, any> };
        assert.equal(Object.keys(body.byUid).length, 50);
        assert.equal(body.byUid['1000'].seatLabel, 'R1-1');
        assert.equal(body.byUid['1001'].paused, true);

        const c = harness.counters();
        assert.equal(c.getParticipantControlCalls, 0);
        assert.equal(c.listParticipantControlsCalls, 1);
        assert.equal(c.getStatusCalls, 0);
        assert.equal(c.getMultiStatusCalls, 1);
        assert.equal(c.roundsFindCalls, 1);
    });

    it('XSVC-06: lookup-student and student-control-state avoid full 500-person seat roster rebuilds across ended contests', async () => {
        const harness = setupIntegrationHarness({ rosterResolverShouldThrow: true });

        // 1. lookup-student scans 1 active + 5 ended contests in the last 7 days:
        //    must NEVER call full resolvePublishedExamSeatRosterForContest and must load only 1 classroom!
        const LookupCtor = harness.routes.get('vigil_lookup_student')!.ctor;
        const lookup = new LookupCtor();
        await lookup.post({}, 'course', 'S1000', '学生1000');
        assert.equal(lookup.response.status, 200);
        const eligible = (lookup.response.body as { eligibleContests: any[] }).eligibleContests;
        assert.equal(eligible.length, 1);
        assert.equal(eligible[0].ojContestId, harness.activeTid.toHexString());
        assert.equal(eligible[0].seatLabel, 'R1-1');
        assert.equal(eligible[0].studentControl.classroomName, '机房 1');
        assert.equal(harness.counters().rosterResolverCalls, 0);
        assert.equal(harness.counters().classroomsFindOneCalls, 1);

        // 2. student-control-state for single uid loads only 1 assignment entry + 1 classroom (0 full roster rebuilds)
        const StateCtor = harness.routes.get('vigil_student_control_state')!.ctor;
        const stateHandler = new StateCtor();
        await stateHandler.post({}, 'course', harness.activeTid.toHexString(), 1001, '');
        assert.equal(stateHandler.response.status, 200);
        const sc = (stateHandler.response.body as { studentControl: any }).studentControl;
        assert.equal(sc.seatLabel, 'R2-2');
        assert.equal(sc.classroomName, '机房 2');
        assert.equal(harness.counters().rosterResolverCalls, 0);
        assert.equal(harness.counters().classroomsFindOneCalls, 2);
    });

    it('BUG-T10-4: lookup-student avoids per-contest getStatus fallback on unattended legacy ended contests', async () => {
        const harness = setupIntegrationHarness();
        const now = new Date('2026-12-28T02:05:00.000Z');
        for (let i = 0; i < 4; i += 1) {
            const legacyEndedId = new ObjectId();
            harness.getColl('document').docs.push({
                _id: legacyEndedId,
                docId: legacyEndedId,
                docType: 30,
                domainId: 'course',
                owner: 2,
                maintainer: [],
                title: `未参赛旧版已结束考试 ${i + 1}`,
                rule: 'exam',
                entryMode: 'client_required',
                vigilEnabled: true,
                beginAt: new Date(now.getTime() - (i + 2) * 24 * 60 * 60_000),
                endAt: new Date(now.getTime() - (i + 1) * 24 * 60 * 60_000),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
            });
        }

        const LookupCtor = harness.routes.get('vigil_lookup_student')!.ctor;
        const lookup = new LookupCtor();
        await lookup.post({}, 'course', 'S1000', '学生1000');
        assert.equal(lookup.response.status, 200);
        const eligible = (lookup.response.body as { eligibleContests: Array<{ ojContestId: string }> }).eligibleContests;
        assert.deepEqual(eligible.map((item) => item.ojContestId), [harness.activeTid.toHexString()]);
        assert.equal(harness.counters().getMultiStatusCalls, 1);
        // Only the 1 eligible active contest reads getStatus inside resolveVigilStudentControlProjection;
        // the 4 unattended legacy ended contests issue 0 fallback getStatus calls (previously 1 + 4 = 5).
        assert.equal(harness.counters().getStatusCalls, 1);
    });
});

describe('OJ-02: dead exports removed from exam-network-config and krypton-vigilguard', () => {
    it('does not export supportsNetworkPolicyWindowCapability or invalidateStudentLockoutCache', () => {
        const netConfigPath = require.resolve('../src/model/exam-network-config.ts');
        const lockoutCachePath = require.resolve('../../krypton-vigilguard/src/lockout-cache.ts');
        const dbPath = require.resolve('../src/service/db.ts');
        const savedDb = require.cache[dbPath];
        if (!savedDb) {
            require.cache[dbPath] = {
                id: dbPath,
                filename: dbPath,
                loaded: true,
                exports: {
                    __esModule: true,
                    default: { collection: () => ({}) },
                },
            } as unknown as NodeModule;
        }
        try {
            delete require.cache[netConfigPath];
            const netConfig = require(netConfigPath) as Record<string, unknown>;
            assert.equal('supportsNetworkPolicyWindowCapability' in netConfig, false);
            assert.equal('REQUIRED_NETWORK_POLICY_WINDOW_COMMANDS' in netConfig, false);

            const lockoutCache = require(lockoutCachePath) as Record<string, unknown>;
            assert.equal('invalidateStudentLockoutCache' in lockoutCache, false);
        } finally {
            delete require.cache[netConfigPath];
            if (!savedDb) delete require.cache[dbPath];
        }
    });
});
