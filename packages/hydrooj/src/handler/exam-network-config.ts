import { lookup } from 'node:dns/promises';
import { Logger } from '@hydrooj/utils';
import { ObjectId } from 'mongodb';
import { Context, Handler, param, PermissionError, Types, ValidationError } from 'hydrooj';
import { ClassSigninClassroomMigrationError } from '../lib/classsignin-classroom-migration';
import { throwExamTeacherValidationError } from '../lib/exam-teacher-http-error';
import { PERM } from '../model/builtin';
import { examClassroomService } from '../model/exam-classroom';
import { endpointSeatBindingService } from '../model/endpoint-seat-binding';
import { assertCanManageExamEvent, assertExamEventCollaborators, hideUnavailableExamEvent, isExamInfrastructureAdmin } from '../model/exam-event-access';
import { ExamEventDoc, examEventService } from '../model/exam-event';
import { withExamEventBoundary } from '../model/exam-event-boundary';
import {
    assignmentAuditRef,
    configAuditRef,
    ExamEventNetworkConfigDoc,
    ExamNetworkConfigError,
    examNetworkConfigService,
    ExamPolicyTemplateDoc,
    ExamTargetAssignmentDoc,
    requireExamNetworkControlPlaneResolver,
    requireExamTargetResolver,
    templateAuditRef,
} from '../model/exam-network-config';
import {
    ExamNetworkAuditContext,
    policyTemplateAuditFacts,
    runAuditedExamNetworkMutation,
    targetAssignmentAuditFacts,
} from '../model/exam-network-audit';
import {
    ExamNetworkPolicyError,
    suggestedExamNetworkPolicy,
    validateExamNetworkPolicyResolution,
} from '../model/exam-network-policy';

function auditContext(handler: ExamNetworkBaseHandler): ExamNetworkAuditContext {
    return {
        domainId: String(handler.domain._id),
        actorUid: handler.user._id,
        operateIp: handler.request.ip,
        path: handler.request.path,
        referer: handler.request.headers?.referer,
        userAgent: handler.request.headers?.['user-agent'],
    };
}

function bodyObject(handler: Handler): Record<string, unknown> {
    const body = handler.request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body');
    return body as Record<string, unknown>;
}

function requiredBodyField(body: Record<string, unknown>, field: string): unknown {
    if (!Object.hasOwn(body, field)) throw new ValidationError(field);
    return body[field];
}

function bodyObjectId(body: Record<string, unknown>, field: string): ObjectId {
    const value = requiredBodyField(body, field);
    if (value instanceof ObjectId) return value;
    if (typeof value !== 'string' || !ObjectId.isValid(value) || new ObjectId(value).toHexString() !== value.toLowerCase()) {
        throw new ValidationError(field);
    }
    return new ObjectId(value);
}

function optionalCollaborators(value: unknown): number[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((uid) => !Number.isSafeInteger(uid))) throw new ValidationError('collaboratorUids');
    return value as number[];
}

function serializeTemplate(template: ExamPolicyTemplateDoc) {
    return {
        templateId: template._id.toHexString(),
        schoolId: template.schoolId.toHexString(),
        name: template.name,
        ownerUid: template.ownerUid,
        collaboratorUids: [...template.collaboratorUids],
        status: template.status,
        revision: template.revision,
        auditRef: template.auditRef,
        draft: {
            version: template.draft.version,
            policy: template.draft.policy,
            fingerprint: template.draft.fingerprint,
            updatedAt: template.draft.updatedAt.toISOString(),
            updatedBy: template.draft.updatedBy,
        },
        revisions: template.revisions.map((revision) => ({
            ...revision,
            publishedAt: revision.publishedAt.toISOString(),
        })),
        latestPublishedRevision: template.latestPublishedRevision || null,
        createdAt: template.createdAt.toISOString(),
        updatedAt: template.updatedAt.toISOString(),
    };
}

