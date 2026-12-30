import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import { PERM, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, it } from 'node:test';

const Module = require('module');
const framework = require('../../../framework/framework');
const attachLib = require('../../hydrooj/src/lib/user-group-attach');
const { InMemoryStudentDirectory } = require('../../hydrooj/src/lib/testing/in-memory-student-directory');
const { registerStudentDirectory } = require('../../hydrooj/src/service/student-directory');

const modelPath = require.resolve('../src/model.ts');
const userModelPath = require.resolve('../../hydrooj/src/model/user');
const authPath = require.resolve('../src/auth.ts');
const errorsPath = require.resolve('../src/errors.ts');
const fileValidatePath = require.resolve('../src/file-validate.ts');
const packPath = require.resolve('../src/pack-format.ts');
const nameFormatPath = require.resolve('../src/name-format.ts');
const typesPath = require.resolve('../src/types.ts');

type AnyDoc = Record<string, unknown>;

function idsEqual(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !(value instanceof ObjectId) && !(value instanceof Date) && !Array.isArray(value);
}

function clone<T>(value: T): T {
    if (value instanceof ObjectId) return value;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map((item) => clone(item)) as T;
    if (isPlainObject(value)) {
        const out: Record<string, unknown> = {};
        for (const [key, nested] of Object.entries(value)) out[key] = clone(nested);
        return out as T;
    }
    return value;
}

function matches(doc: AnyDoc, query: Record<string, unknown>): boolean {
    return Object.entries(query).every(([key, expected]) => {
        if (key === '$or') {
            return (expected as Record<string, unknown>[]).some((candidate) => matches(doc, candidate));
        }
        const actual = doc[key];
        if (isPlainObject(expected)) {
            if ('$ne' in expected) return !idsEqual(actual, expected.$ne);
            if ('$in' in expected) {
                const list = expected.$in as unknown[];
                if (Array.isArray(actual)) return actual.some((item) => list.some((itemExpected) => idsEqual(item, itemExpected)));
                return list.some((itemExpected) => idsEqual(actual, itemExpected));
            }
            if ('$gt' in expected) return actual != null && (actual as Date | number) > (expected.$gt as Date | number);
            if ('$lte' in expected) return actual != null && (actual as Date | number) <= (expected.$lte as Date | number);
        }
        if (expected === null) return actual == null;
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => idsEqual(item, expected));
        return idsEqual(actual, expected);
    });
}

function sortRows(rows: AnyDoc[], spec: Record<string, number>): AnyDoc[] {
    const entries = Object.entries(spec);
    return [...rows].sort((left, right) => {
        for (const [key, dir] of entries) {
            const av = left[key];
            const bv = right[key];
            let cmp = 0;
            if (av instanceof Date && bv instanceof Date) cmp = av.getTime() - bv.getTime();
            else if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
            else cmp = String(av).localeCompare(String(bv));
            if (cmp !== 0) return dir < 0 ? -cmp : cmp;
        }
        return 0;
    });
}

function memoryCollection(uniqueKeys: string[][]) {
    const docs: AnyDoc[] = [];
    function keyOf(doc: AnyDoc, keys: string[]) {
        return keys.map((key) => String(doc[key])).join('\0');
    }
    function query(filter: Record<string, unknown>) {
        return docs.filter((doc) => matches(doc, filter));
    }
    return {
        docs,
        async insertOne(doc: AnyDoc) {
            const copy = clone(doc);
            for (const keys of uniqueKeys) {
                const key = keyOf(copy, keys);
                if (docs.some((existing) => keyOf(existing, keys) === key)) {
                    throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
                }
            }
            docs.push(copy);
            return { acknowledged: true, insertedId: copy._id };
        },
        async findOne(filter: Record<string, unknown>) {
            const found = query(filter)[0];
            return found ? clone(found) : null;
        },
        find(filter: Record<string, unknown> = {}) {
            let rows = query(filter).map((doc) => clone(doc));
            const cursor = {
                sort(spec: Record<string, number>) {
                    rows = sortRows(rows, spec);
                    return cursor;
                },
                limit(count: number) {
                    rows = rows.slice(0, count);
                    return cursor;
                },
                async toArray() {
                    return rows;
                },
            };
            return cursor;
        },
        async updateOne(filter: Record<string, unknown>, update: { $set: AnyDoc }) {
            const index = docs.findIndex((doc) => matches(doc, filter));
            if (index < 0) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
            Object.assign(docs[index], clone(update.$set));
            return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
        },
        async deleteOne(filter: Record<string, unknown>) {
            const index = docs.findIndex((doc) => matches(doc, filter));
            if (index < 0) return { acknowledged: true, deletedCount: 0 };
            docs.splice(index, 1);
            return { acknowledged: true, deletedCount: 1 };
        },
        async deleteMany(filter: Record<string, unknown>) {
            const before = docs.length;
            for (let i = docs.length - 1; i >= 0; i -= 1) {
                if (matches(docs[i], filter)) docs.splice(i, 1);
            }
            return { acknowledged: true, deletedCount: before - docs.length };
        },
        async countDocuments(filter: Record<string, unknown> = {}) {
            return query(filter).length;
        },
    };
}

const requestsColl = memoryCollection([['_id']]);
const submissionsColl = memoryCollection([['domainId', 'requestId', 'uid']]);
const filesColl = memoryCollection([
    ['domainId', 'fileId'],
    ['storagePath'],
    ['domainId', 'requestId', 'uid', 'slotId', 'version'],
]);
const stored = new Map<string, Buffer | string>();
const operations: string[] = [];
const notifications: number[][] = [];
const messages = { async send(_sender: number, uids: number[]) { notifications.push(uids); } };
const storage = {
    async put(path: string, file: Buffer | string) {
        stored.set(path, file);
        return path;
    },
    async del(paths: string[]) {
        for (const path of paths) stored.delete(path);
    },
    async signDownloadLink(path: string, name: string) {
        expect(stored.has(path)).to.equal(true);
        return `/download/${name}`;
    },
    async get(path: string) {
        const value = stored.get(path);
        if (!value) throw new Error(`Missing test asset: ${path}`);
        return Readable.from([typeof value === 'string' ? await readFile(value) : value]);
    },
};
const usersById = new Map<number, { _id: number; hasPerm(perm: bigint): boolean; hasPriv(priv: number): boolean }>();
let nanoidSeq = 0;
const coursesById = new Map<string, { _id: ObjectId; docId: ObjectId; domainId: string; kind: string; owner: number; maintainer?: number[]; title: string; dag?: Array<{ _id: number; title?: string }> }>();
let students: Array<{
    _id?: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    groupIds: ObjectId[];
    boundUserId: number | null;
    studentId: string;
    realName: string;
}> = [];
let groups: Array<{ _id: ObjectId; domainId: string; schoolId: ObjectId }> = [];
let userbindMissing = false;
let userbindNoGroups = false;

let hydroUsers: typeof import('hydrooj/src/model/user');

function actor(id: number, flags?: { perms?: bigint[]; privs?: number[] }) {
    const priv = (flags?.privs ?? []).reduce((mask, value) => mask | value, 0);
    const perm = (flags?.perms ?? []).reduce((mask, value) => mask | value, 0n);
    return new hydroUsers.User({ ...hydroUsers.default.defaultUser, _id: id, priv }, { perm });
}

class HandlerStub {
    domain = { _id: 'system' };
    user = teacher;
    request = { body: {} as Record<string, unknown> };
    response = { body: {} as { entries: { name: string; url: string }[]; csv: string; submittedCsv: string; manifest: string } };
    checkPriv(priv: number) { expect(this.user.hasPriv(priv)).to.equal(true); }
    back() {}
    url(name: string, args: { id: ObjectId }) { return `/${name}/${args.id}`; }
}

type TestHandler = HandlerStub & {
    get(domainId: string, id: ObjectId): Promise<void>;
    postCreate(domainId: string): Promise<void>;
    postUpdate(domainId: string, id: ObjectId): Promise<void>;
    postPublish(domainId: string, id: ObjectId): Promise<void>;
    postSave(domainId: string, id?: ObjectId): Promise<void>;
    postCopy(domainId: string, id: ObjectId): Promise<void>;
    postNudge(domainId: string, id: ObjectId): Promise<void>;
};
const routes = new Map<string, new () => TestHandler>();
function handler(name: string, user = teacher) {
    const Handler = routes.get(name);
    if (!Handler) throw new Error(`missing collect handler ${name}`);
    const instance = new Handler();
    instance.user = user;
    return instance;
}

const userbind = {
    async findStudentByUserId(domainId: string, uid: number) {
        return students.find((student) => student.domainId === domainId && student.boundUserId === uid) || null;
    },
    async findBoundStudentsByGroupIds(domainId: string, groupIds: ObjectId[]) {
        const want = new Set(groupIds.map(String));
        return students.filter(
            (student) => student.domainId === domainId && student.boundUserId !== null && student.boundUserId > 1 && student.groupIds.some((id) => want.has(String(id))),
        );
    },
    async findStudentsByGroupIds(domainId: string, groupIds: ObjectId[]) {
        const want = new Set(groupIds.map(String));
        return students.filter((student) => student.domainId === domainId && student.groupIds.some((id) => want.has(String(id))));
    },
    async listUserGroups(domainId: string, schoolId?: ObjectId) {
        return groups.filter((group) => group.domainId === domainId && (!schoolId || String(group.schoolId) === String(schoolId)));
    },
    async findStudentsByUserIds(domainId: string, uids: number[]) {
        const want = new Set(uids);
        const out: Record<string, { studentId: string; realName: string }> = {};
        for (const student of students) {
            if (student.domainId === domainId && student.boundUserId !== null && want.has(student.boundUserId)) {
                out[String(student.boundUserId)] = { studentId: student.studentId, realName: student.realName };
            }
        }
        return out;
    },
};

