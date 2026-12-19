import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { ObjectId, type Document } from 'mongodb';
import * as framework from '@hydrooj/framework';
import { createDraftConfig } from '@hydrooj/common';
import { withExamEventBoundary } from '../src/model/exam-event-boundary';
import { recalcSetScores, type RecalcCollection, type SetRecalcInput } from '../src/lib/set-recalc';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';
import type { ExamEventDoc } from '../src/model/exam-event';
import type {
    ExamPreloginBatchDoc,
    ExamPreloginDispatchPayload,
    ExamPreloginPreparation,
    ExamPreloginProjection,
    ExamPreloginRetryPayload,
    ExamPreloginTicketDoc,
    ExamPreloginWorkflowBinding,
} from '../src/model/exam-prelogin';

const Module = require('node:module');

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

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

function pathValue(value: unknown, path: string): unknown {
    return path.split('.').reduce<unknown>((current, key) => {
        if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
        return (current as Record<string, unknown>)[key];
    }, value);
}

function mongoMatch(doc: unknown, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const actual = pathValue(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops && Array.isArray(ops.$in)) {
                const inList = ops.$in;
                const candidates = Array.isArray(actual) ? actual : [actual];
                return candidates.some((item) => inList.some((target: unknown) => sameValue(item, target)));
            }
            return sameValue(actual, expected);
        }
        if (Array.isArray(actual) && !Array.isArray(expected)) {
            return actual.some((item) => sameValue(item, expected));
        }
        return sameValue(actual, expected);
    });
}

class InstrumentedMongoCollection<T extends { _id: ObjectId }> {
    docs: T[] = [];
    counts = { find: 0, findOne: 0, insertOne: 0, insertMany: 0, replaceOne: 0 };
    findFilters: Record<string, unknown>[] = [];
    activeReplace = 0;
    peakReplace = 0;
    replaceDelayMs = 0;
    onInsertMany?: (docs: T[], options?: { ordered?: boolean }) => Promise<void> | void;
    onInsertOne?: (doc: T) => Promise<void> | void;

    async createIndex() {
        return 'ok';
    }

    async findOne(filter: Record<string, unknown>): Promise<T | null> {
        this.counts.findOne += 1;
        const found = this.docs.find((doc) => mongoMatch(doc, filter));
        return found ? cloneValue(found) : null;
    }

    find(filter: Record<string, unknown>) {
        this.counts.find += 1;
        this.findFilters.push(filter);
        let rows = this.docs.filter((doc) => mongoMatch(doc, filter)).map((doc) => cloneValue(doc));
        const cursor = {
            sort: (spec: Record<string, 1 | -1>) => {
                rows = [...rows].sort((left, right) => {
                    for (const [key, direction] of Object.entries(spec)) {
                        const lv = (left as Record<string, unknown>)[key];
                        const rv = (right as Record<string, unknown>)[key];
                        const lc = lv instanceof Date ? lv.toISOString() : lv instanceof ObjectId ? lv.toHexString() : String(lv);
                        const rc = rv instanceof Date ? rv.toISOString() : rv instanceof ObjectId ? rv.toHexString() : String(rv);
                        if (lc === rc) continue;
                        return (lc < rc ? -1 : 1) * direction;
                    }
                    return 0;
                });
                return cursor;
            },
            limit: (n: number) => {
                rows = rows.slice(0, n);
                return cursor;
            },
            toArray: async () => rows,
        };
        return cursor;
    }

    async insertOne(doc: T) {
        this.counts.insertOne += 1;
        await this.onInsertOne?.(doc);
        if (this.docs.some((item) => item._id.equals(doc._id))) {
            const error = new Error('duplicate key') as Error & { code: number };
            error.code = 11000;
            throw error;
        }
        this.docs.push(cloneValue(doc));
        return { insertedId: doc._id };
    }

    async insertMany(docs: T[], options?: { ordered?: boolean }) {
        this.counts.insertMany += 1;
        await this.onInsertMany?.(docs, options);
        const writeErrors: Array<{ code: number; index: number }> = [];
        for (let index = 0; index < docs.length; index++) {
            const doc = docs[index];
            if (this.docs.some((item) => item._id.equals(doc._id))) {
                writeErrors.push({ code: 11000, index });
                if (options?.ordered !== false) break;
                continue;
            }
            this.docs.push(cloneValue(doc));
        }
        if (writeErrors.length) {
            const error = new Error('bulk duplicate key') as Error & { code: number; writeErrors: Array<{ code: number; index: number }> };
            error.code = 11000;
            error.writeErrors = writeErrors;
            throw error;
        }
        return { insertedCount: docs.length };
    }

    async replaceOne(expected: T, target: T) {
        this.counts.replaceOne += 1;
        this.activeReplace += 1;
        this.peakReplace = Math.max(this.peakReplace, this.activeReplace);
        try {
            if (this.replaceDelayMs > 0) await setTimeout(this.replaceDelayMs);
            const index = this.docs.findIndex((doc) => sameValue(doc, expected));
            if (index < 0) return { matchedCount: 0 };
            this.docs[index] = cloneValue(target);
            return { matchedCount: 1 };
        } finally {
            this.activeReplace -= 1;
        }
    }

    async deleteMany(filter: Record<string, unknown>) {
        const before = this.docs.length;
        this.docs = this.docs.filter((doc) => !mongoMatch(doc, filter));
        return { deletedCount: before - this.docs.length };
    }
}

