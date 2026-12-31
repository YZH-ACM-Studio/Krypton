import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { Document, ObjectId } from 'mongodb';
import { describe, it, beforeEach } from 'node:test';
import { BadRequestError, CreateError, ForbiddenError, localizeErrorParameter, localizedErrorText, NotFoundError, SystemError, ValidationError } from '@hydrooj/framework';
import type { BindingRequest, School, StudentRecord, UserGroup } from '../src/types';

class FakeCollection {
    docs: Document[] = [];

    clear() {
        this.docs.length = 0;
    }

    async findOne(filter: Record<string, unknown> = {}) {
        const found = this.docs.find((doc) => matchesFilter(doc, filter));
        return found ? cloneDoc(found) : null;
    }

    find(filter: Record<string, unknown> = {}) {
        const matched = this.docs.filter((doc) => matchesFilter(doc, filter)).map(cloneDoc);
        const cursor = {
            toArray: async () => matched,
            sort: () => cursor,
            skip: () => cursor,
            limit: () => cursor,
        };
        return cursor;
    }

    async insertOne(doc: Document) {
        this.docs.push(cloneDoc(doc));
        return { insertedId: doc._id };
    }

    async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
        const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (index < 0) return { matchedCount: 0, modifiedCount: 0 };
        applyUpdate(this.docs[index], update);
        return { matchedCount: 1, modifiedCount: 1 };
    }

    async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
        let matchedCount = 0;
        for (const doc of this.docs) {
            if (!matchesFilter(doc, filter)) continue;
            matchedCount += 1;
            applyUpdate(doc, update);
        }
        return { matchedCount, modifiedCount: matchedCount };
    }

    async deleteOne(filter: Record<string, unknown>) {
        const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (index < 0) return { deletedCount: 0 };
        this.docs.splice(index, 1);
        return { deletedCount: 1 };
    }

    async deleteMany(filter: Record<string, unknown>) {
        const before = this.docs.length;
        this.docs = this.docs.filter((doc) => !matchesFilter(doc, filter));
        return { deletedCount: before - this.docs.length };
    }

    async countDocuments(filter: Record<string, unknown> = {}) {
        return this.docs.filter((doc) => matchesFilter(doc, filter)).length;
    }
}

function cloneDoc<T extends Document>(doc: T): T {
    const out: Document = { ...doc };
    for (const key of Object.keys(out)) {
        if (Array.isArray(out[key])) out[key] = [...(out[key] as unknown[])];
    }
    return out as T;
}

function valuesEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a == null && b == null) return true;
    if (a == null || b == null) return false;
    if (typeof (a as { equals?: unknown }).equals === 'function') {
        return Boolean((a as { equals: (other: unknown) => boolean }).equals(b));
    }
    if (typeof (b as { equals?: unknown }).equals === 'function') {
        return Boolean((b as { equals: (other: unknown) => boolean }).equals(a));
    }
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    return false;
}

function isOperator(value: unknown): value is Record<string, unknown> {
    if (value == null || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) return false;
    if (typeof (value as { equals?: unknown }).equals === 'function') return false;
    return Object.keys(value as object).some((key) => key.startsWith('$'));
}

