import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';

const source = readFileSync(resolve(__dirname, '../src/handler/exam-event.ts'), 'utf8');
const auditSource = readFileSync(resolve(__dirname, '../src/model/exam-event-audit.ts'), 'utf8');
const requestSource = readFileSync(resolve(__dirname, '../src/model/exam-event-request.ts'), 'utf8');
const frameworkServerSource = readFileSync(resolve(__dirname, '../../../framework/framework/server.ts'), 'utf8');

describe('ExamEvent HTTP boundary invariants', () => {
    it('excludes forbidden shortcuts, runtime index creation, and hard deletes', () => {
        expect(source).not.to.include('ensureIndexes()');
        expect(source).not.to.include('/admin/vigil');
        expect(source).not.to.include('dashboardToken');
        expect(source).not.to.include('deleteOne(');
        expect(source).not.to.include("@param('operation'");
        expect(frameworkServerSource).to.include('ctx.request.body?.operation');
        expect(frameworkServerSource).not.to.include('ctx.request.body?.action');
        expect(requestSource).to.include("Object.hasOwn(body, 'contestId')");
        expect(requestSource).to.include('empty_update');
    });

    it('writes one success oplog after mutation and never fails the HTTP write because audit missed', () => {
        expect(source).to.include('runAuditedExamEventMutation(');
        expect(auditSource).not.to.include("result: 'started'");
        expect(auditSource).to.include("result: 'success'");
        expect(auditSource).to.include("result: 'failed'");
        expect(auditSource).not.to.include('matchedCount');
        expect(auditSource).not.to.include('AggregateError');
        expect(auditSource).to.include('eventAuditSnapshot');
        expect(auditSource).to.include('changedEventFields');
    });
});

const dbPath = require.resolve('../src/service/db.ts');
const previousDbCache = require.cache[dbPath];
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { __esModule: true, default: { collection: () => ({}) } },
} as NodeModule;
(global as unknown as { Hydro: { model: Record<string, unknown> } }).Hydro = { model: {} };
const auditModule = require('../src/model/exam-event-audit.ts') as typeof import('../src/model/exam-event-audit');
const eventModel = require('../src/model/exam-event.ts') as typeof import('../src/model/exam-event');
if (previousDbCache) require.cache[dbPath] = previousDbCache;
else delete require.cache[dbPath];

function event(patch: Partial<ExamEventDoc> = {}): ExamEventDoc {
    const now = new Date('2026-08-10T10:00:00.000Z');
    return {
        _id: new ObjectId('66b800000000000000000601'),
        domainId: 'system',
        schoolId: new ObjectId('66b800000000000000000602'),
        title: 'Event',
        type: 'external',
        lifecycle: 'draft',
        startAt: new Date('2026-08-10T12:00:00.000Z'),
        endAt: new Date('2026-08-10T14:00:00.000Z'),
        ownerUid: 1,
        collaboratorUids: [2],
        revision: 1,
        auditRef: 'exam-event:66b800000000000000000601:1',
        createdAt: now,
        createdBy: 1,
        updatedAt: now,
        updatedBy: 1,
        ...patch,
    };
}