function serializeAssignment(assignment: ExamTargetAssignmentDoc) {
    return {
        assignmentId: assignment._id.toHexString(),
        eventId: assignment.eventId.toHexString(),
        schoolId: assignment.schoolId.toHexString(),
        revision: assignment.revision,
        auditRef: assignment.auditRef,
        draft: {
            ...assignment.draft,
            updatedAt: assignment.draft.updatedAt.toISOString(),
        },
        revisions: assignment.revisions.map((revision) => ({
            ...revision,
            publishedAt: revision.publishedAt.toISOString(),
        })),
        latestPublishedRevision: assignment.latestPublishedRevision || null,
        createdAt: assignment.createdAt.toISOString(),
        updatedAt: assignment.updatedAt.toISOString(),
    };
}

function serializeConfig(config: ExamEventNetworkConfigDoc | null) {
    if (!config) return null;
    const reference = (value: typeof config.policy) =>
        value ? { id: value.id.toHexString(), revision: value.revision, fingerprint: value.fingerprint } : null;
    return {
        eventId: config.eventId.toHexString(),
        revision: config.revision,
        auditRef: config.auditRef,
        policy: reference(config.policy),
        target: reference(config.target),
        createdAt: config.createdAt.toISOString(),
        updatedAt: config.updatedAt.toISOString(),
    };
}

export async function loadTargetPickerSources(domainId: string, schoolId: ObjectId) {
    const rawClassrooms =
        typeof examClassroomService.list === 'function'
            ? await examClassroomService.list(domainId, schoolId, false, 500).toArray()
            : await examClassroomService.listDomain(domainId, false, 500).toArray();
    const classrooms = rawClassrooms.filter((classroom) => classroom.schoolId.equals(schoolId));
    const classroomEntries = classrooms.map((classroom) => {
        const seats = examClassroomService.layout(classroom, classroom.layoutRevision).snapshot.seats;
        return {
            classroom,
            seatCount: seats.length,
            seatLabels: new Map(seats.map((seat) => [seat.sourceSeatId, seat.label])),
        };
    });
    let bindingsByClassroom = new Map<string, Array<{ sourceSeatId: string; status: string; endpointId?: string | null }>>();
    const classroomIds = classroomEntries.map(({ classroom }) => classroom._id);
    if (classroomIds.length) {
        if (typeof endpointSeatBindingService.listActiveClassroomBindingsBatch === 'function') {
            bindingsByClassroom = await endpointSeatBindingService.listActiveClassroomBindingsBatch(domainId, schoolId, classroomIds);
        } else {
            const perClassroom = await Promise.all(
                classroomIds.map((classroomId) => endpointSeatBindingService.listClassroomBindings(domainId, classroomId)),
            );
            classroomIds.forEach((classroomId, index) => {
                bindingsByClassroom.set(classroomId.toHexString(), perClassroom[index]);
            });
        }
    }
    const boundEndpoints: Array<{ endpointId: string; label: string }> = [];
    const seen = new Set<string>();
    for (const { classroom, seatLabels } of classroomEntries) {
        const bindings = bindingsByClassroom.get(classroom._id.toHexString()) || [];
        for (const binding of bindings) {
            if (binding.status !== 'active' || !binding.endpointId) continue;
            const seatLabel = seatLabels.get(binding.sourceSeatId);
            if (seatLabel === undefined || seen.has(binding.endpointId)) continue;
            seen.add(binding.endpointId);
            boundEndpoints.push({ endpointId: binding.endpointId, label: `${classroom.name} / ${seatLabel}` });
        }
    }
    return {
        classrooms: classroomEntries.map(({ classroom, seatCount }) => ({
            classroomId: classroom._id.toHexString(),
            schoolId: classroom.schoolId.toHexString(),
            name: classroom.name,
            layoutRevision: classroom.layoutRevision,
            seatCount,
        })),
        boundEndpoints,
    };
}

const logger = new Logger('exam-network-config');

