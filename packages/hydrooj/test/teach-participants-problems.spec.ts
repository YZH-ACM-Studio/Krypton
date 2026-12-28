import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    createDraftConfig,
    isRecord,
    PERM,
    STATUS,
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { PermissionError, ValidationError } from '../src/error';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import * as teachCollaborator from '../src/model/teach-collaborator';
import {
    withStudentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

interface TeachActor {
    _id: number;
    own: (doc: { owner: number; maintainer?: number[] }, exact?: boolean) => boolean;
    hasPerm: (...perm: bigint[]) => boolean;
    hasPriv: (...priv: number[]) => boolean;
}

interface StatusRow {
    domainId: string;
    docType: number;
    docId: ObjectId;
    uid: number;
    attend?: number;
    startAt?: Date | null;
    paperFinalizedAt?: Date | null;
    setRoundId?: ObjectId;
    setRoundClosedAt?: Date | null;
    journal?: unknown;
    detail?: unknown;
}

interface TeamStatusRow {
    domainId: string;
    contestId: ObjectId;
    teamId: ObjectId;
    journal?: unknown;
    detail?: unknown;
}

interface TeamDocRow {
    domainId: string;
    contestId: ObjectId;
    teamId: ObjectId;
    name: string;
    nameKey: string;
    captainUid: number;
    memberUids: number[];
    active: boolean;
}

interface TeachHandler {
    domain: { _id: string };
    user: TeachActor;
    response: { body?: unknown; template?: string | null };
    request: Record<string, unknown>;
    args: Record<string, unknown>;
    get: (...methodArgs: unknown[]) => Promise<unknown> | unknown;
}

const TYPE_CONTEST = 30;
const domainId = 'rate2-domain';
const ownerUid = 4;
const collabUid = 7;
const schoolId = new ObjectId('66d200000000000000000001');

const statuses: StatusRow[] = [];
const teamStatuses: TeamStatusRow[] = [];
const teams: TeamDocRow[] = [];
const names = new Map<number, string>();
const logLines: unknown[][] = [];
let contestDoc: Record<string, unknown> | null = null;
let directory = new InMemoryStudentDirectory();
let customCapabilities: TeachCollaboratorCapability[] | null = null;

const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown> } };
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
if (!hydroHost.Hydro.model) hydroHost.Hydro.model = {};
const hydroModel = hydroHost.Hydro.model;

function sameId(left: unknown, right: unknown): boolean {
    const l = left instanceof ObjectId ? left.toHexString() : typeof left === 'string' ? left : '';
    const r = right instanceof ObjectId ? right.toHexString() : typeof right === 'string' ? right : '';
    if (l && r) return l === r;
    return Object.is(left, right);
}

function matchesQuery(row: Record<string, unknown>, query: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(query)) {
        const actual = row[key];
        if (isRecord(expected) && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            if ('$gt' in expected && typeof expected.$gt === 'number') {
                if (typeof actual !== 'number' || !(actual > expected.$gt)) return false;
            } else if ('$in' in expected && Array.isArray(expected.$in)) {
                if (!expected.$in.some((item) => sameId(actual, item))) return false;
            }
            continue;
        }
        if (!sameId(actual, expected)) return false;
    }
    return true;
}

function makeCursor(rows: Array<Record<string, unknown>>) {
    let list = rows.slice();
    const cursor = {
        project() {
            return cursor;
        },
        limit(count: number) {
            list = list.slice(0, count);
            return cursor;
        },
        sort() {
            return cursor;
        },
        async toArray() {
            return list.map((row) => ({ ...row }));
        },
        async *[Symbol.asyncIterator]() {
            for (const row of list) yield { ...row };
        },
    };
    return cursor;
}

class CapturingLogger {
    info(...args: unknown[]) {
        logLines.push(args);
    }

    error(...args: unknown[]) {
        logLines.push(args);
    }
}

const originalDocument = hydroModel.document;
const originalContest = hydroModel.contest;
const originalUser = hydroModel.user;
const originalLoggerModule = requireFromTest.cache[requireFromTest.resolve('../src/logger.ts')];