const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const filename = parent?.filename || '';
    if (filename === userModelPath) {
        if (request === '../service/db') return { collection: () => ({}) };
        if (request === '../service/bus') return { on() {} };
        if (request === './builtin') return { PERM, PRIV };
        if (request === '../utils') return { ArgMethod() {} };
        if (['../error', '../lib/avatar', '../lib/hash.hydro', '../lib/user-rename', './domain', './setting', './system', './token'].includes(request)) return {};
    }
    if (request === 'hydrooj' && filename.includes('krypton-collect/src')) {
        return {
            Handler: HandlerStub,
            Types: { ObjectId, String, Int: Number },
            param: () => () => undefined,
            OplogModel: { async log(_handler: HandlerStub, event: string) { operations.push(event); } },
            MessageModel: messages,
            CreateError: framework.CreateError,
            ForbiddenError: framework.ForbiddenError,
            NotFoundError: framework.NotFoundError,
            UserFacingError: framework.UserFacingError,
            ObjectId,
            PERM,
            PRIV,
            TrainingNotFoundError: class TrainingNotFoundError extends Error {
                name = 'TrainingNotFoundError';
            },
            TrainingModel: {
                async get(targetDomain: string, id: ObjectId) {
                    const found = coursesById.get(String(id));
                    if (!found || found.domainId !== targetDomain) {
                        throw Object.assign(new Error('training not found'), { name: 'TrainingNotFoundError' });
                    }
                    return clone(found);
                },
                getMulti(targetDomain: string, query: Record<string, unknown> = {}) {
                    const list = [...coursesById.values()].filter((course) => course.domainId === targetDomain && (!query.kind || course.kind === query.kind));
                    return { limit: (n: number) => ({ toArray: async () => clone(list.slice(0, n)) }) };
                },
            },
            nanoid: (len = 21) => `f${String(++nanoidSeq).padStart(Math.max(len - 1, 1), '0')}`,
            StorageModel: storage,
            UserModel: {
                async getById(_domainId: string, uid: number) {
                    return usersById.get(uid) ?? null;
                },
            },
            assertGroupsAttachable: attachLib.assertGroupsAttachable,
            describeGroupRefs: attachLib.describeGroupRefs,
            listAttachableGroups: attachLib.listAttachableGroups,
            studentDirectory: require('../../hydrooj/src/service/student-directory').studentDirectory,
        };
    }
    if (request === './db' && filename.includes('krypton-collect/src')) {
        return { requestsColl, submissionsColl, filesColl };
    }
    return originalLoad.call(this, request, parent, isMain);
};

for (const path of [modelPath, authPath, errorsPath, fileValidatePath, packPath, nameFormatPath, typesPath]) {
    delete require.cache[path];
}

let model: typeof import('../src/model.ts');
try {
    (globalThis as { Hydro?: { model: object } }).Hydro = { model: {} };
    hydroUsers = require(userModelPath);
    model = require(modelPath);
    require('../src/signing-model');
    const ctx = { Route(name: string, _path: string, Handler: new () => TestHandler) { routes.set(name, Handler); } };
    require('../src/handler').applyHandlers(ctx);
    require('../src/signing-handler').applySigningHandlers(ctx);
} finally {
    Module._load = originalLoad;
}

const domainId = 'system';
const schoolId = new ObjectId();
const otherSchoolId = new ObjectId();
const groupId = new ObjectId();
const extraGroupId = new ObjectId();
const otherGroupId = new ObjectId();
const teacher = actor(10, { perms: [PERM.PERM_CREATE_COLLECT] });
const manager = actor(5, { perms: [PERM.PERM_MANAGE_COLLECT] });
const collaborator = actor(20, { perms: [PERM.PERM_CREATE_COLLECT] });
const studentActor = actor(101);
const otherStudent = actor(102);

function pdf(extra = 'body') {
    return Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from(extra)]);
}
function zip() {
    return Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3, 4, 5]);
}
function jpg() {
    return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]);
}

function sha256(buf: Buffer) {
    return createHash('sha256').update(buf).digest('hex');
}

async function expectReject(work: () => Promise<unknown>, name: string, needle?: string) {
    try {
        await work();
    } catch (error) {
        expect((error as { name?: string }).name).to.equal(name);
        if (needle) {
            const params = (error as { params?: unknown[] }).params;
            const text = Array.isArray(params) && params.length ? String(params[0]) : error instanceof Error ? error.message : String(error);
            expect(text).to.include(needle);
        }
        return;
    }
    expect.fail(`expected ${name}`);
}

function futureDate(ms = 60 * 60 * 1000) {
    return new Date(Date.now() + ms);
}

const attachDirectory = new InMemoryStudentDirectory();

function syncAttachDirectory() {
    attachDirectory.schools = [
        { _id: schoolId, domainId, name: '本校', staffUids: [teacher._id, manager._id, collaborator._id] },
        { _id: otherSchoolId, domainId, name: '外校', staffUids: [teacher._id, manager._id, collaborator._id] },
    ];
    attachDirectory.groups = groups.map((group) => ({
        _id: group._id,
        domainId: group.domainId,
        schoolId: group.schoolId,
        name: '用户组',
        teacherAttachable: true as const,
    }));
    attachDirectory.students = [];
    registerStudentDirectory(attachDirectory);
}

async function createDraft(overrides: Record<string, unknown> = {}) {
    return model.createRequest(domainId, teacher._id, {
        schoolId,
        groupIds: [groupId],
        title: '收集作业',
        description: '说明',
        slots: [{ title: '报告', required: true, allowedExt: ['pdf', 'zip', 'jpg'], maxFiles: 2 }],
        dueAt: futureDate(),
        ...overrides,
    }, teacher);
}

async function createPublished(overrides: Record<string, unknown> = {}) {
    const draft = await createDraft(overrides);
    return model.publishRequest(domainId, draft._id, teacher, draft.revision);
}

async function submitPdf(
    request: Awaited<ReturnType<typeof model.getRequest>>,
    uid: number,
    originalName: string,
    body: Buffer,
    slotId = request.slots[0].id,
) {
    await model.putStudentFile({
        request,
        uid,
        slotId,
        originalName,
        size: body.length,
        bytes: body,
    });
    return model.confirmSubmit(request, uid);
}

beforeEach(() => {
    requestsColl.docs.length = 0;
    submissionsColl.docs.length = 0;
    filesColl.docs.length = 0;
    stored.clear();
    operations.length = 0;
    notifications.length = 0;
    usersById.clear();
    usersById.set(collaborator._id, collaborator);
    usersById.set(teacher._id, teacher);
    coursesById.clear();
    nanoidSeq = 0;
    userbindMissing = false;
    userbindNoGroups = false;
    groups = [
        { _id: groupId, domainId, schoolId },
        { _id: extraGroupId, domainId, schoolId },
        { _id: otherGroupId, domainId, schoolId: otherSchoolId },
    ];
    students = [
        { domainId, schoolId, groupIds: [groupId], boundUserId: 101, studentId: '24000001', realName: '甲' },
        { domainId, schoolId, groupIds: [groupId], boundUserId: 102, studentId: '24000002', realName: '乙' },
        { domainId, schoolId: otherSchoolId, groupIds: [otherGroupId], boundUserId: 201, studentId: '99000001', realName: '丙' },
    ];
    (globalThis as { Hydro?: { model?: { userbind?: unknown } } }).Hydro = {
        model: {
            get userbind() {
                if (userbindMissing) return {};
                if (userbindNoGroups) {
                    return {
                        findStudentByUserId: userbind.findStudentByUserId,
                        findBoundStudentsByGroupIds: userbind.findBoundStudentsByGroupIds,
                    };
                }
                return userbind;
            },
        },
    };
    syncAttachDirectory();
});

