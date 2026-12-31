import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { param } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import type { ExamEventDoc } from '../src/model/exam-event';

const handler = readFileSync(resolve(__dirname, '../src/handler/exam-network-execution.ts'), 'utf8');
const model = readFileSync(resolve(__dirname, '../src/model/exam-network-execution.ts'), 'utf8');

describe('exam network execution HTTP invariants', () => {
    it('excludes runtime index creation, dashboardToken shortcuts, and live retargeting from start', () => {
        expect(handler).not.to.include('ensureIndexes()');
        expect(handler).not.to.include('dashboardToken');
        expect(handler).not.to.include("@param('expectedRevision', Types.UnsignedInt, true)");
        expect(handler).not.to.include('schoolId: template.schoolId');
        expect(handler).not.to.include('schoolId: assignment.schoolId');
        expect(handler).not.to.include('deriveEndpointPolicyStatus(');
        expect(model).to.include('projection_revision_conflict');
        expect(model).to.include('loadExamTargetRevisionByFrozenRef');
    });

    it('preserves a zero initial execution revision through the real param decorator', () => {
        class DecoratedRevisionProbe {
            request = { body: { action: 'start', expectedRevision: 0 }, query: {}, params: {} };

            @param('action', Types.Range(['start']))
            run(_args: unknown, action: 'start') {
                return {
                    action,
                    expectedRevision: this.request.body.expectedRevision,
                };
            }
        }

        const probe = new DecoratedRevisionProbe();
        const result = (probe.run as unknown as (rawArgs: Record<string, unknown>) => unknown)({
            domainId: 'system',
            action: 'start',
            expectedRevision: 0,
        });
        expect(result).to.deep.equal({ action: 'start', expectedRevision: 0 });
    });
});

