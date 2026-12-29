import assert from 'node:assert/strict';
import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM, PRIV } from '@hydrooj/common';
import { isRecord } from '@hydrooj/common/object-guards';
import { get, param, post, query, route } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { ObjectId } from 'mongodb';
import { ContestNotFoundError, PermissionError, PrivilegeError, TrainingNotFoundError, ValidationError } from '../src/error';
import { createKeyedGate, withCodeGate } from '../src/lib/code-gate';
import { parseTeachSchoolShared, readProblemSchoolBank } from '../src/lib/teach-fields';
import { isProblemSetKind, problemSetKindClause, withProblemSetKind } from '../src/lib/training-kind';
import { teachRoutes } from './helpers/teach-routes';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown> } };
hydroHost.Hydro ||= { model: {} };
hydroHost.Hydro.model ||= {};
hydroHost.Hydro.model.mindmap = {
    async hasPublishedPublicMindmapNode() {
        return true;
    },
};

const DOMAIN = 'school-scope-domain';
const TYPE_PROBLEM = 10;
const TYPE_CONTEST = 30;
const TYPE_TRAINING = 40;

const SCHOOL_A = new ObjectId('64b0000000000000000000a1');
const SCHOOL_B = new ObjectId('64b0000000000000000000b2');
const SCHOOL_C = new ObjectId('64b0000000000000000000c3');
const SCHOOL_UNKNOWN = new ObjectId('64b0000000000000000000ff');

const OWNER_SCHOOL_A = 10;
const OWNER_MULTI_AB = 11;
const OWNER_NO_SCHOOL = 12;
const TEACHER_SCHOOL_A = 20;
const TEACHER_SCHOOL_B = 21;
const TEACHER_NO_SCHOOL = 22;
const ADMIN_UID = 2;

const USER_NAMES: Record<number, string> = {
    [OWNER_SCHOOL_A]: '甲校老师',
    [OWNER_MULTI_AB]: '双校老师',
    [OWNER_NO_SCHOOL]: '无校老师',
    [TEACHER_SCHOOL_A]: '同校复制者',
    [TEACHER_SCHOOL_B]: '异校老师',
    [TEACHER_NO_SCHOOL]: '无校复制者',
    [ADMIN_UID]: '系统管理员',
};

interface TestActor {
    _id: number;
    uname: string;
    parentSchoolId?: ObjectId[];
    own: (doc: { owner: number; maintainer?: number[] }, exact?: boolean) => boolean;
    hasPerm: (...perm: bigint[]) => boolean;
    hasPriv: (...priv: number[]) => boolean;
    _problemAclLoaded: boolean;
    _pidNamespaceAclLoaded: boolean;
    _problemAclDomainId: string;
    _pidNamespaceAclDomainId: string;
    _aclFencedPids: Set<number>;
    _maintainedPids: Set<number>;
    _authoredPids: Set<number>;
    _dataContributionPids: Set<number>;
    _tagContributionPids: Set<number>;
    _pidNamespaceManagerIds: Set<string>;
    _pidNamespaceEditAllIds: Set<string>;
    _ownsLegacyProblems: boolean;
}

const schoolsFixture = [
    { _id: SCHOOL_A, domainId: DOMAIN, name: '第一中学', staffUids: [OWNER_SCHOOL_A, OWNER_MULTI_AB, TEACHER_SCHOOL_A] },
    { _id: SCHOOL_B, domainId: DOMAIN, name: '第二中学', staffUids: [OWNER_MULTI_AB, TEACHER_SCHOOL_B] },
    { _id: SCHOOL_C, domainId: DOMAIN, name: '第三中学', staffUids: [] as number[] },
];

const contests = new Map<string, Record<string, unknown>>();
const trainings = new Map<string, Record<string, unknown>>();
const problems = new Map<number, Record<string, unknown>>();
const writeTrace: Array<{ kind: string; id: string; value?: unknown }> = [];

function idHex(value: unknown): string {
    if (value instanceof ObjectId) return value.toHexString();
    if (typeof value === 'string') return value.toLowerCase();
    return '';
}

function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
    if (left instanceof ObjectId && typeof right === 'string') return left.toHexString() === right.toLowerCase();
    if (typeof left === 'string' && right instanceof ObjectId) return left.toLowerCase() === right.toHexString();
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return Object.is(left, right);
}

function getPath(doc: Record<string, unknown>, path: string): unknown {
    let current: unknown = doc;
    for (const part of path.split('.')) {
        if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
        current = current[part];
    }
    return current;
}