describe('collect admin saves', () => {
    it('validates every collaborator before saving a draft, an edit or a publish', async () => {
        usersById.set(studentActor._id, studentActor);
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        usersById.set(admin._id, admin);
        const edit = handler('admin_collect_edit');
        const body = {
            title: '报告', schoolId: String(schoolId), groupIds: String(groupId), dueAt: futureDate().toISOString(),
            slots: [{ title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            maxFileBytes: 1024, maxTotalBytes: 2048, maxFiles: 2,
        };
        edit.request.body = { ...body, collaboratorUids: ['20', '101'] };
        await expectReject(() => edit.postCreate(domainId), 'CollectForbiddenError', '创建');
        expect(requestsColl.docs).to.have.length(0);

        edit.request.body = { ...body, collaboratorUids: ['10', '20', '20', '9'] };
        await edit.postCreate(domainId);
        const id = requestsColl.docs[0]._id as ObjectId;
        const draft = await model.getRequest(domainId, id);
        expect(draft.revision).to.equal(1);
        expect(draft.collaboratorUids).to.deep.equal([collaborator._id, admin._id]);

        edit.request.body = { ...body, title: '新标题', revision: draft.revision, collaboratorUids: '20,999' };
        await expectReject(() => edit.postUpdate(domainId, id), 'CollectFileRejectedError', '不存在');
        edit.request.body.collaboratorUids = '20,invalid';
        await expectReject(() => edit.postUpdate(domainId, id), 'CollectForbiddenError');
        edit.request.body.collaboratorUids = '101';
        await expectReject(() => edit.postPublish(domainId, id), 'CollectForbiddenError');
        expect(await model.getRequest(domainId, id)).to.deep.equal(draft);
        expect(operations).to.deep.equal(['collect.create']);
        expect(notifications).to.deep.equal([]);

        delete edit.request.body.collaboratorUids;
        delete edit.request.body.revision;
        await expectReject(() => edit.postUpdate(domainId, id), 'CollectRevisionConflictError');
        edit.request.body.revision = draft.revision;
        await edit.postUpdate(domainId, id);
        const cleared = await model.getRequest(domainId, id);
        expect(cleared.revision).to.equal(2);
        expect(cleared.title).to.equal('新标题');
        expect(cleared.collaboratorUids).to.deep.equal([]);
        edit.request.body.collaboratorUids = '20';
        await expectReject(() => edit.postUpdate(domainId, id), 'CollectRevisionConflictError');
        expect(await model.getRequest(domainId, id)).to.deep.equal(cleared);
        edit.request.body.revision = cleared.revision;
        await edit.postPublish(domainId, id);
        const published = await model.getRequest(domainId, id);
        expect(published.status).to.equal('published');
        expect(published.collaboratorUids).to.deep.equal([collaborator._id]);
        expect(operations).to.deep.equal(['collect.create', 'collect.update', 'collect.publish']);
        expect(notifications).to.deep.equal([[101, 102]]);
    });

    it('keeps signing saves and copies atomic when a collaborator is missing or loses permission', async () => {
        const edit = handler('admin_collect_sign', actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] }));
        edit.request.body = {
            title: '签署', schoolId: String(schoolId), groupIds: String(groupId), dueAt: futureDate().toISOString(),
            collaboratorUids: '10， 999',
        };
        await expectReject(() => edit.postSave(domainId), 'CollectFileRejectedError', '不存在');
        expect(requestsColl.docs).to.have.length(0);
        edit.request.body.collaboratorUids = '10， 20';
        await edit.postSave(domainId);
        const id = requestsColl.docs[0]._id as ObjectId;
        const draft = await model.getRequest(domainId, id);
        expect(draft.collaboratorUids).to.deep.equal([10, 20]);
        expect(draft.revision).to.equal(1);
        await edit.postCopy(domainId, id);
        expect(requestsColl.docs[1].collaboratorUids).to.deep.equal([10, 20]);
        expect(requestsColl.docs[1].revision).to.equal(1);

        usersById.set(collaborator._id, actor(collaborator._id));
        edit.request.body.revision = draft.revision;
        edit.request.body.title = '新标题';
        await expectReject(() => edit.postSave(domainId, id), 'CollectForbiddenError');
        await expectReject(() => edit.postCopy(domainId, id), 'CollectForbiddenError');
        expect(await model.getRequest(domainId, id)).to.deep.equal(draft);
        expect(requestsColl.docs).to.have.length(2);
        edit.request.body.collaboratorUids = '10';
        await edit.postSave(domainId, id);
        const saved = await model.getRequest(domainId, id);
        expect(saved.revision).to.equal(2);
        expect(saved.collaboratorUids).to.deep.equal([10]);
        expect(saved.title).to.equal('新标题');
    });
});