export function translateExamNetworkError(error: unknown): never {
    if (error instanceof ExamNetworkConfigError && error.detail) {
        const location = [error.detail.classroomId, error.detail.sourceSeatId].filter(Boolean).join('/');
        const detail = [error.detail.stage, location || null, error.detail.uid ? `uid=${error.detail.uid}` : null].filter(Boolean).join(':');
        logger.warn(
            'Exam network rejected reason=%s event=%s classroom=%s seat=%s uid=%s stage=%s',
            error.reason,
            error.detail.eventId ?? '-',
            error.detail.classroomId ?? '-',
            error.detail.sourceSeatId ?? '-',
            error.detail.uid ?? '-',
            error.detail.stage ?? '-',
        );
        throwExamTeacherValidationError('examNetwork', `${error.reason}:${detail}`);
    }
    if (error instanceof ExamNetworkConfigError || error instanceof ExamNetworkPolicyError) {
        logger.warn('Exam network rejected reason=%s', error.reason);
        throwExamTeacherValidationError('examNetwork', error.reason);
    }
    if (error instanceof ClassSigninClassroomMigrationError || (error instanceof Error && error.name === 'ClassSigninClassroomMigrationError')) {
        logger.warn('Exam network lookup rejected');
        throwExamTeacherValidationError('examNetwork', 'classroom_unavailable');
    }
    throw error;
}

export async function resolveExamNetworkHost(hostname: string): Promise<string[]> {
    return (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);
}

async function resolveHost(hostname: string): Promise<string[]> {
    return resolveExamNetworkHost(hostname);
}

function requestPublicHost(handler: Handler): string {
    const forwarded = handler.request.headers?.['x-forwarded-host'];
    if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim().split(':')[0];
    const host = handler.request.host || handler.request.hostname || '';
    return String(host).split(':')[0];
}

function serializedExamEventWrite(_target: unknown, _key: string, descriptor: PropertyDescriptor) {
    const original = descriptor.value;
    descriptor.value = async function examEventWriteBoundary(this: ExamNetworkBaseHandler, ...args: unknown[]) {
        const eventId = args[1];
        if (!(eventId instanceof ObjectId)) return original.apply(this, args);
        return await withExamEventBoundary(String(this.domain._id), eventId, () => original.apply(this, args));
    };
    return descriptor;
}

abstract class ExamNetworkBaseHandler extends Handler {
    async prepare() {
        if (!this.user || this.user._id < 1) throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        if (!isExamInfrastructureAdmin(this.user) && !this.user.hasPerm(PERM.PERM_CREATE_EXAM_EVENT)) {
            throw new PermissionError(PERM.PERM_CREATE_EXAM_EVENT);
        }
    }

    protected async loadEvent(eventId: ObjectId): Promise<ExamEventDoc> {
        try {
            const event = await examEventService.get(String(this.domain._id), eventId);
            hideUnavailableExamEvent(String(this.domain._id), event, this.user);
            await assertCanManageExamEvent(String(this.domain._id), event, this.user);
            return event;
        } catch (error) {
            translateExamNetworkError(error);
        }
    }

    protected async loadTemplateForEvent(event: ExamEventDoc, templateId: ObjectId): Promise<ExamPolicyTemplateDoc> {
        const template = await examNetworkConfigService.getTemplate(event.domainId, templateId);
        if (
            !template ||
            !template.schoolId.equals(event.schoolId) ||
            (!isExamInfrastructureAdmin(this.user) &&
                template.ownerUid !== this.user._id &&
                !template.collaboratorUids.includes(this.user._id))
        ) {
            throw new ValidationError('templateId');
        }
        return template;
    }

    protected assertEventWritable(event: ExamEventDoc): void {
        if (event.lifecycle === 'archived') throwExamTeacherValidationError('eventId', 'archived');
    }
}

class ExamPolicyTemplateCollectionHandler extends ExamNetworkBaseHandler {
    @param('eventId', Types.ObjectId)
    async get(_args: unknown, eventId: ObjectId) {
        const event = await this.loadEvent(eventId);
        const templates = await examNetworkConfigService
            .listTemplates(event.domainId, event.schoolId, isExamInfrastructureAdmin(this.user) ? undefined : this.user._id)
            .toArray();
        let suggestedPolicy = null;
        try {
            const controlPlane = await requireExamNetworkControlPlaneResolver()();
            suggestedPolicy = suggestedExamNetworkPolicy(controlPlane, requestPublicHost(this));
        } catch (error) {
            logger.warn(
                'Exam network suggested policy unavailable reason=%s',
                error instanceof Error ? error.message : String(error),
            );
            suggestedPolicy = null;
        }
        this.response.body = { templates: templates.map(serializeTemplate), suggestedPolicy };
    }

