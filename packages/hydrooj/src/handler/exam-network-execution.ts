import { lookup } from 'node:dns/promises';
import { Logger } from '@hydrooj/utils';
import { ObjectId } from 'mongodb';
import { Context, Handler, localizedErrorText, OplogModel, param, PermissionError, Types, ValidationError } from 'hydrooj';
import { ClassSigninClassroomMigrationError } from '../lib/classsignin-classroom-migration';
import { throwExamTeacherValidationError } from '../lib/exam-teacher-http-error';
import { PERM } from '../model/builtin';
import { resolveExamTargetSources } from '../lib/exam-network-resolver';
import { assertCanManageExamEvent, hideUnavailableExamEvent, isExamInfrastructureAdmin } from '../model/exam-event-access';
import { ExamEventDoc, examEventDisplayStatus, examEventService } from '../model/exam-event';
import { withExamEventBoundary } from '../model/exam-event-boundary';
import { ExamNetworkAuditContext, runAuditedExamNetworkMutation } from '../model/exam-network-audit';
import { diffExamNetworkPolicies, ExamNetworkPolicyError, validateExamNetworkPolicyResolution } from '../model/exam-network-policy';
import {
    ExamNetworkConfigError,
    ExamNetworkRevisionRef,
    ExamPolicyRevision,
    ExamTargetRevision,
    examEventNetworkConfigColl,
    examTargetAssignmentColl,
    loadExamPolicyRevisionByFrozenRef,
    loadExamTargetRevisionByFrozenRef,
    registerExamNetworkControlPlaneResolver,
    registerExamTargetResolver,
    requireExamNetworkControlPlaneResolver,
} from '../model/exam-network-config';
import {
    ExamNetworkExecutionDoc,
    ExamNetworkExecutionError,
    examNetworkExecutionAuditRef,
    examNetworkExecutionService,
    isRetryableExamNetworkProjectionItem,
} from '../model/exam-network-execution';
import {
    classifyVigilBridgeFailure,
    dispatchExamNetworkOnVigil,
    getExamNetworkControlPlaneOnVigil,
    getExamNetworkRequestOnVigil,
    preflightExamNetworkOnVigil,
    querySingleMachineNetworkWindowOnVigil,
    VigilExamNetworkRequestPayload,
} from '../service/vigil-bridge';
import { reconcileParticipantNetworkWindowProjection } from '../model/exam-control';

interface ResolvedExecutionConfig {
    configRevision: number;
    policyRef: ExamNetworkRevisionRef;
    targetRef: ExamNetworkRevisionRef;
    policy: ExamPolicyRevision;
    target: ExamTargetRevision;
}

const logger = new Logger('exam-network-execution');

function auditContext(handler: Handler): ExamNetworkAuditContext {
    return {
        domainId: String(handler.domain._id),
        actorUid: handler.user._id,
        operateIp: handler.request.ip,
        path: handler.request.path,
        referer: handler.request.headers?.referer,
        userAgent: handler.request.headers?.['user-agent'],
    };
}

function serializeRef(value: ExamNetworkRevisionRef) {
    return { id: value.id.toHexString(), revision: value.revision, fingerprint: value.fingerprint };
}

function serializeExecution(execution: ExamNetworkExecutionDoc | null) {
    if (!execution) return null;
    return {
        executionId: execution._id.toHexString(),
        eventId: execution.eventId.toHexString(),
        schoolId: execution.schoolId.toHexString(),
        activityId: execution.activityId,
        revision: execution.revision,
        networkPolicyRevision: execution.networkPolicyRevision,
        desiredState: execution.desiredState,
        policyRef: serializeRef(execution.policyRef),
        targetRef: serializeRef(execution.targetRef),
        startAt: execution.startAt.toISOString(),
        hardEndAt: execution.hardEndAt.toISOString(),
        operation: {
            ...execution.operation,
            requestedAt: execution.operation.requestedAt.toISOString(),
            receivedAt: execution.operation.receivedAt?.toISOString() || null,
            failedAt: execution.operation.failedAt?.toISOString() || null,
            unknownAt: execution.operation.unknownAt?.toISOString() || null,
            failureReason: execution.operation.failureReason || null,
        },
        projection: execution.projection
            ? {
                  ...execution.projection,
                  receivedAt: execution.projection.receivedAt.toISOString(),
              }
            : null,
        auditRef: execution.auditRef,
        createdAt: execution.createdAt.toISOString(),
        updatedAt: execution.updatedAt.toISOString(),
    };
}