describe('krypton-collect model helpers', () => {
    it('rejects unknown kinds in student lists and pending counts as well as detail reads', async () => {
        const request = await createPublished();
        await requestsColl.updateOne({ _id: request._id }, { $set: { kind: 'future' } });
        await expectReject(() => model.listRequestsForStudent(domainId, 101), 'TypeError');
        await expectReject(() => model.listPendingForUser(domainId, 101), 'TypeError');
    });

    it('lets a new administrator explicitly grant the former signing owner collaborator access', async () => {
        const formerAdmin = actor(teacher._id, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const draft = await model.createRequest(domainId, teacher._id, {
            kind: 'signing', title: '安全知情书', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, formerAdmin);
        expect(await model.listRequestsForTeacher(domainId, teacher)).to.have.length(0);
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const updated = await model.updateRequest(domainId, draft._id, admin, draft.revision, { collaboratorUids: [teacher._id] });
        expect(updated.collaboratorUids).to.deep.equal([teacher._id]);
        expect(await model.listRequestsForTeacher(domainId, teacher)).to.have.length(1);
        await expectReject(() => model.updateRequest(domainId, draft._id, teacher, updated.revision, { title: '不能编辑' }), 'CollectForbiddenError');
    });

    it('rejects unknown collection kinds without rewriting legacy requests', async () => {
        const { collectKind } = require('../src/types') as typeof import('../src/types');
        const legacy = {};
        expect(collectKind(legacy)).to.equal('files');
        expect(legacy).to.deep.equal({});
        expect(() => collectKind({ kind: 'future' })).to.throw(TypeError);
        const draft = await createDraft();
        await requestsColl.updateOne({ _id: draft._id }, { $set: { kind: 'future' } });
        await expectReject(() => model.getRequest(domainId, draft._id), 'TypeError');
        await expectReject(() => model.createRequest(domainId, teacher._id, {
            kind: 'signing', title: '安全知情书', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, teacher), 'CollectForbiddenError');
    });

    it('validates signing rectangles against visible page bounds and rejects unknown fields', () => {
        const { parseSigningFields } = require('../src/signing-protocol') as typeof import('../src/signing-protocol');
        const pages = [{ x: 20, y: 30, width: 200, height: 300, rotation: 90, userUnit: 2 }];
        const field = { kind: 'signature', page: 1, x: 30, y: 40, width: 100, height: 50 };
        expect(parseSigningFields([field], pages)[0].x).to.equal(30);
        for (const invalid of [
            { ...field, kind: 'class' }, { ...field, page: 2 }, { ...field, page: 0 },
            { ...field, x: 19 }, { ...field, y: 29 }, { ...field, width: 200 },
            { ...field, height: 0 }, { ...field, x: Number.NaN }, { ...field, uid: 1 }, { ...field, fontSize: 0 },
        ]) expect(() => parseSigningFields([invalid], pages)).to.throw();
    });

    it('opens only unsigned or explicitly reopened generations without invalidating the previous success', () => {
        const { signingRoundOpen } = require('../src/signing-protocol') as typeof import('../src/signing-protocol');
        expect(signingRoundOpen({ generation: 0, signedGeneration: null })).to.equal(true);
        expect(signingRoundOpen({ generation: 0, signedGeneration: 0 })).to.equal(false);
        const reopened = { generation: 1, signedGeneration: 0 };
        expect(signingRoundOpen(reopened)).to.equal(true);
        expect(reopened.signedGeneration).to.equal(0);
        expect(() => signingRoundOpen({ generation: 1, signedGeneration: 2 })).to.throw(TypeError);
        expect(() => signingRoundOpen({ generation: -1, signedGeneration: null })).to.throw(TypeError);
    });
    it('includes unbound roster students, deduplicates groups, and follows live membership for signing only', async () => {
        students.forEach((student) => { student._id = new ObjectId(); });
        students[1].boundUserId = null;
        students[1].groupIds.push(extraGroupId);
        const all = await model.resolveSigningAudience(domainId, schoolId, [groupId, extraGroupId]);
        expect(all.map((row) => row.studentId)).to.deep.equal(['24000001', '24000002']);
        expect(all[1].boundUserId).to.equal(null);
        expect(await model.resolveAudience(domainId, schoolId, [groupId])).to.have.length(1);
        students[0].groupIds = [];
        expect(await model.resolveSigningAudience(domainId, schoolId, [groupId])).to.have.length(1);
        students[1].boundUserId = 0;
        await expectReject(() => model.resolveSigningAudience(domainId, schoolId, [groupId]), 'TypeError');
    });

    it('projects live signing group membership only within the activity, including unbound and shared students', async () => {
        const { signingProgress } = require('../src/signing-model') as typeof import('../src/signing-model');
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const request = await model.createRequest(domainId, admin._id, {
            kind: 'signing', title: '安全知情书', schoolId, groupIds: [groupId, extraGroupId], dueAt: futureDate(),
        }, admin);
        students.forEach((student) => { student._id = new ObjectId(); });
        students[0].groupIds = [groupId, extraGroupId, otherGroupId];
        students[1].boundUserId = null;
        students[1].groupIds = [extraGroupId];
        const first = await signingProgress(request);
        expect(first.rows.map((row) => [row.studentId, row.groupIds])).to.deep.equal([
            ['24000001', [String(groupId), String(extraGroupId)]],
            ['24000002', [String(extraGroupId)]],
        ]);
        expect(first.rows[1].status).to.equal('unbound');
        students[0].groupIds = [otherGroupId];
        students[1].groupIds = [groupId];
        expect((await signingProgress(request)).rows.map((row) => [row.studentId, row.groupIds])).to.deep.equal([
            ['24000002', [String(groupId)]],
        ]);
    });

    it('saves signing audience and cutoff under the request lock without treating them as upload rules', async () => {
        const { withCollectLock, collectRequestLockKey } = require('../src/lock') as typeof import('../src/lock');
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const draft = await model.createRequest(domainId, admin._id, {
            kind: 'signing', title: '安全知情书', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, admin);
        let release: () => void;
        let entered: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const ready = new Promise<void>((resolve) => { entered = resolve; });
        const held = withCollectLock(collectRequestLockKey(domainId, String(draft._id)), async () => {
            entered();
            await gate;
        });
        await ready;
        let completed = false;
        const saving = model.updateRequest(domainId, draft._id, admin, draft.revision, {
            title: '延长签署', dueAt: futureDate(7200000), groupIds: [groupId],
        }).then((value) => { completed = true; return value; });
        try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(completed).to.equal(false);
        } finally { release(); }
        await held;
        const updated = await saving;
        expect(updated.title).to.equal('延长签署');
        expect(updated.groupIds.map(String)).to.deep.equal([String(groupId)]);
        await expectReject(() => model.updateRequest(domainId, draft._id, admin, updated.revision, { maxFiles: 3 }), 'CollectFileRejectedError');
    });

    it('requires a confirmed complete document, but permits an entirely unbound signing audience', async () => {
        const { signingFingerprint } = require('../src/signing-protocol') as typeof import('../src/signing-protocol');
        students.forEach((student) => {
            student._id = new ObjectId();
            student.boundUserId = null;
        });
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const draft = await model.createRequest(domainId, admin._id, {
            kind: 'signing', title: '安全知情书', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, admin);
        await expectReject(() => model.publishRequest(domainId, draft._id, admin, draft.revision), 'CollectFileRejectedError');
        const { PDFDocument } = require('pdf-lib') as typeof import('pdf-lib');
        const pdfDocument = await PDFDocument.create();
        pdfDocument.addPage([600, 800]);
        const makeAsset = (storagePath: string, bytes: Buffer) => {
            stored.set(storagePath, bytes);
            return { storagePath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        };
        const asset = makeAsset('collect/test/source', Buffer.from(await pdfDocument.save()));
        const font = makeAsset('collect/test/font', await readFile(join(__dirname, '../assets/NotoSansSC-VF.ttf')));
        const document: import('../src/signing-types').SigningDocument = {
            source: { ...asset, ext: 'pdf', originalName: 'notice.pdf' }, pdf: asset, font,
            pages: [{ x: 0, y: 0, width: 600, height: 800, rotation: 0, userUnit: 1 }],
            fields: (['studentId', 'realName', 'signedAt', 'signature'] as const).map((kind, i) => ({
                kind, page: 1, x: 50, y: 50 + i * 50, width: 300, height: 40, fontSize: 12,
            })),
            fingerprint: '', confirmedFingerprint: null,
        };
        document.fingerprint = signingFingerprint(document);
        await requestsColl.updateOne({ _id: draft._id }, { $set: { signing: document } });
        await expectReject(() => model.publishRequest(domainId, draft._id, admin, draft.revision), 'CollectFileRejectedError');
        document.confirmedFingerprint = document.fingerprint;
        document.fields[0].x += 10;
        await requestsColl.updateOne({ _id: draft._id }, { $set: { signing: document } });
        await expectReject(() => model.publishRequest(domainId, draft._id, admin, draft.revision), 'CollectFileRejectedError');
        document.fingerprint = signingFingerprint(document);
        document.confirmedFingerprint = document.fingerprint;
        await requestsColl.updateOne({ _id: draft._id }, { $set: { signing: document } });
        const published = await model.publishRequest(domainId, draft._id, admin, draft.revision);
        expect(published.status).to.equal('published');
        expect(published.slots).to.deep.equal([]);
        await expectReject(() => model.ensureSubmission(domainId, published, 101), 'CollectForbiddenError');
        await expectReject(() => model.confirmSubmit(published, 101), 'CollectForbiddenError');
        await expectReject(() => model.updateRequest(domainId, draft._id, admin, published.revision, { description: '替换正文' }), 'CollectSlotLockedError');
        await expectReject(() => model.closeRequest(domainId, draft._id, teacher, published.revision), 'CollectForbiddenError');

        const changedRosterDraft = await model.createRequest(domainId, admin._id, {
            kind: 'signing', title: '名单变化后重新校验', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, admin);
        document.fields.find((field) => field.kind === 'realName')!.width = 24;
        document.fingerprint = signingFingerprint(document);
        document.confirmedFingerprint = document.fingerprint;
        await requestsColl.updateOne({ _id: changedRosterDraft._id }, { $set: { signing: document } });
        students[0].realName = '张三李四王';
        await expectReject(() => model.publishRequest(domainId, changedRosterDraft._id, admin, changedRosterDraft.revision), 'CollectFileRejectedError');
        expect((await model.getRequest(domainId, changedRosterDraft._id)).status).to.equal('draft');
    });

    it('does not let a signing file owner bypass administrator or named collaborator download permission', async () => {
        const request = await createPublished();
        await submitPdf(request, 101, 'own.pdf', pdf());
        const fileId = String(filesColl.docs[0].fileId);
        expect((await model.getFileForDownload(request, studentActor, fileId)).uid).to.equal(101);
        const signing = { ...request, kind: 'signing' as const };
        await expectReject(() => model.getFileForDownload(signing, studentActor, fileId), 'CollectForbiddenError');
        await expectReject(() => model.getFileForDownload(signing, manager, fileId), 'CollectForbiddenError');
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        await expectReject(() => model.getFileForDownload(signing, admin, fileId), 'CollectNotFoundError');
        submissionsColl.docs[0].kind = 'signing';
        submissionsColl.docs[0].signing = { generation: 0, signedGeneration: 0, acceptedFileIds: [fileId] };
        expect((await model.getFileForDownload(signing, admin, fileId)).fileId).to.equal(fileId);
        expect((await model.getFileForDownload({ ...signing, collaboratorUids: [collaborator._id] }, collaborator, fileId)).fileId).to.equal(fileId);
    });

    it('generates slot ids, maps jpeg, and rejects illegal quotas or extensions', () => {
        const slots = model.normalizeCollectSlots([
            { title: ' 附件 ', allowedExt: ['jpeg', 'PDF', 'jpeg'], maxFiles: 3 },
        ]);
        expect(slots).to.have.length(1);
        expect(slots[0].id).to.match(/^[a-f0-9]{8}$/);
        expect(slots[0].title).to.equal('附件');
        expect(slots[0].required).to.equal(true);
        expect(slots[0].allowedExt).to.deep.equal(['jpg', 'pdf']);
        expect(slots[0].maxFiles).to.equal(3);

        expect(() => model.normalizeCollectSlots([{ title: 'x', allowedExt: ['exe'] }])).to.throw();
        expect(() => model.normalizeCollectQuotas({ maxFileBytes: 32 * 1024 * 1024 + 1 })).to.throw();
        expect(() => model.parseCollectDueAt('not-a-date')).to.throw();
    });

    it('indexes slot files by createdAt then _id, and keeps array order without timestamps', () => {
        const early = new Date('2026-01-01T00:00:00.000Z');
        const late = new Date('2026-01-02T00:00:00.000Z');
        const earlyId = new ObjectId('000000000000000000000001');
        const lateId = new ObjectId('000000000000000000000002');
        const stamped = [
            { fileId: 'z-late', slotId: 'report', createdAt: late, _id: lateId },
            { fileId: 'a-early', slotId: 'report', createdAt: early, _id: earlyId },
            { fileId: 'other', slotId: 'extra', createdAt: early, _id: earlyId },
        ];
        expect(model.fileIndexInSlot(stamped, 'report', 'a-early')).to.equal(1);
        expect(model.fileIndexInSlot(stamped, 'report', 'z-late')).to.equal(2);
        expect(model.fileIndexInSlot(stamped, 'extra', 'other')).to.equal(1);

        const sameTime = [
            { fileId: 'z', slotId: 'report', createdAt: early, _id: lateId },
            { fileId: 'a', slotId: 'report', createdAt: early, _id: earlyId },
        ];
        expect(model.fileIndexInSlot(sameTime, 'report', 'a')).to.equal(1);
        expect(model.fileIndexInSlot(sameTime, 'report', 'z')).to.equal(2);

        const unstamped = [
            { fileId: 'z', slotId: 'report' },
            { fileId: 'a', slotId: 'report' },
        ];
        expect(model.fileIndexInSlot(unstamped, 'report', 'z')).to.equal(1);
        expect(model.fileIndexInSlot(unstamped, 'report', 'a')).to.equal(2);
        expect(() => model.fileIndexInSlot(unstamped, 'report', 'missing')).to.throw(TypeError);
    });

    it('renders assigned names from the template and 1-based index', () => {
        expect(model.assignedNameForFile(
            { fileNameTemplate: '{originalStem}_{index}' },
            { uid: 9, studentId: '24000001', realName: '张三' },
            { title: '实验报告' },
            { fileId: 'f1', originalName: 'lab.pdf', ext: 'pdf', slotId: 'report' },
            2,
        )).to.equal('lab_2.pdf');
        expect(model.assignedNameForFile(
            { fileNameTemplate: '{studentId}' },
            { uid: 42, studentId: '', realName: '' },
            { title: '实验报告' },
            { fileId: 'f1', originalName: 'lab.pdf', ext: 'pdf', slotId: 'report' },
            1,
        )).to.equal('unbound-UID42.pdf');
        expect(model.nextAssignedNameForSlot(
            { fileNameTemplate: '{originalStem}_{index}' },
            { uid: 9, studentId: '24000001', realName: '张三' },
            { id: 'report', title: '实验报告', allowedExt: ['pdf'] },
            2,
        )).to.equal('未交_2.pdf');
    });
});

describe('krypton-collect audience', () => {
    it('fails closed when userbind resolvers are missing', async () => {
        userbindMissing = true;
        await expectReject(() => model.userbindOrThrow(), 'TypeError');
    });

    it('filters by school and dedups boundUserId', async () => {
        students.push({ domainId, schoolId, groupIds: [groupId], boundUserId: 101, studentId: '24000001', realName: '甲-重复' });
        const audience = await model.resolveAudience(domainId, schoolId, [groupId, extraGroupId]);
        expect(audience.map((row) => row.boundUserId).sort()).to.deep.equal([101, 102]);
        expect(audience.every((row) => String(row.schoolId) === String(schoolId))).to.equal(true);
        expect(await model.isAudienceMember(domainId, 101, { schoolId, groupIds: [groupId] })).to.equal(true);
        expect(await model.isAudienceMember(domainId, 201, { schoolId, groupIds: [groupId] })).to.equal(false);
        expect(await model.isAudienceMember(domainId, 1, { schoolId, groupIds: [groupId] })).to.equal(false);
    });
});

describe('krypton-collect requests', () => {
    it('creates a draft and CASes updates', async () => {
        const created = await createDraft();
        expect(created.status).to.equal('draft');
        expect(created.revision).to.equal(1);
        expect(created.slots[0].id).to.match(/^[a-f0-9]{8}$/);
        const updated = await model.updateRequest(domainId, created._id, teacher, 1, { title: '新标题', dueAt: futureDate(7200000) });
        expect(updated.title).to.equal('新标题');
        expect(updated.revision).to.equal(2);
        await expectReject(() => model.updateRequest(domainId, created._id, teacher, 1, { title: '冲突' }), 'CollectRevisionConflictError');
        await expectReject(
            () => model.updateRequest(domainId, created._id, teacher, updated.revision, { description: 'x'.repeat(20001) }),
            'CollectFileRejectedError',
            '说明过长',
        );
    });

    it('rejects publish without bound audience or when groups are from another school', async () => {
        const empty = await createDraft({ groupIds: [extraGroupId] });
        await expectReject(() => model.publishRequest(domainId, empty._id, teacher, empty.revision), 'CollectAudienceEmptyError');

        const cross = await createDraft({ groupIds: [otherGroupId] });
        await expectReject(() => model.publishRequest(domainId, cross._id, teacher, cross.revision), 'CollectFileRejectedError', '学校');

        userbindNoGroups = true;
        const noResolver = await createDraft();
        await expectReject(() => model.publishRequest(domainId, noResolver._id, teacher, noResolver.revision), 'TypeError');
    });

    it('publishes, closes, reopens, and archives', async () => {
        const published = await createPublished();
        expect(published.status).to.equal('published');
        expect(published.publishedAt).to.be.instanceOf(Date);

        const closed = await model.closeRequest(domainId, published._id, teacher, published.revision);
        expect(closed.status).to.equal('closed');
        await expectReject(() => model.reopenRequest(domainId, closed._id, teacher, closed.revision, new Date(Date.now() - 1000)), 'CollectFileRejectedError', '截止');

        const reopened = await model.reopenRequest(domainId, closed._id, teacher, closed.revision, futureDate());
        expect(reopened.status).to.equal('published');
        const archived = await model.archiveRequest(domainId, reopened._id, teacher, reopened.revision);
        expect(archived.status).to.equal('archived');
        await expectReject(() => model.updateRequest(domainId, archived._id, teacher, archived.revision, { title: 'x' }), 'CollectForbiddenError');
    });

    it('deletes only empty drafts and locks slots after a submitted row', async () => {
        const empty = await createDraft();
        await model.deleteRequestIfEmpty(domainId, empty._id, teacher, empty.revision);
        expect(requestsColl.docs).to.have.length(0);

        const published = await createPublished();
        const body = pdf();
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'a.pdf',
            size: body.length,
            bytes: body,
        });
        await model.confirmSubmit(published, 101);
        await expectReject(
            () => model.updateRequest(domainId, published._id, teacher, published.revision, {
                slots: [{ id: published.slots[0].id, title: '改槽', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            }),
            'CollectSlotLockedError',
        );
        const renamed = await model.updateRequest(domainId, published._id, teacher, published.revision, { title: '仍可改标题' });
        expect(renamed.title).to.equal('仍可改标题');
        await expectReject(() => model.deleteRequestIfEmpty(domainId, renamed._id, teacher, renamed.revision), 'CollectForbiddenError', '文件');
    });

    it('sets collaborators after stripping the owner and rejecting students', async () => {
        const draft = await createDraft();
        await expectReject(
            () => model.updateRequest(domainId, draft._id, teacher, draft.revision, { collaboratorUids: [1] }),
            'CollectForbiddenError',
        );
        const student = actor(103);
        usersById.set(103, student);
        await expectReject(
            () => model.updateRequest(domainId, draft._id, teacher, draft.revision, { collaboratorUids: [103] }),
            'CollectForbiddenError',
            '创建',
        );
        const updated = await model.updateRequest(domainId, draft._id, teacher, draft.revision, {
            collaboratorUids: [teacher._id, collaborator._id, collaborator._id],
        });
        expect(updated.collaboratorUids).to.deep.equal([collaborator._id]);
        const renamed = await model.updateRequest(domainId, draft._id, teacher, updated.revision, { title: '变更标题' });
        expect(renamed.collaboratorUids).to.deep.equal(updated.collaboratorUids);
    });

    it('defaults requireCourseExamComplete off and rejects enabling it without a course', async () => {
        const created = await createDraft();
        expect(created.requireCourseExamComplete).to.equal(false);
        await expectReject(
            () => createDraft({ requireCourseExamComplete: true }),
            'CollectForbiddenError',
            '须先关联课程',
        );
        const courseId = new ObjectId();
        coursesById.set(String(courseId), {
            _id: courseId,
            docId: courseId,
            domainId,
            kind: 'course',
            owner: teacher._id,
            title: '教师自建课程',
            dag: [{ _id: 1, title: '第一章' }],
        });
        const gated = await createDraft({
            requireCourseExamComplete: true,
            courseRef: { courseId, chapterId: 1 },
        });
        expect(gated.requireCourseExamComplete).to.equal(true);
        expect(String(gated.courseRef?.courseId)).to.equal(String(courseId));
        await expectReject(
            () => model.updateRequest(domainId, gated._id, teacher, gated.revision, { courseRef: null }),
            'CollectForbiddenError',
            '须先关联课程',
        );
        const cleared = await model.updateRequest(domainId, gated._id, teacher, gated.revision, {
            courseRef: null,
            requireCourseExamComplete: false,
        });
        expect(cleared.requireCourseExamComplete).to.equal(false);
        expect(cleared.courseRef).to.equal(null);
        expect(() => model.parseRequireCourseExamComplete('yes')).to.throw();
    });

    it('accepts a courseRef without chapterId as a whole-course attach', async () => {
        const courseId = new ObjectId();
        coursesById.set(String(courseId), {
            _id: courseId,
            docId: courseId,
            domainId,
            kind: 'course',
            owner: teacher._id,
            title: '整课绑定课程',
            dag: [{ _id: 1, title: '第一章' }],
        });
        const created = await createDraft({ courseRef: { courseId } });
        expect(String(created.courseRef?.courseId)).to.equal(String(courseId));
        expect(created.courseRef?.chapterId).to.equal(undefined);
        const gated = await createDraft({
            requireCourseExamComplete: true,
            courseRef: { courseId },
        });
        expect(gated.requireCourseExamComplete).to.equal(true);
    });

    it('rejects attaching another teacher unmanaged course, missing course, or missing chapterId', async () => {
        const otherTeacherCourseId = new ObjectId();
        coursesById.set(String(otherTeacherCourseId), {
            _id: otherTeacherCourseId,
            docId: otherTeacherCourseId,
            domainId,
            kind: 'course',
            owner: 99,
            title: '他人隐藏课程',
            dag: [{ _id: 1, title: '第一章' }],
        });
        const ownCourseId = new ObjectId();
        coursesById.set(String(ownCourseId), {
            _id: ownCourseId,
            docId: ownCourseId,
            domainId,
            kind: 'course',
            owner: teacher._id,
            title: '本人课程',
            dag: [{ _id: 1, title: '第一章' }],
        });

        await expectReject(
            () => createDraft({ courseRef: { courseId: otherTeacherCourseId, chapterId: 1 } }),
            'CollectForbiddenError',
        );
        await expectReject(
            () => createDraft({ courseRef: { courseId: new ObjectId(), chapterId: 1 } }),
            'CollectForbiddenError',
        );
        await expectReject(
            () => createDraft({ courseRef: { courseId: ownCourseId, chapterId: 999 } }),
            'CollectForbiddenError',
        );
        const cleanDraft = await createDraft();
        await expectReject(
            () => model.updateRequest(domainId, cleanDraft._id, teacher, cleanDraft.revision, {
                courseRef: { courseId: otherTeacherCourseId, chapterId: 1 },
            }),
            'CollectForbiddenError',
        );
    });
});

describe('krypton-collect lists', () => {
    it('lists teacher/student/pending views and treats left-group submitted rows as history', async () => {
        const published = await createPublished();
        const body = pdf();
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'a.pdf',
            size: body.length,
            bytes: body,
        });
        await model.confirmSubmit(published, 101);

        const teacherList = await model.listRequestsForTeacher(domainId, teacher);
        expect(teacherList.map((row) => String(row._id))).to.deep.equal([String(published._id)]);
        const current = await model.getRequest(domainId, published._id);
        const afterCollab = await model.updateRequest(domainId, current._id, teacher, current.revision, { collaboratorUids: [collaborator._id] });
        expect(afterCollab.collaboratorUids).to.include(collaborator._id);
        expect((await model.listRequestsForTeacher(domainId, collaborator)).length).to.equal(1);
        expect((await model.listRequestsForTeacher(domainId, manager)).length).to.equal(1);
        const demoted = actor(20);
        usersById.set(20, demoted);
        expect((await model.listRequestsForTeacher(domainId, demoted)).length).to.equal(0);
        usersById.set(20, collaborator);

        expect((await model.listPendingForUser(domainId, 101)).length).to.equal(0);
        expect((await model.listPendingForUser(domainId, 102)).map((row) => String(row._id))).to.deep.equal([String(published._id)]);

        students = students.map((student) => (student.boundUserId === 101 ? { ...student, groupIds: [] } : student));
        const studentList = await model.listRequestsForStudent(domainId, 101);
        expect(studentList.map((row) => String(row._id))).to.deep.equal([String(published._id)]);
        const progress = await model.listProgress(await model.getRequest(domainId, published._id));
        expect(progress.find((row) => row.uid === 101)?.leftGroup).to.equal(true);
        expect(progress.find((row) => row.uid === 102)?.status).to.equal('missing');
        const pack = await model.listPackEntries(await model.getRequest(domainId, published._id));
        expect(pack.entries.some((entry) => entry.uid === 101 && entry.leftGroup)).to.equal(true);
        expect(pack.missing.map((row) => row.uid)).to.deep.equal([102]);
        expect(pack.entries[0].name).to.include('24000001');
    });

    it('drops leavers who only uploaded a draft from the student list', async () => {
        const published = await createPublished();
        const body = pdf();
        await model.putStudentFile({
            request: published,
            uid: 102,
            slotId: published.slots[0].id,
            originalName: 'draft.pdf',
            size: body.length,
            bytes: body,
        });
        students = students.map((student) => (student.boundUserId === 102 ? { ...student, groupIds: [] } : student));
        expect((await model.listRequestsForStudent(domainId, 102)).map((row) => String(row._id))).to.deep.equal([]);
        expect((await model.listPendingForUser(domainId, 102)).map((row) => String(row._id))).to.deep.equal([]);
        expect((await model.listRequestsForStudent(domainId, 101)).map((row) => String(row._id))).to.deep.equal([String(published._id)]);
    });
});

describe('krypton-collect files', () => {
    for (const first of ['confirm', 'delete']) {
        it(`keeps the draft and pack consistent when ${first} starts first`, async (t) => {
            const request = await createPublished();
            const bytes = pdf();
            const { file } = await model.putStudentFile({
                request, uid: 101, slotId: request.slots[0].id, originalName: 'a.pdf', size: bytes.length, bytes,
            });
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const collection = first === 'confirm' ? submissionsColl : filesColl;
            const update = collection.updateOne;
            t.mock.method(collection, 'updateOne', async (filter, mutation) => {
                entered.resolve();
                await release.promise;
                return update(filter, mutation);
            });
            const confirm = () => model.confirmSubmit(request, 101);
            const remove = () => model.deleteCurrentFile(request, 101, file.fileId);
            const started = first === 'confirm' ? confirm() : remove();
            await entered.promise;
            const following = first === 'confirm' ? remove() : expectReject(confirm, 'CollectFileRejectedError', '必填');
            const result = Promise.all([started, following]);
            await new Promise<void>((resolve) => setImmediate(resolve));
            release.resolve();
            await result;
            expect(submissionsColl.docs[0]).to.include({ status: 'draft', submittedAt: null });
            expect(submissionsColl.docs[0].currentFiles).to.deep.equal([]);
            const pack = await model.listPackEntries(request);
            expect(pack.entries).to.deep.equal([]);
            expect(pack.missing.map((row) => row.uid)).to.deep.equal([101, 102]);
        });
    }

    it('shows the same file and total limits it enforces before storage or draft creation', async (t) => {
        const bytes = pdf('test');
        const limit = bytes.length;
        const request = await createPublished({ maxFileBytes: limit, maxTotalBytes: limit, maxFiles: 2 });
        const page = handler('collect_detail', studentActor);
        await page.get(domainId, request._id);
        expect(page.response.body).to.include({ maxFileBytes: limit, maxTotalBytes: limit, maxFiles: 2 });
        const input = { request, uid: 101, slotId: request.slots[0].id, originalName: 'a.pdf', bytes, size: limit };
        const oversized = { ...input, bytes: pdf('extra'), size: limit + 1 };
        const put = t.mock.method(storage, 'put');
        for (let i = 0; i < 2; i++) {
            await expectReject(() => model.putStudentFile(oversized), 'CollectFileRejectedError', '文件过大');
        }
        expect(put.mock.callCount()).to.equal(0);
        expect(submissionsColl.docs).to.have.length(0);
        const { file } = await model.putStudentFile(input);
        await expectReject(() => model.putStudentFile(input), 'CollectFileRejectedError', '合计大小');
        await expectReject(() => model.replaceFile({ ...oversized, fileId: file.fileId }), 'CollectFileRejectedError', '文件过大');
        expect(put.mock.callCount()).to.equal(1);
        expect(filesColl.docs).to.deep.equal([file]);
        const replacement = await model.replaceFile({ ...input, fileId: file.fileId });
        expect(replacement.file.version).to.equal(2);
    });

    it('discards only the new blob when a rule changes during replacement', async (t) => {
        const request = await createPublished();
        const bytes = pdf('original');
        const input = { request, uid: 101, slotId: request.slots[0].id, originalName: 'a.pdf', bytes, size: bytes.length };
        const { file, submission } = await model.putStudentFile(input);
        const put = storage.put;
        t.mock.method(storage, 'put', async (path, data) => {
            await put(path, data);
            await model.updateRequest(domainId, request._id, teacher, request.revision, { maxFileBytes: bytes.length });
            return path;
        });
        const replacement = pdf('replacement');
        await expectReject(
            () => model.replaceFile({ ...input, fileId: file.fileId, bytes: replacement, size: replacement.length }),
            'CollectFileRejectedError', '文件过大',
        );
        expect([...stored.entries()]).to.deep.equal([[file.storagePath, bytes]]);
        expect(filesColl.docs).to.deep.equal([file]);
        expect(submissionsColl.docs).to.deep.equal([submission]);
    });

    for (const stage of ['insert', 'retire', 'retire failed', 'insert conflict']) {
        it(`keeps one active version after replacement with ${stage} interruption`, async (t) => {
            const request = await createPublished({ maxFiles: 1, slots: [{ title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }] });
            const bytes = pdf();
            const input = { request, uid: 101, slotId: request.slots[0].id, originalName: 'a.pdf', size: bytes.length, bytes };
            const { file } = await model.putStudentFile(input);
            const insert = filesColl.insertOne;
            const update = filesColl.updateOne;
            if (stage === 'insert') {
                t.mock.method(filesColl, 'insertOne', async (doc) => {
                    await insert(doc);
                    throw new Error('insert ack lost');
                });
            } else if (stage === 'insert conflict') {
                t.mock.method(filesColl, 'insertOne', async (doc) => {
                    await insert({ ...doc, _id: new ObjectId(), uid: 102, storagePath: 'another-path' });
                    return insert(doc);
                });
            } else {
                t.mock.method(filesColl, 'updateOne').mock.mockImplementationOnce(async (filter, mutation) => {
                    if (stage === 'retire') await update(filter, mutation);
                    throw new Error('retire interrupted');
                });
            }
            const replace = () => model.replaceFile({ ...input, originalName: 'b.pdf', fileId: file.fileId });
            let expectedFile = file;
            if (stage === 'insert conflict') await expectReject(replace, 'Error', 'duplicate key');
            else if (stage === 'retire failed') await expectReject(replace, 'Error', 'retire interrupted');
            else expectedFile = (await replace()).file;
            if (expectedFile === file) expect([...stored.keys()]).to.deep.equal([file.storagePath]);
            expect(stored.has(file.storagePath)).to.equal(true);
            expect(stored.has(expectedFile.storagePath)).to.equal(true);
            const submitted = await model.confirmSubmit(request, 101);
            expect(submitted.currentFiles.map((entry) => entry.fileId)).to.deep.equal([expectedFile.fileId]);
            const pack = await model.listPackEntries(request);
            expect(pack.entries.map((entry) => entry.fileId)).to.deep.equal([expectedFile.fileId]);
        });
    }

    it('checks current quotas again before accepting an existing draft', async () => {
        const request = await createPublished();
        const bytes = pdf();
        const input = { request, uid: 101, slotId: request.slots[0].id, originalName: 'a.pdf', size: bytes.length, bytes };
        const first = await model.putStudentFile(input);
        const second = await model.putStudentFile({ ...input, originalName: 'b.pdf' });
        await model.updateRequest(domainId, request._id, teacher, request.revision, { maxFiles: 1 });
        await expectReject(() => model.confirmSubmit(request, 101), 'CollectFileRejectedError', '数量');
        expect(submissionsColl.docs[0].status).to.equal('draft');
        expect((await model.listPackEntries(request)).entries).to.deep.equal([]);
        await model.deleteCurrentFile(request, 101, second.file.fileId);
        await model.confirmSubmit(request, 101);
        expect((await model.listPackEntries(request)).entries.map((entry) => entry.fileId)).to.deep.equal([first.file.fileId]);
    });

    it('rejects empty, mismatched magic, and over-quota uploads', async () => {
        const published = await createPublished({ maxFiles: 1, slots: [{ title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }] });
        await expectReject(
            () => model.putStudentFile({
                request: published,
                uid: 101,
                slotId: published.slots[0].id,
                originalName: 'a.pdf',
                size: 0,
                bytes: Buffer.alloc(0),
            }),
            'CollectFileRejectedError',
            '空文件',
        );
        await expectReject(
            () => model.putStudentFile({
                request: published,
                uid: 101,
                slotId: published.slots[0].id,
                originalName: 'a.pdf',
                size: zip().length,
                bytes: zip(),
            }),
            'CollectFileRejectedError',
            '扩展名',
        );
        const body = pdf();
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'a.pdf',
            size: body.length,
            bytes: body,
            sha256: sha256(body),
        });
        await expectReject(
            () => model.putStudentFile({
                request: published,
                uid: 101,
                slotId: published.slots[0].id,
                originalName: 'b.pdf',
                size: body.length,
                bytes: body,
            }),
            'CollectFileRejectedError',
            '数量',
        );
        expect(stored.size).to.equal(1);
    });

    it('stores files, replaces, deletes, confirms, and authorizes downloads', async () => {
        const published = await createPublished();
        const body = pdf('first');
        const added = await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'dir/a.pdf',
            size: body.length,
            bytes: body,
        });
        expect(added.file.current).to.equal(true);
        expect(added.file.originalName).to.equal('a.pdf');
        expect(added.file.storagePath).to.equal(`collect/${domainId}/${String(published._id)}/101/${added.file.fileId}`);
        expect(stored.has(added.file.storagePath)).to.equal(true);

        const dir = await mkdtemp(join(tmpdir(), 'collect-'));
        const tempPath = join(dir, 'photo.jpg');
        const image = jpg();
        await writeFile(tempPath, image);
        const replaced = await model.replaceFile({
            request: published,
            uid: 101,
            fileId: added.file.fileId,
            slotId: published.slots[0].id,
            originalName: 'photo.jpeg',
            size: image.length,
            tempPath,
        });
        expect(replaced.file.ext).to.equal('jpg');
        expect(replaced.submission.currentFiles).to.have.length(1);
        expect(replaced.submission.currentFiles[0].fileId).to.equal(replaced.file.fileId);
        expect(filesColl.docs.filter((doc) => doc.current === false)).to.have.length(1);

        await model.confirmSubmit(published, 101);
        const confirmed = await submissionsColl.findOne({ uid: 101 });
        expect(confirmed?.status).to.equal('submitted');

        await model.deleteCurrentFile(published, 101, replaced.file.fileId);
        const afterDelete = await submissionsColl.findOne({ uid: 101 });
        expect(afterDelete?.status).to.equal('draft');
        await expectReject(() => model.confirmSubmit(published, 101), 'CollectFileRejectedError', '必填');

        const restored = pdf('restored');
        const metaId = 'metafile00000001';
        const metaPath = `collect/${domainId}/${String(published._id)}/101/${metaId}`;
        await model.addFileMeta({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'c.pdf',
            size: restored.length,
            bytes: restored,
            fileId: metaId,
            storagePath: metaPath,
        });
        const submitted = await model.confirmSubmit(published, 101);
        expect(submitted.status).to.equal('submitted');

        const own = await model.getFileForDownload(published, studentActor, metaId);
        expect(own.fileId).to.equal(metaId);
        await expectReject(() => model.getFileForDownload(published, otherStudent, metaId), 'CollectForbiddenError');
        const teacherFile = await model.getFileForDownload(published, teacher, metaId);
        expect(teacherFile.uid).to.equal(101);
    });

    it('closes the student write window at dueAt and after close', async () => {
        const published = await createPublished();
        const closed = await model.closeRequest(domainId, published._id, teacher, published.revision);
        await expectReject(
            () => model.putStudentFile({
                request: closed,
                uid: 101,
                slotId: closed.slots[0].id,
                originalName: 'a.pdf',
                size: pdf().length,
                bytes: pdf(),
            }),
            'CollectClosedError',
        );

        const open = await createPublished();
        await model.updateRequest(domainId, open._id, teacher, open.revision, { dueAt: new Date(Date.now() - 1000) });
        const stale = await model.getRequest(domainId, open._id);
        await expectReject(
            () => model.putStudentFile({
                request: stale,
                uid: 101,
                slotId: stale.slots[0].id,
                originalName: 'a.pdf',
                size: pdf().length,
                bytes: pdf(),
            }),
            'CollectClosedError',
        );
    });
});