describe('ExamEvent audited mutation boundary', () => {
    it('returns the committed event when the success oplog write fails', async () => {
        let mutated = false;
        const after = event({ lifecycle: 'scheduled', revision: 2, auditRef: 'exam-event:66b800000000000000000601:2' });
        const result = await auditModule.runAuditedExamEventMutation(
            { actorUid: 1, domainId: 'system' },
            'schedule',
            {
                eventId: after._id,
                expectedRevision: 1,
                observedRevision: 1,
                targetRevision: 2,
                requestedFields: ['lifecycle'],
                before: event(),
            },
            async () => {
                mutated = true;
                return after;
            },
            {
                add: async () => {
                    throw new Error('audit unavailable');
                },
            },
        );
        expect(mutated).to.equal(true);
        expect(result).to.equal(after);
    });

    it('records full canonical associations and the actual schedule/archive field change', async () => {
        const writes: Array<Record<string, unknown>> = [];
        const store = {
            add: async (data: Record<string, unknown> & { type: string }) => {
                writes.push(data);
                return new ObjectId('66b800000000000000000603');
            },
        };
        const before = event();
        const after = event({ lifecycle: 'scheduled', revision: 2, auditRef: 'exam-event:66b800000000000000000601:2' });
        await auditModule.runAuditedExamEventMutation(
            { actorUid: 1, domainId: 'system' },
            'schedule',
            {
                eventId: before._id,
                expectedRevision: 1,
                observedRevision: 1,
                targetRevision: 2,
                requestedFields: ['lifecycle'],
                before,
            },
            async () => after,
            store,
        );
        expect(writes).to.have.length(1);
        expect(writes[0]).to.include({
            type: 'exam.event.schedule',
            operator: 1,
            expectedRevision: 1,
            observedRevision: 1,
            targetRevision: 2,
            auditRef: 'exam-event:66b800000000000000000601:2',
            result: 'success',
        });
        expect(writes[0].changedFields).to.deep.equal(['lifecycle']);
        expect(writes[0].after).to.deep.include({
            schoolId: '66b800000000000000000602',
            type: 'external',
            contestId: null,
            ownerUid: 1,
            collaboratorUids: [2],
            lifecycle: 'scheduled',
        });
    });

    it('keeps stale and future CAS attempts distinguishable in the failed audit fact', async () => {
        for (const expectedRevision of [1, 4]) {
            const writes: Array<Record<string, unknown>> = [];
            const store = {
                add: async (data: Record<string, unknown> & { type: string }) => {
                    writes.push(data);
                    return new ObjectId();
                },
            };
            const before = event({ revision: 3, auditRef: 'exam-event:66b800000000000000000601:3' });
            try {
                await auditModule.runAuditedExamEventMutation(
                    { actorUid: 1, domainId: 'system' },
                    'update',
                    {
                        eventId: before._id,
                        expectedRevision,
                        observedRevision: 3,
                        targetRevision: expectedRevision + 1,
                        requestedFields: ['title'],
                        before,
                    },
                    async () => {
                        throw new eventModel.ExamEventError('revision_conflict');
                    },
                    store,
                );
                expect.fail('expected revision conflict');
            } catch (error) {
                expect(error).to.have.property('reason', 'revision_conflict');
                expect(error).not.to.be.instanceOf(AggregateError);
            }
            expect(writes).to.have.length(1);
            expect(writes[0]).to.include({
                expectedRevision,
                observedRevision: 3,
                targetRevision: expectedRevision + 1,
                auditRef: `exam-event:66b800000000000000000601:${expectedRevision + 1}`,
                result: 'failed',
            });
        }
    });

    it('rethrows the mutation error when the failed oplog write also fails', async () => {
        try {
            await auditModule.runAuditedExamEventMutation(
                { actorUid: 1, domainId: 'system' },
                'update',
                {
                    eventId: event()._id,
                    expectedRevision: 1,
                    observedRevision: 3,
                    targetRevision: 2,
                    requestedFields: ['title'],
                    before: event({ revision: 3, auditRef: 'exam-event:66b800000000000000000601:3' }),
                },
                async () => {
                    throw new eventModel.ExamEventError('revision_conflict');
                },
                {
                    add: async () => {
                        throw new Error('audit unavailable');
                    },
                },
            );
            expect.fail('expected revision conflict');
        } catch (error) {
            expect(error).to.have.property('reason', 'revision_conflict');
            expect(error).not.to.be.instanceOf(AggregateError);
        }
    });

    it('classifies malformed collaborator input as the expected ExamEvent request error', () => {
        try {
            eventModel.canonicalCollaboratorUids(1, [0]);
            expect.fail('expected invalid collaborators');
        } catch (error) {
            expect(error).to.be.instanceOf(eventModel.ExamEventError);
            expect(error).to.have.property('reason', 'invalid_collaborators');
        }
    });
});