async function assertNoContestNetworkLockdownConflict(domainId: string, event: ExamEventDoc): Promise<void> {
    if (event.type !== 'krypton' || !event.contestId) return;
    const registered = (global as {
        Hydro?: {
            model?: {
                contest?: {
                    get?: (d: string, tid: ObjectId) => Promise<{ vigilEnabled?: boolean; networkLockdownMode?: boolean } | null>;
                };
            };
        };
    }).Hydro?.model?.contest?.get;
    const getContest = typeof registered === 'function'
        ? registered
        : (require('../model/contest') as typeof import('../model/contest')).get;
    const linked = await getContest(domainId, event.contestId).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'ContestNotFoundError') return null;
        throw error;
    });
    if (linked && linked.vigilEnabled !== false && linked.networkLockdownMode === true) {
        throw new ValidationError(
            'examNetworkExecution',
            null,
            localizedErrorText`关联比赛已启用「考试网络锁」，与考务活动的持久网络策略冲突；请先在比赛的「高级设置 → Vigil 反作弊」关闭网络锁。`,
        );
    }
}

function sameRevisionRef(left: ExamNetworkRevisionRef, right: ExamNetworkRevisionRef): boolean {
    return left.id.equals(right.id) && left.revision === right.revision && left.fingerprint === right.fingerprint;
}

async function resolveUpdatePreview(
    domainId: string,
    eventId: ObjectId,
    schoolId: ObjectId,
    execution: ExamNetworkExecutionDoc | null,
): Promise<{ preview: Record<string, unknown> | null; warning: string | null }> {
    if (!execution) return { preview: null, warning: null };
    try {
        const config = await examEventNetworkConfigColl.findOne({ domainId, eventId });
        if (!config?.policy || !config.target) return { preview: null, warning: null };
        const [running, configured] = await Promise.all([
            resolveConfig(domainId, eventId, schoolId, { policyRef: execution.policyRef, targetRef: execution.targetRef }),
            resolveConfig(domainId, eventId, schoolId),
        ]);
        const policyChanged = !sameRevisionRef(execution.policyRef, configured.policyRef);
        const targetChanged = !sameRevisionRef(execution.targetRef, configured.targetRef);
        if (!policyChanged && !targetChanged) return { preview: null, warning: null };
        const runningEndpoints = new Set(running.target.endpointIds);
        const configuredEndpoints = new Set(configured.target.endpointIds);
        return {
            preview: {
                executionRevision: execution.revision,
                configRevision: configured.configRevision,
                fromPolicyRef: serializeRef(execution.policyRef),
                toPolicyRef: serializeRef(configured.policyRef),
                fromTargetRef: serializeRef(execution.targetRef),
                toTargetRef: serializeRef(configured.targetRef),
                previousNetworkPolicyRevision: execution.networkPolicyRevision,
                expectedNetworkPolicyRevision: execution.networkPolicyRevision + 1,
                policyDiff: diffExamNetworkPolicies(running.policy.policy, configured.policy.policy),
                targetDiff: {
                    beforeCount: running.target.targetCount,
                    afterCount: configured.target.targetCount,
                    addedEndpointIds: configured.target.endpointIds.filter((endpointId) => !runningEndpoints.has(endpointId)),
                    removedEndpointIds: running.target.endpointIds.filter((endpointId) => !configuredEndpoints.has(endpointId)),
                },
                requiresStop: execution.desiredState === 'active' && targetChanged,
            },
            warning: null,
        };
    } catch (error) {
        if (error instanceof ExamNetworkExecutionError || error instanceof ExamNetworkConfigError) {
            logger.error(
                'Execution GET update preview failed domain=%s event=%s reason=%s',
                domainId,
                eventId.toHexString(),
                error.reason,
            );
            return { preview: null, warning: error.reason };
        }
        throw error;
    }
}

