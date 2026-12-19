import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import * as framework from '@hydrooj/framework';
import * as hydroErrors from '../src/error';
import { withDomainLifecycleDeletion } from '../src/model/domain-lifecycle-boundary';
import {
    ExamDomainNotFoundError,
    registerExamDomainExistsCheck,
    withExamEventBoundary,
} from '../src/model/exam-event-boundary';
import {
    allocateExamSeatsSpatially,
    explainExamSeatSpatialAllocation,
    type SpatialAllocationInput,
} from '../src/model/exam-seat-spatial-allocation';
import { ExamClassroomService } from '../src/model/exam-classroom-service';
import {
    CLASSSIGNIN_SOURCE_SYSTEM,
    type ExamClassroomDoc,
} from '../src/lib/classsignin-classroom-migration';
import { canonicalJson, sha256 } from '../src/lib/problem-batch-import';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory, type StudentDirectory, type StudentDirectoryStudent } from '../src/service/student-directory';
import type { ExamEventDoc } from '../src/model/exam-event';
import type { ExamSeatAssignmentV2SeatFact } from '../src/model/exam-seat-assignment';
import type { ExamPreloginTicketDoc } from '../src/model/exam-prelogin';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

(global as unknown as { Hydro?: Record<string, unknown> }).Hydro ||= {
    model: {},
    ui: {},
    lib: {},
    service: {},
    module: { hash: {} },
};
const { PERM } = require('../src/model/builtin') as typeof import('../src/model/builtin');

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function cloneDoc<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map(cloneDoc) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cloneDoc(v)])) as T;
    }
    return value;
}

function sameMongoValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    }
    return left === right;
}

function matchesMongoFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const actual = doc[key];
        if (
            expected &&
            typeof expected === 'object' &&
            !Array.isArray(expected) &&
            !(expected instanceof ObjectId) &&
            !(expected instanceof Date)
        ) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops && Array.isArray(ops.$in)) {
                if (Array.isArray(actual)) {
                    return actual.some((item) => ops.$in && (ops.$in as unknown[]).some((target) => sameMongoValue(item, target)));
                }
                return ops.$in.some((target) => sameMongoValue(actual, target));
            }
            if ('$ne' in ops) return !sameMongoValue(actual, ops.$ne);
        }
        if (Array.isArray(actual) && !Array.isArray(expected)) {
            return actual.some((item) => sameMongoValue(item, expected));
        }
        return sameMongoValue(actual, expected);
    });
}

function makeCanonicalClassroom(opts: {
    _id?: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    name: string;
    sourceSchoolId: string;
    sourceClassroomId: string;
    revisionCount?: number;
    seatCount?: number;
}): ExamClassroomDoc {
    const _id = opts._id ?? new ObjectId();
    const revisionCount = opts.revisionCount ?? 2;
    const seatCount = opts.seatCount ?? 4;
    const createdAt = new Date('2026-08-10T08:00:00.000Z');
    const layoutRevisions = Array.from({ length: revisionCount }, (_, idx) => {
        const revision = idx + 1;
        const seats = Array.from({ length: seatCount }, (__, sIdx) => ({
            sourceSeatId: `seat-${String(sIdx + 1).padStart(2, '0')}`,
            label: `A${sIdx + 1}`,
            x: sIdx * 100,
            y: idx * 50,
            width: 60,
            height: 40,
            rotation: 0,
            status: 'active',
        }));
        const payload = {
            schemaVersion: 1 as const,
            sourceFormat: 'items-v1' as const,
            coordinateSystem: 'cartesian' as const,
            seats,
            decorations: [],
        };
        const fingerprint = sha256(canonicalJson(payload));
        const snapshot = { ...payload, fingerprint };
        const importedAt = new Date(createdAt.getTime() + revision * 1000);
        return {
            revision,
            fingerprint,
            sourceSnapshotAt: importedAt.toISOString(),
            importBatchId: `batch-${revision}`,
            importedAt,
            importedBy: 2,
            snapshot,
        };
    });
    const updatedAt = layoutRevisions[layoutRevisions.length - 1].importedAt;
    return {
        _id,
        domainId: opts.domainId,
        schoolId: opts.schoolId,
        name: opts.name,
        status: 'active',
        sourceSystem: CLASSSIGNIN_SOURCE_SYSTEM,
        sourceSchoolId: opts.sourceSchoolId,
        sourceClassroomId: opts.sourceClassroomId,
        sourceFingerprint: sha256(`${opts.sourceClassroomId}:${revisionCount}`),
        sourceSnapshotAt: updatedAt.toISOString(),
        importBatchId: `batch-${revisionCount}`,
        revision: revisionCount,
        layoutRevision: revisionCount,
        layoutRevisions,
        createdAt,
        createdBy: 2,
        updatedAt,
        updatedBy: 2,
    };
}