function isOperator(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) return false;
    const keys = Object.keys(value);
    return keys.length > 0 && keys.every((key) => key.startsWith('$'));
}

function matchesValue(actual: unknown, expected: unknown): boolean {
    if (isOperator(expected)) {
        for (const [op, rhs] of Object.entries(expected)) {
            if (op === '$exists') {
                if ((actual !== undefined) !== Boolean(rhs)) return false;
                continue;
            }
            if (op === '$ne') {
                const values = Array.isArray(actual) ? actual : [actual];
                if (values.some((item) => sameValue(item, rhs))) return false;
                continue;
            }
            if (op === '$in' || op === '$nin') {
                if (!Array.isArray(rhs)) return false;
                const values = Array.isArray(actual) ? actual : [actual];
                const hit = values.some((item) => rhs.some((cand) => sameValue(item, cand)));
                if (op === '$in' ? !hit : hit) return false;
                continue;
            }
            if (op === '$lt' || op === '$gt' || op === '$lte' || op === '$gte') {
                const a = actual instanceof Date ? actual.getTime() : Number(actual);
                const b = rhs instanceof Date ? rhs.getTime() : Number(rhs);
                if (op === '$lt' && !(a < b)) return false;
                if (op === '$gt' && !(a > b)) return false;
                if (op === '$lte' && !(a <= b)) return false;
                if (op === '$gte' && !(a >= b)) return false;
                continue;
            }
            return false;
        }
        return true;
    }
    if (Array.isArray(actual) && !Array.isArray(expected)) {
        return actual.some((item) => sameValue(item, expected));
    }
    return sameValue(actual, expected);
}

function matchesQuery(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, value] of Object.entries(filter)) {
        if (key === '$or') {
            if (!Array.isArray(value) || !value.some((item) => isRecord(item) && matchesQuery(doc, item))) return false;
            continue;
        }
        if (key === '$and') {
            if (!Array.isArray(value) || !value.every((item) => isRecord(item) && matchesQuery(doc, item))) return false;
            continue;
        }
        if (!matchesValue(getPath(doc, key), value)) return false;
    }
    return true;
}

function cursorFor(rows: Record<string, unknown>[]) {
    let list = rows.map((row) => ({ ...row }));
    const cursor = {
        sort(spec: Record<string, number>) {
            list = [...list].sort((left, right) => {
                for (const [key, dir] of Object.entries(spec)) {
                    const a = idHex(getPath(left, key));
                    const b = idHex(getPath(right, key));
                    if (a === b) continue;
                    return (a < b ? -1 : 1) * dir;
                }
                return 0;
            });
            return cursor;
        },
        limit(count: number) {
            list = list.slice(0, count);
            return cursor;
        },
        project() {
            return cursor;
        },
        async toArray() {
            return list;
        },
    };
    return cursor;
}

const documentApi = {
    TYPE_PROBLEM,
    TYPE_CONTEST,
    TYPE_TRAINING,
    getMulti(domainId: string, docType: number, filter: Record<string, unknown> = {}) {
        const source = docType === TYPE_PROBLEM
            ? [...problems.values()]
            : docType === TYPE_TRAINING
                ? [...trainings.values()]
                : [...contests.values()];
        return cursorFor(source.filter((row) => matchesQuery(row, { domainId, docType, ...filter })));
    },
    async count(domainId: string, docType: number, filter: Record<string, unknown> = {}) {
        return (await this.getMulti(domainId, docType, filter).toArray()).length;
    },
    async countStatus() {
        return 0;
    },
    async set(domainId: string, docType: number, id: unknown, $set?: Record<string, unknown>, $unset?: Record<string, unknown>) {
        const key = idHex(id);
        const table = docType === TYPE_TRAINING ? trainings : contests;
        const doc = table.get(key);
        if (!doc || doc.domainId !== domainId) return null;
        if ($set) {
            Object.assign(doc, $set);
            if (Object.hasOwn($set, 'schoolShared')) {
                writeTrace.push({ kind: 'set', id: key, value: $set.schoolShared });
            }
        }
        if ($unset) {
            for (const field of Object.keys($unset)) {
                delete doc[field];
                if (field === 'schoolShared') writeTrace.push({ kind: 'unset', id: key });
            }
        }
        return doc;
    },
};