function assertExactBody(handler: Handler, allowed: string[]): void {
    const body = handler.request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body');
    const keys = Object.keys(body);
    if (keys.some((key) => !allowed.includes(key))) throw new ValidationError('body');
}

export function readUnsignedIntBody(handler: Handler, key: string): number | undefined {
    const body = handler.request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, key)) return undefined;
    const value = (body as Record<string, unknown>)[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ValidationError(key);
    return value;
}

export async function resolveConfig(
    domainId: string,
    eventId: ObjectId,
    schoolId: ObjectId,
    refs?: { policyRef: ExamNetworkRevisionRef; targetRef: ExamNetworkRevisionRef },
): Promise<ResolvedExecutionConfig> {
    const config = await examEventNetworkConfigColl.findOne({ domainId, eventId });
    const policyRef = refs?.policyRef || config?.policy;
    const targetRef = refs?.targetRef || config?.target;
    if (!config || !policyRef || !targetRef) throw new ExamNetworkExecutionError('network_configuration_incomplete');
    // Frozen refs use ExamEvent.schoolId, the same identity beginApply freezes onto execution.
    const [policyResult, targetResult] = await Promise.allSettled([
        loadExamPolicyRevisionByFrozenRef({
            domainId,
            schoolId,
            reference: policyRef,
        }),
        loadExamTargetRevisionByFrozenRef({
            domainId,
            eventId,
            schoolId,
            reference: targetRef,
        }),
    ]);
    if (policyResult.status === 'rejected') {
        if (policyResult.reason instanceof ExamNetworkConfigError) {
            throw new ExamNetworkExecutionError(policyResult.reason.reason);
        }
        throw policyResult.reason;
    }
    if (targetResult.status === 'rejected') {
        if (targetResult.reason instanceof ExamNetworkConfigError) {
            if (targetResult.reason.reason === 'target_revision_invalid') {
                const assignment = await examTargetAssignmentColl.findOne(
                    { domainId, _id: targetRef.id, eventId, schoolId },
                    { projection: { revisions: 1 } },
                );
                if (!assignment) throw new ExamNetworkExecutionError('target_revision_not_found');
                const matched = assignment.revisions.find((revision) => revision.revision === targetRef.revision);
                if (!matched?.endpointIds?.length) throw new ExamNetworkExecutionError('empty_target');
            }
            throw new ExamNetworkExecutionError(targetResult.reason.reason);
        }
        throw targetResult.reason;
    }
    return {
        configRevision: config.revision,
        policyRef: { id: new ObjectId(policyRef.id), revision: policyRef.revision, fingerprint: policyRef.fingerprint },
        targetRef: { id: new ObjectId(targetRef.id), revision: targetRef.revision, fingerprint: targetRef.fingerprint },
        policy: policyResult.value,
        target: targetResult.value,
    };
}

function executionPayload(execution: ExamNetworkExecutionDoc, config: ResolvedExecutionConfig): VigilExamNetworkRequestPayload {
    return {
        requestId: execution.operation.requestId,
        idempotencyKey: execution.operation.idempotencyKey,
        domainId: execution.domainId,
        eventId: execution.eventId.toHexString(),
        executionId: execution._id.toHexString(),
        executionRevision: execution.revision,
        operation: execution.operation.kind,
        activityId: execution.activityId,
        networkPolicyRevision: execution.networkPolicyRevision,
        policyRef: serializeRef(execution.policyRef),
        targetRef: serializeRef(execution.targetRef),
        endpointIds: [...config.target.endpointIds],
        startAt: execution.startAt.toISOString(),
        hardEndAt: execution.hardEndAt.toISOString(),
        ...(execution.operation.kind === 'apply' ? { policy: config.policy.policy } : {}),
    };
}

function translateExecutionError(error: unknown): never {
    if (
        error instanceof ExamNetworkExecutionError
        || error instanceof ExamNetworkConfigError
        || error instanceof ExamNetworkPolicyError
    ) {
        logger.warn('Exam network execution rejected reason=%s', error.reason);
        throwExamTeacherValidationError('examNetworkExecution', error.reason);
    }
    if (error instanceof ClassSigninClassroomMigrationError || (error instanceof Error && error.name === 'ClassSigninClassroomMigrationError')) {
        logger.warn('Exam network execution lookup rejected');
        throwExamTeacherValidationError('examNetworkExecution', 'classroom_unavailable');
    }
    throw error;
}