function matchesFilter(doc: Document, filter: Record<string, unknown>): boolean {
    for (const [key, value] of Object.entries(filter || {})) {
        if (key === '$or') {
            const clauses = value as Array<Record<string, unknown>>;
            if (!clauses.some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const docValue = doc[key];
        if (isOperator(value)) {
            if ('$in' in value && !((value.$in as unknown[]) || []).some((item) => valuesEqual(docValue, item))) return false;
            if ('$ne' in value && valuesEqual(docValue, value.$ne)) return false;
            continue;
        }
        if (Array.isArray(docValue) && !Array.isArray(value)) {
            if (!docValue.some((item) => valuesEqual(item, value))) return false;
            continue;
        }
        if (!valuesEqual(docValue, value)) return false;
    }
    return true;
}

function applyAddToSet(doc: Document, addToSet: Record<string, unknown>) {
    for (const [key, raw] of Object.entries(addToSet)) {
        const values = raw && typeof raw === 'object' && '$each' in (raw as object) ? ((raw as { $each: unknown[] }).$each ?? []) : [raw];
        if (!Array.isArray(doc[key])) doc[key] = doc[key] == null ? [] : [doc[key]];
        const arr = doc[key] as unknown[];
        for (const value of values) {
            if (!arr.some((item) => valuesEqual(item, value))) arr.push(value);
        }
    }
}

function applyPull(doc: Document, pull: Record<string, unknown>) {
    for (const [key, raw] of Object.entries(pull)) {
        if (!Array.isArray(doc[key])) continue;
        const deny =
            raw && typeof raw === 'object' && '$in' in (raw as object)
                ? ((raw as { $in: unknown[] }).$in ?? [])
                : [raw];
        doc[key] = (doc[key] as unknown[]).filter((item) => !deny.some((value) => valuesEqual(item, value)));
    }
}

function applyUpdate(doc: Document, update: Record<string, unknown>) {
    if (update.$set && typeof update.$set === 'object') Object.assign(doc, update.$set);
    if (update.$unset && typeof update.$unset === 'object') {
        for (const key of Object.keys(update.$unset as object)) delete doc[key];
    }
    if (update.$addToSet && typeof update.$addToSet === 'object') applyAddToSet(doc, update.$addToSet as Record<string, unknown>);
    if (update.$pull && typeof update.$pull === 'object') applyPull(doc, update.$pull as Record<string, unknown>);
}

const collections = new Map<string, FakeCollection>();
const usersColl = new FakeCollection();
const deletedUserCaches: unknown[] = [];

function collection(name: string): FakeCollection {
    let coll = collections.get(name);
    if (!coll) {
        coll = new FakeCollection();
        collections.set(name, coll);
    }
    return coll;
}

function loadRosterAdminModules() {
    const Module = require('module');
    const originalLoad = Module._load;
    Module._load = function load(request: string, parent: unknown, isMain: boolean) {
        if (request === 'hydrooj') {
            return {
                db: { collection: (name: string) => collection(name) },
                ObjectId,
                UserModel: {
                    coll: usersColl,
                    getMulti: () => ({ toArray: async () => [] }),
                    getById: async () => null,
                    _deleteUserCache: (arg: unknown) => {
                        deletedUserCaches.push(arg);
                        return true;
                    },
                },
                ValidationError,
                NotFoundError,
                SystemError,
                localizedErrorText,
                localizeErrorParameter,
                MessageModel: { FLAG_UNREAD: 1, FLAG_I18N: 16, send: async () => undefined },
                PRIV: { PRIV_EDIT_SYSTEM: 1 },
            };
        }
        if (request === 'hydrooj/src/model/record' || String(request).includes('hydrooj/src/model/record')) {
            return { default: { coll: collection('record') }, coll: collection('record') };
        }
        const normalized = String(request).replace(/\\/g, '/');
        if (request === './binding-notification' || normalized.endsWith('/binding-notification')) {
            return { notifyBindingRequest: async () => true };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        for (const key of Object.keys(require.cache)) {
            if (key.includes(`${require('node:path').sep}krypton-userbind${require('node:path').sep}src${require('node:path').sep}`)) {
                delete require.cache[key];
            }
        }
        const model = require('../src/model');
        const binding = require('../src/binding');
        const studentWrites = require('../src/student-writes');
        return { ...model, ...binding, ...studentWrites, userBindModel: model.userBindModel };
    } finally {
        Module._load = originalLoad;
    }
}

const {
    assignStudentsToGroup,
    bindMatchedStudent,
    createUserGroup,
    unbindStudent,
    diagnoseBindingRequestApproval,
    approveBindingRequest,
    joinUserGroup,
    updateSchool,
    updateUserGroup,
    deleteStudent,
    removeStudentsFromGroup,
    updateStudent,
    acquireStudentWrites,
} = loadRosterAdminModules();

const domainId = 'system';
const students = collection('userbind.students');
const schools = collection('userbind.schools');
const groups = collection('userbind.user_groups');
const tokens = collection('userbind.bind_tokens');
const requests = collection('userbind.binding_requests');

let schoolId: ObjectId;
let school: School;

function studentRecord(overrides: Partial<StudentRecord> = {}): StudentRecord {
    return {
        _id: new ObjectId(),
        domainId,
        schoolId,
        studentId: '240340179',
        realName: '张三',
        groupIds: [],
        boundUserId: null,
        boundAt: null,
        enrollmentYear: 2024,
        createdAt: new Date('2026-09-01T00:00:00Z'),
        createdBy: 2,
        ...overrides,
    };
}

function errorDetail(error: unknown): string {
    const params = (error as { params?: unknown[] })?.params || [];
    return [String((error as Error).message || ''), ...params.map((value) => String(value))].join(' ');
}

async function captureFailure(run: Promise<unknown>): Promise<unknown> {
    try {
        await run;
        return null;
    } catch (error) {
        return error;
    }
}

describe('unbindStudent', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        usersColl.clear();
        schoolId = new ObjectId();
        school = {
            _id: schoolId,
            domainId,
            name: '计算机学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        };
        await schools.insertOne(school);
    });

    it('clears boundUserId/boundAt and the profile fields bindMatchedStudent wrote', async () => {
        const groupId = new ObjectId();
        const record = studentRecord({ groupIds: [groupId] });
        await students.insertOne(record);
        await usersColl.insertOne({ _id: 11 });

        await bindMatchedStudent(record, 11);
        const boundUser = await usersColl.findOne({ _id: 11 });
        expect(boundUser.studentId).to.equal('240340179');
        expect(boundUser.realName).to.equal('张三');
        expect((boundUser.parentSchoolId as ObjectId[]).some((id) => id.equals(schoolId))).to.equal(true);
        expect((boundUser.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupId))).to.equal(true);

        const result = await unbindStudent(domainId, record._id, 11);
        expect(result.unboundUserId).to.equal(11);

        const stored = await students.findOne({ _id: record._id });
        expect(stored.boundUserId).to.equal(null);
        expect(stored.boundAt).to.equal(null);
        expect(stored.studentId).to.equal('240340179');
        expect(stored.groupIds.some((id: ObjectId) => id.equals(groupId))).to.equal(true);

        const unboundUser = await usersColl.findOne({ _id: 11 });
        expect(unboundUser.studentId).to.equal(undefined);
        expect(unboundUser.realName).to.equal(undefined);
        expect((unboundUser.parentSchoolId || []).some((id: ObjectId) => id.equals(schoolId))).to.equal(false);
        expect((unboundUser.parentUserGroupId || []).some((id: ObjectId) => id.equals(groupId))).to.equal(false);
    });

    it('refuses CAS when the expected bound uid does not match', async () => {
        const record = studentRecord({ boundUserId: 11, boundAt: new Date('2026-08-01T00:00:00Z') });
        await students.insertOne(record);
        await usersColl.insertOne({ _id: 11, studentId: '240340179', realName: '张三', parentSchoolId: [schoolId] });

        const failed = await captureFailure(unbindStudent(domainId, record._id, 12));
        expect(failed).to.be.instanceOf(ValidationError);
        expect(errorDetail(failed)).to.include('当前绑定的账号已变化');

        const stored = await students.findOne({ _id: record._id });
        expect(stored.boundUserId).to.equal(11);
        expect((await usersColl.findOne({ _id: 11 })).studentId).to.equal('240340179');
    });

    it('retries profile cleanup when the student row is already unbound', async () => {
        const record = studentRecord();
        await students.insertOne(record);
        await usersColl.insertOne({ _id: 11, studentId: '240340179', realName: '张三', parentSchoolId: [schoolId] });

        const result = await unbindStudent(domainId, record._id, 11);
        expect(result.unboundUserId).to.equal(11);
        expect((await students.findOne({ _id: record._id })).boundUserId).to.equal(null);
        expect((await usersColl.findOne({ _id: 11 })).studentId).to.equal(undefined);
        expect((await usersColl.findOne({ _id: 11 })).realName).to.equal(undefined);
    });

    it('does not wipe another student bind that reused the same uid', async () => {
        const record = studentRecord({ boundUserId: 11, boundAt: new Date('2026-08-01T00:00:00Z') });
        await students.insertOne(record);
        await usersColl.insertOne({
            _id: 11,
            studentId: '240340000',
            realName: '李四',
            parentSchoolId: [schoolId],
        });

        const result = await unbindStudent(domainId, record._id, 11);
        expect(result.unboundUserId).to.equal(11);
        expect((await students.findOne({ _id: record._id })).boundUserId).to.equal(null);
        const otherBind = await usersColl.findOne({ _id: 11 });
        expect(otherBind.studentId).to.equal('240340000');
        expect(otherBind.realName).to.equal('李四');
    });

    it('does not wipe a live same-studentId bind on another school', async () => {
        const otherSchoolId = new ObjectId();
        await schools.insertOne({
            _id: otherSchoolId,
            domainId,
            name: '软件学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
        const first = studentRecord();
        const second = studentRecord({ _id: new ObjectId(), schoolId: otherSchoolId });
        await students.insertOne(first);
        await students.insertOne(second);
        await usersColl.insertOne({ _id: 11 });

        await bindMatchedStudent(first, 11);
        await unbindStudent(domainId, first._id, 11);
        await bindMatchedStudent(second, 11);

        const retry = await unbindStudent(domainId, first._id, 11);
        expect(retry.unboundUserId).to.equal(11);
        expect((await students.findOne({ _id: second._id })).boundUserId).to.equal(11);
        const liveUser = await usersColl.findOne({ _id: 11 });
        expect(liveUser.studentId).to.equal('240340179');
        expect(liveUser.realName).to.equal('张三');
        expect(liveUser.boundStudentRecordId.equals(second._id)).to.equal(true);
    });

    it('CR-O4-F2: pulls unbound domain schoolId/groupIds and invalidates domain cache when user still owns a live binding in another domain', async () => {
        const domainB = 'domain-b';
        const schoolB = new ObjectId();
        const groupA = new ObjectId();
        const groupB = new ObjectId();
        await schools.insertOne({
            _id: schoolB,
            domainId: domainB,
            name: '数学学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
        const recA = studentRecord({ _id: new ObjectId(), groupIds: [groupA] });
        const recB = studentRecord({
            _id: new ObjectId(),
            domainId: domainB,
            schoolId: schoolB,
            studentId: '240340999',
            groupIds: [groupB],
        });
        await students.insertOne(recA);
        await students.insertOne(recB);
        await usersColl.insertOne({ _id: 11 });

        await bindMatchedStudent(recA, 11);
        await bindMatchedStudent(recB, 11);

        deletedUserCaches.length = 0;
        const result = await unbindStudent(domainId, recA._id, 11);
        expect(result.unboundUserId).to.equal(11);
        expect((await students.findOne({ _id: recA._id })).boundUserId).to.equal(null);
        expect((await students.findOne({ _id: recB._id })).boundUserId).to.equal(11);

        const userAfter = await usersColl.findOne({ _id: 11 });
        expect(userAfter.studentId).to.equal('240340999');
        expect(userAfter.realName).to.equal('张三');
        expect(userAfter.boundStudentRecordId.equals(recB._id)).to.equal(true);
        expect((userAfter.parentSchoolId as ObjectId[]).some((id) => id.equals(schoolId))).to.equal(false);
        expect((userAfter.parentSchoolId as ObjectId[]).some((id) => id.equals(schoolB))).to.equal(true);
        expect((userAfter.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupA))).to.equal(false);
        expect((userAfter.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupB))).to.equal(true);
        expect(deletedUserCaches.some((arg) => typeof arg === 'object' && arg !== null && (arg as { _id?: number })._id === 11)).to.equal(true);
    });

    it('CR-O4-F2 LIFO: repoints boundStudentRecordId to remaining live binding on unbind B and clears all mirrors on final unbind A', async () => {
        const domainB = 'domain-b';
        const schoolB = new ObjectId();
        const groupA = new ObjectId();
        const groupB = new ObjectId();
        await schools.insertOne({
            _id: schoolB,
            domainId: domainB,
            name: '数学学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
        const recA = studentRecord({ _id: new ObjectId(), groupIds: [groupA] });
        const recB = studentRecord({
            _id: new ObjectId(),
            domainId: domainB,
            schoolId: schoolB,
            studentId: '240340999',
            realName: '张三B',
            groupIds: [groupB],
        });
        await students.insertOne(recA);
        await students.insertOne(recB);
        await usersColl.insertOne({ _id: 11 });

        await bindMatchedStudent(recA, 11);
        await bindMatchedStudent(recB, 11);

        deletedUserCaches.length = 0;
        await unbindStudent(domainB, recB._id, 11);

        const userAfterB = await usersColl.findOne({ _id: 11 });
        expect(userAfterB.boundStudentRecordId.equals(recA._id)).to.equal(true);
        expect(userAfterB.studentId).to.equal('240340179');
        expect(userAfterB.realName).to.equal('张三');
        expect((userAfterB.parentSchoolId as ObjectId[]).some((id) => id.equals(schoolB))).to.equal(false);
        expect((userAfterB.parentSchoolId as ObjectId[]).some((id) => id.equals(schoolId))).to.equal(true);
        expect((userAfterB.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupB))).to.equal(false);
        expect((userAfterB.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupA))).to.equal(true);
        expect(deletedUserCaches.some((arg) => typeof arg === 'object' && arg !== null && (arg as { _id?: number })._id === 11)).to.equal(true);

        deletedUserCaches.length = 0;
        await unbindStudent(domainId, recA._id, 11);

        const userAfterA = await usersColl.findOne({ _id: 11 });
        expect(userAfterA.boundStudentRecordId).to.equal(undefined);
        expect(userAfterA.studentId).to.equal(undefined);
        expect(userAfterA.realName).to.equal(undefined);
        expect(userAfterA.parentSchoolId).to.deep.equal([]);
        expect(userAfterA.parentUserGroupId).to.deep.equal([]);
        expect(deletedUserCaches.some((arg) => typeof arg === 'object' && arg !== null && (arg as { _id?: number })._id === 11)).to.equal(true);
    });

    it('CR3-O4-02: serializes concurrent multi-domain unbindStudent calls so no ghost identity or school/group mirrors remain', async () => {
        const domainB = 'domain-b';
        const schoolB = new ObjectId();
        const groupA = new ObjectId();
        const groupB = new ObjectId();
        await schools.insertOne({
            _id: schoolB,
            domainId: domainB,
            name: '数学学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
        const recA = studentRecord({ _id: new ObjectId(), groupIds: [groupA] });
        const recB = studentRecord({
            _id: new ObjectId(),
            domainId: domainB,
            schoolId: schoolB,
            studentId: '240340999',
            realName: '张三B',
            groupIds: [groupB],
        });
        await students.insertOne(recA);
        await students.insertOne(recB);
        await usersColl.insertOne({ _id: 11 });

        await bindMatchedStudent(recA, 11);
        await bindMatchedStudent(recB, 11);

        await Promise.all([
            unbindStudent(domainId, recA._id, 11),
            unbindStudent(domainB, recB._id, 11),
        ]);

        const storedA = await students.findOne({ _id: recA._id });
        const storedB = await students.findOne({ _id: recB._id });
        expect(storedA?.boundUserId).to.equal(null);
        expect(storedB?.boundUserId).to.equal(null);

        const finalUser = await usersColl.findOne({ _id: 11 });
        expect(finalUser.boundStudentRecordId).to.equal(undefined);
        expect(finalUser.studentId).to.equal(undefined);
        expect(finalUser.realName).to.equal(undefined);
        expect(finalUser.parentSchoolId).to.deep.equal([]);
        expect(finalUser.parentUserGroupId).to.deep.equal([]);
    });

    it('CR3-O4-02: concurrent unbindStudent + bindMatchedStudent never leaks old school/group mirrors or strands unbind sentinel', async () => {
        const domainB = 'domain-b';
        const schoolB = new ObjectId();
        const groupA = new ObjectId();
        const groupB = new ObjectId();
        await schools.insertOne({
            _id: schoolB,
            domainId: domainB,
            name: '数学学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
        const recA = studentRecord({ _id: new ObjectId(), groupIds: [groupA] });
        const recB = studentRecord({
            _id: new ObjectId(),
            domainId: domainB,
            schoolId: schoolB,
            studentId: '240340999',
            realName: '张三B',
            groupIds: [groupB],
        });
        await students.insertOne(recA);
        await students.insertOne(recB);
        await usersColl.insertOne({ _id: 11 });
        await bindMatchedStudent(recA, 11);

        // Interleave deterministically: pause recA immediately after clearing boundUserId=null so bindMatchedStudent runs concurrently
        const origStudentsUpdateOne = students.updateOne.bind(students);
        let pausedOnce = false;
        let releaseUnbindPause!: () => void;
        let markUnboundDone!: () => void;
        const unbindPaused = new Promise<void>((done) => { releaseUnbindPause = done; });
        const unboundDone = new Promise<void>((done) => { markUnboundDone = done; });
        students.updateOne = async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            const res = await origStudentsUpdateOne(filter, update);
            const $set = (update.$set ?? {}) as Record<string, unknown>;
            if (!pausedOnce && $set.boundUserId === null && res.matchedCount === 1) {
                pausedOnce = true;
                markUnboundDone();
                await unbindPaused;
            }
            return res;
        };

        try {
            const pUnbind = unbindStudent(domainId, recA._id, 11);
            await unboundDone;
            const pBind = bindMatchedStudent(recB, 11);
            await Promise.resolve();
            releaseUnbindPause();
            await Promise.all([pUnbind, pBind]);
        } finally {
            students.updateOne = origStudentsUpdateOne;
        }

        const userAfter = await usersColl.findOne({ _id: 11 });
        expect(String(userAfter.boundStudentRecordId)).to.not.match(/^unbind:/);
        expect(userAfter.boundStudentRecordId.equals(recB._id)).to.equal(true);
        expect(userAfter.studentId).to.equal('240340999');
        expect(userAfter.realName).to.equal('张三B');
        expect((userAfter.parentSchoolId as ObjectId[]).map((id) => id.toHexString())).to.deep.equal([schoolB.toHexString()]);
        expect((userAfter.parentUserGroupId as ObjectId[]).map((id) => id.toHexString())).to.deep.equal([groupB.toHexString()]);

        // Also verify plain Promise.all without hooks (unbind starts first, bind runs in parallel)
        const recA2 = studentRecord({ _id: new ObjectId(), studentId: '240340222', realName: '李A', groupIds: [groupA] });
        const recB2 = studentRecord({
            _id: new ObjectId(),
            domainId: domainB,
            schoolId: schoolB,
            studentId: '240340888',
            realName: '李B',
            groupIds: [groupB],
        });
        await students.insertOne(recA2);
        await students.insertOne(recB2);
        await usersColl.insertOne({ _id: 12 });
        await bindMatchedStudent(recA2, 12);
        await Promise.all([
            unbindStudent(domainId, recA2._id, 12),
            bindMatchedStudent(recB2, 12),
        ]);
        const userAfter2 = await usersColl.findOne({ _id: 12 });
        expect(String(userAfter2.boundStudentRecordId)).to.not.match(/^unbind:/);
        expect(userAfter2.boundStudentRecordId.equals(recB2._id)).to.equal(true);
        expect(userAfter2.studentId).to.equal('240340888');
        expect(userAfter2.realName).to.equal('李B');
        expect((userAfter2.parentSchoolId as ObjectId[]).map((id) => id.toHexString())).to.deep.equal([schoolB.toHexString()]);
        expect((userAfter2.parentUserGroupId as ObjectId[]).map((id) => id.toHexString())).to.deep.equal([groupB.toHexString()]);
    });
});

describe('deleteStudent', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        usersColl.clear();
        schoolId = new ObjectId();
        await schools.insertOne({
            _id: schoolId,
            domainId,
            name: '计算机学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
    });

    it('refuses to delete a bound student record', async () => {
        const record = studentRecord({ boundUserId: 11, boundAt: new Date('2026-08-01T00:00:00Z') });
        await students.insertOne(record);
        const failed = await captureFailure(deleteStudent(domainId, record._id));
        expect(failed).to.be.instanceOf(ValidationError);
        expect(errorDetail(failed)).to.include('无法删除已绑定的学生记录');
        expect(await students.findOne({ _id: record._id })).to.not.equal(null);
    });

    it('deletes an unbound student and unused invite tokens', async () => {
        const record = studentRecord();
        await students.insertOne(record);
        await tokens.insertOne({ _id: 'token-1', studentRecordId: record._id, used: false });
        await tokens.insertOne({ _id: 'token-2', studentRecordId: record._id, used: true });
        await deleteStudent(domainId, record._id);
        expect(await students.findOne({ _id: record._id })).to.equal(null);
        expect(await tokens.findOne({ _id: 'token-1' })).to.equal(null);
        expect(await tokens.findOne({ _id: 'token-2' })).to.not.equal(null);
    });
});

describe('rename school and group', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        schoolId = new ObjectId();
        await schools.insertOne({
            _id: schoolId,
            domainId,
            name: '计算机学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
    });

    it('renames a school', async () => {
        await updateSchool(domainId, schoolId, { name: ' 软件学院 ' });
        expect((await schools.findOne({ _id: schoolId })).name).to.equal('软件学院');
    });

    it('refuses an empty school name', async () => {
        const failed = await captureFailure(updateSchool(domainId, schoolId, { name: '   ' }));
        expect(failed).to.be.instanceOf(ValidationError);
        expect(errorDetail(failed)).to.include('学校名称不能为空');
        expect((await schools.findOne({ _id: schoolId })).name).to.equal('计算机学院');
    });

    it('renames a user group', async () => {
        const group: UserGroup = {
            _id: new ObjectId(),
            domainId,
            schoolId,
            name: '1班',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        };
        await groups.insertOne(group);
        await updateUserGroup(domainId, group._id, { name: '2班' });
        expect((await groups.findOne({ _id: group._id })).name).to.equal('2班');
    });
});

describe('removeStudentsFromGroup', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        usersColl.clear();
        schoolId = new ObjectId();
        await schools.insertOne({
            _id: schoolId,
            domainId,
            name: '计算机学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
    });

    it('removes membership from the student record and the bound user profile', async () => {
        const groupId = new ObjectId();
        const keepGroupId = new ObjectId();
        const record = studentRecord({
            groupIds: [groupId, keepGroupId],
            boundUserId: 11,
            boundAt: new Date('2026-08-01T00:00:00Z'),
        });
        await students.insertOne(record);
        await usersColl.insertOne({ _id: 11, parentUserGroupId: [groupId, keepGroupId] });

        await removeStudentsFromGroup(domainId, groupId, [record._id]);
        const stored = await students.findOne({ _id: record._id });
        expect(stored.groupIds.some((id: ObjectId) => id.equals(groupId))).to.equal(false);
        expect(stored.groupIds.some((id: ObjectId) => id.equals(keepGroupId))).to.equal(true);
        const user = await usersColl.findOne({ _id: 11 });
        expect((user.parentUserGroupId as ObjectId[]).some((id) => id.equals(groupId))).to.equal(false);
        expect((user.parentUserGroupId as ObjectId[]).some((id) => id.equals(keepGroupId))).to.equal(true);
    });
});

describe('updateStudent enrollment year clear', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        usersColl.clear();
        deletedUserCaches.length = 0;
        schoolId = new ObjectId();
    });

    it('clears enrollmentYear to null and updates realName', async () => {
        const record = studentRecord();
        await students.insertOne(record);
        await updateStudent(domainId, record._id, { realName: '李四', enrollmentYear: null });
        const stored = await students.findOne({ _id: record._id });
        expect(stored.realName).to.equal('李四');
        expect(stored.enrollmentYear).to.equal(null);
        expect(deletedUserCaches).to.deep.equal([]);
    });

    it('syncs bound user realName and invalidates user cache inside student write lock', async () => {
        const record = studentRecord({ boundUserId: 11, boundAt: new Date('2026-08-01T00:00:00Z') });
        await students.insertOne(record);
        await usersColl.insertOne({
            _id: 11,
            uname: 'stu11',
            mail: 'stu11@example.com',
            studentId: record.studentId,
            realName: '张三',
            boundStudentRecordId: record._id,
        });

        const release = await acquireStudentWrites([record._id]);
        let completed = false;
        const pending = updateStudent(domainId, record._id, { realName: '王五' }).then(() => {
            completed = true;
        });
        await new Promise((done) => setTimeout(done, 20));
        expect(completed).to.equal(false);
        expect((await students.findOne({ _id: record._id })).realName).to.equal('张三');
        expect((await usersColl.findOne({ _id: 11 })).realName).to.equal('张三');

        release();
        await pending;
        expect(completed).to.equal(true);
        expect((await students.findOne({ _id: record._id })).realName).to.equal('王五');
        expect((await usersColl.findOne({ _id: 11 })).realName).to.equal('王五');
        expect(deletedUserCaches).to.have.lengthOf(1);
        expect(deletedUserCaches[0]).to.include({ _id: 11, uname: 'stu11', mail: 'stu11@example.com' });

        // No-op realName update does not touch user cache again.
        await updateStudent(domainId, record._id, { realName: '王五', enrollmentYear: 2025 });
        expect(deletedUserCaches).to.have.lengthOf(1);
    });

    it('does not overwrite a user whose boundStudentRecordId belongs to another student record', async () => {
        const record = studentRecord({ boundUserId: 12, boundAt: new Date('2026-08-01T00:00:00Z') });
        const otherRecordId = new ObjectId();
        await students.insertOne(record);
        await usersColl.insertOne({
            _id: 12,
            uname: 'stu12',
            mail: 'stu12@example.com',
            studentId: '240999999',
            realName: '另一条记录姓名',
            boundStudentRecordId: otherRecordId,
        });

        await updateStudent(domainId, record._id, { realName: '新姓名' });
        expect((await students.findOne({ _id: record._id })).realName).to.equal('新姓名');
        expect((await usersColl.findOne({ _id: 12 })).realName).to.equal('另一条记录姓名');
        expect(deletedUserCaches).to.deep.equal([]);
    });
});

