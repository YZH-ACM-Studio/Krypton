import { expect } from 'chai';
import { PERM, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const domainId = 'system';
const schoolA = new ObjectId('66d100000000000000000001');
const schoolB = new ObjectId('66d100000000000000000002');
const groupA1 = new ObjectId('66d100000000000000000011');
const groupA2 = new ObjectId('66d100000000000000000012');
const groupB1 = new ObjectId('66d100000000000000000013');
const courseA = new ObjectId('66d200000000000000000001');
const courseB = new ObjectId('66d200000000000000000002');
const contestA = new ObjectId('66d300000000000000000001');
const contestB = new ObjectId('66d300000000000000000002');

type AnyDoc = Record<string, unknown>;

function sameVal(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isPlain(val: unknown): val is Record<string, unknown> {
    return !!val && typeof val === 'object' && !(val instanceof ObjectId) && !(val instanceof Date) && !Array.isArray(val);
}

function matchesFilter(doc: AnyDoc, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') {
            return (expected as Record<string, unknown>[]).some((branch) => matchesFilter(doc, branch));
        }
        const actual = key.includes('.')
            ? key.split('.').reduce<unknown>((cur, seg) => (cur && typeof cur === 'object' ? (cur as AnyDoc)[seg] : undefined), doc)
            : doc[key];
        if (isPlain(expected)) {
            if ('$ne' in expected) {
                return !sameVal(actual, expected.$ne);
            }
            if ('$in' in expected) {
                const list = expected.$in as unknown[];
                if (Array.isArray(actual)) return actual.some((item) => list.some((want) => sameVal(item, want)));
                return list.some((want) => sameVal(actual, want));
            }
            if ('$gt' in expected) {
                return actual != null && (actual as Date | number) > (expected.$gt as Date | number);
            }
        }
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => sameVal(item, expected));
        return sameVal(actual, expected);
    });
}

function applyProjection(doc: AnyDoc, projection?: Record<string, number>): AnyDoc {
    if (!projection) return { ...doc };
    const out: AnyDoc = {};
    for (const [key, include] of Object.entries(projection)) {
        if (include && key in doc) out[key] = doc[key];
    }
    if (projection._id !== 0 && '_id' in doc) out._id = doc._id;
    return out;
}