const contestApi = {
    RULES: {
        acm: {},
        oi: {},
        ioi: {},
        ledo: {},
        strictioi: {},
        exam: {},
        homework: { hidden: true },
    },
    async get(domainId: string, id: unknown) {
        const doc = contests.get(idHex(id));
        if (!doc || doc.domainId !== domainId) throw new ContestNotFoundError(domainId, id);
        return doc;
    },
    getMulti(domainId: string, filter: Record<string, unknown> = {}) {
        return documentApi.getMulti(domainId, TYPE_CONTEST, filter);
    },
    count(domainId: string, filter: Record<string, unknown> = {}) {
        return documentApi.count(domainId, TYPE_CONTEST, filter);
    },
};

const trainingApi = {
    isProblemSetKind,
    problemSetKindClause,
    withProblemSetKind,
    async get(domainId: string, id: unknown) {
        const doc = trainings.get(idHex(id));
        if (!doc || doc.domainId !== domainId) throw new TrainingNotFoundError(domainId, id);
        return doc;
    },
    async edit(domainId: string, id: unknown, $set?: Record<string, unknown>, $unset?: Record<string, unknown>) {
        return documentApi.set(domainId, TYPE_TRAINING, id, $set, $unset);
    },
    getMulti(domainId: string, filter: Record<string, unknown> = {}) {
        return documentApi.getMulti(domainId, TYPE_TRAINING, filter);
    },
    count(domainId: string, filter: Record<string, unknown> = {}) {
        return documentApi.count(domainId, TYPE_TRAINING, filter);
    },
};

const userApi = {
    async getById(_domainId: string, uid: number) {
        const uname = USER_NAMES[uid];
        return uname ? { _id: uid, uname } : null;
    },
    async getList(_domainId: string, uids: readonly number[]) {
        const out: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) {
            if (USER_NAMES[uid]) out[uid] = { _id: uid, uname: USER_NAMES[uid] };
        }
        return out;
    },
};

const problemApi = {
    getListStatus: async () => ({}),
};

const schoolBankApi = {
    isProblemInSchoolBank(pdoc: { schoolBank?: unknown }) {
        return readProblemSchoolBank(pdoc.schoolBank) !== null;
    },
    canToggleProblemSchoolBank(
        actor: { _id: number; hasPriv: (...priv: number[]) => boolean },
        pdoc: { owner?: unknown; authoringMode?: unknown },
    ) {
        if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
        return pdoc.owner === actor._id && pdoc.authoringMode !== 'managed';
    },
    async setProblemSchoolBank(_domainId: string, actor: { _id: number }, docIds: number[], shared: boolean) {
        writeTrace.push({ kind: 'bank', id: docIds.join(','), value: shared });
        for (const docId of docIds) {
            const pdoc = problems.get(docId);
            if (!pdoc) continue;
            if (shared) pdoc.schoolBank = { sharedBy: actor._id, sharedAt: new Date() };
            else delete pdoc.schoolBank;
        }
        return { changed: docIds, unchanged: [] as number[] };
    },
};

const directoryApi = {
    async listSchools(domainId: string) {
        return schoolsFixture.filter((school) => school.domainId === domainId);
    },
    async getSchool(domainId: string, id: ObjectId) {
        return schoolsFixture.find((school) => school.domainId === domainId && school._id.equals(id)) ?? null;
    },
    async listUserGroups() {
        return [];
    },
    async findStudentByUserId() {
        return null;
    },
    async findStudentsByUserIds() {
        return {};
    },
    async searchBoundStudents() {
        return [];
    },
    async findBoundStudentsByGroupIds() {
        return [];
    },
    async findStudentsByGroupIds() {
        return [];
    },
    async loadExamRosterUserbindSnapshot() {
        throw new Error('unused');
    },
    async lookupStudent() {
        return { found: false, eligibleContestIds: [] as ObjectId[] };
    },
};

class BaseTestHandler {
    user: TestActor = makeActor(0, [], []);

    domain = { _id: DOMAIN };

    response: { body?: unknown; template: string | null } = { template: null };

    request = {
        json: true,
        method: 'GET',
        body: {} as Record<string, unknown>,
        query: {} as Record<string, unknown>,
        params: {} as Record<string, string>,
        headers: {} as Record<string, string>,
    };

    args: Record<string, unknown> = {};

    session: Record<string, unknown> = {};

    checkPriv(...privs: number[]) {
        if (!this.user.hasPriv(...privs)) throw new PrivilegeError(...privs);
    }

    checkPerm(...perms: bigint[]) {
        if (!this.user.hasPerm(...perms)) throw new PermissionError(...perms);
    }
}

