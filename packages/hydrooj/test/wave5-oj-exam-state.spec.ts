import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { Collection, MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    EndpointSeatBindingDoc,
    EndpointSeatPairingWindowDoc,
} from '../src/model/endpoint-seat-binding';
import type {
    ExamPreloginBatchDoc,
    ExamPreloginPreparation,
    ExamPreloginProjection,
    ExamPreloginRetryPayload,
    ExamPreloginTicketDoc,
    ExamPreloginWorkflowBinding,
} from '../src/model/exam-prelogin';
import type { ExamEventDoc } from '../src/model/exam-event';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';

const Module = require('node:module');

function cloneValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value) as T;
    if (Array.isArray(value)) return value.map(cloneValue) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)])) as T;
    }
    return value;
}

function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
    }
    if (left && right && typeof left === 'object' && typeof right === 'object') {
        const entries = Object.entries(left);
        return entries.length === Object.keys(right).length && entries.every(([k, v]) => sameValue(v, (right as Record<string, unknown>)[k]));
    }
    return left === right;
}

function pathValue(value: unknown, dotPath: string): unknown {
    return dotPath.split('.').reduce<unknown>((current, key) => {
        if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
        return (current as Record<string, unknown>)[key];
    }, value);
}

function mongoMatch(doc: unknown, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const actual = pathValue(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            let matchedOp = false;
            if ('$in' in ops && Array.isArray(ops.$in)) {
                matchedOp = true;
                const inList = ops.$in;
                const candidates = Array.isArray(actual) ? actual : [actual];
                if (!candidates.some((item) => inList.some((target: unknown) => sameValue(item, target)))) return false;
            }
            if ('$exists' in ops && typeof ops.$exists === 'boolean') {
                matchedOp = true;
                if (!(ops.$exists ? actual !== undefined : actual === undefined)) return false;
            }
            if ('$ne' in ops) {
                matchedOp = true;
                if (sameValue(actual, ops.$ne)) return false;
            }
            if ('$gt' in ops) {
                matchedOp = true;
                const gt = ops.$gt;
                if (actual instanceof Date && gt instanceof Date) {
                    if (!(actual.getTime() > gt.getTime())) return false;
                } else if (typeof actual === 'number' && typeof gt === 'number') {
                    if (!(actual > gt)) return false;
                } else {
                    return false;
                }
            }
            if (matchedOp) return true;
            return sameValue(actual, expected);
        }
        return sameValue(actual, expected);
    });
}

function applyMongoProjection<T extends Record<string, unknown>>(doc: T, spec: Record<string, 0 | 1>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const includeId = spec._id !== 0;
    if (includeId && '_id' in doc) out._id = cloneValue(doc._id);
    const arrayNested = new Map<string, string[]>();
    for (const [field, flag] of Object.entries(spec)) {
        if (field === '_id' || flag !== 1) continue;
        if (field.includes('.')) {
            const [root, sub] = field.split('.', 2);
            const list = arrayNested.get(root) || [];
            list.push(sub);
            arrayNested.set(root, list);
            continue;
        }
        if (field in doc) out[field] = cloneValue(doc[field]);
    }
    for (const [root, subFields] of arrayNested.entries()) {
        const raw = doc[root];
        if (Array.isArray(raw)) {
            out[root] = raw.map((item) => {
                if (!item || typeof item !== 'object') return cloneValue(item);
                const projected: Record<string, unknown> = {};
                for (const sub of subFields) {
                    if (sub in (item as Record<string, unknown>)) {
                        projected[sub] = cloneValue((item as Record<string, unknown>)[sub]);
                    }
                }
                return projected;
            });
        }
    }
    return out;
}

