import { rejects } from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as framework from '@hydrooj/framework';
import { param } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';

const tempUid = 9000001;
const realUid = 1234;
const reviewer = 2;
const requestId = new ObjectId();
const schoolId = new ObjectId();
const identity = { studentIdInput: '202601001', realNameInput: '测试学生' };
const contestId = new ObjectId();
const otherContestId = new ObjectId();
const temporaryUser = {
    _id: tempUid,
    uname: 'temp_exam',
    regat: new Date(),
    isTemporary: true,
    tempStudentIdInput: identity.studentIdInput,
    tempRealNameInput: identity.realNameInput,
    tempContestId: contestId.toHexString(),
};

describe('temporary account claims', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let users: Collection<{ _id: number; claimedAt?: Date; claimedBy?: number; pendingClaimUid?: number } & Partial<typeof temporaryUser>>;
    let records: Collection<{ uid: number; pid: number }>;
    let requests: Collection;
    let schools: Collection;
    let students: Collection;
    let binding: typeof import('../src/binding');
    let ClaimHandlerClass: new () => {
        user: { _id: number; parentSchoolId?: ObjectId[]; hasPriv?: (priv: number) => boolean };
        response: { template?: string; body?: any; redirect?: string };
        url: (name: string) => string;
        get: (args: { domainId: string }) => Promise<void>;
        post: (
            args: { domainId: string },
            action: string,
            studentIdInput?: string,
            realNameInput?: string,
            tempUserId?: number,
            schoolId?: ObjectId,
        ) => Promise<void>;
    };

    before(async () => {
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        const db = client.db('claim_test');
        users = db.collection('user');
        records = db.collection('record');
        requests = db.collection('userbind.binding_requests');
        schools = db.collection('userbind.schools');
        students = db.collection('userbind.students');
        const DocumentModel = { TYPE_CONTEST: 30, coll: db.collection('document') };
        await DocumentModel.coll.insertMany([
            { docId: contestId, docType: 30, domainId: 'system' },
            { docId: otherContestId, docType: 30, domainId: 'other' },
        ]);
        await schools.insertOne({ _id: schoolId, domainId: 'system', name: '第一学院', createdAt: new Date(), createdBy: reviewer });
        await students.insertOne({
            domainId: 'system',
            schoolId,
            studentId: identity.studentIdInput,
            realName: identity.realNameInput,
            groupIds: [],
            boundUserId: realUid,
        });

        class StubHandler {
            user: any = { _id: realUid, hasPriv: () => true };
            response: any = {};
            checkPriv() {}
            url(name: string) {
                return `/${name}`;
            }
        }

        const Module = require('module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') {
                return {
                    ...framework,
                    db,
                    ObjectId,
                    DocumentModel,
                    UserModel: { coll: users },
                    Handler: StubHandler,
                    Context: class Context {},
                    OplogModel: { log: async () => undefined },
                    PRIV: { PRIV_USER_PROFILE: 4, PRIV_EDIT_SYSTEM: 1 },
                    param,
                    Types,
                    isSchoolInStaffScope: () => false,
                };
            }
            if (request === 'hydrooj/src/model/record') return { __esModule: true, default: { coll: records } };
            if (request === 'hydrooj/src/lib/collect-signing-return') {
                return {
                    collectSigningReturnFromPath: () => null,
                    parseCollectSigningReturn: () => null,
                    withCollectSigningReturn: (path: string) => path,
                };
            }
            if (request === './binding-notification') return { notifyBindingRequest: async () => true };
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            binding = require('../src/binding');
            const handlerMod = require('../src/handler') as typeof import('../src/handler');
            handlerMod.applyHandlers({
                Route(name: string, _path: string, HandlerCtor: any) {
                    if (name === 'user_bind_claim') ClaimHandlerClass = HandlerCtor;
                },
                on() {},
            } as any);
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        await client?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        await users.deleteMany({});
        await records.deleteMany({});
        await requests.deleteMany({});
        await users.insertMany([temporaryUser, { _id: realUid }]);
        await records.insertMany([{ uid: tempUid, pid: 1 }, { uid: tempUid, pid: 2 }, { uid: 99, pid: 3 }]);
        await requests.insertOne({
            _id: requestId,
            domainId: 'system',
            schoolId,
            ...identity,
            userId: realUid,
            claimTempUserId: tempUid,
            status: 'pending',
        });
    });

    it('lists unclaimed Vigil accounts for the matching student and contest domain', async () => {
        await users.insertMany([
            { ...temporaryUser, _id: 11, tempContestId: otherContestId.toHexString() },
            { ...temporaryUser, _id: 12, claimedBy: 99 },
            { ...temporaryUser, _id: 13, pendingClaimUid: 99 },
            { ...temporaryUser, _id: 14, tempRealNameInput: '另一位学生' },
        ]);
        const matches = await binding.findClaimCandidates('system', identity.studentIdInput, identity.realNameInput);
        expect(matches).to.deep.equal([{ uid: tempUid, uname: temporaryUser.uname, createdAt: temporaryUser.regat, schoolId: null }]);
    });

    it('checks the selected UID before submitting and rechecks its identity before approval', async () => {
        await requests.deleteMany({});
        const submit = (uid: number) => binding.submitBindingRequest('system', realUid, schoolId, identity.studentIdInput, identity.realNameInput, {
            claimTempUserId: uid,
        });
        await users.insertOne({ ...temporaryUser, _id: 11, tempContestId: otherContestId.toHexString() });
        await rejects(submit(11), framework.ValidationError);
        expect(await requests.countDocuments()).to.equal(0);
        const request = await submit(tempUid);
        await users.updateOne({ _id: tempUid }, { $set: { tempStudentIdInput: '202601002' } });
        await rejects(binding.approveBindingRequest(request._id, reviewer), framework.ValidationError);
        expect(await records.countDocuments({ uid: tempUid })).to.equal(2);
        expect(await requests.findOne({ _id: request._id })).to.include({ status: 'pending' });
    });

    it('transfers only the source submissions before recording the claim', async () => {
        expect(await binding.claimTemporaryAccount(tempUid, realUid)).to.deep.equal({ recordsTransferred: 2 });
        expect(await records.distinct('pid', { uid: realUid })).to.have.members([1, 2]);
        expect(await records.countDocuments({ uid: tempUid })).to.equal(0);
        expect(await records.countDocuments({ uid: 99 })).to.equal(1);
        const temp = await users.findOne({ _id: tempUid });
        expect(temp?.claimedBy).to.equal(realUid);
        expect(temp?.claimedAt).to.be.instanceOf(Date);
        expect(temp).not.to.have.property('pendingClaimUid');
        await rejects(binding.claimTemporaryAccount(tempUid, 99), framework.ValidationError);
    });

    it('accepts a successful transfer with no submissions', async () => {
        await records.deleteMany({ uid: tempUid });
        expect(await binding.claimTemporaryAccount(tempUid, realUid)).to.deep.equal({ recordsTransferred: 0 });
        expect((await users.findOne({ _id: tempUid }))?.claimedBy).to.equal(realUid);
    });

    it('keeps a partial transfer resumable when the claimant binds through the roster', async (t) => {
        await client.db('claim_test').collection('userbind.students').updateOne({ schoolId }, { $set: { boundUserId: null } });
        const failure = new Error('record write interrupted');
        const transfer = t.mock.method(records, 'updateMany', async () => {
            await records.updateOne({ uid: tempUid }, { $set: { uid: realUid } });
            throw failure;
        });
        await rejects(binding.approveBindingRequest(requestId, reviewer), (error) => error === failure);
        expect(await users.findOne({ _id: tempUid })).not.to.have.any.keys('claimedBy', 'claimedAt');
        expect(await requests.findOne({ _id: requestId })).to.include({ status: 'pending' });
        transfer.mock.restore();
        const result = await binding.bindByRosterOrQueue('system', schoolId, realUid, identity.studentIdInput, identity.realNameInput);
        expect(result.kind).to.equal('bound');
        expect(await requests.findOne({ _id: requestId })).to.include({ status: 'pending' });
        expect(await records.countDocuments({ uid: tempUid })).to.equal(1);
        await rejects(binding.claimTemporaryAccount(tempUid, 99), framework.ValidationError);
        await binding.approveBindingRequest(requestId, reviewer);
        expect(await records.distinct('pid', { uid: realUid })).to.have.members([1, 2]);
        expect(await records.countDocuments({ uid: tempUid })).to.equal(0);
        expect((await users.findOne({ _id: tempUid }))?.claimedBy).to.equal(realUid);
        expect(await requests.findOne({ _id: requestId })).to.include({ status: 'approved', reviewedBy: reviewer });
    });

    it('refuses to approve a transfer with an incomplete write count', async (t) => {
        t.mock.method(records, 'updateMany', async () => ({ acknowledged: true, matchedCount: 2, modifiedCount: 1 }));
        await rejects(binding.approveBindingRequest(requestId, reviewer), /incomplete temporary account transfer/i);
        expect(await users.findOne({ _id: tempUid })).not.to.have.any.keys('claimedBy', 'claimedAt');
        expect(await requests.findOne({ _id: requestId })).to.include({ status: 'pending' });
    });

    it('keeps approval pending if the temporary account cannot be marked', async (t) => {
        t.mock.method(users, 'updateOne', async () => ({ acknowledged: true, matchedCount: 0, modifiedCount: 0 }));
        await rejects(binding.approveBindingRequest(requestId, reviewer), /temporary account/i);
        expect(await requests.findOne({ _id: requestId })).to.include({ status: 'pending' });
    });

    it('locks claim school from canonical domain binding and rejects mismatched submit schoolId', async () => {
        const secondSchoolId = new ObjectId();
        await schools.insertOne({ _id: secondSchoolId, domainId: 'system', name: '第二学院', createdAt: new Date(), createdBy: reviewer });
        await students.updateOne(
            { domainId: 'system', studentId: identity.studentIdInput },
            { $set: { schoolId, boundUserId: realUid } },
        );
        await requests.deleteMany({});

        try {
            const boundHandler = new ClaimHandlerClass();
            // Even if legacy parentSchoolId is absent or points elsewhere, canonical userbind wins.
            boundHandler.user = { _id: realUid, parentSchoolId: [secondSchoolId] };
            await boundHandler.get({ domainId: 'system' });
            expect(boundHandler.response.body.schoolLocked).to.equal(true);
            expect(boundHandler.response.body.schools.map((s: any) => s._id.toHexString())).to.deep.equal([schoolId.toHexString()]);

            await boundHandler.post({ domainId: 'system' }, 'lookup', identity.studentIdInput, identity.realNameInput);
            expect(boundHandler.response.body.step).to.equal(2);
            expect(boundHandler.response.body.schoolLocked).to.equal(true);
            expect(boundHandler.response.body.schools.map((s: any) => s._id.toHexString())).to.deep.equal([schoolId.toHexString()]);

            // Submitting a spoofed schoolId must fail closed without creating a request.
            await rejects(
                boundHandler.post(
                    { domainId: 'system' },
                    'submit',
                    identity.studentIdInput,
                    identity.realNameInput,
                    tempUid,
                    secondSchoolId,
                ),
                framework.ValidationError,
            );
            expect(await requests.countDocuments({ userId: realUid })).to.equal(0);

            // Submitting the locked school succeeds.
            await boundHandler.post(
                { domainId: 'system' },
                'submit',
                identity.studentIdInput,
                identity.realNameInput,
                tempUid,
                schoolId,
            );
            expect(await requests.countDocuments({ userId: realUid, schoolId })).to.equal(1);

            // Unbound user (even with legacy parentSchoolId set) sees all domain schools unlocked.
            const unboundHandler = new ClaimHandlerClass();
            unboundHandler.user = { _id: 5555, parentSchoolId: [secondSchoolId] };
            await unboundHandler.get({ domainId: 'system' });
            expect(unboundHandler.response.body.schoolLocked).to.equal(false);
            expect(unboundHandler.response.body.schools.map((s: any) => s._id.toHexString())).to.have.members([
                schoolId.toHexString(),
                secondSchoolId.toHexString(),
            ]);
        } finally {
            await schools.deleteOne({ _id: secondSchoolId });
        }
    });

    it('uses the tempStudentLookup partial index on user collection for claim candidate lookup', async () => {
        await users.createIndex(
            { tempStudentIdInput: 1, tempRealNameInput: 1 },
            { name: 'tempStudentLookup', partialFilterExpression: { isTemporary: true } },
        );
        const explain = await users
            .find({
                isTemporary: true,
                tempStudentIdInput: identity.studentIdInput,
                tempRealNameInput: identity.realNameInput,
                claimedBy: null,
                pendingClaimUid: null,
            })
            .explain('queryPlanner');
        const stages: Array<{ stage: string; indexName?: string }> = [];
        const visit = (node: any) => {
            if (!node || typeof node !== 'object') return;
            if (typeof node.stage === 'string') stages.push({ stage: node.stage, indexName: node.indexName });
            if (node.inputStage) visit(node.inputStage);
            if (Array.isArray(node.inputStages)) node.inputStages.forEach(visit);
        };
        visit((explain as any)?.queryPlanner?.winningPlan);
        expect(stages.some((s) => s.stage === 'IXSCAN' && s.indexName === 'tempStudentLookup')).to.equal(true);
        expect(stages.some((s) => s.stage === 'COLLSCAN')).to.equal(false);
    });
});
