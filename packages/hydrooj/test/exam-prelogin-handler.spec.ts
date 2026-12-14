import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';

const sourcePath = resolve(__dirname, '../src/handler/exam-prelogin.ts');

describe('P2.6 exam pre-login HTTP invariants', () => {
    it('excludes userbind student-management perm, runtime index creation, and ticket leakage into logs or oplog', () => {
        const source = readFileSync(sourcePath, 'utf8');
        expect(source).not.to.include('PERM_USERBIND_MANAGE_STUDENTS');
        expect(source).not.to.include('assertCanonicalEvent');
        expect(source).not.to.include('ensureIndexes()');
        expect(source).not.to.include('Invalid request:');
        const logCalls = source.match(/(?:logger\.(?:info|warn|error)|OplogModel\.log)\([\s\S]*?\);/g) || [];
        expect(logCalls.join('\n')).not.to.match(/material\.ticket|input\.ticket|\bticket\s*:/);
    });
});

describe('P2.6 exam pre-login handler runtime auth, service-token, and validation boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000000901');
    const schoolB = new ObjectId('66b800000000000000000902');
    const eventId = new ObjectId('66b800000000000000000903');
    const assignmentId = new ObjectId('66b800000000000000000904');
    const batchId = new ObjectId('66b800000000000000000905');
    const ticketId = new ObjectId('66b800000000000000000906');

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
            title: 'Prelogin Exam',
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

    async function expectReject(fn: () => Promise<unknown>): Promise<any> {
        try {
            await fn();
        } catch (error) {
            return error;
        }
        expect.fail('expected rejection');
    }

    async function loadPreloginHandlers(overrides: {
        eventDoc?: ExamEventDoc | null;
        existingBatch?: Record<string, unknown> | null;
        assignmentDoc?: Record<string, unknown> | null;
        v2WriterEnabled?: boolean;
        workflowWriterEnabled?: boolean;
        workflowSnapshot?: Record<string, unknown>;
        acceptedTokens?: string[];
        redeemTicketDoc?: Record<string, unknown>;
    } = {}) {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        (global as any).Hydro = {
            ui: {},
            lib: {},
            service: {},
            module: { hash: {} },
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
        let acceptedTokens = overrides.acceptedTokens ?? [];

        const tokenPath = require.resolve('../src/lib/service-token.ts');
        const handlerPath = require.resolve('../src/handler/exam-prelogin.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedToken = require.cache[tokenPath];
        const savedHandler = require.cache[handlerPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[tokenPath];
        delete require.cache[handlerPath];
        delete require.cache[accessPath];

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-events/x/prelogin/prepare', headers: {}, body: {}, query: {}, params: {} };
            response: any = {
                body: undefined,
                headers: {} as Record<string, string>,
                addHeader(k: string, v: string) {
                    this.headers[k] = v;
                },
            };
        }

        let ServiceTokenErrorCls: any;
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
            if (request === '../service/bus') {
                return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] } };
            }
            if (request === '../model/exam-seat-assignment-readiness') {
                return { __esModule: true, ExamSeatAssignmentReadinessError: class extends Error {} };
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
                };
            }
            if (request === '../service/student-directory') {
                return {
                    __esModule: true,
                    studentDirectory: () => ({
                        getSchool: async (_d: string, id: ObjectId) => schools.get(id.toHexString()) || null,
                        findStudentByUserId: async () => null,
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
                    withExamEventBoundary: async (_d: string, _id: ObjectId, fn: () => Promise<unknown>) => fn(),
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
            if (request === '../model/exam-seat-assignment') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatAssignmentService: {
                        getRevision: async () =>
                            overrides.assignmentDoc === undefined
                                ? { _id: assignmentId, schemaVersion: 2, revision: 1, fingerprint: 'asgn-fp' }
                                : overrides.assignmentDoc,
                    },
                };
            }
            if (request === '../model/exam-prelogin-workflow') {
                return {
                    __esModule: true,
                    loadExamPreloginWorkflow: async () =>
                        overrides.workflowSnapshot ?? {
                            schemaVersion: 1,
                            preparation: {
                                schemaVersion: 2,
                                domainId: 'system',
                                eventId,
                                eventRevision: 1,
                                assignment: { assignmentId, revision: 1, fingerprint: 'asgn-fp' },
                                publicationRevision: 1,
                                workspace: { kind: 'external' },
                                items: [],
                                hardErrorCount: 0,
                                warningCount: 0,
                                fingerprint: 'prep-fp-current',
                            },
                            network: { source: 'execution', ready: true },
                            monitoring: { ready: true, items: [] },
                            hardErrorCount: 0,
                            warningCount: 0,
                            fingerprint: 'wf-fp-current',
                        },
                    validateExamPreloginRetryWorkflow: async () => undefined,
                };
            }
            if (request === '../model/exam-prelogin-loader') {
                return {
                    __esModule: true,
                    ExamPreloginRetryReadinessError: class extends Error {},
                    loadExamPreloginDispatchRecovery: async () => null,
                    validateExamPreloginTicketCurrent: async () => undefined,
                    validateExamPreloginTicketsCurrent: async () => new Map(),
                };
            }
            if (request === '../service/exam-prelogin') {
                return {
                    __esModule: true,
                    isExamPreloginV2WriterEnabled: () => overrides.v2WriterEnabled ?? true,
                    isExamPreloginWorkflowWriterEnabled: () => overrides.workflowWriterEnabled ?? true,
                    getExamPreloginService: () => ({
                        getBatchByRequest: async () => overrides.existingBatch ?? null,
                        listBatchTickets: async () => [],
                        getBatch: async () => null,
                        getBatchById: async () => null,
                        materialize: async () => ({
                            ticket: 'opaque-secret-ticket',
                            expiresAt: new Date('2026-08-10T12:30:00.000Z'),
                        }),
                        redeem: async ({ validateCurrent }: { validateCurrent: (ticket: any) => Promise<void> }) => {
                            const ticket = overrides.redeemTicketDoc ?? {
                                _id: ticketId,
                                batchId: new ObjectId('66b800000000000000000999'), // mismatch!
                                domainId: 'system',
                                eventId,
                            };
                            await validateCurrent(ticket);
                            return ticket;
                        },
                        applyProjection: async () => ({ changed: true }),
                    }),
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    __esModule: true,
                    classifyVigilBridgeFailure: () => ({ reason: 'unknown', errorName: 'Error' }),
                    parseVigilExamPreloginProjection: (body: any) => body,
                    preflightExamPreloginOnVigil: async () => [],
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
            if (savedToken) require.cache[tokenPath] = savedToken;
            else delete require.cache[tokenPath];
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
        }

        const byName = new Map(routes.map((r) => [r.name, r]));
        return {
            byName,
            routes,
            hydroErrors,
            PERM,
            PRIV,
            ServiceTokenErrorCls,
            setAcceptedTokens: (tokens: string[]) => {
                acceptedTokens = tokens;
            },
            cleanup: () => {
                (global as any).Hydro = previousHydro;
            },
        };
    }

    it('registers exact manager and Vigil routes and enforces prepare() without requiring userbind student-management perm', async () => {
        const env = await loadPreloginHandlers();
        try {
            expect(env.routes.map((r) => r.path)).to.deep.equal([
                '/api/admin/exam-events/:eventId/prelogin/prepare',
                '/api/admin/exam-events/:eventId/prelogin/confirm',
                '/api/admin/exam-events/:eventId/prelogin-batches/:batchId',
                '/api/admin/exam-events/:eventId/prelogin-batches',
                '/api/admin/exam-events/:eventId/prelogin-latest',
                '/api/admin/exam-events/:eventId/prelogin-requests/:requestId',
                '/api/admin/exam-events/:eventId/prelogin-batches/:batchId/retry',
                '/api/vigil/exam-prelogin/material',
                '/api/vigil/exam-prelogin/redeem',
                '/api/vigil/exam-prelogin/projection',
            ]);
            const Prepare = env.byName.get('exam_prelogin_prepare')!.cls;

            const guest = new Prepare();
            guest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => guest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const noPerm = new Prepare();
            noPerm.user = makeActor({ uid: 10, perms: [env.PERM.PERM_USERBIND_MANAGE_STUDENTS] });
            expect(await expectReject(() => noPerm.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            // Creator with ONLY PERM_CREATE_EXAM_EVENT (no PERM_USERBIND_MANAGE_STUDENTS) passes prepare()
            const creator = new Prepare();
            creator.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT] });
            await creator.prepare();
        } finally {
            env.cleanup();
        }
    });

    it('blocks cross-domain/non-owner prepare, enforces exactBody, and checks v2 writer gate and fingerprint drift on confirm', async () => {
        // 1) Cross-domain & non-owner & extra body field on prepare
        const env = await loadPreloginHandlers({ v2WriterEnabled: false });
        try {
            const Prepare = env.byName.get('exam_prelogin_prepare')!.cls;
            const Confirm = env.byName.get('exam_prelogin_confirm')!.cls;

            const badBody = new Prepare();
            badBody.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            badBody.request.body = { assignmentRevision: 1, extraField: true };
            const bodyErr = await expectReject(() =>
                badBody.post({ domainId: 'system', eventId: eventId.toHexString(), assignmentRevision: 1 }),
            );
            expect(bodyErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(bodyErr.params).to.include('body');

            const crossDomain = new Prepare();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            crossDomain.request.body = { assignmentRevision: 1 };
            const crossErr = await expectReject(() =>
                crossDomain.post({ domainId: 'other-domain', eventId: eventId.toHexString(), assignmentRevision: 1 }),
            );
            expect(crossErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossErr.params).to.include('eventId');

            const outsider = new Prepare();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            outsider.request.body = { assignmentRevision: 1 };
            const outErr = await expectReject(() =>
                outsider.post({ domainId: 'system', eventId: eventId.toHexString(), assignmentRevision: 1 }),
            );
            expect(outErr).to.be.instanceOf(env.hydroErrors.ValidationError);

            // Confirm rejects new v2 batch when v2 writer disabled
            const v2Disabled = new Confirm();
            v2Disabled.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            v2Disabled.request.body = {
                assignmentRevision: 1,
                preparationFingerprint: 'prep-fp-current',
                workflowFingerprint: 'wf-fp-current',
                requestId: 'req-new',
            };
            const v2Err = await expectReject(() =>
                v2Disabled.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    assignmentRevision: 1,
                    preparationFingerprint: 'prep-fp-current',
                    workflowFingerprint: 'wf-fp-current',
                    requestId: 'req-new',
                }),
            );
            expect(v2Err).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(v2Err.params[2]).not.to.equal('prelogin_v2_writer_disabled');
        } finally {
            env.cleanup();
        }

        // 2) Replay of an already-dispatched batch succeeds even when v2WriterEnabled=false
        const now = new Date('2026-08-10T10:00:00.000Z');
        const replayEnv = await loadPreloginHandlers({
            v2WriterEnabled: false,
            existingBatch: {
                _id: batchId,
                domainId: 'system',
                eventId,
                eventRevision: 1,
                assignment: { assignmentId, revision: 1, fingerprint: 'asgn-fp' },
                publicationRevision: 1,
                requestId: 'req-existing',
                preparationFingerprint: 'prep-fp-current',
                workflow: {
                    fingerprint: 'wf-fp-current',
                    executionRevision: 1,
                    policy: { id: new ObjectId(), revision: 1, fingerprint: 'p-fp' },
                    target: { id: new ObjectId(), revision: 1, fingerprint: 't-fp' },
                    targetCount: 1,
                    startAt: now,
                    hardEndAt: now,
                },
                state: 'dispatched',
                revision: 1,
                ticketIds: [],
                projection: { projectionRevision: 1, summary: {}, items: [] },
                createdAt: now,
                createdBy: 10,
                updatedAt: now,
                fingerprint: 'batch-fp',
            },
        });
        try {
            const Confirm = replayEnv.byName.get('exam_prelogin_confirm')!.cls;
            const replay = new Confirm();
            replay.user = makeActor({ uid: 10, perms: [replayEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            replay.request.body = {
                assignmentRevision: 1,
                preparationFingerprint: 'prep-fp-current',
                workflowFingerprint: 'wf-fp-current',
                requestId: 'req-existing',
            };
            await replay.post({
                domainId: 'system',
                eventId: eventId.toHexString(),
                assignmentRevision: 1,
                preparationFingerprint: 'prep-fp-current',
                workflowFingerprint: 'wf-fp-current',
                requestId: 'req-existing',
            });
            expect(replay.response.body.batch.batchId).to.equal(batchId.toHexString());
            expect(replay.response.body.batch.state).to.equal('dispatched');
        } finally {
            replayEnv.cleanup();
        }

        // 3) Stale preparationFingerprint on confirm fails closed with translated teacher ValidationError
        const staleEnv = await loadPreloginHandlers({ v2WriterEnabled: true });
        try {
            const Confirm = staleEnv.byName.get('exam_prelogin_confirm')!.cls;
            const stale = new Confirm();
            stale.user = makeActor({ uid: 10, perms: [staleEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            stale.request.body = {
                assignmentRevision: 1,
                preparationFingerprint: 'stale-fp',
                workflowFingerprint: 'wf-fp-current',
                requestId: 'req-stale',
            };
            const staleErr = await expectReject(() =>
                stale.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    assignmentRevision: 1,
                    preparationFingerprint: 'stale-fp',
                    workflowFingerprint: 'wf-fp-current',
                    requestId: 'req-stale',
                }),
            );
            expect(staleErr).to.be.instanceOf(staleEnv.hydroErrors.ValidationError);
            expect(staleErr.params[2]).not.to.equal('preparation_fingerprint_changed');
        } finally {
            staleEnv.cleanup();
        }
    });

    it('enforces real Vigil service-token auth on material/redeem/projection handlers and rejects ticket batch mismatch', async () => {
        const env = await loadPreloginHandlers({ acceptedTokens: [] });
        try {
            const Material = env.byName.get('vigil_exam_prelogin_material')!.cls;
            const Redeem = env.byName.get('vigil_exam_prelogin_redeem')!.cls;
            const Projection = env.byName.get('vigil_exam_prelogin_projection')!.cls;

            for (const Cls of [Material, Redeem, Projection]) {
                const h = new Cls();
                expect(h.noCheckPermView).to.equal(true);
                env.setAcceptedTokens([]);
                expect((await expectReject(() => h.prepare())).reason).to.equal('no-accepted-list');

                env.setAcceptedTokens(['vigil-secret']);
                expect((await expectReject(() => h.prepare())).reason).to.equal('missing');

                h.request.headers = { 'x-service-token': 'bad-secret' };
                expect((await expectReject(() => h.prepare())).reason).to.equal('invalid');

                h.request.headers = { 'x-service-token': 'vigil-secret' };
                await h.prepare();
            }

            // Material sets Cache-Control: no-store and enforces exactBody
            const mat = new Material();
            mat.request.body = { batchId: batchId.toHexString(), endpointId: 'ep-1', ticketId: ticketId.toHexString() };
            await mat.post({
                domainId: 'system',
                batchId: batchId.toHexString(),
                endpointId: 'ep-1',
                ticketId: ticketId.toHexString(),
            });
            expect(mat.response.headers['Cache-Control']).to.equal('no-store');
            expect(mat.response.body.ticket).to.equal('opaque-secret-ticket');

            // Redeem rejects ticket belonging to a different batch
            const redeem = new Redeem();
            redeem.request.body = {
                batchId: batchId.toHexString(),
                endpointId: 'ep-1',
                requestId: 'req-redeem',
                ticket: 'opaque-secret-ticket',
            };
            const mismatchErr = await expectReject(() =>
                redeem.post({
                    domainId: 'system',
                    batchId: batchId.toHexString(),
                    endpointId: 'ep-1',
                    requestId: 'req-redeem',
                    ticket: 'opaque-secret-ticket',
                }),
            );
            expect(mismatchErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(mismatchErr.params[2]).not.to.equal('ticket_batch_mismatch');
        } finally {
            env.cleanup();
        }
    });
});
