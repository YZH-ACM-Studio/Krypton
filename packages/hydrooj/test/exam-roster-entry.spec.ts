import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    createDraftConfig,
    NO_NETWORK_WAIT,
    PERM,
    PRIV,
    type SetConfig,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import * as teachCollaborator from '../src/model/teach-collaborator';
import { ContestNotFoundError, PermissionError, ValidationError } from '../src/error';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import {
    withStudentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';
import type { ExamEventDoc } from '../src/model/exam-event';
import type { ExamSeatAssignmentPublicationDoc, ExamSeatAssignmentRevisionDoc } from '../src/model/exam-seat-assignment';
import type { ExamRosterRevisionDoc } from '../src/model/exam-seat-plan';
import type { ExamClassroomDoc } from '../src/lib/classsignin-classroom-migration';
import type { RoundDoc } from '../src/model/set-round';
import type { ParticipantControlView } from '../src/model/exam-control';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

const TYPE_CONTEST = 30;
const DOMAIN = 'room2-domain';
const SCHOOL_ID = new ObjectId('66c200000000000000000010');
const OWNER_UID = 10;
const COLLAB_UID = 20;
const ADMIN_UID = 3;

const T0 = new Date('2026-12-28T09:00:00.000Z');
const atMin = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

interface TestActor {
    _id: number;
    uname: string;
    group: string[];
    hasPerm: (...perms: bigint[]) => boolean;
    hasPriv: (...privs: number[]) => boolean;
    own: (doc: { owner: number; maintainer?: number[] }, exact?: boolean) => boolean;
}

function makeActor(uid: number, perms: readonly bigint[] = [], privs: readonly number[] = [PRIV.PRIV_USER_PROFILE]): TestActor {
    const permSet = new Set<bigint>(perms);
    const privSet = new Set<number>(privs);
    return {
        _id: uid,
        uname: `u${uid}`,
        group: [],
        hasPerm: (...wanted) => wanted.some((perm) => permSet.has(perm)),
        hasPriv: (...wanted) => wanted.some((priv) => privSet.has(priv)),
        own: (doc, exact) => (exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer || []).includes(uid)),
    };
}

// ── Shared in-memory stores for exam-roster & entry-gate tests ──

const contests = new Map<string, Record<string, unknown>>();
const statuses: Array<Record<string, unknown>> = [];
const unames = new Map<number, string>();
const controlsByKey = new Map<string, ParticipantControlView>();
const roundsByTid = new Map<string, RoundDoc[]>();
const recordedEntries: Array<{ domainId: string; tid: string; uid: number; at: Date }> = [];
const collabGrants = new Map<string, { capabilities: TeachCollaboratorCapability[]; active: boolean }>();
let directory = new InMemoryStudentDirectory();

const controlKey = (domainId: string, tid: ObjectId, uid: number) => `${domainId}:${tid.toHexString()}:${uid}`;
const collabKey = (domainId: string, tid: ObjectId, uid: number) => `${domainId}:${tid.toHexString()}:${uid}`;

function setControl(domainId: string, tid: ObjectId, uid: number, patch: Partial<ParticipantControlView>) {
    const current = controlsByKey.get(controlKey(domainId, tid, uid)) ?? {
        firstEnteredAt: null,
        paused: false,
        pausedAt: null,
        pausedBy: null,
        controlVersion: 0,
        networkWait: { ...NO_NETWORK_WAIT },
        roundFeedbackFacts: {},
    };
    controlsByKey.set(controlKey(domainId, tid, uid), { ...current, ...patch });
}

function addContest(doc: Record<string, unknown>) {
    const id = doc.docId as ObjectId;
    contests.set(`${String(doc.domainId)}:${id.toHexString()}`, doc);
}

function addStatus(row: Record<string, unknown>) {
    statuses.push({ docType: TYPE_CONTEST, ...row });
}

function makeStudent(uid: number, studentId: string, realName: string, groupIds: ObjectId[] = []): StudentDirectoryStudent {
    unames.set(uid, `stu_${uid}`);
    return studentRecord({
        domainId: DOMAIN,
        schoolId: SCHOOL_ID,
        studentId,
        realName,
        groupIds,
        boundUserId: uid,
        boundAt: atMin(-120),
    });
}

function makeGroup(id: ObjectId, name: string): StudentDirectoryGroup {
    return { _id: id, domainId: DOMAIN, schoolId: SCHOOL_ID, name };
}

function makeEvent(eventId: ObjectId, contestId: ObjectId, overrides: Partial<ExamEventDoc> = {}): ExamEventDoc {
    return {
        _id: eventId,
        domainId: DOMAIN,
        schoolId: SCHOOL_ID,
        title: '期末上机考试',
        type: 'krypton',
        contestId,
        lifecycle: 'scheduled',
        startAt: atMin(0),
        endAt: atMin(120),
        ownerUid: OWNER_UID,
        collaboratorUids: [],
        revision: 1,
        auditRef: `exam-event:${eventId.toHexString()}:1`,
        createdAt: atMin(-60),
        createdBy: OWNER_UID,
        updatedAt: atMin(-30),
        updatedBy: OWNER_UID,
        ...overrides,
    };
}

function makeV2PublishedPlan(input: {
    eventId: ObjectId;
    classroomId: ObjectId;
    classroomName: string;
    entries: Array<{ uid: number; studentId: string; realName: string; sourceSeatId: string; seatLabel: string }>;
}) {
    const assignmentId = new ObjectId();
    const seatPlanId = new ObjectId();
    const rosterId = new ObjectId();
    const publication: ExamSeatAssignmentPublicationDoc = {
        _id: new ObjectId(),
        domainId: DOMAIN,
        eventId: input.eventId,
        revision: 2,
        assignment: { assignmentId, revision: 3, fingerprint: 'fp-v2-pub' },
        auditRef: `pub:${input.eventId.toHexString()}:2`,
        fingerprint: 'pub-fp',
        updatedAt: atMin(-10),
        updatedBy: OWNER_UID,
    };
    const assignment = {
        _id: assignmentId,
        schemaVersion: 2 as const,
        domainId: DOMAIN,
        eventId: input.eventId,
        eventRevision: 1,
        schoolId: SCHOOL_ID,
        revision: 3,
        auditRef: `assign:${input.eventId.toHexString()}:3`,
        seatPlan: { seatPlanId, revision: 1, fingerprint: 'sp-fp' },
        roster: { rosterId, revision: 1, fingerprint: 'r-fp' },
        classrooms: [{
            classroomId: input.classroomId,
            layoutRevision: 1,
            layoutFingerprint: 'l-fp',
            profileRevision: 1,
            profileFingerprint: 'p-fp',
            candidateSeatIds: input.entries.map((entry) => entry.sourceSeatId),
        }],
        participants: input.entries.map((entry) => ({
            studentRecordId: new ObjectId(),
            boundUserId: entry.uid,
            studentId: entry.studentId,
            realName: entry.realName,
            teamId: null,
            teamRole: null,
        })),
        seatFacts: input.entries.map((entry, idx) => ({
            classroomId: input.classroomId,
            sourceSeatId: entry.sourceSeatId,
            label: entry.seatLabel,
            x: idx,
            y: 0,
            rotation: 0,
            status: 'active' as const,
            facing: 'north' as const,
            usable: true,
            bindingId: null,
            bindingRevision: null,
            endpointId: null,
            online: true,
        })),
        constraints: { strategy: 'anti_cheat' as const, lockedAssignments: [], manualAssignments: [] },
        seed: 'a'.repeat(64),
        algorithmVersion: 'v2' as const,
        assignments: input.entries.map((entry) => ({
            boundUserId: entry.uid,
            seat: { classroomId: input.classroomId, sourceSeatId: entry.sourceSeatId },
        })),
        explanation: {
            classrooms: [],
            highRiskEdges: [],
            mediumRiskEdges: [],
            splitTeamIds: [],
            skippedSeats: [],
            offlineSeats: [],
            unsetFacingSeats: [],
        },
        previousRevision: null,
        fingerprint: 'fp-v2-pub',
        createdAt: atMin(-15),
        createdBy: OWNER_UID,
    } as unknown as ExamSeatAssignmentRevisionDoc;
    const classroom = {
        _id: input.classroomId,
        domainId: DOMAIN,
        schoolId: SCHOOL_ID,
        name: input.classroomName,
        status: 'active',
        revision: 1,
        layoutRevision: 1,
        layoutRevisions: [{
            revision: 1,
            snapshot: {
                seats: input.entries.map((entry) => ({
                    sourceSeatId: entry.sourceSeatId,
                    label: entry.seatLabel,
                })),
            },
        }],
    } as unknown as ExamClassroomDoc;
    return { publication, assignment, classroom };
}