    @param('eventId', Types.ObjectId)
    @param('name', Types.String)
    @serializedExamEventWrite
    async post(_args: unknown, eventId: ObjectId, name: string) {
        const domainId = String(this.domain._id);
        const event = await this.loadEvent(eventId);
        this.assertEventWritable(event);
        const body = bodyObject(this);
        const collaborators = optionalCollaborators(body.collaboratorUids) || [];
        await assertExamEventCollaborators(domainId, event.schoolId, this.user._id, collaborators);
        const templateId = new ObjectId();
        try {
            const template = await runAuditedExamNetworkMutation(
                auditContext(this),
                'policy-template.create',
                {
                    eventId,
                    entityKind: 'policyTemplate',
                    entityId: templateId,
                    auditRef: templateAuditRef(templateId, 1),
                    expectedRevision: null,
                    observedRevision: null,
                    targetRevision: 1,
                },
                () =>
                    examNetworkConfigService.createTemplate({
                        templateId,
                        domainId,
                        schoolId: event.schoolId,
                        name,
                        ownerUid: this.user._id,
                        collaboratorUids: collaborators,
                        policy: requiredBodyField(body, 'policy'),
                    }),
                (result) => ({ schoolId: result.schoolId, fingerprint: result.draft.fingerprint }),
            );
            this.response.body = { template: serializeTemplate(template) };
        } catch (error) {
            translateExamNetworkError(error);
        }
    }
}

class ExamPolicyTemplateDetailHandler extends ExamNetworkBaseHandler {
    @param('eventId', Types.ObjectId)
    @param('templateId', Types.ObjectId)
    async get(_args: unknown, eventId: ObjectId, templateId: ObjectId) {
        const event = await this.loadEvent(eventId);
        const template = await this.loadTemplateForEvent(event, templateId);
        this.response.body = { template: serializeTemplate(template) };
    }