describe('Batch 9 PERF-102: ExamSeatAssignmentCollectionHandler Vigil preflight outside boundary and skipped on publish', () => {
    const domainId = 'system';
    const schoolId = new ObjectId('66e100000000000000000001');
    const eventId = new ObjectId('66e100000000000000000002');
    const classroomId = new ObjectId('66e100000000000000000003');
    const seatPlanId = new ObjectId('66e100000000000000000004');
    const rosterId = new ObjectId('66e100000000000000000005');
    const bindingId = new ObjectId('66e100000000000000000006');
    const studentRecordId = new ObjectId('66e100000000000000000007');
    const assignmentId = new ObjectId('66e100000000000000000008');
    const fp = 'a'.repeat(64);
    const seed = 'b'.repeat(64);

    async function setupSeatAssignmentHandler(opts: {
        preflight: (endpointIds: string[]) => Promise<Array<{ endpointId: string; online: boolean }>>;
    }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            lib: {},
            service: {},
            module: { hash: {} },
            model: { user: { getById: async () => null }, contest: { get: async () => ({ owner: 10, maintainer: [] }) } },
        };

        const eventDoc: ExamEventDoc = {
            _id: eventId,
            domainId,
            schoolId,
            title: 'PERF-102 Exam',
            type: 'external',
            lifecycle: 'scheduled',
            startAt: new Date('2026-09-01T01:00:00.000Z'),
            endAt: new Date('2099-09-01T03:00:00.000Z'),
            ownerUid: 10,
            collaboratorUids: [],
            revision: 1,
            auditRef: `exam-event:${eventId.toHexString()}:1`,
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            createdBy: 10,
            updatedAt: new Date('2026-08-01T00:00:00.000Z'),
            updatedBy: 10,
        };
        const seatPlanDoc = {
            _id: seatPlanId,
            schemaVersion: 2 as const,
            domainId,
            eventId,
            schoolId,
            revision: 1,
            fingerprint: fp,
            roster: { rosterId, revision: 1, fingerprint: fp },
            classrooms: [
                {
                    classroomId,
                    layoutRevision: 1,
                    layoutFingerprint: fp,
                    profileRevision: 1,
                    profileFingerprint: fp,
                    candidateSeatIds: ['seat-1'],
                },
            ],
        };
        const rosterDoc = {
            _id: rosterId,
            domainId,
            eventId,
            schoolId,
            revision: 1,
            fingerprint: fp,
            source: { kind: 'manual' as const },
            entries: [{ boundUserId: 101, studentRecordId, studentId: 'S101' }],
        };
        const seatFact: ExamSeatAssignmentV2SeatFact = {
            classroomId,
            sourceSeatId: 'seat-1',
            label: 'A1',
            x: 0,
            y: 0,
            width: 60,
            height: 40,
            rotation: 0,
            layoutStatus: 'active',
            enabled: true,
            facing: 'up',
            disabledReason: null,
            bindingId,
            bindingRevision: 1,
            endpointId: 'ep-1',
            endpointOnline: true,
        };
        const existingAssignment = {
            _id: assignmentId,
            schemaVersion: 2 as const,
            domainId,
            eventId,
            eventRevision: 1,
            schoolId,
            revision: 1,
            auditRef: `exam-seat-assignment:${eventId.toHexString()}:1`,
            seatPlan: { seatPlanId, revision: 1, fingerprint: fp },
            roster: { rosterId, revision: 1, fingerprint: fp },
            classrooms: seatPlanDoc.classrooms,
            participants: [{ boundUserId: 101, studentRecordId, studentId: 'S101', teamId: null, teamRole: null }],
            seatFacts: [seatFact],
            constraints: { strategy: 'maximizeSpacing' as const, lockedAssignments: [], manualAssignments: [] },
            seed,
            algorithmVersion: 'v2',
            assignments: [{ boundUserId: 101, seat: { classroomId, sourceSeatId: 'seat-1' } }],
            explanation: {
                classrooms: [{ classroomId, assignedCount: 1, eligibleSeatCount: 1 }],
                highRiskEdges: [],
                mediumRiskEdges: [],
                splitTeamIds: [],
                skippedSeats: [],
                offlineSeats: [],
                unsetFacingSeats: [],
            },
            previousRevision: null,
            fingerprint: fp,
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            createdBy: 10,
        };

        const createCalls: Array<{ seatFacts: ExamSeatAssignmentV2SeatFact[] }> = [];
        let publishCalls = 0;

        class StubHandler {
            domain = { _id: domainId };
            user = {
                _id: 10,
                parentSchoolId: [schoolId],
                hasPerm: (perm: bigint) => perm === PERM.PERM_CREATE_EXAM_EVENT,
                hasPriv: () => false,
            };

            request: Record<string, unknown> = { ip: '127.0.0.1', path: '/api/admin/exam-events/x/seat-assignments', headers: {}, body: {} };
            response: Record<string, unknown> = { body: undefined };
        }

        const handlerPath = require.resolve('../src/handler/exam-seat-assignment.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedHandler = require.cache[handlerPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[handlerPath];
        delete require.cache[accessPath];

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === 'hydrooj') {
                return { ...framework, ...hydroErrors, Handler: StubHandler, OplogModel: { log: async () => new ObjectId() } };
            }
            if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection: () => ({}) } };
            if (request === '../service/bus') return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] } };
            if (request === '../service/student-directory') {
                return {
                    __esModule: true,
                    studentDirectory: () => ({
                        getSchool: async () => ({ _id: schoolId, name: 'School A' }),
                        listUserGroups: async () => [],
                    }),
                };
            }
            if (request === '../lib/staff-school-scope') {
                return { __esModule: true, resolveStaffSchoolScope: async () => [schoolId] };
            }
            if (request === '../model/exam-event-boundary') {
                return { __esModule: true, withExamEventBoundary };
            }
            if (request === '../model/exam-event') return { __esModule: true, examEventService: { get: async () => eventDoc } };
            if (request === '../model/exam-classroom') {
                return {
                    __esModule: true,
                    examClassroomService: {
                        get: async () => ({ _id: classroomId, schoolId, name: 'Room 1', layoutRevision: 1 }),
                        layout: () => ({
                            snapshot: {
                                fingerprint: fp,
                                seats: [{ sourceSeatId: 'seat-1', label: 'A1', x: 0, y: 0, width: 60, height: 40, rotation: 0, status: 'active' }],
                            },
                        }),
                    },
                };
            }
            if (request === '../model/exam-seat-operational-profile') {
                return {
                    __esModule: true,
                    examSeatOperationalProfileService: {
                        getCurrent: async () => ({
                            schoolId,
                            layoutRevision: 1,
                            layoutFingerprint: fp,
                            revision: 1,
                            fingerprint: fp,
                            entries: [{ sourceSeatId: 'seat-1', enabled: true, facing: 'up', disabledReason: null, note: null }],
                        }),
                    },
                };
            }
            if (request === '../model/endpoint-seat-binding') {
                return {
                    __esModule: true,
                    endpointSeatBindingService: {
                        listClassroomBindings: async () => [
                            { _id: bindingId, status: 'active', endpointId: 'ep-1', sourceSeatId: 'seat-1', revision: 1, schoolId },
                        ],
                    },
                };
            }
            if (request === '../model/exam-seat-plan') {
                const mod = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
                return {
                    ...mod,
                    examSeatPlanService: {
                        latestSeatPlanRevision: async () => seatPlanDoc,
                        getSeatPlanRevision: async () => seatPlanDoc,
                        getRosterRevision: async () => rosterDoc,
                    },
                };
            }
            if (request === '../model/exam-seat-assignment') {
                const mod = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
                return {
                    ...mod,
                    examSeatAssignmentService: {
                        latestRevision: async () => existingAssignment,
                        getRevision: async () => existingAssignment,
                        getPublication: async () => null,
                        newSeed: () => seed,
                        createRevisionV2: async (input: { seatFacts: ExamSeatAssignmentV2SeatFact[]; expectedPreviousRevision: number }) => {
                            createCalls.push({ seatFacts: input.seatFacts });
                            return {
                                assignment: {
                                    ...existingAssignment,
                                    revision: input.expectedPreviousRevision + 1,
                                    seatFacts: input.seatFacts,
                                },
                                diagnostics: [],
                            };
                        },
                        publishRevision: async () => {
                            publishCalls++;
                            return { revision: 1, assignment: { revision: 1, fingerprint: fp } };
                        },
                    },
                };
            }
            if (request === '../model/exam-roster-resolver') {
                return {
                    __esModule: true,
                    assertExamContestAudienceRosterCurrent: async () => undefined,
                    getExamContestAudienceState: async () => 'fixed',
                    resolveExamRosterForEvent: async () => ({ entries: [] }),
                };
            }
            if (request === '../model/exam-seat-assignment-readiness') {
                return { __esModule: true, ExamSeatAssignmentReadinessError: class extends Error {}, inspectCurrentExamSeatAssignmentV2Roster: async () => ({ changed: false, items: [] }) };
            }
            if (request === '../model/contest' || request === '../model/contest-team') {
                return { __esModule: true, get: async () => null, listTeams: async () => [] };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    __esModule: true,
                    classifyVigilBridgeFailure: () => ({ reason: 'vigil_timeout', errorName: 'AbortError' }),
                    preflightExamNetworkOnVigil: opts.preflight,
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();
        try {
            const mod = require(handlerPath) as { apply: (ctx: { Route: (name: string, path: string, cls: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) => void }) => Promise<void> };
            await mod.apply({ Route: (name, _path, cls) => routes.set(name, cls) });
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
        }

        return {
            Collection: routes.get('exam_seat_assignment_collection')!,
            createCalls,
            getPublishCalls: () => publishCalls,
            cleanup: () => {
                (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
            },
        };
    }

    it('publish makes zero Vigil HTTP calls even if Vigil is slow', async () => {
        let preflightCalls = 0;
        const env = await setupSeatAssignmentHandler({
            preflight: async () => {
                preflightCalls++;
                await new Promise(() => undefined);
                return [];
            },
        });
        try {
            const handler = new env.Collection();
            handler.request.body = { action: 'publish', assignmentRevision: 1, expectedPublicationRevision: 0 };
            await handler.post({
                domainId,
                eventId: eventId.toHexString(),
                action: 'publish',
                assignmentRevision: 1,
                expectedPublicationRevision: 0,
            });
            assert.equal(preflightCalls, 0);
            assert.equal(env.getPublishCalls(), 1);
            assert.deepEqual(handler.response.body, { publicationRevision: 1, assignmentRevision: 1 });
        } finally {
            env.cleanup();
        }
    });

    it('generateV2, adjustV2, and rerandomizeV2 run Vigil preflight outside withExamEventBoundary without stalling concurrent event mutations', async () => {
        let preflightStarted = deferred<void>();
        let preflightGate = deferred<Array<{ endpointId: string; online: boolean }>>();
        let preflightCalls = 0;

        const env = await setupSeatAssignmentHandler({
            preflight: async (endpointIds) => {
                preflightCalls++;
                assert.deepEqual(endpointIds, ['ep-1']);
                preflightStarted.resolve();
                return preflightGate.promise;
            },
        });
        try {
            // 1. generateV2
            const gen = new env.Collection();
            gen.request.body = { action: 'generateV2', expectedPreviousRevision: 1, seatPlanRevision: 1, strategy: 'maximizeSpacing' };
            const genPromise = gen.post({
                domainId,
                eventId: eventId.toHexString(),
                action: 'generateV2',
                expectedPreviousRevision: 1,
                seatPlanRevision: 1,
                strategy: 'maximizeSpacing',
            });
            await preflightStarted.promise;
            // Concurrent mutation on the SAME ExamEvent MUST proceed immediately while Vigil HTTP hangs!
            const concurrentDuringGenerate = await withExamEventBoundary(domainId, eventId, async () => 'concurrent_ok');
            assert.equal(concurrentDuringGenerate, 'concurrent_ok');
            preflightGate.resolve([{ endpointId: 'ep-1', online: true }]);
            await genPromise;
            assert.equal(preflightCalls, 1);
            assert.equal(env.createCalls[0].seatFacts[0].endpointOnline, true);

            // 2. rerandomizeV2 with Vigil timeout/failure still degrades gracefully without holding lock
            preflightStarted = deferred<void>();
            preflightGate = deferred<Array<{ endpointId: string; online: boolean }>>();
            const rerand = new env.Collection();
            rerand.request.body = { action: 'rerandomizeV2', baseAssignmentRevision: 1 };
            const rerandPromise = rerand.post({
                domainId,
                eventId: eventId.toHexString(),
                action: 'rerandomizeV2',
                baseAssignmentRevision: 1,
            });
            await preflightStarted.promise;
            const concurrentDuringRerand = await withExamEventBoundary(domainId, eventId, async () => 'concurrent_rerand_ok');
            assert.equal(concurrentDuringRerand, 'concurrent_rerand_ok');
            preflightGate.reject(new Error('5000ms timeout'));
            await rerandPromise;
            assert.equal(preflightCalls, 2);
            assert.equal(env.createCalls[1].seatFacts[0].endpointOnline, null);

            // 3. adjustV2
            preflightStarted = deferred<void>();
            preflightGate = deferred<Array<{ endpointId: string; online: boolean }>>();
            const adj = new env.Collection();
            const mappings = [{ boundUserId: 101, seat: { classroomId: classroomId.toHexString(), sourceSeatId: 'seat-1' } }];
            adj.request.body = { action: 'adjustV2', baseAssignmentRevision: 1, lockedUids: [101], mappings };
            const adjPromise = adj.post({
                domainId,
                eventId: eventId.toHexString(),
                action: 'adjustV2',
                baseAssignmentRevision: 1,
                lockedUids: [101],
                mappings,
            });
            await preflightStarted.promise;
            const concurrentDuringAdjust = await withExamEventBoundary(domainId, eventId, async () => 'concurrent_adjust_ok');
            assert.equal(concurrentDuringAdjust, 'concurrent_adjust_ok');
            preflightGate.resolve([{ endpointId: 'ep-1', online: false }]);
            await adjPromise;
            assert.equal(preflightCalls, 3);
            assert.equal(env.createCalls[2].seatFacts[0].endpointOnline, false);
        } finally {
            env.cleanup();
        }
    });
});

