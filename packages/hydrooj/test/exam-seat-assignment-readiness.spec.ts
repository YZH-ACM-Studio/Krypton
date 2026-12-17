import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ObjectId } from 'mongodb';

const Module = require('module');

const domainId = 'system';
const eventId = new ObjectId('66be00000000000000000101');
const schoolId = new ObjectId('66be00000000000000000102');
const classroomId = new ObjectId('66be00000000000000000103');
const assignmentId = new ObjectId('66be00000000000000000104');
const seatPlanId = new ObjectId('66be00000000000000000105');
const rosterId = new ObjectId('66be00000000000000000106');
const studentRecordId = new ObjectId('66be00000000000000000107');
const bindingId = new ObjectId('66be00000000000000000108');
const layoutFingerprint = '1'.repeat(64);
const profileFingerprint = '2'.repeat(64);
const assignmentFingerprint = '3'.repeat(64);
const seatPlanFingerprint = '4'.repeat(64);
const rosterFingerprint = '5'.repeat(64);
const contestId = new ObjectId('66be00000000000000000109');

class PlanError extends Error {}

let currentFacing: 'left' | 'right' = 'left';
let currentEnabled = true;
let currentBindingStatus: 'active' | 'unbound' = 'active';
let currentBindingRevision = 3;
let currentEndpointId = 'ep_current';
let currentClassroomLayoutRevision = 2;
let currentLayoutFingerprint = layoutFingerprint;
let currentProfileLayoutFingerprint = layoutFingerprint;
let currentBindingExists = true;
let listClassroomBindingsCalls = 0;
let getBindingByIdCalls: Array<{ domainId: string; bindingId: ObjectId }> = [];
let rosterChanged = false;
let audienceState: 'fixed' | 'public' = 'fixed';
let rosterSourceKind: 'contestAudience' | 'userbindGroups' = 'contestAudience';
let rosterDrift = {
    changed: false,
    sourceChangedWithoutParticipantDiff: false,
    items: [] as Array<Record<string, unknown>>,
};

const classroomRef = {
    classroomId,
    layoutRevision: 2,
    layoutFingerprint,
    profileRevision: 1,
    profileFingerprint,
    candidateSeatIds: ['seat-1'],
};

const seatPlan = {
    _id: seatPlanId,
    schemaVersion: 2,
    domainId,
    eventId,
    schoolId,
    revision: 2,
    roster: { rosterId, revision: 2, fingerprint: rosterFingerprint },
    classrooms: [classroomRef],
    fingerprint: seatPlanFingerprint,
};

const roster = {
    _id: rosterId,
    domainId,
    eventId,
    schoolId,
    revision: 2,
    fingerprint: rosterFingerprint,
};

const assignment = {
    _id: assignmentId,
    schemaVersion: 2,
    domainId,
    eventId,
    eventRevision: 3,
    schoolId,
    revision: 2,
    seatPlan: { seatPlanId, revision: 2, fingerprint: seatPlanFingerprint },
    roster: { rosterId, revision: 2, fingerprint: rosterFingerprint },
    classrooms: [classroomRef],
    participants: [{ boundUserId: 42, studentRecordId }],
    seatFacts: [
        {
            classroomId,
            sourceSeatId: 'seat-1',
            enabled: true,
            facing: 'left',
            bindingId,
            bindingRevision: 3,
            endpointId: 'ep_current',
        },
    ],
    assignments: [{ boundUserId: 42, seat: { classroomId, sourceSeatId: 'seat-1' } }],
    fingerprint: assignmentFingerprint,
};
const typedAssignment = assignment as import('../src/model/exam-seat-assignment').ExamSeatAssignmentV2Doc;

