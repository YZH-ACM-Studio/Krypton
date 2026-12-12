import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { ImportGroupReport } from '../src/model';
import type { StudentRecord } from '../src/types';

const domainId = 'group-test';
const schoolId = new ObjectId();
const groupId = new ObjectId();
const actor = { _id: 10 };
const groupArgs = { domainId, groupId: groupId.toHexString() };
const logs: Array<Record<string, unknown>> = [];
let server: MongoMemoryServer;
let client: MongoClient;
let students: Collection<StudentRecord>;
let users: Collection<{ _id: number; studentId?: string; realName?: string; parentUserGroupId?: ObjectId[] }>;
let teachers: typeof import('../src/teacher-groups');
let model: typeof import('../src/model');
let binding: typeof import('../src/binding');
let Admin: new () => {
    get(args: typeof groupArgs & { q: string }): Promise<void>;
    postImportText(args: typeof groupArgs & { studentIds: string[] }): Promise<void>;
    response: { body: { searchResults: Pick<StudentRecord, 'studentId'>[]; importReport: ImportGroupReport } };
};

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await MongoClient.connect(server.getUri());
    const db = client.db('group_selection');
    users = db.collection('user');
    await db.collection('userbind.schools').insertOne({ _id: schoolId, domainId, name: '本校' });
    await db.collection('userbind.user_groups').insertOne({ _id: groupId, domainId, schoolId, ownerUid: actor._id });
    const hydrooj = {
        ...framework, db, ObjectId,
        Handler: class { response = {}; },
        OplogModel: { log: async (_handler: unknown, _action: string, data: Record<string, unknown>) => logs.push(data) },
        UserModel: { coll: users, getById: async () => actor },
        resolveStaffSchoolScope: async () => [schoolId],
    };
    const Module = require('node:module');
    const originalLoad = Module._load;
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydrooj;
            if (request === 'hydrooj/src/model/record') return { coll: db.collection('record') };
            return originalLoad.call(this, request, parent, isMain);
        };
        students = require('../src/db').studentsColl;
        model = require('../src/model');
        binding = require('../src/binding');
        teachers = require('../src/teacher-groups');
        Admin = require('../src/handler').AdminGroupDetailHandler;
    } finally {
        Module._load = originalLoad;
    }
});

after(async () => {
    await client?.close();
    await server?.stop();
});

beforeEach(async () => {
    await students.deleteMany({});
    await users.deleteMany({});
    logs.length = 0;
});

function student(studentId: string, fields: Partial<StudentRecord> = {}): StudentRecord {
    return {
        _id: new ObjectId(), domainId, schoolId, studentId, realName: '同前缀学生',
        groupIds: [], boundUserId: null, boundAt: null, enrollmentYear: null, createdBy: actor._id, createdAt: new Date(),
        ...fields,
    };
}

async function pick(...records: StudentRecord[]) {
    const admin = new Admin();
    await admin.postImportText({ ...groupArgs, studentIds: records.map((row) => row._id.toHexString()) });
    return admin.response.body.importReport;
}

it('教师和管理员都先排除本组及其他学校、域的记录，再取前 50 名候选人', async () => {
    const members = Array.from({ length: 50 }, (_, i) => student(`A${i}`, { groupIds: [groupId] }));
    const candidates = Array.from({ length: 51 }, (_, i) => student(`B${100 + i}`, { groupIds: [new ObjectId()] }));
    await students.insertMany([
        ...members, ...candidates, student('A001', { schoolId: new ObjectId() }), student('A002', { domainId: 'other' }),
    ]);
    const q = '同前缀';
    const teacher = await teachers.buildTeacherGroupDetail(domainId, actor, groupId, q, null);
    const admin = new Admin();
    await admin.get({ ...groupArgs, q });
    const expected = candidates.slice(0, 50).map((row) => row.studentId);
    assert.deepEqual(teacher.candidates.map((row) => row.studentId), expected);
    assert.deepEqual(admin.response.body.searchResults.map((row) => row.studentId), expected);
});

it('写入前另一人已加入、另一份档案已删除，按实际结果记录新增 0 人', async (t) => {
    const first = student('A001', { boundUserId: 41 });
    const second = student('A002', { boundUserId: 42 });
    await students.insertMany([first, second]);
    await users.insertMany([{ _id: 41 }, { _id: 42 }]);
    const update = students.updateMany.bind(students);
    t.mock.method(students, 'updateMany', async (...args: Parameters<typeof update>) => {
        await students.updateOne({ _id: first._id }, { $addToSet: { groupIds: groupId } });
        await students.deleteOne({ _id: second._id });
        return update(...args);
    }, { times: 1 });
    const report = await pick(first, second);
    assert.equal(report.attached, 0);
    assert.equal(report.alreadyMember, 1);
    assert.equal(report.alreadyBound, 1);
    assert.equal(report.failed.length, 1);
    assert.match(report.failed[0].reason, /未找到/);
    assert.equal(logs.at(-1).attached, 0);
    assert.equal(logs.at(-1).failed, 1);
    assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, [groupId]);
    assert.equal((await users.findOne({ _id: 42 })).parentUserGroupId, undefined);
});

