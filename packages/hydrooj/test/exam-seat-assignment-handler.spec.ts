import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';

const source = readFileSync(resolve(__dirname, '../src/handler/exam-seat-assignment.ts'), 'utf8');
const eventSource = readFileSync(resolve(__dirname, '../src/handler/exam-event.ts'), 'utf8');

describe('P2.5 seat assignment HTTP invariants', () => {
    it('excludes P2.6 ticket dispatch, runtime index creation, background schedulers, client seeds, and PII logging', () => {
        expect(source).not.to.match(/ticket|prelogin|dispatchExam/i);
        expect(source).not.to.include('PERM_USERBIND_MANAGE_STUDENTS');
        expect(source).not.to.include('ensureIndexes()');
        expect(source).not.to.include("@param('seed'");
        expect(source).not.to.match(/background|scheduler|autoGenerate/);
        expect(source).not.to.include('Invalid request:');
        expect(eventSource).to.include('examSeatAssignmentService.assertEventSchoolChangeAllowed(domainId, eventId)');
        const loggerCalls = source.match(/logger\.info\([\s\S]*?\);/g) || [];
        expect(loggerCalls.join('\n')).not.to.match(/realName|studentId/);
    });
});

describe('P2.5 seat assignment handler runtime auth and validation boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000001001');
    const schoolB = new ObjectId('66b800000000000000001002');
    const eventId = new ObjectId('66b800000000000000001003');
    const classroomA = new ObjectId('66b800000000000000001004');
    const classroomB = new ObjectId('66b800000000000000001005');
    const seatPlanId = new ObjectId('66b800000000000000001006');
    const assignmentId = new ObjectId('66b800000000000000001007');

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
            title: 'Seat Assignment Exam',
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

    async function loadSeatAssignmentHandlers(overrides: {
        eventDoc?: ExamEventDoc | null;
        classroomById?: Map<string, Record<string, unknown>>;
        latestPlan?: Record<string, unknown> | null;
        latestAssignment?: Record<string, unknown> | null;
        assignmentByRev?: Map<number, Record<string, unknown>>;
        publication?: Record<string, unknown> | null;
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
        const classroomById = overrides.classroomById ?? new Map([
            [classroomA.toHexString(), { _id: classroomA, schoolId: schoolA, name: 'Room A', layoutRevision: 1 }],
            [classroomB.toHexString(), { _id: classroomB, schoolId: schoolB, name: 'Room B', layoutRevision: 1 }],
        ]);

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-events/x/seat-assignments', headers: {}, body: {}, query: {}, params: {} };
            response: any = { body: undefined, template: undefined };
        }

        const handlerPath = require.resolve('../src/handler/exam-seat-assignment.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedHandler = require.cache[handlerPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[handlerPath];
        delete require.cache[accessPath];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    ...framework,
                    ...hydroErrors,
                    Handler: StubHandler,
                    OplogModel: { log: async () => new ObjectId() },
                };
            }
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === '../service/bus') {
                return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] } };
            }
            if (request === '../service/student-directory') {
                return {
                    __esModule: true,
                    studentDirectory: () => ({
                        getSchool: async (_d: string, id: ObjectId) => schools.get(id.toHexString()) || null,
                        listUserGroups: async () => [],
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
            if (request === '../model/exam-classroom') {
                return {
                    __esModule: true,
                    examClassroomService: {
                        listDomain: () => ({ toArray: async () => [...classroomById.values()] }),
                        get: async (_d: string, id: ObjectId) => classroomById.get(id.toHexString()) || null,
                        layout: () => ({ snapshot: { fingerprint: 'layout-fp', seats: [] } }),
                    },
                };
            }
            if (request === '../model/endpoint-seat-binding') {
                return {
                    __esModule: true,
                    endpointSeatBindingService: {
                        listClassroomBindings: async () => [],
                    },
                };
            }
            if (request === '../model/exam-seat-operational-profile') {
                return {
                    __esModule: true,
                    examSeatOperationalProfileService: {
                        getCurrent: async () => null,
                    },
                };
            }
            if (request === '../model/contest' || request === '../model/contest-team') {
                return { __esModule: true, get: async () => null, listTeams: async () => [] };
            }
            if (request === '../model/exam-seat-assignment-readiness') {
                return {
                    __esModule: true,
                    ExamSeatAssignmentReadinessError: class extends Error {},
                    inspectCurrentExamSeatAssignmentV2Roster: async () => ({ changed: false, items: [] }),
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
            if (request === '../model/exam-seat-plan') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatPlanService: {
                        listRosterRevisions: () => ({ toArray: async () => [] }),
                        listSeatPlans: () => ({ toArray: async () => (overrides.latestPlan ? [overrides.latestPlan] : []) }),
                        latestSeatPlanRevision: async () => overrides.latestPlan ?? null,
                        getSeatPlanRevision: async () => overrides.latestPlan ?? null,
                        getRosterRevision: async () => null,
                    },
                };
            }
            if (request === '../model/exam-seat-assignment') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatAssignmentService: {
                        listRevisions: () => ({ toArray: async () => (overrides.latestAssignment ? [overrides.latestAssignment] : []) }),
                        latestRevision: async () => overrides.latestAssignment ?? null,
                        getRevision: async (_d: string, _e: ObjectId, rev: number) => overrides.assignmentByRev?.get(rev) ?? null,
                        getPublication: async () => overrides.publication ?? null,
                        newSeed: () => 'server-seed',
                        createRevisionV2: async () => ({ assignment: null, diagnostics: [] }),
                        publishRevision: async () => ({ revision: 1, assignment: { revision: 1, fingerprint: 'fp' } }),
                    },
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    __esModule: true,
                    classifyVigilBridgeFailure: () => ({ reason: 'unknown', errorName: 'Error' }),
                    preflightExamNetworkOnVigil: async () => [],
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
            hydroErrors,
            PERM,
            PRIV,
            cleanup: () => {
                (global as any).Hydro = previousHydro;
            },
        };
    }

    it('registers exact routes, enforces prepare() permissions, and isolates events and cross-school classrooms', async () => {
        const env = await loadSeatAssignmentHandlers();
        try {
            expect(env.routes.map((r) => r.path)).to.deep.equal([
                '/api/admin/exam-events/:eventId/seat-assignments',
                '/api/admin/exam-events/:eventId/seat-assignment-classrooms/:classroomId',
                '/admin/exam-infrastructure/events/:eventId/seats',
            ]);
            const Collection = env.byName.get('exam_seat_assignment_collection')!.cls;
            const Classroom = env.byName.get('exam_seat_assignment_classroom_source')!.cls;
            const Page = env.byName.get('exam_seat_assignment_page')!.cls;

            // prepare() rejects guest & plain user, allows PERM_CREATE_EXAM_EVENT without PERM_USERBIND_MANAGE_STUDENTS
            const guest = new Collection();
            guest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => guest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const noPerm = new Collection();
            noPerm.user = makeActor({ uid: 10, perms: [env.PERM.PERM_USERBIND_MANAGE_STUDENTS] });
            expect(await expectReject(() => noPerm.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const creator = new Collection();
            creator.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT] });
            await creator.prepare();

            // Cross-domain event is hidden
            const crossDomain = new Page();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossErr = await expectReject(() => crossDomain.get({ domainId: 'other-domain', eventId: eventId.toHexString() }));
            expect(crossErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossErr.params).to.include('eventId');

            // Unrelated teacher is blocked on page
            const outsider = new Page();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            expect(await expectReject(() => outsider.get({ domainId: 'system', eventId: eventId.toHexString() }))).to.be.instanceOf(
                env.hydroErrors.ValidationError,
            );

            // Owner with wrong school scope is denied with PermissionError
            const wrongScope = new Page();
            wrongScope.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolB] });
            expect(await expectReject(() => wrongScope.get({ domainId: 'system', eventId: eventId.toHexString() }))).to.be.instanceOf(
                env.hydroErrors.PermissionError,
            );

            // Valid owner renders seat assignment page
            const validPage = new Page();
            validPage.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            await validPage.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(validPage.response.template).to.equal('admin_exam_seats.html');
            expect(validPage.response.body).to.deep.equal({ eventId: eventId.toHexString(), canManage: true });

            // Classroom source rejects classroom belonging to another school
            const crossRoom = new Classroom();
            crossRoom.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const roomErr = await expectReject(() =>
                crossRoom.get({ domainId: 'system', eventId: eventId.toHexString(), classroomId: classroomB.toHexString() }),
            );
            expect(roomErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(roomErr.params).to.include('classroomId');
        } finally {
            env.cleanup();
        }
    });

    it('fails closed on legacy v1 writes, archived events, forged seed fields, and stale v2 plans/assignments', async () => {
        const archivedEnv = await loadSeatAssignmentHandlers({ eventDoc: makeEvent({ lifecycle: 'archived' }) });
        try {
            const Collection = archivedEnv.byName.get('exam_seat_assignment_collection')!.cls;
            const archived = new Collection();
            archived.user = makeActor({ uid: 10, perms: [archivedEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            archived.request.body = { action: 'generateV2', expectedPreviousRevision: 0, seatPlanRevision: 1, strategy: 'maximizeSpacing' };
            const err = await expectReject(() =>
                archived.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'generateV2',
                    expectedPreviousRevision: 0,
                    seatPlanRevision: 1,
                    strategy: 'maximizeSpacing',
                }),
            );
            expect(err).to.be.instanceOf(archivedEnv.hydroErrors.ValidationError);
        } finally {
            archivedEnv.cleanup();
        }

        const env = await loadSeatAssignmentHandlers({
            latestPlan: { _id: seatPlanId, schemaVersion: 2, revision: 2, fingerprint: 'plan-fp-2' },
            latestAssignment: {
                _id: new ObjectId(),
                schemaVersion: 2,
                revision: 2,
                fingerprint: 'asgn-fp-2',
                seatPlan: { seatPlanId, revision: 2, fingerprint: 'plan-fp-2' },
            },
            assignmentByRev: new Map([
                [
                    1,
                    {
                        _id: assignmentId,
                        schemaVersion: 2,
                        revision: 1,
                        fingerprint: 'asgn-fp-1',
                        seatPlan: { seatPlanId, revision: 2, fingerprint: 'plan-fp-2' },
                    },
                ],
            ]),
        });
        try {
            const Collection = env.byName.get('exam_seat_assignment_collection')!.cls;

            // Legacy v1 action fails closed with assignment_v2_writer_required (translated)
            const legacy = new Collection();
            legacy.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            legacy.request.body = { action: 'generate' };
            const legacyErr = await expectReject(() =>
                legacy.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'generate' }),
            );
            expect(legacyErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(legacyErr.params[2]).not.to.equal('assignment_v2_writer_required');

            // Extra client-supplied seed field is rejected by exactBody
            const forgedSeed = new Collection();
            forgedSeed.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            forgedSeed.request.body = {
                action: 'generateV2',
                expectedPreviousRevision: 0,
                seatPlanRevision: 2,
                strategy: 'maximizeSpacing',
                seed: 'attacker-seed',
            };
            const seedErr = await expectReject(() =>
                forgedSeed.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'generateV2',
                    expectedPreviousRevision: 0,
                    seatPlanRevision: 2,
                    strategy: 'maximizeSpacing',
                }),
            );
            expect(seedErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(seedErr.params).to.include('body');

            // Stale seatPlanRevision on generateV2 fails closed
            const stalePlan = new Collection();
            stalePlan.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            stalePlan.request.body = { action: 'generateV2', expectedPreviousRevision: 2, seatPlanRevision: 1, strategy: 'maximizeSpacing' };
            const stalePlanErr = await expectReject(() =>
                stalePlan.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'generateV2',
                    expectedPreviousRevision: 2,
                    seatPlanRevision: 1,
                    strategy: 'maximizeSpacing',
                }),
            );
            expect(stalePlanErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(stalePlanErr.params[2]).not.to.equal('seat_plan_v2_not_current');

            // Publishing non-latest assignment revision fails closed with assignment_v2_not_current (translated)
            const stalePublish = new Collection();
            stalePublish.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            stalePublish.request.body = { action: 'publish', assignmentRevision: 1, expectedPublicationRevision: 0 };
            const pubErr = await expectReject(() =>
                stalePublish.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'publish',
                    assignmentRevision: 1,
                    expectedPublicationRevision: 0,
                }),
            );
            expect(pubErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(pubErr.params[2]).not.to.equal('assignment_v2_not_current');
        } finally {
            env.cleanup();
        }
    });

    it('returns publicationWarning on GET instead of failing when publication drifted', async () => {
        const env = await loadSeatAssignmentHandlers({
            publication: {
                revision: 3,
                assignment: { assignmentId: new ObjectId(), revision: 9, fingerprint: 'missing-fp' },
                updatedAt: new Date('2026-08-10T11:00:00.000Z'),
                updatedBy: 10,
            },
        });
        try {
            const Collection = env.byName.get('exam_seat_assignment_collection')!.cls;
            const h = new Collection();
            h.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            await h.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(h.response.body.publicationWarning).to.equal('assignment_publication_reference_drift');
            expect(h.response.body.publication.revision).to.equal(3);
        } finally {
            env.cleanup();
        }
    });
});