abstract class ExamNetworkExecutionBaseHandler extends Handler {
    async prepare() {
        if (!this.user || this.user._id < 1) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        if (!isExamInfrastructureAdmin(this.user) && !this.user.hasPerm(PERM.PERM_CREATE_EXAM_EVENT)) {
            throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        }
    }

    protected async loadEvent(eventId: ObjectId): Promise<ExamEventDoc> {
        const domainId = String(this.domain._id);
        try {
            const event = await examEventService.get(domainId, eventId);
            hideUnavailableExamEvent(domainId, event, this.user);
            await assertCanManageExamEvent(domainId, event, this.user);
            return event;
        } catch (error) {
            translateExecutionError(error);
        }
    }
}

class ExamNetworkExecutionHandler extends ExamNetworkExecutionBaseHandler {
    @param('eventId', Types.ObjectId)
    async get(_args: unknown, eventId: ObjectId) {
        const domainId = String(this.domain._id);
        const event = await this.loadEvent(eventId);
        try {
            const execution = await examNetworkExecutionService.get(domainId, eventId);
            const updatePreview = await resolveUpdatePreview(domainId, eventId, event.schoolId, execution);
            this.response.body = {
                execution: serializeExecution(execution),
                updatePreview: updatePreview.preview,
                updatePreviewWarning: updatePreview.warning,
            };
        } catch (error) {
            translateExecutionError(error);
        }
    }