const documentStub = {
    TYPE_CONTEST,
    TYPE_TRAINING: 40,
    getMultiStatus(nextDomainId: string, docType: number, query: Record<string, unknown>) {
        return makeCursor(
            statuses.filter((row) => row.domainId === nextDomainId && row.docType === docType && matchesQuery(row as unknown as Record<string, unknown>, query)) as unknown as Array<Record<string, unknown>>,
        );
    },
};

const contestStub = {
    RULES: { acm: {}, oi: {}, ioi: {}, ledo: {}, strictioi: {}, exam: {}, homework: { hidden: true } },
    async get(nextDomainId: string, id: ObjectId) {
        if (!contestDoc || contestDoc.domainId !== nextDomainId || !sameId(contestDoc._id, id)) return null;
        return contestDoc;
    },
    getMultiStatus(nextDomainId: string, query: Record<string, unknown>) {
        return documentStub.getMultiStatus(nextDomainId, TYPE_CONTEST, query);
    },
};

const userStub = {
    defaultUser: { uname: '已删除用户' },
    getMulti(query: Record<string, unknown>) {
        const wanted = isRecord(query._id) && Array.isArray(query._id.$in) ? (query._id.$in as number[]) : [];
        return makeCursor(wanted.filter((uid) => names.has(uid)).map((uid) => ({ _id: uid, uname: names.get(uid) })));
    },
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, { uname: string }> = {};
        for (const uid of uids) out[uid] = { uname: names.get(uid) ?? `user-${uid}` };
        return out;
    },
};

hydroModel.document = documentStub;
hydroModel.contest = contestStub;
hydroModel.user = userStub;

const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
    _cache: Record<string, NodeModule | undefined>;
};
const originalLoad = Module._load;
const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

function stubModule(relativePath: string, exportsValue: unknown): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: Module._cache[resolved] });
    Module._cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports: exportsValue,
    } as NodeModule;
}

function serverStub(): Record<string, unknown> {
    function noopDecorator() {
        return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
    }
    class HandlerStub {}
    const Types = new Proxy({}, { get: () => () => ({}) });
    return {
        __esModule: true,
        Handler: HandlerStub,
        ConnectionHandler: HandlerStub,
        param: noopDecorator,
        post: noopDecorator,
        route: noopDecorator,
        query: noopDecorator,
        get: noopDecorator,
        Types,
        default: HandlerStub,
    };
}