describe('binding request approval diagnosis', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        schoolId = new ObjectId();
        await schools.insertOne({
            _id: schoolId,
            domainId,
            name: '计算机学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        });
    });

    function pendingRequest(overrides: Partial<BindingRequest> = {}): BindingRequest {
        return {
            _id: new ObjectId(),
            domainId,
            userId: 11,
            studentIdInput: '240340179',
            realNameInput: '张三',
            schoolId,
            status: 'pending',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            reviewedBy: null,
            reviewedAt: null,
            rejectReason: null,
            sourceTokenId: null,
            targetUserGroupId: null,
            claimTempUserId: null,
            ...overrides,
        };
    }

    it('reports name mismatch without rewriting the request', async () => {
        await students.insertOne(studentRecord({ realName: '李四' }));
        const req = pendingRequest();
        await requests.insertOne(req);
        const issue = await diagnoseBindingRequestApproval(req);
        expect(issue?.kind).to.equal('name_mismatch');
        if (issue?.kind !== 'name_mismatch') throw new Error('expected name_mismatch');
        expect(issue.rosterRealName).to.equal('李四');

        const failed = await captureFailure(approveBindingRequest(req._id, 2));
        expect(failed).to.be.instanceOf(ValidationError);
        expect(errorDetail(failed)).to.include('姓名与申请姓名不一致');
        const stored = await requests.findOne({ _id: req._id });
        expect(stored.status).to.equal('pending');
        expect(stored.realNameInput).to.equal('张三');
        expect(stored.studentIdInput).to.equal('240340179');
    });

    it('reports occupied binding without rewriting the request', async () => {
        await students.insertOne(studentRecord({ boundUserId: 88, boundAt: new Date('2026-08-01T00:00:00Z') }));
        const req = pendingRequest();
        await requests.insertOne(req);
        const issue = await diagnoseBindingRequestApproval(req);
        expect(issue?.kind).to.equal('occupied');
        if (issue?.kind !== 'occupied') throw new Error('expected occupied');
        expect(issue.boundUserId).to.equal(88);

        const failed = await captureFailure(approveBindingRequest(req._id, 2));
        expect(failed).to.be.instanceOf(ValidationError);
        expect(errorDetail(failed)).to.include('已绑定其他账号');
        expect((await requests.findOne({ _id: req._id })).status).to.equal('pending');
        expect((await students.findOne({ studentId: '240340179' })).boundUserId).to.equal(88);
    });
});

