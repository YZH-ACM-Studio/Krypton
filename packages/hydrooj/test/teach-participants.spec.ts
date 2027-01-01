import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDraftConfig, isRecord, PERM, PRIV, TEACH_COLLABORATOR_PRESETS, type TeachCollaboratorCapability, type TeachType } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import * as teachCollaborator from '../src/model/teach-collaborator';
import {
    ContestNotFoundError,
    getLocalizedErrorMetadata,
    PermissionError,
    TrainingNotFoundError,
    ValidationError,
    type HydroError,
} from '../src/error';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import {
    withStudentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';
import { teachRoutes } from './helpers/teach-routes';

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
    enroll?: number;
    startAt?: Date | null;
    paperFinalizedAt?: Date | null;
    journal?: Array<{ rid: ObjectId; pid?: number; setAcceptedAt?: Date }>;
}

interface Participant {
    uid: number;
    uname: string;
    studentId: string;
    realName: string;
    groupIds: string[];
    attended: boolean;
    startAt: string | null;
    finalizedAt: string | null;
    lastSubmitAt: string | null;
    late: boolean;
}

interface GroupRow {
    id: string;
    name: string;
}

interface Payload {
    participants: Participant[];
    groups: GroupRow[];
}

interface TeachHandler {
    domain: { _id: string };
    user: TeachActor;
    response: { body?: unknown };
    request: Record<string, unknown>;
    args: Record<string, unknown>;
    prepare?: (...methodArgs: unknown[]) => Promise<unknown> | unknown;
    get: (...methodArgs: unknown[]) => Promise<unknown> | unknown;
    checkPerm: (...perms: bigint[]) => void;
    checkPriv: (...privs: number[]) => void;
}

interface StatusCursor {
    project: (fields?: Record<string, unknown>) => StatusCursor;
    sort: (spec?: unknown) => StatusCursor;
    limit: (count: number) => StatusCursor;
    count: () => Promise<number>;
    toArray: () => Promise<Record<string, unknown>[]>;
    [Symbol.asyncIterator]: () => AsyncGenerator<Record<string, unknown>>;
}

interface ReadCall {
    model: string;
    domainId: string;
}

interface ManageCase {
    type: TeachType;
    rule: string;
    perm: bigint;
}

const TYPE_CONTEST = 30;
const TYPE_TRAINING = 40;
const domainId = 'teach-domain';
const ownerUid = 4;
const maintainerUid = 7;
const adminUid = 3;
const strangerUid = 9;
const schoolId = new ObjectId('66c200000000000000000001');
const overCapMessage = '参与人数超过 2000，请到排行榜导出';
const participantKeys = [
    'attended',
    'finalizedAt',
    'groupIds',
    'lastSubmitAt',
    'late',
    'problems',
    'realName',
    'startAt',
    'studentId',
    'uid',
    'uname',
];

const calls: ReadCall[] = [];
const logLines: unknown[][] = [];
const statuses: StatusRow[] = [];
const recordedStatusProjections: Array<Record<string, unknown>> = [];
const names = new Map<number, string>();
let contestDoc: Record<string, unknown> | null = null;
let trainingDoc: Record<string, unknown> | null = null;
let directory: RecordingDirectory;

class RecordingDirectory extends InMemoryStudentDirectory {
    override async findStudentsByUserIds(nextDomainId: string, userIds: number[]): Promise<Record<string, StudentDirectoryStudent>> {
        calls.push({ model: 'student.findStudentsByUserIds', domainId: nextDomainId });
        return super.findStudentsByUserIds(nextDomainId, userIds);
    }

    override async findBoundStudentsByGroupIds(nextDomainId: string, groupIds: ObjectId[]): Promise<StudentDirectoryStudent[]> {
        calls.push({ model: 'student.findBoundStudentsByGroupIds', domainId: nextDomainId });
        return super.findBoundStudentsByGroupIds(nextDomainId, groupIds);
    }

    override async listUserGroups(nextDomainId: string, nextSchoolId?: ObjectId): Promise<StudentDirectoryGroup[]> {
        calls.push({ model: 'student.listUserGroups', domainId: nextDomainId });
        return super.listUserGroups(nextDomainId, nextSchoolId);
    }
}

// The fixture directory already drops uid <= 1. These extras reach the loader unchanged.
class LeakyGroupDirectory extends RecordingDirectory {
    extras: StudentDirectoryStudent[];

    constructor(
        options: { students?: StudentDirectoryStudent[]; groups?: StudentDirectoryGroup[] },
        extras: StudentDirectoryStudent[],
    ) {
        super(options);
        this.extras = extras;
    }

    override async findBoundStudentsByGroupIds(nextDomainId: string, groupIds: ObjectId[]): Promise<StudentDirectoryStudent[]> {
        const rows = await super.findBoundStudentsByGroupIds(nextDomainId, groupIds);
        return [...this.extras, ...rows];
    }
}

directory = new RecordingDirectory();

const hydroHost = global as unknown as {
    Hydro?: { model: Record<string, unknown> };
};
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
const hydroModel = hydroHost.Hydro.model;

class CapturingLogger {
    info(...args: unknown[]) {
        logLines.push(args);
    }
}

function sameId(left: unknown, right: unknown): boolean {
    const leftHex = left instanceof ObjectId ? left.toHexString() : typeof left === 'string' ? left : '';
    const rightHex = right instanceof ObjectId ? right.toHexString() : typeof right === 'string' ? right : '';
    if (leftHex && rightHex) return leftHex === rightHex;
    return Object.is(left, right);
}

function asQuery(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

function asNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value instanceof Date) return value.getTime();
    return null;
}

function operatorMatches(operator: string, actual: unknown, expected: unknown): boolean {
    if (operator === '$eq') return valueMatches(actual, expected);
    if (operator === '$in' && Array.isArray(expected)) return expected.some((item) => valueMatches(actual, item));
    const left = asNumber(actual);
    const right = asNumber(expected);
    if (left === null || right === null) return false;
    if (operator === '$gt') return left > right;
    if (operator === '$gte') return left >= right;
    return false;
}

function valueMatches(actual: unknown, expected: unknown): boolean {
    if (expected instanceof ObjectId || actual instanceof ObjectId) return sameId(actual, expected);
    if (isRecord(expected)) {
        const keys = Object.keys(expected);
        if (keys.length > 0 && keys.every((key) => key.startsWith('$'))) {
            return keys.every((key) => operatorMatches(key, actual, expected[key]));
        }
    }
    return Object.is(actual, expected);
}

function rowMatches(row: StatusRow, query: Record<string, unknown>): boolean {
    const record = row as unknown as Record<string, unknown>;
    if (Array.isArray(query.$and) && !query.$and.every((part) => isRecord(part) && rowMatches(row, part))) return false;
    if (Array.isArray(query.$or) && !query.$or.some((part) => isRecord(part) && rowMatches(row, part))) return false;
    for (const [key, expected] of Object.entries(query)) {
        if (key === '$and' || key === '$or') continue;
        if (!valueMatches(record[key], expected)) return false;
    }
    return true;
}

function projectRow(row: StatusRow, projection: Record<string, unknown> | null): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...row };
    if (Array.isArray(row.journal)) copy.journal = [...row.journal];
    if (!projection) return copy;
    const included = Object.entries(projection).filter(([key, value]) => key !== '_id' && value);
    if (!included.length) return copy;
    const selected: Record<string, unknown> = {};
    if (projection._id !== 0 && '_id' in copy) selected._id = copy._id;
    for (const [key] of included) {
        if (key in copy) selected[key] = copy[key];
    }
    return selected;
}