    @param('eventId', Types.ObjectId)
    @param('templateId', Types.ObjectId)
    @param('action', Types.Range(['saveDraft', 'publish', 'archive']))
    @param('expectedRevision', Types.PositiveInt)
    async post(_args: unknown, eventId: ObjectId, templateId: ObjectId, action: 'saveDraft' | 'publish' | 'archive', expectedRevision: number) {
        const domainId = String(this.domain._id);
        if (action !== 'publish') {
            await withExamEventBoundary(domainId, eventId, async () => {
                const event = await this.loadEvent(eventId);
                this.assertEventWritable(event);
                const current = await this.loadTemplateForEvent(event, templateId);
                const body = bodyObject(this);
                try {
                    if (action !== 'saveDraft' && ['name', 'policy', 'collaboratorUids'].some((field) => Object.hasOwn(body, field))) {
                        throw new ExamNetworkConfigError('unexpected_fields');
                    }
                    const collaborators = optionalCollaborators(body.collaboratorUids);
                    if (collaborators) await assertExamEventCollaborators(domainId, event.schoolId, current.ownerUid, collaborators);
                    if (Object.hasOwn(body, 'name') && typeof body.name !== 'string') throw new ExamNetworkConfigError('invalid_name');
                    const targetRevision = expectedRevision + 1;
                    const result = await runAuditedExamNetworkMutation(
                        auditContext(this),
                        `policy-template.${action}`,
                        {
                            eventId,
                            entityKind: 'policyTemplate',
                            entityId: templateId,
                            auditRef: templateAuditRef(templateId, targetRevision),
                            expectedRevision,
                            observedRevision: current.revision,
                            targetRevision,
                            fingerprint: current.draft.fingerprint,
                        },
                        async () => {
                            if (action === 'archive') {
                                return examNetworkConfigService.archiveTemplate({
                                    domainId,
                                    templateId,
                                    expectedRevision,
                                    actorUid: this.user._id,
                                });
                            }
                            return examNetworkConfigService.saveTemplateDraft({
                                domainId,
                                templateId,
                                expectedRevision,
                                actorUid: this.user._id,
                                ...(Object.hasOwn(body, 'name') ? { name: body.name as string } : {}),
                                ...(Object.hasOwn(body, 'policy') ? { policy: body.policy } : {}),
                                ...(collaborators !== undefined ? { collaboratorUids: collaborators } : {}),
                            });
                        },
                        (template) => policyTemplateAuditFacts(action, template),
                    );
                    this.response.body = { template: serializeTemplate(result) };
                } catch (error) {
                    translateExamNetworkError(error);
                }
            });
            return;
        }
        const event = await this.loadEvent(eventId);
        this.assertEventWritable(event);
        const current = await this.loadTemplateForEvent(event, templateId);
        const body = bodyObject(this);
        try {
            if (['name', 'policy', 'collaboratorUids'].some((field) => Object.hasOwn(body, field))) {
                throw new ExamNetworkConfigError('unexpected_fields');
            }
            const targetRevision = expectedRevision + 1;
            const result = await runAuditedExamNetworkMutation(
                auditContext(this),
                'policy-template.publish',
                {
                    eventId,
                    entityKind: 'policyTemplate',
                    entityId: templateId,
                    auditRef: templateAuditRef(templateId, targetRevision),
                    expectedRevision,
                    observedRevision: current.revision,
                    targetRevision,
                    fingerprint: current.draft.fingerprint,
                },
                async () => {
                    if (current.status === 'archived') throw new ExamNetworkConfigError('template_archived');
                    if (current.revision !== expectedRevision) throw new ExamNetworkConfigError('revision_conflict');
                    // Resolve control plane & DNS outside the per-event write mutex.
                    const controlPlane = await requireExamNetworkControlPlaneResolver()();
                    await validateExamNetworkPolicyResolution(current.draft.policy, resolveHost, controlPlane);
                    return withExamEventBoundary(domainId, eventId, async () => {
                        const latestEvent = await this.loadEvent(eventId);
                        this.assertEventWritable(latestEvent);
                        const latestTemplate = await this.loadTemplateForEvent(latestEvent, templateId);
                        if (latestTemplate.status === 'archived') throw new ExamNetworkConfigError('template_archived');
                        if (latestTemplate.revision !== expectedRevision || latestTemplate.draft.fingerprint !== current.draft.fingerprint) {
                            throw new ExamNetworkConfigError('revision_conflict');
                        }
                        return examNetworkConfigService.publishTemplate({
                            domainId,
                            templateId,
                            expectedRevision,
                            actorUid: this.user._id,
                            resolveHost,
                            controlPlane,
                            validatedDraftFingerprint: current.draft.fingerprint,
                        });
                    });
                },
                (template) => policyTemplateAuditFacts('publish', template),
            );
            this.response.body = { template: serializeTemplate(result) };
        } catch (error) {
            translateExamNetworkError(error);
        }
    }
}

class ExamTargetAssignmentHandler extends ExamNetworkBaseHandler {
    @param('eventId', Types.ObjectId)
    async get(_args: unknown, eventId: ObjectId) {
        const event = await this.loadEvent(eventId);
        const [assignment, config] = await Promise.all([
            examNetworkConfigService.getAssignment(event.domainId, eventId),
            examNetworkConfigService.getEventConfig(event.domainId, eventId),
        ]);
        const picker = await loadTargetPickerSources(event.domainId, event.schoolId);
        this.response.body = {
            assignment: assignment ? serializeAssignment(assignment) : null,
            config: serializeConfig(config),
            classrooms: picker.classrooms,
            boundEndpoints: picker.boundEndpoints,
        };
    }