describe('roster admin source contracts', () => {
    const handlerSource = readFileSync(resolve(__dirname, '../src/handler.ts'), 'utf8');
    const uiSource = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/pages/userbind/index.tsx'), 'utf8');
    const actionsSource = readFileSync(resolve(process.cwd(), 'packages/ui-next/src/components/userbind/roster-admin-actions.tsx'), 'utf8');

    it('exposes unbind, update, delete, rename and remove in admin UI', () => {
        expect(actionsSource).to.include("operation: 'unbind'");
        expect(actionsSource).to.include('expectedBoundUserId');
        expect(actionsSource).to.include('value="updateStudent"');
        expect(actionsSource).to.include("operation: 'deleteStudent'");
        expect(actionsSource).to.include('clearEnrollmentYear');
        expect(uiSource).to.include('RenameEntityDialog');
        expect(uiSource).to.include("operation: 'remove'");
        expect(uiSource).to.include('StudentRosterActions');
        expect(uiSource).to.include('AdminUserbindSchoolDetailPage');
        expect(uiSource).to.include('title="重命名学校"');
        expect(uiSource).to.include('title="重命名用户组"');
        expect(uiSource).to.include('{isArchived ? \'该组暂无成员。已归档用户组不能再添加人员。\' : \'该组暂无成员。使用「添加人员」分页批量加入。\'}');
        expect(uiSource).to.include('approvalIssue');
        expect(uiSource).to.include('编辑学生记录');
        expect(uiSource).to.include('解绑');
        expect(uiSource).to.not.include('PERM_USERBIND_MANAGE_STUDENTS');
    });

    it('keeps student mutations on the PRIV_EDIT_SYSTEM students handler', () => {
        const studentsHandler = handlerSource.slice(
            handlerSource.indexOf('class AdminStudentsHandler'),
            handlerSource.indexOf('class AdminStudentImportHandler'),
        );
        expect(studentsHandler).to.include('async postUnbind(');
        expect(studentsHandler).to.include('async postDeleteStudent(');
        expect(studentsHandler).to.include('async postUpdateStudent(');
        expect(studentsHandler).to.include('clearEnrollmentYear');
        expect(handlerSource).to.include('safeUserbindReturnTo');
        const bindingSource = readFileSync(resolve(__dirname, '../src/binding.ts'), 'utf8');
        expect(bindingSource).to.include('withUserMirrorWrites([expectedBoundUserId]');
        expect(bindingSource).to.include('.find({ boundUserId: expectedBoundUserId }');
        expect(bindingSource).to.include('boundStudentRecordId: studentRecordId');
        expect(bindingSource).to.not.include('`unbind:');
        expect(readFileSync(resolve(__dirname, '../src/model.ts'), 'utf8')).to.include(
            'deleteOne({ domainId, _id: id, boundUserId: null })',
        );
    });
});