function loadPreloginModel() {
    const dbPath = require.resolve('../src/service/db.ts');
    const modelPath = require.resolve('../src/model/exam-prelogin.ts');
    const prevDb = require.cache[dbPath];
    const prevModel = require.cache[modelPath];
    const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;
    (global as unknown as { Hydro?: { model: Record<string, unknown> } }).Hydro = { model: {} };
    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: { __esModule: true, default: { collection: () => new InstrumentedMongoCollection() } },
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

function buildPreparation(
    createExamPreloginPreparation: typeof import('../src/model/exam-prelogin').createExamPreloginPreparation,
    eventId: ObjectId,
    assignmentId: ObjectId,
    count: number,
): ExamPreloginPreparation {
    const items = Array.from({ length: count }, (_, idx) => {
        const suffix = (idx + 1).toString(16).padStart(6, '0');
        return {
            uid: 100 + idx,
            studentRecordId: new ObjectId(`65b000000000000000${suffix}`),
            sourceSeatId: `seat-${idx + 1}`,
            bindingId: new ObjectId(`65b100000000000000${suffix}`),
            bindingRevision: 1,
            endpointId: `ep_${String(idx + 1).padStart(3, '0')}`,
            ready: true,
            diagnostics: [],
            endpoint: {
                online: true,
                serviceVersion: '0.5.0',
                protocolVersion: 2,
                capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                activeSessionId: null,
            },
        };
    });
    return createExamPreloginPreparation({
        schemaVersion: 1,
        domainId: 'system',
        eventId,
        eventRevision: 1,
        assignment: { assignmentId, revision: 1, fingerprint: 'a'.repeat(64) },
        publicationRevision: 1,
        workspace: { kind: 'contest', contestId: '65b200000000000000000001', path: '/exam-mode/65b200000000000000000001' },
        items,
        hardErrorCount: 0,
        warningCount: 0,
    });
}

function buildWorkflowBinding(targetCount: number, overrides: Partial<ExamPreloginWorkflowBinding> = {}): ExamPreloginWorkflowBinding {
    return {
        fingerprint: 'f'.repeat(64),
        executionRevision: 1,
        policy: { id: new ObjectId('65b300000000000000000001'), revision: 1, fingerprint: 'b'.repeat(64) },
        target: { id: new ObjectId('65b300000000000000000002'), revision: 1, fingerprint: 'c'.repeat(64) },
        targetCount,
        startAt: new Date('2026-08-12T00:30:00.000Z'),
        hardEndAt: new Date('2026-08-12T03:00:00.000Z'),
        ...overrides,
    };
}

describe('Batch 8 ARCH-037: ExamPreloginConfirmHandler atomic reservation inside withExamEventBoundary', () => {
    const preloginModel = loadPreloginModel();
    const { ExamPreloginService, createExamPreloginPreparation } = preloginModel;

    function createConfirmHarness() {
        const handlerPath = require.resolve('../src/handler/exam-prelogin.ts');
        const originalLoad = Module._load;
        const eventId = new ObjectId('66e100000000000000000001');
        const schoolId = new ObjectId('66e100000000000000000002');
        const assignmentId = new ObjectId('66e100000000000000000003');
        const now = new Date('2026-08-14T01:00:00.000Z');
        const prep = buildPreparation(createExamPreloginPreparation, eventId, assignmentId, 2);
        const wfBinding = buildWorkflowBinding(2);
        const workflowSnapshot = {
            schemaVersion: 1,
            fingerprint: wfBinding.fingerprint,
            hardErrorCount: 0,
            warningCount: 0,
            preparation: prep,
            network: {
                source: 'execution',
                configRevision: null,
                executionRevision: wfBinding.executionRevision,
                policy: wfBinding.policy,
                target: wfBinding.target,
                targetCount: 2,
                startAt: wfBinding.startAt,
                hardEndAt: wfBinding.hardEndAt,
                ready: true,
                reason: 'ready',
                appliedCount: 2,
                failedCount: 0,
                pendingCount: 0,
                preloginEndpointCount: 2,
                coveredPreloginCount: 2,
                missingPreloginEndpointIds: [],
            },
            monitoring: { ready: true, items: [] },
        };

        let eventDoc: ExamEventDoc = {
            _id: eventId,
            domainId: 'system',
            schoolId,
            title: 'ARCH-037 Event',
            type: 'krypton',
            lifecycle: 'scheduled',
            startAt: wfBinding.startAt,
            endAt: wfBinding.hardEndAt,
            ownerUid: 2,
            collaboratorUids: [],
            revision: 1,
            auditRef: `exam-event:${eventId.toHexString()}:1`,
            createdAt: now,
            createdBy: 2,
            updatedAt: now,
            updatedBy: 2,
        };
        let publication = { revision: 1, assignment: { assignmentId, revision: 1, fingerprint: prep.assignment.fingerprint } };
        let execution = { desiredState: 'active' as 'active' | 'stopped', revision: 1 };

        const batches = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
        const tickets = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
        const dispatches: ExamPreloginDispatchPayload[] = [];
        let dispatchHook: ((payload: ExamPreloginDispatchPayload) => Promise<ExamPreloginProjection>) | undefined;
        let preflightHook: (() => Promise<void>) | undefined;

        const realService = new ExamPreloginService(batches, tickets, {
            now: () => new Date(now),
            ticketKey: '01'.repeat(32),
            dispatch: async (payload) => {
                dispatches.push(cloneValue(payload));
                if (dispatchHook) return dispatchHook(payload);
                return {
                    requestId: payload.requestId,
                    batchId: payload.batchId,
                    dispatchStatus: 'complete',
                    projectionRevision: 1,
                    summary: { queued: payload.items.length },
                    items: payload.items.map((item, idx) => ({
                        ticketId: item.ticketId,
                        endpointId: item.endpointId,
                        commandId: `cmd_${idx + 1}`,
                        status: 'queued',
                        stage: 'dispatch',
                        failureReason: null,
                    })),
                };
            },
            retry: async () => {
                throw new Error('unexpected retry');
            },
        });

        class StubHandler {
            domain = { _id: 'system' };
            user = { _id: 2, hasPerm: () => true, hasPriv: () => true };
            request: { ip: string; path: string; headers: Record<string, string>; body: Record<string, unknown> } = {
                ip: '127.0.0.1',
                path: '/test',
                headers: {},
                body: {},
            };

            response: { body?: unknown; addHeader: () => void } = { addHeader: () => undefined };
        }

        const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: StubHandler,
                        OplogModel: { log: async () => undefined },
                        requireServiceToken: () => undefined,
                    };
                }
                if (request === '../lib/exam-teacher-http-error') {
                    return {
                        throwExamTeacherValidationError: (_scope: string, reason: string) => {
                            throw new Error(`teacher_error:${reason}`);
                        },
                    };
                }
                if (request === '../model/builtin') return { PERM: { PERM_CREATE_EXAM_EVENT: 1n } };
                if (request === '../model/exam-event-access') {
                    return {
                        assertCanManageExamEvent: async () => undefined,
                        hideUnavailableExamEvent: () => undefined,
                        isExamInfrastructureAdmin: () => true,
                    };
                }
                if (request === '../model/exam-event') return { examEventService: { get: async () => eventDoc } };
                if (request === '../model/exam-network-config') return { ExamNetworkConfigError: class extends Error {} };
                if (request === '../model/exam-network-execution') {
                    return { examNetworkExecutionService: { get: async () => execution } };
                }
                if (request === '../model/exam-prelogin-loader') {
                    return {
                        ExamPreloginRetryReadinessError: class extends Error {},
                        loadExamPreloginDispatchRecovery: async () => null,
                        validateExamPreloginTicketCurrent: async () => undefined,
                        validateExamPreloginTicketsCurrent: async () => ({}),
                    };
                }
                if (request === '../model/exam-prelogin-workflow') {
                    return {
                        loadExamPreloginWorkflow: async () => {
                            if (preflightHook) await preflightHook();
                            return workflowSnapshot;
                        },
                        validateExamPreloginRetryWorkflow: async () => undefined,
                    };
                }
                if (request === '../model/exam-prelogin') return preloginModel;
                if (request === '../model/exam-seat-assignment') {
                    return {
                        ExamSeatAssignmentError: class extends Error {},
                        isExamSeatAssignmentV2: () => true,
                        examSeatAssignmentService: {
                            getRevision: async () => ({ _id: assignmentId, revision: 1, fingerprint: prep.assignment.fingerprint }),
                            getPublication: async () => publication,
                        },
                    };
                }
                if (request === '../model/exam-seat-assignment-readiness') return { ExamSeatAssignmentReadinessError: class extends Error {} };
                if (request === '../model/exam-seat-plan') return { ExamSeatPlanError: class extends Error {} };
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === '../service/vigil-bridge') {
                    return {
                        classifyVigilBridgeFailure: () => ({ deliveryUnknown: true, reason: 'vigil_delivery_unknown', errorName: 'Error' }),
                        parseVigilExamPreloginProjection: (body: unknown) => body,
                        preflightExamPreloginOnVigil: async () => [],
                    };
                }
                if (request === '../service/exam-prelogin') {
                    return {
                        isExamPreloginV2WriterEnabled: () => true,
                        isExamPreloginWorkflowWriterEnabled: () => true,
                        getExamPreloginService: () => realService,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const init = async () => {
            delete require.cache[handlerPath];
            await require(handlerPath).apply({
                Route: (name: string, _path: string, ctor: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) =>
                    routes.set(name, ctor),
            });
            Module._load = originalLoad;
        };

        return {
            init,
            cleanup: () => {
                Module._load = originalLoad;
                delete require.cache[handlerPath];
            },
            eventId,
            prep,
            wfBinding,
            batches,
            tickets,
            dispatches,
            setEvent: (patch: Partial<ExamEventDoc>) => {
                eventDoc = { ...eventDoc, ...patch };
            },
            setPublicationRevision: (revision: number) => {
                publication = { ...publication, revision };
            },
            setExecution: (next: { desiredState: 'active' | 'stopped'; revision: number }) => {
                execution = next;
            },
            setPreflightHook: (fn: (() => Promise<void>) | undefined) => {
                preflightHook = fn;
            },
            setDispatchHook: (fn: ((payload: ExamPreloginDispatchPayload) => Promise<ExamPreloginProjection>) | undefined) => {
                dispatchHook = fn;
            },
            invokeConfirm: async (requestId: string) => {
                const Confirm = routes.get('exam_prelogin_confirm')!;
                const handler = new Confirm();
                handler.request.body = {
                    assignmentRevision: 1,
                    preparationFingerprint: prep.fingerprint,
                    workflowFingerprint: wfBinding.fingerprint,
                    requestId,
                };
                await handler.post(handler.request.body, eventId, 1, prep.fingerprint, wfBinding.fingerprint, requestId);
                return handler.response.body as { batch: { state: string; batchId: string } };
            },
        };
    }

    it('persists dispatching batch and tickets inside withExamEventBoundary and releases boundary before Vigil HTTP dispatch', async () => {
        const h = createConfirmHarness();
        await h.init();
        try {
            const reserveInserted = deferred<void>();
            const resumeReserve = deferred<void>();
            const dispatchStarted = deferred<void>();
            const dispatchGate = deferred<ExamPreloginProjection>();

            h.batches.onInsertOne = async () => {
                reserveInserted.resolve();
                await resumeReserve.promise;
            };
            h.setDispatchHook(async (payload) => {
                dispatchStarted.resolve();
                const projection = await dispatchGate.promise;
                return { ...projection, batchId: payload.batchId, requestId: payload.requestId };
            });

            const confirmPromise = h.invokeConfirm('prelogin_arch037_atomic_1');
            await reserveInserted.promise;

            // While batch/ticket reservation is still executing, withExamEventBoundary MUST be held.
            let boundaryEnteredDuringReserve = false;
            const concurrentStop = withExamEventBoundary('system', h.eventId, async () => {
                boundaryEnteredDuringReserve = true;
                assert.equal(h.batches.docs.length, 1);
                assert.equal(h.batches.docs[0].state, 'dispatching');
                assert.equal(h.tickets.docs.length, 2);
                return 'observed_after_reserve';
            });
            await setTimeout(10);
            assert.equal(boundaryEnteredDuringReserve, false);

            // Release reservation; confirm exits withExamEventBoundary and enters Vigil HTTP dispatch.
            resumeReserve.resolve();
            assert.equal(await concurrentStop, 'observed_after_reserve');
            assert.equal(boundaryEnteredDuringReserve, true);

            // While outbound Vigil HTTP hangs, withExamEventBoundary MUST be free.
            await dispatchStarted.promise;
            assert.equal(await withExamEventBoundary('system', h.eventId, async () => 'free_during_vigil_http'), 'free_during_vigil_http');

            dispatchGate.resolve({
                requestId: 'prelogin_arch037_atomic_1',
                batchId: h.batches.docs[0]._id.toHexString(),
                dispatchStatus: 'complete',
                projectionRevision: 1,
                summary: { queued: 2 },
                items: h.tickets.docs.map((ticket, idx) => ({
                    ticketId: ticket._id.toHexString(),
                    endpointId: ticket.endpointId,
                    commandId: `cmd_${idx + 1}`,
                    status: 'queued',
                    stage: 'dispatch',
                    failureReason: null,
                })),
            });
            const response = await confirmPromise;
            assert.equal(response.batch.state, 'dispatched');
            assert.equal(h.dispatches.length, 1);
        } finally {
            h.cleanup();
        }
    });

    it('rejects confirm without persisting or dispatching when network stops, seats republish, or event archives before boundary entry', async () => {
        for (const scenario of [
            { name: 'network stopped', mutate: (h: ReturnType<typeof createConfirmHarness>) => h.setExecution({ desiredState: 'stopped', revision: 2 }), reason: 'workflow_fingerprint_changed' },
            { name: 'seats republished', mutate: (h: ReturnType<typeof createConfirmHarness>) => h.setPublicationRevision(2), reason: 'preparation_fingerprint_changed' },
            { name: 'event archived', mutate: (h: ReturnType<typeof createConfirmHarness>) => h.setEvent({ lifecycle: 'archived', revision: 2 }), reason: 'preparation_fingerprint_changed' },
        ]) {
            const h = createConfirmHarness();
            await h.init();
            try {
                h.setPreflightHook(async () => {
                    await withExamEventBoundary('system', h.eventId, async () => {
                        scenario.mutate(h);
                    });
                });
                await assert.rejects(
                    h.invokeConfirm(`prelogin_race_${scenario.name.replace(/\s+/g, '_')}`),
                    new RegExp(`teacher_error:${scenario.reason}`),
                );
                assert.equal(h.batches.docs.length, 0, `${scenario.name}: must not persist batch`);
                assert.equal(h.tickets.docs.length, 0, `${scenario.name}: must not persist tickets`);
                assert.equal(h.dispatches.length, 0, `${scenario.name}: must not dispatch to Vigil`);
            } finally {
                h.cleanup();
            }
        }
    });
});

