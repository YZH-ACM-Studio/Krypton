import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import * as framework from '@hydrooj/framework';
import { withExamEventBoundary } from '../src/model/exam-event-boundary';

const Module = require('module');
(global as unknown as { Hydro: { model: Record<string, unknown>; module: Record<string, unknown>; ui: Record<string, unknown> } }).Hydro ||= {
    model: {},
    module: {},
    ui: {},
};

class StubHandler {
    domain = { _id: 'system' };
    user = { _id: 2, hasPerm: () => true };
    request: { ip: string; path: string; headers: Record<string, string>; body: Record<string, unknown> } = {
        ip: '127.0.0.1',
        path: '/test',
        headers: {},
        body: {},
    };

    response: { status?: number; body?: unknown; addHeader: () => void } = {
        addHeader: () => undefined,
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('F16: ExamNetworkExecutionHandler releases withExamEventBoundary before Vigil HTTP and marks unknown on single 502', async () => {
    const handlerPath = require.resolve('../src/handler/exam-network-execution.ts');
    const originalLoad = Module._load;
    const eventId = new ObjectId('66d100000000000000000001');
    const schoolId = new ObjectId('66d100000000000000000002');
    const policyId = new ObjectId('66d100000000000000000003');
    const targetId = new ObjectId('66d100000000000000000004');
    const executionId = new ObjectId('66d100000000000000000005');
    const fp = 'a'.repeat(64);
    const now = new Date('2026-08-14T00:00:00.000Z');
    const futureStart = new Date('2099-08-14T01:00:00.000Z');
    const futureEnd = new Date('2099-08-14T03:00:00.000Z');

    const eventDoc = {
        _id: eventId,
        domainId: 'system',
        schoolId,
        title: 'Short lock network test',
        type: 'krypton',
        lifecycle: 'scheduled',
        startAt: futureStart,
        endAt: futureEnd,
        revision: 1,
    };
    const configDoc = {
        domainId: 'system',
        eventId,
        revision: 2,
        policy: { id: policyId, revision: 1, fingerprint: fp },
        target: { id: targetId, revision: 1, fingerprint: fp },
    };

    const dispatchStarted = deferred<void>();
    const dispatchGate = deferred<never>();
    let dispatchCalls = 0;
    let persistedDispatchingBeforeHttp = false;
    let currentExecution: Record<string, unknown> | null = null;
    const markedUnknown: Array<Record<string, unknown>> = [];

    class FakeVigilHttpError extends Error {
        constructor(
            readonly status: number,
            readonly retryable: boolean,
        ) {
            super(`Vigil request failed with HTTP ${status}`);
            this.name = 'VigilHttpError';
        }
    }

    const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === handlerPath) {
            if (request === 'hydrooj') {
                return {
                    ...framework,
                    Handler: StubHandler,
                    OplogModel: { log: async () => undefined },
                };
            }
            if (request === 'node:dns/promises') {
                return { lookup: async () => [{ address: '10.0.0.1' }] };
            }
            if (request === '../lib/exam-teacher-http-error') {
                return {
                    throwExamTeacherValidationError: (_scope: string, reason: string) => {
                        throw new Error(`teacher_error:${reason}`);
                    },
                };
            }
            if (request === '../model/builtin') return { PERM: { PERM_CREATE_EXAM_EVENT: 1n } };
            if (request === '../lib/exam-network-resolver') return { resolveExamTargetSources: async () => [] };
            if (request === '../model/exam-event-access') {
                return {
                    assertCanManageExamEvent: async () => undefined,
                    hideUnavailableExamEvent: () => undefined,
                    isExamInfrastructureAdmin: () => true,
                };
            }
            if (request === '../model/exam-event') {
                return {
                    examEventDisplayStatus: () => 'upcoming',
                    examEventService: { get: async () => eventDoc },
                };
            }
            if (request === '../model/exam-network-audit') {
                return {
                    runAuditedExamNetworkMutation: async (
                        _ctx: unknown,
                        _action: unknown,
                        _meta: unknown,
                        mutate: () => Promise<unknown>,
                    ) => mutate(),
                };
            }
            if (request === '../model/exam-network-policy') {
                return {
                    diffExamNetworkPolicies: () => ({}),
                    ExamNetworkPolicyError: class extends Error {},
                    validateExamNetworkPolicyResolution: async () => undefined,
                };
            }
            if (request === '../model/exam-network-config') {
                return {
                    ExamNetworkConfigError: class extends Error {},
                    examEventNetworkConfigColl: { findOne: async () => configDoc },
                    examPolicyTemplateColl: { findOne: async () => ({ _id: policyId, schoolId }) },
                    examTargetAssignmentColl: { findOne: async () => ({ _id: targetId, schoolId, revisions: [{ revision: 1, endpointIds: ['ep_1'] }] }) },
                    loadExamPolicyRevisionByFrozenRef: async () => ({ revision: 1, policy: { hosts: ['oj.local'], ips: [], ports: [443] } }),
                    loadExamTargetRevisionByFrozenRef: async () => ({ revision: 1, endpointIds: ['ep_1'], targetCount: 1 }),
                    registerExamNetworkControlPlaneResolver: () => () => undefined,
                    registerExamTargetResolver: () => () => undefined,
                    requireExamNetworkControlPlaneResolver: () => async () => ({ host: 'vigil.local', port: 8443 }),
                };
            }
            if (request === '../model/exam-network-execution') {
                return {
                    ExamNetworkExecutionError: class extends Error {
                        constructor(readonly reason: string) {
                            super(reason);
                        }
                    },
                    examNetworkExecutionAuditRef: (id: ObjectId, rev: number) => `audit:${id.toHexString()}:${rev}`,
                    isRetryableExamNetworkProjectionItem: () => false,
                    examNetworkExecutionService: {
                        get: async () => currentExecution,
                        beginApply: async (input: Record<string, unknown>) => {
                            currentExecution = {
                                _id: executionId,
                                domainId: input.domainId,
                                eventId: input.eventId,
                                schoolId: input.schoolId,
                                activityId: `exam:${eventId.toHexString()}`,
                                revision: 1,
                                networkPolicyRevision: 1,
                                desiredState: 'active',
                                policyRef: input.policyRef,
                                targetRef: input.targetRef,
                                startAt: input.startAt,
                                hardEndAt: input.hardEndAt,
                                operation: {
                                    kind: 'apply',
                                    requestId: `exam-network:${executionId.toHexString()}:1:apply`,
                                    idempotencyKey: `exam-network:${executionId.toHexString()}:1:apply`,
                                    executionRevision: 1,
                                    status: 'dispatching',
                                    requestedAt: now,
                                    requestedBy: 2,
                                },
                                auditRef: `audit:${executionId.toHexString()}:1`,
                                createdAt: now,
                                updatedAt: now,
                            };
                            return currentExecution;
                        },
                        markUnknown: async (domainId: string, id: ObjectId, rev: number, reqId: string, reason: string) => {
                            markedUnknown.push({ domainId, id, rev, reqId, reason });
                            return currentExecution;
                        },
                        markFailed: async () => currentExecution,
                        applyProjection: async () => ({ execution: currentExecution, changed: true }),
                    },
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    classifyVigilBridgeFailure: (err: unknown) => {
                        if (err instanceof FakeVigilHttpError) {
                            return {
                                deliveryUnknown: err.retryable,
                                reason: err.retryable ? 'vigil_delivery_unknown' : 'vigil_http_rejected',
                                errorName: err.name,
                                httpStatus: err.status,
                            };
                        }
                        return { deliveryUnknown: true, reason: 'vigil_delivery_unknown', errorName: 'Error' };
                    },
                    preflightExamNetworkOnVigil: async () => [{ endpointId: 'ep_1', ready: true, reason: 'ready' }],
                    dispatchExamNetworkOnVigil: async () => {
                        dispatchCalls += 1;
                        persistedDispatchingBeforeHttp = (currentExecution?.operation as { status?: string } | undefined)?.status === 'dispatching';
                        dispatchStarted.resolve();
                        return dispatchGate.promise;
                    },
                    getExamNetworkControlPlaneOnVigil: async () => ({ host: 'vigil.local', port: 8443 }),
                    getExamNetworkRequestOnVigil: async () => {
                        throw new Error('unexpected refresh');
                    },
                };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[handlerPath];
        await require(handlerPath).apply({
            effect: () => undefined,
            Route: (name: string, _path: string, ctor: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) =>
                routes.set(name, ctor),
        });

        const handler = new (routes.get('exam_network_execution')!)();
        handler.request.body = { action: 'start', expectedRevision: 0, expectedConfigRevision: 2 };

        const inFlight = handler.post(handler.request.body, eventId, 'start');
        await dispatchStarted.promise;
        assert.equal(persistedDispatchingBeforeHttp, true);

        // Concurrent management operation on the same event must acquire the boundary immediately while Vigil hangs.
        const t0 = Date.now();
        const concurrentResult = await withExamEventBoundary('system', eventId, async () => 'concurrent_ok');
        const elapsedMs = Date.now() - t0;
        assert.equal(concurrentResult, 'concurrent_ok');
        assert.ok(elapsedMs < 200, `expected concurrent boundary op to finish in milliseconds, took ${elapsedMs}ms`);

        dispatchGate.reject(new FakeVigilHttpError(502, true));
        await assert.rejects(inFlight, /teacher_error:vigil_delivery_unknown/);
        assert.equal(dispatchCalls, 1);
        assert.equal(markedUnknown.length, 1);
        assert.equal(markedUnknown[0].reason, 'vigil_delivery_unknown');
    } finally {
        Module._load = originalLoad;
        delete require.cache[handlerPath];
    }
});

test('F16: ExamPreloginConfirmHandler releases withExamEventBoundary during Vigil preflight, confirm, and resumeDispatching', async () => {
    const handlerPath = require.resolve('../src/handler/exam-prelogin.ts');
    const originalLoad = Module._load;
    const eventId = new ObjectId('66d200000000000000000001');
    const schoolId = new ObjectId('66d200000000000000000002');
    const assignmentId = new ObjectId('66d200000000000000000003');
    const policyId = new ObjectId('66d200000000000000000004');
    const targetId = new ObjectId('66d200000000000000000005');
    const batchId = new ObjectId('66d200000000000000000006');
    const ticketId = new ObjectId('66d200000000000000000007');
    const prepFp = 'b'.repeat(64);
    const wfFp = 'c'.repeat(64);
    const now = new Date('2026-08-14T00:00:00.000Z');
    const futureStart = new Date('2099-08-14T01:00:00.000Z');
    const futureEnd = new Date('2099-08-14T03:00:00.000Z');

    const eventDoc = {
        _id: eventId,
        domainId: 'system',
        schoolId,
        title: 'Short lock prelogin test',
        type: 'krypton',
        lifecycle: 'scheduled',
        startAt: futureStart,
        endAt: futureEnd,
        revision: 3,
    };

    const workflowObj = {
        schemaVersion: 1,
        fingerprint: wfFp,
        hardErrorCount: 0,
        warningCount: 0,
        preparation: {
            schemaVersion: 1,
            domainId: 'system',
            eventId,
            eventRevision: 3,
            assignment: { assignmentId, revision: 2, fingerprint: prepFp },
            publicationRevision: 1,
            workspace: { kind: 'contest', contestId: '66d200000000000000000008', path: '/exam-mode/66d200000000000000000008' },
            items: [],
            hardErrorCount: 0,
            warningCount: 0,
            fingerprint: prepFp,
        },
        network: {
            source: 'execution',
            configRevision: null,
            executionRevision: 4,
            policy: { id: policyId, revision: 1, fingerprint: prepFp },
            target: { id: targetId, revision: 1, fingerprint: prepFp },
            targetCount: 1,
            startAt: futureStart,
            hardEndAt: futureEnd,
            ready: true,
            reason: 'ready',
            appliedCount: 1,
            failedCount: 0,
            pendingCount: 0,
            preloginEndpointCount: 1,
            coveredPreloginCount: 1,
            missingPreloginEndpointIds: [],
        },
        monitoring: { ready: true, items: [] },
    };

    const preflightStarted = deferred<void>();
    const preflightGate = deferred<typeof workflowObj>();
    const confirmStarted = deferred<void>();
    const confirmGate = deferred<{ batch: Record<string, unknown>; projection: Record<string, unknown> }>();
    const resumeStarted = deferred<void>();
    const resumeGate = deferred<{ batch: Record<string, unknown>; projection: Record<string, unknown> }>();

    const projection = {
        requestId: 'prelogin_req_01',
        batchId: batchId.toHexString(),
        dispatchStatus: 'complete',
        projectionRevision: 1,
        summary: { queued: 1 },
        items: [],
    };
    const dispatchedBatch = {
        _id: batchId,
        domainId: 'system',
        eventId,
        eventRevision: 3,
        assignment: { assignmentId, revision: 2, fingerprint: prepFp },
        publicationRevision: 1,
        requestId: 'prelogin_req_01',
        preparationFingerprint: prepFp,
        workflow: {
            fingerprint: wfFp,
            executionRevision: 4,
            policy: { id: policyId, revision: 1, fingerprint: prepFp },
            target: { id: targetId, revision: 1, fingerprint: prepFp },
            targetCount: 1,
            startAt: futureStart,
            hardEndAt: futureEnd,
        },
        state: 'dispatched',
        revision: 2,
        ticketIds: [ticketId],
        projection,
        createdAt: now,
        createdBy: 2,
        updatedAt: now,
        fingerprint: wfFp,
    };

    let existingBatch: Record<string, unknown> | null = null;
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
                return {
                    examNetworkExecutionService: {
                        get: async () => ({ desiredState: 'active', revision: 4 }),
                    },
                };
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
                        preflightStarted.resolve();
                        return preflightGate.promise;
                    },
                    validateExamPreloginRetryWorkflow: async () => undefined,
                };
            }
            if (request === '../model/exam-prelogin') {
                return {
                    ExamPreloginError: class extends Error {
                        constructor(readonly reason: string) {
                            super(reason);
                        }
                    },
                };
            }
            if (request === '../model/exam-seat-assignment') {
                return {
                    ExamSeatAssignmentError: class extends Error {},
                    isExamSeatAssignmentV2: () => true,
                    examSeatAssignmentService: {
                        getRevision: async () => ({ _id: assignmentId, revision: 2, fingerprint: prepFp }),
                        getPublication: async () => ({
                            revision: 1,
                            assignment: { assignmentId, revision: 2, fingerprint: prepFp },
                        }),
                    },
                };
            }
            if (request === '../model/exam-seat-assignment-readiness') return { ExamSeatAssignmentReadinessError: class extends Error {} };
            if (request === '../model/exam-seat-plan') return { ExamSeatPlanError: class extends Error {} };
            if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
            if (request === '../service/vigil-bridge') {
                return {
                    classifyVigilBridgeFailure: () => ({ deliveryUnknown: true, reason: 'vigil_delivery_unknown', errorName: 'Error' }),
                    parseVigilExamPreloginProjection: () => projection,
                    preflightExamPreloginOnVigil: async () => [],
                };
            }
            if (request === '../service/exam-prelogin') {
                return {
                    isExamPreloginV2WriterEnabled: () => true,
                    isExamPreloginWorkflowWriterEnabled: () => true,
                    getExamPreloginService: () => ({
                        getBatchByRequest: async () => existingBatch,
                        listBatchTickets: async () =>
                            existingBatch?.state === 'dispatching'
                                ? [
                                      {
                                          _id: ticketId,
                                          uid: 42,
                                          studentRecordId: new ObjectId('66d200000000000000000009'),
                                          sourceSeatId: 'seat-1',
                                          bindingId: new ObjectId('66d20000000000000000000a'),
                                          bindingRevision: 1,
                                          endpointId: 'ep_1',
                                          expiresAt: futureEnd,
                                          state: 'issued',
                                          redeemedAt: null,
                                      },
                                  ]
                                : [],
                        confirm: async () => {
                            confirmStarted.resolve();
                            return confirmGate.promise;
                        },
                        resumeDispatching: async () => {
                            resumeStarted.resolve();
                            return resumeGate.promise;
                        },
                    }),
                };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        delete require.cache[handlerPath];
        await require(handlerPath).apply({
            Route: (name: string, _path: string, ctor: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) =>
                routes.set(name, ctor),
        });

        // 1. Fresh confirm: boundary is NOT held during preflight HTTP or confirm dispatch HTTP.
        const handler = new (routes.get('exam_prelogin_confirm')!)();
        handler.request.body = {
            assignmentRevision: 2,
            preparationFingerprint: prepFp,
            workflowFingerprint: wfFp,
            requestId: 'prelogin_req_01',
        };
        const confirmPromise = handler.post(handler.request.body, eventId, 2, prepFp, wfFp, 'prelogin_req_01');
        await preflightStarted.promise;
        assert.equal(await withExamEventBoundary('system', eventId, async () => 'free_during_preflight'), 'free_during_preflight');
        preflightGate.resolve(workflowObj);

        await confirmStarted.promise;
        assert.equal(await withExamEventBoundary('system', eventId, async () => 'free_during_dispatch'), 'free_during_dispatch');
        confirmGate.resolve({ batch: dispatchedBatch, projection });
        await confirmPromise;
        assert.equal((handler.response.body as { batch: { state: string } }).batch.state, 'dispatched');

        // 2. Recovery of existing `dispatching` batch via resumeDispatching: boundary is NOT held during Vigil HTTP.
        existingBatch = { ...dispatchedBatch, state: 'dispatching', projection: null };
        const recoverHandler = new (routes.get('exam_prelogin_confirm')!)();
        recoverHandler.request.body = {
            assignmentRevision: 2,
            preparationFingerprint: prepFp,
            workflowFingerprint: wfFp,
            requestId: 'prelogin_req_01',
        };
        const recoverPromise = recoverHandler.post(recoverHandler.request.body, eventId, 2, prepFp, wfFp, 'prelogin_req_01');
        await resumeStarted.promise;
        assert.equal(await withExamEventBoundary('system', eventId, async () => 'free_during_resume'), 'free_during_resume');
        resumeGate.resolve({ batch: dispatchedBatch, projection });
        await recoverPromise;
        assert.equal((recoverHandler.response.body as { batch: { state: string } }).batch.state, 'dispatched');
    } finally {
        Module._load = originalLoad;
        delete require.cache[handlerPath];
    }
});
