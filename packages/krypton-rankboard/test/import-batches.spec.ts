import { strict as assert } from 'node:assert';
import { after, before, beforeEach, describe, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

const framework = require('../../../framework/framework');
const Module = require('node:module');
const schoolA = new ObjectId();
const schoolB = new ObjectId();
const actor = 42;
const studentA = { _id: new ObjectId(), domainId: 'system', schoolId: schoolA, studentId: '001', realName: '甲' };
const studentB = { _id: new ObjectId(), domainId: 'system', schoolId: schoolB, studentId: '001', realName: '乙' };
const award = { studentId: '001', type: 'icpc_gold', contest: '2026' };
const rows = [award, { ...award, contest: '2025' }];

describe('rankboard award imports', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let db: typeof import('../src/db');
    let model: typeof import('../src/model');
    const originalHydro = global.Hydro;

    before(async () => {
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        const database = client.db('rankboard_imports');
        const load = Module._load;
        Module._load = function (request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return { ...framework, db: database, ObjectId, UserModel: { coll: database.collection('user') } };
            return load.call(this, request, parent, isMain);
        };
        try {
            db = require('../src/db');
            model = require('../src/model');
            const { userBindModel } = require('../../krypton-userbind/src/model');
            Object.assign(global, { Hydro: { model: { userbind: userBindModel } } });
        } finally {
            Module._load = load;
        }
        await db.ensureIndexes();
        await database.collection('userbind.students').createIndex({ domainId: 1, schoolId: 1, studentId: 1 }, { unique: true });
        await database.collection('userbind.schools').insertMany([
            { _id: schoolA, domainId: 'system', name: '甲校' },
            { _id: schoolB, domainId: 'system', name: '乙校' },
        ]);
    }, { timeout: 60000 });

    after(async () => {
        global.Hydro = originalHydro;
        await client?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        const students = client.db('rankboard_imports').collection('userbind.students');
        await Promise.all([
            db.peopleColl.deleteMany({}), db.importBatchesColl.deleteMany({}), students.deleteMany({}),
            db.configColl.deleteMany({}), db.awardTypesColl.deleteMany({}),
        ]);
        await db.seedAwardTypesIfEmpty();
        await students.insertMany([studentA, { ...studentB, _id: new ObjectId(), domainId: 'other' }]);
    });

    it('accepts one system match and blocks a repeat even if the school selector changes', async () => {
        assert.equal((await model.importAwardsBatch([award], actor)).ok, 1);
        assert.equal((await model.importAwardsBatch([award], actor, { schoolId: schoolA })).ok, 0);
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 1);
    });

    it('keeps the ranking and stored legacy fields when an old board is read and edited', async () => {
        const database = client.db('rankboard_imports');
        const config = database.collection<{ _id: string; decayFactor?: number; baseScore: number }>('rankboard.config');
        const types = database.collection('rankboard.award_types');
        assert.equal((await model.importAwardsBatch([{ ...award, liveRank: 87 }], actor)).ok, 1);
        await database.collection('userbind.students').insertOne(studentB);
        const silver = { ...award, type: 'icpc_silver', liveRank: 1 };
        assert.equal((await model.importAwardsBatch([silver], actor, { schoolId: schoolB })).ok, 1);
        assert.equal((await types.findOne({ key: award.type }))?.useRankDecay, undefined);
        await config.insertOne({ _id: 'global', baseScore: 100, decayFactor: 0.8 });
        await types.updateOne({ key: award.type }, { $set: { useRankDecay: true } });
        const board = await model.listLeaderboard();
        assert.deepEqual(board.map((row) => [row.rank, row.person.awards[0].liveRank, row.totalScore]), [[1, 87, 600], [2, 1, 400]]);
        assert.deepEqual(board[0].awardScores, [600]);
        assert.deepEqual(await model.getConfig(), { baseScore: 100 });
        assert.ok((await model.listAwardTypes()).every((type) => !('useRankDecay' in type)));

        await model.setConfig({ baseScore: 125 });
        await model.upsertAwardType({ key: award.type, name: 'ICPC-金奖', weight: 6, order: 10 });
        assert.equal((await model.listLeaderboard())[0].totalScore, 750);
        assert.equal((await config.findOne({ _id: 'global' }))?.decayFactor, 0.8);
        assert.equal((await types.findOne({ key: award.type }))?.useRankDecay, true);
    });

    it('reports an ambiguous line and uses the chosen school with or without automatic creation', async () => {
        await client.db('rankboard_imports').collection('userbind.students').insertOne(studentB);
        const conflict = await model.importAwardsBatch([{ ...award, realName: '乙' }], actor);
        assert.equal(conflict.ok, 0);
        assert.equal(conflict.errors[0].line, 1);
        assert.match(conflict.errors[0].reason, /001.*学校/);
        const mismatch = await model.importAwardsBatch([{ ...award, realName: '甲', sourceLine: 6 }], actor, { schoolId: schoolB });
        assert.equal(mismatch.errors[0].line, 6);
        assert.match(mismatch.errors[0].reason, /姓名/);
        assert.equal(await db.peopleColl.countDocuments(), 0);
        assert.equal((await model.importAwardsBatch([{ ...award, realName: '乙' }], actor, { schoolId: schoolB, createMissing: true })).ok, 1);
        assert.equal(await model.getPersonByStudent(studentA._id), null);
        assert.equal((await model.getPersonByStudent(studentB._id))?.awards.length, 1);
        assert.equal((await model.importAwardsBatch([award], actor, { schoolId: schoolA })).ok, 1);
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 1);
        assert.equal((await model.importAwardsBatch([award], actor, { schoolId: schoolB })).ok, 0);
    });

    it('creates a missing student in the chosen school even if another school has the same number', async () => {
        await assert.rejects(model.importAwardsBatch([award], actor, { createMissing: true }), { name: 'ValidationError' });
        const missing = await model.importAwardsBatch([award], actor, { schoolId: schoolB });
        assert.deepEqual(missing.notFound, ['001']);
        const result = await model.importAwardsBatch([{ ...award, realName: '乙' }], actor, { schoolId: schoolB, createMissing: true });
        assert.equal(result.createdStudents, 1);
        assert.equal(result.ok, 1);
        const student = await client.db('rankboard_imports').collection('userbind.students').findOne({ domainId: 'system', schoolId: schoolB });
        assert.equal(student?.realName, '乙');
        assert.equal((await model.getPersonByStudent(student._id))?.awards.length, 1);
        assert.equal(await model.getPersonByStudent(studentA._id), null);
    });

    it('rejects a rollback during import, allows it after completion and preserves the first rollback audit', async (t) => {
        const update = db.peopleColl.updateOne.bind(db.peopleColl);
        let count = 0;
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        t.mock.method(db.peopleColl, 'updateOne', async (...args: Parameters<typeof update>) => {
            if (++count === 2) {
                waiting.resolve();
                await resume.promise;
            }
            return update(...args);
        });
        const running = model.importAwardsBatch(rows, actor);
        try {
            await Promise.race([waiting.promise, running.then(() => assert.fail('expected two award writes'))]);
            const [batch] = await model.listImportBatches();
            assert.equal(batch.status, 'importing');
            await assert.rejects(model.rollbackImportBatch(batch._id, 55), { name: 'ValidationError' });
            assert.equal((await model.importAwardsBatch(rows, actor, { schoolId: schoolA })).ok, 0);
            assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 1);
        } finally {
            resume.resolve();
            await running;
        }
        const [batch] = await model.listImportBatches();
        assert.equal(batch.status, 'completed');
        assert.equal(batch.okCount, 2);
        assert.equal((await model.rollbackImportBatch(batch._id, 55)).pulled, 1);
        assert.equal((await model.rollbackImportBatch(batch._id, 66)).pulled, 0);
        const [rolledBack] = await model.listImportBatches();
        assert.equal(rolledBack.status, 'rolledBack');
        assert.equal(rolledBack.rolledBackBy, 55);
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 0);
        assert.equal((await model.importAwardsBatch(rows, actor)).ok, 2);
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 2);
    });

    it('rejects a concurrent rollback while the award removal is in flight', async (t) => {
        await model.importAwardsBatch([award], actor);
        const [batch] = await model.listImportBatches();
        const remove = db.peopleColl.updateMany.bind(db.peopleColl);
        t.mock.method(db.peopleColl, 'updateMany', async (...args: Parameters<typeof remove>) => {
            assert.equal((await model.listImportBatches())[0].status, 'rollingBack');
            await assert.rejects(model.rollbackImportBatch(batch._id, 66), { name: 'ValidationError' });
            return remove(...args);
        });
        assert.equal((await model.rollbackImportBatch(batch._id, 55)).pulled, 1);
        assert.equal((await model.listImportBatches())[0].rolledBackBy, 55);
    });

    it('retains the reservation when the first award is committed but the reply is lost', async (t) => {
        const update = db.peopleColl.updateOne.bind(db.peopleColl);
        t.mock.method(db.peopleColl, 'updateOne', async (...args: Parameters<typeof update>) => {
            await update(...args);
            throw new Error('write reply lost');
        });
        await assert.rejects(model.importAwardsBatch([award], actor), /write reply lost/);
        const [batch] = await model.listImportBatches();
        assert.equal(batch.status, 'interrupted');
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 1);
        assert.equal((await model.rollbackImportBatch(batch._id, 55)).pulled, 1);
    });

    it('prevents a stale person edit from restoring a rolled-back award or erasing a later import', async () => {
        await model.importAwardsBatch([award], actor);
        const [batch] = await model.listImportBatches();
        const opened = await model.getPersonByStudent(studentA._id);
        const edit = (person: typeof opened) => model.updatePerson(
            person._id, { awards: person.awards, college: '计算机学院' }, model.personEditVersion(person),
        );
        await model.rollbackImportBatch(batch._id, 55);
        await assert.rejects(edit(opened), { name: 'ValidationError' });
        const empty = await model.getPerson(opened._id);
        assert.equal(empty.awards.length, 0);
        await model.importAwardsBatch([award], actor);
        await assert.rejects(edit(empty), { name: 'ValidationError' });
        const fresh = await model.getPerson(opened._id);
        assert.equal(fresh.awards.length, 1);
        await edit(fresh);
        assert.equal((await model.getPerson(opened._id)).college, '计算机学院');
    });

    it('also detects a rollback between the person version check and the database write', async (t) => {
        await model.importAwardsBatch([award], actor);
        const [batch] = await model.listImportBatches();
        const opened = await model.getPersonByStudent(studentA._id);
        const update = db.peopleColl.updateOne.bind(db.peopleColl);
        t.mock.method(db.peopleColl, 'updateOne', async (...args: Parameters<typeof update>) => {
            await model.rollbackImportBatch(batch._id, 55);
            return update(...args);
        });
        await assert.rejects(model.updatePerson(opened._id, { awards: opened.awards }, model.personEditVersion(opened)), { name: 'ValidationError' });
        assert.equal((await model.getPerson(opened._id)).awards.length, 0);
    });

    it('leaves a partially written batch available for explicit rollback after a failed write', async (t) => {
        const update = db.peopleColl.updateOne.bind(db.peopleColl);
        let count = 0;
        t.mock.method(db.peopleColl, 'updateOne', async (...args: Parameters<typeof update>) => {
            if (++count === 2) throw new Error('interrupted');
            return update(...args);
        });
        await assert.rejects(model.importAwardsBatch(rows, actor), /interrupted/);
        const [batch] = await model.listImportBatches();
        assert.equal(batch.status, 'interrupted');
        assert.equal((await model.importAwardsBatch(rows, actor)).ok, 0);
        await model.rollbackImportBatch(batch._id, 55);
        assert.equal((await model.getPersonByStudent(studentA._id))?.awards.length, 0);
    });
});