describe('Batch 8 PERF-144: ExamPreloginService batched reads and writes on 500-ticket batch', () => {
    const { ExamPreloginService, createExamPreloginPreparation, createExamPreloginDispatchRecovery } = loadPreloginModel();

    it('batches confirm, applyProjection, and retry for 500 tickets without sequential findOne/insertOne/replaceOne stalls', async () => {
        const eventId = new ObjectId('66e200000000000000000001');
        const assignmentId = new ObjectId('66e200000000000000000002');
        const clock = { now: new Date('2026-08-12T01:00:00.000Z') };
        const batches = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
        const tickets = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
        tickets.replaceDelayMs = 4;

        let latestProjection!: ExamPreloginProjection;
        const service = new ExamPreloginService(batches, tickets, {
            now: () => new Date(clock.now),
            ticketKey: '02'.repeat(32),
            dispatch: async (payload) => {
                latestProjection = {
                    requestId: payload.requestId,
                    batchId: payload.batchId,
                    dispatchStatus: 'complete',
                    projectionRevision: 1,
                    summary: { queued: payload.items.length },
                    items: payload.items.map((item, idx) => ({
                        ticketId: item.ticketId,
                        endpointId: item.endpointId,
                        commandId: `cmd_init_${idx + 1}`,
                        status: 'queued',
                        stage: 'dispatch',
                        failureReason: null,
                    })),
                };
                return latestProjection;
            },
            retry: async (payload: ExamPreloginRetryPayload) => ({
                ...latestProjection,
                projectionRevision: latestProjection.projectionRevision + 1,
                summary: { queued: payload.tickets.length },
                items: latestProjection.items.map((item, idx) => ({
                    ...item,
                    commandId: `cmd_retry_${idx + 1}`,
                    status: 'queued' as const,
                    stage: 'dispatch' as const,
                    failureReason: null,
                })),
            }),
        });

        const prep = buildPreparation(createExamPreloginPreparation, eventId, assignmentId, 500);
        const confirmed = await service.confirm({
            preparation: prep,
            workflow: buildWorkflowBinding(500),
            requestId: 'prelogin_500_seats_1',
            actorUid: 7,
        });

        assert.equal(tickets.docs.length, 500);
        assert.equal(tickets.counts.findOne, 0, 'confirm must not issue per-ticket findOne');
        assert.equal(tickets.counts.insertOne, 0, 'confirm must use insertMany when supported');
        assert.equal(tickets.counts.find, 1, 'confirm must read existing batch tickets in 1 find({ batchId })');
        assert.equal(tickets.counts.insertMany, 1, 'confirm must persist all 500 tickets in 1 insertMany');

        // applyProjection on 500 tickets: 1 find({ batchId }), 0 findOne
        tickets.counts = { find: 0, findOne: 0, insertOne: 0, insertMany: 0, replaceOne: 0 };
        latestProjection = {
            ...confirmed.projection,
            projectionRevision: 2,
            summary: { expired: 500 },
            items: confirmed.projection.items.map((item) => ({
                ...item,
                status: 'expired' as const,
                failureReason: 'command_expired',
            })),
        };
        const applied = await service.applyProjection('system', eventId, confirmed.batch._id, latestProjection);
        assert.equal(applied.changed, true);
        assert.equal(tickets.counts.findOne, 0, 'applyProjection must not issue 500 findOne calls');
        assert.equal(tickets.counts.find, 1, 'applyProjection must load tickets in 1 batched find({ batchId })');

        // retry all 500 expired tickets: 1 $in find + bounded parallel replaceOne + 1 batch find in applyProjection
        tickets.counts = { find: 0, findOne: 0, insertOne: 0, insertMany: 0, replaceOne: 0 };
        tickets.findFilters = [];
        tickets.peakReplace = 0;
        clock.now = new Date(tickets.docs[0].expiresAt.getTime() + 1000);
        const retried = await service.retry({
            domainId: 'system',
            eventId,
            batchId: confirmed.batch._id,
            expectedProjectionRevision: 2,
            requestId: 'prelogin_500_retry_1',
            actorUid: 7,
            ticketIds: confirmed.batch.ticketIds,
            validateCurrent: async (loaded) => Object.fromEntries(loaded.map((ticket) => [ticket._id.toHexString(), null])),
        });
        assert.equal(retried.projection.projectionRevision, 3);
        assert.equal(tickets.counts.findOne, 0, 'retry must not issue per-ticket findOne');
        assert.equal(tickets.counts.find, 2, 'retry should run 1 _id $in find + 1 batchId find inside applyProjection');
        assert.ok(tickets.findFilters[0]._id && typeof tickets.findFilters[0]._id === 'object' && '$in' in tickets.findFilters[0]._id);
        assert.equal(tickets.counts.replaceOne, 500);
        assert.ok(tickets.peakReplace > 1 && tickets.peakReplace <= 24, `expected bounded parallel renewals, got peak=${tickets.peakReplace}`);
    });

    it('recovers from ordered:false insertMany duplicate-key bulk errors via batched readback and rethrows mixed errors', async () => {
        const eventId = new ObjectId('66e200000000000000000011');
        const assignmentId = new ObjectId('66e200000000000000000012');
        const now = new Date('2026-08-12T01:00:00.000Z');
        const batches = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
        const tickets = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
        const service = new ExamPreloginService(batches, tickets, {
            now: () => new Date(now),
            ticketKey: '03'.repeat(32),
            dispatch: async (payload) => ({
                requestId: payload.requestId,
                batchId: payload.batchId,
                dispatchStatus: 'complete',
                projectionRevision: 1,
                summary: { queued: payload.items.length },
                items: payload.items.map((item, idx) => ({
                    ticketId: item.ticketId,
                    endpointId: item.endpointId,
                    commandId: `cmd_dup_${idx + 1}`,
                    status: 'queued',
                    stage: 'dispatch',
                    failureReason: null,
                })),
            }),
            retry: async () => {
                throw new Error('unexpected retry');
            },
        });

        const prep = buildPreparation(createExamPreloginPreparation, eventId, assignmentId, 3);
        const reserved = await service.reserveConfirm({
            preparation: prep,
            workflow: buildWorkflowBinding(3),
            requestId: 'prelogin_dup_bulk_1',
            actorUid: 7,
        });
        assert.equal(reserved.state, 'dispatching');
        const preInsertedFirst = cloneValue(reserved.tickets[0]);
        // Simulate partial crash: remove tickets 1..2 from DB, and race inserting ticket 0 during insertMany.
        tickets.docs = [];
        tickets.onInsertMany = async () => {
            tickets.docs.push(cloneValue(preInsertedFirst));
        };
        const recovery = createExamPreloginDispatchRecovery(prep, reserved.batch.ticketIds);
        const resumed = await service.resumeDispatching(reserved.batch, recovery);
        assert.equal(resumed.batch.state, 'dispatched');
        assert.equal(tickets.docs.length, 3);

        // Non-11000 mixed error in writeErrors must NOT be swallowed as duplicate-key.
        const batches2 = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
        const tickets2 = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
        tickets2.onInsertMany = async () => {
            const mixedError = new Error('mixed_bulk_failure') as Error & { code: number; writeErrors: Array<{ code: number }> };
            mixedError.code = 11000;
            mixedError.writeErrors = [{ code: 11000 }, { code: 121 }];
            throw mixedError;
        };
        const service2 = new ExamPreloginService(batches2, tickets2, {
            now: () => new Date(now),
            ticketKey: '03'.repeat(32),
            dispatch: async () => {
                throw new Error('should not dispatch');
            },
            retry: async () => {
                throw new Error('unexpected retry');
            },
        });
        await assert.rejects(
            service2.reserveConfirm({
                preparation: prep,
                workflow: buildWorkflowBinding(3),
                requestId: 'prelogin_mixed_bulk_err',
                actorUid: 7,
            }),
            /mixed_bulk_failure/,
        );

        // MongoBulkWriteError carrying both duplicate-key writeErrors and a WriteConcernError
        // (via result.getWriteConcernError(), result.result.writeConcernErrors, writeConcernErrors, or err)
        // must NEVER be swallowed as duplicate-key.
        const writeConcernScenarios: Array<{ name: string; buildError: () => Error }> = [
            {
                name: 'result.getWriteConcernError()',
                buildError: () =>
                    Object.assign(new Error('bulk_dup_plus_wce_getter'), {
                        code: 11000,
                        writeErrors: [{ code: 11000 }],
                        result: {
                            getWriteConcernError: () => ({ code: 64, errmsg: 'waiting for replication timed out' }),
                        },
                    }),
            },
            {
                name: 'result.result.writeConcernErrors',
                buildError: () =>
                    Object.assign(new Error('bulk_dup_plus_wce_raw'), {
                        code: 11000,
                        writeErrors: [{ code: 11000 }],
                        result: {
                            result: {
                                writeConcernErrors: [{ code: 64, errmsg: 'waiting for replication timed out' }],
                            },
                        },
                    }),
            },
            {
                name: 'top-level writeConcernErrors',
                buildError: () =>
                    Object.assign(new Error('bulk_dup_plus_wce_array'), {
                        code: 11000,
                        writeErrors: [{ code: 11000 }],
                        writeConcernErrors: [{ code: 64, errmsg: 'waiting for replication timed out' }],
                    }),
            },
            {
                name: 'wrapped WriteConcernError in err',
                buildError: () =>
                    Object.assign(new Error('bulk_wrapped_wce_err'), {
                        code: 11000,
                        writeErrors: [{ code: 11000 }],
                        err: { code: 64, errmsg: 'waiting for replication timed out' },
                    }),
            },
        ];

        for (let idx = 0; idx < writeConcernScenarios.length; idx++) {
            const scenario = writeConcernScenarios[idx];
            const b = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
            const t = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
            t.onInsertMany = async () => {
                throw scenario.buildError();
            };
            const svc = new ExamPreloginService(b, t, {
                now: () => new Date(now),
                ticketKey: '03'.repeat(32),
                dispatch: async () => {
                    throw new Error('should not dispatch');
                },
                retry: async () => {
                    throw new Error('unexpected retry');
                },
            });
            await assert.rejects(
                svc.reserveConfirm({
                    preparation: prep,
                    workflow: buildWorkflowBinding(3),
                    requestId: `prelogin_wce_${idx}`,
                    actorUid: 7,
                }),
                /bulk_/,
                `expected ${scenario.name} to be rethrown`,
            );
        }

        // dispatchReserved enforces ticket ID parity against current.ticketIds
        const b3 = new InstrumentedMongoCollection<ExamPreloginBatchDoc>();
        const t3 = new InstrumentedMongoCollection<ExamPreloginTicketDoc>();
        const svc3 = new ExamPreloginService(b3, t3, {
            now: () => new Date(now),
            ticketKey: '03'.repeat(32),
            dispatch: async () => {
                throw new Error('should not dispatch mismatched tickets');
            },
            retry: async () => {
                throw new Error('unexpected retry');
            },
        });
        const r3 = await svc3.reserveConfirm({
            preparation: prep,
            workflow: buildWorkflowBinding(3),
            requestId: 'prelogin_dispatch_ticket_parity',
            actorUid: 7,
        });
        assert.equal(r3.state, 'dispatching');
        const swappedTickets = [r3.tickets[1], r3.tickets[0], r3.tickets[2]];
        await assert.rejects(
            svc3.dispatchReserved(r3.batch, swappedTickets),
            (error: unknown) => error instanceof Error && (error as { reason?: string }).reason === 'batch_ticket_ids_invalid',
        );
    });
});