function loadReadiness() {
    const readinessPath = require.resolve('../src/model/exam-seat-assignment-readiness.ts');
    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === readinessPath && request === './exam-seat-assignment') {
            return {
                examSeatIdentityKey: (seat: { classroomId: ObjectId; sourceSeatId: string }) =>
                    `${seat.classroomId.toHexString()}\0${seat.sourceSeatId}`,
                isExamSeatAssignmentV2: (value: { schemaVersion?: number }) => value.schemaVersion === 2,
                seatPlanMatchesAssignmentRoster: () => true,
            };
        }
        if (parent?.filename === readinessPath && request === './exam-seat-plan') {
            return {
                ExamSeatPlanError: PlanError,
                isExamSeatPlanV2: (value: { schemaVersion?: number }) => value.schemaVersion === 2,
                examSeatPlanService: {
                    getSeatPlanRevision: async () => seatPlan,
                    getRosterRevision: async () => ({
                        ...roster,
                        source: { kind: rosterSourceKind, contestId: rosterSourceKind === 'contestAudience' ? contestId : null },
                    }),
                },
            };
        }
        if (parent?.filename === readinessPath && request === './exam-roster-resolver') {
            return {
                getExamContestAudienceState: async () => audienceState,
                assertExamRosterCurrent: async () => {
                    if (rosterChanged) throw new PlanError('roster_source_changed');
                },
                inspectExamRosterDrift: async () => rosterDrift,
            };
        }
        if (parent?.filename === readinessPath && request === './exam-classroom') {
            return {
                examClassroomService: {
                    get: async () => ({ _id: classroomId, schoolId, layoutRevision: currentClassroomLayoutRevision }),
                    layout: () => ({ snapshot: { fingerprint: currentLayoutFingerprint, seats: [{ sourceSeatId: 'seat-1' }] } }),
                },
            };
        }
        if (parent?.filename === readinessPath && request === './exam-seat-operational-profile') {
            return {
                examSeatOperationalProfileService: {
                    getCurrent: async () => ({
                        schoolId,
                        layoutRevision: 2,
                        layoutFingerprint: currentProfileLayoutFingerprint,
                        entries: [{ sourceSeatId: 'seat-1', enabled: currentEnabled, facing: currentFacing }],
                    }),
                },
            };
        }
        if (parent?.filename === readinessPath && request === './endpoint-seat-binding') {
            return {
                endpointSeatBindingService: {
                    listClassroomBindings: async () => {
                        listClassroomBindingsCalls++;
                        return currentBindingExists
                            ? [
                                  {
                                      _id: bindingId,
                                      domainId,
                                      schoolId,
                                      classroomId,
                                      status: currentBindingStatus,
                                      endpointId: currentEndpointId,
                                      sourceSeatId: 'seat-1',
                                      revision: currentBindingRevision,
                                  },
                              ]
                            : [];
                    },
                    getBindingById: async (reqDomainId: string, reqBindingId: ObjectId) => {
                        getBindingByIdCalls.push({ domainId: reqDomainId, bindingId: reqBindingId });
                        if (!currentBindingExists) return null;
                        return {
                            _id: bindingId,
                            domainId,
                            schoolId,
                            classroomId,
                            status: currentBindingStatus,
                            endpointId: currentEndpointId,
                            sourceSeatId: 'seat-1',
                            revision: currentBindingRevision,
                        };
                    },
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[readinessPath];
        return require(readinessPath) as typeof import('../src/model/exam-seat-assignment-readiness');
    } finally {
        Module._load = originalLoad;
        delete require.cache[readinessPath];
    }
}

function event() {
    return {
        _id: eventId,
        domainId,
        schoolId,
        revision: 3,
        type: 'krypton',
        contestId,
    } as import('../src/model/exam-event').ExamEventDoc;
}

beforeEach(() => {
    currentFacing = 'left';
    currentEnabled = true;
    currentBindingStatus = 'active';
    currentBindingRevision = 3;
    currentEndpointId = 'ep_current';
    currentClassroomLayoutRevision = 2;
    currentLayoutFingerprint = layoutFingerprint;
    currentProfileLayoutFingerprint = layoutFingerprint;
    currentBindingExists = true;
    listClassroomBindingsCalls = 0;
    getBindingByIdCalls = [];
    rosterChanged = false;
    audienceState = 'fixed';
    rosterSourceKind = 'contestAudience';
    rosterDrift = { changed: false, sourceChangedWithoutParticipantDiff: false, items: [] };
});

test('current v2 assignment facts preserve identity and expose facing-only drift as a warning fact', async () => {
    currentFacing = 'right';
    const readiness = loadReadiness();

    const result = await readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment);

    assert.equal(result.mappings.length, 1);
    assert.equal(result.mappings[0].seatKey, `${classroomId.toHexString()}\0seat-1`);
    assert.equal(result.mappings[0].endpointId, 'ep_current');
    assert.equal(result.mappings[0].facingChanged, true);
});

test('single-ticket v2 readiness validates only the requested frozen seat and preserves facing drift', async () => {
    currentFacing = 'right';
    const readiness = loadReadiness();

    const result = await readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42);

    assert.equal(result.uid, 42);
    assert.equal(result.seatKey, `${classroomId.toHexString()}\0seat-1`);
    assert.equal(result.bindingId.toHexString(), bindingId.toHexString());
    assert.equal(result.endpointId, 'ep_current');
    assert.equal(result.facingChanged, true);
    assert.equal(listClassroomBindingsCalls, 0);
    assert.equal(getBindingByIdCalls.length, 1);
    assert.equal(getBindingByIdCalls[0].domainId, domainId);
    assert.equal(getBindingByIdCalls[0].bindingId.toHexString(), bindingId.toHexString());
});