function makeV1PublishedPlan(input: {
    eventId: ObjectId;
    classroomId: ObjectId;
    classroomName: string;
    entries: Array<{ uid: number; studentId: string; realName: string; sourceSeatId: string; seatLabel: string }>;
}) {
    const assignmentId = new ObjectId();
    const publication: ExamSeatAssignmentPublicationDoc = {
        _id: new ObjectId(),
        domainId: DOMAIN,
        eventId: input.eventId,
        revision: 1,
        assignment: { assignmentId, revision: 1, fingerprint: 'fp-v1-pub' },
        auditRef: `pub:${input.eventId.toHexString()}:1`,
        fingerprint: 'pub-fp-v1',
        updatedAt: atMin(-10),
        updatedBy: OWNER_UID,
    };
    const assignment = {
        _id: assignmentId,
        domainId: DOMAIN,
        eventId: input.eventId,
        eventRevision: 1,
        schoolId: SCHOOL_ID,
        revision: 1,
        auditRef: `assign:${input.eventId.toHexString()}:1`,
        seatPlan: { seatPlanId: new ObjectId(), revision: 1, fingerprint: 'sp-v1' },
        roster: { rosterId: new ObjectId(), revision: 1, fingerprint: 'r-v1' },
        classroomId: input.classroomId,
        layoutRevision: 1,
        layoutFingerprint: 'l-v1',
        candidateSeatIds: input.entries.map((entry) => entry.sourceSeatId),
        eligibleSeatIds: input.entries.map((entry) => entry.sourceSeatId),
        constraints: { mode: 'random', lockedAssignments: [], manualAssignments: [] },
        seed: 'b'.repeat(64),
        algorithmVersion: 'v1',
        assignments: input.entries.map((entry) => ({
            boundUserId: entry.uid,
            sourceSeatId: entry.sourceSeatId,
        })),
        diagnostics: [],
        previousRevision: null,
        fingerprint: 'fp-v1-pub',
        createdAt: atMin(-15),
        createdBy: OWNER_UID,
    } as unknown as ExamSeatAssignmentRevisionDoc;
    const roster = {
        _id: assignment.roster.rosterId,
        domainId: DOMAIN,
        eventId: input.eventId,
        schoolId: SCHOOL_ID,
        revision: 1,
        entries: input.entries.map((entry) => ({
            studentRecordId: new ObjectId(),
            schoolId: SCHOOL_ID,
            studentId: entry.studentId,
            realName: entry.realName,
            boundUserId: entry.uid,
            sourceGroupIds: [],
        })),
        exclusions: [],
    } as unknown as ExamRosterRevisionDoc;
    const classroom = {
        _id: input.classroomId,
        domainId: DOMAIN,
        schoolId: SCHOOL_ID,
        name: input.classroomName,
        status: 'active',
        revision: 1,
        layoutRevision: 1,
        layoutRevisions: [{
            revision: 1,
            snapshot: {
                seats: input.entries.map((entry) => ({
                    sourceSeatId: entry.sourceSeatId,
                    label: entry.seatLabel,
                })),
            },
        }],
    } as unknown as ExamClassroomDoc;
    return { publication, assignment, roster, classroom };
}

// ── Module stubs for isolated unit testing of resolver, roster loader, and paper/homework entry gates ──

const hydroHost = global as unknown as { Hydro?: { model: Record<string, unknown>; ui?: Record<string, unknown> } };
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {}, ui: {} };
if (!hydroHost.Hydro.ui) hydroHost.Hydro.ui = {};
const hydroModel = hydroHost.Hydro.model;

const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];
function installStub(relativePath: string, exports: Record<string, unknown>): void {
    const resolved = requireFromTest.resolve(relativePath);
    const previous = requireFromTest.cache[resolved];
    replaced.push({ resolved, previous });
    requireFromTest.cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports,
        children: [],
        paths: [],
    } as NodeModule;
}

function makeCursor<T>(rows: T[]) {
    return {
        project() { return this; },
        sort() { return this; },
        limit() { return this; },
        async count() { return rows.length; },
        async toArray() { return [...rows]; },
    };
}

const contestStub = {
    RULES: { acm: {}, oi: {}, ioi: {}, exam: {}, homework: { hidden: true } } as Record<string, { hidden?: boolean }>,
    async get(domainId: string, id: ObjectId) {
        const doc = contests.get(`${domainId}:${id.toHexString()}`);
        if (!doc) throw new ContestNotFoundError(domainId, id);
        return doc;
    },
    async getStatus(domainId: string, docId: ObjectId, uid: number) {
        return statuses.find((row) => row.domainId === domainId && (row.docId as ObjectId).equals(docId) && row.uid === uid) ?? null;
    },
    async attend(domainId: string, docId: ObjectId, uid: number) {
        const existing = statuses.find((row) => row.domainId === domainId && (row.docId as ObjectId).equals(docId) && row.uid === uid);
        if (existing) {
            existing.attend = 1;
            return existing;
        }
        const created = { docType: TYPE_CONTEST, domainId, docId, uid, attend: 1 };
        statuses.push(created);
        return created;
    },
    getMultiStatus(domainId: string, query: Record<string, unknown>) {
        const filtered = statuses.filter((row) => {
            if (row.domainId !== domainId) return false;
            if (query.docId instanceof ObjectId && (!(row.docId instanceof ObjectId) || !row.docId.equals(query.docId))) return false;
            if (typeof query.uid === 'number' && row.uid !== query.uid) return false;
            if (query.attend !== undefined && row.attend !== query.attend) return false;
            return true;
        });
        return makeCursor(filtered);
    },
    isNotStarted(tdoc: { beginAt?: Date }) {
        return tdoc.beginAt instanceof Date && Date.now() < tdoc.beginAt.getTime();
    },
    isDone(tdoc: { endAt?: Date }) {
        return tdoc.endAt instanceof Date && Date.now() >= tdoc.endAt.getTime();
    },
    isOngoing(tdoc: { beginAt?: Date; endAt?: Date }) {
        const now = Date.now();
        return tdoc.beginAt instanceof Date && tdoc.endAt instanceof Date
            && now >= tdoc.beginAt.getTime() && now < tdoc.endAt.getTime();
    },
    isClientRequired(tdoc: { entryMode?: string }) {
        return tdoc.entryMode === 'client_required';
    },
    isClientFinished(tsdoc: { clientFinishedAt?: Date } | null | undefined) {
        return tsdoc?.clientFinishedAt instanceof Date;
    },
    requirePublishedForStudent() { return undefined; },
    getParticipationMode(tdoc: { participationMode?: string }) {
        return tdoc.participationMode === 'team' ? 'team' : 'individual';
    },
    usesAcmScoring(tdoc: { rule?: string }) {
        return tdoc.rule === 'acm';
    },
    async canShowScoreboardForUser() { return false; },
    async canShowSelfRecordForUser() { return false; },
    async getMultiClarification() { return []; },
    async setStatus() { return undefined; },
};

const documentStub = {
    TYPE_CONTEST,
    TYPE_TRAINING: 40,
    async get(domainId: string, docType: number, id: ObjectId) {
        if (docType === TYPE_CONTEST) return contestStub.get(domainId, id);
        return null;
    },
    getMultiStatus(domainId: string, docType: number, query: Record<string, unknown>) {
        if (docType !== TYPE_CONTEST) return makeCursor([]);
        return contestStub.getMultiStatus(domainId, query);
    },
    async setStatusIfCondition() { return null; },
};

const userStub = {
    defaultUser: { uname: 'unknown' },
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) out[uid] = { _id: uid, uname: unames.get(uid) ?? `u${uid}` };
        return out;
    },
};