describe('Batch 8 ARCH-049: recalcSetScores fences initial statusRecalcToken claim with expectedRevision', () => {
    const tid = new ObjectId('cccccccccccccccccccccccc');
    const domainId = 'system';

    class RecalcMemoryCollection implements RecalcCollection {
        updateFilters: Document[] = [];
        beforeUpdate?: (filter: Document, update: Document) => Promise<void> | void;

        constructor(public docs: Document[]) {}

        find(filter: Document) {
            return {
                toArray: async () => this.docs.filter((doc) => mongoMatch(doc, filter)).map((doc) => cloneValue(doc)),
            };
        }

        async updateOne(filter: Document, update: Document) {
            this.updateFilters.push(filter);
            await this.beforeUpdate?.(filter, update);
            const doc = this.docs.find((item) => mongoMatch(item, filter));
            if (!doc) return { matchedCount: 0 };
            Object.assign(doc, update.$set);
            for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
            return { matchedCount: 1 };
        }
    }

    function createRecalcFixture(revision: number, existingToken?: string) {
        const config = createDraftConfig('homework');
        config.revision = revision;
        const contest: Document = {
            domainId,
            docType: 30,
            docId: tid,
            setConfig: config,
            ...(existingToken ? { statusRecalcToken: existingToken } : {}),
        };
        const roundId = new ObjectId();
        const rounds = new RecalcMemoryCollection([
            {
                _id: roundId,
                domainId,
                tid,
                participantKey: 'u:1',
                roundNo: 1,
                state: 'closed',
                startedAt: new Date(100_000),
                closedAt: new Date(200_000),
                paperPids: [1],
                total: 0,
                passed: false,
                scoreRevision: revision,
            },
        ]);
        const statuses = new RecalcMemoryCollection([{ domainId, docType: 30, docId: tid, uid: 1, score: 0 }]);
        const answers = new RecalcMemoryCollection([{ domainId, roundId, pid: 1, rawScore: 100, acceptedAt: new Date(110_000) }]);
        const records = new RecalcMemoryCollection([]);
        const contests = new RecalcMemoryCollection([contest]);
        const input: SetRecalcInput = {
            domainId,
            tid,
            changedPids: [1],
            score: { 1: 100 },
            codePids: new Set(),
            collections: { contests, statuses, rounds, answers, records },
            logger: { info: () => undefined, error: () => undefined },
            now: new Date(300_000),
        };
        return { input, contests, statuses, rounds, contest };
    }

    it('rejects stale expectedRevision=5 without overwriting live tokenB at revision=6', async () => {
        const f = createRecalcFixture(6, 'tokenB');
        f.input.expectedRevision = 5;

        await assert.rejects(recalcSetScores(f.input), /set_recalc_superseded/);
        assert.equal(f.contests.docs[0].statusRecalcToken, 'tokenB');
        assert.equal(f.contests.updateFilters.length, 1);
        assert.equal(f.contests.updateFilters[0]['setConfig.revision'], 5);
    });

    it('allows concurrent newer revision=6 recalc to complete undisturbed when stale revision=5 recalc races its initial claim', async () => {
        const f = createRecalcFixture(5);
        const stalePaused = deferred<void>();
        const releaseStale = deferred<void>();
        let interceptedFirst = false;

        f.contests.beforeUpdate = async (filter) => {
            if (!interceptedFirst && filter['setConfig.revision'] === 5) {
                interceptedFirst = true;
                stalePaused.resolve();
                await releaseStale.promise;
            }
        };

        const staleRun = recalcSetScores({ ...f.input, expectedRevision: 5 });
        await stalePaused.promise;

        // Teacher saves new revision=6 and starts newer recalc.
        f.contests.docs[0].setConfig.revision = 6;
        const freshRun = recalcSetScores({ ...f.input, expectedRevision: 6 });

        releaseStale.resolve();
        await assert.rejects(staleRun, /set_recalc_superseded/);
        await freshRun;

        assert.equal(f.contests.docs[0].statusRecalcToken, undefined);
        assert.equal(f.statuses.docs[0].score, 100);
    });

    it('distinguishes set_recalc_contest_missing when the contest document does not exist', async () => {
        const f = createRecalcFixture(5);
        f.contests.docs = [];
        f.input.expectedRevision = 5;

        await assert.rejects(recalcSetScores(f.input), /set_recalc_contest_missing/);
    });
});

