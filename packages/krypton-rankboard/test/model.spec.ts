import { createRequire } from 'node:module';
import { expect } from 'chai';
import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Award } from '../src/types';

const framework = require('../../../framework/framework');
const Module = require('module');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

const systemStudentId = new ObjectId();
const outerStudentId = new ObjectId();
const missingStudentId = new ObjectId();
const studentQueries: any[] = [];
const personReads: any[] = [];
const personInserts: any[] = [];

const students = [
    { _id: systemStudentId, domainId: 'system', studentId: '20230001' },
    { _id: outerStudentId, domainId: 'owned-course', studentId: '20239999' },
];

const studentsColl = {
    find() {
        return { toArray: async () => students };
    },
    async findOne(filter: any) {
        studentQueries.push(filter);
        return (
            students.find(
                (student) => String(student._id) === String(filter._id) && (filter.domainId === undefined || student.domainId === filter.domainId),
            ) || null
        );
    },
};

const peopleColl = {
    async findOne(filter: any) {
        personReads.push(filter);
        return null;
    },
    async insertOne(doc: any) {
        personInserts.push(doc);
        return { insertedId: doc._id };
    },
};

const dbStub = {
    awardTypesColl: { find: () => ({ sort: () => ({ toArray: async () => [{ key: 'ladder_gold' }] }) }) },
    importBatchesColl: {
        findOne: async () => null,
        insertOne: async () => undefined,
        deleteOne: async () => ({ deletedCount: 1 }),
    },
    peopleColl,
    async seedAwardTypesIfEmpty() {
        return undefined;
    },
    async getConfig() {
        return { baseScore: 100, decayFactor: 0.5 };
    },
    async setConfig() {
        return undefined;
    },
};

const hydroojStub = {
    ...framework,
    ObjectId,
    UserModel: {},
    db: {
        collection(name: string) {
            if (name === 'userbind.students') return studentsColl;
            return {};
        },
    },
};

const modelPath = require.resolve('../src/model.ts');
const dbPath = require.resolve('../src/db.ts');
const previousDbCache = require.cache[dbPath];
const originalLoad = Module._load;
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: dbStub,
} as NodeModule;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj') return hydroojStub;
    return originalLoad.call(this, request, parent, isMain);
};

let createPerson: (input: { studentDocId: any; createdBy: number }) => Promise<any>;
let listAwardTypes: typeof import('../src/model').listAwardTypes;
let applyGpltStoreScores: typeof import('../src/model').applyGpltStoreScores;
let importAwardsBatch: typeof import('../src/model').importAwardsBatch;
try {
    ({ createPerson, listAwardTypes, applyGpltStoreScores, importAwardsBatch } = require(modelPath));
} finally {
    Module._load = originalLoad;
    if (previousDbCache) require.cache[dbPath] = previousDbCache;
    else delete require.cache[dbPath];
}

beforeEach(() => {
    studentQueries.length = 0;
    personReads.length = 0;
    personInserts.length = 0;
});

async function captureFailure(studentDocId: any) {
    try {
        await createPerson({ studentDocId, createdBy: 42 });
        return null;
    } catch (error) {
        return error as any;
    }
}