const examControlStub = {
    async listParticipantControls(domainId: string, tid: ObjectId, uids?: readonly number[]) {
        const result = new Map<number, ParticipantControlView>();
        const prefix = `${domainId}:${tid.toHexString()}:`;
        for (const [key, value] of controlsByKey.entries()) {
            if (!key.startsWith(prefix)) continue;
            const uid = Number(key.slice(prefix.length));
            if (uids && !uids.includes(uid)) continue;
            result.set(uid, { ...value, networkWait: { ...value.networkWait } });
        }
        return result;
    },
    async recordExamParticipantEntry(domainId: string, tid: ObjectId, uid: number, now = new Date()) {
        recordedEntries.push({ domainId, tid: tid.toHexString(), uid, at: now });
        const key = controlKey(domainId, tid, uid);
        const existing = controlsByKey.get(key);
        if (existing?.firstEnteredAt instanceof Date) {
            return { entered: true as const, firstEnteredAt: new Date(existing.firstEnteredAt.getTime()), newlyRecorded: false };
        }
        const next: ParticipantControlView = existing
            ? { ...existing, firstEnteredAt: new Date(now.getTime()) }
            : {
                firstEnteredAt: new Date(now.getTime()),
                paused: false,
                pausedAt: null,
                pausedBy: null,
                controlVersion: 0,
                networkWait: { ...NO_NETWORK_WAIT },
                roundFeedbackFacts: {},
            };
        controlsByKey.set(key, next);
        return { entered: true as const, firstEnteredAt: new Date(now.getTime()), newlyRecorded: true };
    },
    computeEffectiveNetworkWait(control: any) {
        return control?.networkWait ?? { ...NO_NETWORK_WAIT };
    },
    async hasActiveExtendedRoundForUser() {
        return false;
    },
    async assertParticipantCanOpenRound(domainId: string, tid: ObjectId, uid: number) {
        const ctrl = controlsByKey.get(controlKey(domainId, tid, uid));
        if (ctrl?.paused) {
            const err = new ValidationError('examControl', null, '当前已被教师暂停作答，暂停期间不可编辑、保存、提交、自测或主动交卷。' as never);
            throw err;
        }
        return ctrl ?? {
            firstEnteredAt: null,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 0,
            networkWait: { ...NO_NETWORK_WAIT },
            roundFeedbackFacts: {},
        };
    },
};

installStub('../src/service/db.ts', {
    __esModule: true,
    default: {
        collection: () => ({
            createIndex: async () => undefined,
            find: () => makeCursor([]),
            findOne: async () => null,
            findOneAndUpdate: async () => null,
            insertOne: async () => ({ acknowledged: true }),
            updateOne: async () => ({ matchedCount: 0 }),
            deleteMany: async () => ({ deletedCount: 0 }),
        }),
    },
});
installStub('../src/model/contest.ts', { ...contestStub, __esModule: true, default: contestStub });
installStub('../src/model/document.ts', { ...documentStub, __esModule: true, default: documentStub });
installStub('../src/model/user.ts', { ...userStub, __esModule: true, default: userStub });
installStub('../src/model/training.ts', {
    __esModule: true,
    async get() { return null; },
    default: { async get() { return null; } },
});
installStub('../src/model/exam-control.ts', { ...examControlStub, __esModule: true });

Object.assign(hydroModel, {
    contest: contestStub,
    document: documentStub,
    user: userStub,
});

const resolverModule = requireFromTest('../src/model/exam-roster-resolver.ts') as typeof import('../src/model/exam-roster-resolver') & {
    resolvePublishedExamSeatRosterForContest?: (
        domainId: string,
        contestId: ObjectId,
        deps?: unknown,
    ) => Promise<Record<string, unknown>>;
};