describe('PERF-343: collect pushdown queries, shared submissions, and exam gate course cache', () => {
    const reqDocs: AnyDoc[] = [];
    const subDocs: AnyDoc[] = [];
    const fileDocs: AnyDoc[] = [];
    const mockCourses: AnyDoc[] = [];
    const mockSchools: AnyDoc[] = [{ _id: schoolA, name: '学校甲' }];
    const mockGroups: AnyDoc[] = [{ _id: groupA1, schoolId: schoolA, name: '一班' }];
    const signDownloadCalls: Array<{ path: string; name: string }> = [];
    const reqFindCalls: Array<{ filter: Record<string, unknown>; options?: { projection?: Record<string, number> } }> = [];
    const subFindCalls: Array<{ filter: Record<string, unknown>; options?: { projection?: Record<string, number> } }> = [];
    let currentStudent: { _id?: ObjectId; boundUserId: number; schoolId: ObjectId; groupIds: ObjectId[]; studentId?: string; realName?: string } | null = null;
    const studentByUid = new Map<number, { _id?: ObjectId; boundUserId: number | null; schoolId: ObjectId; groupIds: ObjectId[]; studentId?: string; realName?: string } | null>();

    const trainingGetCalls: Array<{ domainId: string; courseId: string }> = [];
    const completionCalls: Array<{ domainId: string; contestId: string; uid: number }> = [];
    let failTrainingGetOnce = false;
    let trainingGetDelayMs = 0;

    const requestsColl = {
        find(filter: Record<string, unknown>, options?: { projection?: Record<string, number> }) {
            reqFindCalls.push({ filter, options });
            let found = reqDocs
                .filter((doc) => matchesFilter(doc, filter))
                .map((doc) => applyProjection(doc, options?.projection));
            const cursor = {
                sort(spec: Record<string, number>) {
                    const entries = Object.entries(spec);
                    found = [...found].sort((a, b) => {
                        for (const [k, dir] of entries) {
                            const av = a[k];
                            const bv = b[k];
                            const cmp = av instanceof Date && bv instanceof Date
                                ? av.getTime() - bv.getTime()
                                : String(av).localeCompare(String(bv));
                            if (cmp !== 0) return dir < 0 ? -cmp : cmp;
                        }
                        return 0;
                    });
                    return cursor;
                },
                async toArray() {
                    return found;
                },
            };
            return cursor;
        },
        async findOne(filter: Record<string, unknown>) {
            return reqDocs.find((doc) => matchesFilter(doc, filter)) ?? null;
        },
        async insertOne(doc: AnyDoc) {
            reqDocs.push(doc);
            return { insertedId: doc._id };
        },
    };

    const submissionsColl = {
        find(filter: Record<string, unknown>, options?: { projection?: Record<string, number> }) {
            subFindCalls.push({ filter, options });
            const found = subDocs
                .filter((doc) => matchesFilter(doc, filter))
                .map((doc) => applyProjection(doc, options?.projection));
            return {
                async toArray() {
                    return found;
                },
            };
        },
        async findOne(filter: Record<string, unknown>) {
            return subDocs.find((doc) => matchesFilter(doc, filter)) ?? null;
        },
    };

    const filesColl = {
        find() {
            return { sort: () => ({ toArray: async () => [] }) };
        },
        async findOne(filter: Record<string, unknown> = {}) {
            return fileDocs.find((doc) => matchesFilter(doc, filter)) ?? null;
        },
    };

    const prevHydro = (globalThis as any).Hydro;
    const originalLoad = Module._load;

    const modelPath = require.resolve('../src/model.ts');
    const handlerPath = require.resolve('../src/handler.ts');
    const examGatePath = require.resolve('../src/course-exam-complete.ts');
    const authPath = require.resolve('../src/auth.ts');
    const errorsPath = require.resolve('../src/errors.ts');

    const routes = new Map<string, new () => any>();

    class BaseHandler {
        domain = { _id: domainId };
        session = {};
        user = {
            _id: 101,
            hasPerm: () => false,
            hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
        };

        request = { body: {} as Record<string, unknown> };
        response: {
            template?: string;
            body?: any;
            redirect?: string;
            headers?: Record<string, string>;
            addHeader: (name: string, value: string) => void;
        } = {
            addHeader: (name: string, value: string) => {
                this.response.headers ||= {};
                this.response.headers[name] = value;
            },
        };

        checkPriv() {}

        checkPerm() {}

        back() {}

        url(name: string, args: Record<string, unknown> = {}) {
            return `/${name}/${String(args.tid ?? args.id ?? '')}`;
        }
    }

    const hydroojStub = {
        ...framework,
        Handler: BaseHandler,
        ObjectId,
        PERM,
        PRIV,
        Types: { ObjectId: 'oid', Int: 'int', String: 'str' },
        param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
        nanoid: () => 'id123456',
        parseGroupIdList: (_f: string, raw: unknown) =>
            Array.isArray(raw) ? raw.map((id) => new ObjectId(String(id))) : [],
        assertGroupsAttachable: async () => undefined,
        describeGroupRefs: async () => [],
        listAttachableGroups: async () => [],
        studentDirectory: () => ({ listUserGroups: async () => mockGroups }),
        StorageModel: {
            async signDownloadLink(path: string, name: string) {
                signDownloadCalls.push({ path, name });
                return `/signed/${name}`;
            },
        },
        MessageModel: { FLAG_UNREAD: 1, send: async () => undefined },
        OplogModel: { log: async () => undefined },
        UserModel: {},
        TrainingNotFoundError: class TrainingNotFoundError extends Error {
            name = 'TrainingNotFoundError';
        },
        TrainingModel: {
            async get(targetDomain: string, id: ObjectId) {
                trainingGetCalls.push({ domainId: targetDomain, courseId: id.toHexString() });
                if (trainingGetDelayMs > 0) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, trainingGetDelayMs);
                    });
                }
                if (failTrainingGetOnce) {
                    failTrainingGetOnce = false;
                    throw new Error('transient db timeout');
                }
                const found = mockCourses.find((course) => sameVal(course.docId ?? course._id, id));
                if (found) return found;
                if (id.equals(courseA)) return { kind: 'course', courseExam: { contestId: contestA } };
                if (id.equals(courseB)) return { kind: 'course', courseExam: { contestId: contestB } };
                throw Object.assign(new Error('not found'), { name: 'TrainingNotFoundError' });
            },
            getMulti(_targetDomain: string, filter: Record<string, unknown> = {}) {
                const list = mockCourses.filter((doc) => matchesFilter(doc, filter));
                return { limit: (n: number) => ({ toArray: async () => list.slice(0, n) }) };
            },
        },
        tryReadStoredCourseExam: (raw: unknown) => {
            if (raw && typeof raw === 'object' && 'contestId' in raw) return raw as { contestId: ObjectId };
            return null;
        },
        resolveCourseExamCompletion: async (input: { domainId: string; contestId: ObjectId; uid: number }) => {
            completionCalls.push({
                domainId: input.domainId,
                contestId: input.contestId.toHexString(),
                uid: input.uid,
            });
            return { complete: false, lockKind: 'open' };
        },
    };

    let model: typeof import('../src/model');
    let handlerMod: typeof import('../src/handler');
    let examGateMod: typeof import('../src/course-exam-complete');

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojStub;
        if (request === '@hydrooj/krypton-vigilguard') {
            return {
                clientSessionKeyFromSession: () => '',
                currentClientSession: async () => null,
            };
        }
        if (
            (parent?.filename === modelPath || parent?.filename === handlerPath)
            && request === './db'
        ) {
            return { requestsColl, submissionsColl, filesColl };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        for (const key of [modelPath, handlerPath, examGatePath, authPath, errorsPath]) {
            delete require.cache[key];
        }
        model = require(modelPath);
        examGateMod = require(examGatePath);
        handlerMod = require(handlerPath);
        handlerMod.applyHandlers({
            Route(name: string, _path: string, Cls: new () => any) {
                routes.set(name, Cls);
            },
        } as any);
    } finally {
        Module._load = originalLoad;
    }

    after(() => {
        if (prevHydro === undefined) delete (globalThis as any).Hydro;
        else (globalThis as any).Hydro = prevHydro;
        for (const key of [modelPath, handlerPath, examGatePath, authPath, errorsPath]) {
            delete require.cache[key];
        }
    });

    beforeEach(() => {
        reqDocs.length = 0;
        subDocs.length = 0;
        fileDocs.length = 0;
        mockCourses.length = 0;
        signDownloadCalls.length = 0;
        reqFindCalls.length = 0;
        subFindCalls.length = 0;
        trainingGetCalls.length = 0;
        completionCalls.length = 0;
        failTrainingGetOnce = false;
        trainingGetDelayMs = 0;
        studentByUid.clear();
        currentStudent = { boundUserId: 101, schoolId: schoolA, groupIds: [groupA1] };
        (globalThis as any).Hydro = {
            model: {
                userbind: {
                    findStudentByUserId: async (_domain: string, uid: number) =>
                        studentByUid.size ? (studentByUid.get(uid) ?? null) : currentStudent,
                    findBoundStudentsByGroupIds: async () => [],
                    listSchools: async () => mockSchools,
                    listUserGroups: async () => mockGroups,
                    getUserGroup: async (_domain: string, id: ObjectId) => mockGroups.find((g) => sameVal(g._id, id)) ?? null,
                },
            },
        };
    });

    function makeRequest(overrides: Partial<AnyDoc> = {}): AnyDoc {
        return {
            _id: new ObjectId(),
            domainId,
            kind: 'files',
            title: '实验报告',
            description: 'large description payload',
            dueAt: new Date(Date.now() + 86_400_000),
            status: 'published',
            schoolId: schoolA,
            groupIds: [groupA1],
            slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            courseRef: null,
            requireCourseExamComplete: false,
            ...overrides,
        };
    }

    it('pushes down audience predicate and safe projection in listPendingForUser', async () => {
        const matchOpen = makeRequest({ title: '应交' });
        const otherGroup = makeRequest({ title: '他班', groupIds: [groupA2] });
        const otherSchool = makeRequest({ title: '他校', schoolId: schoolB, groupIds: [groupB1] });
        reqDocs.push(matchOpen, otherGroup, otherSchool);

        const pending = await model.listPendingForUser(domainId, 101);
        expect(pending.map((r) => String(r._id))).to.deep.equal([String(matchOpen._id)]);
        expect(reqFindCalls).to.have.length(1);
        expect(reqFindCalls[0].filter.domainId).to.equal(domainId);
        expect(reqFindCalls[0].filter.status).to.equal('published');
        expect(reqFindCalls[0].filter.schoolId).to.deep.equal(schoolA);
        expect(reqFindCalls[0].filter.groupIds).to.deep.equal({ $in: [groupA1] });
        expect(reqFindCalls[0].options?.projection).to.deep.equal({
            _id: 1,
            kind: 1,
            title: 1,
            dueAt: 1,
            status: 1,
            schoolId: 1,
            groupIds: 1,
        });
        expect((pending[0] as unknown as AnyDoc).description).to.equal(undefined);
        expect(subFindCalls).to.have.length(1);
        expect(subFindCalls[0].filter.status).to.equal('submitted');
    });

    it('skips querying collect.requests when student has no groups or is unbound', async () => {
        reqDocs.push(makeRequest());
        currentStudent = { boundUserId: 101, schoolId: schoolA, groupIds: [] };
        expect(await model.listPendingForUser(domainId, 101)).to.deep.equal([]);
        expect(reqFindCalls).to.have.length(0);

        currentStudent = null;
        expect(await model.listRequestsForStudent(domainId, 101)).to.deep.equal([]);
        expect(reqFindCalls).to.have.length(0);
    });

    it('pushes $or of submitted IDs and audience into listRequestsForStudent and queries submissions only once in CollectListHandler.get', async () => {
        const leftButSubmitted = makeRequest({ title: '退班已交', schoolId: schoolB, groupIds: [groupB1], status: 'closed' });
        const currentAudience = makeRequest({ title: '本班未交', schoolId: schoolA, groupIds: [groupA1] });
        const unrelated = makeRequest({ title: '无关', schoolId: schoolB, groupIds: [groupB1] });
        reqDocs.push(leftButSubmitted, currentAudience, unrelated);
        subDocs.push({
            _id: new ObjectId(),
            domainId,
            requestId: leftButSubmitted._id,
            uid: 101,
            status: 'submitted',
            currentFiles: [{ slotId: 's1', fileId: 'f1', originalName: 'a.pdf', size: 10, sha256: 'x', ext: 'pdf' }],
        });

        const ListHandler = routes.get('collect_main')!;
        const handler = new ListHandler();
        await handler.get();

        expect(subFindCalls).to.have.length(1);
        expect(reqFindCalls).to.have.length(1);
        expect(reqFindCalls[0].filter.$or).to.deep.equal([
            { _id: { $in: [leftButSubmitted._id] } },
            { schoolId: schoolA, groupIds: { $in: [groupA1] } },
        ]);
        expect(handler.response.body.requests.map((r: any) => r.title)).to.deep.equal(['退班已交', '本班未交']);
        expect(handler.response.body.requests[0].submitted).to.equal(true);
        expect(handler.response.body.requests[1].submitted).to.equal(false);
    });

    it('keeps reopened signing pending/unsubmitted and resolves signing completion via studentRecordId after UID rebind', async () => {
        const studentRecord1 = new ObjectId('66d700000000000000000001');
        const studentRecord2 = new ObjectId('66d700000000000000000002');
        const reopenedSign = makeRequest({ kind: 'signing', title: '重签文档', slots: [] });
        const reboundSigned = makeRequest({ kind: 'signing', title: '换绑已签文档', slots: [] });
        reqDocs.push(reopenedSign, reboundSigned);

        // (a) Student 101 signed under studentRecord1, then admin reopened signing (status remains 'submitted', generation > signedGeneration)
        subDocs.push({
            _id: new ObjectId(),
            domainId,
            kind: 'signing',
            requestId: reopenedSign._id,
            uid: 101,
            studentRecordId: studentRecord1,
            status: 'submitted',
            currentFiles: [{ slotId: '__signing__', fileId: 'f-sign-1', originalName: 's1.pdf', size: 100, sha256: 'x', ext: 'pdf' }],
            signing: { generation: 1, signedGeneration: 0, acceptedFileIds: ['f-sign-1'] },
        });
        // (b) Student record 2 signed under old UID 100, then rebound to UID 101
        subDocs.push({
            _id: new ObjectId(),
            domainId,
            kind: 'signing',
            requestId: reboundSigned._id,
            uid: 100,
            studentRecordId: studentRecord2,
            status: 'submitted',
            currentFiles: [{ slotId: '__signing__', fileId: 'f-sign-2', originalName: 's2.pdf', size: 100, sha256: 'y', ext: 'pdf' }],
            signing: { generation: 0, signedGeneration: 0, acceptedFileIds: ['f-sign-2'] },
        });

        studentByUid.set(101, { _id: studentRecord1, boundUserId: 101, schoolId: schoolA, groupIds: [groupA1] });
        const pending1 = await model.listPendingForUser(domainId, 101);
        // Reopened signing is pending again; reboundSigned belongs to studentRecord2 (not studentRecord1 yet)
        expect(pending1.map((r) => String(r._id))).to.deep.equal([String(reopenedSign._id), String(reboundSigned._id)]);
        expect(subFindCalls).to.have.length(1);

        const ListHandler = routes.get('collect_main')!;
        const listH1 = new ListHandler();
        await listH1.get();
        expect(subFindCalls).to.have.length(2);
        const byTitle1 = new Map(listH1.response.body.requests.map((r: any) => [r.title, r.submitted]));
        expect(byTitle1.get('重签文档')).to.equal(false);

        // Now UID 101 is bound to studentRecord2 (the record signed under old UID 100), and only reboundSigned exists for it
        reqDocs.length = 0;
        reqDocs.push(reboundSigned);
        subFindCalls.length = 0;
        studentByUid.set(101, { _id: studentRecord2, boundUserId: 101, schoolId: schoolA, groupIds: [groupA1] });
        const pending2 = await model.listPendingForUser(domainId, 101);
        expect(pending2).to.deep.equal([]);
        expect(subFindCalls).to.have.length(1);

        const listH2 = new ListHandler();
        await listH2.get();
        expect(listH2.response.body.requests).to.have.length(1);
        expect(listH2.response.body.requests[0].submitted).to.equal(true);
    });

    it('hides unmanaged courses from AdminCollectEditHandler catalog/prefill and rejects unmanaged postCreate/postUpdate', async () => {
        const ownCourseId = new ObjectId('66d800000000000000000001');
        const hiddenOtherCourseId = new ObjectId('66d800000000000000000002');
        mockCourses.push(
            {
                _id: ownCourseId,
                docId: ownCourseId,
                kind: 'course',
                owner: 10,
                title: '本人课程',
                dag: [{ _id: 1, title: '本人章' }],
            },
            {
                _id: hiddenOtherCourseId,
                docId: hiddenOtherCourseId,
                kind: 'course',
                owner: 11,
                courseHidden: true,
                courseGroupIds: [groupA1],
                courseExam: { contestId: contestB },
                title: '他人隐藏课程',
                dag: [{ _id: 2, title: '他人章' }],
            },
        );
        const EditHandler = routes.get('admin_collect_edit')!;
        const teacherBHandler = new EditHandler();
        teacherBHandler.user = {
            _id: 10,
            hasPerm: (p: bigint) => p === PERM.PERM_CREATE_COLLECT,
            hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
        };
        await teacherBHandler.get(domainId, undefined, hiddenOtherCourseId, 2);
        expect(teacherBHandler.response.body.courses.map((c: any) => c.title)).to.deep.equal(['本人课程']);
        expect(teacherBHandler.response.body.prefillGroupIds).to.deep.equal([]);
        expect(teacherBHandler.response.body.prefillSchoolId).to.equal('');

        teacherBHandler.request.body = {
            title: '越权绑定收集',
            dueAt: new Date(Date.now() + 86_400_000).toISOString(),
            schoolId: String(schoolA),
            groupIds: [],
            slots: JSON.stringify([{ title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }]),
            maxFileBytes: 1024,
            maxTotalBytes: 2048,
            maxFiles: 1,
            courseId: String(hiddenOtherCourseId),
            chapterId: 2,
            requireCourseExamComplete: true,
        };
        let rejected: unknown = null;
        try {
            await teacherBHandler.postCreate(domainId);
        } catch (err) {
            rejected = err;
        }
        expect(rejected).to.have.property('name', 'CollectForbiddenError');
    });

    it('uses file.uid rather than caller this.user._id when formatting assignedName in CollectFileDownloadHandler.get', async () => {
        const req = makeRequest({
            ownerUid: 10,
            collaboratorUids: [20],
            fileNameTemplate: '{studentId}_{realName}_{originalName}',
        });
        reqDocs.push(req);
        subDocs.push({
            _id: new ObjectId(),
            domainId,
            requestId: req._id,
            uid: 101,
            status: 'submitted',
            currentFiles: [{ slotId: 's1', fileId: 'file-101', originalName: 'lab.pdf', size: 12, sha256: 'abc', ext: 'pdf' }],
        });
        fileDocs.push({
            _id: new ObjectId(),
            domainId,
            requestId: req._id,
            uid: 101,
            slotId: 's1',
            fileId: 'file-101',
            originalName: 'lab.pdf',
            ext: 'pdf',
            current: true,
            storagePath: 'collect/system/req/101/file-101.pdf',
            size: 12,
        });
        studentByUid.set(101, { boundUserId: 101, schoolId: schoolA, groupIds: [groupA1], studentId: '2026001', realName: '张三' });
        studentByUid.set(20, { boundUserId: 20, schoolId: schoolA, groupIds: [groupA1], studentId: 'TA20', realName: '助教' });

        const DownloadHandler = routes.get('collect_file')!;
        const taHandler = new DownloadHandler();
        taHandler.user = {
            _id: 20,
            hasPerm: (p: bigint) => p === PERM.PERM_CREATE_COLLECT,
            hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
        };
        await taHandler.get(domainId, req._id, 'file-101');
        expect(signDownloadCalls).to.deep.equal([
            {
                path: 'collect/system/req/101/file-101.pdf',
                name: '2026001_张三_lab.pdf',
            },
        ]);
    });

    it('deduplicates concurrent in-flight TrainingModel.get calls per (domainId, courseId) in CollectExamGateCache', async () => {
        trainingGetDelayMs = 15;
        const cache: import('../src/course-exam-complete').CollectExamGateCache = {
            completedByContest: new Map(),
        };
        const requests = Array.from({ length: 5 }, () => makeRequest({
            courseRef: { courseId: courseA },
            requireCourseExamComplete: true,
        }));
        const results = await Promise.all(
            requests.map((req) => examGateMod.resolveCollectExamGate(domainId, 101, req as any, cache)),
        );
        expect(results).to.have.length(5);
        expect(results.every((r) => r.required && r.locked)).to.equal(true);
        expect(trainingGetCalls).to.deep.equal([{ domainId, courseId: courseA.toHexString() }]);
        expect(completionCalls).to.deep.equal([{ domainId, contestId: contestA.toHexString(), uid: 101 }]);

        // Different domain or different course must not collide in the cache.
        await examGateMod.resolveCollectExamGate(
            domainId,
            101,
            makeRequest({ courseRef: { courseId: courseB }, requireCourseExamComplete: true }) as any,
            cache,
        );
        await examGateMod.resolveCollectExamGate(
            'other-domain',
            101,
            makeRequest({ courseRef: { courseId: courseA }, requireCourseExamComplete: true }) as any,
            cache,
        );
        expect(trainingGetCalls).to.deep.equal([
            { domainId, courseId: courseA.toHexString() },
            { domainId, courseId: courseB.toHexString() },
            { domainId: 'other-domain', courseId: courseA.toHexString() },
        ]);

        // Rejected TrainingModel.get clears cache entry so a subsequent call retries.
        const retryCache: import('../src/course-exam-complete').CollectExamGateCache = { completedByContest: new Map() };
        failTrainingGetOnce = true;
        let err: unknown = null;
        try {
            await examGateMod.resolveCollectExamGate(domainId, 101, requests[0] as any, retryCache);
        } catch (e) {
            err = e;
        }
        expect(err).to.be.instanceOf(Error);
        const recovered = await examGateMod.resolveCollectExamGate(domainId, 101, requests[0] as any, retryCache);
        expect(recovered.locked).to.equal(true);
    });

    it('forwards _udoc.parentSchoolId in actorOf without top-level parentSchoolId for listCollectEditorGroups and assertCollectGroupsAttachable (W2-F4)', async () => {
        const prevListAttachable = hydroojStub.listAttachableGroups;
        const prevAssertAttachable = hydroojStub.assertGroupsAttachable;
        const capturedActors: Array<Record<string, unknown>> = [];
        mockGroups.push({ _id: groupB1, schoolId: schoolB, name: '乙校一班' });

        const resolveActorSchools = (actor: Record<string, unknown>): ObjectId[] => {
            capturedActors.push(actor);
            const udoc = actor._udoc as Record<string, unknown> | undefined;
            if (udoc) expect(Object.hasOwn(udoc, 'hash')).to.equal(false);
            const raw = Array.isArray(actor.parentSchoolId)
                ? actor.parentSchoolId
                : udoc && Array.isArray(udoc.parentSchoolId)
                  ? udoc.parentSchoolId
                  : [];
            return raw.filter((item): item is ObjectId => item instanceof ObjectId);
        };

        hydroojStub.listAttachableGroups = async (_d: string, actor: Record<string, unknown>) => {
            const allowed = new Set(resolveActorSchools(actor).map((id) => id.toHexString()));
            return mockGroups
                .filter((g) => allowed.has((g.schoolId as ObjectId).toHexString()))
                .map((g) => ({ _id: (g._id as ObjectId).toHexString(), name: String(g.name) }));
        };
        hydroojStub.assertGroupsAttachable = async (
            _d: string,
            actor: Record<string, unknown>,
            opts: { next: readonly ObjectId[] },
        ) => {
            const allowed = new Set(resolveActorSchools(actor).map((id) => id.toHexString()));
            for (const gid of opts.next) {
                const grp = mockGroups.find((g) => sameVal(g._id, gid));
                if (!grp || !allowed.has((grp.schoolId as ObjectId).toHexString())) {
                    throw Object.assign(new Error('group outside actor school scope'), { name: 'CollectForbiddenError' });
                }
            }
        };

        try {
            const EditHandler = routes.get('admin_collect_edit')!;
            const teacherHandler = new EditHandler();
            // Match real Hydro User instance: parentSchoolId exists only on _udoc, not at top level
            teacherHandler.user = {
                _id: 10,
                hasPerm: (p: bigint) => p === PERM.PERM_CREATE_COLLECT,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                _udoc: { _id: 10, parentSchoolId: [schoolA], hash: 'secret-hash' },
            };

            await teacherHandler.get(domainId);
            expect(teacherHandler.response.body.groups.map((g: { _id: string }) => g._id)).to.deep.equal([
                groupA1.toHexString(),
            ]);

            teacherHandler.request.body = {
                title: '甲校合规收集',
                dueAt: new Date(Date.now() + 86_400_000).toISOString(),
                schoolId: String(schoolA),
                groupIds: [String(groupA1)],
                slots: JSON.stringify([{ title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }]),
                maxFileBytes: 1024,
                maxTotalBytes: 2048,
                maxFiles: 1,
                courseId: '',
            };
            await teacherHandler.postCreate(domainId);
            expect(reqDocs).to.have.length(1);
            expect((reqDocs[0].groupIds as ObjectId[]).map(String)).to.deep.equal([String(groupA1)]);

            teacherHandler.request.body = {
                ...teacherHandler.request.body,
                title: '乙校越权收集',
                schoolId: String(schoolB),
                groupIds: [String(groupB1)],
            };
            let crossSchoolErr: unknown = null;
            try {
                await teacherHandler.postCreate(domainId);
            } catch (err) {
                crossSchoolErr = err;
            }
            expect(crossSchoolErr).to.be.instanceOf(Error);
            expect(capturedActors.length).to.be.greaterThanOrEqual(2);
        } finally {
            const idx = mockGroups.findIndex((g) => sameVal(g._id, groupB1));
            if (idx >= 0) mockGroups.splice(idx, 1);
            hydroojStub.listAttachableGroups = prevListAttachable;
            hydroojStub.assertGroupsAttachable = prevAssertAttachable;
        }
    });
});