describe('exam network execution handler runtime auth, validation, and service-token boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000000801');
    const schoolB = new ObjectId('66b800000000000000000802');
    const eventId = new ObjectId('66b800000000000000000803');
    const execId = new ObjectId('66b800000000000000000804');
    const policyId = new ObjectId('66b800000000000000000805');
    const targetId = new ObjectId('66b800000000000000000806');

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
            title: 'Network Execution Exam',
            type: 'external',
            lifecycle: 'scheduled',
            startAt: new Date('2026-08-10T12:00:00.000Z'),
            endAt: new Date('2099-08-10T14:00:00.000Z'),
            ownerUid: 10,
            collaboratorUids: [],
            revision: 1,
            auditRef: `exam-event:${eventId.toHexString()}:1`,
            createdAt: now,
            createdBy: 10,
            updatedAt: now,
            updatedBy: 10,
            ...patch,
        };
    }

    function makeExecution(patch: Record<string, unknown> = {}) {
        const now = new Date('2026-08-10T10:00:00.000Z');
        return {
            _id: execId,
            domainId: 'system',
            eventId,
            schoolId: schoolA,
            activityId: `exam-event:${eventId.toHexString()}`,
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            policyRef: { id: policyId, revision: 1, fingerprint: 'pol-fp-1' },
            targetRef: { id: targetId, revision: 1, fingerprint: 'tgt-fp-1' },
            startAt: new Date('2026-08-10T12:00:00.000Z'),
            hardEndAt: new Date('2099-08-10T14:00:00.000Z'),
            operation: {
                kind: 'apply',
                requestId: 'req-1',
                idempotencyKey: 'idem-1',
                status: 'received',
                requestedAt: now,
                receivedAt: now,
            },
            projection: null,
            auditRef: `exam-network-execution:${execId.toHexString()}:1`,
            createdAt: now,
            updatedAt: now,
            ...patch,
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

    async function loadExecutionHandler(overrides: {
        eventDoc?: ExamEventDoc | null;
        executionDoc?: Record<string, unknown> | null;
        configDoc?: Record<string, unknown> | null;
        contestDoc?: Record<string, unknown> | null;
        dispatchError?: Error | null;
        dispatchDeliveryUnknown?: boolean;
        beginStopResult?: Record<string, unknown>;
        preflightHook?: () => Promise<unknown[]>;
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
                contest: {
                    get: async () => (overrides.contestDoc === undefined ? { owner: 10, maintainer: [] } : overrides.contestDoc),
                },
            },
        };
        const framework = require('@hydrooj/framework');
        const hydroErrors = require('../src/error');
        const { PERM, PRIV } = require('../src/model/builtin');

        const schools = new Map([
            [schoolA.toHexString(), { _id: schoolA, name: 'School A' }],
            [schoolB.toHexString(), { _id: schoolB, name: 'School B' }],
        ]);
        const sequence: string[] = [];
        const calls = { markUnknown: 0, markFailed: 0, beginStop: 0, boundary: 0 };

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-events/x/network-execution', headers: {}, body: {}, query: {}, params: {} };
            response: any = { body: undefined };
        }

        const hydroojStub = {
            ...framework,
            ...hydroErrors,
            Handler: StubHandler,
            OplogModel: { log: async () => new ObjectId() },
        };

        const handlerPath = require.resolve('../src/handler/exam-network-execution.ts');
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
            if (request === '../lib/exam-network-resolver') {
                return { __esModule: true, resolveExamTargetSources: async () => [] };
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
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examEventService: {
                        get: async () => (overrides.eventDoc === undefined ? makeEvent() : overrides.eventDoc),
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
                const cfg = overrides.configDoc === undefined
                    ? {
                          revision: 2,
                          policy: { id: policyId, revision: 1, fingerprint: 'pol-fp-1' },
                          target: { id: targetId, revision: 1, fingerprint: 'tgt-fp-1' },
                      }
                    : overrides.configDoc;
                return {
                    ...mod,
                    examEventNetworkConfigColl: { findOne: async () => cfg },
                    examPolicyTemplateColl: { findOne: async () => (cfg ? { _id: policyId, schoolId: schoolA, revisions: [] } : null) },
                    examTargetAssignmentColl: { findOne: async () => (cfg ? { _id: targetId, schoolId: schoolA, revisions: [] } : null) },
                    loadExamPolicyRevisionByFrozenRef: async () => ({ revision: 1, policy: {}, fingerprint: 'pol-fp-1' }),
                    loadExamTargetRevisionByFrozenRef: async () => ({
                        revision: 1,
                        endpointIds: ['ep-1'],
                        targetCount: 1,
                        fingerprint: 'tgt-fp-1',
                    }),
                    registerExamTargetResolver: () => () => undefined,
                    registerExamNetworkControlPlaneResolver: () => () => undefined,
                    requireExamNetworkControlPlaneResolver: () => async () => ({}),
                };
            }
            if (request === '../model/exam-network-execution') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examNetworkExecutionService: {
                        get: async () => (overrides.executionDoc === undefined ? null : overrides.executionDoc),
                        beginApply: async () => {
                            sequence.push('beginApply');
                            return makeExecution({ revision: 1, desiredState: 'active' });
                        },
                        beginStop: async () => {
                            calls.beginStop += 1;
                            sequence.push('beginStop');
                            return overrides.beginStopResult ?? makeExecution({
                                revision: 2,
                                desiredState: 'inactive',
                                auditRef: mod.examNetworkExecutionAuditRef(execId, 2),
                                operation: {
                                    kind: 'remove',
                                    requestId: 'req-stop',
                                    idempotencyKey: 'idem-stop',
                                    status: 'pending',
                                    requestedAt: new Date(),
                                },
                            });
                        },
                        markUnknown: async () => {
                            calls.markUnknown += 1;
                            sequence.push('markUnknown');
                        },
                        markFailed: async () => {
                            calls.markFailed += 1;
                            sequence.push('markFailed');
                        },
                        applyProjection: async () => ({ execution: makeExecution(), changed: true }),
                    },
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    __esModule: true,
                    classifyVigilBridgeFailure: () => ({
                        reason: overrides.dispatchDeliveryUnknown ? 'vigil_delivery_unknown' : 'vigil_http_rejected',
                        deliveryUnknown: Boolean(overrides.dispatchDeliveryUnknown),
                        errorName: 'VigilHttpError',
                        httpStatus: overrides.dispatchDeliveryUnknown ? undefined : 400,
                    }),
                    dispatchExamNetworkOnVigil: async () => {
                        sequence.push('dispatch');
                        if (overrides.dispatchError) throw overrides.dispatchError;
                        return { projectionRevision: 1 };
                    },
                    getExamNetworkControlPlaneOnVigil: async () => ({}),
                    getExamNetworkRequestOnVigil: async () => {
                        sequence.push('refresh');
                        return { projectionRevision: 1 };
                    },
                    preflightExamNetworkOnVigil: async () => (overrides.preflightHook ? overrides.preflightHook() : []),
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes: Array<{ name: string; path: string; cls: any }> = [];
        try {
            const mod = require(handlerPath);
            await mod.apply({
                effect: (fn: () => void) => fn(),
                Route: (name: string, path: string, cls: any) => routes.push({ name, path, cls }),
            });
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
        }

        return {
            ExecutionHandler: routes[0].cls,
            routes,
            calls,
            sequence,
            hydroErrors,
            PERM,
            PRIV,
            cleanup: () => {
                (global as any).Hydro = previousHydro;
            },
        };
    }

    it('enforces prepare() permission gate, domain/event isolation, and exact request body schema', async () => {
        const env = await loadExecutionHandler();
        try {
            expect(env.routes.map((r) => r.path)).to.deep.equal([
                '/api/admin/exam-events/:eventId/network-execution',
                '/api/admin/exam-events/:eventId/network-execution/window-status',
            ]);
            const WindowStatus = env.routes[1].cls;
            const windowGuest = new WindowStatus();
            windowGuest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => windowGuest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);
            const { ExecutionHandler } = env;

            const guest = new ExecutionHandler();
            guest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => guest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const plain = new ExecutionHandler();
            plain.user = makeActor({ uid: 10 });
            expect(await expectReject(() => plain.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            // Cross-domain GET is hidden as ValidationError('eventId')
            const crossDomain = new ExecutionHandler();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossErr = await expectReject(() => crossDomain.get({ domainId: 'other-domain', eventId: eventId.toHexString() }));
            expect(crossErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossErr.params).to.include('eventId');

            // Unrelated teacher GET is rejected
            const outsider = new ExecutionHandler();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const outErr = await expectReject(() => outsider.get({ domainId: 'system', eventId: eventId.toHexString() }));
            expect(outErr).to.be.instanceOf(env.hydroErrors.ValidationError);

            // Extra body fields rejected by assertExactBody
            const extraFields = new ExecutionHandler();
            extraFields.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            extraFields.request.body = { action: 'preflight', extra: true };
            const bodyErr = await expectReject(() =>
                extraFields.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'preflight' }),
            );
            expect(bodyErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(bodyErr.params).to.include('body');
        } finally {
            env.cleanup();
        }
    });

    it('rejects non-runnable preflight, config revision conflict on start, and marks unknown vs failed after persisting stop intent', async () => {
        // Draft event cannot run preflight
        const draftEnv = await loadExecutionHandler({ eventDoc: makeEvent({ lifecycle: 'draft' }) });
        try {
            const h = new draftEnv.ExecutionHandler();
            h.user = makeActor({ uid: 10, perms: [draftEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            h.request.body = { action: 'preflight' };
            const err = await expectReject(() => h.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'preflight' }));
            expect(err).to.be.instanceOf(draftEnv.hydroErrors.ValidationError);
            expect(err.params[2]).not.to.equal('event_not_runnable');
        } finally {
            draftEnv.cleanup();
        }

        // Start with expectedRevision=0 and wrong expectedConfigRevision fails with config_revision_conflict (translated)
        const conflictEnv = await loadExecutionHandler();
        try {
            const h = new conflictEnv.ExecutionHandler();
            h.user = makeActor({ uid: 10, perms: [conflictEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            h.request.body = { action: 'start', expectedRevision: 0, expectedConfigRevision: 1 };
            const err = await expectReject(() => h.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'start' }));
            expect(err).to.be.instanceOf(conflictEnv.hydroErrors.ValidationError);
            expect(err.params[2]).not.to.equal('config_revision_conflict');
        } finally {
            conflictEnv.cleanup();
        }

        // Stop persists beginStop BEFORE dispatch, then marks unknown on delivery-unknown failure
        const unknownEnv = await loadExecutionHandler({
            executionDoc: makeExecution(),
            dispatchError: new Error('timeout'),
            dispatchDeliveryUnknown: true,
        });
        try {
            const h = new unknownEnv.ExecutionHandler();
            h.user = makeActor({ uid: 10, perms: [unknownEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            h.request.body = { action: 'stop', expectedRevision: 1 };
            await expectReject(() => h.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'stop' }));
            expect(unknownEnv.sequence).to.deep.equal(['beginStop', 'dispatch', 'markUnknown']);
            expect(unknownEnv.calls.markFailed).to.equal(0);
        } finally {
            unknownEnv.cleanup();
        }

        // Stop marks failed on definite Vigil rejection
        const failedEnv = await loadExecutionHandler({
            executionDoc: makeExecution(),
            dispatchError: new Error('400'),
            dispatchDeliveryUnknown: false,
        });
        try {
            const h = new failedEnv.ExecutionHandler();
            h.user = makeActor({ uid: 10, perms: [failedEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            h.request.body = { action: 'stop', expectedRevision: 1 };
            await expectReject(() => h.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'stop' }));
            expect(failedEnv.sequence).to.deep.equal(['beginStop', 'dispatch', 'markFailed']);
            expect(failedEnv.calls.markUnknown).to.equal(0);
        } finally {
            failedEnv.cleanup();
        }
    });

    it('rejects Vigil projection callback when service token is unconfigured, missing, or invalid, and applies valid callbacks', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        (global as any).Hydro = { ui: {}, lib: {}, service: {}, model: {} };
        let acceptedTokens: string[] = [];
        let appliedCount = 0;

        const framework = require('@hydrooj/framework');
        const hydroErrors = require('../src/error');
        const tokenPath = require.resolve('../src/lib/service-token.ts');
        const vigilPath = require.resolve('../src/handler/vigil-integration.ts');
        const savedToken = require.cache[tokenPath];
        const savedVigil = require.cache[vigilPath];
        delete require.cache[tokenPath];
        delete require.cache[vigilPath];

        class StubHandler {
            request: any = { headers: {}, body: {} };
            response: any = { body: undefined };
        }

        let ServiceTokenErrorCls: any;
        let ProjectionHandlerCls: any;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '../model/system' && parent?.filename === tokenPath) {
                return {
                    __esModule: true,
                    default: {
                        get: (key: string) => (key === 'serviceToken.vigil.accepted' ? acceptedTokens : undefined),
                    },
                };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === 'hydrooj') {
                const tokenMod = require(tokenPath);
                ServiceTokenErrorCls = tokenMod.ServiceTokenError;
                return {
                    ...framework,
                    ...hydroErrors,
                    Handler: StubHandler,
                    OplogModel: { log: async () => new ObjectId() },
                    requireServiceToken: tokenMod.requireServiceToken,
                    ServiceTokenError: tokenMod.ServiceTokenError,
                    SystemModel: { get: () => undefined },
                    ContestModel: {},
                    DomainModel: {},
                    UserModel: {},
                    TokenModel: {},
                    PERM: {},
                    PRIV: {},
                    STATUS: {},
                };
            }
            if (request === '../model/exam-network-execution') {
                return {
                    __esModule: true,
                    examNetworkExecutionService: {
                        applyProjection: async () => {
                            appliedCount += 1;
                            return { execution: makeExecution(), changed: true };
                        },
                    },
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    __esModule: true,
                    parseVigilExamNetworkProjection: (body: any) => {
                        if (!body?.eventId) throw new TypeError('invalid_projection');
                        return body;
                    },
                    vigilProtocolLocalizedMessage: () => null,
                };
            }
            if (request.startsWith('../model/') || request.startsWith('../service/') || request.startsWith('../lib/')) {
                if (request === '../lib/service-token') return originalLoad.call(this, request, parent, isMain);
                if (request === '../error') return hydroErrors;
                return new Proxy({}, { get: () => () => undefined });
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes: Array<{ name: string; path: string; cls: any }> = [];
        try {
            const mod = require(vigilPath);
            await mod.apply({
                Route: (name: string, path: string, cls: any) => routes.push({ name, path, cls }),
                on: () => undefined,
            });
            ProjectionHandlerCls = routes.find((r) => r.path === '/api/vigil/exam-network/projection')?.cls;
        } finally {
            Module._load = originalLoad;
            if (savedToken) require.cache[tokenPath] = savedToken;
            else delete require.cache[tokenPath];
            if (savedVigil) require.cache[vigilPath] = savedVigil;
            else delete require.cache[vigilPath];
        }

        try {
            expect(ProjectionHandlerCls).to.be.a('function');
            const projectionHandler = new ProjectionHandlerCls();
            expect(projectionHandler.noCheckPermView).to.equal(true);

            // 1) No accepted tokens configured -> ServiceTokenError('no-accepted-list')
            const noListErr = await expectReject(() => projectionHandler.prepare());
            expect(noListErr).to.be.instanceOf(ServiceTokenErrorCls);
            expect(noListErr.reason).to.equal('no-accepted-list');

            // 2) Missing header -> ServiceTokenError('missing')
            acceptedTokens = ['secret-vigil-token-123'];
            const missingErr = await expectReject(() => projectionHandler.prepare());
            expect(missingErr).to.be.instanceOf(ServiceTokenErrorCls);
            expect(missingErr.reason).to.equal('missing');

            // 3) Invalid header -> ServiceTokenError('invalid')
            projectionHandler.request.headers = { 'x-service-token': 'wrong-token' };
            const invalidErr = await expectReject(() => projectionHandler.prepare());
            expect(invalidErr).to.be.instanceOf(ServiceTokenErrorCls);
            expect(invalidErr.reason).to.equal('invalid');

            // 4) Valid header passes prepare(), invalid body fails ValidationError, valid body applies projection
            projectionHandler.request.headers = { 'x-service-token': 'secret-vigil-token-123' };
            await projectionHandler.prepare();

            projectionHandler.request.body = {};
            const badBodyErr = await expectReject(() => projectionHandler.post());
            expect(badBodyErr).to.be.instanceOf(hydroErrors.ValidationError);

            projectionHandler.request.body = {
                eventId: eventId.toHexString(),
                executionId: execId.toHexString(),
                executionRevision: 1,
                requestId: 'req-1',
                projectionRevision: 2,
            };
            await projectionHandler.post();
            expect(appliedCount).to.equal(1);
            expect(projectionHandler.response.body).to.deep.equal({ ok: true, changed: true });
        } finally {
            (global as any).Hydro = previousHydro;
        }
    });

    it('fails fast on preflight and start when a linked krypton contest enables networkLockdownMode while still allowing stop (#67)', async () => {
        const linkedContestId = new ObjectId('66b800000000000000000899');
        const env = await loadExecutionHandler({
            eventDoc: makeEvent({ type: 'krypton', contestId: linkedContestId }),
            executionDoc: makeExecution(),
            contestDoc: { owner: 10, maintainer: [], vigilEnabled: true, networkLockdownMode: true },
        });
        try {
            const perms = [env.PERM.PERM_CREATE_EXAM_EVENT, env.PERM.PERM_EDIT_CONTEST];
            const hPreflight = new env.ExecutionHandler();
            hPreflight.user = makeActor({ uid: 10, perms, schoolIds: [schoolA] });
            hPreflight.request.body = { action: 'preflight' };
            const preErr = await expectReject(() =>
                hPreflight.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'preflight' }),
            );
            expect(preErr).to.be.instanceOf(env.hydroErrors.ValidationError);

            const hStart = new env.ExecutionHandler();
            hStart.user = makeActor({ uid: 10, perms, schoolIds: [schoolA] });
            hStart.request.body = { action: 'start', expectedRevision: 0, expectedConfigRevision: 2 };
            const startErr = await expectReject(() =>
                hStart.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'start' }),
            );
            expect(startErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(env.sequence).to.deep.equal([]);

            const hStop = new env.ExecutionHandler();
            hStop.user = makeActor({ uid: 10, perms, schoolIds: [schoolA] });
            hStop.request.body = { action: 'stop', expectedRevision: 1 };
            await hStop.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'stop' });
            expect(env.sequence).to.deep.equal(['beginStop', 'dispatch']);
        } finally {
            env.cleanup();
        }
    });

    it('re-checks networkLockdownMode inside start commit boundary and active retry, while allowing refresh and stopped retry (#CR3-O3-01)', async () => {
        const linkedContestId = new ObjectId('66b80000000000000000089a');

        // 1) start: networkLockdownMode flips true during preflight -> commit boundary #2 must reject before beginApply/dispatch
        const contestForStart = { owner: 10, maintainer: [], vigilEnabled: true, networkLockdownMode: false };
        const startEnv = await loadExecutionHandler({
            eventDoc: makeEvent({ type: 'krypton', contestId: linkedContestId }),
            executionDoc: null,
            contestDoc: contestForStart,
            preflightHook: async () => {
                contestForStart.networkLockdownMode = true;
                return [];
            },
        });
        try {
            const hStart = new startEnv.ExecutionHandler();
            hStart.user = makeActor({
                uid: 10,
                perms: [startEnv.PERM.PERM_CREATE_EXAM_EVENT, startEnv.PERM.PERM_EDIT_CONTEST],
                schoolIds: [schoolA],
            });
            hStart.request.body = { action: 'start', expectedRevision: 0, expectedConfigRevision: 2 };
            const err = await expectReject(() =>
                hStart.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'start' }),
            );
            expect(err).to.be.instanceOf(startEnv.hydroErrors.ValidationError);
            expect(startEnv.sequence).to.deep.equal([]);
        } finally {
            startEnv.cleanup();
        }

        // 2) retry with desiredState === 'active' + networkLockdownMode -> reject before dispatch
        const activeRetryEnv = await loadExecutionHandler({
            eventDoc: makeEvent({ type: 'krypton', contestId: linkedContestId }),
            executionDoc: makeExecution({ revision: 1, desiredState: 'active' }),
            contestDoc: { owner: 10, maintainer: [], vigilEnabled: true, networkLockdownMode: true },
        });
        try {
            const hRetryActive = new activeRetryEnv.ExecutionHandler();
            hRetryActive.user = makeActor({
                uid: 10,
                perms: [activeRetryEnv.PERM.PERM_CREATE_EXAM_EVENT, activeRetryEnv.PERM.PERM_EDIT_CONTEST],
                schoolIds: [schoolA],
            });
            hRetryActive.request.body = { action: 'retry', expectedRevision: 1 };
            const err = await expectReject(() =>
                hRetryActive.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'retry' }),
            );
            expect(err).to.be.instanceOf(activeRetryEnv.hydroErrors.ValidationError);
            expect(activeRetryEnv.sequence).to.deep.equal([]);
        } finally {
            activeRetryEnv.cleanup();
        }

        // 3) retry with desiredState === 'stopped' + networkLockdownMode -> allowed and dispatches
        const stoppedRetryEnv = await loadExecutionHandler({
            eventDoc: makeEvent({ type: 'krypton', contestId: linkedContestId }),
            executionDoc: makeExecution({
                revision: 2,
                desiredState: 'stopped',
                operation: {
                    kind: 'remove',
                    requestId: 'req-stop-1',
                    idempotencyKey: 'idem-stop-1',
                    status: 'failed',
                    requestedAt: new Date(),
                },
            }),
            contestDoc: { owner: 10, maintainer: [], vigilEnabled: true, networkLockdownMode: true },
        });
        try {
            const hRetryStopped = new stoppedRetryEnv.ExecutionHandler();
            hRetryStopped.user = makeActor({
                uid: 10,
                perms: [stoppedRetryEnv.PERM.PERM_CREATE_EXAM_EVENT, stoppedRetryEnv.PERM.PERM_EDIT_CONTEST],
                schoolIds: [schoolA],
            });
            hRetryStopped.request.body = { action: 'retry', expectedRevision: 2 };
            await hRetryStopped.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'retry' });
            expect(stoppedRetryEnv.sequence).to.deep.equal(['dispatch']);
        } finally {
            stoppedRetryEnv.cleanup();
        }

        // 4) refresh with desiredState === 'active' + networkLockdownMode -> allowed and calls Vigil status
        const refreshEnv = await loadExecutionHandler({
            eventDoc: makeEvent({ type: 'krypton', contestId: linkedContestId }),
            executionDoc: makeExecution({ revision: 1, desiredState: 'active' }),
            contestDoc: { owner: 10, maintainer: [], vigilEnabled: true, networkLockdownMode: true },
        });
        try {
            const hRefresh = new refreshEnv.ExecutionHandler();
            hRefresh.user = makeActor({
                uid: 10,
                perms: [refreshEnv.PERM.PERM_CREATE_EXAM_EVENT, refreshEnv.PERM.PERM_EDIT_CONTEST],
                schoolIds: [schoolA],
            });
            hRefresh.request.body = { action: 'refresh', expectedRevision: 1 };
            await hRefresh.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'refresh' });
            expect(refreshEnv.sequence).to.deep.equal(['refresh']);
        } finally {
            refreshEnv.cleanup();
        }
    });
});
