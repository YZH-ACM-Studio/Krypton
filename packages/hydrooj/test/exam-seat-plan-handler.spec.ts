import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';

const source = readFileSync(resolve(__dirname, '../src/handler/exam-seat-plan.ts'), 'utf8');
const eventSource = readFileSync(resolve(__dirname, '../src/handler/exam-event.ts'), 'utf8');

describe('P2.4 roster and seat-plan HTTP invariants', () => {
    it('excludes allocation algorithms, runtime index creation, background timers, and student PII in operational logs', () => {
        expect(source).not.to.include('admin_exam_seats.html');
        expect(source).not.to.match(/shuffle|random|assignment/i);
        expect(source).not.to.include('setInterval');
        expect(source).not.to.include('ensureIndexes()');
        expect(source).not.to.include('Invalid request:');
        expect(eventSource).to.include('examSeatPlanService.assertEventSchoolChangeAllowed(domainId, eventId)');
        expect(eventSource).to.include('examNetworkConfigService.assertEventSchoolChangeAllowed(domainId, eventId)');
        const loggerCalls = source.match(/logger\.info\([\s\S]*?\);/g) || [];
        expect(loggerCalls.join('\n')).not.to.match(/realName|studentId|boundUserId/);
    });
});

describe('P2.4 roster and seat-plan handler runtime auth and validation boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000001101');
    const schoolB = new ObjectId('66b800000000000000001102');
    const eventId = new ObjectId('66b800000000000000001103');
    const classroomA = new ObjectId('66b800000000000000001104');
    const classroomB = new ObjectId('66b800000000000000001105');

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
            title: 'Seat Plan Exam',
            type: 'external',
            lifecycle: 'draft',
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

    async function loadSeatPlanHandlers(overrides: {
        eventDoc?: ExamEventDoc | null;
        contestAudienceState?: string;
        classroomById?: Map<string, Record<string, unknown>>;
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
        const calls = { createRoster: 0, createPlanV2: 0 };

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-events/x/seat-plans', headers: {}, body: {}, query: {}, params: {} };
            response: any = { body: undefined };
        }

        const handlerPath = require.resolve('../src/handler/exam-seat-plan.ts');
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
                        get: async (_d: string, id: ObjectId) => classroomById.get(id.toHexString()) || null,
                        layout: () => ({ snapshot: { fingerprint: 'layout-fp', seats: [{ sourceSeatId: 's1' }] } }),
                    },
                };
            }
            if (request === '../model/exam-seat-operational-profile') {
                return {
                    __esModule: true,
                    examSeatOperationalProfileService: {
                        getCurrent: async () => ({
                            schoolId: schoolA,
                            revision: 1,
                            layoutRevision: 1,
                            layoutFingerprint: 'layout-fp',
                            fingerprint: 'prof-fp',
                        }),
                        getRevision: async () => null,
                    },
                };
            }
            if (request === '../model/exam-roster-resolver') {
                return {
                    __esModule: true,
                    assertExamContestAudienceRosterCurrent: async () => undefined,
                    getExamContestAudienceState: async () => overrides.contestAudienceState ?? 'fixed',
                    resolveExamRosterForEvent: async () => ({ entries: [] }),
                };
            }
            if (request === '../model/exam-seat-plan') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatPlanService: {
                        listRosterRevisions: () => ({ toArray: async () => [] }),
                        listSeatPlans: () => ({ toArray: async () => [] }),
                        getRosterRevision: async () => null,
                        createRosterRevision: async () => {
                            calls.createRoster += 1;
                            throw new Error('should not reach createRosterRevision');
                        },
                        createSeatPlanV2: async () => {
                            calls.createPlanV2 += 1;
                            throw new Error('should not reach createSeatPlanV2');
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

        return {
            SeatPlanHandler: routes[0].cls,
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

    it('registers exact route, enforces prepare(), isolates domains/owners, and keeps archived GET readable while rejecting writes', async () => {
        const env = await loadSeatPlanHandlers({ eventDoc: makeEvent({ lifecycle: 'archived' }) });
        try {
            expect(env.routes.map((r) => r.path)).to.deep.equal(['/api/admin/exam-events/:eventId/seat-plans']);
            const { SeatPlanHandler } = env;

            const guest = new SeatPlanHandler();
            guest.user = makeActor({ uid: 0 });
            expect(await expectReject(() => guest.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            const plain = new SeatPlanHandler();
            plain.user = makeActor({ uid: 10 });
            expect(await expectReject(() => plain.prepare())).to.be.instanceOf(env.hydroErrors.PermissionError);

            // Cross-domain GET is hidden
            const crossDomain = new SeatPlanHandler();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossErr = await expectReject(() => crossDomain.get({ domainId: 'other-domain', eventId: eventId.toHexString() }));
            expect(crossErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossErr.params).to.include('eventId');

            // Unrelated teacher GET is hidden
            const outsider = new SeatPlanHandler();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            expect(await expectReject(() => outsider.get({ domainId: 'system', eventId: eventId.toHexString() }))).to.be.instanceOf(
                env.hydroErrors.ValidationError,
            );

            // Archived event GET succeeds for valid owner
            const archivedGet = new SeatPlanHandler();
            archivedGet.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            await archivedGet.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(archivedGet.response.body.event.lifecycle).to.equal('archived');

            // Archived event POST rejects before writing
            const archivedPost = new SeatPlanHandler();
            archivedPost.user = makeActor({
                uid: 10,
                perms: [env.PERM.PERM_CREATE_EXAM_EVENT, env.PERM.PERM_USERBIND_MANAGE_STUDENTS],
                schoolIds: [schoolA],
            });
            archivedPost.request.body = { action: 'createRoster', sourceKind: 'userbindSchool', groupIds: [] };
            const archErr = await expectReject(() =>
                archivedPost.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'createRoster',
                    sourceKind: 'userbindSchool',
                    groupIds: [],
                }),
            );
            expect(archErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(env.calls.createRoster).to.equal(0);
        } finally {
            env.cleanup();
        }
    });

    it('requires PERM_USERBIND_MANAGE_STUDENTS for roster writes, blocks legacy v1 plans, and rejects cross-school or duplicate classrooms', async () => {
        const env = await loadSeatPlanHandlers();
        try {
            const { SeatPlanHandler } = env;

            // Teacher without PERM_USERBIND_MANAGE_STUDENTS cannot createRoster
            const noRosterPerm = new SeatPlanHandler();
            noRosterPerm.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            noRosterPerm.request.body = { action: 'createRoster', sourceKind: 'userbindSchool', groupIds: [] };
            const permErr = await expectReject(() =>
                noRosterPerm.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'createRoster',
                    sourceKind: 'userbindSchool',
                    groupIds: [],
                }),
            );
            expect(permErr).to.be.instanceOf(env.hydroErrors.PermissionError);

            // Legacy v1 createSeatPlan fails closed
            const legacyV1 = new SeatPlanHandler();
            legacyV1.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            legacyV1.request.body = { action: 'createSeatPlan' };
            const v1Err = await expectReject(() =>
                legacyV1.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'createSeatPlan' }),
            );
            expect(v1Err).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(v1Err.params[2]).not.to.equal('seat_plan_v2_writer_required');

            // Duplicate classroomIds rejected
            const dupRooms = new SeatPlanHandler();
            dupRooms.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            dupRooms.request.body = {
                action: 'createSeatPlanV2',
                classroomIds: [classroomA.toHexString(), classroomA.toHexString()],
                expectedPreviousRevision: 0,
                rosterRevision: 0,
            };
            const dupErr = await expectReject(() =>
                dupRooms.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'createSeatPlanV2',
                    classroomIds: [classroomA.toHexString(), classroomA.toHexString()],
                    expectedPreviousRevision: 0,
                    rosterRevision: 0,
                }),
            );
            expect(dupErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(dupErr.params).to.include('classroomIds');

            // Cross-school classroom rejected with translated ValidationError
            const crossSchool = new SeatPlanHandler();
            crossSchool.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            crossSchool.request.body = {
                action: 'createSeatPlanV2',
                classroomIds: [classroomB.toHexString()],
                expectedPreviousRevision: 0,
                rosterRevision: 0,
            };
            const schoolErr = await expectReject(() =>
                crossSchool.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'createSeatPlanV2',
                    classroomIds: [classroomB.toHexString()],
                    expectedPreviousRevision: 0,
                    rosterRevision: 0,
                }),
            );
            expect(schoolErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(schoolErr.params[2]).not.to.equal('classroom_school_mismatch');
            expect(env.calls.createPlanV2).to.equal(0);
        } finally {
            env.cleanup();
        }

        // Krypton event with unfixed contest audience rejects createSeatPlanV2
        const kryptonEnv = await loadSeatPlanHandlers({
            eventDoc: makeEvent({ type: 'krypton' }),
            contestAudienceState: 'open',
        });
        try {
            const h = new kryptonEnv.SeatPlanHandler();
            h.user = makeActor({ uid: 10, perms: [kryptonEnv.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            h.request.body = {
                action: 'createSeatPlanV2',
                classroomIds: [classroomA.toHexString()],
                expectedPreviousRevision: 0,
                rosterRevision: 0,
            };
            const err = await expectReject(() =>
                h.post({
                    domainId: 'system',
                    eventId: eventId.toHexString(),
                    action: 'createSeatPlanV2',
                    classroomIds: [classroomA.toHexString()],
                    expectedPreviousRevision: 0,
                    rosterRevision: 0,
                }),
            );
            expect(err).to.be.instanceOf(kryptonEnv.hydroErrors.ValidationError);
            expect(err.params[2]).not.to.equal('contest_audience_not_fixed');
        } finally {
            kryptonEnv.cleanup();
        }
    });
});