describe('krypton-collect nudge', () => {
    it('returns unsubmitted audience uids and enforces cooldown', async () => {
        const published = await createPublished();
        const body = pdf();
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'a.pdf',
            size: body.length,
            bytes: body,
        });
        await model.confirmSubmit(published, 101);

        const stats = handler('admin_collect_stats');
        await stats.postNudge(domainId, published._id);
        expect(notifications).to.deep.equal([[102]]);
        await expectReject(() => stats.postNudge(domainId, published._id), 'CollectNudgeRateError');
        await expectReject(() => handler('admin_collect_stats', studentActor).postNudge(domainId, published._id), 'CollectForbiddenError');

        const storedRequest = requestsColl.docs[0];
        storedRequest.lastNudgeAt = new Date(Date.now() - 11 * 60 * 1000);
        await stats.postNudge(domainId, published._id);
        expect(notifications).to.deep.equal([[102], [102]]);
    });

    ['files', 'signing'].forEach((kind) => {
        it(`does not charge a failed ${kind} nudge and only sends once on concurrent retries`, async (t) => {
            const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
            const request = kind === 'files' ? await createPublished() : await model.createRequest(domainId, admin._id, {
                kind: 'signing', title: '签署', schoolId, groupIds: [groupId], dueAt: futureDate(),
            }, admin);
            if (kind === 'signing') {
                requestsColl.docs[0].status = 'published';
                students.forEach((student) => { student._id = new ObjectId(); });
            }
            const route = kind === 'files' ? 'admin_collect_stats' : 'admin_collect_sign';
            const nudge = () => handler(route, admin).postNudge(domainId, request._id);
            const send = t.mock.method(messages, 'send');
            send.mock.mockImplementationOnce(async () => { throw new Error('message insert failed'); });
            await expectReject(nudge, 'Error', 'message insert failed');
            expect(operations).to.deep.equal([]);
            expect(notifications).to.deep.equal([]);
            expect(requestsColl.docs[0].lastNudgeAt).to.equal(null);
            const results = await Promise.allSettled([nudge(), nudge()]);
            expect(results.map((r) => r.status === 'fulfilled' ? 'sent' : r.reason.name).sort())
                .to.deep.equal(['CollectNudgeRateError', 'sent']);
            expect(notifications).to.deep.equal([[101, 102]]);
            expect(operations).to.deep.equal([kind === 'files' ? 'collect.nudge' : 'collect.signing.nudge']);
        });
    });

    it('does not start a cooldown if no one needs a reminder', async () => {
        const request = await createPublished();
        const stats = handler('admin_collect_stats');
        students[1].groupIds = [];
        await submitPdf(request, 101, 'a.pdf', pdf());
        await stats.postNudge(domainId, request._id);
        expect(requestsColl.docs[0].lastNudgeAt).to.equal(null);
        students[1].groupIds = [groupId];
        await stats.postNudge(domainId, request._id);
        expect(notifications).to.deep.equal([[102]]);
    });

    for (const committed of [false, true]) {
        it(`only delivers once when the cooldown write fails (committed=${committed})`, async (t) => {
            const request = await createPublished();
            const update = requestsColl.updateOne;
            t.mock.method(requestsColl, 'updateOne').mock.mockImplementationOnce(async (filter, mutation) => {
                if (committed) await update(filter, mutation);
                throw new Error('cooldown interrupted');
            });
            const nudge = () => handler('admin_collect_stats').postNudge(domainId, request._id);
            const outcomes = await Promise.allSettled([nudge(), nudge()]);
            expect(outcomes.filter((row) => row.status === 'fulfilled')).to.have.length(1);
            expect(notifications).to.deep.equal([[101, 102]]);
            expect(operations).to.deep.equal(['collect.nudge']);
            await expectReject(nudge, 'CollectNudgeRateError');
        });
    }
});