const participantsModule = requireFromTest('../src/lib/teach-participants.ts') as typeof import('../src/lib/teach-participants') & {
    loadTeachExamRoster?: (
        domainId: string,
        actor: TestActor,
        type: unknown,
        id: ObjectId,
        query?: Record<string, unknown>,
        deps?: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
};

after(() => {
    teachCollaborator.setTeachCollaboratorCollectionForTest(null);
    for (const item of replaced) {
        if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
        else delete requireFromTest.cache[item.resolved];
    }
});

beforeEach(() => {
    contests.clear();
    statuses.length = 0;
    unames.clear();
    controlsByKey.clear();
    roundsByTid.clear();
    recordedEntries.length = 0;
    collabGrants.clear();
    directory = new InMemoryStudentDirectory();
    teachCollaborator.setTeachCollaboratorCollectionForTest({
        async findOne(filter: Record<string, unknown>) {
            const docId = filter.docId instanceof ObjectId ? filter.docId : null;
            const uid = typeof filter.uid === 'number' ? filter.uid : -1;
            const domainId = String(filter.domainId ?? '');
            if (!docId || uid <= 0) return null;
            const grant = collabGrants.get(collabKey(domainId, docId, uid));
            if (!grant || !grant.active) return null;
            return {
                _id: new ObjectId(),
                domainId,
                docType: TYPE_CONTEST,
                docId,
                uid,
                active: true,
                preset: 'custom',
                capabilities: [...grant.capabilities],
                syncProblemVerify: false,
                source: 'direct',
                revision: 1,
                grantedBy: OWNER_UID,
                grantedAt: atMin(-30),
                updatedBy: OWNER_UID,
                updatedAt: atMin(-30),
            };
        },
    } as never);
});

describe('ROOM.2 published seat-plan resolver (Q26 / A42-A43 / X08)', () => {
    it('reads V2 published seat assignment with classroom and seat labels while ignoring archived events', async () => {
        expect(typeof resolverModule.resolvePublishedExamSeatRosterForContest).to.equal('function');
        const tid = new ObjectId();
        const eventId = new ObjectId();
        const archivedEventId = new ObjectId();
        const classroomId = new ObjectId();
        const plan = makeV2PublishedPlan({
            eventId,
            classroomId,
            classroomName: '东区机房 301',
            entries: [
                { uid: 101, studentId: '2026001', realName: '甲同学', sourceSeatId: 's-1', seatLabel: 'A01' },
                { uid: 102, studentId: '2026002', realName: '乙同学', sourceSeatId: 's-2', seatLabel: 'A02' },
            ],
        });
        const events = [
            makeEvent(archivedEventId, tid, { lifecycle: 'archived' }),
            makeEvent(eventId, tid),
        ];
        const result = await resolverModule.resolvePublishedExamSeatRosterForContest!(DOMAIN, tid, {
            listEvents: async () => events,
            getPublication: async (_d: string, eid: ObjectId) => (eid.equals(eventId) ? plan.publication : null),
            getAssignmentRevision: async () => plan.assignment,
            getRosterRevision: async () => null,
            getClassroom: async () => plan.classroom,
        });
        expect(result.status).to.equal('published');
        expect(result.eventId).to.equal(eventId.toHexString());
        const entries = result.entries as Array<Record<string, unknown>>;
        expect(entries.map((entry) => entry.uid)).to.deep.equal([101, 102]);
        expect(entries[0]).to.deep.include({
            uid: 101,
            classroomName: '东区机房 301',
            seatLabel: 'A01',
        });
    });

    it('reads V1 published seat assignment and resolves classroom seat label', async () => {
        const tid = new ObjectId();
        const eventId = new ObjectId();
        const classroomId = new ObjectId();
        const plan = makeV1PublishedPlan({
            eventId,
            classroomId,
            classroomName: '实验楼 202',
            entries: [{ uid: 201, studentId: '2026201', realName: '旧版考生', sourceSeatId: 'seat-9', seatLabel: 'B09' }],
        });
        const result = await resolverModule.resolvePublishedExamSeatRosterForContest!(DOMAIN, tid, {
            listEvents: async () => [makeEvent(eventId, tid)],
            getPublication: async () => plan.publication,
            getAssignmentRevision: async () => plan.assignment,
            getRosterRevision: async () => plan.roster,
            getClassroom: async () => plan.classroom,
            readClassroomSeatLabel: () => 'B09',
        });
        expect(result.status).to.equal('published');
        if (result.status !== 'published') throw new Error('expected published roster');
        const entries = result.entries as unknown as Array<Record<string, unknown>>;
        expect(entries).to.have.lengthOf(1);
        expect(entries[0]).to.deep.include({ uid: 201, classroomName: '实验楼 202', seatLabel: 'B09' });
    });

    it('treats an empty published seat assignment as published (not missing) and ignores unpublished drafts', async () => {
        const tid = new ObjectId();
        const eventId = new ObjectId();
        const classroomId = new ObjectId();
        const emptyPlan = makeV2PublishedPlan({
            eventId,
            classroomId,
            classroomName: '空考场',
            entries: [],
        });
        const emptyResult = await resolverModule.resolvePublishedExamSeatRosterForContest!(DOMAIN, tid, {
            listEvents: async () => [makeEvent(eventId, tid)],
            getPublication: async () => emptyPlan.publication,
            getAssignmentRevision: async () => emptyPlan.assignment,
            getRosterRevision: async () => null,
            getClassroom: async () => emptyPlan.classroom,
        });
        expect(emptyResult.status).to.equal('published');
        expect(emptyResult.entries).to.deep.equal([]);

        const draftOnlyResult = await resolverModule.resolvePublishedExamSeatRosterForContest!(DOMAIN, tid, {
            listEvents: async () => [makeEvent(eventId, tid)],
            getPublication: async () => null,
            getAssignmentRevision: async () => emptyPlan.assignment,
            getRosterRevision: async () => null,
            getClassroom: async () => emptyPlan.classroom,
        });
        expect(draftOnlyResult.status).to.equal('none');
    });

    it('fails closed when multiple non-archived linked exam events cannot be uniquely determined', async () => {
        const tid = new ObjectId();
        const event1 = new ObjectId();
        const event2 = new ObjectId();
        const classroomId = new ObjectId();
        const plan1 = makeV2PublishedPlan({
            eventId: event1,
            classroomId,
            classroomName: '机房一',
            entries: [{ uid: 301, studentId: '2026301', realName: '考生一', sourceSeatId: 's1', seatLabel: 'A01' }],
        });
        const result = await resolverModule.resolvePublishedExamSeatRosterForContest!(DOMAIN, tid, {
            listEvents: async () => [makeEvent(event1, tid), makeEvent(event2, tid)],
            getPublication: async (_d: string, eid: ObjectId) => (eid.equals(event1) ? plan1.publication : null),
            getAssignmentRevision: async () => plan1.assignment,
            getRosterRevision: async () => null,
            getClassroom: async () => plan1.classroom,
        });
        expect(result.status).to.equal('ambiguous_events');
        expect(result.warning).to.equal('multiple_linked_exam_events');
    });
});

describe('ROOM.2 loadTeachExamRoster: 3-tier priority, dedup, entry facts, Q24 trimming, and cross-contest isolation (A38-A39, A42-A49, X08)', () => {
    it('A42: prefers published seat plan over assigned groups, excludes unseated un-entered group member, and appends out-of-list entered student deduplicated by UID', async () => {
        expect(typeof participantsModule.loadTeachExamRoster).to.equal('function');
        const tid = new ObjectId();
        const group1 = new ObjectId();
        const classroomId = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '期中机考',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
            setConfig: config,
        });
        // Group has 甲(101), 乙(102), 丙(103); seat plan only has 甲(101) and 乙(102); out-of-list 丁(104) entered!
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '软件一班')],
            students: [
                makeStudent(101, '2026001', '甲', [group1]),
                makeStudent(102, '2026002', '乙', [group1]),
                makeStudent(103, '2026003', '丙', [group1]),
                makeStudent(104, '2026004', '丁', []),
            ],
        });
        // 甲 entered & re-entered (idempotent); 丁 entered and switched machines (still 1 UID)
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 101, atMin(-5));
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 101, atMin(1));
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 104, atMin(2));
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 104, atMin(10));

        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            owner,
            'exam',
            tid,
            {},
            {
                now: atMin(15),
                resolvePublishedSeatRoster: async () => ({
                    status: 'published',
                    eventId: new ObjectId().toHexString(),
                    eventTitle: '期中机考活动',
                    assignmentId: new ObjectId().toHexString(),
                    assignmentRevision: 1,
                    publicationRevision: 1,
                    warnings: [],
                    entries: [
                        {
                            uid: 101,
                            studentRecordId: null,
                            studentId: '2026001',
                            realName: '甲',
                            classroomId: classroomId.toHexString(),
                            classroomName: '东区 101',
                            sourceSeatId: 's1',
                            seatLabel: '01',
                        },
                        {
                            uid: 102,
                            studentRecordId: null,
                            studentId: '2026002',
                            realName: '乙',
                            classroomId: classroomId.toHexString(),
                            classroomName: '东区 101',
                            sourceSeatId: 's2',
                            seatLabel: '02',
                        },
                    ],
                }),
                listRounds: async () => [],
            },
        ));

        expect(payload.rosterSource).to.equal('seat_plan');
        expect(payload.totalCount).to.equal(3);
        expect(payload.enteredCount).to.equal(2);
        const items = payload.items as Array<Record<string, unknown>>;
        expect(items.map((item) => item.uid)).to.deep.equal([101, 102, 104]);
        expect(items.find((item) => item.uid === 103)).to.equal(undefined);
        expect(items.find((item) => item.uid === 101)).to.deep.include({
            entered: true,
            inExpectedRoster: true,
            stage: 'entered_not_started',
            firstEnteredAt: atMin(-5).toISOString(),
        });
        expect(items.find((item) => item.uid === 102)).to.deep.include({
            entered: false,
            inExpectedRoster: true,
            stage: 'not_entered',
            firstEnteredAt: null,
        });
        expect(items.find((item) => item.uid === 104)).to.deep.include({
            entered: true,
            inExpectedRoster: false,
            stage: 'entered_not_started',
            seat: null,
        });
    });

    it('X08: empty published seat plan does NOT fall back to participant groups', async () => {
        const tid = new ObjectId();
        const group1 = new ObjectId();
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '空排座考场',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '一班')],
            students: [makeStudent(101, '2026001', '未排座学生', [group1])],
        });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            owner,
            'exam',
            tid,
            {},
            {
                now: atMin(5),
                resolvePublishedSeatRoster: async () => ({
                    status: 'published',
                    eventId: new ObjectId().toHexString(),
                    eventTitle: '空排座活动',
                    assignmentId: new ObjectId().toHexString(),
                    assignmentRevision: 1,
                    publicationRevision: 1,
                    warnings: [],
                    entries: [],
                }),
                listRounds: async () => [],
            },
        ));
        expect(payload.rosterSource).to.equal('seat_plan');
        expect(payload.totalCount).to.equal(0);
        expect(payload.enteredCount).to.equal(0);
        expect(payload.items).to.deep.equal([]);
    });

    it('A43: falls back to assigned groups when only unpublished draft exists and deduplicates overlapping group members', async () => {
        const tid = new ObjectId();
        const group1 = new ObjectId();
        const group2 = new ObjectId();
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '多组去重考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1, group2],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '一组'), makeGroup(group2, '二组')],
            students: [
                makeStudent(101, '2026001', '甲', [group1]),
                makeStudent(102, '2026002', '乙', [group1, group2]),
                makeStudent(103, '2026003', '丙', [group2]),
            ],
        });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            owner,
            'exam',
            tid,
            {},
            {
                now: atMin(5),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listRounds: async () => [],
            },
        ));
        expect(payload.rosterSource).to.equal('groups');
        expect(payload.totalCount).to.equal(3);
        expect(payload.enteredCount).to.equal(0);
        const items = payload.items as Array<Record<string, unknown>>;
        expect(items.map((item) => item.uid)).to.deep.equal([101, 102, 103]);
    });

    it('A44 & A45 & A46: school-only / open / invite-code lists only actually-entered students; attend-only never counts as entered; legacy round without firstEnteredAt never fabricates entry time', async () => {
        const tid = new ObjectId();
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '开放机考',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'schools',
            participantSchoolIds: [SCHOOL_ID],
            _code: 'INVITE2026',
        });
        directory = new InMemoryStudentDirectory({
            groups: [],
            students: [
                makeStudent(201, '2026201', '仅报名甲', []),
                makeStudent(202, '2026202', '入场未开卷乙', []),
                makeStudent(203, '2026203', '旧卷已开卷丙', []),
                makeStudent(204, '2026204', '全校未入场丁', []),
            ],
        });
        // 201 only attended (registration or teacher manual add) -> MUST NOT appear in entered_only roster!
        addStatus({ domainId: DOMAIN, docId: tid, uid: 201, attend: 1 });
        // 202 entered waiting room (not started)
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 202, atMin(3));
        // 203 has legacy started exam status WITHOUT firstEnteredAt -> proves entered/answering, firstEnteredAt MUST stay null!
        addStatus({ domainId: DOMAIN, docId: tid, uid: 203, attend: 1, startAt: atMin(5) });

        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            owner,
            'exam',
            tid,
            {},
            {
                now: atMin(10),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listRounds: async () => [],
            },
        ));
        expect(payload.rosterSource).to.equal('entered_only');
        expect(payload.totalCount).to.equal(2);
        expect(payload.enteredCount).to.equal(2);
        const items = payload.items as Array<Record<string, unknown>>;
        expect(items.map((item) => item.uid)).to.deep.equal([202, 203]);
        expect(items.find((item) => item.uid === 201)).to.equal(undefined);
        expect(items.find((item) => item.uid === 204)).to.equal(undefined);
        expect(items.find((item) => item.uid === 202)).to.deep.include({
            entered: true,
            stage: 'entered_not_started',
            firstEnteredAt: atMin(3).toISOString(),
        });
        expect(items.find((item) => item.uid === 203)).to.deep.include({
            entered: true,
            stage: 'answering',
            firstEnteredAt: null,
        });
        // Read path MUST NOT backfill firstEnteredAt in controlsByKey!
        expect(controlsByKey.get(controlKey(DOMAIN, tid, 203))).to.equal(undefined);
    });

    it('A47 & Q28: pre-entry pause stays orthogonal when student transitions from not_entered to entered_not_started and blocks opening a round', async () => {
        const tid = new ObjectId();
        const group1 = new ObjectId();
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '候考暂停场次',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '一班')],
            students: [makeStudent(301, '2026301', '提前暂停考生', [group1])],
        });
        // Paused BEFORE entry
        setControl(DOMAIN, tid, 301, { paused: true, pausedAt: atMin(-10), pausedBy: OWNER_UID, controlVersion: 1 });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);

        const beforeEntry = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN, owner, 'exam', tid, {}, { now: atMin(-5), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
        ));
        expect(beforeEntry.enteredCount).to.equal(0);
        expect(beforeEntry.pausedCount).to.equal(1);
        expect((beforeEntry.items as Array<Record<string, unknown>>)[0]).to.deep.include({
            uid: 301,
            entered: false,
            stage: 'not_entered',
            paused: true,
            controlVersion: 1,
        });

        // Student enters waiting room while paused
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 301, atMin(-2));

        const afterEntry = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN, owner, 'exam', tid, {}, { now: atMin(1), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
        ));
        expect(afterEntry.enteredCount).to.equal(1);
        expect(afterEntry.pausedCount).to.equal(1);
        expect((afterEntry.items as Array<Record<string, unknown>>)[0]).to.deep.include({
            uid: 301,
            entered: true,
            stage: 'entered_not_started',
            paused: true,
            controlVersion: 1,
            firstEnteredAt: atMin(-2).toISOString(),
        });

        // Attempting to open round while paused is still blocked
        let blocked: unknown = null;
        try {
            await examControlStub.assertParticipantCanOpenRound(DOMAIN, tid, 301);
        } catch (error) {
            blocked = error;
        }
        expect(blocked).to.be.instanceOf(ValidationError);
    });

    it('A38 & A39: manage_exam_answers-only collaborator receives Q24 fields only (zero scores/code/settings), supports filtering/pagination, and is denied cross-contest', async () => {
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        const group1 = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        addContest({
            domainId: DOMAIN,
            docId: tidA,
            owner: OWNER_UID,
            maintainer: [COLLAB_UID],
            rule: 'exam',
            title: '甲场考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
            setConfig: config,
        });
        addContest({
            domainId: DOMAIN,
            docId: tidB,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '乙场考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
            setConfig: config,
        });
        collabGrants.set(collabKey(DOMAIN, tidA, COLLAB_UID), {
            active: true,
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '计科一班')],
            students: [
                makeStudent(401, '2026401', '张三', [group1]),
                makeStudent(402, '2026402', '李四', [group1]),
            ],
        });
        await examControlStub.recordExamParticipantEntry(DOMAIN, tidA, 401, atMin(1));
        setControl(DOMAIN, tidA, 402, { paused: true, pausedAt: atMin(2), pausedBy: COLLAB_UID, controlVersion: 1 });
        const round401 = {
            _id: new ObjectId(),
            domainId: DOMAIN,
            tid: tidA,
            participantKey: 'u:401',
            roundNo: 1,
            state: 'open' as const,
            startedAt: atMin(2),
            closedAt: null,
            baseDeadlineAt: atMin(62),
            effectiveDeadlineAt: atMin(72),
            paperPids: [1001],
            totalScore: 88,
            detail: { 1001: { score: 88 } },
        } as unknown as RoundDoc;

        const proctor = makeActor(COLLAB_UID);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            proctor,
            'exam',
            tidA,
            { paused: 'active', page: 1, pageSize: 10 },
            {
                now: atMin(10),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listRounds: async () => [round401],
            },
        ));
        expect(payload.totalCount).to.equal(2);
        expect(payload.filteredCount).to.equal(1);
        expect(payload.canManageExamAnswers).to.equal(true);
        expect(payload.canEditContent).to.equal(false);
        const row = (payload.items as unknown as Array<Record<string, unknown>>)[0];
        expect(row).to.deep.include({
            uid: 401,
            realName: '张三',
            studentId: '2026401',
            stage: 'answering',
            paused: false,
            roundNo: 1,
            effectiveDeadlineAt: atMin(72).toISOString(),
        });
        // Q24 strict trimming: zero scores, code, rapid-pass, or editable settings keys
        for (const forbidden of ['score', 'totalScore', 'detail', 'problems', 'code', 'rapidPass', 'participantScopeMode']) {
            expect(row).not.to.have.property(forbidden);
            expect(payload).not.to.have.property(forbidden);
        }

        // Cross-contest B must be rejected
        let crossError: unknown = null;
        try {
            await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
                DOMAIN, proctor, 'exam', tidB, {}, { now: atMin(10), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
            ));
        } catch (error) {
            crossError = error;
        }
        expect(crossError).to.be.instanceOf(PermissionError);
    });

    it('A38 / Q24: manage_exam_answers-only never leaks unrelated domain user groups (both when audience has groups and when audience has no groups)', async () => {
        const tidWithGroups = new ObjectId();
        const tidSeatOnly = new ObjectId();
        const groupA = new ObjectId();
        const unrelatedGroupB = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        addContest({
            domainId: DOMAIN,
            docId: tidWithGroups,
            owner: OWNER_UID,
            maintainer: [COLLAB_UID],
            rule: 'exam',
            title: '指定组考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
            setConfig: config,
        });
        addContest({
            domainId: DOMAIN,
            docId: tidSeatOnly,
            owner: OWNER_UID,
            maintainer: [COLLAB_UID],
            rule: 'exam',
            title: '仅排座开放考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'none',
            setConfig: config,
        });
        collabGrants.set(collabKey(DOMAIN, tidWithGroups, COLLAB_UID), {
            active: true,
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        collabGrants.set(collabKey(DOMAIN, tidSeatOnly, COLLAB_UID), {
            active: true,
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(groupA, '本场考试班'), makeGroup(unrelatedGroupB, '域内无关实验班')],
            students: [makeStudent(411, '2026411', '跨组学生', [groupA, unrelatedGroupB])],
        });
        await examControlStub.recordExamParticipantEntry(DOMAIN, tidSeatOnly, 411, atMin(1));
        const proctor = makeActor(COLLAB_UID);

        // Case 1: audience has groupA -> only groupA is visible, unrelatedGroupB MUST NOT leak
        const withGroupsPayload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN, proctor, 'exam', tidWithGroups, {},
            { now: atMin(5), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
        ));
        expect(withGroupsPayload.groups).to.deep.equal([{ id: groupA.toHexString(), name: '本场考试班' }]);
        const withGroupsRow = (withGroupsPayload.items as Array<Record<string, unknown>>)[0];
        expect(withGroupsRow.groupIds).to.deep.equal([groupA.toHexString()]);

        // Case 2: audience has no groups -> zero domain groups leaked
        const seatOnlyPayload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN, proctor, 'exam', tidSeatOnly, {},
            { now: atMin(5), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
        ));
        expect(seatOnlyPayload.groups).to.deep.equal([]);
        const seatOnlyRow = (seatOnlyPayload.items as Array<Record<string, unknown>>)[0];
        expect(seatOnlyRow.groupIds).to.deep.equal([]);
    });

    it('fails closed with explicit warning when multiple linked exam events are ambiguous', async () => {
        const tid = new ObjectId();
        const group1 = new ObjectId();
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [],
            rule: 'exam',
            title: '多活动冲突考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [group1],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(group1, '冲突班')],
            students: [
                makeStudent(501, '2026501', '未入场组员', [group1]),
                makeStudent(502, '2026502', '实际入场考生', [group1]),
            ],
        });
        await examControlStub.recordExamParticipantEntry(DOMAIN, tid, 502, atMin(1));
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const payload = await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
            DOMAIN,
            owner,
            'exam',
            tid,
            {},
            {
                now: atMin(5),
                resolvePublishedSeatRoster: async () => ({
                    status: 'ambiguous_events',
                    eventIds: [new ObjectId().toHexString(), new ObjectId().toHexString()],
                    warning: 'multiple_linked_exam_events',
                }),
                listRounds: async () => [],
            },
        ));
        expect(payload.rosterSource).to.equal('ambiguous_seat_plan');
        expect(payload.warning).to.equal('multiple_linked_exam_events');
        expect(String(payload.warningMessage)).to.include('多个');
        expect((payload.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([502]);
    });

    it('P1 #107:T05-B-05: edit_content-only collaborator without view_roster or manage_exam_answers cannot load exam-roster', async () => {
        const tid = new ObjectId();
        const groupA = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        addContest({
            domainId: DOMAIN,
            docId: tid,
            owner: OWNER_UID,
            maintainer: [COLLAB_UID],
            rule: 'exam',
            title: '仅编辑协作者隔离考试',
            beginAt: atMin(0),
            endAt: atMin(120),
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
            setConfig: config,
        });
        collabGrants.set(collabKey(DOMAIN, tid, COLLAB_UID), {
            active: true,
            capabilities: ['view_set', 'edit_content'],
        });
        directory = new InMemoryStudentDirectory({
            groups: [makeGroup(groupA, '保密班')],
            students: [makeStudent(521, '2026521', '隐私考生', [groupA])],
        });
        const editorOnly = makeActor(COLLAB_UID);
        let rejected: unknown = null;
        try {
            await withStudentDirectory(directory, () => participantsModule.loadTeachExamRoster!(
                DOMAIN,
                editorOnly,
                'exam',
                tid,
                {},
                { now: atMin(5), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
            ));
        } catch (error) {
            rejected = error;
        }
        expect(rejected).to.be.instanceOf(PermissionError);
    });

    it('P2 #75:T05A-3: gates canManageExamAnswers via shared contestSupportsExamAnswerControl predicate', async () => {
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_HOMEWORK_SELF]);
        const publishedExamCfg: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        const publishedHomeworkCfg: SetConfig = { ...createDraftConfig('homework'), publication: 'published' };
        const draftExamCfg: SetConfig = { ...createDraftConfig('exam'), publication: 'draft' };

        const cases: Array<{ label: string; doc: Record<string, unknown>; expected: boolean }> = [
            {
                label: 'legacy homework',
                doc: { rule: 'homework', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none' },
                expected: false,
            },
            {
                label: 'legacy acm',
                doc: { rule: 'acm', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none' },
                expected: false,
            },
            {
                label: 'legacy oi',
                doc: { rule: 'oi', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none' },
                expected: false,
            },
            {
                label: 'draft configured exam',
                doc: { rule: 'exam', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none', setConfig: draftExamCfg },
                expected: false,
            },
            {
                label: 'team configured exam',
                doc: { rule: 'exam', participationMode: 'team', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none', setConfig: publishedExamCfg },
                expected: false,
            },
            {
                label: 'missing endAt legacy exam',
                doc: { rule: 'exam', beginAt: atMin(0), endAt: null, participantScopeMode: 'none' },
                expected: false,
            },
            {
                label: 'legacy exam with endAt',
                doc: { rule: 'exam', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none' },
                expected: true,
            },
            {
                label: 'published configured homework with endAt',
                doc: { rule: 'homework', beginAt: atMin(0), endAt: atMin(120), participantScopeMode: 'none', setConfig: publishedHomeworkCfg },
                expected: true,
            },
        ];

        for (const item of cases) {
            const tid = new ObjectId();
            addContest({
                domainId: DOMAIN,
                docId: tid,
                owner: OWNER_UID,
                maintainer: [],
                title: item.label,
                ...item.doc,
            });
            const type = item.doc.rule === 'homework' ? 'homework' : item.doc.rule === 'acm' ? 'acm' : item.doc.rule === 'oi' ? 'oi' : 'exam';
            const payload = await withStudentDirectory(new InMemoryStudentDirectory(), () => participantsModule.loadTeachExamRoster!(
                DOMAIN,
                owner,
                type,
                tid,
                {},
                { now: atMin(5), resolvePublishedSeatRoster: async () => ({ status: 'none' }), listRounds: async () => [] },
            ));
            expect(payload.canManageExamAnswers, item.label).to.equal(item.expected);
        }
    });
});

describe('ROOM.2 genuine entry-gate rules in paper.ts & homework.ts (Q27 / Q28 / A45-A49)', () => {
    it('evaluates shouldRecordGenuineExamEntry across waiting room, prep page, admin/collaborator preview, clientOnlyView, invite code, and post-contest browsing', async () => {
        // Load paper.ts entry gate helper with minimal module stubs so we exercise the exact production predicate
        const ModuleNs = requireFromTest('node:module') as {
            _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
        };
        const prevLoad = ModuleNs._load;
        const paperPath = requireFromTest.resolve('../src/handler/paper.ts');
        const prevPaperCache = requireFromTest.cache[paperPath];
        let activeCollaboratorFlag = false;
        const noopDecorator = () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
        const hydroojStub = {
            localizeErrorParameter: (e: unknown) => e,
            localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) => strings.reduce((a, s, i) => a + s + (vals[i] ?? ''), ''),
            Context: class {},
            Handler: class {},
            getProblemConfigErrorText: () => null,
            NotFoundError: Error,
            OplogModel: { log: async () => undefined },
            PaperDraftModel: { getDraftsForUser: async () => [] },
            param: noopDecorator,
            parseProblemConfigObject: () => null,
            parseStructuredRegionSubmission: () => ({}),
            PERM,
            PermissionError,
            PRIV,
            problemFingerprint: () => '',
            ProblemModel: { get: async () => null },
            questionKindMap: () => ({}),
            route: noopDecorator,
            Types: new Proxy({}, { get: () => () => ({}) }),
            UserModel: userStub,
            validateCompiledStructuredConfig: () => undefined,
            validateStructuredCodeJudgeConfig: () => undefined,
        };
        const passthrough = new Set([
            'node:crypto',
            'js-yaml',
            'mongodb',
            '@hydrooj/common',
            '@hydrooj/utils',
            '../error',
            '../lib/exam-paper',
            '../lib/set-participant-boundary',
            '../model/contest',
            '../model/document',
            '../model/user',
            '../model/exam-control',
            '../service/student-directory',
        ]);
        ModuleNs._load = function loadPaper(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === paperPath && !passthrough.has(request)) {
                if (request === 'hydrooj') return hydroojStub;
                if (request === '../service/server') {
                    return {
                        __esModule: true,
                        Handler: class {},
                        ConnectionHandler: class {},
                        param: noopDecorator,
                        subscribe: noopDecorator,
                    };
                }
                if (request === '../lib/teach-access') {
                    return { isActiveTeachCollaboratorForContestDoc: async () => activeCollaboratorFlag };
                }
                if (request === '../lib/set-publication') {
                    return {
                        setPracticeLink: async () => null,
                        storedSetConfigOrNull: (doc: { setConfig?: SetConfig }) => doc?.setConfig ?? null,
                    };
                }
                if (request === '../lib/issued-workspace') {
                    return { workspaceEdition: async (_t: unknown, _u: unknown, _s: unknown, _r: unknown, pids: number[]) => ({ pids, views: new Map() }) };
                }
                if (request === '../lib/set-student-state') {
                    return {
                        loadSetStudentState: async () => ({ pids: [], round: null, permissions: null }),
                        setWorkspaceState: () => ({}),
                        loadStudentExamControlProjection: async () => null,
                        attachExamControlToWorkspace: (ws: unknown, ec: unknown) => (ec ? { ...(ws as object), examControl: ec } : ws),
                        parseOptionalExpectedControlVersion: () => undefined,
                    };
                }
                if (request === '../lib/set-workspace') {
                    return {
                        buildSetWorkspace: () => ({ locked: 'not_started', urls: {} }),
                        scoreWorkspaceProblems: async () => [],
                    };
                }
                if (request === '../lib/set-workspace-response') {
                    return { setWorkspaceResponse: (_t: unknown, body: unknown) => body };
                }
                if (request === '../lib/workspace-files') {
                    return { projectAndAbsolutizeStudentPdict: async () => ({}) };
                }
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => false,
                        canUsePostContestPractice: () => false,
                        getPostContestPracticeState: () => ({ open: false, eligible: false }),
                        hasActiveExtendedRound: async () => false,
                        isPostContestPracticeRule: () => false,
                        resolveCanUsePostContestPractice: async () => false,
                        resolveContestAfterDeadline: async (_d: string, _t: ObjectId, now = new Date()) => ({
                            open: false,
                            bufferEndAt: now,
                            blockingCount: 0,
                            latestBlockingDeadline: null,
                        }),
                        resolvePostContestPracticeState: async () => ({ open: false, eligible: false }),
                    };
                }
                if (request === '../model/contest-team-gate') {
                    return { withContestTeamReadBoundary: (_d: unknown, _t: unknown, fn: () => unknown) => fn() };
                }
                if (request === '../model/setting') {
                    return { SETTINGS_BY_KEY: { codeLang: { range: {} } } };
                }
                if (request === './contest') {
                    return {
                        bindContestWorkspacePaperBridge: () => undefined,
                        buildWorkspaceUrls: () => ({}),
                        canManageWorkspaceContainer: () => false,
                        ContestFileDownloadHandler: class {},
                        ContestPrintHandler: class {},
                        ContestProblemListHandler: class {},
                        ContestScoreboardHandler: class {},
                        hideAssignRestrictedContest: async () => undefined,
                        workspaceJournal: () => new Map(),
                        workspaceMessages: () => ({ announcements: [], clarifications: [] }),
                        workspaceProblemInput: () => ({}),
                        workspaceTeamOf: () => null,
                    };
                }
                if (request === './problem') return { ProblemDetailHandler: class {}, ProblemSubmitHandler: class {} };
                if (request === './record') return { RecordDetailHandler: class {}, RecordListHandler: class {} };
                if (request === './discussion') return { DiscussionDetailHandler: class {} };
                return new Proxy({}, { get: () => () => undefined });
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        const paperRoutes: Record<string, new () => Record<string, unknown>> = {};
        let paperExports: {
            apply: (ctx: {
                Route: (name: string, path: string, HandlerClass: new () => Record<string, unknown>) => void;
                Connection: () => void;
                inject: (_deps: unknown, cb: (inner: { Route: (name: string, path: string, HandlerClass: new () => Record<string, unknown>) => void }) => void) => void;
            }) => Promise<void>;
            shouldRecordGenuineExamEntry: (input: {
                uid: number;
                isStaffOrCollaborator: boolean;
                clientOnlyView: boolean;
                invitationRequired: boolean;
                postContestViewClosed: boolean;
                published?: boolean;
                alreadyStartedOrHasRound: boolean;
                formalEndAt: Date | null;
                now: Date;
            }) => boolean;
        };
        try {
            delete requireFromTest.cache[paperPath];
            paperExports = requireFromTest(paperPath) as typeof paperExports;
            await paperExports.apply({
                Route(name, _path, HandlerClass) { paperRoutes[name] = HandlerClass; },
                Connection() { return undefined; },
                inject(_deps, cb) {
                    cb({ Route(name, _path, HandlerClass) { paperRoutes[name] = HandlerClass; } });
                },
            });
        } finally {
            ModuleNs._load = prevLoad;
            if (prevPaperCache) requireFromTest.cache[paperPath] = prevPaperCache;
            else delete requireFromTest.cache[paperPath];
        }

        const gate = paperExports.shouldRecordGenuineExamEntry;
        // Genuine student entering waiting room before start (now < beginAt < formalEndAt) -> true
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(-10),
        })).to.equal(true);
        // Genuine student entering prep page during exam -> true
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(true);
        // Admin / owner / active collaborator preview -> false (MUST NOT record entry!)
        expect(gate({
            uid: COLLAB_UID,
            isStaffOrCollaborator: true,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(false);
        // Normal browser hitting client_required exam without valid client session -> false
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: true,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(false);
        // Missing invite code -> false
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: true,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(false);
        // Unpublished draft -> false
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: false,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(false);
        // Post-contest browsing by student who never started -> false
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(130),
        })).to.equal(false);
        // Post-contest view closed -> false
        expect(gate({
            uid: 101,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: true,
            published: true,
            alreadyStartedOrHasRound: true,
            formalEndAt: atMin(120),
            now: atMin(130),
        })).to.equal(false);
        // System/guest uid <= 1 -> false
        expect(gate({
            uid: 1,
            isStaffOrCollaborator: false,
            clientOnlyView: false,
            invitationRequired: false,
            postContestViewClosed: false,
            published: true,
            alreadyStartedOrHasRound: false,
            formalEndAt: atMin(120),
            now: atMin(15),
        })).to.equal(false);

        // Runtime handler verification on real PaperLayoutHandler.get & PaperLayoutHandler.getConfigured
        const PaperLayoutHandler = paperRoutes.paper_layout;
        expect(typeof PaperLayoutHandler).to.equal('function');
        const liveTid = new ObjectId();
        const futureBegin = new Date(Date.now() + 10 * 60_000);
        const futureEnd = new Date(Date.now() + 90 * 60_000);
        const makeLayoutHandler = (overrides: Record<string, unknown>) => {
            const h = new PaperLayoutHandler() as Record<string, unknown> & {
                get: () => Promise<void>;
                getConfigured: () => Promise<void>;
            };
            h.domain = { _id: DOMAIN };
            h.tid = liveTid;
            h.user = makeActor(601, [PERM.PERM_ATTEND_CONTEST]);
            h.tdoc = {
                domainId: DOMAIN,
                docId: liveTid,
                owner: OWNER_UID,
                rule: 'exam',
                title: '实时入场测试',
                pids: [],
                beginAt: futureBegin,
                endAt: futureEnd,
            };
            h.tsdoc = { attend: 1 };
            h.examPaperAdminPreview = false;
            h.clientOnlyView = false;
            h.officialTeam = null;
            h.request = { query: {} };
            h.response = {};
            h.url = () => '/paper/test';
            Object.assign(h, overrides);
            return h;
        };

        await withStudentDirectory(directory, async () => {
            // 1. Pre-paused genuine student enters waiting room -> records firstEnteredAt while preserving paused:true
            setControl(DOMAIN, liveTid, 601, { paused: true, pausedAt: atMin(-5), pausedBy: OWNER_UID, controlVersion: 1 });
            await makeLayoutHandler({}).get();
            expect(recordedEntries.map((entry) => entry.uid)).to.deep.equal([601]);
            const ctrl601 = controlsByKey.get(controlKey(DOMAIN, liveTid, 601));
            expect(ctrl601?.paused).to.equal(true);
            expect(ctrl601?.controlVersion).to.equal(1);
            expect(ctrl601?.firstEnteredAt).to.be.instanceOf(Date);

            // 2. Admin preview -> MUST NOT record entry
            recordedEntries.length = 0;
            await makeLayoutHandler({ user: makeActor(ADMIN_UID, [], [PRIV.PRIV_EDIT_SYSTEM]), examPaperAdminPreview: true }).get();
            expect(recordedEntries).to.deep.equal([]);

            // 3. clientOnlyView (browser hitting client_required) -> MUST NOT record entry
            await makeLayoutHandler({ user: makeActor(602, [PERM.PERM_ATTEND_CONTEST]), clientOnlyView: true }).get();
            expect(recordedEntries).to.deep.equal([]);

            // 4. Configured set: active collaborator (even with examPaperAdminPreview=false) -> MUST NOT record entry
            const configuredTdoc = {
                domainId: DOMAIN,
                docId: liveTid,
                owner: OWNER_UID,
                rule: 'exam',
                title: '配置化实时入场测试',
                pids: [],
                beginAt: futureBegin,
                endAt: futureEnd,
                setConfig: { ...createDraftConfig('exam'), publication: 'published' as const },
            };
            activeCollaboratorFlag = true;
            await makeLayoutHandler({ user: makeActor(COLLAB_UID), tdoc: configuredTdoc, examPaperAdminPreview: false }).getConfigured();
            expect(recordedEntries).to.deep.equal([]);

            // 5. Configured set: genuine student enters waiting room -> records entry
            activeCollaboratorFlag = false;
            await makeLayoutHandler({ user: makeActor(603, [PERM.PERM_ATTEND_CONTEST]), tdoc: configuredTdoc, examPaperAdminPreview: false }).getConfigured();
            expect(recordedEntries.map((entry) => entry.uid)).to.deep.equal([603]);
        });
    });

    it('invokes recordExamParticipantEntry on real PaperLayoutHandler.get for genuine student and skips admin preview, collaborator, clientOnlyView, and HomeworkDetailHandler.postAttend', async () => {
        const fs = requireFromTest('node:fs') as typeof import('node:fs');
        const path = requireFromTest('node:path') as typeof import('node:path');
        const paperSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/paper.ts'), 'utf8');
        const homeworkSrc = fs.readFileSync(path.resolve(__dirname, '../src/handler/homework.ts'), 'utf8');

        // Verify ExamModeHomeHandler.get (generic exam list) and HomeworkDetailHandler.postAttend NEVER record entry
        const homeStart = paperSrc.indexOf('class ExamModeHomeHandler');
        const homeEnd = paperSrc.indexOf('async function examWorkspaceProblemStatuses');
        expect(homeStart).to.be.greaterThan(0);
        expect(homeEnd).to.be.greaterThan(homeStart);
        expect(paperSrc.slice(homeStart, homeEnd)).not.to.include('recordGenuineExamEntry');
        expect(paperSrc.slice(homeStart, homeEnd)).not.to.include('recordExamParticipantEntry');

        const postAttendStart = homeworkSrc.indexOf('async postAttend(');
        const postStartStart = homeworkSrc.indexOf('async postStart(');
        expect(postAttendStart).to.be.greaterThan(0);
        expect(postStartStart).to.be.greaterThan(postAttendStart);
        expect(homeworkSrc.slice(postAttendStart, postStartStart)).not.to.include('recordExamParticipantEntry');

        // Verify PaperLayoutHandler.getConfigured checks active collaborator explicitly (not just canManageWorkspaceContainer)
        const getConfiguredStart = paperSrc.indexOf('async getConfigured()');
        const getConfiguredEnd = paperSrc.indexOf('class PaperDraftListHandler');
        const getConfiguredBody = paperSrc.slice(getConfiguredStart, getConfiguredEnd);
        expect(getConfiguredBody).to.include('isActiveTeachCollaboratorForContestDoc');
        expect(getConfiguredBody).to.include('recordGenuineExamEntry');

        // Verify HomeworkDetailHandler -> attachHomeworkWorkspace checks active collaborator & clientOnlyView redirect before entry
        const hwDetailStart = homeworkSrc.indexOf('class HomeworkDetailHandler');
        const hwDetailEnd = homeworkSrc.indexOf('async postAttend(');
        const hwDetailBody = homeworkSrc.slice(hwDetailStart, hwDetailEnd);
        const clientRedirectPos = hwDetailBody.indexOf('if (access.clientOnlyView)');
        const attachPos = hwDetailBody.indexOf('await attachHomeworkWorkspace');
        expect(clientRedirectPos).to.be.greaterThan(0);
        expect(attachPos).to.be.greaterThan(clientRedirectPos);
    });

    it('Q27 / A45: legacy client_required homework opened in normal browser (HomeworkDetailHandler.get) does NOT record entry, while open legacy homework DOES', async () => {
        const ModuleNs = requireFromTest('node:module') as {
            _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
        };
        const prevLoad = ModuleNs._load;
        const hwPath = requireFromTest.resolve('../src/handler/homework.ts');
        const prevHwCache = requireFromTest.cache[hwPath];
        let hwCollaboratorFlag = false;
        const noopDecorator = () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
        const passthrough = new Set([
            'js-yaml',
            'lodash',
            'moment-timezone',
            'mongodb',
            '@hydrooj/common',
            '@hydrooj/utils',
            '@hydrooj/utils/lib/utils',
            '../error',
            '../model/builtin',
            '../model/contest',
            '../model/document',
            '../model/user',
            '../model/exam-control',
            '../service/student-directory',
        ]);
        ModuleNs._load = function loadHomework(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === hwPath && !passthrough.has(request)) {
                if (request === '../service/server') {
                    return {
                        __esModule: true,
                        Handler: class {},
                        param: noopDecorator,
                        post: noopDecorator,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/oplog') return { add: async () => undefined };
                if (request === '../model/discussion') return { getMulti: () => makeCursor([]) };
                if (request === '../model/problem') return { PROJECTION_CONTEST_LIST: ['docId'], PROJECTION_CONTEST_DETAIL: ['docId'], getList: async () => ({}) };
                if (request === '../model/problem-access') return { assertProblemBankSelection: async () => undefined, readContextViewableProblems: async () => [] };
                if (request === '../model/record') return { default: { getList: async () => ({}) }, getList: async () => ({}) };
                if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: {} } } };
                if (request === '../model/storage') return {};
                if (request === '../model/system') return { get: () => 1024 };
                if (request === '../model/training') return {};
                if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
                if (request === '../lib/teach-permissions') {
                    return {
                        canDeleteTeachContainer: () => false,
                        isActiveTeachCollaboratorForContestDoc: async () => hwCollaboratorFlag,
                        resolveTeachCapabilities: async () => ({ canEditContent: false }),
                    };
                }
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => false,
                        getPostContestPracticeState: () => ({ open: false }),
                        hasActiveExtendedRound: async () => false,
                        resolveContestAfterDeadline: async (_d: string, _t: ObjectId, now = new Date()) => ({
                            open: false,
                            bufferEndAt: now,
                            blockingCount: 0,
                            latestBlockingDeadline: null,
                        }),
                    };
                }
                if (request === '../lib/set-publication') {
                    return {
                        setPracticeLink: async () => null,
                        storedSetConfigOrNull: (doc: { setConfig?: SetConfig }) => doc?.setConfig ?? null,
                    };
                }
                if (request === '../lib/set-workspace') {
                    return {
                        buildSetWorkspace: () => ({ locked: null, urls: {} }),
                        scoreWorkspaceProblems: async () => [],
                    };
                }
                if (request === '../lib/set-workspace-response') return { setWorkspaceResponse: (_t: unknown, b: unknown) => b };
                if (request === '../lib/issued-workspace') return { workspaceEdition: async () => ({ pids: [], views: new Map() }) };
                if (request === '../lib/workspace-files') return { projectAndAbsolutizeStudentPdict: async () => ({}) };
                if (request === '../lib/legacy-paper-start') return { openLegacyPaperOnEntry: async () => false, startLegacyClock: async () => ({ wroteStart: false }) };
                if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => 'allow' };
                if (request === './contest') {
                    return {
                        ContestCodeHandler: class {},
                        ContestFileDownloadHandler: class {},
                        ContestScoreboardHandler: class {},
                    };
                }
                return new Proxy({}, { get: () => () => undefined });
            }
            return prevLoad.call(this, request, parent, isMain);
        };
        const hwRoutes: Record<string, new () => Record<string, unknown>> = {};
        try {
            delete requireFromTest.cache[hwPath];
            const hwMod = requireFromTest(hwPath) as {
                apply: (ctx: {
                    Route: (name: string, path: string, HandlerClass: new () => Record<string, unknown>) => void;
                    inject: (_deps: unknown, cb: (inner: { Route: () => void }) => void) => void;
                }) => Promise<void>;
            };
            await hwMod.apply({
                Route(name, _path, HandlerClass) { hwRoutes[name] = HandlerClass; },
                inject(_deps, cb) { cb({ Route() { return undefined; } }); },
            });
        } finally {
            ModuleNs._load = prevLoad;
            if (prevHwCache) requireFromTest.cache[hwPath] = prevHwCache;
            else delete requireFromTest.cache[hwPath];
        }

        const HomeworkDetailHandler = hwRoutes.homework_detail;
        expect(typeof HomeworkDetailHandler).to.equal('function');
        const hwTid = new ObjectId();
        const futureBegin = new Date(Date.now() + 10 * 60_000);
        const futureEnd = new Date(Date.now() + 90 * 60_000);
        const runHwGet = async (overrides: { uid: number; entryMode?: string; collaborator?: boolean }) => {
            hwCollaboratorFlag = overrides.collaborator === true;
            const h = new HomeworkDetailHandler() as Record<string, unknown> & {
                get: (d: string, tid: ObjectId, page?: number) => Promise<void>;
            };
            h.domain = { _id: DOMAIN };
            h.user = makeActor(overrides.uid, [PERM.PERM_ATTEND_HOMEWORK]);
            h.tdoc = {
                domainId: DOMAIN,
                docId: hwTid,
                docType: TYPE_CONTEST,
                owner: OWNER_UID,
                rule: 'homework',
                title: '旧版客户端作业',
                content: '',
                pids: [],
                beginAt: futureBegin,
                endAt: futureEnd,
                ...(overrides.entryMode ? { entryMode: overrides.entryMode } : {}),
            };
            h.response = { body: {} };
            h.paginate = async () => [[], 0, 0];
            h.url = () => '/homework/test';
            await withStudentDirectory(directory, () => h.get(DOMAIN, hwTid, 1));
        };

        // 1. Legacy homework with entryMode='client_required' opened in normal browser -> MUST NOT record entry!
        recordedEntries.length = 0;
        await runHwGet({ uid: 701, entryMode: 'client_required' });
        expect(recordedEntries).to.deep.equal([]);

        // 2. Open legacy homework entered by active collaborator -> MUST NOT record entry!
        await runHwGet({ uid: COLLAB_UID, entryMode: 'open', collaborator: true });
        expect(recordedEntries).to.deep.equal([]);

        // 3. Open legacy homework entered by genuine student in waiting room -> records entry!
        await runHwGet({ uid: 702, entryMode: 'open' });
        expect(recordedEntries.map((entry) => entry.uid)).to.deep.equal([702]);
    });
});
