import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';

const source = readFileSync(resolve(__dirname, '../src/handler/exam-network-config.ts'), 'utf8');
const eventSource = readFileSync(resolve(__dirname, '../src/handler/exam-event.ts'), 'utf8');
const modelSource = readFileSync(resolve(__dirname, '../src/model/exam-network-config.ts'), 'utf8');
const auditSource = readFileSync(resolve(__dirname, '../src/model/exam-network-audit.ts'), 'utf8');

describe('Exam network control HTTP invariants', () => {
    it('excludes forbidden execution shortcuts, runtime index creation, and browser endpoint facts', () => {
        for (const forbidden of ['send_command', 'apply_network_policy', 'dashboardToken', '/api/integrations/oj/network-lock']) {
            expect(source).not.to.include(forbidden);
        }
        expect(source).not.to.include('ensureIndexes()');
        expect(source).not.to.include("@param('operation'");
        expect(source).not.to.match(/body\.(endpoints|endpointIds|capabilities)/);
        expect(modelSource).to.include("throw new ExamNetworkConfigError('cross_school_endpoint')");
        expect(modelSource).to.include("throw new ExamNetworkConfigError('endpoint_capability_missing')");
        expect(eventSource).to.include('withExamEventBoundary(domainId, eventId');
    });

    it('writes one success oplog after mutation and logs immutable identities without endpoint commands', () => {
        expect(source).to.include('runAuditedExamNetworkMutation(');
        expect(auditSource).not.to.include("result: 'started'");
        expect(auditSource).to.include("result: 'success'");
        expect(auditSource).to.include("result: 'failed'");
        expect(auditSource).not.to.include('matchedCount');
        expect(auditSource).not.to.include('AggregateError');
        expect(auditSource).to.include('fingerprint: input.fingerprint');
        expect(auditSource).to.include('targetCount: input.targetCount');
    });
});