function cursor(rows: StatusRow[]): StatusCursor {
    let projection: Record<string, unknown> | null = null;
    let limited = rows.length;
    const api: StatusCursor = {
        project(fields) {
            if (isRecord(fields)) {
                projection = fields;
                recordedStatusProjections.push(fields);
            }
            return api;
        },
        sort() {
            return api;
        },
        limit(count) {
            if (Number.isFinite(count) && count >= 0) limited = count;
            return api;
        },
        async count() {
            return rows.length;
        },
        async toArray() {
            return rows.slice(0, limited).map((row) => projectRow(row, projection));
        },
        async *[Symbol.asyncIterator]() {
            const list = await api.toArray();
            for (const row of list) yield row;
        },
    };
    return api;
}

function matchStatuses(docType: number, nextDomainId: string, query: unknown): StatusRow[] {
    const filter = asQuery(query);
    return statuses.filter((row) => row.docType === docType && row.domainId === nextDomainId && rowMatches(row, filter));
}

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

const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

const contestRules: Record<string, { hidden?: boolean }> = {
    acm: {},
    oi: {},
    ioi: {},
    ledo: {},
    strictioi: {},
    exam: {},
    homework: { hidden: true },
};

const contestExports = {
    RULES: contestRules,
    async getTeachGradeBoard(doc: { domainId: string }, attendees: ReadonlyMap<number, string>) {
        calls.push({ model: 'contest.getTeachGradeBoard', domainId: doc.domainId });
        return { rows: [[...attendees.keys()]], pdict: {}, practiceRounds: new Map() };
    },
    async get(nextDomainId: string, id: unknown) {
        calls.push({ model: 'contest.get', domainId: nextDomainId });
        if (!contestDoc || !sameId(contestDoc.docId, id)) throw new ContestNotFoundError(nextDomainId, id);
        return contestDoc;
    },
    getMultiStatus(nextDomainId: string, query: unknown) {
        calls.push({ model: 'contest.getMultiStatus', domainId: nextDomainId });
        return cursor(matchStatuses(TYPE_CONTEST, nextDomainId, query));
    },
    async getAndListStatus(nextDomainId: string, id: unknown) {
        calls.push({ model: 'contest.getAndListStatus', domainId: nextDomainId });
        const doc = await contestExports.get(nextDomainId, id);
        return [doc, matchStatuses(TYPE_CONTEST, nextDomainId, { docId: id }).map((row) => projectRow(row, null))];
    },
    async countStatus(nextDomainId: string, query: unknown) {
        calls.push({ model: 'contest.countStatus', domainId: nextDomainId });
        return matchStatuses(TYPE_CONTEST, nextDomainId, query).length;
    },
};
const contestModule = { ...contestExports, __esModule: true, default: contestExports };

const trainingExports = {
    async get(nextDomainId: string, id: unknown) {
        calls.push({ model: 'training.get', domainId: nextDomainId });
        if (!trainingDoc || !sameId(trainingDoc.docId, id)) throw new TrainingNotFoundError(nextDomainId, id);
        return trainingDoc;
    },
    getMultiStatus(nextDomainId: string, query: unknown) {
        calls.push({ model: 'training.getMultiStatus', domainId: nextDomainId });
        return cursor(matchStatuses(TYPE_TRAINING, nextDomainId, query));
    },
    async countStatus(nextDomainId: string, query: unknown) {
        calls.push({ model: 'training.countStatus', domainId: nextDomainId });
        return matchStatuses(TYPE_TRAINING, nextDomainId, query).length;
    },
};
const trainingModule = { ...trainingExports, __esModule: true, default: trainingExports };

const documentExports = {
    TYPE_CONTEST,
    TYPE_TRAINING,
    async get(nextDomainId: string, docType: number, id: unknown) {
        calls.push({ model: 'document.get', domainId: nextDomainId });
        if (docType === TYPE_CONTEST) return contestExports.get(nextDomainId, id);
        if (docType === TYPE_TRAINING) return trainingExports.get(nextDomainId, id);
        return null;
    },
    getMultiStatus(nextDomainId: string, docType: number, query: unknown) {
        calls.push({ model: 'document.getMultiStatus', domainId: nextDomainId });
        return cursor(matchStatuses(docType, nextDomainId, query));
    },
    async countStatus(nextDomainId: string, docType: number, query: unknown) {
        calls.push({ model: 'document.countStatus', domainId: nextDomainId });
        return matchStatuses(docType, nextDomainId, query).length;
    },
};
const documentModule = { ...documentExports, __esModule: true, default: documentExports };

const userExports = {
    async getList(nextDomainId: string, uids: readonly number[]) {
        calls.push({ model: 'user.getList', domainId: nextDomainId });
        const result: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) result[uid] = { _id: uid, uname: names.get(uid) ?? '' };
        return result;
    },
    async getListForRender(nextDomainId: string, uids: readonly number[]) {
        calls.push({ model: 'user.getListForRender', domainId: nextDomainId });
        return userExports.getList(nextDomainId, uids);
    },
};
const userModule = { ...userExports, __esModule: true, default: userExports };

installStub('../src/model/contest.ts', contestModule);
installStub('../src/model/training.ts', trainingModule);
installStub('../src/model/document.ts', documentModule);
installStub('../src/model/user.ts', userModule);
Object.assign(hydroModel, {
    contest: contestModule,
    training: trainingModule,
    document: documentModule,
    user: userModule,
});

const hydroLogger = requireFromTest('../src/logger.ts') as { logger: { info: (...args: unknown[]) => unknown } };
const originalInfo = hydroLogger.logger.info.bind(hydroLogger.logger);
hydroLogger.logger.info = (...args: unknown[]) => {
    logLines.push(args);
    return originalInfo(...args);
};
const loggerFacade = {
    __esModule: true,
    logger: hydroLogger.logger,
    Logger: CapturingLogger,
    default: hydroLogger.logger,
};

