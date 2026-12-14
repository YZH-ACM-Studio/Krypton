import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { deriveEnrollmentYear } from '../src/student-number';

const Module = require('module');
const migratePath = require.resolve('../src/migrate-domain.ts');
const originalLoad = Module._load;

function memoryColl() {
    const docs: Array<Record<string, unknown>> = [];
    return {
        docs,
        async findOne(filter: Record<string, unknown>) {
            return docs.find((d) => Object.entries(filter).every(([k, v]) => String(d[k]) === String(v))) ?? null;
        },
        async insertOne(doc: Record<string, unknown>) {
            docs.push(doc);
            return { insertedId: doc._id };
        },
        async updateOne() {
            return { modifiedCount: 1 };
        },
        find() {
            return { toArray: async () => [...docs] };
        },
    };
}

const schoolsColl = memoryColl();
const userGroupsColl = memoryColl();
const studentsColl = memoryColl();
const bindTokensColl = memoryColl();
const stubModel: Record<string, unknown> = {};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === migratePath && request === 'hydrooj') {
        return { ObjectId };
    }
    if (parent?.filename === migratePath && request === './db') {
        return { schoolsColl, userGroupsColl, studentsColl, bindTokensColl };
    }
    if (parent?.filename === migratePath && request === './model') {
        return { deriveEnrollmentYear, userBindModel: stubModel };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let migrateMod: typeof import('../src/migrate-domain.ts');
try {
    delete require.cache[migratePath];
    migrateMod = require(migratePath);
} finally {
    Module._load = originalLoad;
}

describe('krypton-userbind migrate-domain', () => {
    it('stamps origin: "local" when inserting imported user groups', async () => {
        const oldSchoolId = new ObjectId();
        const oldGroupId = new ObjectId();
        const oldStudentId = new ObjectId();

        const report = await migrateMod.importDomain(
            'target-domain',
            {
                version: 1,
                sourceDomainId: 'source-domain',
                exportedAt: new Date().toISOString(),
                schools: [
                    {
                        _id: oldSchoolId,
                        domainId: 'source-domain',
                        name: 'CAUC',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                userGroups: [
                    {
                        _id: oldGroupId,
                        domainId: 'source-domain',
                        schoolId: oldSchoolId,
                        name: '2025 CS Class 1',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                students: [
                    {
                        _id: oldStudentId,
                        domainId: 'source-domain',
                        schoolId: oldSchoolId,
                        studentId: '202501001',
                        realName: 'Alice',
                        groupIds: [oldGroupId],
                        enrollmentYear: 2025,
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                bindTokens: [],
            },
            'error',
        );

        expect(report.schoolsInserted).to.equal(1);
        expect(report.groupsInserted).to.equal(1);
        expect(report.studentsInserted).to.equal(1);
        expect(userGroupsColl.docs).to.have.lengthOf(1);
        expect(userGroupsColl.docs[0].origin).to.equal('local');
        expect(userGroupsColl.docs[0].domainId).to.equal('target-domain');
    });
});