    @param('eventId', Types.ObjectId)
    @param('action', Types.Range(['preflight', 'refresh', 'retry', 'retryFailed', 'start', 'stop']))
    async post(_args: unknown, eventId: ObjectId, action: 'preflight' | 'refresh' | 'retry' | 'retryFailed' | 'start' | 'stop') {
        assertExactBody(
            this,
            action === 'preflight'
                ? ['action']
                : action === 'start'
                  ? ['action', 'expectedRevision', 'expectedConfigRevision']
                  : ['action', 'expectedRevision'],
        );
        const expectedRevision = readUnsignedIntBody(this, 'expectedRevision');
        const expectedConfigRevision = readUnsignedIntBody(this, 'expectedConfigRevision');
        const domainId = String(this.domain._id);
        try {
            if (action === 'preflight') {
                const { configured, current } = await withExamEventBoundary(domainId, eventId, async () => {
                    const event = await this.loadEvent(eventId);
                    if (event.lifecycle !== 'scheduled' || examEventDisplayStatus(event) === 'ended') {
                        throw new ExamNetworkExecutionError('event_not_runnable');
                    }
                    await assertNoContestNetworkLockdownConflict(domainId, event);
                    const currentExecution = await examNetworkExecutionService.get(domainId, eventId);
                    const currentConfigured = await resolveConfig(domainId, eventId, event.schoolId);
                    return { configured: currentConfigured, current: currentExecution };
                });
                const preflight = await preflightExamNetworkOnVigil(configured.target.endpointIds);
                this.response.body = {
                    preflight,
                    preflightConfig: {
                        revision: configured.configRevision,
                        policy: serializeRef(configured.policyRef),
                        target: serializeRef(configured.targetRef),
                    },
                    execution: serializeExecution(current),
                };
                return;
            }
            if (expectedRevision === undefined) throw new ExamNetworkExecutionError('expected_revision_required');
            if (action !== 'start' && expectedRevision < 1) throw new ExamNetworkExecutionError('invalid_revision');

            let event!: ExamEventDoc;
            let execution!: ExamNetworkExecutionDoc;
            if (action === 'start') {
                if (expectedConfigRevision === undefined || expectedConfigRevision < 1) {
                    throw new ExamNetworkExecutionError('expected_config_revision_required');
                }
                const precheck = await withExamEventBoundary(domainId, eventId, async () => {
                    event = await this.loadEvent(eventId);
                    if (event.lifecycle !== 'scheduled' || examEventDisplayStatus(event) === 'ended') {
                        throw new ExamNetworkExecutionError('event_not_runnable');
                    }
                    await assertNoContestNetworkLockdownConflict(domainId, event);
                    const configured = await resolveConfig(domainId, eventId, event.schoolId);
                    if (configured.configRevision !== expectedConfigRevision) {
                        throw new ExamNetworkExecutionError('config_revision_conflict');
                    }
                    return { schoolId: event.schoolId, configured };
                });
                const controlPlane = await requireExamNetworkControlPlaneResolver()();
                await validateExamNetworkPolicyResolution(
                    precheck.configured.policy.policy,
                    async (hostname) =>
                        (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address),
                    controlPlane,
                );
                let startPreflight;
                try {
                    startPreflight = await preflightExamNetworkOnVigil(precheck.configured.target.endpointIds);
                } catch (error) {
                    const failure = classifyVigilBridgeFailure(error);
                    await OplogModel.log(this, 'exam.network.execution.preflight_failed', {
                        eventId,
                        configRevision: precheck.configured.configRevision,
                        targetRef: serializeRef(precheck.configured.targetRef),
                        stage: 'start',
                        failureReason: failure.reason,
                        errorName: failure.errorName,
                        ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
                    });
                    throw new ExamNetworkExecutionError(failure.reason);
                }
                await OplogModel.log(this, 'exam.network.execution.preflight', {
                    eventId,
                    configRevision: precheck.configured.configRevision,
                    targetRef: serializeRef(precheck.configured.targetRef),
                    targetCount: startPreflight.length,
                    readyCount: startPreflight.filter((item) => item.ready).length,
                    unready: startPreflight.filter((item) => !item.ready).map((item) => ({ endpointId: item.endpointId, reason: item.reason })),
                    stage: 'start',
                });
                execution = await withExamEventBoundary(domainId, eventId, async () => {
                    event = await this.loadEvent(eventId);
                    if (event.lifecycle !== 'scheduled' || examEventDisplayStatus(event) === 'ended') {
                        throw new ExamNetworkExecutionError('event_not_runnable');
                    }
                    await assertNoContestNetworkLockdownConflict(domainId, event);
                    if (!event.schoolId.equals(precheck.schoolId)) {
                        throw new ExamNetworkExecutionError('config_revision_conflict');
                    }
                    const latestConfig = await examEventNetworkConfigColl.findOne({ domainId, eventId });
                    if (
                        !latestConfig ||
                        !latestConfig.policy ||
                        !latestConfig.target ||
                        latestConfig.revision !== precheck.configured.configRevision ||
                        !sameRevisionRef(latestConfig.policy, precheck.configured.policyRef) ||
                        !sameRevisionRef(latestConfig.target, precheck.configured.targetRef)
                    ) {
                        throw new ExamNetworkExecutionError('config_revision_conflict');
                    }
                    const current = await examNetworkExecutionService.get(domainId, eventId);
                    const executionId = current?._id || new ObjectId();
                    const targetRevision = expectedRevision + 1;
                    return runAuditedExamNetworkMutation(
                        auditContext(this),
                        'execution.apply',
                        {
                            eventId,
                            entityKind: 'execution',
                            entityId: executionId,
                            auditRef: examNetworkExecutionAuditRef(executionId, targetRevision),
                            expectedRevision,
                            observedRevision: current?.revision || null,
                            targetRevision,
                            fingerprint: precheck.configured.policyRef.fingerprint,
                            targetCount: precheck.configured.target.targetCount,
                        },
                        () =>
                            examNetworkExecutionService.beginApply({
                                executionId,
                                domainId,
                                eventId,
                                schoolId: event.schoolId,
                                expectedRevision,
                                actorUid: this.user._id,
                                policyRef: precheck.configured.policyRef,
                                targetRef: precheck.configured.targetRef,
                                startAt: event.startAt,
                                hardEndAt: event.endAt,
                            }),
                        (doc) => ({
                            operation: doc.operation.kind,
                            requestId: doc.operation.requestId,
                            policyRef: serializeRef(doc.policyRef),
                            targetRef: serializeRef(doc.targetRef),
                        }),
                    );
                });
            } else if (action === 'stop') {
                execution = await withExamEventBoundary(domainId, eventId, async () => {
                    event = await this.loadEvent(eventId);
                    const current = await examNetworkExecutionService.get(domainId, eventId);
                    if (!current) throw new ExamNetworkExecutionError('execution_not_found');
                    const targetRevision = expectedRevision + 1;
                    return runAuditedExamNetworkMutation(
                        auditContext(this),
                        'execution.stop',
                        {
                            eventId,
                            entityKind: 'execution',
                            entityId: current._id,
                            auditRef: examNetworkExecutionAuditRef(current._id, targetRevision),
                            expectedRevision,
                            observedRevision: current.revision,
                            targetRevision,
                            fingerprint: current.policyRef.fingerprint,
                        },
                        () =>
                            examNetworkExecutionService.beginStop({
                                domainId,
                                eventId,
                                expectedRevision,
                                actorUid: this.user._id,
                            }),
                        (updated) => ({ operation: updated.operation.kind, requestId: updated.operation.requestId }),
                    );
                });
            } else if (action === 'retryFailed') {
                execution = await withExamEventBoundary(domainId, eventId, async () => {
                    event = await this.loadEvent(eventId);
                    const current = await examNetworkExecutionService.get(domainId, eventId);
                    if (!current) throw new ExamNetworkExecutionError('execution_not_found');
                    if (event.lifecycle === 'archived') throw new ExamNetworkExecutionError('event_archived');
                    if (current.desiredState === 'active') {
                        await assertNoContestNetworkLockdownConflict(domainId, event);
                        const configured = await resolveConfig(domainId, eventId, event.schoolId);
                        if (!sameRevisionRef(current.policyRef, configured.policyRef) || !sameRevisionRef(current.targetRef, configured.targetRef)) {
                            throw new ExamNetworkExecutionError('retry_requires_current_config');
                        }
                    }
                    const retryEndpointIds =
                        current.projection?.items.filter(isRetryableExamNetworkProjectionItem).map((item) => item.endpointId) || [];
                    const targetRevision = expectedRevision + 1;
                    return runAuditedExamNetworkMutation(
                        auditContext(this),
                        `execution.retry_${current.operation.kind}`,
                        {
                            eventId,
                            entityKind: 'execution',
                            entityId: current._id,
                            auditRef: examNetworkExecutionAuditRef(current._id, targetRevision),
                            expectedRevision,
                            observedRevision: current.revision,
                            targetRevision,
                            fingerprint: current.policyRef.fingerprint,
                            targetCount: current.projection?.items.length,
                        },
                        () =>
                            examNetworkExecutionService.beginRetry({
                                domainId,
                                eventId,
                                expectedRevision,
                                actorUid: this.user._id,
                            }),
                        (updated) => ({
                            operation: updated.operation.kind,
                            requestId: updated.operation.requestId,
                            networkPolicyRevision: updated.networkPolicyRevision,
                            retryMode: 'full_target',
                            retryEndpointIds,
                        }),
                    );
                });
            } else {
                execution = await withExamEventBoundary(domainId, eventId, async () => {
                    event = await this.loadEvent(eventId);
                    const current = await examNetworkExecutionService.get(domainId, eventId);
                    if (!current) throw new ExamNetworkExecutionError('execution_not_found');
                    if (current.revision !== expectedRevision) throw new ExamNetworkExecutionError('revision_conflict');
                    if (action === 'retry' && current.desiredState === 'active') {
                        await assertNoContestNetworkLockdownConflict(domainId, event);
                    }
                    return current;
                });
            }

            let projection;
            try {
                const payload = executionPayload(
                    execution,
                    await resolveConfig(domainId, eventId, event.schoolId, {
                        policyRef: execution.policyRef,
                        targetRef: execution.targetRef,
                    }),
                );
                projection = action === 'refresh' ? await getExamNetworkRequestOnVigil(payload) : await dispatchExamNetworkOnVigil(payload);
            } catch (error) {
                if (error instanceof ExamNetworkConfigError || error instanceof ExamNetworkExecutionError) throw error;
                const failure = classifyVigilBridgeFailure(error);
                await withExamEventBoundary(domainId, eventId, async () => {
                    if (failure.deliveryUnknown) {
                        await examNetworkExecutionService.markUnknown(
                            domainId,
                            eventId,
                            execution.revision,
                            execution.operation.requestId,
                            failure.reason,
                        );
                    } else {
                        await examNetworkExecutionService.markFailed(
                            domainId,
                            eventId,
                            execution.revision,
                            execution.operation.requestId,
                            failure.reason,
                        );
                    }
                });
                await OplogModel.log(this, `exam.network.execution.dispatch_${failure.deliveryUnknown ? 'unknown' : 'failed'}`, {
                    eventId,
                    executionId: execution._id,
                    executionRevision: execution.revision,
                    auditRef: execution.auditRef,
                    requestId: execution.operation.requestId,
                    operation: execution.operation.kind,
                    stage: action,
                    failureReason: failure.reason,
                    errorName: failure.errorName,
                    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
                });
                throw new ExamNetworkExecutionError(failure.reason);
            }
            const applied = await withExamEventBoundary(domainId, eventId, () => examNetworkExecutionService.applyProjection(projection));
            await OplogModel.log(this, 'exam.network.execution.projection', {
                eventId,
                executionId: execution._id,
                executionRevision: execution.revision,
                auditRef: applied.execution.auditRef,
                requestId: execution.operation.requestId,
                projectionRevision: projection.projectionRevision,
                changed: applied.changed,
                stage: action,
            });
            this.response.body = {
                execution: serializeExecution(applied.execution),
            };
        } catch (error) {
            translateExecutionError(error);
        }
    }
}