type ModuleLoad = (this: unknown, request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
const moduleNamespace = requireFromTest('module') as { _load: ModuleLoad };
const originalLoad = moduleNamespace._load;

function isParticipants(filename: string | undefined): boolean {
    if (!filename) return false;
    const normalized = filename.replaceAll('\\', '/');
    return normalized.endsWith('/src/handler/teach-participants.ts') || normalized.endsWith('/src/lib/teach-participants.ts');
}

function isUtilsRequest(request: string): boolean {
    return request === '@hydrooj/utils' || request === '@hydrooj/utils/lib/utils' || request === '@hydrooj/utils/lib/utils.ts';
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

function wrapUtils(real: unknown): unknown {
    if (typeof real !== 'object' || real === null) return real;
    return new Proxy(real, {
        get(target, prop, receiver) {
            if (prop === 'Logger') return CapturingLogger;
            return Reflect.get(target, prop, receiver);
        },
    });
}

moduleNamespace._load = function load(this: unknown, request: string, parent: NodeModule | null | undefined, isMain: boolean) {
    if (isParticipants(parent?.filename) && (request === '../service/server' || request === '../service/server.ts')) {
        return serverStub();
    }
    if (isParticipants(parent?.filename) && request === '../model/record') {
        return { __esModule: true, default: { coll: { distinct: async () => [] } } };
    }
    if (isParticipants(parent?.filename) && (request === '../logger' || request === '../logger.ts')) return loggerFacade;
    if (isParticipants(parent?.filename) && isUtilsRequest(request)) {
        return wrapUtils(originalLoad.call(this, request, parent, isMain));
    }
    return originalLoad.call(this, request, parent, isMain);
};

after(() => {
    teachCollaborator.setTeachCollaboratorCollectionForTest(null);
    moduleNamespace._load = originalLoad;
    hydroLogger.logger.info = originalInfo;
    for (const item of replaced) {
        if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
        else delete requireFromTest.cache[item.resolved];
    }
});

let customCollaboratorCapabilities: readonly TeachCollaboratorCapability[] | null = null;

beforeEach(() => {
    calls.length = 0;
    logLines.length = 0;
    statuses.length = 0;
    recordedStatusProjections.length = 0;
    names.clear();
    contestDoc = null;
    trainingDoc = null;
    customCollaboratorCapabilities = null;
    directory = new RecordingDirectory();
    teachCollaborator.setTeachCollaboratorCollectionForTest({
        async findOne(filter: Record<string, unknown>) {
            const doc = filter.docType === TYPE_TRAINING ? trainingDoc : contestDoc;
            if (!doc) return null;
            const docId = doc.docId as ObjectId;
            if (filter.domainId !== doc.domainId) return null;
            if (filter.docId instanceof ObjectId && !filter.docId.equals(docId)) return null;
            if (filter.uid !== maintainerUid) return null;
            const maintainers = Array.isArray(doc.maintainer) ? doc.maintainer : [];
            if (!maintainers.includes(maintainerUid)) return null;
            const capabilities = customCollaboratorCapabilities
                ? [...customCollaboratorCapabilities]
                : [...TEACH_COLLABORATOR_PRESETS.manager];
            return {
                _id: new ObjectId(),
                domainId: String(doc.domainId),
                docType: filter.docType,
                docId,
                uid: maintainerUid,
                active: true,
                preset: customCollaboratorCapabilities ? 'custom' : 'manager',
                capabilities,
                syncProblemVerify: false,
                source: 'direct',
                revision: 1,
                grantedBy: ownerUid,
                grantedAt: new Date(),
                updatedBy: ownerUid,
                updatedAt: new Date(),
            };
        },
    } as never);
});

function actor(uid: number, perms: readonly bigint[] = [], privs: readonly number[] = []): TeachActor {
    const permSet = new Set<bigint>(perms);
    const privSet = new Set<number>(privs);
    return {
        _id: uid,
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => permSet.has(perm)),
        hasPriv: (...wanted: number[]) => wanted.some((priv) => privSet.has(priv)),
        own: (doc, exact) => (exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer || []).includes(uid)),
    };
}

function manager(type: TeachType): TeachActor {
    const perms = [PERM.PERM_USERBIND_MANAGE_STUDENTS];
    if (type === 'homework') perms.push(PERM.PERM_EDIT_HOMEWORK_SELF);
    else if (type === 'practice') perms.push(PERM.PERM_EDIT_TRAINING_SELF);
    else perms.push(PERM.PERM_EDIT_CONTEST_SELF);
    return actor(maintainerUid, perms);
}

function contestDocument(id: ObjectId, rule: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        domainId,
        docId: id,
        owner: ownerUid,
        maintainer: [maintainerUid],
        rule,
        title: '题目集',
        ...extra,
    };
}

function practiceDocument(id: ObjectId): Record<string, unknown> {
    return {
        domainId,
        docId: id,
        owner: ownerUid,
        maintainer: [maintainerUid],
        kind: 'problem_set',
        title: '练习一',
    };
}

function useContest(doc: Record<string, unknown>): void {
    contestDoc = doc;
    trainingDoc = null;
}

function usePractice(doc: Record<string, unknown>): void {
    trainingDoc = doc;
    contestDoc = null;
}

function attend(id: ObjectId, uid: number, extra: Partial<StatusRow> = {}): void {
    statuses.push({
        domainId,
        docType: TYPE_CONTEST,
        docId: id,
        uid,
        attend: 1,
        ...extra,
    });
}

function enroll(id: ObjectId, uid: number, extra: Partial<StatusRow> = {}): void {
    statuses.push({
        domainId,
        docType: TYPE_TRAINING,
        docId: id,
        uid,
        enroll: 1,
        ...extra,
    });
}

function boundStudent(uid: number, studentId: string, realName: string, groupIds: ObjectId[] = []): StudentDirectoryStudent {
    names.set(uid, `user-${uid}`);
    return studentRecord({
        domainId,
        schoolId,
        studentId,
        realName,
        groupIds,
        boundUserId: uid,
        boundAt: new Date('2026-10-01T00:00:00.000Z'),
    });
}

function groupRow(id: ObjectId, name: string, archivedAt?: Date | null): StudentDirectoryGroup {
    return {
        _id: id,
        domainId,
        schoolId,
        name,
        ...(archivedAt === undefined ? {} : { archivedAt }),
    };
}

async function rejectionOf(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run();
    } catch (error) {
        if (isRecord(error) && error.code === 'MODULE_NOT_FOUND') throw error;
        return error;
    }
    throw new Error('expected the call to reject');
}

function errorText(error: unknown): string {
    if (!(error instanceof Error)) return '';
    const params = isRecord(error) && Array.isArray(error.params) ? error.params : [];
    const metadata = getLocalizedErrorMetadata(error as HydroError);
    const templates = [metadata?.message?.template ?? '', ...[...(metadata?.parameters.values() ?? [])].map((item) => item.template)];
    return [error.message, ...params.map((item) => String(item)), ...templates].join('\n');
}

function errorParams(error: unknown): unknown[] {
    if (!isRecord(error) || !Array.isArray(error.params)) return [];
    return error.params;
}

function flatten(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (value instanceof ObjectId) return value.toHexString();
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) return `${value.name} ${value.message}`;
    const encoded = JSON.stringify(value, (_key, item) => {
        if (item instanceof ObjectId) return item.toHexString();
        if (item instanceof Date) return item.toISOString();
        if (typeof item === 'bigint') return item.toString();
        return item;
    });
    return encoded ?? '';
}

function containsCount(value: unknown, count: number): boolean {
    if (value === count || value === String(count)) return true;
    if (typeof value === 'string') return new RegExp(`(?:count|人数|participants)[^\\d]{0,12}${count}(?!\\d)`).test(value);
    if (!isRecord(value)) return false;
    return Object.values(value).some((item) => containsCount(item, count));
}

function expectLogged(id: ObjectId, count: number, secrets: readonly string[]): void {
    const text = logLines.map((line) => line.map((part) => flatten(part)).join(' ')).join('\n');
    expect(text.includes(domainId)).to.equal(true);
    expect(text.includes(id.toHexString())).to.equal(true);
    expect(logLines.some((line) => line.some((part) => containsCount(part, count)))).to.equal(true);
    for (const secret of secrets) expect(text.includes(secret)).to.equal(false);
}

function expectAuthoritativeReads(): void {
    expect(calls.length > 0).to.equal(true);
    expect(calls.filter((call) => call.domainId !== domainId)).to.deep.equal([]);
}