describe('Batch 8 ARCH-057: exam-classroom domain/delete preserves multi-domain shared import batches', () => {
    it('deletes only single-domain batches owned exclusively by the deleted domain', async () => {
        const modelPath = require.resolve('../src/model/exam-classroom.ts');
        const dbPath = require.resolve('../src/service/db.ts');
        const originalLoad = Module._load;
        const prevModel = require.cache[modelPath];
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;

        const classrooms = [
            { _id: new ObjectId(), domainId: 'cs-dept' },
            { _id: new ObjectId(), domainId: 'system' },
        ];
        const batches = [
            { _id: 'batch-single', domainIds: ['cs-dept'] },
            { _id: 'batch-shared', domainIds: ['cs-dept', 'system'] },
            { _id: 'batch-other', domainIds: ['system'] },
        ];
        const batchDeleteFilters: Record<string, unknown>[] = [];

        const makeColl = (name: string) => ({
            createIndex: async () => 'ok',
            deleteMany: async (filter: Record<string, unknown>) => {
                if (name === 'exam.classrooms') {
                    for (let i = classrooms.length - 1; i >= 0; i--) {
                        if (mongoMatch(classrooms[i], filter)) classrooms.splice(i, 1);
                    }
                    return { deletedCount: 1 };
                }
                batchDeleteFilters.push(filter);
                let deleted = 0;
                for (let i = batches.length - 1; i >= 0; i--) {
                    if (mongoMatch(batches[i], filter)) {
                        batches.splice(i, 1);
                        deleted++;
                    }
                }
                return { deletedCount: deleted };
            },
        });

        (global as unknown as { Hydro?: { model: Record<string, unknown> } }).Hydro = { model: {} };
        delete require.cache[modelPath];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../service/db' && parent?.filename === modelPath) {
                return { __esModule: true, default: { collection: (name: string) => makeColl(name) } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const mod = require(modelPath) as typeof import('../src/model/exam-classroom');
            let onDelete!: (domainId: string) => Promise<void>;
            await mod.apply({
                on: (event: string, listener: (domainId: string) => Promise<void>) => {
                    if (event === 'domain/delete') onDelete = listener;
                },
            } as never);

            await onDelete('cs-dept');
            assert.deepEqual(batchDeleteFilters, [{ domainIds: ['cs-dept'] }]);
            assert.deepEqual(
                batches.map((doc) => doc._id),
                ['batch-shared', 'batch-other'],
            );
            assert.deepEqual(
                classrooms.map((doc) => doc.domainId),
                ['system'],
            );
        } finally {
            Module._load = originalLoad;
            if (prevModel) require.cache[modelPath] = prevModel;
            else delete require.cache[modelPath];
            void dbPath;
            (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        }
    });
});

describe('Batch 8 PERF-160: virtual.attempts non-partial index and status filter on getOfficialAttempt', () => {
    it('creates non-partial { domainId, sourceContestId, uid, status } index and filters official statuses directly', async () => {
        const dbPath = require.resolve('../src/service/db.ts');
        const problemPath = require.resolve('../src/model/problem.ts');
        const virtualPath = require.resolve('../src/model/virtual-contest.ts');
        const prevDb = require.cache[dbPath];
        const prevProblem = require.cache[problemPath];
        const prevVirtual = require.cache[virtualPath];
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;

        (global as unknown as { Hydro?: { model: Record<string, unknown> } }).Hydro = { model: {} };
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: { collection: () => ({ createIndex: async () => 'ok' }) },
        } as NodeModule;
        require.cache[problemPath] = {
            id: problemPath,
            filename: problemPath,
            loaded: true,
            exports: { getList: async () => ({}) },
        } as NodeModule;
        delete require.cache[virtualPath];

        try {
            const { VirtualContestService } = require(virtualPath) as typeof import('../src/model/virtual-contest');
            const createdIndexes: Array<{ keys: Record<string, unknown>; options?: Record<string, unknown> }> = [];
            const findFilters: Record<string, unknown>[] = [];
            const contestId = new ObjectId('66e300000000000000000001');
            const now = new Date('2026-08-01T04:00:00.000Z');
            const rows = [
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    sourceContestId: contestId,
                    uid: 42,
                    status: 'cancelled',
                    startAt: new Date('2026-08-01T03:00:00.000Z'),
                    endAt: new Date('2026-08-01T05:00:00.000Z'),
                    endedAt: null,
                    cancelledAt: new Date('2026-08-01T03:05:00.000Z'),
                    voidedAt: null,
                    firstRecordAt: null,
                    snapshot: { rule: 'acm', pids: [1], score: {}, title: 'C', durationMs: 7200_000, lockOffsetMs: null, sourceBeginAt: now, sourceEndAt: now, langs: [] },
                    journal: [],
                    rev: 2,
                    createdAt: new Date('2026-08-01T03:00:00.000Z'),
                },
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    sourceContestId: contestId,
                    uid: 42,
                    status: 'ended',
                    startAt: new Date('2026-08-01T03:10:00.000Z'),
                    endAt: new Date('2026-08-01T05:10:00.000Z'),
                    endedAt: new Date('2026-08-01T03:50:00.000Z'),
                    cancelledAt: null,
                    voidedAt: null,
                    firstRecordAt: null,
                    snapshot: { rule: 'acm', pids: [1], score: {}, title: 'C', durationMs: 7200_000, lockOffsetMs: null, sourceBeginAt: now, sourceEndAt: now, langs: [] },
                    journal: [],
                    rev: 2,
                    createdAt: new Date('2026-08-01T03:10:00.000Z'),
                },
            ];

            const svc = new VirtualContestService({
                attempts: {
                    createIndex: async (keys: Record<string, unknown>, options?: Record<string, unknown>) => {
                        createdIndexes.push({ keys, options });
                        return 'ok';
                    },
                    find: (filter: Record<string, unknown>) => {
                        findFilters.push(filter);
                        return { toArray: async () => rows.filter((row) => mongoMatch(row, filter)) };
                    },
                    findOne: async () => null,
                    insertOne: async () => ({ insertedId: new ObjectId() }),
                    updateOne: async () => ({ matchedCount: 0 }),
                    findOneAndUpdate: async () => null,
                    deleteMany: async () => ({ deletedCount: 0 }),
                } as never,
                now: () => now,
            });

            await svc.ensureIndexes();
            const nonPartial = createdIndexes.find(
                (entry) =>
                    sameValue(entry.keys, { domainId: 1, sourceContestId: 1, uid: 1, status: 1 }) &&
                    !entry.options?.partialFilterExpression,
            );
            assert.ok(nonPartial, 'expected non-partial index { domainId: 1, sourceContestId: 1, uid: 1, status: 1 }');

            const official = await svc.getOfficialAttempt('system', contestId, 42);
            assert.equal(official?.status, 'ended');
            assert.equal(findFilters.length, 1);
            assert.deepEqual(findFilters[0].status, { $in: ['active', 'ended'] });
        } finally {
            if (prevDb) require.cache[dbPath] = prevDb;
            else delete require.cache[dbPath];
            if (prevProblem) require.cache[problemPath] = prevProblem;
            else delete require.cache[problemPath];
            if (prevVirtual) require.cache[virtualPath] = prevVirtual;
            else delete require.cache[virtualPath];
            (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        }
    });
});