describe('krypton-collect naming Rev.2', () => {
    it('uses one roster and submission snapshot and signs only the batch of current files', async (t) => {
        const published = await createPublished({ collaboratorUids: [collaborator._id] });
        await submitPdf(published, 101, 'lab.pdf', pdf('lab'));
        await submitPdf(published, 101, 'extra.pdf', pdf('extra'));
        const bytes = pdf('later');
        await model.putStudentFile({
            request: published, uid: 102, slotId: published.slots[0].id,
            originalName: 'later.pdf', size: bytes.length, bytes,
        });
        students[0].groupIds = [];
        const pending = submissionsColl.docs.find((row) => row.uid === 102);
        if (!pending) expect.fail('missing draft');
        const find = submissionsColl.find;
        const roster = t.mock.method(userbind, 'findBoundStudentsByGroupIds');
        const submitted = t.mock.method(submissionsColl, 'find', (filter) => {
            const cursor = find(filter);
            pending.status = 'submitted';
            return cursor;
        });
        const batch = t.mock.method(filesColl, 'find');
        const single = t.mock.method(filesColl, 'findOne');
        const pack = handler('admin_collect_pack', collaborator);
        await pack.get(domainId, published._id);
        const { entries, csv, submittedCsv, manifest } = pack.response.body;
        expect(entries).to.deep.equal([
            { name: '24000001-甲/报告/extra.pdf', url: '/download/extra.pdf' },
            { name: '24000001-甲/报告/lab.pdf', url: '/download/lab.pdf' },
        ]);
        expect(csv).to.include('24000002,乙,102,报告');
        expect(csv).not.to.include('24000001');
        expect(submittedCsv).to.include('24000001,甲,101,报告,lab.pdf');
        expect(submittedCsv).not.to.include('24000002');
        expect(manifest).to.include('extra.pdf');
        expect(roster.mock.callCount()).to.equal(1);
        expect(submitted.mock.callCount()).to.equal(1);
        expect(batch.mock.callCount()).to.equal(1);
        expect(single.mock.callCount()).to.equal(0);
    });

    it('refuses non-viewers, signing requests and a file batch changed since the submission read', async () => {
        const published = await createPublished();
        await submitPdf(published, 101, 'lab.pdf', pdf());
        await expectReject(() => handler('admin_collect_pack', studentActor).get(domainId, published._id), 'CollectForbiddenError');
        const pack = handler('admin_collect_pack');
        filesColl.docs[0].current = false;
        await expectReject(() => pack.get(domainId, published._id), 'CollectRevisionConflictError');
        const file = filesColl.docs[0];
        file.current = true;
        const { fileId } = file;
        file.fileId = 'replaced';
        await expectReject(() => pack.get(domainId, published._id), 'CollectRevisionConflictError');
        file.fileId = fileId;
        file.storagePath = 'collect/other-domain/other-request/101/file';
        await expectReject(() => pack.get(domainId, published._id), 'TypeError', 'Invalid collect file reference');
        expect(pack.response.body).to.deep.equal({});
        const admin = actor(9, { privs: [PRIV.PRIV_EDIT_SYSTEM] });
        const signing = await model.createRequest(domainId, admin._id, {
            kind: 'signing', title: '签署', schoolId, groupIds: [groupId], dueAt: futureDate(),
        }, admin);
        await expectReject(() => handler('admin_collect_pack', admin).get(domainId, signing._id), 'CollectForbiddenError', '签署');
    });

    it('keeps the default pack path as 学号-姓名/槽/原名', async () => {
        const published = await createPublished({
            slots: [{ title: '实验报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
        });
        await submitPdf(published, 101, 'lab.pdf', pdf('lab-101'));
        const pack = await model.listPackEntries(await model.getRequest(domainId, published._id));
        expect(pack.entries.map((entry) => entry.name)).to.deep.equal(['24000001-甲/实验报告/lab.pdf']);
        expect(pack.missing.map((row) => row.uid)).to.deep.equal([102]);
    });

    it('uses a flat assigned name after updating fileNameTemplate and packLayout', async () => {
        const published = await createPublished({
            slots: [{ title: '实验报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
        });
        const updated = await model.updateRequest(domainId, published._id, teacher, published.revision, {
            fileNameTemplate: '{studentId}_{realName}_{slotTitle}',
            packLayout: 'flat',
        });
        await submitPdf(updated, 101, 'lab.pdf', pdf('lab-flat'));
        const pack = await model.listPackEntries(await model.getRequest(domainId, published._id));
        expect(pack.entries).to.have.length(1);
        expect(pack.entries[0].name).to.equal('24000001_甲_实验报告.pdf');
        expect(pack.entries[0].name).to.not.include('/');
    });

    it('numbers {index} by createdAt among current files in a slot', async () => {
        const published = await createPublished({
            fileNameTemplate: '{originalStem}_{index}',
            slots: [{ title: '实验报告', required: true, allowedExt: ['pdf'], maxFiles: 2 }],
        });
        const first = pdf('first-upload');
        const second = pdf('second-upload');
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'later-name.pdf',
            size: first.length,
            bytes: first,
        });
        await model.putStudentFile({
            request: published,
            uid: 101,
            slotId: published.slots[0].id,
            originalName: 'earlier-name.pdf',
            size: second.length,
            bytes: second,
        });
        const currentFiles = filesColl.docs.filter((doc) => doc.current === true);
        expect(currentFiles).to.have.length(2);
        const firstStored = currentFiles.find((doc) => doc.originalName === 'later-name.pdf');
        const secondStored = currentFiles.find((doc) => doc.originalName === 'earlier-name.pdf');
        if (!firstStored || !secondStored) expect.fail('expected both current files');
        firstStored.createdAt = new Date('2026-01-02T00:00:00.000Z');
        secondStored.createdAt = new Date('2026-01-01T00:00:00.000Z');
        await model.confirmSubmit(published, 101);
        const pack = await model.listPackEntries(await model.getRequest(domainId, published._id));
        expect(pack.entries.map((entry) => entry.assignedName)).to.deep.equal(['earlier-name_1.pdf', 'later-name_2.pdf']);
    });

    it('locks fileNameTemplate after confirmSubmit', async () => {
        const published = await createPublished();
        await submitPdf(published, 101, 'a.pdf', pdf('locked'));
        const current = await model.getRequest(domainId, published._id);
        await expectReject(
            () => model.updateRequest(domainId, current._id, teacher, current.revision, {
                fileNameTemplate: '{studentId}_{realName}_{slotTitle}',
            }),
            'CollectSlotLockedError',
        );
        await expectReject(
            () => model.updateRequest(domainId, current._id, teacher, current.revision, {
                packLayout: 'flat',
            }),
            'CollectSlotLockedError',
        );
    });

    it('lists 预期 names for required slots of unsubmitted audience', async () => {
        const published = await createPublished({
            slots: [
                { title: '实验报告', required: true, allowedExt: ['pdf'], maxFiles: 1 },
                { title: '附件', required: true, allowedExt: ['zip'], maxFiles: 1 },
                { title: '选交', required: false, allowedExt: ['jpg'], maxFiles: 1 },
            ],
        });
        const { missing: defaultRows } = await model.listPackEntries(published);
        expect(defaultRows.map((row) => row.uid).sort((left, right) => left - right)).to.deep.equal([101, 101, 102, 102]);
        expect(defaultRows.every((row) => row.slotTitle !== '选交')).to.equal(true);
        expect(defaultRows.every((row) => row.assignedName.includes('未交'))).to.equal(true);

        const updated = await model.updateRequest(domainId, published._id, teacher, published.revision, {
            fileNameTemplate: '{studentId}_{realName}_{slotTitle}',
            packLayout: 'flat',
        });
        const report = updated.slots.find((slot) => slot.title === '实验报告');
        const attachment = updated.slots.find((slot) => slot.title === '附件');
        if (!report || !attachment) expect.fail('expected required slots 实验报告 and 附件');
        const reportBody = pdf('report-101');
        const zipBody = zip();
        await model.putStudentFile({
            request: updated,
            uid: 101,
            slotId: report.id,
            originalName: 'lab.pdf',
            size: reportBody.length,
            bytes: reportBody,
        });
        await model.putStudentFile({
            request: updated,
            uid: 101,
            slotId: attachment.id,
            originalName: 'extra.zip',
            size: zipBody.length,
            bytes: zipBody,
        });
        await model.confirmSubmit(updated, 101);

        const { missing } = await model.listPackEntries(await model.getRequest(domainId, published._id));
        expect(missing).to.have.length(2);
        expect(missing.every((row) => row.uid === 102)).to.equal(true);
        const bySlot = new Map(missing.map((row) => [row.slotTitle, row.assignedName]));
        expect(bySlot.get('实验报告')).to.equal('24000002_乙_实验报告.pdf');
        expect(bySlot.get('附件')).to.equal('24000002_乙_附件.zip');
        expect(bySlot.has('选交')).to.equal(false);
    });

    it('annotates progress duplicateCount when two students share sha256', async () => {
        const published = await createPublished();
        const body = pdf('same-bytes');
        const digest = sha256(body);
        await submitPdf(published, 101, 'a.pdf', body);
        await submitPdf(published, 102, 'b.pdf', body);
        const progress = await model.listProgress(await model.getRequest(domainId, published._id));
        const files = progress
            .filter((row) => row.uid === 101 || row.uid === 102)
            .flatMap((row) => row.currentFiles)
            .filter((file) => file.sha256 === digest);
        expect(files).to.have.length(2);
        expect(files.every((file) => file.duplicateCount >= 2)).to.equal(true);
    });

    it('registers domain/delete cleanup on krypton-collect index to purge domain docs and stored blobs', async () => {
        const indexPath = require.resolve('../index.ts');
        const dbPath = require.resolve('../src/db.ts');
        const signingHandlerPath = require.resolve('../src/signing-handler.ts');
        const migrationPath = require.resolve('../src/migration.ts');
        const handlerFilePath = require.resolve('../src/handler.ts');
        const deletedStorage: string[] = [];
        const listeners = new Map<string, Array<(...args: any[]) => unknown>>();

        const collectStorageMock = {
            async list(prefix: string) {
                return [...stored.keys()]
                    .filter((path) => path.startsWith(prefix))
                    .map((path) => ({ path }));
            },
            async del(paths: string[]) {
                deletedStorage.push(...paths);
                for (const path of paths) stored.delete(path);
            },
        };

        const reqTmp = {
            _id: new ObjectId(),
            domainId: 'd_tmp',
            kind: 'signing',
            signing: { templateAsset: { storagePath: 'collect/d_tmp/template.pdf', sha256: 'a'.repeat(64), size: 10 } },
        };
        const reqKeep = { _id: new ObjectId(), domainId: 'd_keep', kind: 'files' };
        requestsColl.docs.push(reqTmp as any, reqKeep as any);
        submissionsColl.docs.push(
            { _id: new ObjectId(), domainId: 'd_tmp', requestId: reqTmp._id, uid: 101 } as any,
            { _id: new ObjectId(), domainId: 'd_keep', requestId: reqKeep._id, uid: 101 } as any,
        );
        filesColl.docs.push(
            { _id: new ObjectId(), domainId: 'd_tmp', requestId: reqTmp._id, uid: 101, fileId: 'f-tmp', storagePath: 'collect/d_tmp/f-tmp.pdf' } as any,
            { _id: new ObjectId(), domainId: 'd_keep', requestId: reqKeep._id, uid: 101, fileId: 'f-keep', storagePath: 'collect/d_keep/f-keep.pdf' } as any,
        );
        stored.set('collect/d_tmp/template.pdf', Buffer.from('tpl'));
        stored.set('collect/d_tmp/f-tmp.pdf', Buffer.from('file'));
        stored.set('collect/d_keep/f-keep.pdf', Buffer.from('keep'));

        const prevIndex = require.cache[indexPath];
        const prevHydro = (globalThis as any).Hydro;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === indexPath) {
                if (request === 'hydrooj') return { StorageModel: collectStorageMock };
                if (request === './src/db') return { ensureIndexes: async () => undefined, requestsColl, submissionsColl, filesColl };
                if (request === './src/handler') return { applyHandlers: () => undefined };
                if (request === './src/signing-handler') return { applySigningHandlers: () => undefined };
                if (request === './src/migration') return { migrationScripts: [] };
                if (request === './src/model') return model;
                if (request === './src/auth') return {};
                if (request === './src/course-query') return {};
                if (request === './src/name-format') return {};
                if (request === './src/types') return {};
            }
            if (parent?.filename && [signingHandlerPath, migrationPath, handlerFilePath].includes(parent.filename)) {
                return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[indexPath];
            (globalThis as any).Hydro = { model: {} };
            const collectPlugin = require(indexPath) as typeof import('../index');
            await collectPlugin.apply({
                on(event: string, listener: (...args: any[]) => unknown) {
                    const list = listeners.get(event) || [];
                    list.push(listener);
                    listeners.set(event, list);
                    return () => undefined;
                },
                inject(_deps: string[], cb: (c: any) => void) {
                    cb({ migration: { registerChannel() {} } });
                },
            } as any);

            const deleteListeners = listeners.get('domain/delete') || [];
            expect(deleteListeners.length).to.be.greaterThan(0);
            for (const fn of deleteListeners) await fn('d_tmp');

            expect(requestsColl.docs.map((d) => d.domainId)).to.deep.equal(['d_keep']);
            expect(submissionsColl.docs.map((d) => d.domainId)).to.deep.equal(['d_keep']);
            expect(filesColl.docs.map((d) => d.domainId)).to.deep.equal(['d_keep']);
            expect(deletedStorage).to.have.members(['collect/d_tmp/template.pdf', 'collect/d_tmp/f-tmp.pdf']);
            expect(stored.has('collect/d_keep/f-keep.pdf')).to.equal(true);
            expect(stored.has('collect/d_tmp/template.pdf')).to.equal(false);
            expect(stored.has('collect/d_tmp/f-tmp.pdf')).to.equal(false);
        } finally {
            Module._load = originalLoad;
            (globalThis as any).Hydro = prevHydro;
            if (prevIndex) require.cache[indexPath] = prevIndex;
            else delete require.cache[indexPath];
            delete require.cache[dbPath];
        }
    });
});