const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

function installStub(relativePath: string, exports: Record<string, unknown>): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
    requireFromTest.cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports,
    } as NodeModule;
}

function clearModule(relativePath: string): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
    delete requireFromTest.cache[resolved];
}

installStub('../src/service/db.ts', {
    collection: () => ({
        find: () => {
            const empty = { sort: () => empty, limit: () => empty, next: async () => null, toArray: async () => [] };
            return empty;
        },
    }),
});
installStub('../src/model/document.ts', { __esModule: true, ...documentApi, default: documentApi });
installStub('../src/model/contest.ts', { __esModule: true, ...contestApi, default: contestApi });
installStub('../src/model/training.ts', { __esModule: true, ...trainingApi, default: trainingApi });
installStub('../src/model/user.ts', { __esModule: true, ...userApi, default: userApi });
installStub('../src/model/problem.ts', { __esModule: true, ...problemApi, default: problemApi });
installStub('../src/model/problem-school-bank.ts', { __esModule: true, ...schoolBankApi, default: schoolBankApi });
installStub('../src/handler/problem-reference.ts', { __esModule: true, getVisibleReferencedProblems: async () => ({}) });
installStub('../src/service/student-directory.ts', {
    __esModule: true,
    studentDirectory: () => directoryApi,
    registerStudentDirectory() {},
    withStudentDirectory: async (_a: unknown, fn: () => Promise<unknown>) => fn(),
});
installStub('../src/service/server.ts', {
    __esModule: true,
    Handler: BaseTestHandler,
    param,
    post,
    get,
    query,
    route,
    Types,
});

clearModule('../src/lib/staff-school-scope.ts');
clearModule('../src/lib/teach-access.ts');
clearModule('../src/lib/teach-copy.ts');
clearModule('../src/model/teach-share.ts');
clearModule('../src/handler/teach-share.ts');
clearModule('../src/handler/teach-list.ts');

const teachShareModel = requireFromTest('../src/model/teach-share.ts') as typeof import('../src/model/teach-share');
const teachShareRoutes = teachRoutes<BaseTestHandler & { get: (a: Record<string, unknown>) => Promise<void>; post: (a: Record<string, unknown>) => Promise<void> }>(
    requireFromTest('../src/handler/teach-share.ts'),
);
const teachListRoutes = teachRoutes<BaseTestHandler & { get: (a: Record<string, unknown>) => Promise<void> }>(
    requireFromTest('../src/handler/teach-list.ts'),
);
const teachCopy = requireFromTest('../src/lib/teach-copy.ts') as typeof import('../src/lib/teach-copy');

after(() => {
    for (const item of replaced.reverse()) {
        if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
        else delete requireFromTest.cache[item.resolved];
    }
});

function makeActor(
    uid: number,
    perms: readonly bigint[],
    privs: readonly number[],
    parentSchoolId?: ObjectId[],
): TestActor {
    const permSet = new Set<bigint>(perms);
    const privSet = new Set<number>(privs);
    return {
        _id: uid,
        uname: USER_NAMES[uid] ?? `用户${uid}`,
        ...(parentSchoolId ? { parentSchoolId } : {}),
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => permSet.has(perm)),
        hasPriv: (...wanted: number[]) => wanted.some((priv) => privSet.has(priv)),
        own: (doc, exact) => (exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer ?? []).includes(uid)),
        _problemAclLoaded: true,
        _pidNamespaceAclLoaded: true,
        _problemAclDomainId: DOMAIN,
        _pidNamespaceAclDomainId: DOMAIN,
        _aclFencedPids: new Set(),
        _maintainedPids: new Set(),
        _authoredPids: new Set(),
        _dataContributionPids: new Set(),
        _tagContributionPids: new Set(),
        _pidNamespaceManagerIds: new Set(),
        _pidNamespaceEditAllIds: new Set(),
        _ownsLegacyProblems: false,
    };
}

const fullTeacherPerms = [
    PERM.PERM_CREATE_HOMEWORK,
    PERM.PERM_EDIT_HOMEWORK_SELF,
    PERM.PERM_CREATE_CONTEST,
    PERM.PERM_EDIT_CONTEST_SELF,
    PERM.PERM_CREATE_TRAINING,
    PERM.PERM_EDIT_TRAINING_SELF,
    PERM.PERM_CREATE_PROBLEM,
    PERM.PERM_VIEW_PROBLEM_BANK,
];