    @param('eventId', Types.ObjectId)
    @param('action', Types.Range(['saveDraft', 'preview', 'publish']))
    @param('expectedRevision', Types.UnsignedInt)
    async post(_args: unknown, eventId: ObjectId, action: 'saveDraft' | 'preview' | 'publish', expectedRevision: number) {
        if (action === 'preview') {
            // Pure-read preview must not hold the per-event write boundary.
            const event = await this.loadEvent(eventId);
            this.assertEventWritable(event);
            bodyObject(this);
            const domainId = event.domainId;
            try {
                // Selecting a historical snapshot only advances the event configuration.
                const [preview, config] = await Promise.all([
                    examNetworkConfigService.previewTargets({
                        domainId,
                        eventId,
                        schoolId: event.schoolId,
                        expectedRevision,
                        resolver: requireExamTargetResolver(),
                    }),
                    examNetworkConfigService.getEventConfig(domainId, eventId),
                ]);
                this.response.body = { preview, configRevision: config?.revision ?? 0 };
                return;
            } catch (error) {
                translateExamNetworkError(error);
            }
        }
        if (action === 'saveDraft') {
            await withExamEventBoundary(String(this.domain._id), eventId, async () => {
                const event = await this.loadEvent(eventId);
                this.assertEventWritable(event);
                const body = bodyObject(this);
                const domainId = event.domainId;
                try {
                    const current = await examNetworkConfigService.getAssignment(domainId, eventId);
                    const assignmentId = current?._id || new ObjectId();
                    const targetRevision = expectedRevision + 1;
                    const result = await runAuditedExamNetworkMutation(
                        auditContext(this),
                        'target-assignment.saveDraft',
                        {
                            eventId,
                            entityKind: 'targetAssignment',
                            entityId: assignmentId,
                            auditRef: assignmentAuditRef(assignmentId, targetRevision),
                            expectedRevision,
                            observedRevision: current?.revision || null,
                            targetRevision,
                        },
                        () =>
                            examNetworkConfigService.saveTargetDraft({
                                assignmentId,
                                domainId,
                                eventId,
                                schoolId: event.schoolId,
                                expectedRevision,
                                actorUid: this.user._id,
                                sources: requiredBodyField(body, 'sources'),
                            }),
                        (assignment) => targetAssignmentAuditFacts('saveDraft', assignment),
                    );
                    this.response.body = { assignment: serializeAssignment(result) };
                } catch (error) {
                    translateExamNetworkError(error);
                }
            });
            return;
        }
        const event = await this.loadEvent(eventId);
        this.assertEventWritable(event);
        const body = bodyObject(this);
        const domainId = event.domainId;
        try {
            const current = await examNetworkConfigService.getAssignment(domainId, eventId);
            const assignmentId = current?._id || new ObjectId();
            const targetRevision = expectedRevision + 1;
            const confirmationFingerprint = typeof body.confirmationFingerprint === 'string' ? body.confirmationFingerprint : undefined;
            if (!confirmationFingerprint) throw new ExamNetworkConfigError('confirmation_required');
            const result = await runAuditedExamNetworkMutation(
                auditContext(this),
                'target-assignment.publish',
                {
                    eventId,
                    entityKind: 'targetAssignment',
                    entityId: assignmentId,
                    auditRef: assignmentAuditRef(assignmentId, targetRevision),
                    expectedRevision,
                    observedRevision: current?.revision || null,
                    targetRevision,
                    fingerprint: confirmationFingerprint,
                },
                async () => {
                    // Resolve Vigil targets outside the per-event write mutex.
                    const resolver = requireExamTargetResolver();
                    const preview = await examNetworkConfigService.previewTargets({
                        domainId,
                        eventId,
                        schoolId: event.schoolId,
                        expectedRevision,
                        resolver,
                    });
                    if (preview.previewFingerprint !== confirmationFingerprint) {
                        throw new ExamNetworkConfigError('target_confirmation_stale');
                    }
                    return withExamEventBoundary(domainId, eventId, async () => {
                        const latestEvent = await this.loadEvent(eventId);
                        this.assertEventWritable(latestEvent);
                        if (!latestEvent.schoolId.equals(event.schoolId)) {
                            throw new ExamNetworkConfigError('event_school_mismatch');
                        }
                        const latestAssignment = await examNetworkConfigService.getAssignment(domainId, eventId);
                        if (!latestAssignment) throw new ExamNetworkConfigError('target_assignment_not_found');
                        if (latestAssignment.revision !== expectedRevision || !latestAssignment._id.equals(assignmentId)) {
                            throw new ExamNetworkConfigError('revision_conflict');
                        }
                        return examNetworkConfigService.publishTargets({
                            domainId,
                            eventId,
                            schoolId: latestEvent.schoolId,
                            expectedRevision,
                            confirmationFingerprint,
                            actorUid: this.user._id,
                            resolver,
                            precomputedPreview: preview,
                        });
                    });
                },
                (assignment) => targetAssignmentAuditFacts('publish', assignment),
            );
            this.response.body = { assignment: serializeAssignment(result) };
        } catch (error) {
            translateExamNetworkError(error);
        }
    }
}