class ExamNetworkWindowStatusHandler extends ExamNetworkExecutionBaseHandler {
    @param('eventId', Types.ObjectId)
    async post(_args: unknown, eventId: ObjectId) {
        assertExactBody(this, ['endpointId', 'refresh']);
        const body = this.request.body as Record<string, unknown>;
        const endpointId = typeof body.endpointId === 'string' ? body.endpointId.trim() : '';
        if (!endpointId || endpointId.length > 128) throw new ValidationError('endpointId');
        const refresh = body.refresh === true;
        const domainId = String(this.domain._id);
        try {
            await this.loadEvent(eventId);
            const execution = await examNetworkExecutionService.get(domainId, eventId);
            if (!execution) throw new ExamNetworkExecutionError('execution_not_found');
            const projection = await querySingleMachineNetworkWindowOnVigil({
                activityId: execution.activityId,
                endpointId,
                refresh,
            });
            if (
                projection.domainId !== domainId
                || projection.eventId !== eventId.toHexString()
                || projection.activityId !== execution.activityId
                || projection.endpointId !== endpointId
            ) {
                throw new ExamNetworkExecutionError('projection_identity_mismatch');
            }
            const applied = await reconcileParticipantNetworkWindowProjection(projection);
            await OplogModel.log(this, 'exam.network.window.status_query', {
                eventId,
                executionId: execution._id,
                activityId: execution.activityId,
                endpointId,
                refresh,
                executionStatus: applied.record.executionStatus,
                clientConfirmed: applied.record.clientConfirmed,
                projectionRevision: applied.record.projectionRevision,
                changed: applied.changed,
                stage: 'status_query',
            });
            this.response.body = {
                window: {
                    ...applied.record,
                    baseHardEndAt: applied.record.baseHardEndAt.toISOString(),
                    desiredHardEndAt: applied.record.desiredHardEndAt.toISOString(),
                    confirmedLockUntil: applied.record.confirmedLockUntil
                        ? applied.record.confirmedLockUntil.toISOString()
                        : null,
                    updatedAt: applied.record.updatedAt.toISOString(),
                },
                changed: applied.changed,
            };
        } catch (error) {
            translateExecutionError(error);
        }
    }
}

export async function apply(ctx: Context) {
    ctx.effect(() => {
        const disposeTarget = registerExamTargetResolver(resolveExamTargetSources);
        const disposeControlPlane = registerExamNetworkControlPlaneResolver(getExamNetworkControlPlaneOnVigil);
        return () => {
            disposeControlPlane();
            disposeTarget();
        };
    });
    ctx.Route('exam_network_execution', '/api/admin/exam-events/:eventId/network-execution', ExamNetworkExecutionHandler);
    ctx.Route(
        'exam_network_window_status',
        '/api/admin/exam-events/:eventId/network-execution/window-status',
        ExamNetworkWindowStatusHandler,
    );
}