function isParticipant(value: unknown): value is Participant {
    if (!isRecord(value)) return false;
    return typeof value.uid === 'number'
        && typeof value.uname === 'string'
        && typeof value.studentId === 'string'
        && typeof value.realName === 'string'
        && Array.isArray(value.groupIds)
        && typeof value.attended === 'boolean'
        && (typeof value.startAt === 'string' || value.startAt === null)
        && (typeof value.finalizedAt === 'string' || value.finalizedAt === null)
        && (typeof value.lastSubmitAt === 'string' || value.lastSubmitAt === null)
        && typeof value.late === 'boolean';
}

function readPayload(body: unknown): Payload {
    expect(isRecord(body)).to.equal(true);
    if (!isRecord(body)) throw new TypeError('participants payload');
    expect(Object.keys(body).sort()).to.deep.equal(['groups', 'participants']);
    expect(Array.isArray(body.participants)).to.equal(true);
    expect(Array.isArray(body.groups)).to.equal(true);
    if (!Array.isArray(body.participants) || !Array.isArray(body.groups)) throw new TypeError('participants payload');
    const participants: Participant[] = [];
    for (const item of body.participants) {
        expect(isRecord(item)).to.equal(true);
        if (!isRecord(item)) throw new TypeError('participant');
        expect(Object.keys(item).sort()).to.deep.equal(participantKeys);
        expect(JSON.stringify(item).includes('score')).to.equal(false);
        expect(isParticipant(item)).to.equal(true);
        if (!isParticipant(item)) throw new TypeError('participant');
        expect(item.groupIds.every((groupId) => typeof groupId === 'string')).to.equal(true);
        participants.push(item);
    }
    const groups: GroupRow[] = [];
    for (const item of body.groups) {
        expect(isRecord(item)).to.equal(true);
        if (!isRecord(item)) throw new TypeError('group');
        expect(Object.keys(item).sort()).to.deep.equal(['id', 'name']);
        expect(typeof item.id).to.equal('string');
        expect(typeof item.name).to.equal('string');
        if (typeof item.id !== 'string' || typeof item.name !== 'string') throw new TypeError('group');
        groups.push({ id: item.id, name: item.name });
    }
    return { participants, groups };
}

const { routeNamed } = teachRoutes<TeachHandler>(requireFromTest('../src/handler/teach-participants.ts'));

async function invoke(
    user: TeachActor,
    type: string,
    id: ObjectId,
    requestDomain = domainId,
    grades?: string,
    scores?: string,
    fields?: string,
): Promise<unknown> {
    const { HandlerClass } = routeNamed('teach_participants');
    calls.length = 0;
    logLines.length = 0;
    recordedStatusProjections.length = 0;
    const handler = new HandlerClass();
    handler.domain = { _id: requestDomain };
    handler.user = user;
    handler.response = {};
    handler.request = { query: {}, params: {}, body: {}, json: null };
    handler.args = { domainId: 'forged-domain' };
    handler.checkPerm = (...perms: bigint[]) => {
        if (!user.hasPerm(...perms)) throw new PermissionError(...perms);
    };
    handler.checkPriv = (...privs: number[]) => {
        if (!user.hasPriv(...privs)) throw new PermissionError(...privs);
    };
    const methodArgs = ['forged-domain', type, id, grades, scores, fields];
    return withStudentDirectory(directory, async () => {
        if (typeof handler.prepare === 'function') await handler.prepare(...methodArgs);
        await handler.get(...methodArgs);
        return handler.response.body;
    });
}

async function readParticipants(user: TeachActor, type: TeachType, id: ObjectId): Promise<Payload> {
    const body = await invoke(user, type, id);
    expectAuthoritativeReads();
    return readPayload(body);
}

function byUid(payload: Payload, uid: number): Participant {
    const found = payload.participants.find((person) => person.uid === uid);
    expect(found === undefined).to.equal(false);
    if (!found) throw new TypeError(`missing participant ${uid}`);
    return found;
}

function sortedCopy(values: readonly string[]): string[] {
    return [...values].sort();
}