describe('GPLT display scores', () => {
    const original = global.Hydro;
    const person = (studentDocId: typeof systemStudentId, ...awards: Award[]) => ({
        _id: new ObjectId(), studentDocId, awards, createdBy: 2, createdAt: new Date(), updatedAt: new Date(),
    });

    afterEach(() => {
        global.Hydro = original;
    });

    it('only requests students with missing scores and matches every eligible award by year', async (t) => {
        const listGpltScores = t.mock.fn(async () => [
            { studentDocId: systemStudentId, year: 2024, score: 90 },
            { studentDocId: systemStudentId, year: 2025, score: 0 },
        ]);
        Object.assign(global, { Hydro: { model: { tasks: { listGpltScores } } } });
        const fixed = person(missingStudentId, { type: 'ladder_gold', gpltYear: 2024, score: 0 }, { type: 'pat' }, { type: 'ladder_team' });
        const target = person(systemStudentId,
            { type: 'ladder_gold', contest: '第9届' },
            { type: 'ladder_team', contest: '2024年天梯赛' },
            { type: 'ladder_gold', gpltYear: 2025, contest: '第9届' },
            { type: 'ladder_gold', gpltYear: 2024, score: 88 },
        );
        await applyGpltStoreScores([fixed, target]);
        expect(listGpltScores.mock.calls.map((call) => call.arguments)).to.deep.equal([
            ['system', { studentDocIds: [systemStudentId], level: 'national' }],
        ]);
        expect(target.awards.map((a) => a.score)).to.deep.equal([90, 90, 0, 88]);
        expect(fixed.awards.map((a) => a.score)).to.deep.equal([0, undefined, undefined]);
        await applyGpltStoreScores([fixed, target]);
        expect(listGpltScores.mock.callCount()).to.equal(1);
    });

    it('allows a missing tasks plugin but propagates a score store failure', async () => {
        const people = [person(systemStudentId, { type: 'ladder_gold', gpltYear: 2024 })];
        const failure = new Error('score store failed');
        Object.assign(global, { Hydro: { model: {} } });
        await applyGpltStoreScores(people);
        Object.assign(global.Hydro.model, { tasks: { listGpltScores: async () => { throw failure; } } });
        await assert.rejects(applyGpltStoreScores(people), failure);
    });
});

describe('rankboard batch reservations', () => {
    const rows = [{ studentId: '20230001', type: 'ladder_gold' }];
    it('does not reserve the TSV hash when the award catalogue is unavailable and never seeds on read (F35)', async (t) => {
        const seedSpy = t.mock.method(dbStub, 'seedAwardTypesIfEmpty');
        await listAwardTypes();
        expect(seedSpy.mock.callCount()).to.equal(0);

        const failure = new Error('award types missing');
        t.mock.method(dbStub.awardTypesColl, 'find', () => { throw failure; });
        const insert = t.mock.method(dbStub.importBatchesColl, 'insertOne');
        await assert.rejects(importAwardsBatch(rows, 42), failure);
        expect(insert.mock.callCount()).to.equal(0);
    });

    it('reports both the failed import and a failed release of its empty batch', async (t) => {
        const read = new Error('student read failed');
        const cleanup = new Error('release failed');
        t.mock.method(studentsColl, 'find', () => { throw read; });
        t.mock.method(dbStub.importBatchesColl, 'deleteOne', async () => { throw cleanup; });
        await assert.rejects(importAwardsBatch(rows, 42), (error) => {
            expect(error).to.be.instanceOf(AggregateError);
            expect((error as AggregateError).errors).to.deep.equal([read, cleanup]);
            return true;
        });
    });
});

describe('rankboard person system-domain invariant', () => {
    it('rejects outer-domain and missing student ids identically before touching people', async () => {
        const outerError = await captureFailure(outerStudentId);
        const missingError = await captureFailure(missingStudentId);

        expect(outerError?.name).to.equal('NotFoundError');
        expect(missingError?.name).to.equal('NotFoundError');
        expect(outerError?.code).to.equal(missingError?.code);
        expect(personReads).to.have.lengthOf(0);
        expect(personInserts).to.have.lengthOf(0);
        expect(studentQueries).to.deep.equal([
            { _id: outerStudentId, domainId: 'system' },
            { _id: missingStudentId, domainId: 'system' },
        ]);
    });

    it('creates a person only after resolving the student in the system domain', async () => {
        const person = await createPerson({ studentDocId: systemStudentId, createdBy: 42 });

        expect(studentQueries).to.deep.equal([{ _id: systemStudentId, domainId: 'system' }]);
        expect(personReads).to.deep.equal([{ studentDocId: systemStudentId }]);
        expect(personInserts).to.have.lengthOf(1);
        expect(String(person.studentDocId)).to.equal(String(systemStudentId));
    });
});