describe('Batch 8 PERF-142: exam-event-access admin bypass and batched contest ownership loading', () => {
    it('executes 0 contest queries for admins/PERM_EDIT_CONTEST and 1 projected $in query + 1 schoolScope resolve for PERM_EDIT_CONTEST_SELF', async () => {
        const prevHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        const hydroModel: Record<string, unknown> = {};
        (global as unknown as { Hydro?: { model: Record<string, unknown> } }).Hydro = { model: hydroModel };
        const { PERM, PRIV } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');
        const { ContestNotFoundError } = require('../src/error.ts') as typeof import('../src/error');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        delete require.cache[accessPath];
        const access = require(accessPath) as typeof import('../src/model/exam-event-access');

        const schoolA = new ObjectId('66e400000000000000000001');
        const schoolB = new ObjectId('66e400000000000000000002');
        let listSchoolsCalls = 0;
        let findStudentCalls = 0;
        const baseDir = new InMemoryStudentDirectory({
            schools: [
                { _id: schoolA, domainId: 'system', name: 'School A' },
                { _id: schoolB, domainId: 'system', name: 'School B' },
            ],
        });
        const wrappedDir = Object.create(baseDir);
        wrappedDir.listSchools = async (domainId: string) => {
            listSchoolsCalls += 1;
            return baseDir.listSchools(domainId);
        };
        wrappedDir.findStudentByUserId = async (domainId: string, uid: number) => {
            findStudentCalls += 1;
            return baseDir.findStudentByUserId(domainId, uid);
        };
        registerStudentDirectory(wrappedDir);

        const contestDocs = new Map<string, { docId: ObjectId; owner: number; maintainer: number[] }>();
        const events: ExamEventDoc[] = [];
        const now = new Date('2026-08-10T10:00:00.000Z');
        for (let i = 0; i < 200; i++) {
            const cid = new ObjectId(`66e500000000000000${i.toString(16).padStart(6, '0')}`);
            // 0..99 owned by teacher 20, 100..149 maintained by teacher 20, 150..189 owned by 999 (denied), 190..199 dangling (missing)
            if (i < 100) contestDocs.set(cid.toHexString(), { docId: cid, owner: 20, maintainer: [] });
            else if (i < 150) contestDocs.set(cid.toHexString(), { docId: cid, owner: 99, maintainer: [20] });
            else if (i < 190) contestDocs.set(cid.toHexString(), { docId: cid, owner: 999, maintainer: [] });
            events.push({
                _id: new ObjectId(`66e600000000000000${i.toString(16).padStart(6, '0')}`),
                domainId: 'system',
                schoolId: schoolA,
                title: `Event ${i}`,
                type: 'krypton',
                contestId: cid,
                lifecycle: 'scheduled',
                startAt: now,
                endAt: new Date(now.getTime() + 3600_000),
                ownerUid: 20,
                collaboratorUids: [],
                revision: 1,
                auditRef: `exam-event:${i}:1`,
                createdAt: now,
                createdBy: 20,
                updatedAt: now,
                updatedBy: 20,
            });
        }

        let contestGetCalls = 0;
        let docGetMultiCalls = 0;
        let lastDocQuery: Record<string, unknown> | undefined;
        let lastDocProjection: Record<string, unknown> | undefined;

        hydroModel.contest = {
            get: async (domainId: string, contestId: ObjectId) => {
                contestGetCalls += 1;
                const found = contestDocs.get(contestId.toHexString());
                if (!found) throw new ContestNotFoundError(domainId, contestId);
                return found;
            },
        };
        hydroModel.document = {
            TYPE_CONTEST: 30,
            getMulti: (_domainId: string, docType: number, query: Record<string, unknown>) => {
                docGetMultiCalls += 1;
                assert.equal(docType, 30);
                lastDocQuery = query;
                return {
                    project: (proj: Record<string, unknown>) => {
                        lastDocProjection = proj;
                        return {
                            toArray: async () => {
                                const ids = (query.docId as { $in: ObjectId[] }).$in;
                                return ids
                                    .map((id) => contestDocs.get(id.toHexString()))
                                    .filter((doc): doc is { docId: ObjectId; owner: number; maintainer: number[] } => Boolean(doc));
                            },
                        };
                    },
                };
            },
        };

        const makeActor = (uid: number, perms: bigint[] = [], privs: number[] = [], schools: ObjectId[] = []) => ({
            _id: uid,
            parentSchoolId: schools,
            hasPerm: (perm: bigint) => perms.includes(perm),
            hasPriv: (priv: number) => privs.includes(priv),
        });

        try {
            const infraAdmin = makeActor(1, [PERM.PERM_MANAGE_EXAM_INFRASTRUCTURE]);
            const rootAdmin = makeActor(2, [], [PRIV.PRIV_EDIT_SYSTEM]);
            const contestEditor = makeActor(20, [PERM.PERM_CREATE_EXAM_EVENT, PERM.PERM_EDIT_CONTEST], [], [schoolA]);
            const selfTeacher = makeActor(20, [PERM.PERM_CREATE_EXAM_EVENT, PERM.PERM_EDIT_CONTEST_SELF], [], [schoolA]);

            // 1. Admins: 0 contest.get, 0 document.getMulti, 0 schoolScope lookups
            assert.equal((await access.filterManageableExamEvents('system', events, infraAdmin)).length, 200);
            assert.equal((await access.filterManageableExamEvents('system', events, rootAdmin)).length, 200);
            await access.assertCanManageExamEvent('system', events[0], infraAdmin);
            assert.equal(contestGetCalls, 0);
            assert.equal(docGetMultiCalls, 0);
            assert.equal(listSchoolsCalls, 0);

            // 2. PERM_EDIT_CONTEST teacher with omitted schoolIds: 0 contest queries, 1 schoolScope resolve for 200 events
            assert.equal((await access.filterManageableExamEvents('system', events, contestEditor)).length, 200);
            assert.equal(contestGetCalls, 0);
            assert.equal(docGetMultiCalls, 0);
            assert.equal(listSchoolsCalls, 1);
            assert.equal(findStudentCalls, 1);
            await access.assertCanManageExamEvent('system', events[0], contestEditor);
            assert.equal(contestGetCalls, 0);
            assert.equal(docGetMultiCalls, 0);

            // 3. PERM_EDIT_CONTEST_SELF teacher with omitted schoolIds: 0 contest.get, 1 projected document.getMulti, 1 schoolScope resolve
            listSchoolsCalls = 0;
            findStudentCalls = 0;
            const visible = await access.filterManageableExamEvents('system', events, selfTeacher);
            // 100 owned + 50 maintained + 10 dangling = 160 visible; 40 denied excluded
            assert.equal(visible.length, 160);
            assert.equal(contestGetCalls, 0);
            assert.equal(docGetMultiCalls, 1);
            assert.equal(listSchoolsCalls, 1);
            assert.equal(findStudentCalls, 1);
            assert.deepEqual(lastDocProjection, { docId: 1, owner: 1, maintainer: 1 });
            assert.equal((lastDocQuery?.docId as { $in: ObjectId[] }).$in.length, 200);

            // 4. assertExamEventContestAccess (create/update path) still verifies contest existence for admins
            await assert.rejects(
                access.assertExamEventContestAccess('system', events[195].contestId!, infraAdmin),
                (error: unknown) => error instanceof ContestNotFoundError,
            );
            assert.equal(contestGetCalls, 1);
        } finally {
            (global as unknown as { Hydro?: unknown }).Hydro = prevHydro;
        }
    });
});