describe('UserModel._deleteUserCache synchronization across direct UserModel.coll mutations (T01A-06)', () => {
    beforeEach(async () => {
        for (const coll of collections.values()) coll.clear();
        usersColl.clear();
        deletedUserCaches.length = 0;
        schoolId = new ObjectId();
        school = {
            _id: schoolId,
            domainId,
            name: '缓存同步学院',
            createdAt: new Date('2026-09-01T00:00:00Z'),
            createdBy: 2,
        };
        await schools.insertOne(school);
    });

    it('evicts UserModel cache on bindMatchedStudent, unbindStudent, joinUserGroup, assignStudentsToGroup, and removeStudentsFromGroup', async () => {
        const groupA = await createUserGroup(domainId, schoolId, '缓存组A', 2);
        const groupB = await createUserGroup(domainId, schoolId, '缓存组B', 2);
        const rec = studentRecord({ _id: new ObjectId(), studentId: '240340999', realName: '缓存生' });
        await students.insertOne(rec);
        await usersColl.insertOne({ _id: 501, uname: 'cache_stu', mail: 'cache@example.com' });

        deletedUserCaches.length = 0;
        await bindMatchedStudent(rec, 501);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 501)).to.equal(true);

        deletedUserCaches.length = 0;
        const bound = await students.findOne({ _id: rec._id });
        await joinUserGroup(501, bound, groupA._id);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 501)).to.equal(true);

        deletedUserCaches.length = 0;
        await assignStudentsToGroup(domainId, groupB._id, [rec._id]);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 501)).to.equal(true);

        deletedUserCaches.length = 0;
        await removeStudentsFromGroup(domainId, groupB._id, [rec._id]);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 501)).to.equal(true);

        deletedUserCaches.length = 0;
        await unbindStudent(domainId, rec._id, 501);
        expect(deletedUserCaches.some((entry: any) => entry?._id === 501)).to.equal(true);
    });
});