describe('Batch 9 PERF-101: loadTargetPickerSources school scoping, non-truncation >500, integrity cache, and batched bindings', () => {
    it('queries school-scoped index, never drops School C beyond 500 domain rooms, executes <=2 DB queries, caches SHA-256, and still detects tampering', async () => {
        const domainId = 'system';
        const schoolA = new ObjectId('66e200000000000000000001');
        const schoolB = new ObjectId('66e200000000000000000002');
        const schoolC = new ObjectId('66e200000000000000000003');
        const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

        // Populate 520 classrooms in School A + School B (names sorted before School C!) + 5 classrooms in School C
        const classroomDocs: ExamClassroomDoc[] = [];
        for (let i = 0; i < 260; i++) {
            classroomDocs.push(
                makeCanonicalClassroom({
                    domainId,
                    schoolId: schoolA,
                    name: `A-Room-${String(i).padStart(3, '0')}`,
                    sourceSchoolId: uuid(1),
                    sourceClassroomId: uuid(1000 + i),
                    revisionCount: 1,
                    seatCount: 1,
                }),
            );
        }
        for (let i = 0; i < 260; i++) {
            classroomDocs.push(
                makeCanonicalClassroom({
                    domainId,
                    schoolId: schoolB,
                    name: `B-Room-${String(i).padStart(3, '0')}`,
                    sourceSchoolId: uuid(2),
                    sourceClassroomId: uuid(2000 + i),
                    revisionCount: 1,
                    seatCount: 1,
                }),
            );
        }
        const schoolCRooms: ExamClassroomDoc[] = [];
        for (let i = 0; i < 5; i++) {
            const room = makeCanonicalClassroom({
                domainId,
                schoolId: schoolC,
                name: `Z-Room-${String(i).padStart(2, '0')}`,
                sourceSchoolId: uuid(3),
                sourceClassroomId: uuid(3000 + i),
                revisionCount: 3,
                seatCount: 4,
            });
            schoolCRooms.push(room);
            classroomDocs.push(room);
        }

        const bindingNow = new Date('2026-08-10T09:00:00.000Z');
        const makeCanonicalBinding = (opts: {
            classroomId: ObjectId;
            sourceSeatId: string;
            status: 'active' | 'unbound';
            endpointId?: string;
        }): Record<string, unknown> => ({
            _id: new ObjectId(),
            domainId,
            schoolId: schoolC,
            classroomId: opts.classroomId,
            sourceSeatId: opts.sourceSeatId,
            status: opts.status,
            ...(opts.endpointId !== undefined ? { endpointId: opts.endpointId } : {}),
            revision: 1,
            history: [],
            createdAt: bindingNow,
            createdBy: 2,
            updatedAt: bindingNow,
            updatedBy: 2,
        });

        const bindingDocs: Array<Record<string, unknown>> = schoolCRooms.flatMap((room, idx) => [
            makeCanonicalBinding({ classroomId: room._id, sourceSeatId: 'seat-02', status: 'active', endpointId: `ep_schoolC_room${idx}_seat02` }),
            makeCanonicalBinding({ classroomId: room._id, sourceSeatId: 'seat-01', status: 'active', endpointId: `ep_schoolC_room${idx}_seat01` }),
            makeCanonicalBinding({ classroomId: room._id, sourceSeatId: 'seat-03', status: 'unbound' }),
        ]);

        const classroomFilters: Record<string, unknown>[] = [];
        const bindingFilters: Record<string, unknown>[] = [];
        let listClassroomBindingsCalls = 0;

        const classroomColl = {
            createIndex: async () => 'ok',
            findOne: async (filter: Record<string, unknown>) => {
                const found = classroomDocs.find((doc) => matchesMongoFilter(doc as unknown as Record<string, unknown>, filter));
                return found ? cloneDoc(found) : null;
            },
            find: (filter: Record<string, unknown>) => {
                classroomFilters.push(filter);
                let rows = classroomDocs
                    .filter((doc) => matchesMongoFilter(doc as unknown as Record<string, unknown>, filter))
                    .map(cloneDoc);
                const cursor = {
                    sort: () => {
                        rows = [...rows].sort((a, b) => a.name.localeCompare(b.name) || a._id.toHexString().localeCompare(b._id.toHexString()));
                        return cursor;
                    },
                    limit: (n: number) => {
                        rows = rows.slice(0, n);
                        return cursor;
                    },
                    map: <R>(fn: (doc: ExamClassroomDoc) => R) => ({
                        toArray: async () => rows.map(fn),
                    }),
                };
                return cursor;
            },
        };

        const bindingColl = {
            createIndex: async () => 'ok',
            deleteMany: async () => ({ deletedCount: 0 }),
            findOne: async () => null,
            insertOne: async () => ({ insertedId: new ObjectId() }),
            replaceOne: async () => ({ matchedCount: 1, modifiedCount: 1 }),
            find: (filter: Record<string, unknown>) => {
                bindingFilters.push(filter);
                const rows = bindingDocs
                    .filter((doc) => matchesMongoFilter(doc, filter))
                    .map(cloneDoc);
                return { toArray: async () => rows };
            },
        };

        const realClassroomService = new ExamClassroomService(classroomColl as never);
        let layoutCalls = 0;
        const origLayout = realClassroomService.layout.bind(realClassroomService);
        realClassroomService.layout = ((classroom: ExamClassroomDoc, revision?: number) => {
            layoutCalls++;
            return origLayout(classroom, revision);
        }) as typeof realClassroomService.layout;

        const originalLoad = Module._load;
        const bindingModelPath = require.resolve('../src/model/endpoint-seat-binding.ts');
        const savedBindingModel = require.cache[bindingModelPath];
        delete require.cache[bindingModelPath];
        Module._load = function loadBindingModel(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection: () => ({}) } };
            return originalLoad.call(this, request, parent, isMain);
        };
        let EndpointSeatBindingServiceCtor: typeof import('../src/model/endpoint-seat-binding').EndpointSeatBindingService;
        let EndpointSeatBindingErrorCtor: typeof import('../src/model/endpoint-seat-binding').EndpointSeatBindingError;
        try {
            ({
                EndpointSeatBindingService: EndpointSeatBindingServiceCtor,
                EndpointSeatBindingError: EndpointSeatBindingErrorCtor,
            } = require(bindingModelPath) as typeof import('../src/model/endpoint-seat-binding'));
        } finally {
            Module._load = originalLoad;
            if (savedBindingModel) require.cache[bindingModelPath] = savedBindingModel;
            else delete require.cache[bindingModelPath];
        }

        const realBindingService = new EndpointSeatBindingServiceCtor({
            bindings: bindingColl as never,
            windows: bindingColl as never,
            domainExists: async () => true,
            loadClassroomSeats: async () => null,
            loadEndpointOwnership: async () => null,
            resolveActivityReferences: async () => [],
        });
        const origListClassroomBindings = realBindingService.listClassroomBindings.bind(realBindingService);
        realBindingService.listClassroomBindings = (async (d: string, cId: ObjectId) => {
            listClassroomBindingsCalls++;
            return origListClassroomBindings(d, cId);
        }) as typeof realBindingService.listClassroomBindings;

        const handlerPath = require.resolve('../src/handler/exam-network-config.ts');
        const savedHandler = require.cache[handlerPath];
        delete require.cache[handlerPath];

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return { ...framework, ...hydroErrors, Handler: class {} };
                }
                if (request === '../model/exam-classroom') {
                    return { __esModule: true, examClassroomService: realClassroomService };
                }
                if (request === '../model/endpoint-seat-binding') {
                    return {
                        __esModule: true,
                        endpointSeatBindingService: realBindingService,
                    };
                }
                if (request === '../model/exam-event') return { __esModule: true, examEventService: {} };
                if (request === '../model/exam-event-access') return { __esModule: true };
                if (request === '../model/exam-network-config') return { __esModule: true };
                if (request === '../model/exam-network-audit') return { __esModule: true };
                if (request === '../model/exam-network-policy') return { __esModule: true };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let loadTargetPickerSources: typeof import('../src/handler/exam-network-config').loadTargetPickerSources;
        try {
            ({ loadTargetPickerSources } = require(handlerPath) as typeof import('../src/handler/exam-network-config'));
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
        }

        // First read: populates verified classroom cache
        const first = await loadTargetPickerSources(domainId, schoolC);
        assert.equal(first.classrooms.length, 5);
        assert.equal(first.boundEndpoints.length, 10);
        assert.equal(first.boundEndpoints[0].label, 'Z-Room-00 / A1');
        assert.equal(first.boundEndpoints[1].label, 'Z-Room-00 / A2');
        assert.equal(classroomFilters.length, 1);
        assert.equal(bindingFilters.length, 1);
        assert.equal(listClassroomBindingsCalls, 0);
        assert.equal(layoutCalls, 5);
        // Verify exact school-scoped index filter shape (examClassroomSchoolStatus: { domainId, schoolId, status, name })
        assert.deepEqual(Object.keys(classroomFilters[0]).sort(), ['domainId', 'schoolId', 'status']);
        assert.equal((classroomFilters[0].schoolId as ObjectId).toHexString(), schoolC.toHexString());
        assert.equal(classroomFilters[0].status, 'active');
        // Verify single batched $in binding query matching endpointSeatClassroomList
        assert.deepEqual(Object.keys(bindingFilters[0]).sort(), ['classroomId', 'domainId', 'schoolId', 'status']);
        assert.equal(bindingFilters[0].status, 'active');

        // Second read: verifies integrity cache skips synchronous SHA-256 re-verification!
        const origCreateHash = crypto.createHash;
        let sha256Calls = 0;
        (crypto as unknown as { createHash: typeof crypto.createHash }).createHash = ((alg: string, opts?: crypto.HashOptions) => {
            if (alg === 'sha256') sha256Calls++;
            return origCreateHash(alg, opts);
        }) as typeof crypto.createHash;
        try {
            const second = await loadTargetPickerSources(domainId, schoolC);
            assert.deepEqual(second, first);
            assert.equal(sha256Calls, 0);
            assert.equal(classroomFilters.length, 2);
            assert.equal(bindingFilters.length, 2);
        } finally {
            (crypto as unknown as { createHash: typeof crypto.createHash }).createHash = origCreateHash;
        }

        // Malformed active binding row MUST fail closed instead of being silently skipped
        const malformedRow = makeCanonicalBinding({
            classroomId: schoolCRooms[0]._id,
            sourceSeatId: 'seat-04',
            status: 'active',
            endpointId: 'ep_schoolC_malformed01',
        });
        delete malformedRow.history;
        bindingDocs.push(malformedRow);
        await assert.rejects(
            () => loadTargetPickerSources(domainId, schoolC),
            (err: unknown) => err instanceof EndpointSeatBindingErrorCtor && err.reason === 'binding_canonical_invalid',
        );
        bindingDocs.pop();

        // Non-canonical endpointId MUST fail closed with endpoint_invalid
        bindingDocs.push(
            makeCanonicalBinding({
                classroomId: schoolCRooms[0]._id,
                sourceSeatId: 'seat-04',
                status: 'active',
                endpointId: 'bad-ep',
            }),
        );
        await assert.rejects(
            () => loadTargetPickerSources(domainId, schoolC),
            (err: unknown) => err instanceof EndpointSeatBindingErrorCtor && err.reason === 'endpoint_invalid',
        );
        bindingDocs.pop();

        // Duplicate active binding on the same seat MUST fail closed instead of being silently ignored
        bindingDocs.push(
            makeCanonicalBinding({
                classroomId: schoolCRooms[0]._id,
                sourceSeatId: 'seat-01',
                status: 'active',
                endpointId: 'ep_schoolC_dupSeat0001',
            }),
        );
        await assert.rejects(
            () => loadTargetPickerSources(domainId, schoolC),
            (err: unknown) => err instanceof EndpointSeatBindingErrorCtor && err.reason === 'binding_uniqueness_conflict',
        );
        bindingDocs.pop();

        // Duplicate active endpointId across classrooms in the batch MUST fail closed instead of being silently deduplicated
        bindingDocs.push(
            makeCanonicalBinding({
                classroomId: schoolCRooms[1]._id,
                sourceSeatId: 'seat-04',
                status: 'active',
                endpointId: 'ep_schoolC_room0_seat01',
            }),
        );
        await assert.rejects(
            () => loadTargetPickerSources(domainId, schoolC),
            (err: unknown) => err instanceof EndpointSeatBindingErrorCtor && err.reason === 'binding_uniqueness_conflict',
        );
        bindingDocs.pop();

        // In-place DB tampering (same _id, revision, layoutRevision, sourceFingerprint) MUST still fail closed!
        const tamperedTarget = classroomDocs.find((doc) => doc._id.equals(schoolCRooms[0]._id))!;
        (tamperedTarget.layoutRevisions[0].snapshot as unknown as Record<string, unknown>).schema = 'malformed-layout-v1';
        await assert.rejects(
            () => realClassroomService.list(domainId, schoolC, false, 500).toArray(),
            (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'CLASSSIGNIN_CLASSROOM_DATABASE_INVALID',
        );
    });
});