describe('Exam network control handler runtime auth and validation boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000000701');
    const schoolB = new ObjectId('66b800000000000000000702');
    const eventId = new ObjectId('66b800000000000000000703');
    const templateId = new ObjectId('66b800000000000000000704');

    function makeActor(opts: { uid?: number; perms?: bigint[]; privs?: number[]; schoolIds?: ObjectId[] } = {}) {
        const permSet = new Set(opts.perms || []);
        const privSet = new Set(opts.privs || []);
        return {
            _id: opts.uid ?? 10,
            parentSchoolId: opts.schoolIds || [],
            hasPerm: (p: bigint) => permSet.has(p),
            hasPriv: (p: number) => privSet.has(p),
        };
    }

    function makeEvent(patch: Partial<ExamEventDoc> = {}): ExamEventDoc {
        const now = new Date('2026-08-10T10:00:00.000Z');
        return {
            _id: eventId,
            domainId: 'system',
            schoolId: schoolA,
            title: 'Network Exam',
            type: 'external',
            lifecycle: 'draft',
            startAt: new Date('2026-08-10T12:00:00.000Z'),
            endAt: new Date('2026-08-10T14:00:00.000Z'),
            ownerUid: 10,
            collaboratorUids: [11],
            revision: 1,
            auditRef: `exam-event:${eventId.toHexString()}:1`,
            createdAt: now,
            createdBy: 10,
            updatedAt: now,
            updatedBy: 10,
            ...patch,
        };
    }

    function makeTemplate(patch: Record<string, unknown> = {}) {
        const now = new Date('2026-08-10T10:00:00.000Z');
        return {
            _id: templateId,
            domainId: 'system',
            schoolId: schoolA,
            name: 'Default Policy',
            ownerUid: 10,
            collaboratorUids: [11],
            status: 'draft',
            revision: 1,
            auditRef: `exam-policy-template:${templateId.toHexString()}:1`,
            draft: { version: 1, policy: {}, fingerprint: 'fp-1', updatedAt: now, updatedBy: 10 },
            revisions: [],
            latestPublishedRevision: 0,
            createdAt: now,
            updatedAt: now,
            ...patch,
        };
    }

    async function loadHandlers(overrides: {
        eventDoc?: ExamEventDoc | null;
        templateDoc?: Record<string, unknown> | null;
        eventConfigDoc?: Record<string, unknown> | null;
        previewResult?: Record<string, unknown>;
        classrooms?: Array<{ _id: ObjectId; schoolId: ObjectId; name: string; layoutRevision: number }>;
    } = {}) {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        (global as any).Hydro = {
            ui: {},
            lib: {},
            service: {},
            model: {
                user: { getById: async () => null },
                contest: { get: async () => ({ owner: 10, maintainer: [] }) },
            },
        };
        const framework = require('@hydrooj/framework');
        const hydroErrors = require('../src/error');
        const { PERM, PRIV } = require('../src/model/builtin');

        const schools = new Map([
            [schoolA.toHexString(), { _id: schoolA, name: 'School A' }],
            [schoolB.toHexString(), { _id: schoolB, name: 'School B' }],
        ]);
        const calls = {
            boundary: 0,
            assignRevision: 0,
            publishTargets: 0,
            publishTemplate: 0,
            listTemplatesOwnerFilter: undefined as number | undefined,
        };

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-policy-templates', headers: {}, body: {}, query: {}, params: {} };
            response: any = { body: undefined };
        }

        const hydroojStub = {
            ...framework,
            ...hydroErrors,
            Handler: StubHandler,
            OplogModel: { log: async () => new ObjectId() },
        };

        const handlerPath = require.resolve('../src/handler/exam-network-config.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedHandler = require.cache[handlerPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[handlerPath];
        delete require.cache[accessPath];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === '../service/student-directory') {
                return {
                    __esModule: true,
                    studentDirectory: () => ({
                        getSchool: async (_d: string, id: ObjectId) => schools.get(id.toHexString()) || null,
                    }),
                };
            }
            if (request === '../lib/staff-school-scope') {
                return {
                    __esModule: true,
                    resolveStaffSchoolScope: async (_d: string, actor: { parentSchoolId?: ObjectId[] }) => actor.parentSchoolId || [],
                };
            }
            if (request === '../model/exam-event-boundary') {
                return {
                    __esModule: true,
                    withExamEventBoundary: async (_d: string, _id: ObjectId, fn: () => Promise<unknown>) => {
                        calls.boundary += 1;
                        return fn();
                    },
                };
            }
            if (request === '../model/exam-event') {
                return {
                    __esModule: true,
                    examEventService: {
                        get: async () => (overrides.eventDoc === undefined ? makeEvent() : overrides.eventDoc),
                    },
                };
            }
            if (request === '../model/exam-classroom') {
                return {
                    __esModule: true,
                    examClassroomService: {
                        listDomain: () => ({ toArray: async () => overrides.classrooms ?? [] }),
                        layout: () => ({ snapshot: { seats: [{ sourceSeatId: 's1', label: 'A1' }] } }),
                    },
                };
            }
            if (request === '../model/endpoint-seat-binding') {
                return {
                    __esModule: true,
                    endpointSeatBindingService: {
                        listClassroomBindings: async () => [{ status: 'active', endpointId: 'ep-1', sourceSeatId: 's1' }],
                    },
                };
            }
            if (request === '../model/exam-network-audit') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    runAuditedExamNetworkMutation: (ctx: any, action: any, meta: any, mutation: any, facts: any) =>
                        mod.runAuditedExamNetworkMutation(ctx, action, meta, mutation, facts, { add: async () => new ObjectId() }),
                };
            }
            if (request === '../model/exam-network-config') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    requireExamTargetResolver: () => async () => [],
                    requireExamNetworkControlPlaneResolver: () => async () => {
                        throw new Error('control plane unavailable');
                    },
                    examNetworkConfigService: {
                        listTemplates: (_d: string, _s: ObjectId, ownerUid?: number) => {
                            calls.listTemplatesOwnerFilter = ownerUid;
                            return { toArray: async () => [] };
                        },
                        getTemplate: async () => (overrides.templateDoc === undefined ? makeTemplate() : overrides.templateDoc),
                        getAssignment: async () => null,
                        getEventConfig: async () => overrides.eventConfigDoc ?? null,
                        previewTargets: async () => overrides.previewResult ?? { endpointIds: ['ep-1'], fingerprint: 'preview-fp' },
                        publishTargets: async () => {
                            calls.publishTargets += 1;
                            throw new mod.ExamNetworkConfigError('confirmation_required');
                        },
                        publishTemplate: async () => {
                            calls.publishTemplate += 1;
                            return makeTemplate({ revision: 2 });
                        },
                        assignRevision: async () => {
                            calls.assignRevision += 1;
                            return {
                                eventId,
                                revision: 1,
                                auditRef: mod.configAuditRef(eventId, 1),
                                policy: null,
                                target: null,
                                createdAt: new Date(),
                                updatedAt: new Date(),
                            };
                        },
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes: Array<{ name: string; path: string; cls: any }> = [];
        try {
            const mod = require(handlerPath);
            await mod.apply({
                Route: (name: string, path: string, cls: any) => routes.push({ name, path, cls }),
            });
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
        }

        const byName = new Map(routes.map((r) => [r.name, r]));
        return {
            byName,
            routes,
            calls,
            hydroErrors,
            PERM,
            PRIV,
            cleanup: () => {
                (global as any).Hydro = previousHydro;
            },
        };
    }

    async function expectReject(fn: () => Promise<unknown>): Promise<any> {
        try {
            await fn();
        } catch (error) {
            return error;
        }
        expect.fail('expected rejection');
    }

    it('registers exact 4 routes and enforces prepare() permission gate', async () => {
        const env = await loadHandlers();
        try {
            expect(env.routes.map((r) => r.path)).to.deep.equal([
                '/api/admin/exam-policy-templates',
                '/api/admin/exam-policy-templates/:templateId',
                '/api/admin/exam-events/:eventId/target-assignment',
                '/api/admin/exam-events/:eventId/network-config',
            ]);
            const Templates = env.byName.get('exam_policy_templates')!.cls;

            const guest = new Templates();
            guest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => guest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const unauthorized = new Templates();
            unauthorized.user = makeActor({ uid: 10 });
            expect(await expectReject(() => unauthorized.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const creator = new Templates();
            creator.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT] });
            await creator.prepare();
        } finally {
            env.cleanup();
        }
    });

    it('rejects cross-domain events, unauthorized event managers, cross-school templates, and unowned templates', async () => {
        const crossSchoolTemplate = makeTemplate({ schoolId: schoolB, ownerUid: 10 });
        const env = await loadHandlers({ templateDoc: crossSchoolTemplate });
        try {
            const TemplateDetail = env.byName.get('exam_policy_template')!.cls;
            const Config = env.byName.get('exam_event_network_config')!.cls;

            // Cross-domain event is rejected before reading template
            const crossDomain = new TemplateDetail();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossDomainErr = await expectReject(() =>
                crossDomain.get({ domainId: 'other-domain', eventId: eventId.toHexString(), templateId: templateId.toHexString() }),
            );
            expect(crossDomainErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossDomainErr.params).to.include('eventId');

            // Unrelated teacher cannot read event config
            const outsider = new Config();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const outsiderErr = await expectReject(() => outsider.get({ domainId: 'system', eventId: eventId.toHexString() }));
            expect(outsiderErr).to.be.instanceOf(env.hydroErrors.ValidationError);

            // Cross-school template is rejected even for infra admin
            const admin = new TemplateDetail();
            admin.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossSchoolErr = await expectReject(() =>
                admin.get({ domainId: 'system', eventId: eventId.toHexString(), templateId: templateId.toHexString() }),
            );
            expect(crossSchoolErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossSchoolErr.params).to.include('templateId');

            // Assigning a cross-school template on network-config POST is rejected before assignRevision
            const badAssign = new Config();
            badAssign.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            badAssign.request.body = {
                action: 'assignPolicy',
                expectedRevision: 0,
                templateId: templateId.toHexString(),
                revision: 1,
            };
            const assignErr = await expectReject(() =>
                badAssign.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'assignPolicy', expectedRevision: 0 }),
            );
            expect(assignErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(assignErr.params).to.include('templateId');
            expect(env.calls.assignRevision).to.equal(0);
            expect(env.calls.boundary).to.equal(1);
        } finally {
            env.cleanup();
        }

        // Same-school template owned by someone else is rejected for non-admin collaborator on the event
        const envOtherOwner = await loadHandlers({ templateDoc: makeTemplate({ schoolId: schoolA, ownerUid: 77, collaboratorUids: [] }) });
        try {
            const TemplateDetail = envOtherOwner.byName.get('exam_policy_template')!.cls;
            const teacher = new TemplateDetail();
            teacher.user = makeActor({ uid: 10, perms: [envOtherOwner.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const err = await expectReject(() =>
                teacher.get({ domainId: 'system', eventId: eventId.toHexString(), templateId: templateId.toHexString() }),
            );
            expect(err).to.be.instanceOf(envOtherOwner.hydroErrors.ValidationError);
            expect(err.params).to.include('templateId');
        } finally {
            envOtherOwner.cleanup();
        }
    });

    it('blocks mutations on archived events and validates template publish fields, target confirmation, and preview pairing', async () => {
        const archivedEnv = await loadHandlers({ eventDoc: makeEvent({ lifecycle: 'archived' }) });
        try {
            const Target = archivedEnv.byName.get('exam_target_assignment')!.cls;
            const archivedPost = new Target();
            archivedPost.user = makeActor({ uid: 10, perms: [archivedEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            archivedPost.request.body = { action: 'preview', expectedRevision: 0 };
            const archivedErr = await expectReject(() =>
                archivedPost.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'preview', expectedRevision: 0 }),
            );
            expect(archivedErr).to.be.instanceOf(archivedEnv.hydroErrors.ValidationError);
        } finally {
            archivedEnv.cleanup();
        }

        const activeEnv = await loadHandlers({
            eventConfigDoc: {
                eventId,
                revision: 4,
                auditRef: `exam-network-config:${eventId.toHexString()}:4`,
                policy: null,
                target: null,
                createdAt: new Date('2026-08-10T10:00:00.000Z'),
                updatedAt: new Date('2026-08-10T10:00:00.000Z'),
            },
            classrooms: [
                { _id: new ObjectId(), schoolId: schoolA, name: 'Room A', layoutRevision: 1 },
                { _id: new ObjectId(), schoolId: schoolB, name: 'Room B', layoutRevision: 1 },
            ],
        });
        try {
            const TemplateDetail = activeEnv.byName.get('exam_policy_template')!.cls;
            const Target = activeEnv.byName.get('exam_target_assignment')!.cls;

            // Publish with draft-only field fails with teacher-facing ValidationError
            const badPublish = new TemplateDetail();
            badPublish.user = makeActor({ uid: 10, perms: [activeEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            badPublish.request.body = { action: 'publish', expectedRevision: 1, name: 'Sneaky' };
            const pubErr = await expectReject(() =>
                badPublish.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    templateId: templateId.toHexString(),
                    action: 'publish',
                    expectedRevision: 1,
                }),
            );
            expect(pubErr).to.be.instanceOf(activeEnv.hydroErrors.ValidationError);
            expect(pubErr.params[2]).not.to.equal('unexpected_fields');

            // Target publish without confirmationFingerprint fails before publishTargets
            const noConfirm = new Target();
            noConfirm.user = makeActor({ uid: 10, perms: [activeEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            noConfirm.request.body = { action: 'publish', expectedRevision: 1 };
            const confirmErr = await expectReject(() =>
                noConfirm.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'publish', expectedRevision: 1 }),
            );
            expect(confirmErr).to.be.instanceOf(activeEnv.hydroErrors.ValidationError);
            expect(activeEnv.calls.publishTargets).to.equal(0);

            // Target preview pairs with event config revision, and GET filters classrooms strictly to event.schoolId
            const previewHandler = new Target();
            previewHandler.user = makeActor({ uid: 10, perms: [activeEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            previewHandler.request.body = { action: 'preview', expectedRevision: 1 };
            await previewHandler.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'preview', expectedRevision: 1 });
            expect(previewHandler.response.body.configRevision).to.equal(4);

            await previewHandler.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(previewHandler.response.body.classrooms.map((c: any) => c.name)).to.deep.equal(['Room A']);
            expect(previewHandler.response.body.boundEndpoints).to.deep.equal([{ endpointId: 'ep-1', label: 'Room A / A1' }]);
        } finally {
            activeEnv.cleanup();
        }
    });
});