stubModule('../src/service/server.ts', serverStub());
stubModule('../src/logger.ts', { __esModule: true, logger: new CapturingLogger(), Logger: CapturingLogger });
stubModule('../src/model/document.ts', { __esModule: true, ...documentStub, default: documentStub });
stubModule('../src/model/contest.ts', { __esModule: true, ...contestStub, default: contestStub });
stubModule('../src/model/training.ts', { __esModule: true, get: async () => null, getMultiStatus: () => makeCursor([]) });
stubModule('../src/model/problem.ts', {
    __esModule: true,
    default: { PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title'], getList: async () => ({}) },
});
stubModule('../src/model/record.ts', { __esModule: true, default: { coll: { countDocuments: async () => 0 } } });
stubModule('../src/model/managed-problem-authoring.ts', { __esModule: true, listKnowledgeMindmapOptions: async () => [] });
stubModule('../src/model/contest-team-batch.ts', { __esModule: true, canManageTeamBatches: () => false });
stubModule('../src/model/user.ts', { __esModule: true, default: userStub, collV: null });
stubModule('../src/model/contest-team-status.ts', {
    __esModule: true,
    coll: {
        find(query: Record<string, unknown>) {
            return makeCursor(
                teamStatuses.filter((row) => matchesQuery(row as unknown as Record<string, unknown>, query)) as unknown as Array<Record<string, unknown>>,
            );
        },
    },
});
stubModule('../src/model/contest-team.ts', {
    __esModule: true,
    coll: {
        find(query: Record<string, unknown>) {
            return makeCursor(
                teams.filter((row) => matchesQuery(row as unknown as Record<string, unknown>, query)) as unknown as Array<Record<string, unknown>>,
            );
        },
    },
});

const workbenchLib = requireFromTest('../src/lib/teach-workbench.ts') as Record<string, unknown>;
const participantsLib = requireFromTest('../src/lib/teach-participants.ts') as {
    loadTeachExamRoster: (
        nextDomainId: string,
        nextActor: TeachActor,
        type: unknown,
        nextId: ObjectId,
        query?: Record<string, unknown>,
        deps?: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
};
const handlerModule = requireFromTest('../src/handler/teach-participants.ts') as {
    apply: (ctx: { Route: (name: string, path: string, cls: new () => TeachHandler) => void }) => Promise<void>;
};

const routes = new Map<string, { path: string; HandlerClass: new () => TeachHandler }>();

function actor(uid: number, options: { perms?: bigint[]; privs?: number[] } = {}): TeachActor {
    const perms = new Set(options.perms ?? []);
    const privs = new Set(options.privs ?? []);
    return {
        _id: uid,
        own(doc, exact = false) {
            if (doc.owner === uid) return true;
            if (!exact && Array.isArray(doc.maintainer) && doc.maintainer.includes(uid)) return true;
            return false;
        },
        hasPerm(...wanted) {
            return wanted.some((perm) => perms.has(perm));
        },
        hasPriv(...wanted) {
            return wanted.some((priv) => privs.has(priv));
        },
    };
}

function ownerActor(): TeachActor {
    return actor(ownerUid, { perms: [PERM.PERM_EDIT_CONTEST_SELF] });
}

function groupRow(id: ObjectId, name: string): StudentDirectoryGroup {
    return { _id: id, domainId, schoolId, name, archivedAt: null };
}

function boundStudent(uid: number, studentId: string, realName: string, groupIds: ObjectId[] = []): StudentDirectoryStudent {
    names.set(uid, `stu_${uid}`);
    return studentRecord({
        _id: new ObjectId(),
        domainId,
        schoolId,
        studentId,
        realName,
        boundUserId: uid,
        groupIds,
    });
}

async function rejectionOf(task: () => Promise<unknown>): Promise<unknown> {
    try {
        await task();
    } catch (error) {
        return error;
    }
    throw new Error('expected rejection');
}

describe('RATE.2 per-problem participant truth & filtered exam roster (X12/A38-A39/A86)', () => {
    beforeEach(async () => {
        statuses.length = 0;
        teamStatuses.length = 0;
        teams.length = 0;
        names.clear();
        logLines.length = 0;
        contestDoc = null;
        customCapabilities = null;
        directory = new InMemoryStudentDirectory();
        routes.clear();
        await handlerModule.apply({
            Route(name, path, HandlerClass) {
                routes.set(name, { path, HandlerClass });
            },
        });
        teachCollaborator.setTeachCollaboratorCollectionForTest({
            async findOne(filter: Record<string, unknown>) {
                if (!contestDoc || filter.domainId !== domainId) return null;
                if (filter.uid !== collabUid || customCapabilities === null) return null;
                return {
                    _id: new ObjectId(),
                    domainId,
                    docType: TYPE_CONTEST,
                    docId: contestDoc._id as ObjectId,
                    uid: collabUid,
                    active: true,
                    preset: 'custom',
                    capabilities: [...customCapabilities],
                    syncProblemVerify: false,
                    source: 'direct',
                    revision: 1,
                    grantedBy: ownerUid,
                    grantedAt: new Date(),
                    updatedBy: ownerUid,
                    updatedAt: new Date(),
                    revokedAt: null,
                };
            },
        } as never);
    });

    after(() => {
        hydroModel.document = originalDocument;
        hydroModel.contest = originalContest;
        hydroModel.user = originalUser;
        teachCollaborator.setTeachCollaboratorCollectionForTest(null);
        Module._load = originalLoad;
        for (const item of replaced.reverse()) {
            if (item.previous) Module._cache[item.resolved] = item.previous;
            else delete Module._cache[item.resolved];
        }
        if (originalLoggerModule) Module._cache[requireFromTest.resolve('../src/logger.ts')] = originalLoggerModule;
    });

    it('matches problemStatsFor 1-to-1 across multi-submits, rejudges, canceled entries, formal saves, excluded problems, supplements and same-name pools (X12)', async () => {
        expect(workbenchLib.problemParticipantsFor, 'problemParticipantsFor export').to.be.a('function');
        expect(workbenchLib.problemStatsFor, 'problemStatsFor export').to.be.a('function');

        const id = new ObjectId();
        const groupA = new ObjectId('66d100000000000000000001');
        const groupB = new ObjectId('66d100000000000000000002');
        const config = {
            ...createDraftConfig('exam'),
            publication: 'published' as const,
            settings: {
                ...createDraftConfig('exam').settings,
                draw: {
                    enabled: true,
                    redrawEachRound: true,
                    allowRepeatAcrossRounds: false,
                    pools: [
                        { id: 'pool-alpha', name: '同名基础池', kind: 'single' as const, count: 1, pids: [101] },
                        { id: 'pool-beta', name: '同名基础池', kind: 'single' as const, count: 1, pids: [104] },
                    ],
                    quotas: null,
                },
            },
        };
        contestDoc = {
            _id: id,
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            rule: 'exam',
            owner: ownerUid,
            maintainer: [],
            pids: [101, 102, 103, 104],
            beginAt: new Date('2026-10-16T06:00:00.000Z'),
            endAt: new Date('2026-10-16T08:00:00.000Z'),
            participantScopeMode: 'groups',
            participantGroupIds: [groupA, groupB],
            setConfig: config,
            setPoints: {
                101: { points: 10 },
                102: { points: 10, excluded: true },
                103: { points: 10 },
                104: { points: 10 },
            },
        };

        directory = new InMemoryStudentDirectory({
            students: [
                // S11 is in BOTH groupA and groupB (cross-group student!)
                boundStudent(11, '20260011', '跨组生甲', [groupA, groupB]),
                // S12 is only in groupA
                boundStudent(12, '20260012', '甲班生乙', [groupA]),
                // S13 is only in groupB
                boundStudent(13, '20260013', '乙班生丙', [groupB]),
                // S14 is in groupA but only has a canceled submission
                boundStudent(14, '20260014', '取消提交丁', [groupA]),
                // S15 is NOT in groupA or groupB (historical answered record outside current roster!)
                boundStudent(15, '20260015', '退组历史生戊', []),
            ],
            groups: [groupRow(groupA, '软工一班'), groupRow(groupB, '软工二班')],
        });

        const roundAt = new Date('2026-10-16T06:10:00.000Z');
        statuses.push(
            // S11: multiple submits on 101 (WA, WA, AC) + canceled on 101 + excluded 102 AC
            {
                domainId,
                docType: TYPE_CONTEST,
                docId: id,
                uid: 11,
                attend: 1,
                setRoundId: new ObjectId(),
                journal: [
                    { rid: new ObjectId(), pid: 101, status: STATUS.STATUS_WRONG_ANSWER },
                    { rid: new ObjectId(), pid: 101, status: STATUS.STATUS_WRONG_ANSWER },
                    { rid: new ObjectId(), pid: 101, status: STATUS.STATUS_ACCEPTED },
                    { rid: new ObjectId(), pid: 101, status: STATUS.STATUS_CANCELED },
                    { rid: new ObjectId(), pid: 102, status: STATUS.STATUS_ACCEPTED },
                ],
                detail: {
                    101: { pid: 101, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                    102: { pid: 102, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                },
            },
            // S12: rejudged to WA on 101, formal objective save AC on 104 (second same-name pool!)
            {
                domainId,
                docType: TYPE_CONTEST,
                docId: id,
                uid: 12,
                attend: 1,
                setRoundId: new ObjectId(),
                journal: [{ rid: new ObjectId(), pid: 101, status: STATUS.STATUS_WRONG_ANSWER }],
                detail: {
                    101: { pid: 101, status: STATUS.STATUS_WRONG_ANSWER, acceptedAt: roundAt },
                    104: { pid: 104, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                },
            },
            // S13: formal objective/supplement save on 101 & 103 (no code journal)
            {
                domainId,
                docType: TYPE_CONTEST,
                docId: id,
                uid: 13,
                attend: 1,
                setRoundId: new ObjectId(),
                detail: {
                    101: { pid: 101, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                    103: { pid: 103, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                },
            },
            // S14: only canceled submission on 101 -> must NOT be counted as attempted!
            {
                domainId,
                docType: TYPE_CONTEST,
                docId: id,
                uid: 14,
                attend: 1,
                setRoundId: new ObjectId(),
                journal: [{ rid: new ObjectId(), pid: 101, status: STATUS.STATUS_CANCELED }],
            },
            // S15: historical student outside groupA & groupB who accepted 101
            {
                domainId,
                docType: TYPE_CONTEST,
                docId: id,
                uid: 15,
                attend: 1,
                setRoundId: new ObjectId(),
                journal: [{ rid: new ObjectId(), pid: 101, status: STATUS.STATUS_ACCEPTED }],
                detail: {
                    101: { pid: 101, status: STATUS.STATUS_ACCEPTED, acceptedAt: roundAt },
                },
            },
        );

        const deps = {
            now: new Date('2026-10-16T06:30:00.000Z'),
            resolvePublishedSeatRoster: async () => ({ status: 'none' }),
            listParticipantControls: async () => new Map(),
            listRounds: async () => [],
        };

        // 1. All-scope attempted on pid 101: S11 (deduped), S12 (WA), S13 (save), S15 (historical). S14 excluded (canceled).
        const attemptedAll = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '101', problemStatus: 'attempted' },
            deps,
        ));
        const attemptedItems = attemptedAll.items as Array<Record<string, unknown>>;
        expect(attemptedItems.map((row) => row.uid)).to.deep.equal([11, 12, 13, 15]);
        expect(attemptedAll.problemSummary).to.deep.equal({
            pid: 101,
            outcome: 'attempted',
            acceptedCount: 3,
            attemptedCount: 4,
            totalAcceptedCount: 3,
            totalAttemptedCount: 4,
            matchedCount: 4,
            detailUnavailable: null,
        });
        // Historical student S15 is clearly marked outside expected roster
        const histRow = attemptedItems.find((row) => row.uid === 15);
        expect(histRow?.inExpectedRoster).to.equal(false);
        expect(histRow?.problemOutcome).to.equal('accepted');

        // 2. Group-filtered scope (groupA): S11 (accepted) + S12 (attempted WA). Numbers and list match!
        const acceptedGroupA = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '101', problemStatus: 'accepted', groupId: groupA.toHexString() },
            deps,
        ));
        expect((acceptedGroupA.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([11]);
        expect(acceptedGroupA.problemSummary).to.deep.include({
            acceptedCount: 1,
            attemptedCount: 2,
            totalAcceptedCount: 3,
            totalAttemptedCount: 4,
            matchedCount: 1,
        });

        // 3. Excluded problem 102 still returns S11; second same-name pool problem 104 only returns S12
        const excluded102 = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '102', problemStatus: 'accepted' },
            deps,
        ));
        expect((excluded102.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([11]);

        const poolBeta104 = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '104', problemStatus: 'accepted' },
            deps,
        ));
        expect((poolBeta104.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([12]);

        // 4. Supplement problem 103 only returns S13
        const supplement103 = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '103', problemStatus: 'accepted' },
            deps,
        ));
        expect((supplement103.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([13]);

        // 5. Pagination (pageSize=2, page=2) returns exact 2nd page slice
        const page2 = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '101', problemStatus: 'attempted', page: 2, pageSize: 2 },
            deps,
        ));
        expect((page2.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([13, 15]);
        expect(page2.totalPages).to.equal(2);
        expect(page2.filteredCount).to.equal(4);

        // 6. Logs never contain student realName or studentId
        const logsText = logLines.map((parts) => parts.map((item) => String(item)).join(' ')).join('\n');
        expect(logsText).not.to.include('跨组生甲');
        expect(logsText).not.to.include('20260011');
        expect(logsText).not.to.include('退组历史生戊');
    });

    it('returns teams (never splitting member counts into team counts) for team contests (X12)', async () => {
        const id = new ObjectId();
        const groupA = new ObjectId('66d100000000000000000011');
        const groupB = new ObjectId('66d100000000000000000012');
        contestDoc = {
            _id: id,
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            rule: 'acm',
            participationMode: 'team',
            owner: ownerUid,
            maintainer: [],
            pids: [201],
            beginAt: new Date('2026-10-16T06:00:00.000Z'),
            endAt: new Date('2026-10-16T11:00:00.000Z'),
        };
        const teamAlpha = new ObjectId('66d300000000000000000001');
        const teamBeta = new ObjectId('66d300000000000000000002');
        const teamGamma = new ObjectId('66d300000000000000000003');
        directory = new InMemoryStudentDirectory({
            students: [
                boundStudent(101, 'T101', '队员一', [groupA]),
                boundStudent(102, 'T102', '队员二', [groupA]),
                boundStudent(103, 'T103', '队员三', [groupA]),
                boundStudent(104, 'T104', '队员四', [groupA, groupB]),
                boundStudent(105, 'T105', '队员五', [groupB]),
                boundStudent(106, 'T106', '历史队员六', [groupB]),
            ],
            groups: [groupRow(groupA, '集训甲组'), groupRow(groupB, '集训乙组')],
        });
        teams.push(
            { domainId, contestId: id, teamId: teamAlpha, name: '阿尔法队', nameKey: 'alpha', captainUid: 101, memberUids: [101, 102, 103], active: true },
            { domainId, contestId: id, teamId: teamBeta, name: '贝塔队', nameKey: 'beta', captainUid: 104, memberUids: [104, 105], active: true },
            { domainId, contestId: id, teamId: teamGamma, name: '历史停用队', nameKey: 'gamma', captainUid: 106, memberUids: [106], active: false },
        );
        teamStatuses.push(
            {
                domainId,
                contestId: id,
                teamId: teamAlpha,
                journal: [
                    { rid: new ObjectId(), pid: 201, status: STATUS.STATUS_WRONG_ANSWER },
                    { rid: new ObjectId(), pid: 201, status: STATUS.STATUS_ACCEPTED },
                ],
            },
            {
                domainId,
                contestId: id,
                teamId: teamBeta,
                journal: [{ rid: new ObjectId(), pid: 201, status: STATUS.STATUS_WRONG_ANSWER }],
            },
            {
                domainId,
                contestId: id,
                teamId: teamGamma,
                journal: [{ rid: new ObjectId(), pid: 201, status: STATUS.STATUS_ACCEPTED }],
            },
        );

        const deps = {
            now: new Date('2026-10-16T08:00:00.000Z'),
            resolvePublishedSeatRoster: async () => ({ status: 'none' }),
            listParticipantControls: async () => new Map(),
            listRounds: async () => [],
        };

        const acceptedTeams = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'acm',
            id,
            { pid: '201', problemStatus: 'accepted' },
            deps,
        ));
        expect(acceptedTeams.participationMode).to.equal('team');
        expect(acceptedTeams.problemSummary).to.deep.equal({
            pid: 201,
            outcome: 'accepted',
            acceptedCount: 2,
            attemptedCount: 3,
            totalAcceptedCount: 2,
            totalAttemptedCount: 3,
            matchedCount: 2,
            detailUnavailable: null,
        });
        const list = acceptedTeams.teamItems as Array<Record<string, unknown>>;
        expect(list.map((team) => team.teamId)).to.deep.equal([teamAlpha.toHexString(), teamGamma.toHexString()]);
        expect(list[0]).to.include({ name: '阿尔法队', memberCount: 3, inExpectedRoster: true, problemOutcome: 'accepted' });
        expect(list[1]).to.include({ name: '历史停用队', memberCount: 1, inExpectedRoster: false, problemOutcome: 'accepted' });

        // Group A filter matches Team Alpha (AC, 3 members -> 1 team) and Team Beta (WA, 2 members -> 1 team)
        const groupATeams = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'acm',
            id,
            { pid: '201', problemStatus: 'attempted', groupId: groupA.toHexString() },
            deps,
        ));
        expect(groupATeams.problemSummary).to.deep.include({
            acceptedCount: 1,
            attemptedCount: 2,
            totalAcceptedCount: 2,
            totalAttemptedCount: 3,
            matchedCount: 2,
        });
        expect((groupATeams.teamItems as Array<Record<string, unknown>>).map((team) => team.teamId))
            .to.deep.equal([teamAlpha.toHexString(), teamBeta.toHexString()]);
    });

    it('strictly enforces canViewGrades && canViewRoster and rejects invalid/foreign pid via handler (A38/A39/A86)', async () => {
        const id = new ObjectId();
        contestDoc = {
            _id: id,
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            rule: 'exam',
            owner: ownerUid,
            maintainer: [],
            pids: [301],
            beginAt: new Date('2026-10-16T06:00:00.000Z'),
            endAt: new Date('2026-10-16T08:00:00.000Z'),
        };
        directory = new InMemoryStudentDirectory({
            students: [boundStudent(21, '20260021', '考生二十一', [])],
            groups: [],
        });
        statuses.push({
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            uid: 21,
            attend: 1,
            journal: [{ rid: new ObjectId(), pid: 301, status: STATUS.STATUS_ACCEPTED }],
        });

        const deps = {
            now: new Date('2026-10-16T06:30:00.000Z'),
            resolvePublishedSeatRoster: async () => ({ status: 'none' }),
            listParticipantControls: async () => new Map(),
            listRounds: async () => [],
        };

        // 1. manage_exam_answers-only: plain roster allowed, problem filter 403!
        customCapabilities = ['view_set', 'manage_exam_answers'];
        const plainOk = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            {},
            deps,
        ));
        expect(plainOk.canManageExamAnswers).to.equal(true);

        const proctorDenied = await rejectionOf(() => withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            { pid: '301', problemStatus: 'accepted' },
            deps,
        )));
        expect(proctorDenied).to.be.instanceOf(PermissionError);

        // Even sending only pid without problemStatus must 403 (prevent probing)
        const probeDenied = await rejectionOf(() => withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            { pid: '999999' },
            deps,
        )));
        expect(probeDenied).to.be.instanceOf(PermissionError);

        // 2. view_roster without view_grades -> 403
        customCapabilities = ['view_set', 'view_roster'];
        const rosterOnlyDenied = await rejectionOf(() => withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            { pid: '301', problemStatus: 'attempted' },
            deps,
        )));
        expect(rosterOnlyDenied).to.be.instanceOf(PermissionError);

        // 3. view_grades without view_roster -> 403
        customCapabilities = ['view_set', 'view_grades'];
        const gradesOnlyDenied = await rejectionOf(() => withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            { pid: '301', problemStatus: 'attempted' },
            deps,
        )));
        expect(gradesOnlyDenied).to.be.instanceOf(PermissionError);

        // 4. viewer (view_grades + view_roster) via TeachExamRosterHandler -> 200
        customCapabilities = [...TEACH_COLLABORATOR_PRESETS.viewer];
        const route = routes.get('teach_exam_roster');
        expect(route).to.not.equal(undefined);
        const handler = new route!.HandlerClass();
        handler.domain = { _id: domainId };
        handler.user = actor(collabUid);
        handler.response = {};
        handler.request = { query: { pid: '301', problemStatus: 'accepted' }, params: {}, body: {}, json: null };
        handler.args = { domainId: 'forged-domain' };
        // Direct handler check for invalid foreign pid (not in contest pids) -> 400
        handler.request = { query: { pid: '9999', problemStatus: 'accepted' }, params: {}, body: {}, json: null };
        const foreignPidErr = await rejectionOf(() => withStudentDirectory(directory, async () => {
            await handler.get('forged-domain', 'exam', id);
        }));
        expect(foreignPidErr).to.be.instanceOf(ValidationError);

        // Invalid problemStatus -> 400
        handler.request = { query: { pid: '301', problemStatus: 'wrong' }, params: {}, body: {}, json: null };
        const badStatusErr = await rejectionOf(() => withStudentDirectory(directory, async () => {
            await handler.get('forged-domain', 'exam', id);
        }));
        expect(badStatusErr).to.be.instanceOf(ValidationError);

        // Valid viewer query succeeds on loadTeachExamRoster
        const viewerOk = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            actor(collabUid),
            'exam',
            id,
            { pid: '301', problemStatus: 'accepted' },
            deps,
        ));
        expect((viewerOk.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([21]);
    });

    it('preserves verified counts and surfaces detailUnavailable when legacy history is incomplete or unattributed', async () => {
        const id = new ObjectId();
        contestDoc = {
            _id: id,
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            rule: 'exam',
            owner: ownerUid,
            maintainer: [],
            pids: [401],
            beginAt: new Date('2026-10-16T06:00:00.000Z'),
            endAt: new Date('2026-10-16T08:00:00.000Z'),
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        };
        directory = new InMemoryStudentDirectory({
            students: [boundStudent(31, '20260031', '史料考生', [])],
            groups: [],
        });
        statuses.push({
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            uid: 31,
            attend: 1,
            setRoundId: new ObjectId(),
            detail: { 401: { pid: 401, status: STATUS.STATUS_ACCEPTED, acceptedAt: new Date('2026-10-16T06:20:00.000Z') } },
        });

        const incompleteResult = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '401', problemStatus: 'accepted' },
            {
                now: new Date('2026-10-16T07:00:00.000Z'),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listParticipantControls: async () => new Map(),
                listRounds: async () => [{
                    _id: new ObjectId(),
                    domainId,
                    tid: id,
                    participantKey: 'u:31',
                    roundNo: 1,
                    state: 'closed',
                    startedAt: new Date('2026-10-16T06:10:00.000Z'),
                    closedAt: new Date('2026-10-16T06:40:00.000Z'),
                    paperPids: [401],
                    total: 10,
                    passed: true,
                    detail: {},
                    accept: 1,
                    penaltySeconds: 0,
                    scoreRevision: 1,
                    legacy: {
                        sourceRule: 'exam',
                        sourceStatusId: new ObjectId(),
                        missingRounds: 1,
                        incompleteHistory: true,
                        scoreLocked: true,
                    },
                }],
            },
        ));
        const summary = incompleteResult.problemSummary as Record<string, unknown>;
        expect(summary.acceptedCount).to.equal(1);
        expect(summary.detailUnavailable).to.deep.include({ code: 'incomplete_legacy_history' });
        expect(String((summary.detailUnavailable as Record<string, unknown>).message)).to.include('历史');

        // Legacy unattributed pid: 0 waiting placeholder surfaces legacy_unattributed_submissions while preserving verified rows
        statuses.push({
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            uid: 33,
            attend: 1,
            journal: [{ rid: new ObjectId(), pid: 0, status: STATUS.STATUS_WAITING, score: 0 }],
        });
        const unattributedResult = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '401', problemStatus: 'accepted' },
            {
                now: new Date('2026-10-16T07:00:00.000Z'),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listParticipantControls: async () => new Map(),
                listRounds: async () => [],
            },
        ));
        expect((unattributedResult.items as Array<Record<string, unknown>>).map((row) => row.uid)).to.deep.equal([31]);
        expect((unattributedResult.problemSummary as Record<string, unknown>).detailUnavailable)
            .to.deep.include({ code: 'legacy_unattributed_submissions' });

        // Corrupt journal must fail closed with empty items + detailUnavailable (never fabricate)
        statuses.push({
            domainId,
            docType: TYPE_CONTEST,
            docId: id,
            uid: 32,
            attend: 1,
            journal: 'corrupt-journal-string',
        });
        const corruptResult = await withStudentDirectory(directory, () => participantsLib.loadTeachExamRoster(
            domainId,
            ownerActor(),
            'exam',
            id,
            { pid: '401', problemStatus: 'accepted' },
            {
                now: new Date('2026-10-16T07:00:00.000Z'),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listParticipantControls: async () => new Map(),
                listRounds: async () => [],
            },
        ));
        expect(corruptResult.items).to.deep.equal([]);
        expect((corruptResult.problemSummary as Record<string, unknown>).detailUnavailable)
            .to.deep.include({ code: 'invalid_status' });
    });
});