describe('Batch 9 PERF-143: loadExamPreloginPreparation batched queries and zero per-student team mutex serialization', () => {
    const domainId = 'system';
    const eventId = new ObjectId('66e300000000000000000001');
    const schoolA = new ObjectId('66e300000000000000000002');
    const schoolB = new ObjectId('66e300000000000000000003');
    const groupAllowed = new ObjectId('66e300000000000000000004');
    const groupOther = new ObjectId('66e300000000000000000005');
    const contestId = new ObjectId('66e300000000000000000006');
    const assignmentId = new ObjectId('66e300000000000000000007');
    const classroomId = new ObjectId('66e300000000000000000008');
    const fp = 'c'.repeat(64);
    const N = 500;

    async function loadPreloginLoaderWithCounters(config: {
        mode: 'individual' | 'team';
        scopeMode: 'none' | 'schools' | 'groups';
        assign: string[];
        code: string;
        students: StudentDirectoryStudent[];
        statuses: Array<{ uid: number; attend?: number; finished?: boolean }>;
        groupMembers: number[];
        teams: Array<{ teamId: ObjectId; active: boolean; memberUids: number[]; captainUid: number }>;
    }) {
        const counters = {
            contestGet: 0,
            contestGetStatus: 0,
            contestGetMultiStatus: 0,
            userGetById: 0,
            userGetList: 0,
            userListGroup: 0,
            userCollGroupFind: 0,
            findStudentByUserId: 0,
            findStudentsByUserIds: 0,
            hitsParticipantScope: 0,
            teamAssertEligibility: 0,
            teamGetByMember: 0,
            teamListTeams: 0,
        };

        const mappings = config.students.map((st, idx) => ({
            uid: st.boundUserId!,
            studentRecordId: st._id,
            classroomId,
            sourceSeatId: `seat-${idx + 1}`,
            seatKey: `${classroomId.toHexString()}\0seat-${idx + 1}`,
            bindingId: new ObjectId(`66e4000000000000${(idx + 1).toString(16).padStart(8, '0')}`),
            bindingRevision: 1,
            endpointId: `ep-${idx + 1}`,
            facingChanged: false,
        }));

        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            lib: {},
            service: {},
            model: {
                vigilguard: {
                    hitsParticipantScope: async () => {
                        counters.hitsParticipantScope++;
                        return true;
                    },
                },
            },
        };

        const loaderPath = require.resolve('../src/model/exam-prelogin-loader.ts');
        const savedLoader = require.cache[loaderPath];
        delete require.cache[loaderPath];

        const baseDir = new InMemoryStudentDirectory({ students: config.students });
        const countingDir: StudentDirectory = {
            ...baseDir,
            listSchools: (d) => baseDir.listSchools(d),
            getSchool: (d, id) => baseDir.getSchool(d, id),
            listUserGroups: (d, id) => baseDir.listUserGroups(d, id),
            findStudentByUserId: async (d, uid) => {
                counters.findStudentByUserId++;
                return baseDir.findStudentByUserId(d, uid);
            },
            findStudentsByUserIds: async (d, uids) => {
                counters.findStudentsByUserIds++;
                return baseDir.findStudentsByUserIds(d, uids);
            },
            searchBoundStudents: (d, q, l) => baseDir.searchBoundStudents(d, q, l),
            findBoundStudentsByGroupIds: (d, ids) => baseDir.findBoundStudentsByGroupIds(d, ids),
            findStudentsByGroupIds: (d, ids) => baseDir.findStudentsByGroupIds(d, ids),
            loadExamRosterUserbindSnapshot: (d, s, g) => baseDir.loadExamRosterUserbindSnapshot(d, s, g),
            lookupStudent: (d, sid, name, o) => baseDir.lookupStudent(d, sid, name, o),
        };

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (parent?.filename === loaderPath) {
                if (request === './contest') {
                    return {
                        __esModule: true,
                        get: async () => {
                            counters.contestGet++;
                            return {
                                _id: contestId,
                                docId: contestId,
                                domainId,
                                beginAt: new Date('2026-08-12T01:30:00.000Z'),
                                endAt: new Date('2026-08-12T03:00:00.000Z'),
                                clientLoginBlockBeforeMinutes: 60,
                                vigilEnabled: true,
                                entryMode: 'client_required',
                                participationMode: config.mode,
                                assign: config.assign,
                                _code: config.code,
                                participantScopeMode: config.scopeMode,
                                participantSchoolIds: [schoolA],
                                participantGroupIds: [groupAllowed],
                            };
                        },
                        getStatus: async () => {
                            counters.contestGetStatus++;
                            return null;
                        },
                        getMultiStatus: (_d: string, _q: unknown) => {
                            counters.contestGetMultiStatus++;
                            return { toArray: async () => config.statuses };
                        },
                        getParticipationMode: () => config.mode,
                        hasParticipantScope: () => config.scopeMode === 'schools' || config.scopeMode === 'groups',
                        isClientFinished: (status?: { finished?: boolean }) => Boolean(status?.finished),
                        isTeamBatchFinalizationPending: () => false,
                    };
                }
                if (request === './contest-team') {
                    return {
                        __esModule: true,
                        assertContestTeamEligibility: async () => {
                            counters.teamAssertEligibility++;
                        },
                        getTeamByMember: async () => {
                            counters.teamGetByMember++;
                            return null;
                        },
                        listTeams: async () => {
                            counters.teamListTeams++;
                            return config.teams;
                        },
                    };
                }
                if (request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            getById: async () => {
                                counters.userGetById++;
                                return null;
                            },
                            getList: async (_d: string, uids: number[]) => {
                                counters.userGetList++;
                                const out: Record<number, { _id: number; hasPerm: () => boolean }> = {};
                                for (const uid of uids) out[uid] = { _id: uid, hasPerm: () => true };
                                return out;
                            },
                            listGroup: async () => {
                                counters.userListGroup++;
                                return [];
                            },
                            collGroup: {
                                find: () => {
                                    counters.userCollGroupFind++;
                                    return { toArray: async () => [{ domainId, name: 'CS2024', uids: config.groupMembers }] };
                                },
                            },
                        },
                    };
                }
                if (request === './exam-seat-assignment') {
                    return {
                        __esModule: true,
                        isExamSeatAssignmentV2: () => true,
                        examSeatIdentityKey: (seat: { classroomId: ObjectId; sourceSeatId: string }) =>
                            `${seat.classroomId.toHexString()}\0${seat.sourceSeatId}`,
                        examSeatAssignmentService: {
                            getRevision: async () => ({
                                _id: assignmentId,
                                schemaVersion: 2,
                                revision: 1,
                                schoolId: schoolA,
                                eventRevision: 1,
                                fingerprint: fp,
                            }),
                            getPublication: async () => ({
                                revision: 1,
                                assignment: { assignmentId, revision: 1, fingerprint: fp },
                            }),
                        },
                    };
                }
                if (request === './exam-seat-assignment-readiness') {
                    return {
                        __esModule: true,
                        loadCurrentExamSeatAssignmentV2Facts: async () => ({ mappings }),
                        loadCurrentExamSeatAssignmentV2TicketFact: async () => mappings[0],
                    };
                }
                if (request === './exam-classroom') return { __esModule: true, examClassroomService: {} };
                if (request === './endpoint-seat-binding') return { __esModule: true, endpointSeatBindingService: {} };
                if (request === './exam-seat-plan') return { __esModule: true, examSeatPlanService: {}, isExamSeatPlanV2: () => true };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let loaderMod: typeof import('../src/model/exam-prelogin-loader');
        try {
            loaderMod = require(loaderPath) as typeof import('../src/model/exam-prelogin-loader');
        } finally {
            Module._load = originalLoad;
            if (savedLoader) require.cache[loaderPath] = savedLoader;
            else delete require.cache[loaderPath];
        }

        const eventDoc = {
            _id: eventId,
            domainId,
            schoolId: schoolA,
            type: 'krypton' as const,
            contestId,
            lifecycle: 'scheduled' as const,
            startAt: new Date('2026-08-12T01:30:00.000Z'),
            endAt: new Date('2026-08-12T03:00:00.000Z'),
            revision: 1,
        } as ExamEventDoc;

        const preflight = async (subjects: Array<{ endpointId: string }>) =>
            subjects.map((s) => ({
                endpointId: s.endpointId,
                online: true,
                compatible: true,
                serviceVersion: '0.5.0',
                protocolVersion: 2,
                capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                activeSessionId: null,
                resumableSessionId: null,
            }));

        return {
            loaderMod,
            countingDir,
            eventDoc,
            preflight,
            mappings,
            counters,
            cleanup: () => {
                (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
            },
        };
    }

    it('batches 500-student individual prelogin preparation into <=6 batched queries with exact scope/assign/attendance semantics', async () => {
        const uids = Array.from({ length: N }, (_, i) => 2001 + i);
        const students = uids.map((uid, i) =>
            studentRecord({
                _id: new ObjectId(`66e5000000000000${(i + 1).toString(16).padStart(8, '0')}`),
                domainId,
                schoolId: uid === 2002 ? schoolB : schoolA,
                boundUserId: uid,
                groupIds: [groupAllowed],
            }),
        );
        // uid 2003: not in CS2024; uid 2004: matched via synthetic uid assign '2004'; uid 2005: not attended; uid 2006: already finished
        const groupMembers = uids.filter((uid) => uid !== 2003 && uid !== 2004);
        const statuses = uids.map((uid) => ({
            uid,
            attend: uid === 2005 ? 0 : 1,
            finished: uid === 2006,
        }));

        const env = await loadPreloginLoaderWithCounters({
            mode: 'individual',
            scopeMode: 'schools',
            assign: ['CS2024', '2004'],
            code: 'INVITE1',
            students,
            statuses,
            groupMembers,
            teams: [],
        });
        try {
            const prep = await withStudentDirectory(env.countingDir, () =>
                env.loaderMod.loadExamPreloginPreparation(env.eventDoc, 1, env.preflight, new Date('2026-08-12T01:00:00.000Z')),
            );
            assert.equal(prep.items.length, N);
            const byUid = new Map(prep.items.map((item) => [item.uid, item]));
            assert.equal(byUid.get(2001)!.ready, true);
            assert.equal(byUid.get(2002)!.ready, false); // wrong school (scope + school mismatch)
            assert.equal(byUid.get(2003)!.ready, false); // not in CS2024 assign group
            assert.equal(byUid.get(2004)!.ready, true); // synthetic uid assign '2004'
            assert.equal(byUid.get(2005)!.ready, false); // invite code not attended
            assert.equal(byUid.get(2006)!.ready, false); // already finished

            // Verify batched query counts (<= 15 total, zero per-student N+1)
            assert.equal(env.counters.findStudentByUserId, 0);
            assert.equal(env.counters.findStudentsByUserIds, 1);
            assert.equal(env.counters.contestGet, 1);
            assert.equal(env.counters.contestGetStatus, 0);
            assert.equal(env.counters.contestGetMultiStatus, 1);
            assert.equal(env.counters.userGetById, 0);
            assert.equal(env.counters.userGetList, 1);
            assert.equal(env.counters.userListGroup, 0);
            assert.equal(env.counters.userCollGroupFind, 1);
            assert.equal(env.counters.hitsParticipantScope, 0);
            const totalQueries = Object.values(env.counters).reduce((a, b) => a + b, 0);
            assert.ok(totalQueries <= 6, `expected <=6 batched queries, got ${totalQueries}`);

            // Also verify validateExamPreloginTicketsCurrent scales cleanly across 496 ready tickets
            const batchId = new ObjectId('66e600000000000000000001');
            const readyTickets: ExamPreloginTicketDoc[] = env.mappings
                .filter((m) => byUid.get(m.uid)!.ready)
                .map((m) => ({
                    _id: new ObjectId(),
                    batchId,
                    domainId,
                    eventId,
                    eventRevision: 1,
                    assignment: { assignmentId, revision: 1, fingerprint: fp },
                    publicationRevision: 1,
                    uid: m.uid,
                    studentRecordId: m.studentRecordId,
                    sourceSeatId: m.sourceSeatId,
                    bindingId: m.bindingId,
                    bindingRevision: m.bindingRevision,
                    endpointId: m.endpointId,
                    workspace: { kind: 'contest', contestId: contestId.toHexString(), path: `/exam-mode/${contestId.toHexString()}` },
                    nonce: 'd'.repeat(32),
                    ticketDigest: 'e'.repeat(64),
                    issuedAt: new Date('2026-08-12T00:55:00.000Z'),
                    expiresAt: new Date('2026-08-12T01:05:00.000Z'),
                    state: 'issued',
                    redemptionRequestId: null,
                    redeemedAt: null,
                    fingerprint: 'f'.repeat(64),
                }));
            const resumeMap = await withStudentDirectory(env.countingDir, () =>
                env.loaderMod.validateExamPreloginTicketsCurrent(
                    env.eventDoc,
                    readyTickets,
                    env.preflight,
                    new Date('2026-08-12T01:00:00.000Z'),
                ),
            );
            assert.equal(Object.keys(resumeMap).length, readyTickets.length);
        } finally {
            env.cleanup();
        }
    });

    it('batches 500-student team prelogin preparation with one listTeams call and zero per-student team mutex calls', async () => {
        const uids = Array.from({ length: N }, (_, i) => 3001 + i);
        const students = uids.map((uid, i) =>
            studentRecord({
                _id: new ObjectId(`66e7000000000000${(i + 1).toString(16).padStart(8, '0')}`),
                domainId,
                schoolId: schoolA,
                boundUserId: uid,
                groupIds: uid === 3002 ? [groupOther] : [groupAllowed],
            }),
        );
        // Put uids 3001..3498 in 166 active 3-person teams; leave uid 3499 & 3500 without an active team
        const teams: Array<{ teamId: ObjectId; active: boolean; memberUids: number[]; captainUid: number }> = [];
        for (let t = 0; t < 166; t++) {
            const members = [3001 + t * 3, 3002 + t * 3, 3003 + t * 3];
            teams.push({ teamId: new ObjectId(), active: true, memberUids: members, captainUid: members[0] });
        }

        const env = await loadPreloginLoaderWithCounters({
            mode: 'team',
            scopeMode: 'groups',
            assign: [],
            code: '',
            students,
            statuses: [],
            groupMembers: [],
            teams,
        });
        try {
            const prep = await withStudentDirectory(env.countingDir, () =>
                env.loaderMod.loadExamPreloginPreparation(env.eventDoc, 1, env.preflight, new Date('2026-08-12T01:00:00.000Z')),
            );
            const byUid = new Map(prep.items.map((item) => [item.uid, item]));
            assert.equal(byUid.get(3001)!.ready, true);
            assert.equal(byUid.get(3002)!.ready, false); // failed group scope
            assert.equal(byUid.get(3499)!.ready, false); // no active team
            assert.equal(byUid.get(3500)!.ready, false); // no active team

            assert.equal(env.counters.teamListTeams, 1);
            assert.equal(env.counters.teamGetByMember, 0);
            assert.equal(env.counters.teamAssertEligibility, 0);
            assert.equal(env.counters.findStudentByUserId, 0);
            assert.equal(env.counters.findStudentsByUserIds, 1);
            assert.equal(env.counters.contestGet, 1);
            assert.equal(env.counters.contestGetMultiStatus, 1);
            assert.equal(env.counters.userGetList, 1);
            assert.equal(env.counters.hitsParticipantScope, 0);
        } finally {
            env.cleanup();
        }
    });
});