it('重复勾选或并发加入只计一次，其他学校和域的账号不会收到成员镜像', async () => {
    const local = student('A001', { boundUserId: 41 });
    const otherSchool = student('A001', { boundUserId: 42, schoolId: new ObjectId() });
    const otherDomain = student('A001', { boundUserId: 43, domainId: 'other' });
    await students.insertMany([local, otherSchool, otherDomain]);
    await users.insertMany([{ _id: 41 }, { _id: 42 }, { _id: 43 }]);
    const reports = await Promise.all([pick(local, local, otherSchool, otherDomain), pick(local)]);
    assert.deepEqual(reports.map((row) => row.attached).sort(), [0, 1]);
    assert.deepEqual(reports.map((row) => row.alreadyMember).sort(), [0, 1]);
    assert.equal(reports[0].alreadyBound, 1);
    assert.deepEqual(reports[0].failed.map((row) => row.studentId), ['第 3 项', '第 4 项']);
    assert.match(reports[0].failed[0].reason, /学校/);
    assert.match(reports[0].failed[1].reason, /未找到/);
    assert.equal(await students.countDocuments({ groupIds: groupId }), 1);
    assert.deepEqual(await users.distinct('_id', { parentUserGroupId: groupId }), [41]);
});

it('粘贴名单时，自动绑定保留已有组并同步本组，重复导入只统计已有成员', async () => {
    const anotherGroup = new ObjectId();
    await students.insertOne(student('A001', { groupIds: [anotherGroup] }));
    await users.insertMany([
        { _id: 41, studentId: 'A001', realName: '同前缀学生' },
        { _id: 42, studentId: 'A002', realName: '新同学' },
    ]);
    const text = 'A001 同前缀学生\nA002 新同学';
    const first = await teachers.importToTeacherGroup(domainId, actor, groupId, text);
    assert.equal(first.created, 1);
    assert.equal(first.attached, 1);
    assert.equal(first.autoBound, 2);
    const second = await teachers.importToTeacherGroup(domainId, actor, groupId, text);
    assert.equal(second.created, 0);
    assert.equal(second.attached, 0);
    assert.equal(second.alreadyMember, 2);
    assert.equal(second.alreadyBound, 2);
    assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, [anotherGroup, groupId]);
    assert.deepEqual((await users.findOne({ _id: 42 })).parentUserGroupId, [groupId]);
});

(['勾选加入', '粘贴名单', '移出'] as const).forEach((first) => {
    it(`${first}暂停在账号写入时，同一学生的反向操作排在其后，其他学生可继续操作`, { timeout: 5000 }, async (t) => {
        const removing = first === '移出';
        const initial = removing ? [groupId] : [];
        const local = student('A001', { boundUserId: 41, groupIds: initial });
        const separate = student('A002', { boundUserId: 42 });
        await students.insertMany([local, separate]);
        await users.insertMany([{ _id: 41, parentUserGroupId: initial }, { _id: 42 }]);
        const update = users.updateMany.bind(users);
        const add = () => model.assignStudentsToGroup(domainId, groupId, [local._id]);
        const remove = () => model.removeStudentsFromGroup(domainId, groupId, [local._id]);
        let reverse: Promise<unknown>;
        t.mock.method(users, 'updateMany', async (...args: Parameters<typeof update>) => {
            reverse = removing ? add() : remove();
            await model.assignStudentsToGroup(domainId, groupId, [separate._id]);
            await model.removeStudentsFromGroup(domainId, groupId, [separate._id]);
            return update(...args);
        }, { times: 1 });
        if (first === '粘贴名单') await teachers.importToTeacherGroup(domainId, actor, groupId, 'A001 同前缀学生');
        else if (removing) await remove();
        else await add();
        assert.ok(reverse);
        await reverse;
        const expected = removing ? [groupId] : [];
        assert.deepEqual((await students.findOne({ _id: local._id })).groupIds, expected);
        assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, expected);
    });
});

it('绑定使用写入时的成员信息，邀请加入和教师移组共用同一写入顺序', { timeout: 5000 }, async (t) => {
    const local = student('A001', { groupIds: [groupId] });
    await students.insertOne(local);
    await users.insertOne({ _id: 41, parentUserGroupId: [] });
    await model.removeStudentsFromGroup(domainId, groupId, [local._id]);
    const { studentRecord } = await binding.bindMatchedStudent(local, 41);
    assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, []);
    let removal: Promise<void>;
    const update = users.updateOne.bind(users);
    t.mock.method(users, 'updateOne', async (...args: Parameters<typeof update>) => {
        removal = teachers.removeFromTeacherGroup(domainId, actor, groupId, [local._id]);
        await teachers.buildTeacherGroupDetail(domainId, actor, groupId, '', null);
        return update(...args);
    }, { times: 1 });
    await binding.joinUserGroup(41, studentRecord, groupId);
    await removal;
    assert.deepEqual((await students.findOne({ _id: local._id })).groupIds, []);
    assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, []);
});

it('移组的账号更新失败会明确报错，重试仍能清理镜像', { timeout: 5000 }, async (t) => {
    const local = student('A001', { boundUserId: 41, groupIds: [groupId] });
    await students.insertOne(local);
    await users.insertOne({ _id: 41, parentUserGroupId: [groupId] });
    t.mock.method(users, 'updateMany', async () => { throw new Error('镜像写入失败'); }, { times: 1 });
    const remove = () => model.removeStudentsFromGroup(domainId, groupId, [local._id]);
    await assert.rejects(remove(), /镜像写入失败/);
    assert.deepEqual((await students.findOne({ _id: local._id })).groupIds, []);
    await remove();
    assert.deepEqual((await users.findOne({ _id: 41 })).parentUserGroupId, []);
});