class ExamEventNetworkConfigHandler extends ExamNetworkBaseHandler {
    @param('eventId', Types.ObjectId)
    async get(_args: unknown, eventId: ObjectId) {
        const event = await this.loadEvent(eventId);
        const config = await examNetworkConfigService.getEventConfig(event.domainId, eventId);
        this.response.body = { config: serializeConfig(config) };
    }

    @param('eventId', Types.ObjectId)
    @param('action', Types.Range(['assignPolicy', 'assignTarget']))
    @param('expectedRevision', Types.UnsignedInt)
    @serializedExamEventWrite
    async post(_args: unknown, eventId: ObjectId, action: 'assignPolicy' | 'assignTarget', expectedRevision: number) {
        const event = await this.loadEvent(eventId);
        this.assertEventWritable(event);
        const body = bodyObject(this);
        const current = await examNetworkConfigService.getEventConfig(event.domainId, eventId);
        const targetRevision = expectedRevision + 1;
        try {
            const idField = action === 'assignPolicy' ? 'templateId' : 'assignmentId';
            const id = bodyObjectId(body, idField);
            const revisionValue = requiredBodyField(body, 'revision');
            if (!Number.isSafeInteger(revisionValue) || Number(revisionValue) < 1) throw new ExamNetworkConfigError('invalid_revision');
            if (action === 'assignPolicy') await this.loadTemplateForEvent(event, id);
            const config = await runAuditedExamNetworkMutation(
                auditContext(this),
                `config.${action}`,
                {
                    eventId,
                    entityKind: 'config',
                    entityId: eventId,
                    auditRef: configAuditRef(eventId, targetRevision),
                    expectedRevision,
                    observedRevision: current?.revision || null,
                    targetRevision,
                },
                () =>
                    examNetworkConfigService.assignRevision({
                        domainId: event.domainId,
                        eventId,
                        schoolId: event.schoolId,
                        expectedRevision,
                        actorUid: this.user._id,
                        ...(action === 'assignPolicy'
                            ? { policy: { templateId: id, revision: Number(revisionValue) } }
                            : { target: { assignmentId: id, revision: Number(revisionValue) } }),
                    }),
                (result) => ({
                    schoolId: event.schoolId,
                    policyFingerprint: result.policy?.fingerprint || null,
                    targetFingerprint: result.target?.fingerprint || null,
                }),
            );
            this.response.body = { config: serializeConfig(config) };
        } catch (error) {
            translateExamNetworkError(error);
        }
    }
}

export async function apply(ctx: Context) {
    ctx.Route('exam_policy_templates', '/api/admin/exam-policy-templates', ExamPolicyTemplateCollectionHandler);
    ctx.Route('exam_policy_template', '/api/admin/exam-policy-templates/:templateId', ExamPolicyTemplateDetailHandler);
    ctx.Route('exam_target_assignment', '/api/admin/exam-events/:eventId/target-assignment', ExamTargetAssignmentHandler);
    ctx.Route('exam_event_network_config', '/api/admin/exam-events/:eventId/network-config', ExamEventNetworkConfigHandler);
}