describe('Batch 9 PERF-145: allocateExamSeatsSpatially dense indexing, determinism, short-circuit, and <100ms benchmark', () => {
    function buildSpatialScenario(opts: {
        rooms: number;
        seatsPerRoom: number;
        teams3: number;
        teams2?: number;
        solos?: number;
        strategy: 'maximizeSpacing' | 'minimizeClassrooms';
        fixedCount?: number;
        skipSeat?: boolean;
    }): SpatialAllocationInput {
        const facings: Array<ExamSeatAssignmentV2SeatFact['facing']> = ['up', 'down', 'left', 'right', 'unset'];
        const classrooms = [];
        const seatFacts: ExamSeatAssignmentV2SeatFact[] = [];
        for (let c = 0; c < opts.rooms; c++) {
            const classroomId = new ObjectId(`66e80000000000000000${c.toString(16).padStart(4, '0')}`);
            const candidateSeatIds: string[] = [];
            for (let s = 0; s < opts.seatsPerRoom; s++) {
                const sourceSeatId = `seat-${String(s + 1).padStart(3, '0')}`;
                candidateSeatIds.push(sourceSeatId);
                const disabled = Boolean(opts.skipSeat && c === 0 && s === opts.seatsPerRoom - 1);
                seatFacts.push({
                    classroomId,
                    sourceSeatId,
                    label: `S${s + 1}`,
                    x: (s % 10) * 100,
                    y: Math.floor(s / 10) * 100,
                    width: 60,
                    height: 40,
                    rotation: 0,
                    layoutStatus: 'active',
                    enabled: !disabled,
                    facing: facings[(c * 7 + s) % facings.length],
                    disabledReason: disabled ? 'manual_reserve' : null,
                    bindingId: disabled ? null : new ObjectId(`66e9000000000000${(c * 1000 + s).toString(16).padStart(8, '0')}`),
                    bindingRevision: disabled ? null : 1,
                    endpointId: disabled ? null : `ep-${c}-${s}`,
                    endpointOnline: s % 5 !== 0,
                });
            }
            classrooms.push({
                classroomId,
                layoutRevision: 1,
                layoutFingerprint: 'a'.repeat(64),
                profileRevision: 1,
                profileFingerprint: 'b'.repeat(64),
                candidateSeatIds,
            });
        }
        const participants: SpatialAllocationInput['participants'] = [];
        let uid = 4001;
        for (let t = 0; t < opts.teams3; t++) {
            const teamId = `team3-${String(t + 1).padStart(3, '0')}`;
            for (let m = 0; m < 3; m++) {
                participants.push({
                    boundUserId: uid,
                    studentRecordId: new ObjectId(`66ea000000000000${uid.toString(16).padStart(8, '0')}`),
                    studentId: `STU${uid}`,
                    teamId,
                    teamRole: m === 0 ? 'captain' : 'member',
                });
                uid++;
            }
        }
        for (let t = 0; t < (opts.teams2 ?? 0); t++) {
            const teamId = `team2-${String(t + 1).padStart(3, '0')}`;
            for (let m = 0; m < 2; m++) {
                participants.push({
                    boundUserId: uid,
                    studentRecordId: new ObjectId(`66ea000000000000${uid.toString(16).padStart(8, '0')}`),
                    studentId: `STU${uid}`,
                    teamId,
                    teamRole: m === 0 ? 'captain' : 'member',
                });
                uid++;
            }
        }
        for (let s = 0; s < (opts.solos ?? 0); s++) {
            participants.push({
                boundUserId: uid,
                studentRecordId: new ObjectId(`66ea000000000000${uid.toString(16).padStart(8, '0')}`),
                studentId: `STU${uid}`,
                teamId: null,
                teamRole: null,
            });
            uid++;
        }
        const fixedAssignments: SpatialAllocationInput['fixedAssignments'] = [];
        if (opts.fixedCount && opts.fixedCount > 0) {
            const eligible = seatFacts.filter((s) => s.enabled && s.bindingId !== null);
            for (let i = 0; i < opts.fixedCount; i++) {
                fixedAssignments.push({
                    boundUserId: participants[i].boundUserId,
                    seat: { classroomId: eligible[i].classroomId, sourceSeatId: eligible[i].sourceSeatId },
                });
            }
        }
        return {
            classrooms,
            participants,
            seatFacts,
            strategy: opts.strategy,
            seed: '0123456789abcdef'.repeat(4),
            fixedAssignments,
        };
    }

    it('allocates 10 classrooms x 50 seats (450 participants, 150 teams, minimizeClassrooms) deterministically in <100ms', () => {
        const input = buildSpatialScenario({ rooms: 10, seatsPerRoom: 50, teams3: 150, strategy: 'minimizeClassrooms' });
        // Warm JIT once, then measure
        const first = allocateExamSeatsSpatially(input);
        const start = performance.now();
        const second = allocateExamSeatsSpatially(input);
        const elapsedMs = performance.now() - start;

        assert.equal(first.assignments.length, 450);
        assert.equal(JSON.stringify(first), JSON.stringify(second));
        assert.ok(elapsedMs < 100, `expected <100ms for 450p/150teams allocation, got ${elapsedMs.toFixed(1)}ms`);

        const standaloneExplanation = explainExamSeatSpatialAllocation({
            classrooms: input.classrooms,
            participants: input.participants,
            seatFacts: input.seatFacts,
            assignments: second.assignments,
        });
        assert.equal(JSON.stringify(standaloneExplanation), JSON.stringify(second.explanation));
        assert.equal(
            second.explanation.classrooms.reduce((sum, c) => sum + c.assignedCount, 0),
            450,
        );
    });

    it('short-circuits full-fixed adjustV2 assignments cleanly and preserves mixed team/skipped/fixed invariants', () => {
        const fullFixed = buildSpatialScenario({
            rooms: 10,
            seatsPerRoom: 50,
            teams3: 150,
            strategy: 'minimizeClassrooms',
            fixedCount: 450,
        });
        const t0 = performance.now();
        const fixedResult = allocateExamSeatsSpatially(fullFixed);
        const fixedMs = performance.now() - t0;
        assert.equal(fixedResult.assignments.length, 450);
        assert.ok(fixedMs < 50, `expected full-fixed short-circuit <50ms, got ${fixedMs.toFixed(1)}ms`);
        for (let i = 0; i < 450; i++) {
            assert.equal(fixedResult.assignments[i].boundUserId, fullFixed.fixedAssignments[i].boundUserId);
            assert.equal(fixedResult.assignments[i].seat.sourceSeatId, fullFixed.fixedAssignments[i].seat.sourceSeatId);
        }

        const mixed = buildSpatialScenario({
            rooms: 4,
            seatsPerRoom: 15,
            teams3: 6,
            teams2: 4,
            solos: 10,
            strategy: 'maximizeSpacing',
            fixedCount: 4,
            skipSeat: true,
        });
        const mixedResult = allocateExamSeatsSpatially(mixed);
        assert.equal(mixedResult.assignments.length, 36);
        assert.equal(mixedResult.explanation.skippedSeats.length, 1);
        assert.equal(mixedResult.explanation.skippedSeats[0].reason, 'disabled');
        const uniqueSeats = new Set(mixedResult.assignments.map((a) => `${a.seat.classroomId.toHexString()}\0${a.seat.sourceSeatId}`));
        assert.equal(uniqueSeats.size, 36);
        assert.equal(
            JSON.stringify(
                explainExamSeatSpatialAllocation({
                    classrooms: mixed.classrooms,
                    participants: mixed.participants,
                    seatFacts: mixed.seatFacts,
                    assignments: mixedResult.assignments,
                }),
            ),
            JSON.stringify(mixedResult.explanation),
        );
    });
});