describe('safeUserbindReturnTo, AdminStudentsHandler returnTo, and BindLandingHandler domain isolation (W4-08)', () => {
    function loadHandlerFixture() {
        const Module = require('module');
        const originalLoad = Module._load;
        const { Handler: BaseHandler, param: hydroParam, Types: hydroTypes } = (() => {
            class MockHandler {
                user: { _id: number; hasPriv: (p: number) => boolean } = { _id: 0, hasPriv: () => false };
                response: { template?: string; body?: any; redirect?: string; status?: number } = {};
                request: Record<string, any> = { body: {}, query: {}, params: {}, headers: {}, method: 'GET', path: '/' };
                args: Record<string, any> = {};
                domain: Record<string, any> = { _id: 'system' };
                checkPriv(p: number) {
                    if (!this.user?.hasPriv?.(p)) {
                        const err = new Error('Permission denied');
                        err.name = 'PermissionError';
                        throw err;
                    }
                }

                url(name: string, params: Record<string, unknown> = {}) {
                    const dom = String(this.args?.domainId || this.domain?._id || 'system');
                    const prefix = dom === 'system' ? '' : `/d/${encodeURIComponent(dom)}`;
                    if (name === 'admin_userbind_students') return `${prefix}/admin/userbind/students`;
                    if (name === 'user_bind_applications') return `${prefix}/userbind/applications`;
                    return `${prefix}/${name}?${Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join('&')}`;
                }
            }
            const { param: realParam } = require('@hydrooj/framework/decorators');
            const { Types: realTypes } = require('@hydrooj/framework/validator');
            return { Handler: MockHandler, param: realParam, Types: realTypes };
        })();

        const localCollections = new Map<string, FakeCollection>();
        const localUsersColl = new FakeCollection();
        const localCollection = (name: string) => {
            let coll = localCollections.get(name);
            if (!coll) {
                coll = new FakeCollection();
                localCollections.set(name, coll);
            }
            return coll;
        };
        const hydroojMock = {
            db: { collection: localCollection },
            ObjectId,
            UserModel: {
                coll: localUsersColl,
                getMulti: () => ({ toArray: async () => [] }),
                getById: async (_dom: string, uid: number) => ({ _id: uid, uname: `user_${uid}` }),
                _deleteUserCache: () => true,
            },
            OplogModel: { log: async () => undefined },
            MessageModel: { FLAG_UNREAD: 1, FLAG_I18N: 16, send: async () => undefined },
            Handler: BaseHandler,
            Context: class Context {},
            param: hydroParam,
            Types: hydroTypes,
            PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
            ValidationError,
            NotFoundError,
            SystemError,
            BadRequestError,
            ForbiddenError,
            CreateError,
            localizedErrorText,
            localizeErrorParameter,
            isSchoolInStaffScope: async () => true,
        };

        Module._load = function load(request: string, parent: unknown, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            if (request === 'hydrooj/src/lib/collect-signing-return' || String(request).includes('collect-signing-return')) {
                return {
                    collectSigningReturnFromPath: () => null,
                    parseCollectSigningReturn: () => null,
                    withCollectSigningReturn: (url: string) => url,
                };
            }
            if (request === 'hydrooj/src/model/record' || String(request).includes('hydrooj/src/model/record')) {
                return { default: { coll: localCollection('record') }, coll: localCollection('record') };
            }
            if (request === './binding-notification' || String(request).replace(/\\/g, '/').endsWith('/binding-notification')) {
                return { notifyBindingRequest: async () => true };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const sep = require('node:path').sep;
            for (const key of Object.keys(require.cache)) {
                if (key.includes(`${sep}krypton-userbind${sep}src${sep}`)) delete require.cache[key];
            }
            const handlerMod = require('../src/handler');
            require('../src/binding');
            const routes = new Map<string, any>();
            handlerMod.applyHandlers({
                Route: (name: string, _path: string, ctor: unknown) => routes.set(name, ctor),
                on: () => undefined,
            });
            return { handlerMod, routes, localCollection, localUsersColl, localCollections };
        } finally {
            Module._load = originalLoad;
        }
    }

    it('safeUserbindReturnTo accepts matching /d/:domainId/admin/userbind and rejects cross-domain or malformed targets', () => {
        const { handlerMod, routes, localCollection, localCollections } = loadHandlerFixture();
        for (const coll of localCollections.values()) coll.clear();
        expect(typeof handlerMod.safeUserbindReturnTo).to.equal('function');

        expect(handlerMod.safeUserbindReturnTo('/d/lab/admin/userbind/students?q=alice', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students?q=alice');
        expect(handlerMod.safeUserbindReturnTo('/d/lab/admin/userbind/schools/abc?tab=students', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/schools/abc?tab=students');

        expect(handlerMod.safeUserbindReturnTo('/d/other/admin/userbind/students', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students');
        expect(handlerMod.safeUserbindReturnTo('/admin/userbind/students', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students');
        expect(handlerMod.safeUserbindReturnTo('/admin/userbind/students?q=1', '/admin/userbind/students', 'lab'))
            .to.equal('/admin/userbind/students?q=1');
        expect(handlerMod.safeUserbindReturnTo('/d/lab/admin/userbind-evil', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students');
        expect(handlerMod.safeUserbindReturnTo('/d/lab/admin/userbind/../../p/1', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students');
        expect(handlerMod.safeUserbindReturnTo('https://evil.com/admin/userbind', '/d/lab/admin/userbind/students', 'lab'))
            .to.equal('/d/lab/admin/userbind/students');

        const AdminStudentsCtor = routes.get('admin_userbind_students');
        expect(AdminStudentsCtor).to.be.a('function');
        expect(localCollection('userbind.students')).to.not.equal(null);
    });

    it('AdminStudentsHandler preserves same-domain returnTo and falls back cleanly on cross-domain returnTo', async () => {
        const { routes, localCollection, localCollections } = loadHandlerFixture();
        for (const coll of localCollections.values()) coll.clear();
        const labSchoolId = new ObjectId();
        const recId = new ObjectId();
        await localCollection('userbind.schools').insertOne({ _id: labSchoolId, domainId: 'lab', name: '实验学院', createdAt: new Date(), createdBy: 2 });
        await localCollection('userbind.students').insertOne({
            _id: recId,
            domainId: 'lab',
            schoolId: labSchoolId,
            studentId: '20260001',
            realName: '甲',
            groupIds: [],
            boundUserId: null,
        });

        const AdminStudentsCtor = routes.get('admin_userbind_students');
        const h = new AdminStudentsCtor();
        h.user = { _id: 2, hasPriv: () => true };
        h.args = { domainId: 'lab' };
        h.domain = { _id: 'lab' };

        await h.postUpdateStudent({ domainId: 'lab' }, recId, '2026', false, '乙', '/d/lab/admin/userbind/students?q=2026');
        expect(h.response.redirect).to.equal('/d/lab/admin/userbind/students?q=2026');

        await h.postUpdateStudent({ domainId: 'lab' }, recId, '2026', false, '丙', '/d/other/admin/userbind/students?q=2026');
        expect(h.response.redirect).to.equal('/d/lab/admin/userbind/students');

        await h.postDeleteStudent({ domainId: 'lab' }, recId, '/d/lab/admin/userbind/schools/s1?tab=students');
        expect(h.response.redirect).to.equal('/d/lab/admin/userbind/schools/s1?tab=students');
    });

    it('BindLandingHandler enforces tokenDoc.domainId === domainId on GET and POST across token kinds', async () => {
        const { routes, localCollection, localCollections, localUsersColl } = loadHandlerFixture();
        for (const coll of localCollections.values()) coll.clear();
        localUsersColl.clear();

        const mathSchoolId = new ObjectId();
        const mathGroupId = new ObjectId();
        const mathStudentId = new ObjectId();
        await localCollection('userbind.schools').insertOne({ _id: mathSchoolId, domainId: 'math', name: '数学学院', createdAt: new Date(), createdBy: 2 });
        await localCollection('userbind.user_groups').insertOne({
            _id: mathGroupId,
            domainId: 'math',
            schoolId: mathSchoolId,
            name: '数分1班',
            createdAt: new Date(),
            createdBy: 2,
        });
        await localCollection('userbind.students').insertOne({
            _id: mathStudentId,
            domainId: 'math',
            schoolId: mathSchoolId,
            studentId: 'M001',
            realName: '钱同学',
            groupIds: [],
            boundUserId: null,
        });
        await localUsersColl.insertOne({ _id: 301, uname: 'm301' });

        await localCollection('userbind.bind_tokens').insertOne({
            _id: 'tok-math-school',
            domainId: 'math',
            kind: 'school',
            schoolId: mathSchoolId,
            createdAt: new Date(),
            createdBy: 2,
            expiresAt: null,
            used: false,
            usedBy: null,
            usedAt: null,
        });
        await localCollection('userbind.bind_tokens').insertOne({
            _id: 'tok-math-group',
            domainId: 'math',
            kind: 'user_group',
            userGroupId: mathGroupId,
            createdAt: new Date(),
            createdBy: 2,
            expiresAt: null,
            used: false,
            usedBy: null,
            usedAt: null,
        });
        await localCollection('userbind.bind_tokens').insertOne({
            _id: 'tok-math-student',
            domainId: 'math',
            kind: 'student',
            studentRecordId: mathStudentId,
            createdAt: new Date(),
            createdBy: 2,
            expiresAt: null,
            used: false,
            usedBy: null,
            usedAt: null,
        });

        const LandingCtor = routes.get('user_bind_landing');
        for (const token of ['tok-math-school', 'tok-math-group', 'tok-math-student']) {
            const getWrong = new LandingCtor();
            getWrong.args = { domainId: 'system' };
            getWrong.domain = { _id: 'system' };
            await getWrong.get({ domainId: 'system' }, token);
            expect(getWrong.response.body.error, `GET ${token} from wrong domain must fail`).to.equal('invalid_token');
            expect(getWrong.response.body.school).to.equal(undefined);

            const postWrong = new LandingCtor();
            postWrong.user = { _id: 301, hasPriv: () => true };
            postWrong.args = { domainId: 'system' };
            postWrong.domain = { _id: 'system' };
            const err = await captureFailure(postWrong.post({ domainId: 'system' }, token, 'M001', '钱同学'));
            expect(err, `POST ${token} from wrong domain must throw NotFoundError`).to.be.instanceOf(NotFoundError);
        }

        expect((await localCollection('userbind.students').findOne({ _id: mathStudentId })).boundUserId).to.equal(null);

        // Same-domain works as expected
        const getOk = new LandingCtor();
        getOk.args = { domainId: 'math' };
        getOk.domain = { _id: 'math' };
        await getOk.get({ domainId: 'math' }, 'tok-math-school');
        expect(getOk.response.body.error).to.equal(undefined);
        expect(getOk.response.body.school.name).to.equal('数学学院');

        const postOk = new LandingCtor();
        postOk.user = { _id: 301, hasPriv: () => true };
        postOk.args = { domainId: 'math' };
        postOk.domain = { _id: 'math' };
        await postOk.post({ domainId: 'math' }, 'tok-math-student');
        expect((await localCollection('userbind.students').findOne({ _id: mathStudentId })).boundUserId).to.equal(301);
    });
});