describe('teach participants', () => {
    it('registers the participants route', () => {
        expect(routeNamed('teach_participants').path).to.equal('/teach/:type/:id/participants');
    });

    it('rejects an empty request domain before reading the roster', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        const error = await rejectionOf(() => invoke(manager('homework'), 'homework', id, ''));
        expect(error).to.have.property('name', 'ValidationError');
        expect(calls).to.deep.equal([]);
    });

    it('rejects an unknown participant route type before reading the roster', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        const error = await rejectionOf(() => invoke(manager('homework'), 'quiz', id));
        expect(error).to.have.property('name', 'NotFoundError');
        expect(errorText(error)).to.include('题目集不存在');
        expect(calls).to.deep.equal([]);
    });

    it('allows a collaborator with view_roster without global student-record permission and rejects one without view_roster', async () => {
        const id = new ObjectId();
        const cases: ManageCase[] = [
            { type: 'homework', rule: 'homework', perm: PERM.PERM_EDIT_HOMEWORK_SELF },
            { type: 'exam', rule: 'exam', perm: PERM.PERM_EDIT_CONTEST_SELF },
            { type: 'acm', rule: 'acm', perm: PERM.PERM_EDIT_CONTEST_SELF },
            { type: 'oi', rule: 'oi', perm: PERM.PERM_EDIT_CONTEST_SELF },
        ];
        // Collaborator WITHOUT view_roster is rejected even with global PERM_USERBIND_MANAGE_STUDENTS
        customCollaboratorCapabilities = ['view_set', 'verify_set'];
        for (const item of cases) {
            statuses.length = 0;
            useContest(contestDocument(id, item.rule));
            const error = await rejectionOf(() => invoke(actor(maintainerUid, [item.perm, PERM.PERM_USERBIND_MANAGE_STUDENTS]), item.type, id));
            expect(error instanceof Error ? error.name : '').to.equal('PermissionError');
        }
        statuses.length = 0;
        usePractice(practiceDocument(id));
        const practiceError = await rejectionOf(() => invoke(actor(maintainerUid, [PERM.PERM_EDIT_TRAINING_SELF, PERM.PERM_USERBIND_MANAGE_STUDENTS]), 'practice', id));
        expect(practiceError instanceof Error ? practiceError.name : '').to.equal('PermissionError');

        // Student TA collaborator WITH view_roster and ZERO global perms is allowed
        customCollaboratorCapabilities = ['view_set', 'view_roster'];
        useContest(contestDocument(id, 'homework'));
        const payload = await readParticipants(actor(maintainerUid, []), 'homework', id);
        expect(payload.participants).to.deep.equal([]);
    });

    it('returns only attending accounts and never reads the student directory for a grades-only export', async () => {
        const { loadTeachGradeParticipants } = requireFromTest('../src/lib/teach-participants.ts') as typeof import('../src/lib/teach-participants');
        const id = new ObjectId();
        const group = new ObjectId();
        useContest(contestDocument(id, 'exam', { participantScopeMode: 'groups', participantGroupIds: [group] }));
        attend(id, 10);
        directory = new RecordingDirectory({
            students: [boundStudent(10, '0010', '已到', [group]), boundStudent(11, '0011', '未到', [group])],
            groups: [groupRow(group, 'group')],
        });
        const read = () => withStudentDirectory(directory, () => loadTeachGradeParticipants(domainId, actor(maintainerUid), 'exam', id));
        customCollaboratorCapabilities = ['view_set', 'view_grades'];
        const payload = await read();
        expect(calls.some((call) => call.model.startsWith('student.'))).to.equal(false);
        expect(payload.groups).to.deep.equal([]);
        expect(payload.participants.map(({ uid, uname, studentId, realName, groupIds }) =>
            [uid, uname, studentId, realName, groupIds])).to.deep.equal([[10, 'user-10', '', '', []]]);
        customCollaboratorCapabilities = ['view_set'];
        expect(await rejectionOf(read)).to.be.instanceOf(PermissionError);
    });

    it('only attaches ACM grade rows after verifying grades and the requested roster scope', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'acm'));
        attend(id, 10);
        const read = (grades?: string) => invoke(actor(maintainerUid), 'acm', id, domainId, grades, 'acm');
        customCollaboratorCapabilities = ['view_set', 'view_grades'];
        expect(await read('accounts')).to.have.deep.property('rows', [[10]]);
        expect(calls.some((call) => call.model.startsWith('student.'))).to.equal(false);
        expect(await rejectionOf(() => read('roster'))).to.be.instanceOf(PermissionError);
        expect(await rejectionOf(() => read())).to.be.instanceOf(ValidationError);
        customCollaboratorCapabilities = ['view_set', 'view_roster'];
        expect(await rejectionOf(() => read('roster'))).to.be.instanceOf(PermissionError);
        expect(calls.some((call) => call.model === 'contest.getTeachGradeBoard')).to.equal(false);
    });

    it('checks grades on each request, limits roster groups to the audience and keeps the default route roster-only', async () => {
        const id = new ObjectId();
        const group = new ObjectId();
        const other = new ObjectId();
        useContest(contestDocument(id, 'acm', { participantScopeMode: 'groups', participantGroupIds: [group] }));
        attend(id, 10);
        directory = new RecordingDirectory({
            students: [boundStudent(10, '0010', '已到', [group, other]), boundStudent(11, '0011', '未到', [group])],
            groups: [groupRow(group, '一班'), groupRow(other, '其他课程')],
        });
        const read = (grades?: string) => invoke(actor(maintainerUid), 'acm', id, domainId, grades);
        customCollaboratorCapabilities = ['view_set', 'view_grades'];
        const account = readPayload(await read('accounts'));
        expect(account.participants.map(({ uid, uname, realName, studentId, groupIds }) =>
            [uid, uname, realName, studentId, groupIds])).to.deep.equal([[10, 'user-10', '', '', []]]);
        expect(calls.some((call) => call.model.startsWith('student.'))).to.equal(false);
        expect(await rejectionOf(() => read())).to.be.instanceOf(PermissionError);
        expect(await rejectionOf(() => read('roster'))).to.be.instanceOf(PermissionError);
        customCollaboratorCapabilities = ['view_set', 'view_grades', 'view_roster'];
        const full = readPayload(await read('roster'));
        expect(full.participants).to.have.length(2);
        expect(full.groups).to.deep.equal([{ id: group.toHexString(), name: '一班' }]);
        expect(byUid(full, 10).groupIds).to.deep.equal([group.toHexString()]);
        expect(await rejectionOf(() => read('unknown'))).to.be.instanceOf(ValidationError);
        customCollaboratorCapabilities = ['view_set', 'view_roster'];
        expect(await rejectionOf(() => read('roster'))).to.be.instanceOf(PermissionError);
        expect(await rejectionOf(() => read('accounts'))).to.be.instanceOf(PermissionError);
    });

    it('rejects a caller who cannot manage the container', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        const error = await rejectionOf(() => invoke(actor(strangerUid, [PERM.PERM_USERBIND_MANAGE_STUDENTS]), 'homework', id));
        expect(error instanceof Error ? error.name : '').to.equal('PermissionError');
        expect(errorText(error)).to.include('你没有查看本场花名册的权限。');
    });

    it('lets a system administrator read participants without the student-record permission', async () => {
        const id = new ObjectId();
        const admin = actor(adminUid, [], [PRIV.PRIV_EDIT_SYSTEM]);
        for (const type of ['homework', 'exam', 'acm'] as const) {
            statuses.length = 0;
            names.clear();
            useContest(contestDocument(id, type === 'acm' ? 'acm' : type));
            names.set(8, 'admin-visible');
            attend(id, 8);
            const payload = await readParticipants(admin, type, id);
            expect(payload.participants.map((person) => person.uid)).to.deep.equal([8]);
            expect(byUid(payload, 8).uname).to.equal('admin-visible');
        }
        statuses.length = 0;
        names.clear();
        useContest(contestDocument(id, 'oi'));
        names.set(8, 'oi-visible');
        attend(id, 8);
        const oi = await readParticipants(admin, 'oi', id);
        expect(oi.participants.map((person) => person.uid)).to.deep.equal([8]);

        statuses.length = 0;
        names.clear();
        usePractice(practiceDocument(id));
        names.set(8, 'practice-visible');
        enroll(id, 8);
        const practice = await readParticipants(admin, 'practice', id);
        expect(practice.participants.map((person) => person.uid)).to.deep.equal([8]);
    });

    it('includes students from the audience groups who have not attended', async () => {
        const id = new ObjectId();
        const groupA = new ObjectId('66c10000000000000000000a');
        useContest(contestDocument(id, 'homework', {
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        }));
        attend(id, 10);
        attend(id, 13);
        attend(id, 1);
        attend(id, 0);
        directory = new RecordingDirectory({
            students: [
                boundStudent(13, 'A000', '已在组里', [groupA]),
                boundStudent(11, 'A001-SECRET', '未参加', [groupA]),
                boundStudent(10, 'B002', '已参加', []),
                boundStudent(12, 'C003', '无关学生', []),
            ],
            groups: [groupRow(groupA, 'alpha')],
        });
        const payload = await readParticipants(manager('homework'), 'homework', id);
        expect(payload.participants.map((person) => person.uid)).to.deep.equal([13, 11, 10]);
        expect(byUid(payload, 11).attended).to.equal(false);
        expect(byUid(payload, 11).studentId).to.equal('A001-SECRET');
        expect(byUid(payload, 11).realName).to.equal('未参加');
        expect(byUid(payload, 11).late).to.equal(false);
        expect(byUid(payload, 11).startAt).to.equal(null);
        expect(byUid(payload, 11).finalizedAt).to.equal(null);
        expect(byUid(payload, 11).lastSubmitAt).to.equal(null);
        expect(byUid(payload, 13).attended).to.equal(true);
        expect(byUid(payload, 10).attended).to.equal(true);
        expect(payload.participants.filter((person) => person.uid === 13).length).to.equal(1);
        expect(payload.groups).to.deep.equal([{ id: groupA.toHexString(), name: 'alpha' }]);
        expectLogged(id, 3, ['A001-SECRET', '未参加', '已参加', '无关学生']);
    });

    it('loads only attendance when selecting the export roster and keeps journal validation on the grades page', async () => {
        const participants = requireFromTest('../src/lib/teach-participants.ts') as typeof import('../src/lib/teach-participants');
        const id = new ObjectId();
        useContest(contestDocument(id, 'exam'));
        attend(id, 10, { journal: [{ rid: new ObjectId() }] });
        directory = new RecordingDirectory({ students: [boundStudent(10, '0010', '学生', [])], groups: [] });
        customCollaboratorCapabilities = ['view_set', 'view_grades'];
        const accounts = await participants.loadTeachGradeParticipants(domainId, actor(maintainerUid), 'exam', id, 'accounts', undefined, 'identity');
        expect(accounts.participants.map((row) => [row.uid, row.attended, row.realName])).to.deep.equal([[10, true, '']]);
        const read = () => withStudentDirectory(directory, () => participants.loadTeachParticipants(domainId, manager('exam'), 'exam', id, 'identity'));
        expect(await rejectionOf(read)).to.be.instanceOf(PermissionError);
        customCollaboratorCapabilities = ['view_set', 'view_grades', 'view_roster'];
        const roster = await read();
        expect(roster.participants.map((row) => [row.uid, row.attended, row.realName])).to.deep.equal([[10, true, '学生']]);
        expect(await rejectionOf(() => readParticipants(manager('exam'), 'exam', id))).to.be.instanceOf(ValidationError);
    });

    it('marks a homework submission after the penalty time as late', async () => {
        const id = new ObjectId();
        const penaltySince = new Date('2026-10-16T08:00:00.000Z');
        const started = new Date('2026-10-16T07:00:00.000Z');
        const penaltySeconds = Math.floor(penaltySince.getTime() / 1000);
        const earlierRid = ObjectId.createFromTime(penaltySeconds - 120);
        const equalRid = ObjectId.createFromTime(penaltySeconds);
        const laterRid = ObjectId.createFromTime(penaltySeconds + 120);
        expect(equalRid.getTimestamp().getTime()).to.equal(penaltySince.getTime());
        useContest(contestDocument(id, 'homework', { penaltySince }));
        attend(id, 21, {
            startAt: started,
            journal: [{ rid: earlierRid, pid: 1 }, { rid: laterRid, pid: 1 }],
        });
        attend(id, 22, { journal: [{ rid: equalRid, pid: 1 }] });
        attend(id, 23, { journal: [{ rid: earlierRid, pid: 1 }] });
        attend(id, 25);
        directory = new RecordingDirectory({
            students: [
                boundStudent(21, 'S021', '迟交', []),
                boundStudent(22, 'S022', '刚好', []),
                boundStudent(23, 'S023', '准时', []),
                boundStudent(25, 'S025', '未交', []),
            ],
            groups: [],
        });
        const payload = await readParticipants(manager('homework'), 'homework', id);
        const late = byUid(payload, 21);
        expect(late.late).to.equal(true);
        expect(late.lastSubmitAt).to.equal(laterRid.getTimestamp().toISOString());
        expect(late.startAt).to.equal(started.toISOString());
        expect(late.finalizedAt).to.equal(null);
        expect(byUid(payload, 22).late).to.equal(false);
        expect(byUid(payload, 22).lastSubmitAt).to.equal(equalRid.getTimestamp().toISOString());
        expect(byUid(payload, 23).late).to.equal(false);
        expect(byUid(payload, 23).lastSubmitAt).to.equal(earlierRid.getTimestamp().toISOString());
        expect(byUid(payload, 25).late).to.equal(false);
        expect(byUid(payload, 25).lastSubmitAt).to.equal(null);
    });

    it('maps an exam final time and does not treat the journal as late', async () => {
        const id = new ObjectId();
        const started = new Date('2026-10-16T01:00:00.000Z');
        const finalized = new Date('2026-10-16T02:00:00.000Z');
        const submitted = ObjectId.createFromTime(Math.floor(finalized.getTime() / 1000));
        useContest(contestDocument(id, 'exam'));
        attend(id, 61, { startAt: started, paperFinalizedAt: finalized, journal: [{ rid: submitted, pid: 3 }] });
        attend(id, 62);
        directory = new RecordingDirectory({
            students: [boundStudent(61, 'E061', '考生', []), boundStudent(62, 'E062', '未交卷', [])],
            groups: [],
        });
        const payload = await readParticipants(manager('exam'), 'exam', id);
        const finished = byUid(payload, 61);
        expect(finished.late).to.equal(false);
        expect(finished.startAt).to.equal(started.toISOString());
        expect(finished.finalizedAt).to.equal(finalized.toISOString());
        expect(finished.lastSubmitAt).to.equal(submitted.getTimestamp().toISOString());
        expect(byUid(payload, 62).finalizedAt).to.equal(null);
        expect(byUid(payload, 62).startAt).to.equal(null);
        expect(byUid(payload, 62).lastSubmitAt).to.equal(null);
        expect(byUid(payload, 62).late).to.equal(false);
    });

    it('returns an empty student id and no groups for an unbound user', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'acm'));
        names.set(8, 'ghost');
        attend(id, 8);
        const payload = await readParticipants(manager('acm'), 'acm', id);
        const person = byUid(payload, 8);
        expect(person.uname).to.equal('ghost');
        expect(person.studentId).to.equal('');
        expect(person.realName).to.equal('');
        expect(person.groupIds).to.deep.equal([]);
        expect(person.attended).to.equal(true);
        expect(payload.groups).to.deep.equal([]);
    });

    it('sorts numbered student ids first and drops archived groups', async () => {
        const id = new ObjectId();
        const groupAlpha = new ObjectId('66c100000000000000000002');
        const groupBeta = new ObjectId('66c100000000000000000001');
        const groupArchived = new ObjectId('66c100000000000000000003');
        useContest(contestDocument(id, 'exam', {
            participantScopeMode: 'groups',
            participantGroupIds: [groupBeta, groupAlpha, groupArchived],
        }));
        attend(id, 30);
        attend(id, 20);
        attend(id, 35);
        names.set(40, 'blank-40');
        names.set(50, 'blank-50');
        attend(id, 40);
        attend(id, 50);
        directory = new RecordingDirectory({
            students: [
                boundStudent(30, 'S200', '李二', [groupBeta, groupAlpha]),
                boundStudent(20, 'S100', '张一', [groupAlpha]),
                boundStudent(35, 'S300', '只剩归档', [groupArchived]),
            ],
            groups: [
                groupRow(groupBeta, 'beta'),
                groupRow(groupAlpha, 'alpha'),
                groupRow(groupArchived, 'zeta', new Date('2020-01-01T00:00:00.000Z')),
            ],
        });
        const payload = await readParticipants(manager('exam'), 'exam', id);
        expect(payload.participants.map((person) => person.uid)).to.deep.equal([20, 30, 35, 40, 50]);
        expect(payload.participants.map((person) => person.studentId)).to.deep.equal(['S100', 'S200', 'S300', '', '']);
        expect(sortedCopy(byUid(payload, 30).groupIds)).to.deep.equal(sortedCopy([groupAlpha.toHexString(), groupBeta.toHexString()]));
        expect(byUid(payload, 20).groupIds).to.deep.equal([groupAlpha.toHexString()]);
        expect(byUid(payload, 35).groupIds).to.deep.equal([]);
        expect(byUid(payload, 40).studentId).to.equal('');
        expect(byUid(payload, 40).realName).to.equal('');
        expect(byUid(payload, 40).groupIds).to.deep.equal([]);
        expect(byUid(payload, 50).studentId).to.equal('');
        expect(payload.groups).to.deep.equal([
            { id: groupAlpha.toHexString(), name: 'alpha' },
            { id: groupBeta.toHexString(), name: 'beta' },
        ]);
    });

    it('lists practice members from enrollment rather than attendance', async () => {
        const id = new ObjectId();
        usePractice(practiceDocument(id));
        enroll(id, 8);
        statuses.push({ domainId, docType: TYPE_TRAINING, docId: id, uid: 9, attend: 1 });
        enroll(id, 1);
        statuses.push({ domainId, docType: TYPE_TRAINING, docId: id, uid: 4, enroll: 0 });
        directory = new RecordingDirectory({
            students: [boundStudent(8, 'P008', '已报名', []), boundStudent(9, 'P009', '只签到', [])],
            groups: [],
        });
        const payload = await readParticipants(manager('practice'), 'practice', id);
        expect(payload.participants.map((person) => person.uid)).to.deep.equal([8]);
        expect(byUid(payload, 8).studentId).to.equal('P008');
        expect(byUid(payload, 8).realName).to.equal('已报名');
    });

    it('does not add group members unless the audience mode is groups', async () => {
        const id = new ObjectId();
        const groupA = new ObjectId('66c10000000000000000000b');
        useContest(contestDocument(id, 'homework', {
            participantScopeMode: 'schools',
            participantGroupIds: [groupA],
        }));
        attend(id, 13);
        attend(id, 10);
        directory = new RecordingDirectory({
            students: [
                boundStudent(13, 'A000', '已参加甲', [groupA]),
                boundStudent(11, 'A001', '未参加甲', [groupA]),
                boundStudent(10, 'B002', '已参加乙', []),
            ],
            groups: [groupRow(groupA, 'alpha')],
        });
        const payload = await readParticipants(manager('homework'), 'homework', id);
        expect(payload.participants.map((person) => person.uid)).to.deep.equal([13, 10]);
        expect(payload.participants.some((person) => person.uid === 11)).to.equal(false);
    });

    it('returns exactly 2000 participants', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        for (let uid = 2; uid < 2002; uid += 1) attend(id, uid);
        const payload = await readParticipants(manager('homework'), 'homework', id);
        const uids = payload.participants.map((person) => person.uid);
        expect(uids.length).to.equal(2000);
        expect(new Set(uids).size).to.equal(2000);
        expect(Math.min(...uids)).to.equal(2);
        expect(Math.max(...uids)).to.equal(2001);
        expectLogged(id, 2000, []);
    });

    it('rejects more than 2000 participants', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        for (let uid = 2; uid < 2003; uid += 1) attend(id, uid);
        const attendedError = await rejectionOf(() => invoke(manager('homework'), 'homework', id));
        expect(attendedError instanceof Error ? attendedError.name : '').to.equal('ValidationError');
        expect(errorParams(attendedError)[0]).to.equal('participants');
        expect(errorParams(attendedError)[1]).to.equal(null);
        expect(String(errorParams(attendedError)[2])).to.equal(overCapMessage);

        const groupA = new ObjectId('66c10000000000000000000c');
        statuses.length = 0;
        useContest(contestDocument(id, 'exam', {
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        }));
        for (let uid = 2; uid < 2002; uid += 1) attend(id, uid);
        directory = new RecordingDirectory({
            students: [boundStudent(9000, 'OVER', '超出', [groupA])],
            groups: [groupRow(groupA, 'alpha')],
        });
        const unionError = await rejectionOf(() => invoke(manager('exam'), 'exam', id));
        expect(unionError instanceof Error ? unionError.name : '').to.equal('ValidationError');
        expect(String(errorParams(unionError)[2])).to.equal(overCapMessage);

        statuses.length = 0;
        names.clear();
        usePractice(practiceDocument(id));
        for (let uid = 2; uid < 2003; uid += 1) enroll(id, uid);
        const practiceError = await rejectionOf(() => invoke(manager('practice'), 'practice', id));
        expect(practiceError instanceof Error ? practiceError.name : '').to.equal('ValidationError');
        expect(errorParams(practiceError)[0]).to.equal('participants');
        expect(String(errorParams(practiceError)[2])).to.equal(overCapMessage);
    });

    it('reports a finalized time only for an exam', async () => {
        const id = new ObjectId();
        const finalized = new Date('2026-10-16T03:00:00.000Z');
        const cases: ManageCase[] = [
            { type: 'homework', rule: 'homework', perm: PERM.PERM_EDIT_HOMEWORK_SELF },
            { type: 'acm', rule: 'acm', perm: PERM.PERM_EDIT_CONTEST_SELF },
            { type: 'oi', rule: 'oi', perm: PERM.PERM_EDIT_CONTEST_SELF },
        ];
        for (const item of cases) {
            statuses.length = 0;
            names.clear();
            useContest(contestDocument(id, item.rule));
            attend(id, 71, { paperFinalizedAt: finalized });
            directory = new RecordingDirectory({
                students: [boundStudent(71, 'N071', '非考试', [])],
                groups: [],
            });
            const payload = await readParticipants(manager(item.type), item.type, id);
            expect(byUid(payload, 71).finalizedAt).to.equal(null);
            expect(byUid(payload, 71).attended).to.equal(true);
        }
        statuses.length = 0;
        names.clear();
        usePractice(practiceDocument(id));
        enroll(id, 71, { paperFinalizedAt: finalized });
        directory = new RecordingDirectory({
            students: [boundStudent(71, 'P071', '练习学生', [])],
            groups: [],
        });
        const practice = await readParticipants(manager('practice'), 'practice', id);
        expect(byUid(practice, 71).finalizedAt).to.equal(null);
    });

    it('does not mark a non-homework submission after the penalty time as late', async () => {
        const id = new ObjectId();
        const penaltySince = new Date('2026-10-16T08:00:00.000Z');
        const laterRid = ObjectId.createFromTime(Math.floor(penaltySince.getTime() / 1000) + 120);
        const cases: ManageCase[] = [
            { type: 'exam', rule: 'exam', perm: PERM.PERM_EDIT_CONTEST_SELF },
            { type: 'acm', rule: 'acm', perm: PERM.PERM_EDIT_CONTEST_SELF },
            { type: 'oi', rule: 'oi', perm: PERM.PERM_EDIT_CONTEST_SELF },
        ];
        for (const item of cases) {
            statuses.length = 0;
            names.clear();
            useContest(contestDocument(id, item.rule, { penaltySince }));
            attend(id, 81, { journal: [{ rid: laterRid, pid: 1 }] });
            directory = new RecordingDirectory({
                students: [boundStudent(81, 'N081', '非作业', [])],
                groups: [],
            });
            const payload = await readParticipants(manager(item.type), item.type, id);
            const person = byUid(payload, 81);
            expect(person.late).to.equal(false);
            expect(person.lastSubmitAt).to.equal(laterRid.getTimestamp().toISOString());
        }
    });

    it('accepts exactly 2000 participants when the last one only belongs to the audience group', async () => {
        const id = new ObjectId();
        const groupA = new ObjectId('66c10000000000000000000d');
        useContest(contestDocument(id, 'exam', {
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        }));
        for (let uid = 2; uid <= 2000; uid += 1) attend(id, uid);
        expect(statuses.length).to.equal(1999);
        directory = new RecordingDirectory({
            students: [boundStudent(9001, 'EDGE', '组内未参加', [groupA])],
            groups: [groupRow(groupA, 'alpha')],
        });
        const payload = await readParticipants(manager('exam'), 'exam', id);
        expect(payload.participants.length).to.equal(2000);
        expect(byUid(payload, 9001).attended).to.equal(false);
        expect(byUid(payload, 9001).studentId).to.equal('EDGE');
    });

    it('omits audience members whose user id is below 2', async () => {
        const id = new ObjectId();
        const groupA = new ObjectId('66c10000000000000000000e');
        useContest(contestDocument(id, 'homework', {
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        }));
        attend(id, 15);
        directory = new LeakyGroupDirectory(
            {
                students: [boundStudent(15, 'S015', '正常学生', [groupA])],
                groups: [groupRow(groupA, 'alpha')],
            },
            [
                boundStudent(1, 'U0001', '系统用户', [groupA]),
                boundStudent(0, 'U0000', '访客', [groupA]),
            ],
        );
        const payload = await readParticipants(manager('homework'), 'homework', id);
        expect(payload.participants.map((person) => person.uid)).to.deep.equal([15]);
        expect(byUid(payload, 15).studentId).to.equal('S015');
        expect(byUid(payload, 15).attended).to.equal(true);
    });

    it('registers /teach/:type/:id/exam-roster for manage_exam_answers-only without opening /participants and logs zero student PII (A38/A39)', async () => {
        const rosterRoute = routeNamed('teach_exam_roster');
        expect(rosterRoute.path).to.equal('/teach/:type/:id/exam-roster');

        const id = new ObjectId();
        const groupA = new ObjectId('66c10000000000000000000f');
        useContest(contestDocument(id, 'exam', {
            beginAt: new Date('2026-10-16T06:00:00.000Z'),
            endAt: new Date('2026-10-16T08:00:00.000Z'),
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        }));
        customCollaboratorCapabilities = ['view_set', 'manage_exam_answers'];
        directory = new RecordingDirectory({
            students: [boundStudent(31, 'SENSITIVE-SID-31', '敏感姓名甲', [groupA])],
            groups: [groupRow(groupA, '机考甲班')],
        });

        // A39: manage_exam_answers-only is STILL denied on /participants (view_roster)
        const rosterDenied = await rejectionOf(() => readParticipants(actor(maintainerUid), 'exam', id));
        expect(rosterDenied).to.be.instanceOf(PermissionError);

        // A38: manage_exam_answers-only succeeds on /exam-roster via handler
        const { loadTeachExamRoster } = requireFromTest('../src/lib/teach-participants.ts') as {
            loadTeachExamRoster: (
                nextDomainId: string,
                nextActor: TeachActor,
                type: unknown,
                nextId: ObjectId,
                query?: Record<string, unknown>,
                deps?: Record<string, unknown>,
            ) => Promise<Record<string, unknown>>;
        };
        const result = await withStudentDirectory(directory, () => loadTeachExamRoster(
            domainId,
            actor(maintainerUid),
            'exam',
            id,
            {},
            {
                now: new Date('2026-10-16T06:10:00.000Z'),
                resolvePublishedSeatRoster: async () => ({ status: 'none' }),
                listParticipantControls: async () => new Map(),
                listRounds: async () => [],
            },
        ));
        expect(result.totalCount).to.equal(1);
        expect(result.canManageExamAnswers).to.equal(true);
        expect(result.canEditContent).to.equal(false);
        const items = result.items as Array<Record<string, unknown>>;
        expect(items[0]).to.deep.include({
            uid: 31,
            studentId: 'SENSITIVE-SID-31',
            realName: '敏感姓名甲',
            stage: 'not_entered',
            paused: false,
        });
        expect(items[0]).not.to.have.property('problems');
        expect(items[0]).not.to.have.property('score');

        // Logs must never contain student PII (realName or studentId)
        const serializedLogs = logLines.map((line) => line.map((part) => String(part)).join(' ')).join('\n');
        expect(serializedLogs).not.to.include('SENSITIVE-SID-31');
        expect(serializedLogs).not.to.include('敏感姓名甲');

        // Empty page/pageSize strings default cleanly, while invalid page strings are rejected via TeachExamRosterHandler
        const handlerInstance = new rosterRoute.HandlerClass();
        handlerInstance.domain = { _id: domainId };
        handlerInstance.user = actor(maintainerUid);
        handlerInstance.response = {};
        handlerInstance.request = { query: { page: 'abc' }, params: {}, body: {}, json: null };
        handlerInstance.args = { domainId: 'forged-domain' };
        const badPageErr = await rejectionOf(() => withStudentDirectory(directory, async () => {
            await handlerInstance.get('forged-domain', 'exam', id);
        }));
        expect(badPageErr).to.be.instanceOf(ValidationError);

        // Practice is rejected on /exam-roster
        usePractice(practiceDocument(id));
        const practiceErr = await rejectionOf(() => withStudentDirectory(directory, () => loadTeachExamRoster(
            domainId,
            manager('practice'),
            'practice',
            id,
        )));
        expect(practiceErr).to.be.instanceOf(ValidationError);
    });

    it('forwards fields=identity from TeachParticipantsHandler to loadTeachParticipants using ATTENDANCE_PROJECTION without journal (T05-C-03)', async () => {
        const id = new ObjectId();
        useContest(contestDocument(id, 'homework'));
        attend(id, 10);
        await invoke(manager('homework'), 'homework', id, domainId, undefined, undefined, 'identity');
        expect(recordedStatusProjections).to.have.length(1);
        expect(Object.hasOwn(recordedStatusProjections[0], 'journal')).to.equal(false);
    });

    it('computes late submissions for configured sets using lateCoefficient (including late.history and exact-second setAcceptedAt boundary)', async () => {
        const id = new ObjectId();
        const onTimeAt = new Date('2026-10-16T08:00:00.000Z');
        const historyUntil = new Date('2026-10-17T00:00:00.000Z');
        const lateSec = Math.floor(onTimeAt.getTime() / 1000);
        const onTimeRid = ObjectId.createFromTime(lateSec - 60);
        const sameSecondRid = ObjectId.createFromTime(lateSec);
        const lateRid = ObjectId.createFromTime(lateSec + 7200);
        const setConfig = createDraftConfig('homework');
        setConfig.publication = 'published';
        // Teacher switched from late penalty to post-deadline practice: late.enabled is now false,
        // while late.history preserves the prior penalty window.
        setConfig.settings.late = {
            enabled: false,
            practice: true,
            history: [{ until: historyUntil, endAt: historyUntil, revision: 1, terms: { enabled: true, onTimeAt, rules: { 0: 0.8 } } }],
        };
        useContest(contestDocument(id, 'homework', { setConfig }));
        attend(id, 31, { journal: [{ rid: lateRid, pid: 1, setAcceptedAt: new Date('2026-10-16T10:00:00.000Z') }] });
        attend(id, 32, { journal: [{ rid: onTimeRid, pid: 1, setAcceptedAt: new Date('2026-10-16T07:59:00.000Z') }] });
        // Same-second boundary: onTimeAt = 08:00:00.000Z, setAcceptedAt = 08:00:00.500Z -> lateCoefficient < 1 -> late: true
        attend(id, 33, { journal: [{ rid: sameSecondRid, pid: 1, setAcceptedAt: new Date('2026-10-16T08:00:00.500Z') }] });
        directory = new RecordingDirectory({
            students: [
                boundStudent(31, 'S031', '迟交历史窗口', []),
                boundStudent(32, 'S032', '准时配置', []),
                boundStudent(33, 'S033', '同秒迟交边界', []),
            ],
            groups: [],
        });
        const payload = await readParticipants(manager('homework'), 'homework', id);
        expect(byUid(payload, 31).late).to.equal(true);
        expect(byUid(payload, 32).late).to.equal(false);
        expect(byUid(payload, 33).late).to.equal(true);
    });
});