describe('Batch 9 PERF-094: TeamBatchListHandler.get and model/contest-team-batch batched aggregation', () => {
    it('hydrates 20 team batches in <=3 batched MongoDB queries with exact teamCount, memberCount, ownTeam, and pendingInviteCount', async () => {
        const domainId = 'system';
        const actorUid = 50;
        const batchDocs: Array<Record<string, unknown>> = [];
        const teamDocs: Array<Record<string, unknown>> = [];
        const inviteDocs: Array<Record<string, unknown>> = [];

        for (let b = 0; b < 20; b++) {
            const batchId = new ObjectId(`66eb0000000000000000${b.toString(16).padStart(4, '0')}`);
            const status = b < 15 ? 'open' : 'closed';
            const now = new Date('2026-08-15T00:00:00.000Z');
            batchDocs.push({
                _id: batchId,
                batchId,
                domainId,
                name: `Batch ${b}`,
                nameKey: `batch ${b}`,
                description: '',
                status,
                revision: 1,
                createdBy: actorUid,
                createdAt: now,
                updatedAt: now,
                ...(status === 'closed' ? { closedAt: now } : {}),
            });
            // Create (b % 5) + 1 active teams plus 1 inactive team per batch
            const activeCount = (b % 5) + 1;
            for (let t = 0; t < activeCount; t++) {
                const memberCount = (t % 3) + 1;
                const memberUids =
                    b % 2 === 0 && t === 0
                        ? [actorUid, 10000 + b * 100 + t * 10 + 1]
                        : Array.from({ length: memberCount }, (_, m) => 20000 + b * 100 + t * 10 + m);
                teamDocs.push({
                    _id: new ObjectId(),
                    teamId: new ObjectId(),
                    batchId,
                    domainId,
                    name: `Team ${b}-${t}`,
                    nameKey: `team ${b}-${t}`,
                    description: '',
                    captainUid: memberUids[0],
                    memberUids,
                    managementMode: 'self',
                    revision: 1,
                    active: true,
                    createdBy: memberUids[0],
                    createdAt: now,
                    updatedAt: now,
                });
            }
            teamDocs.push({
                _id: new ObjectId(),
                teamId: new ObjectId(),
                batchId,
                domainId,
                name: `Inactive ${b}`,
                nameKey: `inactive ${b}`,
                description: '',
                captainUid: 99999,
                memberUids: [99999, 99998],
                managementMode: 'self',
                revision: 2,
                active: false,
                createdBy: 99999,
                createdAt: now,
                updatedAt: now,
            });
            // Pending invites for actorUid on open batches AND one stale pending invite on closed batch (must be ignored!)
            const inviteCount = b % 3;
            for (let inv = 0; inv < inviteCount; inv++) {
                inviteDocs.push({
                    _id: new ObjectId(),
                    inviteId: new ObjectId(),
                    batchId,
                    teamId: new ObjectId(),
                    domainId,
                    inviterUid: 80000 + inv,
                    inviteeUid: actorUid,
                    teamRevision: 1,
                    status: 'pending',
                    createdAt: now,
                    updatedAt: now,
                });
            }
        }

        const counts = {
            teamFind: 0,
            teamCountDocuments: 0,
            teamAggregate: 0,
            inviteCountDocuments: 0,
            inviteAggregate: 0,
        };

        function makeCollection(docs: Array<Record<string, unknown>>, kind: 'batch' | 'team' | 'invite') {
            return {
                find: (filter: Record<string, unknown> = {}) => {
                    if (kind === 'team') counts.teamFind++;
                    const rows = docs.filter((doc) => matchesMongoFilter(doc, filter)).map(cloneDoc);
                    const cursor = {
                        sort: () => cursor,
                        project: () => cursor,
                        toArray: async () => rows,
                    };
                    return cursor;
                },
                countDocuments: async (filter: Record<string, unknown> = {}) => {
                    if (kind === 'team') counts.teamCountDocuments++;
                    if (kind === 'invite') counts.inviteCountDocuments++;
                    return docs.filter((doc) => matchesMongoFilter(doc, filter)).length;
                },
                aggregate: (pipeline: Array<Record<string, unknown>>) => ({
                    toArray: async () => {
                        if (kind === 'team') counts.teamAggregate++;
                        if (kind === 'invite') counts.inviteAggregate++;
                        const matchStage = (pipeline[0]?.$match ?? {}) as Record<string, unknown>;
                        const groupStage = (pipeline[1]?.$group ?? {}) as Record<string, unknown>;
                        const matched = docs.filter((doc) => matchesMongoFilter(doc, matchStage));
                        const groups = new Map<string, { _id: unknown; rows: Array<Record<string, unknown>> }>();
                        for (const row of matched) {
                            const groupIdSpec = groupStage._id;
                            const idVal =
                                typeof groupIdSpec === 'string' && groupIdSpec.startsWith('$')
                                    ? row[groupIdSpec.slice(1)]
                                    : groupIdSpec;
                            const key = idVal instanceof ObjectId ? idVal.toHexString() : String(idVal);
                            let entry = groups.get(key);
                            if (!entry) {
                                entry = { _id: idVal, rows: [] };
                                groups.set(key, entry);
                            }
                            entry.rows.push(row);
                        }
                        return [...groups.values()].map(({ _id, rows }) => {
                            const out: Record<string, unknown> = { _id };
                            for (const [field, expr] of Object.entries(groupStage)) {
                                if (field === '_id') continue;
                                const sumSpec = (expr as { $sum?: unknown }).$sum;
                                if (sumSpec === 1) {
                                    out[field] = rows.length;
                                } else if (sumSpec && typeof sumSpec === 'object' && '$size' in sumSpec) {
                                    const arrField = String((sumSpec as { $size: string }).$size).slice(1);
                                    out[field] = rows.reduce((acc, r) => acc + (Array.isArray(r[arrField]) ? r[arrField].length : 0), 0);
                                } else if (sumSpec && typeof sumSpec === 'object' && '$cond' in sumSpec) {
                                    const [cond, thenBranch, elseBranch] = (sumSpec as { $cond: [unknown, unknown, unknown] }).$cond;
                                    const isArrayField =
                                        cond && typeof cond === 'object' && '$isArray' in cond
                                            ? String((cond as { $isArray: string }).$isArray).slice(1)
                                            : null;
                                    const sizeField =
                                        thenBranch && typeof thenBranch === 'object' && '$size' in thenBranch
                                            ? String((thenBranch as { $size: string }).$size).slice(1)
                                            : null;
                                    out[field] = rows.reduce((acc, r) => {
                                        if (isArrayField && sizeField && Array.isArray(r[isArrayField])) {
                                            return acc + (r[sizeField] as unknown[]).length;
                                        }
                                        return acc + (typeof elseBranch === 'number' ? elseBranch : 0);
                                    }, 0);
                                }
                            }
                            return out;
                        });
                    },
                }),
            };
        }

        const collections: Record<string, unknown> = {
            'contest.teamBatches': makeCollection(batchDocs, 'batch'),
            'contest.teamBatchTeams': makeCollection(teamDocs, 'team'),
            'contest.teamBatchInvites': makeCollection(inviteDocs, 'invite'),
            record: makeCollection([], 'batch'),
        };

        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = { model: {} };
        const modelPath = require.resolve('../src/model/contest-team-batch.ts');
        const handlerPath = require.resolve('../src/handler/contest-team-batch.ts');
        const savedModel = require.cache[modelPath];
        const savedHandler = require.cache[handlerPath];
        delete require.cache[modelPath];
        delete require.cache[handlerPath];

        class StubHandler {
            domain = { _id: domainId };
            user = {
                _id: actorUid,
                hasPerm: (perm: bigint) => perm === PERM.PERM_EDIT_CONTEST,
                hasPriv: () => false,
            };

            response: Record<string, unknown> = {};
            async paginate(cursor: { toArray: () => Promise<unknown[]> }, _page: number, pageSize: number) {
                const rows = await cursor.toArray();
                return [rows.slice(0, pageSize), 1, rows.length];
            }

            url(name: string) {
                return `/${name}`;
            }
        }

        let modelMod!: typeof import('../src/model/contest-team-batch');
        let handlerMod!: typeof import('../src/handler/contest-team-batch');
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === modelPath) {
                if (request === '../service/db') return { __esModule: true, default: { collection: (name: string) => collections[name] } };
                if (request === './contest' || request === './contest-team' || request === './document' || request === './oplog' || request === './user') {
                    return { __esModule: true, default: {} };
                }
                if (request === './contest-participation') return { __esModule: true, teamScoringFilter: () => ({}) };
            }
            if (parent?.filename === handlerPath) {
                if (request === '../model/contest-team-batch') return modelMod;
                if (request === '../lib/team-user') {
                    return {
                        __esModule: true,
                        getPublicTeamUsers: async () => ({ [String(actorUid)]: { _id: actorUid, displayName: 'Coach' } }),
                        searchPublicTeamUsers: async () => [],
                    };
                }
                if (request === '../model/message') return { __esModule: true, default: {} };
                if (request === '../service/server') {
                    return {
                        __esModule: true,
                        Handler: StubHandler,
                        param: () => (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                        Types: framework.Types,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            modelMod = require(modelPath) as typeof import('../src/model/contest-team-batch');
            handlerMod = require(handlerPath) as typeof import('../src/handler/contest-team-batch');
        } finally {
            Module._load = originalLoad;
            if (savedModel) require.cache[modelPath] = savedModel;
            else delete require.cache[modelPath];
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
        }

        const ListHandlerCtor = handlerMod.TeamBatchListHandler as unknown as new () => StubHandler & {
            get: (domainId: string, page?: number) => Promise<void>;
        };
        const handler = new ListHandlerCtor();
        await handler.get(domainId, 1);

        // Summary hydration MUST use <=3 MongoDB queries (1 team aggregate + 1 team find + 1 invite aggregate)
        assert.equal(counts.teamAggregate, 1);
        assert.equal(counts.teamFind, 1);
        assert.equal(counts.inviteAggregate, 1);
        assert.equal(counts.teamCountDocuments, 0);
        assert.equal(counts.inviteCountDocuments, 0);

        const body = handler.response.body as {
            batches: Array<{
                batchId: ObjectId;
                status: string;
                teamCount: number;
                memberCount: number;
                ownTeam: { name: string } | null;
                pendingInviteCount: number;
            }>;
        };
        assert.equal(body.batches.length, 20);
        for (let b = 0; b < 20; b++) {
            const row = body.batches[b];
            const activeTeams = teamDocs.filter((t) => (t.batchId as ObjectId).equals(row.batchId) && t.active === true);
            const expectedMembers = activeTeams.reduce((sum, t) => sum + (t.memberUids as number[]).length, 0);
            assert.equal(row.teamCount, activeTeams.length);
            assert.equal(row.memberCount, expectedMembers);
            assert.equal(row.ownTeam !== null, b % 2 === 0);
            assert.equal(row.pendingInviteCount, b < 15 ? b % 3 : 0);
        }

        // Verify countBatchMembers uses aggregate (0 teamFind) and listClosedBatches uses 1 aggregate for all 5 closed batches
        counts.teamFind = 0;
        counts.teamAggregate = 0;
        const firstBatchId = batchDocs[0].batchId as ObjectId;
        const memberCount = await modelMod.countBatchMembers(domainId, firstBatchId);
        assert.equal(memberCount, body.batches[0].memberCount);
        assert.equal(counts.teamFind, 0);
        assert.equal(counts.teamAggregate, 1);

        counts.teamAggregate = 0;
        const closed = await modelMod.listClosedBatches(domainId);
        assert.equal(closed.length, 5);
        assert.equal(counts.teamAggregate, 1);
        assert.equal(counts.teamFind, 0);
        assert.equal(counts.teamCountDocuments, 0);
    });
});

describe('Batch 9 ARCH-058: withExamEventBoundary and exam write services fenced by withDomainLifecycleMutation', () => {
    function makeMemoryCollection<T extends Record<string, unknown>>(opts: { onInsert?: (doc: T) => Promise<void> } = {}) {
        const docs: T[] = [];
        return {
            docs,
            createIndex: async () => 'ok',
            findOne: async (filter: Record<string, unknown>) => {
                const found = docs.find((d) => matchesMongoFilter(d, filter));
                return found ? cloneDoc(found) : null;
            },
            find: (filter: Record<string, unknown>) => {
                const rows = docs.filter((d) => matchesMongoFilter(d, filter)).map(cloneDoc);
                const cursor = { sort: () => cursor, limit: () => cursor, toArray: async () => rows };
                return cursor;
            },
            insertOne: async (doc: T) => {
                if (opts.onInsert) await opts.onInsert(doc);
                docs.push(cloneDoc(doc));
                return { insertedId: doc._id };
            },
            findOneAndUpdate: async () => null,
            deleteMany: async (filter: Record<string, unknown>) => {
                let deletedCount = 0;
                for (let i = docs.length - 1; i >= 0; i--) {
                    if (matchesMongoFilter(docs[i], filter)) {
                        docs.splice(i, 1);
                        deletedCount++;
                    }
                }
                return { deletedCount };
            },
        };
    }

    it('waits for in-flight assignRevision inside withExamEventBoundary before DomainModel.del cleanup and rejects post-delete writes with zero orphans', async () => {
        const domainId = 'd1-arch-058';
        const schoolId = new ObjectId('66ec00000000000000000001');
        const eventId = new ObjectId('66ec00000000000000000002');
        const templateId = new ObjectId('66ec00000000000000000003');
        const liveDomains = new Set<string>([domainId]);
        const domainExists = async (d: string) => liveDomains.has(d);

        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = { model: {} };
        const eventPath = require.resolve('../src/model/exam-event.ts');
        const configPath = require.resolve('../src/model/exam-network-config.ts');
        const savedEvent = require.cache[eventPath];
        const savedConfig = require.cache[configPath];
        delete require.cache[eventPath];
        delete require.cache[configPath];

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if ((parent?.filename === eventPath || parent?.filename === configPath) && request === '../service/db') {
                return { __esModule: true, default: { collection: () => makeMemoryCollection() } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let ExamEventService: typeof import('../src/model/exam-event').ExamEventService;
        let ExamEventError: typeof import('../src/model/exam-event').ExamEventError;
        let ExamNetworkConfigService: typeof import('../src/model/exam-network-config').ExamNetworkConfigService;
        let ExamNetworkConfigError: typeof import('../src/model/exam-network-config').ExamNetworkConfigError;
        try {
            ({ ExamEventService, ExamEventError } = require(eventPath) as typeof import('../src/model/exam-event'));
            ({ ExamNetworkConfigService, ExamNetworkConfigError } = require(configPath) as typeof import('../src/model/exam-network-config'));
        } finally {
            Module._load = originalLoad;
            if (savedEvent) require.cache[eventPath] = savedEvent;
            else delete require.cache[eventPath];
            if (savedConfig) require.cache[configPath] = savedConfig;
            else delete require.cache[configPath];
            (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
        }

        const insertStarted = deferred<void>();
        const releaseInsert = deferred<void>();
        const eventsColl = makeMemoryCollection<Record<string, unknown>>();
        const templatesColl = makeMemoryCollection<Record<string, unknown>>();
        const assignmentsColl = makeMemoryCollection<Record<string, unknown>>();
        const configsColl = makeMemoryCollection<Record<string, unknown>>({
            onInsert: async () => {
                insertStarted.resolve();
                await releaseInsert.promise;
            },
        });

        const eventService = new ExamEventService(eventsColl as never, undefined, undefined, domainExists);
        const configService = new ExamNetworkConfigService(
            templatesColl as never,
            assignmentsColl as never,
            configsColl as never,
            undefined,
            undefined,
            domainExists,
        );

        // Seed domain event & published policy template
        const createdEvent = await eventService.create({
            eventId,
            domainId,
            schoolId,
            title: 'Race Exam',
            type: 'external',
            startAt: new Date('2026-10-01T01:00:00.000Z'),
            endAt: new Date('2026-10-01T03:00:00.000Z'),
            ownerUid: 10,
        });
        assert.equal(createdEvent.domainId, domainId);

        const template = await configService.createTemplate({
            templateId,
            domainId,
            schoolId,
            name: 'Race Policy',
            ownerUid: 10,
            collaboratorUids: [],
            policy: { hosts: ['judge.example.edu'], ips: [], ports: [443] },
        });
        // Add published revision 1 directly to the stored template
        (templatesColl.docs[0] as { revisions: unknown[]; latestPublishedRevision?: number }).revisions = [
            {
                revision: 1,
                policy: template.draft.policy,
                fingerprint: template.draft.fingerprint,
                publishedAt: new Date('2026-09-01T00:00:00.000Z'),
                publishedBy: 10,
            },
        ];

        const unregister = registerExamDomainExistsCheck(domainExists);
        try {
            // Start in-flight assignRevision INSIDE withExamEventBoundary and pause right before configs.insertOne
            const inFlightAssign = withExamEventBoundary(domainId, eventId, () =>
                configService.assignRevision({
                    domainId,
                    eventId,
                    schoolId,
                    expectedRevision: 0,
                    actorUid: 10,
                    policy: { templateId, revision: 1 },
                }),
            );
            await insertStarted.promise;

            // Start concurrent DomainModel.del equivalent via withDomainLifecycleDeletion
            let cleanupStarted = false;
            const deletionPromise = withDomainLifecycleDeletion(domainId, async () => {
                cleanupStarted = true;
                liveDomains.delete(domainId);
                await Promise.all([
                    eventsColl.deleteMany({ domainId }),
                    templatesColl.deleteMany({ domainId }),
                    assignmentsColl.deleteMany({ domainId }),
                    configsColl.deleteMany({ domainId }),
                ]);
            });

            // Yield several microtasks: deletion MUST still be waiting for the in-flight boundary!
            await new Promise((resolve) => setTimeout(resolve, 25));
            assert.equal(cleanupStarted, false, 'Domain deletion must wait for in-flight withExamEventBoundary mutation');

            // Start a late write while deletion is queued — it MUST block until deletion completes, then fail closed!
            let lateBoundaryExecuted = false;
            const lateBoundaryWrite = withExamEventBoundary(domainId, eventId, async () => {
                lateBoundaryExecuted = true;
            });

            // Now let the in-flight assignRevision complete its insertOne and exit withExamEventBoundary
            releaseInsert.resolve();
            await inFlightAssign;
            await deletionPromise;
            assert.equal(cleanupStarted, true);

            // Late boundary write MUST fail with ExamDomainNotFoundError and NEVER run its callback
            await assert.rejects(() => lateBoundaryWrite, (err: unknown) => err instanceof ExamDomainNotFoundError && err.reason === 'domain_not_found');
            assert.equal(lateBoundaryExecuted, false);

            // Post-deletion top-level writes (create, createTemplate, saveTargetDraft, assignRevision) MUST fail closed
            await assert.rejects(
                () =>
                    eventService.create({
                        domainId,
                        schoolId,
                        title: 'Orphan Event',
                        type: 'external',
                        startAt: new Date('2026-10-01T01:00:00.000Z'),
                        endAt: new Date('2026-10-01T03:00:00.000Z'),
                        ownerUid: 10,
                    }),
                (err: unknown) => err instanceof ExamEventError && err.reason === 'domain_not_found',
            );
            await assert.rejects(
                () =>
                    configService.createTemplate({
                        domainId,
                        schoolId,
                        name: 'Orphan Template',
                        ownerUid: 10,
                        collaboratorUids: [],
                        policy: { hosts: ['judge.example.edu'], ips: [], ports: [443] },
                    }),
                (err: unknown) => err instanceof ExamNetworkConfigError && err.reason === 'domain_not_found',
            );
            await assert.rejects(
                () =>
                    configService.saveTargetDraft({
                        domainId,
                        eventId,
                        schoolId,
                        expectedRevision: 0,
                        actorUid: 10,
                        sources: [{ kind: 'endpoint', ids: ['ep-1'] }],
                    }),
                (err: unknown) => err instanceof ExamNetworkConfigError && err.reason === 'domain_not_found',
            );
            await assert.rejects(
                () =>
                    configService.assignRevision({
                        domainId,
                        eventId,
                        schoolId,
                        expectedRevision: 0,
                        actorUid: 10,
                        policy: { templateId, revision: 1 },
                    }),
                (err: unknown) => err instanceof ExamNetworkConfigError && err.reason === 'domain_not_found',
            );

            // Zero orphan exam.* documents remain after domain deletion!
            assert.equal(eventsColl.docs.length, 0);
            assert.equal(templatesColl.docs.length, 0);
            assert.equal(assignmentsColl.docs.length, 0);
            assert.equal(configsColl.docs.length, 0);
        } finally {
            unregister();
        }
    });
});