test('single-ticket v2 readiness fails closed with exact stages without scanning classroom bindings', async () => {
    const readiness = loadReadiness();

    currentEnabled = false;
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.stage === 'seat_disabled' &&
            error.detail.uid === 42,
    );

    currentEnabled = true;
    currentBindingRevision = 4;
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'binding',
    );

    currentBindingRevision = 3;
    currentEndpointId = 'ep_other';
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'endpoint',
    );

    currentEndpointId = 'ep_current';
    currentBindingStatus = 'unbound';
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'binding',
    );

    currentBindingStatus = 'active';
    currentProfileLayoutFingerprint = '9'.repeat(64);
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'profile',
    );

    currentProfileLayoutFingerprint = layoutFingerprint;
    currentLayoutFingerprint = '8'.repeat(64);
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'layout',
    );

    currentLayoutFingerprint = layoutFingerprint;
    currentClassroomLayoutRevision = 9;
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError && error.stage === 'classroom',
    );

    assert.equal(listClassroomBindingsCalls, 0);
});

test('current v2 assignment facts fail closed when an assigned seat is disabled', async () => {
    currentEnabled = false;
    const readiness = loadReadiness();

    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'seat_disabled' &&
            error.detail.classroomId === classroomId.toHexString() &&
            error.detail.sourceSeatId === 'seat-1' &&
            error.detail.uid === 42,
    );
});

test('current v2 assignment facts fail closed when a binding or endpoint changes', async () => {
    currentBindingRevision = 4;
    currentEndpointId = 'ep_replaced';
    const readiness = loadReadiness();

    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'binding',
    );
});

test('current v2 assignment facts fail closed when the frozen roster source changes', async () => {
    rosterChanged = true;
    const readiness = loadReadiness();

    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'roster',
    );
});

test('Krypton v2 readiness rejects a historical userbind subset while keeping it available to read-only drift inspection', async () => {
    rosterSourceKind = 'userbindGroups';
    const readiness = loadReadiness();

    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'roster',
    );
    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2TicketFact(event(), typedAssignment, 42),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'roster',
    );
    assert.deepEqual(await readiness.inspectCurrentExamSeatAssignmentV2Roster(event(), typedAssignment), rosterDrift);
});

test('current v2 assignment facts fail closed when the Contest audience becomes public', async () => {
    audienceState = 'public';
    const readiness = loadReadiness();

    await assert.rejects(
        readiness.loadCurrentExamSeatAssignmentV2Facts(event(), typedAssignment),
        (error: unknown) =>
            error instanceof readiness.ExamSeatAssignmentReadinessError &&
            error.reason === 'assignment_reference_changed' &&
            error.stage === 'contest_audience',
    );
});

test('published v2 roster inspection remains readable when the current Contest audience becomes public', async () => {
    audienceState = 'public';
    const readiness = loadReadiness();

    const result = await readiness.inspectCurrentExamSeatAssignmentV2Roster(event(), typedAssignment);

    assert.deepEqual(result, { changed: true, sourceChangedWithoutParticipantDiff: true, items: [] });
});

test('published v2 roster inspection returns exact participant drift without weakening the hard gate', async () => {
    rosterDrift = {
        changed: true,
        sourceChangedWithoutParticipantDiff: false,
        items: [{ boundUserId: 42, studentId: '20260042', realName: '学生', kind: 'team_changed' }],
    };
    const readiness = loadReadiness();

    const result = await readiness.inspectCurrentExamSeatAssignmentV2Roster(event(), typedAssignment);

    assert.equal(result.changed, true);
    assert.deepEqual(result.items, rosterDrift.items);
});