const ownerSchoolA = makeActor(OWNER_SCHOOL_A, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const ownerMultiAB = makeActor(OWNER_MULTI_AB, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const ownerNoSchool = makeActor(OWNER_NO_SCHOOL, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const teacherSchoolA = makeActor(TEACHER_SCHOOL_A, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const teacherSchoolB = makeActor(TEACHER_SCHOOL_B, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const teacherNoSchool = makeActor(TEACHER_NO_SCHOOL, fullTeacherPerms, [PRIV.PRIV_USER_PROFILE]);
const systemAdmin = makeActor(ADMIN_UID, [], [PRIV.PRIV_USER_PROFILE, PRIV.PRIV_EDIT_SYSTEM]);

function putHomework(owner: number, extra: Record<string, unknown> = {}): ObjectId {
    const id = new ObjectId();
    contests.set(id.toHexString(), {
        domainId: DOMAIN,
        docType: TYPE_CONTEST,
        _id: id,
        docId: id,
        owner,
        maintainer: [],
        rule: 'homework',
        title: `作业-${id.toHexString().slice(-4)}`,
        content: '',
        pids: [],
        beginAt: new Date('2026-10-01T00:00:00.000Z'),
        endAt: new Date('2026-10-31T00:00:00.000Z'),
        penaltySince: new Date('2026-10-31T00:00:00.000Z'),
        participantScopeMode: 'none',
        ...extra,
    });
    return id;
}

function putPractice(owner: number, extra: Record<string, unknown> = {}): ObjectId {
    const id = new ObjectId();
    trainings.set(id.toHexString(), {
        domainId: DOMAIN,
        docType: TYPE_TRAINING,
        _id: id,
        docId: id,
        owner,
        maintainer: [],
        kind: 'problem_set',
        title: `练习-${id.toHexString().slice(-4)}`,
        content: '',
        description: '',
        dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [] }],
        problemSetAudience: { public: true, groupIds: [] },
        ...extra,
    });
    return id;
}

async function callShare(method: 'get' | 'post', actor: TestActor, type: string, id: ObjectId, body?: Record<string, unknown>) {
    const found = teachShareRoutes.routeNamed('teach_share');
    const handler = new found.HandlerClass();
    handler.user = actor;
    handler.domain = { _id: DOMAIN };
    handler.request = {
        json: true,
        method: method.toUpperCase(),
        body: body ?? {},
        query: {},
        params: { type, id: id.toHexString() },
        headers: {},
    };
    handler.args = { domainId: DOMAIN, type, id: id.toHexString(), ...(body ?? {}) };
    await handler[method](handler.args);
    return handler.response.body as import('../src/model/teach-share').TeachShareState;
}

async function callSharedList(actor: TestActor, extra: Record<string, unknown> = {}) {
    const found = teachListRoutes.routeNamed('teach_main');
    const handler = new found.HandlerClass();
    handler.user = actor;
    handler.domain = { _id: DOMAIN };
    handler.args = { domainId: DOMAIN, scope: 'shared', ...extra };
    await handler.get(handler.args);
    return handler.response.body as Record<string, unknown>;
}

beforeEach(() => {
    contests.clear();
    trainings.clear();
    problems.clear();
    writeTrace.length = 0;
});

describe('W1 school-scoped container sharing', { concurrency: false }, () => {
    it('blocks non-admin teachers with no bound school with NO_STAFF_SCHOOL_FOR_SHARE and zero writes, while still allowing unshare', async () => {
        problems.set(11, {
            domainId: DOMAIN,
            docType: TYPE_PROBLEM,
            docId: 11,
            pid: 'H11',
            title: '隐藏题',
            owner: OWNER_NO_SCHOOL,
            hidden: true,
        });
        const tid = putHomework(OWNER_NO_SCHOOL, { pids: [11] });

        const state = await callShare('get', ownerNoSchool, 'homework', tid);
        assert.equal(state.canShare, true);
        assert.equal(state.actorHasSchool, false);
        assert.equal(state.isSystemAdmin, false);
        assert.deepEqual(state.availableSchools, []);

        await assert.rejects(
            () => callShare('post', ownerNoSchool, 'homework', tid, {
                shared: true,
                shareOwnProblems: true,
                expectedOwnDocIds: [11],
            }),
            (error: unknown) => {
                assert.ok(error instanceof ValidationError);
                assert.equal(error.name, teachShareModel.NO_STAFF_SCHOOL_FOR_SHARE);
                assert.ok(error instanceof teachShareModel.NoStaffSchoolForShareError);
                return true;
            },
        );
        assert.equal(writeTrace.length, 0);
        assert.equal(problems.get(11)?.schoolBank, undefined);

        // Even if previously shared (legacy), unbound owner can always turn sharing OFF.
        const legacyTid = putHomework(OWNER_NO_SCHOOL, {
            schoolShared: { sharedBy: OWNER_NO_SCHOOL, sharedAt: new Date('2026-10-01T00:00:00.000Z') },
        });
        const stopped = await callShare('post', ownerNoSchool, 'homework', legacyTid, { shared: false });
        assert.equal(stopped.shared, null);
        assert.equal(contests.get(legacyTid.toHexString())?.schoolShared, undefined);
    });

    it('defaults multi-school teachers to all bound schools, supports valid subsets, and rejects out-of-scope schools', async () => {
        const tid = putHomework(OWNER_MULTI_AB);

        const initial = await callShare('get', ownerMultiAB, 'homework', tid);
        assert.equal(initial.actorHasSchool, true);
        assert.deepEqual(initial.availableSchools, [
            { id: SCHOOL_A.toHexString(), name: '第一中学' },
            { id: SCHOOL_B.toHexString(), name: '第二中学' },
        ]);

        // Out-of-scope school C rejected with zero writes.
        await assert.rejects(
            () => callShare('post', ownerMultiAB, 'homework', tid, {
                shared: true,
                schoolIds: [SCHOOL_A.toHexString(), SCHOOL_C.toHexString()],
            }),
            (error: unknown) => error instanceof ValidationError,
        );
        assert.equal(writeTrace.length, 0);

        // Default (no schoolIds in body) writes all bound schools sorted by hex.
        const allBound = await callShare('post', ownerMultiAB, 'homework', tid, { shared: true });
        assert.deepEqual(allBound.shared?.schoolIds, [SCHOOL_A.toHexString(), SCHOOL_B.toHexString()]);
        assert.deepEqual(allBound.shared?.schoolNames, ['第一中学', '第二中学']);
        assert.equal(allBound.shared?.legacyUnscoped, false);

        const storedAll = parseTeachSchoolShared(contests.get(tid.toHexString())?.schoolShared);
        assert.deepEqual(storedAll?.schoolIds?.map((id) => id.toHexString()), [
            SCHOOL_A.toHexString(),
            SCHOOL_B.toHexString(),
        ]);

        // Explicit subset updates schoolShared.schoolIds.
        const subset = await callShare('post', ownerMultiAB, 'homework', tid, {
            shared: true,
            schoolIds: [SCHOOL_B.toHexString()],
        });
        assert.deepEqual(subset.shared?.schoolIds, [SCHOOL_B.toHexString()]);
        assert.deepEqual(subset.shared?.schoolNames, ['第二中学']);
    });

    it('requires system admins to pick a non-empty list of valid domain schools', async () => {
        const tid = putHomework(OWNER_NO_SCHOOL);

        const state = await callShare('get', systemAdmin, 'homework', tid);
        assert.equal(state.isSystemAdmin, true);
        assert.equal(state.availableSchools.length, 3);

        await assert.rejects(
            () => callShare('post', systemAdmin, 'homework', tid, { shared: true }),
            (error: unknown) => error instanceof ValidationError,
        );
        await assert.rejects(
            () => callShare('post', systemAdmin, 'homework', tid, { shared: true, schoolIds: [] }),
            (error: unknown) => error instanceof ValidationError,
        );
        await assert.rejects(
            () => callShare('post', systemAdmin, 'homework', tid, { shared: true, schoolIds: [SCHOOL_UNKNOWN.toHexString()] }),
            (error: unknown) => error instanceof ValidationError,
        );
        assert.equal(writeTrace.length, 0);

        const saved = await callShare('post', systemAdmin, 'homework', tid, {
            shared: true,
            schoolIds: [SCHOOL_B.toHexString(), SCHOOL_A.toHexString()],
        });
        assert.deepEqual(saved.shared?.schoolIds, [SCHOOL_A.toHexString(), SCHOOL_B.toHexString()]);
    });

    it('keeps legacy unscoped schoolShared read-only compatible without backfill, and upgrades only on explicit save', async () => {
        const legacyAt = new Date('2026-09-01T00:00:00.000Z');
        const tid = putHomework(OWNER_SCHOOL_A, {
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt: legacyAt },
        });

        const readOnly = await callShare('get', ownerSchoolA, 'homework', tid);
        assert.equal(readOnly.shared?.legacyUnscoped, true);
        assert.deepEqual(readOnly.shared?.schoolIds, []);
        assert.equal(writeTrace.length, 0);
        assert.equal(Object.hasOwn(contests.get(tid.toHexString())?.schoolShared as object, 'schoolIds'), false);

        const confirmed = await callShare('post', ownerSchoolA, 'homework', tid, { shared: true });
        assert.equal(confirmed.shared?.legacyUnscoped, false);
        assert.deepEqual(confirmed.shared?.schoolIds, [SCHOOL_A.toHexString()]);
    });

    it('isolates scope=shared list and calendar by schoolIds while allowing admin and legacy unscoped docs', async () => {
        const sharedAt = new Date('2026-10-02T00:00:00.000Z');
        const hwSchoolA = putHomework(OWNER_SCHOOL_A, {
            title: '仅甲校作业',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt, schoolIds: [SCHOOL_A] },
        });
        const hwSchoolB = putHomework(OWNER_MULTI_AB, {
            title: '仅乙校作业',
            schoolShared: { sharedBy: OWNER_MULTI_AB, sharedAt, schoolIds: [SCHOOL_B] },
        });
        const hwSchoolAB = putHomework(OWNER_MULTI_AB, {
            title: '甲乙共享作业',
            schoolShared: { sharedBy: OWNER_MULTI_AB, sharedAt, schoolIds: [SCHOOL_A, SCHOOL_B] },
        });
        const hwLegacy = putHomework(OWNER_SCHOOL_A, {
            title: '历史未限定作业',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt },
        });
        const prSchoolA = putPractice(OWNER_SCHOOL_A, {
            title: '仅甲校练习',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt, schoolIds: [SCHOOL_A] },
        });
        const prSchoolB = putPractice(OWNER_MULTI_AB, {
            title: '仅乙校练习',
            schoolShared: { sharedBy: OWNER_MULTI_AB, sharedAt, schoolIds: [SCHOOL_B] },
        });
        const prLegacy = putPractice(OWNER_SCHOOL_A, {
            title: '历史未限定练习',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt },
        });

        const idsOf = (body: Record<string, unknown>) =>
            (body.sharedRows as Array<{ id: string }>).map((row) => row.id).sort();

        // School A teacher sees School A, A+B, and legacy (NOT School B only).
        const listA = await callSharedList(teacherSchoolA);
        assert.deepEqual(idsOf(listA), [
            hwSchoolA.toHexString(),
            hwSchoolAB.toHexString(),
            hwLegacy.toHexString(),
            prSchoolA.toHexString(),
            prLegacy.toHexString(),
        ].sort());

        // School B teacher sees School B, A+B, and legacy (NOT School A only).
        const listB = await callSharedList(teacherSchoolB);
        assert.deepEqual(idsOf(listB), [
            hwSchoolB.toHexString(),
            hwSchoolAB.toHexString(),
            hwLegacy.toHexString(),
            prSchoolB.toHexString(),
            prLegacy.toHexString(),
        ].sort());

        // Unbound teacher sees ONLY legacy unscoped docs.
        const listUnbound = await callSharedList(teacherNoSchool);
        assert.deepEqual(idsOf(listUnbound), [
            hwLegacy.toHexString(),
            prLegacy.toHexString(),
        ].sort());

        // System admin sees ALL shared docs across all schools.
        const listAdmin = await callSharedList(systemAdmin);
        assert.deepEqual(idsOf(listAdmin), [
            hwSchoolA.toHexString(),
            hwSchoolB.toHexString(),
            hwSchoolAB.toHexString(),
            hwLegacy.toHexString(),
            prSchoolA.toHexString(),
            prSchoolB.toHexString(),
            prLegacy.toHexString(),
        ].sort());

        // Calendar view for scope=shared enforces the exact same school isolation.
        const calB = await callSharedList(teacherSchoolB, {
            view: 'calendar',
            from: '2026-10-01T00:00:00.000Z',
            to: '2026-10-31T00:00:00.000Z',
        });
        const calBIds = (calB.rows as Array<{ id: string }>).map((row) => row.id).sort();
        assert.deepEqual(calBIds, [
            hwSchoolB.toHexString(),
            hwSchoolAB.toHexString(),
            hwLegacy.toHexString(),
        ].sort());

        // No legacy document was backfilled during reads.
        assert.equal(writeTrace.length, 0);
        assert.equal(Object.hasOwn(contests.get(hwLegacy.toHexString())?.schoolShared as object, 'schoolIds'), false);
    });

    it('enforces schoolIds isolation in canReadTeachCopy, loadTeachCopySource, and recordTeachProvenance', async () => {
        const sharedAt = new Date('2026-10-02T00:00:00.000Z');
        const schoolAHwId = putHomework(OWNER_SCHOOL_A, {
            title: '甲校限定作业',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt, schoolIds: [SCHOOL_A] },
        });
        const legacyHwId = putHomework(OWNER_SCHOOL_A, {
            title: '历史兼容作业',
            schoolShared: { sharedBy: OWNER_SCHOOL_A, sharedAt },
        });
        const schoolADoc = contests.get(schoolAHwId.toHexString()) as unknown as import('../src/interface').Tdoc;

        // Pure sync canReadTeachCopy fails closed when actorSchoolScope is omitted for scoped shares.
        assert.equal(teachCopy.canReadTeachCopy(teacherSchoolA, 'homework', schoolADoc), false);
        assert.equal(teachCopy.canReadTeachCopy(teacherSchoolA, 'homework', schoolADoc, [SCHOOL_A]), true);
        assert.equal(teachCopy.canReadTeachCopy(teacherSchoolB, 'homework', schoolADoc, [SCHOOL_B]), false);
        assert.equal(teachCopy.canReadTeachCopy(systemAdmin, 'homework', schoolADoc), true);

        // Domain-aware check and loadTeachCopySource enforce school isolation.
        assert.equal(await teachCopy.canReadTeachCopyInDomain(DOMAIN, teacherSchoolA, 'homework', schoolADoc), true);
        assert.equal(await teachCopy.canReadTeachCopyInDomain(DOMAIN, teacherSchoolB, 'homework', schoolADoc), false);
        assert.equal(await teachCopy.canReadTeachCopyInDomain(DOMAIN, teacherNoSchool, 'homework', schoolADoc), false);
        assert.equal(await teachCopy.canReadTeachCopyInDomain(DOMAIN, systemAdmin, 'homework', schoolADoc), true);

        const copyA = await teachCopy.loadTeachCopySource(DOMAIN, teacherSchoolA, 'homework', schoolAHwId);
        assert.equal(copyA.title, '甲校限定作业');

        await assert.rejects(
            () => teachCopy.loadTeachCopySource(DOMAIN, teacherSchoolB, 'homework', schoolAHwId),
            (error: unknown) => error instanceof Error && error.name === 'NotFoundError',
        );
        await assert.rejects(
            () => teachCopy.loadTeachCopySource(DOMAIN, teacherNoSchool, 'homework', schoolAHwId),
            (error: unknown) => error instanceof Error && error.name === 'NotFoundError',
        );

        // Legacy unscoped share stays readable for unbound teachers.
        const copyLegacy = await teachCopy.loadTeachCopySource(DOMAIN, teacherNoSchool, 'homework', legacyHwId);
        assert.equal(copyLegacy.title, '历史兼容作业');

        // Provenance write also rejects cross-school source.
        const targetByB = putHomework(TEACHER_SCHOOL_B, { title: '乙校目标作业' });
        await assert.rejects(
            () => teachCopy.recordTeachProvenance(DOMAIN, teacherSchoolB, 'homework', targetByB, 'homework', schoolAHwId),
            (error: unknown) => error instanceof Error && error.name === 'NotFoundError',
        );
    });
});

describe('W1 shared code-gate concurrency primitive', () => {
    it('serializes concurrent operations per key, allows distinct keys in parallel, and recovers after rejection', async () => {
        const events: string[] = [];
        const gateId = new ObjectId();
        let releaseFirst!: () => void;
        const firstReady = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });

        const first = withCodeGate(gateId, async () => {
            events.push('first:start');
            await firstReady;
            events.push('first:fail');
            throw new Error('boom');
        });
        const second = withCodeGate(gateId.toHexString(), async () => {
            events.push('second:run');
            return 'ok-2';
        });
        const otherKey = createKeyedGate()('other-key', async () => {
            events.push('other:run');
            return 'ok-other';
        });

        // Distinct key finishes immediately while first is still blocked.
        assert.equal(await otherKey, 'ok-other');
        assert.deepEqual(events, ['first:start', 'other:run']);

        releaseFirst();
        await assert.rejects(() => first, /boom/);
        assert.equal(await second, 'ok-2');
        assert.deepEqual(events, ['first:start', 'other:run', 'first:fail', 'second:run']);
    });
});