describe('PERF-344: signingProgress Set lookup and acceptedSigningFile submissionId narrowing', () => {
    const signingModelPath = require.resolve('../src/signing-model.ts');
    const errorsPath = require.resolve('../src/errors.ts');
    const authPath = require.resolve('../src/auth.ts');
    const originalLoad = Module._load;

    const submissionQueries: Record<string, unknown>[] = [];
    const student1Id = new ObjectId('66d400000000000000000001');
    const student2Id = new ObjectId('66d400000000000000000002');
    const sub1Id = new ObjectId('66d500000000000000000001');
    const sub2Id = new ObjectId('66d500000000000000000002');
    const reqId = new ObjectId('66d600000000000000000001');

    let mockFile: AnyDoc | null = null;
    let mockSubmission: AnyDoc | null = null;
    let mockSubmissionsList: AnyDoc[] = [];
    let mockFilesList: AnyDoc[] = [];
    let mockAudience: AnyDoc[] = [];

    const hydroojStub = {
        ...framework,
        ObjectId,
        PERM,
        PRIV,
        StorageModel: {
            async getMeta() {
                return { size: 1234 };
            },
        },
    };

    let signingModel: typeof import('../src/signing-model');

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojStub;
        if (parent?.filename === signingModelPath) {
            if (request === './db') {
                return {
                    requestsColl: {},
                    filesColl: {
                        findOne: async () => mockFile,
                        find: () => ({
                            sort: () => ({
                                toArray: async () => mockFilesList,
                            }),
                        }),
                    },
                    submissionsColl: {
                        findOne: async (query: Record<string, unknown>) => {
                            submissionQueries.push(query);
                            return mockSubmission;
                        },
                        find: () => ({
                            toArray: async () => mockSubmissionsList,
                        }),
                    },
                };
            }
            if (request === './model') {
                return {
                    getRequest: async () => ({
                        _id: reqId,
                        domainId,
                        kind: 'signing',
                        ownerUid: 1,
                        collaboratorUids: [],
                        schoolId: schoolA,
                        groupIds: [groupA1],
                    }),
                    resolveSigningAudience: async () => mockAudience,
                    studentMatchesAudience: () => true,
                    userbindOrThrow: async () => ({}),
                };
            }
            if (request === './signing-pdf') {
                return {
                    cleanSignature: () => '',
                    prepareSigningPdf: async () => ({}),
                    renderSignedPdf: async () => Buffer.alloc(0),
                    sha256: () => '',
                    signingFont: async () => Buffer.alloc(0),
                    validateSigningTextLayout: async () => {},
                    withSigningWorker: async (fn: () => Promise<unknown>) => fn(),
                };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    try {
        for (const key of [signingModelPath, errorsPath, authPath]) delete require.cache[key];
        signingModel = require(signingModelPath);
    } finally {
        Module._load = originalLoad;
    }

    after(() => {
        for (const key of [signingModelPath, errorsPath, authPath]) delete require.cache[key];
    });

    beforeEach(() => {
        submissionQueries.length = 0;
        mockFile = null;
        mockSubmission = null;
        mockSubmissionsList = [];
        mockFilesList = [];
        mockAudience = [];
    });

    it('computes current flags via precomputed Set in signingProgress', async () => {
        mockAudience = [
            { _id: student1Id, studentId: 'S001', realName: '甲', boundUserId: 101, groupIds: [groupA1] },
            { _id: student2Id, studentId: 'S002', realName: '乙', boundUserId: 102, groupIds: [groupA1] },
        ];
        mockSubmissionsList = [
            {
                _id: sub1Id,
                studentRecordId: student1Id,
                submittedAt: new Date('2026-10-01T00:00:00Z'),
                currentFiles: [{ fileId: 'file-1-v2' }],
                signing: { generation: 1, signedGeneration: 1, acceptedFileIds: ['file-1-v1', 'file-1-v2'] },
            },
            {
                _id: sub2Id,
                studentRecordId: student2Id,
                submittedAt: new Date('2026-10-01T01:00:00Z'),
                currentFiles: [{ fileId: 'file-2-v1' }],
                signing: { generation: 0, signedGeneration: 0, acceptedFileIds: ['file-2-v1'] },
            },
        ];
        mockFilesList = [
            {
                fileId: 'file-1-v2',
                originalName: 'S001_v2.pdf',
                version: 2,
                signing: { identity: { studentRecordId: student1Id, studentId: 'S001', realName: '甲' }, signedAt: new Date() },
            },
            {
                fileId: 'file-1-v1',
                originalName: 'S001_v1.pdf',
                version: 1,
                signing: { identity: { studentRecordId: student1Id, studentId: 'S001', realName: '甲' }, signedAt: new Date() },
            },
            {
                fileId: 'file-2-v1',
                originalName: 'S002_v1.pdf',
                version: 1,
                signing: { identity: { studentRecordId: student2Id, studentId: 'S002', realName: '乙' }, signedAt: new Date() },
            },
        ];

        const progress = await signingModel.signingProgress({
            _id: reqId,
            domainId,
            schoolId: schoolA,
            groupIds: [groupA1],
        } as any);
        const byId = new Map(progress.files.map((f) => [f.fileId, f.current]));
        expect(byId.get('file-1-v2')).to.equal(true);
        expect(byId.get('file-1-v1')).to.equal(false);
        expect(byId.get('file-2-v1')).to.equal(true);
    });

    it('narrows acceptedSigningFile submission lookup with _id: file.submissionId when present and omits when absent', async () => {
        const actor = { _id: 1, hasPerm: () => true, hasPriv: () => true };
        mockSubmission = { _id: sub1Id, signing: { acceptedFileIds: ['file-1'] } };

        mockFile = {
            fileId: 'file-1',
            submissionId: sub1Id,
            storagePath: 'collect/system/req/signing/results/file-1.pdf',
            size: 1234,
        };
        await signingModel.acceptedSigningFile(domainId, reqId, actor, 'file-1');
        expect(submissionQueries[0]).to.deep.equal({
            _id: sub1Id,
            domainId,
            requestId: reqId,
            'signing.acceptedFileIds': 'file-1',
        });

        mockFile = {
            fileId: 'file-1',
            storagePath: 'collect/system/req/signing/results/file-1.pdf',
            size: 1234,
        };
        await signingModel.acceptedSigningFile(domainId, reqId, actor, 'file-1');
        expect(submissionQueries[1]).to.deep.equal({
            domainId,
            requestId: reqId,
            'signing.acceptedFileIds': 'file-1',
        });
        expect(Object.hasOwn(submissionQueries[1], '_id')).to.equal(false);
    });
});
