import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
import { PERM, PRIV } from '@hydrooj/common';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const domainId = 'system';
const schoolA = new ObjectId('66e100000000000000000001');
const groupA1 = new ObjectId('66e100000000000000000011');

type AnyDoc = Record<string, any>;

function sameVal(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function matchesFilter(doc: AnyDoc, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        const actual = doc[key];
        if (expected && typeof expected === 'object' && '$in' in (expected as AnyDoc)) {
            return ((expected as AnyDoc).$in as unknown[]).some((item) => sameVal(actual, item));
        }
        return sameVal(actual, expected);
    });
}

describe('ARCH-076 deleteCurrentFile request-level locking', () => {
    const reqDocs: AnyDoc[] = [];
    const subDocs: AnyDoc[] = [];
    const fileDocs: AnyDoc[] = [];

    let reqUpdateHook: (() => Promise<void>) | null = null;
    let fileUpdateHook: (() => Promise<void>) | null = null;

    const requestsColl = {
        async findOne(filter: Record<string, unknown>) {
            const doc = reqDocs.find((d) => matchesFilter(d, filter));
            return doc ? { ...doc } : null;
        },
        async updateOne(filter: Record<string, unknown>, mutation: { $set?: AnyDoc }) {
            if (reqUpdateHook) {
                const hook = reqUpdateHook;
                reqUpdateHook = null;
                await hook();
            }
            const doc = reqDocs.find((d) => matchesFilter(d, filter));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            if (mutation.$set) Object.assign(doc, mutation.$set);
            return { matchedCount: 1, modifiedCount: 1 };
        },
    };

    const submissionsColl = {
        async findOne(filter: Record<string, unknown>) {
            const doc = subDocs.find((d) => matchesFilter(d, filter));
            return doc ? { ...doc, currentFiles: [...(doc.currentFiles || [])] } : null;
        },
        async updateOne(filter: Record<string, unknown>, mutation: { $set?: AnyDoc }) {
            const doc = subDocs.find((d) => matchesFilter(d, filter));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            if (mutation.$set) Object.assign(doc, mutation.$set);
            return { matchedCount: 1, modifiedCount: 1 };
        },
    };

    const filesColl = {
        find(filter: Record<string, unknown>) {
            const matched = fileDocs.filter((d) => matchesFilter(d, filter));
            return {
                sort() {
                    return {
                        async toArray() {
                            return matched.map((d) => ({ ...d }));
                        },
                    };
                },
            };
        },
        async findOne(filter: Record<string, unknown>) {
            const doc = fileDocs.find((d) => matchesFilter(d, filter));
            return doc ? { ...doc } : null;
        },
        async updateOne(filter: Record<string, unknown>, mutation: { $set?: AnyDoc }) {
            if (fileUpdateHook) {
                const hook = fileUpdateHook;
                fileUpdateHook = null;
                await hook();
            }
            const doc = fileDocs.find((d) => matchesFilter(d, filter));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            if (mutation.$set) Object.assign(doc, mutation.$set);
            return { matchedCount: 1, modifiedCount: 1 };
        },
    };

    const prevHydro = (globalThis as any).Hydro;
    const originalLoad = Module._load;
    const modelPath = require.resolve('../src/model.ts');
    const authPath = require.resolve('../src/auth.ts');
    const errorsPath = require.resolve('../src/errors.ts');
    const lockPath = require.resolve('../src/lock.ts');

    const hydroojStub = {
        ...framework,
        ObjectId,
        PERM,
        PRIV,
        nanoid: () => 'id123456',
        StorageModel: {},
        UserModel: {},
        assertGroupsAttachable: async () => undefined,
        describeGroupRefs: async () => [],
        listAttachableGroups: async () => [],
        studentDirectory: () => ({ listUserGroups: async () => [] }),
    };

    let model: typeof import('../src/model');

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojStub;
        if (parent?.filename === modelPath && request === './db') {
            return { requestsColl, submissionsColl, filesColl };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        for (const key of [modelPath, authPath, errorsPath, lockPath]) delete require.cache[key];
        model = require(modelPath);
    } finally {
        Module._load = originalLoad;
    }

    after(() => {
        if (prevHydro === undefined) delete (globalThis as any).Hydro;
        else (globalThis as any).Hydro = prevHydro;
        for (const key of [modelPath, authPath, errorsPath, lockPath]) delete require.cache[key];
    });

    beforeEach(() => {
        reqDocs.length = 0;
        subDocs.length = 0;
        fileDocs.length = 0;
        reqUpdateHook = null;
        fileUpdateHook = null;
        (globalThis as any).Hydro = {
            model: {
                userbind: {
                    findStudentByUserId: async () => ({
                        boundUserId: 101,
                        schoolId: schoolA,
                        groupIds: [groupA1],
                        studentId: '2024001',
                        realName: '张三',
                    }),
                    findBoundStudentsByGroupIds: async () => [],
                },
            },
        };
    });

    function seedRequestAndSubmission() {
        const requestId = new ObjectId();
        const submissionId = new ObjectId();
        const request: AnyDoc = {
            _id: requestId,
            domainId,
            kind: 'files',
            ownerUid: 10,
            collaboratorUids: [],
            schoolId: schoolA,
            groupIds: [groupA1],
            title: '实验一',
            description: '',
            slots: [{ id: 'slot1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            dueAt: new Date(Date.now() + 3600_000),
            status: 'published',
            revision: 2,
            maxFileBytes: 1024 * 1024,
            maxTotalBytes: 2 * 1024 * 1024,
            maxFiles: 2,
            createdAt: new Date(),
            updatedAt: new Date(),
            publishedAt: new Date(),
            closedAt: null,
            archivedAt: null,
            lastNudgeAt: null,
            lastNudgeBy: 0,
        };
        const file: AnyDoc = {
            _id: new ObjectId(),
            domainId,
            requestId,
            submissionId,
            uid: 101,
            slotId: 'slot1',
            fileId: 'file_abcdefgh1234',
            storagePath: `collect/${domainId}/${requestId}/101/file_abcdefgh1234`,
            originalName: 'report.pdf',
            size: 100,
            sha256: 'abc',
            ext: 'pdf',
            version: 1,
            current: true,
            createdAt: new Date(),
        };
        const submission: AnyDoc = {
            _id: submissionId,
            domainId,
            requestId,
            uid: 101,
            status: 'submitted',
            submittedAt: new Date(),
            currentFiles: [{
                slotId: 'slot1',
                fileId: file.fileId,
                originalName: file.originalName,
                size: file.size,
                sha256: file.sha256,
                ext: file.ext,
            }],
            createdAt: new Date(),
            updatedAt: new Date(),
        };
        reqDocs.push(request);
        fileDocs.push(file);
        subDocs.push(submission);
        return { request, file, submission };
    }

    const teacherActor = {
        _id: 10,
        hasPerm: () => true,
        hasPriv: () => true,
    };

    it('waits on withLockedRequest when closeRequest holds the request lock and rejects with CollectClosedError', async () => {
        const { request, file } = seedRequestAndSubmission();
        const enteredClose = Promise.withResolvers<void>();
        const releaseClose = Promise.withResolvers<void>();
        reqUpdateHook = async () => {
            enteredClose.resolve();
            await releaseClose.promise;
        };

        const closePromise = model.closeRequest(domainId, request._id, teacherActor, request.revision);
        await enteredClose.promise;

        let deleteSettled = false;
        const deletePromise = model
            .deleteCurrentFile(request as any, 101, file.fileId)
            .then(() => {
                deleteSettled = true;
                return null;
            })
            .catch((err) => {
                deleteSettled = true;
                return err;
            });

        await new Promise((resolve) => setImmediate(resolve));
        expect(deleteSettled, 'deleteCurrentFile must block while closeRequest holds request lock').to.equal(false);

        releaseClose.resolve();
        await closePromise;
        const err = await deletePromise;
        expect(err).to.be.instanceOf(Error);
        expect((err as Error).name).to.equal('CollectClosedError');
        expect(fileDocs[0].current).to.equal(true);
        expect(subDocs[0].status).to.equal('submitted');
        expect(subDocs[0].currentFiles).to.have.length(1);
    });

    it('holds the request lock until syncSubmissionFiles completes so concurrent closeRequest serializes after deletion', async () => {
        const { request, file } = seedRequestAndSubmission();
        const enteredDelete = Promise.withResolvers<void>();
        const releaseDelete = Promise.withResolvers<void>();
        fileUpdateHook = async () => {
            enteredDelete.resolve();
            await releaseDelete.promise;
        };

        const deletePromise = model.deleteCurrentFile(request as any, 101, file.fileId);
        await enteredDelete.promise;

        let closeFinished = false;
        const closePromise = model.closeRequest(domainId, request._id, teacherActor, request.revision).then((doc) => {
            closeFinished = true;
            return doc;
        });

        await new Promise((resolve) => setImmediate(resolve));
        expect(closeFinished, 'closeRequest must block while deleteCurrentFile holds request lock').to.equal(false);

        releaseDelete.resolve();
        const updatedSub = await deletePromise;
        const closedReq = await closePromise;

        expect(updatedSub.status).to.equal('draft');
        expect(updatedSub.submittedAt).to.equal(null);
        expect(updatedSub.currentFiles).to.deep.equal([]);
        expect(fileDocs[0].current).to.equal(false);
        expect(closedReq.status).to.equal('closed');
    });
});