describe('Wave 5 Task 1 (P0-54): releaseFailedInitialClaim prevents stranded bind/claimed entries', () => {
    function loadEndpointSeatBindingModule() {
        const dbPath = require.resolve('../src/service/db.ts');
        const modelPath = require.resolve('../src/model/endpoint-seat-binding.ts');
        const prevDb = require.cache[dbPath];
        const prevModel = require.cache[modelPath];
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: { __esModule: true, default: { collection: () => ({}) } },
        } as NodeModule;
        delete require.cache[modelPath];
        const mod = require(modelPath) as typeof import('../src/model/endpoint-seat-binding');
        if (prevDb) require.cache[dbPath] = prevDb;
        else delete require.cache[dbPath];
        if (prevModel) require.cache[modelPath] = prevModel;
        else delete require.cache[modelPath];
        (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        return mod;
    }

    it('reverts stranded bind/claimed entries on pre-commit conflicts so codes stay reusable and windows can close, while preserving committed racedSeat replays', async () => {
        const mod: typeof import('../src/model/endpoint-seat-binding') = loadEndpointSeatBindingModule();
        const mongo = await MongoMemoryServer.create();
        const client = await MongoClient.connect(mongo.getUri());
        try {
            const db = client.db(`wave5-seat-${new ObjectId().toHexString()}`);
            const bindings: Collection<EndpointSeatBindingDoc> = db.collection('exam.endpointSeatBindings');
            const windows: Collection<EndpointSeatPairingWindowDoc> = db.collection('exam.endpointSeatPairingWindows');
            const schoolOne = new ObjectId('67a100000000000000000001');
            const schoolTwo = new ObjectId('67a100000000000000000002');
            const classroomOne = new ObjectId('67a100000000000000000011');
            const classroomTwo = new ObjectId('67a100000000000000000012');
            let now = new Date('2026-10-01T08:00:00.000Z');
            let codeSeq = 0;
            let onWindowClaimed: (() => Promise<void>) | undefined;
            let onBeforeInsertBinding: ((doc: EndpointSeatBindingDoc) => Promise<void>) | undefined;

            const hookedWindows = new Proxy(windows, {
                get(target, prop) {
                    if (prop === 'replaceOne') {
                        return async (...args: Parameters<Collection<EndpointSeatPairingWindowDoc>['replaceOne']>) => {
                            const res = await target.replaceOne(...args);
                            const replacement = args[1] as EndpointSeatPairingWindowDoc;
                            if (res.matchedCount === 1 && replacement.entries.some((e) => e.status === 'claimed') && onWindowClaimed) {
                                const fn = onWindowClaimed;
                                onWindowClaimed = undefined;
                                await fn();
                            }
                            return res;
                        };
                    }
                    const value = Reflect.get(target, prop, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });

            const hookedBindings = new Proxy(bindings, {
                get(target, prop) {
                    if (prop === 'insertOne') {
                        return async (...args: Parameters<Collection<EndpointSeatBindingDoc>['insertOne']>) => {
                            if (onBeforeInsertBinding) {
                                const fn = onBeforeInsertBinding;
                                onBeforeInsertBinding = undefined;
                                await fn(args[0] as EndpointSeatBindingDoc);
                            }
                            return target.insertOne(...args);
                        };
                    }
                    const value = Reflect.get(target, prop, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
            });

            const owned = new Set([
                'ep_wave5_conflict_01',
                'ep_wave5_reuser_0002',
                'ep_wave5_clock_00003',
                'ep_wave5_xsch_000004',
                'ep_wave5_raced_00005',
            ]);
            const service = new mod.EndpointSeatBindingService({
                bindings: hookedBindings,
                windows: hookedWindows,
                domainExists: async () => true,
                now: () => new Date(now),
                codeFactory: () => (++codeSeq).toString(10).padStart(8, '0'),
                loadClassroomSeats: async (domainId, classroomId) => {
                    if (classroomId.equals(classroomOne)) {
                        return { domainId, schoolId: schoolOne, classroomId, sourceSeatIds: ['seat-1', 'seat-2', 'seat-3', 'seat-4'] };
                    }
                    if (classroomId.equals(classroomTwo)) {
                        return { domainId, schoolId: schoolTwo, classroomId, sourceSeatIds: ['seat-other'] };
                    }
                    return null;
                },
                loadEndpointOwnership: async (endpointId) => (owned.has(endpointId) ? { domainId: 'system' } : null),
                resolveActivityReferences: async () => [],
            });
            await service.ensureIndexes();

            // 1) Pre-commit endpoint_already_bound conflict after claimCode commits
            const opened = await service.openPairingWindow({
                domainId: 'system',
                classroomId: classroomOne,
                sourceSeatIds: ['seat-1', 'seat-2', 'seat-3', 'seat-4'],
                expectedRevision: 0,
                requestId: 'wave5_open_window_0001',
                actorUid: 7,
                expiresAt: new Date(now.getTime() + 120_000),
            });
            onWindowClaimed = async () => {
                // Simulate another seat in same school binding ep_wave5_conflict_01 right after seat-1 was claimed
                await bindings.insertOne({
                    _id: new ObjectId(),
                    domainId: 'system',
                    schoolId: schoolOne,
                    classroomId: classroomOne,
                    sourceSeatId: 'seat-2',
                    status: 'active',
                    endpointId: 'ep_wave5_conflict_01',
                    revision: 1,
                    history: [
                        {
                            revision: 1,
                            action: 'bind',
                            endpointId: 'ep_wave5_conflict_01',
                            requestId: 'wave5_raced_other_0001',
                            actorUid: 7,
                            at: new Date(now),
                            pairingWindowId: opened.window.windowId,
                        },
                    ],
                    createdBy: 7,
                    createdAt: new Date(now),
                    updatedBy: 7,
                    updatedAt: new Date(now),
                });
            };
            await assert.rejects(
                service.redeemPairingCode({
                    endpointId: 'ep_wave5_conflict_01',
                    pairingCode: opened.codes[0].code,
                    requestId: 'wave5_conflict_req_001',
                }),
                (err: unknown) => err instanceof mod.EndpointSeatBindingError && err.reason === 'endpoint_already_bound',
            );
            const afterConflictWindow = (await windows.findOne({ _id: opened.window._id }))!;
            mod.assertEndpointSeatPairingWindowIntegrity(afterConflictWindow);
            const revertedSeat1 = afterConflictWindow.entries.find((e) => e.sourceSeatId === 'seat-1')!;
            assert.equal(revertedSeat1.status, 'open');
            assert.equal(revertedSeat1.revision, 1);
            assert.ok(afterConflictWindow.revision > opened.window.revision);
            assert.equal(Object.hasOwn(revertedSeat1, 'claimedEndpointId'), false);
            assert.equal(Object.hasOwn(revertedSeat1, 'claimRequestId'), false);
            assert.equal(Object.hasOwn(revertedSeat1, 'claimedAt'), false);
            assert.throws(
                () =>
                    mod.assertEndpointSeatPairingWindowIntegrity({
                        ...afterConflictWindow,
                        entries: afterConflictWindow.entries.map((e) =>
                            e.sourceSeatId === 'seat-1' ? { ...e, revision: 3 } : e,
                        ),
                    }),
                (err: unknown) => err instanceof mod.EndpointSeatBindingError && err.reason === 'pairing_entry_invalid',
            );

            // Reusing the SAME pairing code with another healthy endpoint now succeeds!
            const reused = await service.redeemPairingCode({
                endpointId: 'ep_wave5_reuser_0002',
                pairingCode: opened.codes[0].code,
                requestId: 'wave5_reuser_req_00001',
            });
            assert.equal(reused.status, 'bound');
            assert.equal(reused.entryRevision, 3);
            assert.equal(reused.binding.endpointId, 'ep_wave5_reuser_0002');

            // 2) Pre-commit clock_rollback reverts entry cleanly without throwing pairing_window_time_invalid
            const clockBefore = new Date(now);
            onWindowClaimed = async () => {
                now = new Date(clockBefore.getTime() - 5_000);
            };
            await assert.rejects(
                service.redeemPairingCode({
                    endpointId: 'ep_wave5_clock_00003',
                    pairingCode: opened.codes[2].code,
                    requestId: 'wave5_clock_req_000001',
                }),
                (err: unknown) => err instanceof mod.EndpointSeatBindingError && err.reason === 'clock_rollback',
            );
            now = new Date(clockBefore.getTime() + 1_000);
            const afterClockWindow = (await windows.findOne({ _id: opened.window._id }))!;
            mod.assertEndpointSeatPairingWindowIntegrity(afterClockWindow);
            assert.equal(afterClockWindow.entries.find((e) => e.sourceSeatId === 'seat-3')!.status, 'open');

            // 3) Pre-commit cross_school_endpoint reverts entry cleanly
            onWindowClaimed = async () => {
                await bindings.insertOne({
                    _id: new ObjectId(),
                    domainId: 'system',
                    schoolId: schoolTwo,
                    classroomId: classroomTwo,
                    sourceSeatId: 'seat-other',
                    status: 'active',
                    endpointId: 'ep_wave5_xsch_000004',
                    revision: 1,
                    history: [
                        {
                            revision: 1,
                            action: 'bind',
                            endpointId: 'ep_wave5_xsch_000004',
                            requestId: 'wave5_xsch_other_00001',
                            actorUid: 7,
                            at: new Date(now),
                            pairingWindowId: new ObjectId(),
                        },
                    ],
                    createdBy: 7,
                    createdAt: new Date(now),
                    updatedBy: 7,
                    updatedAt: new Date(now),
                });
            };
            await assert.rejects(
                service.redeemPairingCode({
                    endpointId: 'ep_wave5_xsch_000004',
                    pairingCode: opened.codes[2].code,
                    requestId: 'wave5_xsch_req_0000001',
                }),
                (err: unknown) => err instanceof mod.EndpointSeatBindingError && err.reason === 'cross_school_endpoint',
            );
            const afterXschWindow = (await windows.findOne({ _id: opened.window._id }))!;
            mod.assertEndpointSeatPairingWindowIntegrity(afterXschWindow);
            assert.equal(afterXschWindow.entries.find((e) => e.sourceSeatId === 'seat-3')!.status, 'open');

            // 4) Committed racedSeat replay (duplicate key on insertOne where OUR claimRequestId actually won) MUST NOT revert!
            onBeforeInsertBinding = async (targetDoc) => {
                // Insert a duplicate matching our claimRequestId (with slightly earlier timestamp so isDeepStrictEqual fails -> triggers racedSeat branch)
                const committed = cloneValue(targetDoc);
                committed._id = new ObjectId();
                committed.createdAt = new Date(targetDoc.createdAt.getTime() - 1);
                committed.updatedAt = new Date(targetDoc.updatedAt.getTime() - 1);
                committed.history[0].at = new Date(targetDoc.createdAt.getTime() - 1);
                await bindings.insertOne(committed);
            };
            const racedReplay = await service.redeemPairingCode({
                endpointId: 'ep_wave5_raced_00005',
                pairingCode: opened.codes[3].code,
                requestId: 'wave5_raced_req_000001',
            });
            assert.equal(racedReplay.status, 'bound');
            assert.equal(racedReplay.binding.endpointId, 'ep_wave5_raced_00005');

            // 5) Window has ZERO stranded claims, so administrator can close it cleanly!
            const latestWindow = (await service.getPairingWindow('system', classroomOne))!;
            const closed = await service.closePairingWindow({
                domainId: 'system',
                classroomId: classroomOne,
                expectedRevision: latestWindow.revision,
                actorUid: 7,
                requestId: 'wave5_close_window_001',
            });
            assert.equal(closed.status, 'closed');
        } finally {
            await client.close();
            await mongo.stop();
        }
    });
});

describe('Wave 5 Task 2 (P0-53): resolveProductionActivityReferences active-event-first query and Set lookup', () => {
    function makeTrackingCollection<T extends Record<string, unknown>>(docs: T[]) {
        const filters: Array<Record<string, unknown>> = [];
        const projections: Array<Record<string, 0 | 1> | null> = [];
        return {
            filters,
            projections,
            find(filter: Record<string, unknown>) {
                let activeProjection: Record<string, 0 | 1> | null = null;
                const cursor = {
                    project(spec: Record<string, 0 | 1>) {
                        activeProjection = spec;
                        return cursor;
                    },
                    toArray: async () => {
                        filters.push(cloneValue(filter));
                        projections.push(activeProjection);
                        const matched = docs.filter((doc) => mongoMatch(doc, filter));
                        return activeProjection ? matched.map((doc) => applyMongoProjection(doc, activeProjection!)) : matched.map(cloneValue);
                    },
                };
                return cursor;
            },
        };
    }

    function loadBindingModule(collections: {
        configs: ReturnType<typeof makeTrackingCollection>;
        executions: ReturnType<typeof makeTrackingCollection>;
        assignments: ReturnType<typeof makeTrackingCollection>;
        events: ReturnType<typeof makeTrackingCollection>;
    }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
        const bindingPath = require.resolve('../src/model/endpoint-seat-binding.ts');
        const savedBinding = require.cache[bindingPath];
        delete require.cache[bindingPath];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === './exam-classroom') {
                return { __esModule: true, ExamClassroomService: class {}, examClassroomService: {} };
            }
            if (request === './endpoint-enrollment') {
                return {
                    __esModule: true,
                    endpointEnrollmentBatchColl: {},
                    endpointIdForMachineFingerprint: () => '',
                    endpointRegistrationColl: {},
                };
            }
            if (request === './exam-event') return { __esModule: true, examEventColl: collections.events };
            if (request === './exam-network-config') {
                return {
                    __esModule: true,
                    examEventNetworkConfigColl: collections.configs,
                    examTargetAssignmentColl: collections.assignments,
                };
            }
            if (request === './exam-network-execution') return { __esModule: true, examNetworkExecutionColl: collections.executions };
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const mod = require(bindingPath) as typeof import('../src/model/endpoint-seat-binding');
            return {
                resolveProductionActivityReferences: mod.resolveProductionActivityReferences,
                EndpointSeatBindingError: mod.EndpointSeatBindingError,
                cleanup: () => {
                    if (savedBinding) require.cache[bindingPath] = savedBinding;
                    else delete require.cache[bindingPath];
                    (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
                },
            };
        } finally {
            Module._load = originalLoad;
        }
    }

    it('returns [] immediately when no non-archived active/future events exist without querying configs, executions, or assignments', async () => {
        const schoolId = new ObjectId('67a200000000000000000001');
        const now = new Date('2026-10-01T10:00:00.000Z');
        const events = makeTrackingCollection([
            {
                _id: new ObjectId('67a200000000000000000011'),
                domainId: 'system',
                schoolId,
                title: 'Archived Exam',
                lifecycle: 'archived',
                startAt: new Date('2026-10-01T09:00:00.000Z'),
                endAt: new Date('2026-10-01T12:00:00.000Z'),
            },
            {
                _id: new ObjectId('67a200000000000000000012'),
                domainId: 'system',
                schoolId,
                title: 'Ended Exam',
                lifecycle: 'scheduled',
                startAt: new Date('2026-10-01T07:00:00.000Z'),
                endAt: new Date('2026-10-01T09:00:00.000Z'),
            },
        ]);
        const configs = makeTrackingCollection([]);
        const executions = makeTrackingCollection([]);
        const assignments = makeTrackingCollection([]);

        const env = loadBindingModule({ configs, executions, assignments, events });
        try {
            const result = await env.resolveProductionActivityReferences('system', ['ep-1'], schoolId, now);
            assert.deepEqual(result, []);
            assert.equal(events.filters.length, 1);
            assert.deepEqual(events.filters[0], { domainId: 'system', lifecycle: { $ne: 'archived' }, endAt: { $gt: now } });
            assert.equal(configs.filters.length, 0);
            assert.equal(executions.filters.length, 0);
            assert.equal(assignments.filters.length, 0);
        } finally {
            env.cleanup();
        }
    });

    it('filters configs and executions by activeEventIds while still failing closed with reference_state_invalid on cross-school event references', async () => {
        const schoolA = new ObjectId('67a200000000000000000101');
        const schoolB = new ObjectId('67a200000000000000000102');
        const activeEventB = new ObjectId('67a200000000000000000111');
        const archivedEventA = new ObjectId('67a200000000000000000112');
        const targetB = new ObjectId('67a200000000000000000121');
        const now = new Date('2026-10-01T10:00:00.000Z');
        const fp = 'b'.repeat(64);

        const events = makeTrackingCollection([
            {
                _id: activeEventB,
                domainId: 'system',
                schoolId: schoolB,
                title: 'Cross School Active',
                lifecycle: 'scheduled',
                startAt: new Date('2026-10-01T09:00:00.000Z'),
                endAt: new Date('2026-10-01T12:00:00.000Z'),
            },
            {
                _id: archivedEventA,
                domainId: 'system',
                schoolId: schoolA,
                title: 'Archived Ignored',
                lifecycle: 'archived',
                startAt: new Date('2026-10-01T09:00:00.000Z'),
                endAt: new Date('2026-10-01T12:00:00.000Z'),
            },
        ]);
        const configs = makeTrackingCollection([
            { domainId: 'system', eventId: activeEventB, target: { id: targetB, revision: 1, fingerprint: fp } },
            // Historical dangling archived config must NOT even be fetched
            { domainId: 'system', eventId: archivedEventA, target: { id: new ObjectId(), revision: 99, fingerprint: 'f'.repeat(64) } },
        ]);
        const executions = makeTrackingCollection([]);
        const assignments = makeTrackingCollection([
            {
                _id: targetB,
                domainId: 'system',
                eventId: activeEventB,
                schoolId: schoolB,
                revisions: [{ revision: 1, targetFingerprint: fp, endpointIds: ['ep-shared-cross-school'] }],
            },
        ]);

        const env = loadBindingModule({ configs, executions, assignments, events });
        try {
            // Querying for schoolA with an endpoint referenced by schoolB's active event MUST fail closed!
            await assert.rejects(
                () => env.resolveProductionActivityReferences('system', ['ep-shared-cross-school'], schoolA, now),
                (err: unknown) => err instanceof env.EndpointSeatBindingError && err.reason === 'reference_state_invalid',
            );
            assert.deepEqual(configs.filters[0], { domainId: 'system', eventId: { $in: [activeEventB] }, target: { $exists: true } });
            assert.deepEqual(executions.filters[0], { domainId: 'system', eventId: { $in: [activeEventB] } });
        } finally {
            env.cleanup();
        }
    });
});

describe('Wave 5 Task 3 (P0-51): V1 validateExamPreloginTicketCurrent isolates per-student readiness from other seats', () => {
    it('allows student #2 to redeem in a V1 batch after student #1 already has an activeSessionId, and supports redeemed replay', async () => {
        const domainId = 'system';
        const eventId = new ObjectId('67a300000000000000000001');
        const schoolId = new ObjectId('67a300000000000000000002');
        const contestId = new ObjectId('67a300000000000000000003');
        const assignmentId = new ObjectId('67a300000000000000000004');
        const seatPlanId = new ObjectId('67a300000000000000000005');
        const rosterId = new ObjectId('67a300000000000000000006');
        const classroomId = new ObjectId('67a300000000000000000007');
        const student1RecordId = new ObjectId('67a300000000000000000008');
        const student2RecordId = new ObjectId('67a300000000000000000009');
        const binding1Id = new ObjectId('67a30000000000000000000a');
        const binding2Id = new ObjectId('67a30000000000000000000b');
        const batchId = new ObjectId('67a30000000000000000000c');
        const fp = 'a'.repeat(64);
        let currentLayoutFp = fp;
        let binding2Revision = 3;

        const originalLoad = Module._load;
        const loaderPath = require.resolve('../src/model/exam-prelogin-loader.ts');
        const savedLoader = require.cache[loaderPath];
        delete require.cache[loaderPath];
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = {
            model: { vigilguard: { hitsParticipantScope: async () => true } },
        };
        registerStudentDirectory(
            new InMemoryStudentDirectory({
                students: [
                    studentRecord({ _id: student1RecordId, domainId, schoolId, boundUserId: 42 }),
                    studentRecord({ _id: student2RecordId, domainId, schoolId, boundUserId: 43 }),
                ],
            }),
        );

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === loaderPath) {
                if (request === './contest') {
                    return {
                        __esModule: true,
                        get: async () => ({
                            _id: contestId,
                            docId: contestId,
                            domainId,
                            beginAt: new Date('2026-10-01T01:30:00.000Z'),
                            endAt: new Date('2026-10-01T03:00:00.000Z'),
                            clientLoginBlockBeforeMinutes: 60,
                            vigilEnabled: true,
                            entryMode: 'client_required',
                            participationMode: 'individual',
                            assign: [],
                            _code: '',
                        }),
                        getStatus: async () => ({ attend: 1 }),
                        getParticipationMode: () => 'individual',
                        isClientFinished: () => false,
                        isTeamBatchFinalizationPending: () => false,
                    };
                }
                if (request === './contest-team') return { __esModule: true, getTeamByMember: async () => null };
                if (request === './exam-classroom') {
                    return {
                        __esModule: true,
                        examClassroomService: {
                            get: async () => ({ schoolId, layoutRevision: 2 }),
                            layout: () => ({ snapshot: { fingerprint: currentLayoutFp } }),
                        },
                    };
                }
                if (request === './exam-seat-assignment') {
                    return {
                        __esModule: true,
                        examSeatIdentityKey: (seat: { classroomId: ObjectId; sourceSeatId: string }) =>
                            `${seat.classroomId.toHexString()}\0${seat.sourceSeatId}`,
                        isExamSeatAssignmentV2: () => false,
                        examSeatAssignmentService: {
                            getRevision: async () => ({
                                _id: assignmentId,
                                revision: 2,
                                schoolId,
                                eventRevision: 3,
                                seatPlan: { seatPlanId, revision: 2, fingerprint: fp },
                                roster: { rosterId, revision: 2, fingerprint: fp },
                                classroomId,
                                layoutRevision: 2,
                                layoutFingerprint: fp,
                                candidateSeatIds: ['seat-1', 'seat-2'],
                                assignments: [
                                    { boundUserId: 42, sourceSeatId: 'seat-1' },
                                    { boundUserId: 43, sourceSeatId: 'seat-2' },
                                ],
                                fingerprint: fp,
                            }),
                            getPublication: async () => ({
                                revision: 1,
                                assignment: { assignmentId, revision: 2, fingerprint: fp },
                            }),
                        },
                    };
                }
                if (request === './exam-seat-assignment-readiness') {
                    return {
                        __esModule: true,
                        loadCurrentExamSeatAssignmentV2Facts: async () => {
                            throw new Error('unexpected v2 call');
                        },
                        loadCurrentExamSeatAssignmentV2TicketFact: async () => {
                            throw new Error('unexpected v2 call');
                        },
                    };
                }
                if (request === './exam-seat-plan') {
                    return {
                        __esModule: true,
                        isExamSeatPlanV2: () => false,
                        examSeatPlanService: {
                            getSeatPlanRevision: async () => ({
                                _id: seatPlanId,
                                fingerprint: fp,
                                classroomId,
                                layoutRevision: 2,
                                layoutFingerprint: fp,
                                candidateSeatIds: ['seat-1', 'seat-2'],
                            }),
                            getRosterRevision: async () => ({
                                _id: rosterId,
                                fingerprint: fp,
                                source: { kind: 'contestAudience', contestId },
                                entries: [
                                    { boundUserId: 42, studentRecordId: student1RecordId },
                                    { boundUserId: 43, studentRecordId: student2RecordId },
                                ],
                            }),
                        },
                    };
                }
                if (request === './endpoint-seat-binding') {
                    return {
                        __esModule: true,
                        endpointSeatBindingService: {
                            listClassroomBindings: async () => [
                                { _id: binding1Id, status: 'active', endpointId: 'ep_one', sourceSeatId: 'seat-1', revision: 3, schoolId },
                                {
                                    _id: binding2Id,
                                    status: 'active',
                                    endpointId: 'ep_two',
                                    sourceSeatId: 'seat-2',
                                    revision: binding2Revision,
                                    schoolId,
                                },
                            ],
                        },
                    };
                }
                if (request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            getById: async (_domain: string, uid: number) => ({ _id: uid, hasPerm: () => true }),
                            listGroup: async () => [],
                        },
                    };
                }
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const loader = require(loaderPath) as typeof import('../src/model/exam-prelogin-loader');
            const eventDoc = {
                _id: eventId,
                domainId,
                schoolId,
                type: 'krypton' as const,
                contestId,
                lifecycle: 'scheduled' as const,
                startAt: new Date('2026-10-01T01:30:00.000Z'),
                endAt: new Date('2026-10-01T03:00:00.000Z'),
                revision: 3,
            } as ExamEventDoc;
            const observedAt = new Date('2026-10-01T01:00:00.000Z');

            // Initial batch preparation fingerprint when both seats have activeSessionId: null
            const initialPrep = await loader.loadExamPreloginPreparation(
                eventDoc,
                2,
                async (subjects) =>
                    subjects.map((subject) => ({
                        endpointId: subject.endpointId,
                        online: true,
                        compatible: true,
                        serviceVersion: '0.5.0',
                        protocolVersion: 2,
                        capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                        activeSessionId: null,
                        resumableSessionId: null,
                    })),
                observedAt,
            );
            assert.equal(initialPrep.items.length, 2);

            const ticket2: ExamPreloginTicketDoc = {
                _id: new ObjectId('67a300000000000000000022'),
                batchId,
                domainId,
                eventId,
                eventRevision: 3,
                assignment: { assignmentId, revision: 2, fingerprint: fp },
                publicationRevision: 1,
                uid: 43,
                studentRecordId: student2RecordId,
                sourceSeatId: 'seat-2',
                bindingId: binding2Id,
                bindingRevision: 3,
                endpointId: 'ep_two',
                workspace: { kind: 'contest', contestId: contestId.toHexString(), path: `/exam-mode/${contestId.toHexString()}` },
                nonce: 'b'.repeat(32),
                ticketDigest: 'c'.repeat(64),
                issuedAt: new Date('2026-10-01T00:55:00.000Z'),
                expiresAt: new Date('2026-10-01T01:05:00.000Z'),
                state: 'issued',
                redemptionRequestId: null,
                redeemedAt: null,
                fingerprint: 'd'.repeat(64),
            };

            // Student #1 has ALREADY redeemed (ep_one now has activeSessionId: 'session_student_1').
            // Student #2 redeems now: preflightEndpoints must ONLY receive ep_two and MUST SUCCEED!
            const queriedEndpoints: string[] = [];
            await loader.validateExamPreloginTicketCurrent(
                eventDoc,
                ticket2,
                initialPrep.fingerprint,
                async (subjects) => {
                    assert.deepEqual(subjects, [{ endpointId: 'ep_two', uid: 43, contestId: contestId.toHexString() }]);
                    queriedEndpoints.push(...subjects.map((s) => s.endpointId));
                    return [
                        {
                            endpointId: 'ep_two',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                            activeSessionId: null,
                            resumableSessionId: null,
                        },
                    ];
                },
                observedAt,
            );
            assert.deepEqual(queriedEndpoints, ['ep_two']);

            // Disconnect-recovery replay on redeemed ticket2 passes retry context and accepts exact resumableSessionId
            const redeemedTicket2: ExamPreloginTicketDoc = {
                ...ticket2,
                state: 'redeemed',
                redemptionRequestId: 'wave5_redeem_replay_01',
                redeemedAt: new Date('2026-10-01T00:59:00.000Z'),
            };
            await loader.validateExamPreloginTicketCurrent(
                eventDoc,
                redeemedTicket2,
                initialPrep.fingerprint,
                async (subjects) => {
                    assert.deepEqual(subjects, [
                        {
                            endpointId: 'ep_two',
                            uid: 43,
                            contestId: contestId.toHexString(),
                            retry: { batchId: batchId.toHexString(), ticketId: redeemedTicket2._id.toHexString() },
                        },
                    ]);
                    return [
                        {
                            endpointId: 'ep_two',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                            activeSessionId: 'session_exact_2',
                            resumableSessionId: 'session_exact_2',
                        },
                    ];
                },
                observedAt,
            );

            // Mismatched resumableSessionId fails closed
            await assert.rejects(
                loader.validateExamPreloginTicketCurrent(
                    eventDoc,
                    redeemedTicket2,
                    initialPrep.fingerprint,
                    async () => [
                        {
                            endpointId: 'ep_two',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                            activeSessionId: 'session_other',
                            resumableSessionId: 'session_exact_2',
                        },
                    ],
                    observedAt,
                ),
                /exam_prelogin_resume_session_invalid/,
            );

            // Own binding revision drift still fails closed
            binding2Revision = 4;
            await assert.rejects(
                loader.validateExamPreloginTicketCurrent(eventDoc, ticket2, initialPrep.fingerprint, async () => [], observedAt),
                /exam_prelogin_activity_changed/,
            );
            binding2Revision = 3;

            // Classroom layout fingerprint drift still fails closed
            currentLayoutFp = 'e'.repeat(64);
            await assert.rejects(
                loader.validateExamPreloginTicketCurrent(eventDoc, ticket2, initialPrep.fingerprint, async () => [], observedAt),
                /exam_prelogin_activity_changed/,
            );
        } finally {
            Module._load = originalLoad;
            if (savedLoader) require.cache[loaderPath] = savedLoader;
            else delete require.cache[loaderPath];
            (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
        }
    });
});

describe('Wave 5 Task 4 (P0-52): keyed renewalNonce prevents lost-response retry idempotency deadlock with zero schema drift', () => {
    class ScalarMemoryCollection<T extends { _id: ObjectId }> {
        docs: T[] = [];
        replaceFilters: Array<Record<string, unknown>> = [];

        async createIndex() {
            return 'ok';
        }

        async findOne(filter: Record<string, unknown>): Promise<T | null> {
            const found = this.docs.find((doc) => mongoMatch(doc, filter));
            return found ? cloneValue(found) : null;
        }

        find(filter: Record<string, unknown>) {
            let rows = this.docs.filter((doc) => mongoMatch(doc, filter)).map((doc) => cloneValue(doc));
            const cursor = {
                sort: () => cursor,
                limit: (limit: number) => {
                    rows = rows.slice(0, limit);
                    return cursor;
                },
                toArray: async () => rows,
            };
            return cursor;
        }

        async insertOne(doc: T) {
            if (this.docs.some((item) => item._id.equals(doc._id))) {
                const err = new Error('duplicate key') as Error & { code: number };
                err.code = 11000;
                throw err;
            }
            this.docs.push(cloneValue(doc));
            return { insertedId: doc._id };
        }

        async insertMany(docs: T[]) {
            for (const doc of docs) await this.insertOne(doc);
            return { insertedCount: docs.length };
        }

        async replaceOne(filter: Record<string, unknown>, target: T) {
            this.replaceFilters.push(cloneValue(filter));
            const index = this.docs.findIndex((doc) => mongoMatch(doc, filter));
            if (index < 0) return { matchedCount: 0 };
            this.docs[index] = cloneValue(target);
            return { matchedCount: 1 };
        }

        async deleteMany(filter: Record<string, unknown>) {
            this.docs = this.docs.filter((doc) => !mongoMatch(doc, filter));
            return { deletedCount: 0 };
        }
    }

    function loadPreloginModule() {
        const dbPath = require.resolve('../src/service/db.ts');
        const modelPath = require.resolve('../src/model/exam-prelogin.ts');
        const prevDb = require.cache[dbPath];
        const prevModel = require.cache[modelPath];
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: { __esModule: true, default: { collection: () => new ScalarMemoryCollection() } },
        } as NodeModule;
        delete require.cache[modelPath];
        const mod = require(modelPath) as typeof import('../src/model/exam-prelogin');
        if (prevDb) require.cache[dbPath] = prevDb;
        else delete require.cache[dbPath];
        if (prevModel) require.cache[modelPath] = prevModel;
        else delete require.cache[modelPath];
        (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        return mod;
    }

    it('replays exact renewed digest/expiresAt on same-requestId lost-response retry even after renewal expires, renews on different requestId, and keeps 100% schema/fingerprint parity', async () => {
        const mod = loadPreloginModule();
        const eventId = new ObjectId('67a400000000000000000001');
        const assignmentId = new ObjectId('67a400000000000000000002');
        const clock = { now: new Date('2026-10-01T01:00:00.000Z') };
        const batches = new ScalarMemoryCollection<ExamPreloginBatchDoc>();
        const tickets = new ScalarMemoryCollection<ExamPreloginTicketDoc>();
        const retryPayloads: ExamPreloginRetryPayload[] = [];
        const vigilIdempotency = new Map<string, { payloadHash: string; projection: ExamPreloginProjection }>();
        let dropNextRetryResponse = true;
        let currentProjRev = 2;

        const service = new mod.ExamPreloginService(batches, tickets, {
            now: () => new Date(clock.now),
            ticketKey: 'cd'.repeat(32),
            dispatch: async (payload) => ({
                requestId: payload.requestId,
                batchId: payload.batchId,
                dispatchStatus: 'complete',
                projectionRevision: 1,
                summary: { queued: payload.items.length },
                items: payload.items.map((item) => ({
                    ticketId: item.ticketId,
                    endpointId: item.endpointId,
                    commandId: 'cmd_init_1',
                    status: 'queued',
                    stage: 'dispatch',
                    failureReason: null,
                })),
            }),
            retry: async (payload) => {
                retryPayloads.push(cloneValue(payload));
                const payloadHash = createHash('sha256').update(JSON.stringify(payload.tickets), 'utf8').digest('hex');
                const existing = vigilIdempotency.get(payload.idempotencyKey);
                if (existing) {
                    if (existing.payloadHash !== payloadHash) {
                        throw new Error('exam_prelogin_retry_idempotency_conflict');
                    }
                    return cloneValue(existing.projection);
                }
                currentProjRev += 1;
                const nextProj: ExamPreloginProjection = {
                    requestId: payload.originalRequestId,
                    batchId: payload.batchId,
                    dispatchStatus: 'complete',
                    projectionRevision: currentProjRev,
                    summary: { queued: 1 },
                    items: [
                        {
                            ticketId: payload.ticketIds[0],
                            endpointId: 'ep_retry_1',
                            commandId: `cmd_retry_${currentProjRev}`,
                            status: 'queued',
                            stage: 'dispatch',
                            failureReason: null,
                        },
                    ],
                };
                vigilIdempotency.set(payload.idempotencyKey, { payloadHash, projection: cloneValue(nextProj) });
                if (dropNextRetryResponse) {
                    dropNextRetryResponse = false;
                    throw new Error('network_response_lost');
                }
                return nextProj;
            },
        });

        const prep: ExamPreloginPreparation = mod.createExamPreloginPreparation({
            schemaVersion: 1,
            domainId: 'system',
            eventId,
            eventRevision: 1,
            assignment: { assignmentId, revision: 1, fingerprint: 'a'.repeat(64) },
            publicationRevision: 1,
            workspace: { kind: 'contest', contestId: '67a400000000000000000099', path: '/exam-mode/67a400000000000000000099' },
            items: [
                {
                    uid: 101,
                    studentRecordId: new ObjectId('67a400000000000000000011'),
                    sourceSeatId: 'S1',
                    bindingId: new ObjectId('67a400000000000000000021'),
                    bindingRevision: 1,
                    endpointId: 'ep_retry_1',
                    ready: true,
                    diagnostics: [],
                    endpoint: {
                        online: true,
                        serviceVersion: '0.5.0',
                        protocolVersion: 2,
                        capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                        activeSessionId: null,
                    },
                },
            ],
            hardErrorCount: 0,
            warningCount: 0,
        });
        const wf: ExamPreloginWorkflowBinding = {
            fingerprint: 'f'.repeat(64),
            executionRevision: 2,
            policy: { id: new ObjectId('67a400000000000000000031'), revision: 1, fingerprint: 'b'.repeat(64) },
            target: { id: new ObjectId('67a400000000000000000032'), revision: 1, fingerprint: 'c'.repeat(64) },
            targetCount: 1,
            startAt: new Date('2026-10-01T00:30:00.000Z'),
            hardEndAt: new Date('2026-10-01T03:00:00.000Z'),
        };

        const confirmed = await service.confirm({ preparation: prep, workflow: wf, requestId: 'wave5_confirm_0001', actorUid: 7 });
        const ticketId = confirmed.batch.ticketIds[0];

        // Unrenewed ticket MUST NOT have renewalRequestId in document or CAS filter
        assert.equal(Object.hasOwn(tickets.docs[0], 'renewalRequestId'), false);
        assert.equal(Object.hasOwn(mod.examPreloginTicketCasFilter(tickets.docs[0]), 'renewalRequestId'), false);

        // Apply projection rev=2 marking ticket expired
        await service.applyProjection('system', eventId, confirmed.batch._id, {
            ...confirmed.projection,
            projectionRevision: 2,
            summary: { expired: 1 },
            items: [{ ...confirmed.projection.items[0], status: 'expired', failureReason: 'command_expired' }],
        });

        // Advance past original ticket expiry; first retry renews ticket with renewalRequestId='wave5_retry_req_A' then drops response!
        clock.now = new Date(tickets.docs[0].expiresAt.getTime() + 10_000);
        await assert.rejects(
            service.retry({
                domainId: 'system',
                eventId,
                batchId: confirmed.batch._id,
                expectedProjectionRevision: 2,
                requestId: 'wave5_retry_req_A',
                actorUid: 7,
                ticketIds: [ticketId],
                validateCurrent: async () => ({ [ticketId.toHexString()]: null }),
            }),
            /network_response_lost/,
        );

        const renewedAfterDrop = cloneValue(tickets.docs[0]);
        const expectedNonceA = createHmac('sha256', Buffer.from('cd'.repeat(32), 'hex'))
            .update(`renew\0${ticketId.toHexString()}\0wave5_retry_req_A\0${renewedAfterDrop.issuedAt.toISOString()}`, 'utf8')
            .digest('hex')
            .slice(0, 32);
        assert.equal(renewedAfterDrop.nonce, expectedNonceA);
        // Zero schema drift: persisted ticket and CAS filter must NOT carry renewalRequestId
        assert.equal(Object.hasOwn(renewedAfterDrop, 'renewalRequestId'), false);
        assert.equal(Object.hasOwn(mod.examPreloginTicketCasFilter(renewedAfterDrop), 'renewalRequestId'), false);
        const legacyFingerprint = createHash('sha256')
            .update(
                JSON.stringify({
                    ticketId: renewedAfterDrop._id.toHexString(),
                    batchId: renewedAfterDrop.batchId.toHexString(),
                    domainId: renewedAfterDrop.domainId,
                    eventId: renewedAfterDrop.eventId.toHexString(),
                    eventRevision: renewedAfterDrop.eventRevision,
                    assignment: {
                        assignmentId: renewedAfterDrop.assignment.assignmentId.toHexString(),
                        revision: renewedAfterDrop.assignment.revision,
                        fingerprint: renewedAfterDrop.assignment.fingerprint,
                    },
                    publicationRevision: renewedAfterDrop.publicationRevision,
                    uid: renewedAfterDrop.uid,
                    studentRecordId: renewedAfterDrop.studentRecordId.toHexString(),
                    sourceSeatId: renewedAfterDrop.sourceSeatId,
                    bindingId: renewedAfterDrop.bindingId.toHexString(),
                    bindingRevision: renewedAfterDrop.bindingRevision,
                    endpointId: renewedAfterDrop.endpointId,
                    workspace: renewedAfterDrop.workspace,
                    nonce: renewedAfterDrop.nonce,
                    issuedAt: renewedAfterDrop.issuedAt.toISOString(),
                    expiresAt: renewedAfterDrop.expiresAt.toISOString(),
                    ticketDigest: renewedAfterDrop.ticketDigest,
                    state: renewedAfterDrop.state,
                    redemptionRequestId: renewedAfterDrop.redemptionRequestId,
                    redeemedAt: renewedAfterDrop.redeemedAt?.toISOString() || null,
                }),
                'utf8',
            )
            .digest('hex');
        assert.equal(renewedAfterDrop.fingerprint, legacyFingerprint);
        assert.equal(batches.docs[0].projection?.projectionRevision, 2);

        // Advance clock PAST the renewed ticket's expiresAt too!
        clock.now = new Date(renewedAfterDrop.expiresAt.getTime() + 60_000);

        // Replay with SAME requestId='wave5_retry_req_A' while projectionRevision is still 2:
        // Must NOT re-renew; must replay exact ticketDigest & expiresAt and succeed without idempotency conflict!
        const replayed = await service.retry({
            domainId: 'system',
            eventId,
            batchId: confirmed.batch._id,
            expectedProjectionRevision: 2,
            requestId: 'wave5_retry_req_A',
            actorUid: 7,
            ticketIds: [ticketId],
            validateCurrent: async () => ({ [ticketId.toHexString()]: null }),
        });
        assert.equal(replayed.projection.projectionRevision, 3);
        assert.equal(retryPayloads.length, 2);
        assert.deepEqual(retryPayloads[1].tickets, retryPayloads[0].tickets);
        assert.deepEqual(tickets.docs[0], renewedAfterDrop);

        // Mark rev=4 expired again, then retry with a DIFFERENT requestId='wave5_retry_req_B': MUST renew!
        await service.applyProjection('system', eventId, confirmed.batch._id, {
            ...replayed.projection,
            projectionRevision: 4,
            summary: { expired: 1 },
            items: [{ ...replayed.projection.items[0], status: 'expired', failureReason: 'command_expired' }],
        });
        currentProjRev = 4;
        clock.now = new Date(clock.now.getTime() + 10_000);
        const secondRetry = await service.retry({
            domainId: 'system',
            eventId,
            batchId: confirmed.batch._id,
            expectedProjectionRevision: 4,
            requestId: 'wave5_retry_req_B',
            actorUid: 7,
            ticketIds: [ticketId],
            validateCurrent: async () => ({ [ticketId.toHexString()]: null }),
        });
        assert.equal(secondRetry.projection.projectionRevision, 5);
        const expectedNonceB = createHmac('sha256', Buffer.from('cd'.repeat(32), 'hex'))
            .update(`renew\0${ticketId.toHexString()}\0wave5_retry_req_B\0${tickets.docs[0].issuedAt.toISOString()}`, 'utf8')
            .digest('hex')
            .slice(0, 32);
        assert.equal(tickets.docs[0].nonce, expectedNonceB);
        assert.notEqual(tickets.docs[0].ticketDigest, renewedAfterDrop.ticketDigest);
        assert.equal(tickets.replaceFilters.at(-1)?.nonce, expectedNonceA);
        assert.equal(Object.hasOwn(tickets.replaceFilters.at(-1) || {}, 'renewalRequestId'), false);

        // Materializing and redeeming the renewed ticket passes integrity checks with zero extra fields
        const material = await service.materialize({ batchId: confirmed.batch._id, ticketId, endpointId: 'ep_retry_1' });
        const redeemed = await service.redeem({
            ticket: material.ticket,
            batchId: confirmed.batch._id,
            endpointId: 'ep_retry_1',
            requestId: 'wave5_redeem_renewed_1',
            validateCurrent: async () => undefined,
        });
        assert.equal(redeemed.state, 'redeemed');
        assert.equal(Object.hasOwn(redeemed, 'renewalRequestId'), false);

        // Extra unknown fields (including legacy renewalRequestId) remain strictly forbidden by assertTicketIntegrity
        const saved = cloneValue(tickets.docs[0]);
        tickets.docs[0] = Object.assign(cloneValue(saved), { renewalRequestId: 'wave5_retry_req_B' });
        await assert.rejects(
            service.materialize({ batchId: confirmed.batch._id, ticketId, endpointId: 'ep_retry_1' }),
            (err: unknown) => err instanceof mod.ExamPreloginError && err.reason === 'ticket_schema_invalid',
        );
    });
});