test('revision getters coalesce concurrent reads and verify bounded LRU cache entries via projection (PERF-008)', async () => {
    const dbPath = require.resolve('../src/service/db.ts');
    const seatPlanPath = require.resolve('../src/model/exam-seat-plan.ts');
    const assignmentPath = require.resolve('../src/model/exam-seat-assignment.ts');
    const originalLoad = Module._load;
    const prevHydro = (global as { Hydro?: unknown }).Hydro;
    (global as { Hydro?: unknown }).Hydro = { model: {} };
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === '../service/db') {
            return { __esModule: true, default: { collection: () => ({}) } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    let seatPlanMod: typeof import('../src/model/exam-seat-plan');
    let assignmentMod: typeof import('../src/model/exam-seat-assignment');
    try {
        delete require.cache[seatPlanPath];
        delete require.cache[assignmentPath];
        seatPlanMod = require(seatPlanPath);
        assignmentMod = require(assignmentPath);
    } finally {
        Module._load = originalLoad;
        delete require.cache[seatPlanPath];
        delete require.cache[assignmentPath];
        delete require.cache[dbPath];
        (global as { Hydro?: unknown }).Hydro = prevHydro;
    }

    function makeCountingColl<T extends { _id: ObjectId; domainId: string; eventId: ObjectId; revision: number; fingerprint: string }>(
        initialDocs: T[],
    ) {
        const docs = [...initialDocs];
        let fullReads = 0;
        let projectionReads = 0;
        let gate: Promise<void> | null = null;
        return {
            docs,
            get fullReads() {
                return fullReads;
            },
            get projectionReads() {
                return projectionReads;
            },
            setGate(next: Promise<void> | null) {
                gate = next;
            },
            async createIndex() {
                return 'idx';
            },
            async deleteMany() {
                return { deletedCount: 0 };
            },
            async insertOne(doc: T) {
                docs.push(doc);
                return { insertedId: doc._id };
            },
            async replaceOne() {
                return { matchedCount: 1, modifiedCount: 1 };
            },
            find() {
                return { sort: () => ({ limit: () => ({ toArray: async () => [] }) }) };
            },
            async findOne(
                filter: { domainId: string; eventId: ObjectId; revision: number },
                options?: { projection?: Record<string, number> },
            ) {
                if (gate) await gate;
                const found = docs.find(
                    (doc) => doc.domainId === filter.domainId && doc.eventId.equals(filter.eventId) && doc.revision === filter.revision,
                );
                if (options?.projection) {
                    projectionReads++;
                    return found ? ({ _id: new ObjectId(found._id), fingerprint: found.fingerprint } as unknown as T) : null;
                }
                fullReads++;
                return found ? ({ ...found } as T) : null;
            },
        };
    }

    const createdAt = new Date('2026-08-12T00:10:00.000Z');
    const makeRosterDoc = (rev: number) => {
        const base: Omit<import('../src/model/exam-seat-plan').ExamRosterRevisionDoc, 'fingerprint'> = {
            _id: new ObjectId(),
            domainId,
            eventId,
            eventRevision: 3,
            schoolId,
            revision: rev,
            auditRef: `exam-roster:${eventId.toHexString()}:${rev}`,
            source: {
                kind: 'userbindSchool',
                schoolId,
                selectedGroupIds: [],
                contestId: null,
                sourceFingerprint: 'a'.repeat(64),
                groups: [],
            },
            entries: [
                {
                    studentRecordId,
                    schoolId,
                    studentId: 'S0001',
                    realName: '学生1',
                    boundUserId: 42,
                    sourceGroupIds: [],
                },
            ],
            exclusions: [],
            previousRevision: rev === 1 ? null : rev - 1,
            diff: { addedBoundUserIds: [42], removedBoundUserIds: [] },
            counts: { total: 1, included: 1, excluded: 0 },
            createdAt,
            createdBy: 2,
        };
        return { ...base, fingerprint: seatPlanMod.rosterDocumentFingerprint(base) };
    };

    const rosterDoc1 = makeRosterDoc(1);
    const makePlanDoc = (rev: number) => {
        const base: Omit<import('../src/model/exam-seat-plan').ExamSeatPlanV1Doc, 'fingerprint'> = {
            _id: new ObjectId(),
            domainId,
            eventId,
            eventRevision: 3,
            schoolId,
            revision: rev,
            auditRef: `exam-seat-plan:${eventId.toHexString()}:${rev}`,
            roster: { rosterId: rosterDoc1._id, revision: 1, fingerprint: rosterDoc1.fingerprint },
            classroomId,
            layoutRevision: 2,
            layoutFingerprint,
            candidateSeatIds: ['seat-1'],
            diagnostics: [],
            createdAt,
            createdBy: 2,
        };
        return { ...base, fingerprint: seatPlanMod.planDocumentFingerprint(base) };
    };

    const planDoc1 = makePlanDoc(1);
    const makeAssignmentDoc = (rev: number) => {
        const base: Omit<import('../src/model/exam-seat-assignment').ExamSeatAssignmentV1Doc, 'fingerprint'> = {
            _id: new ObjectId(),
            domainId,
            eventId,
            eventRevision: 3,
            schoolId,
            revision: rev,
            auditRef: `exam-seat-assignment:${eventId.toHexString()}:${rev}`,
            seatPlan: { seatPlanId: planDoc1._id, revision: 1, fingerprint: planDoc1.fingerprint },
            roster: { rosterId: rosterDoc1._id, revision: 1, fingerprint: rosterDoc1.fingerprint },
            classroomId,
            layoutRevision: 2,
            layoutFingerprint,
            candidateSeatIds: ['seat-1'],
            eligibleSeatIds: ['seat-1'],
            constraints: { mode: 'random', lockedAssignments: [], manualAssignments: [] },
            seed: '7'.repeat(64),
            algorithmVersion: assignmentMod.EXAM_SEAT_ASSIGNMENT_ALGORITHM,
            assignments: [{ boundUserId: 42, sourceSeatId: 'seat-1' }],
            diagnostics: [],
            previousRevision: rev === 1 ? null : rev - 1,
            createdAt,
            createdBy: 2,
        };
        return { ...base, fingerprint: assignmentMod.assignmentDocumentFingerprint(base) };
    };

    const assignmentDocs = Array.from({ length: 65 }, (_, index) => makeAssignmentDoc(index + 1));
    const assignmentsColl = makeCountingColl(assignmentDocs);
    const publicationsColl = makeCountingColl([]);
    const assignmentService = new assignmentMod.ExamSeatAssignmentService(assignmentsColl as never, publicationsColl as never);

    // 1. Single-flight coalescing on cold read
    const gate = Promise.withResolvers<void>();
    assignmentsColl.setGate(gate.promise);
    const concurrent = Promise.all(Array.from({ length: 8 }, () => assignmentService.getRevision(domainId, eventId, 1)));
    gate.resolve();
    assignmentsColl.setGate(null);
    const results = await concurrent;
    assert.equal(results.length, 8);
    assert.equal(assignmentsColl.fullReads, 1);
    assert.equal(assignmentsColl.projectionReads, 0);

    // 2. Subsequent hit verifies via tiny projection only and shallow-clones so mutation does not poison cache
    (results[0] as unknown as { createdBy: number }).createdBy = 9999;
    const hit = await assignmentService.getRevision(domainId, eventId, 1);
    assert.equal(hit?.createdBy, 2);
    assert.equal(assignmentsColl.fullReads, 1);
    assert.equal(assignmentsColl.projectionReads, 1);

    // 3. Bounded 64-entry LRU evicts rev 1 after loading revs 2..65
    for (let rev = 2; rev <= 65; rev++) {
        const loaded = await assignmentService.getRevision(domainId, eventId, rev);
        assert.equal(loaded?.revision, rev);
    }
    assert.equal(assignmentsColl.fullReads, 65);
    const evictedReload = await assignmentService.getRevision(domainId, eventId, 1);
    assert.equal(evictedReload?.revision, 1);
    assert.equal(assignmentsColl.fullReads, 66);

    // 4. Deletion evicts cached entry and returns null cleanly
    assignmentsColl.docs.splice(0, 1);
    assert.equal(await assignmentService.getRevision(domainId, eventId, 1), null);

    // 5. Same coalescing + projection verification on ExamSeatPlanService
    const rostersColl = makeCountingColl([rosterDoc1]);
    const plansColl = makeCountingColl([planDoc1]);
    const planService = new seatPlanMod.ExamSeatPlanService(rostersColl as never, plansColl as never);
    const [rA, rB, pA, pB] = await Promise.all([
        planService.getRosterRevision(domainId, eventId, 1),
        planService.getRosterRevision(domainId, eventId, 1),
        planService.getSeatPlanRevision(domainId, eventId, 1),
        planService.getSeatPlanRevision(domainId, eventId, 1),
    ]);
    assert.equal(rA?.fingerprint, rosterDoc1.fingerprint);
    assert.equal(rB?.fingerprint, rosterDoc1.fingerprint);
    assert.equal(pA?.fingerprint, planDoc1.fingerprint);
    assert.equal(pB?.fingerprint, planDoc1.fingerprint);
    assert.equal(rostersColl.fullReads, 1);
    assert.equal(plansColl.fullReads, 1);

    await planService.getRosterRevision(domainId, eventId, 1);
    await planService.getSeatPlanRevision(domainId, eventId, 1);
    assert.equal(rostersColl.fullReads, 1);
    assert.equal(rostersColl.projectionReads, 1);
    assert.equal(plansColl.fullReads, 1);
    assert.equal(plansColl.projectionReads, 1);
});