describe('ExamEvent handler runtime auth and validation boundaries', () => {
    const schoolA = new ObjectId('66b800000000000000000611');
    const schoolB = new ObjectId('66b800000000000000000612');
    const eventId = new ObjectId('66b800000000000000000613');

    function makeActor(opts: {
        uid?: number;
        perms?: bigint[];
        privs?: number[];
        schoolIds?: ObjectId[];
    } = {}) {
        const permSet = new Set(opts.perms || []);
        const privSet = new Set(opts.privs || []);
        return {
            _id: opts.uid ?? 10,
            parentSchoolId: opts.schoolIds || [],
            hasPerm: (p: bigint) => permSet.has(p),
            hasPriv: (p: number) => privSet.has(p),
        };
    }

    async function loadExamEventHandlers(overrides: {
        getEvent?: (domainId: string, id: ObjectId) => Promise<ExamEventDoc | null>;
        createEvent?: (input: Record<string, unknown>) => Promise<ExamEventDoc>;
        updateEvent?: (input: Record<string, unknown>) => Promise<ExamEventDoc>;
        scheduleEvent?: (...args: unknown[]) => Promise<ExamEventDoc>;
        archiveEvent?: (...args: unknown[]) => Promise<ExamEventDoc>;
        schools?: Map<string, { _id: ObjectId; name: string }>;
        usersByUid?: Map<number, ReturnType<typeof makeActor>>;
        publication?: { revision: number; assignment: { assignmentId: ObjectId; revision: number; fingerprint: string } } | null;
        publishedRevision?: Record<string, unknown> | null;
        latestBatch?: () => Promise<unknown>;
        schoolChangeError?: Error | null;
    } = {}) {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const previousHydro = (global as any).Hydro;
        const framework = require('@hydrooj/framework');
        const hydroErrors = require('../src/error');
        const { PERM, PRIV } = require('../src/model/builtin');

        const schools = overrides.schools ?? new Map([
            [schoolA.toHexString(), { _id: schoolA, name: 'School A' }],
            [schoolB.toHexString(), { _id: schoolB, name: 'School B' }],
        ]);
        const calls = {
            create: 0,
            update: 0,
            boundary: 0,
            schoolChangeChecks: [] as string[],
            userLookups: [] as number[],
        };

        class StubHandler {
            domain = { _id: 'system' };
            user: any = makeActor();
            request: any = { ip: '127.0.0.1', path: '/api/admin/exam-events', headers: {}, body: {}, query: {}, params: {} };
            response: any = { body: undefined, template: undefined };
        }

        const hydroojStub = {
            ...framework,
            ...hydroErrors,
            Handler: StubHandler,
            OplogModel: { log: async () => new ObjectId() },
        };

        const studentDirStub = {
            getSchool: async (_domainId: string, id: ObjectId) => schools.get(id.toHexString()) || null,
            listSchools: async () => [...schools.values()],
            listTeacherManagedGroups: async () => [],
            listUserGroups: async () => [],
        };

        const handlerPath = require.resolve('../src/handler/exam-event.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedHandler = require.cache[handlerPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[handlerPath];
        delete require.cache[accessPath];

        (global as any).Hydro = {
            ui: {},
            lib: {},
            service: {},
            model: {
                user: {
                    getById: async (_domainId: string, uid: number) => {
                        calls.userLookups.push(uid);
                        return overrides.usersByUid?.get(uid) ?? null;
                    },
                },
                contest: {
                    get: async () => ({ owner: 999, maintainer: [] }),
                },
                oplog: {
                    add: async () => new ObjectId(),
                },
            },
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === './oplog' || request === '../model/oplog') {
                return { __esModule: true, add: async () => new ObjectId(), log: async () => new ObjectId() };
            }
            if (request === '../model/exam-event-audit') {
                return {
                    ...auditModule,
                    runAuditedExamEventMutation: (
                        ctx: any,
                        action: any,
                        meta: any,
                        mutation: any,
                        store?: any,
                    ) => auditModule.runAuditedExamEventMutation(ctx, action, meta, mutation, store ?? { add: async () => new ObjectId() }),
                };
            }
            if (request === '../service/student-directory') {
                return { __esModule: true, studentDirectory: () => studentDirStub };
            }
            if (request === '../lib/staff-school-scope') {
                return {
                    __esModule: true,
                    resolveStaffSchoolScope: async (_domainId: string, actor: { parentSchoolId?: ObjectId[] }) =>
                        actor.parentSchoolId || [],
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
                    ...eventModel,
                    examEventService: {
                        get: overrides.getEvent ?? (async () => null),
                        list: () => ({ toArray: async () => [] }),
                        create: async (input: Record<string, unknown>) => {
                            calls.create += 1;
                            if (overrides.createEvent) return overrides.createEvent(input);
                            return event({
                                _id: (input.eventId as ObjectId) || eventId,
                                schoolId: input.schoolId as ObjectId,
                                title: String(input.title),
                                ownerUid: Number(input.ownerUid),
                            });
                        },
                        update: async (input: Record<string, unknown>) => {
                            calls.update += 1;
                            if (overrides.updateEvent) return overrides.updateEvent(input);
                            const id = (input.eventId as ObjectId) || eventId;
                            const nextRevision = Number(input.expectedRevision || 1) + 1;
                            return event({
                                _id: id,
                                revision: nextRevision,
                                auditRef: `exam-event:${id.toHexString()}:${nextRevision}`,
                                title: String(input.title || 'Updated'),
                            });
                        },
                        schedule: overrides.scheduleEvent ?? (async () => event({ lifecycle: 'scheduled', revision: 2 })),
                        archive: overrides.archiveEvent ?? (async () => event({ lifecycle: 'archived', revision: 2 })),
                    },
                };
            }
            if (request === '../model/exam-network-config') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examNetworkConfigService: {
                        assertEventSchoolChangeAllowed: async () => {
                            calls.schoolChangeChecks.push('networkConfig');
                            if (overrides.schoolChangeError) throw overrides.schoolChangeError;
                        },
                    },
                };
            }
            if (request === '../model/exam-seat-plan') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatPlanService: {
                        assertEventSchoolChangeAllowed: async () => {
                            calls.schoolChangeChecks.push('seatPlan');
                            if (overrides.schoolChangeError) throw overrides.schoolChangeError;
                        },
                    },
                };
            }
            if (request === '../model/exam-seat-assignment') {
                const mod = originalLoad.call(this, request, parent, isMain);
                return {
                    ...mod,
                    examSeatAssignmentService: {
                        assertEventSchoolChangeAllowed: async () => {
                            calls.schoolChangeChecks.push('seatAssignment');
                            if (overrides.schoolChangeError) throw overrides.schoolChangeError;
                        },
                        getPublication: async () => overrides.publication ?? null,
                        getRevision: async () => overrides.publishedRevision ?? null,
                    },
                };
            }
            if (request === '../service/exam-prelogin') {
                return {
                    __esModule: true,
                    getExamPreloginService: () => ({
                        getLatestBatch: overrides.latestBatch ?? (async () => null),
                    }),
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes: Array<{ name: string; path: string; cls: any }> = [];
        let ExamPreloginError: any;
        try {
            ({ ExamPreloginError } = require('../src/model/exam-prelogin'));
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
        const cleanup = () => {
            (global as any).Hydro = previousHydro;
        };
        return { byName, routes, calls, hydroErrors, PERM, PRIV, ExamPreloginError, cleanup };
    }

    async function expectReject(fn: () => Promise<unknown>): Promise<any> {
        try {
            await fn();
        } catch (error) {
            return error;
        }
        expect.fail('expected rejection');
    }

    it('registers exact routes without POST handlers on UI pages and enforces prepare() permissions', async () => {
        const env = await loadExamEventHandlers();
        try {
            expect(env.routes.map((r) => [r.name, r.path])).to.deep.equal([
                ['exam_event_collection', '/api/admin/exam-events'],
                ['exam_event_detail', '/api/admin/exam-events/:eventId'],
                ['exam_infrastructure_page', '/admin/exam-infrastructure'],
                ['exam_infrastructure_detail_page', '/admin/exam-infrastructure/events/:eventId'],
            ]);
            expect(env.byName.get('exam_infrastructure_page')!.cls.prototype.post).to.equal(undefined);
            expect(env.byName.get('exam_infrastructure_detail_page')!.cls.prototype.post).to.equal(undefined);

            const Collection = env.byName.get('exam_event_collection')!.cls;
            const guest = new Collection();
            guest.user = makeActor({ uid: 0 });
            const guestErr = await expectReject(() => guest.prepare());
            expect(guestErr).to.be.instanceOf(env.hydroErrors.PermissionError);

            const plainUser = new Collection();
            plainUser.user = makeActor({ uid: 10, perms: [], privs: [] });
            const plainErr = await expectReject(() => plainUser.prepare());
            expect(plainErr).to.be.instanceOf(env.hydroErrors.PermissionError);

            const creator = new Collection();
            creator.user = makeActor({ uid: 11, perms: [env.PERM.PERM_CREATE_EXAM_EVENT] });
            await creator.prepare();

            const admin = new Collection();
            admin.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            await admin.prepare();
        } finally {
            env.cleanup();
        }
    });

    it('hides cross-domain and non-owned events and blocks out-of-school-scope owners on detail GET and UI page', async () => {
        const storedEvent = event({ _id: eventId, domainId: 'system', schoolId: schoolA, ownerUid: 10, collaboratorUids: [11] });
        const env = await loadExamEventHandlers({
            getEvent: async (_domainId, id) => (id.equals(eventId) ? storedEvent : null),
        });
        try {
            const Detail = env.byName.get('exam_event_detail')!.cls;
            const DetailPage = env.byName.get('exam_infrastructure_detail_page')!.cls;

            // Cross-domain event is hidden as ValidationError('eventId')
            const crossDomain = new Detail();
            crossDomain.domain = { _id: 'other-domain' };
            crossDomain.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            const crossErr = await expectReject(() => crossDomain.get({ domainId: 'other-domain', eventId: eventId.toHexString() }));
            expect(crossErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(crossErr.params).to.include('eventId');

            // Unrelated teacher cannot see or open UI detail page
            const outsider = new DetailPage();
            outsider.user = makeActor({ uid: 99, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const outsiderErr = await expectReject(() => outsider.get({ domainId: 'system', eventId: eventId.toHexString() }));
            expect(outsiderErr).to.be.instanceOf(env.hydroErrors.ValidationError);

            // Owner whose school scope no longer covers schoolA is denied with PermissionError
            const wrongSchoolOwner = new Detail();
            wrongSchoolOwner.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolB] });
            const scopeErr = await expectReject(() => wrongSchoolOwner.get({ domainId: 'system', eventId: eventId.toHexString() }));
            expect(scopeErr).to.be.instanceOf(env.hydroErrors.PermissionError);

            // Valid owner in schoolA succeeds on UI page
            const validPage = new DetailPage();
            validPage.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            await validPage.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(validPage.response.template).to.equal('admin_exam_event.html');
            expect(validPage.response.body).to.deep.equal({ eventId: eventId.toHexString() });
        } finally {
            env.cleanup();
        }
    });

    it('rejects out-of-scope school creation, malformed collaborators, and forbidden extra fields on schedule/archive', async () => {
        const storedEvent = event({ _id: eventId, domainId: 'system', schoolId: schoolA, ownerUid: 10, collaboratorUids: [] });
        const env = await loadExamEventHandlers({
            getEvent: async () => storedEvent,
        });
        try {
            const Collection = env.byName.get('exam_event_collection')!.cls;
            const Detail = env.byName.get('exam_event_detail')!.cls;

            // Teacher bound to schoolB cannot create event in schoolA
            const wrongSchool = new Collection();
            wrongSchool.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolB] });
            const schoolErr = await expectReject(() =>
                wrongSchool.post({
                    domainId: 'system',
                    schoolId: schoolA.toHexString(),
                    title: 'Midterm',
                    type: 'external',
                    startAt: '2026-08-10T12:00:00.000Z',
                    endAt: '2026-08-10T14:00:00.000Z',
                }),
            );
            expect(schoolErr).to.be.instanceOf(env.hydroErrors.PermissionError);
            expect(env.calls.create).to.equal(0);

            // Malformed collaborator UID is translated to teacher-facing ValidationError('examEvent')
            const badCollab = new Collection();
            badCollab.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            const collabErr = await expectReject(() =>
                badCollab.post({
                    domainId: 'system',
                    schoolId: schoolA.toHexString(),
                    title: 'Midterm',
                    type: 'external',
                    startAt: '2026-08-10T12:00:00.000Z',
                    endAt: '2026-08-10T14:00:00.000Z',
                    collaboratorUids: [0],
                }),
            );
            expect(collabErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(collabErr.params[0]).to.equal('考试活动');
            expect(collabErr.params[2]).not.to.equal('invalid_collaborators');

            // Archive with extra patch field fails validation
            const badArchive = new Detail();
            badArchive.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            badArchive.request.body = { action: 'archive', expectedRevision: 1, title: 'Sneaky' };
            const archiveErr = await expectReject(() =>
                badArchive.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'archive', expectedRevision: 1 }),
            );
            expect(archiveErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(archiveErr.params).to.include('action');
            expect(env.calls.boundary).to.equal(1);
        } finally {
            env.cleanup();
        }
    });

    it('runs school-change locks on school edits and skips stale-owner collaborator check only for unchanged admin edits', async () => {
        const storedEvent = event({ _id: eventId, domainId: 'system', schoolId: schoolA, ownerUid: 50, collaboratorUids: [] });
        const env = await loadExamEventHandlers({
            getEvent: async () => storedEvent,
            usersByUid: new Map(), // owner 50 no longer exists / left school
        });
        try {
            const Detail = env.byName.get('exam_event_detail')!.cls;

            // Infra admin updating title only -> skips stale owner collaborator check and succeeds
            const adminTitle = new Detail();
            adminTitle.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            adminTitle.request.body = { action: 'update', expectedRevision: 1, title: 'Renamed' };
            await adminTitle.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'update', expectedRevision: 1 });
            expect(env.calls.update).to.equal(1);
            expect(env.calls.userLookups).to.deep.equal([]);

            // Infra admin changing school -> checks all 3 school-change locks and revalidates owner/collaborators
            const adminSchool = new Detail();
            adminSchool.user = makeActor({ uid: 2, privs: [env.PRIV.PRIV_EDIT_SYSTEM] });
            adminSchool.request.body = { action: 'update', expectedRevision: 1, schoolId: schoolB.toHexString() };
            const ownerErr = await expectReject(() =>
                adminSchool.post({ domainId: 'system', eventId: eventId.toHexString(), action: 'update', expectedRevision: 1 }),
            );
            expect(env.calls.schoolChangeChecks).to.deep.equal(['networkConfig', 'seatPlan', 'seatAssignment']);
            expect(env.calls.userLookups).to.include(50);
            expect(ownerErr).to.be.instanceOf(env.hydroErrors.ValidationError);
            expect(ownerErr.params).to.include('ownerUid');
        } finally {
            env.cleanup();
        }
    });

    it('returns preparation warning on GET instead of failing when publication drifted', async () => {
        const storedEvent = event({ _id: eventId, domainId: 'system', schoolId: schoolA, ownerUid: 10, collaboratorUids: [] });
        const env = await loadExamEventHandlers({
            getEvent: async () => storedEvent,
            publication: {
                revision: 2,
                assignment: { assignmentId: new ObjectId(), revision: 3, fingerprint: 'expected-fp' },
            },
            publishedRevision: null,
        });
        try {
            const Detail = env.byName.get('exam_event_detail')!.cls;
            const detail = new Detail();
            detail.user = makeActor({ uid: 10, perms: [env.PERM.PERM_CREATE_EXAM_EVENT], schoolIds: [schoolA] });
            await detail.get({ domainId: 'system', eventId: eventId.toHexString() });
            expect(detail.response.body.preparation.publicationRevision).to.equal(2);
            expect(detail.response.body.preparation.assignment).to.equal(null);
            expect(detail.response.body.preparation.warning).to.equal('assignment_publication_reference_drift');
        } finally {
            env.cleanup();
        }
    });
});
