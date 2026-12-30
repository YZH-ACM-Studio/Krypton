import { PORTRAIT_MAX_SOURCES, presetSettings, SET_CONFIG_SCHEMA_VERSION } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { beforeEach, describe, it } from 'node:test';
import { CoursePortraitConflictError, NotFoundError, PermissionError, TrainingNotFoundError, ValidationError } from '../src/error';
import { registerStudentDirectory, withStudentDirectory, type StudentDirectory } from '../src/service/student-directory';

const Module = require('module');

if (!global.Hydro) {
    (global as unknown as {
        Hydro: {
            version: Record<string, string>;
            model: Record<string, unknown>;
            script: Record<string, unknown>;
            module: Record<string, Record<string, unknown>>;
            ui: Record<string, unknown>;
            error: Record<string, unknown>;
            locales: Record<string, unknown>;
        };
    }).Hydro = {
        version: { node: process.version, hydrooj: 'test' },
        model: {},
        script: {},
        module: new Proxy({} as Record<string, Record<string, unknown>>, {
            get(self, key: string) {
                self[key] ||= {};
                return self[key];
            },
        }),
        ui: {},
        error: {},
        locales: {},
    };
}

const { PERM, PRIV, STATUS } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');

const DOMAIN_ID = 'system';
const TEACHER_A_UID = 21;
const TEACHER_B_UID = 44;
const GROUP_ID = new ObjectId('66b700000000000000000a01');
const OUTSIDER_GROUP_ID = new ObjectId('66b700000000000000000a02');

// In-memory mock state
const coursesStore = new Map<string, any>();
const contestsStore = new Map<string, any>();
const portraitStore = new Map<string, any>();
let recordDocs: any[] = [];
let roundDocs: any[] = [];
let answerDocs: any[] = [];
let statusDocs: any[] = [];
const problemDocs = new Map<number, any>();
let recordFindCount = 0;
let recordFindOneCount = 0;
let recordAggregateCount = 0;
let individualSourceReads = 0;
const sourceBatchSizes: number[] = [];

function docKey(domainId: string, id: ObjectId | string): string {
    const hex = id instanceof ObjectId ? id.toHexString() : String(id);
    return `${domainId}:${hex}`;
}

function makeCursor(items: any[]) {
    let list = [...items];
    const cursor = {
        sort(spec?: Record<string, 1 | -1>) {
            if (spec) {
                const entries = Object.entries(spec);
                list.sort((a, b) => {
                    for (const [k, dir] of entries) {
                        const va = a[k] instanceof Date ? a[k].getTime() : a[k];
                        const vb = b[k] instanceof Date ? b[k].getTime() : b[k];
                        if (va < vb) return dir === 1 ? -1 : 1;
                        if (va > vb) return dir;
                    }
                    return 0;
                });
            }
            return cursor;
        },
        limit(n: number) {
            list = list.slice(0, n);
            return cursor;
        },
        skip(n: number) {
            list = list.slice(n);
            return cursor;
        },
        project() {
            return cursor;
        },
        async toArray() {
            return [...list];
        },
    };
    return cursor;
}

function matchesSimpleFilter(doc: any, filter: Record<string, any> = {}): boolean {
    for (const [k, cond] of Object.entries(filter)) {
        if (k === '$or') {
            if (!Array.isArray(cond) || !cond.some((sub) => matchesSimpleFilter(doc, sub))) return false;
            continue;
        }
        const val = k.includes('.')
            ? k.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), doc)
            : doc[k];

        if (cond instanceof ObjectId) {
            if (!(val instanceof ObjectId) || !val.equals(cond)) return false;
            continue;
        }
        if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
            if ('$in' in cond) {
                const arr: any[] = cond.$in;
                const hit = arr.some((item) =>
                    item instanceof ObjectId
                        ? val instanceof ObjectId && val.equals(item)
                        : Array.isArray(val)
                          ? val.some((v) => (v instanceof ObjectId && item instanceof ObjectId ? v.equals(item) : v === item))
                          : val === item,
                );
                if (!hit) return false;
            }
            if ('$ne' in cond) {
                if (val === cond.$ne) return false;
            }
            if ('$exists' in cond) {
                const exists = val !== undefined;
                if (exists !== cond.$exists) return false;
            }
            continue;
        }
        if (Array.isArray(val)) {
            if (!val.includes(cond)) return false;
            continue;
        }
        if (val !== cond) return false;
    }
    return true;
}

function cloneBsonDoc<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as unknown as T;
    if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => cloneBsonDoc(item)) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = cloneBsonDoc(v);
    }
    return out as T;
}

const portraitCollectionStub = {
    async findOne(filter: Record<string, any>) {
        const key = docKey(filter.domainId, filter.courseId);
        const found = portraitStore.get(key) ?? null;
        if (!found) return null;
        if ('config.revision' in filter && found.config.revision !== filter['config.revision']) return null;
        return cloneBsonDoc(found);
    },
    async insertOne(doc: any) {
        const key = docKey(doc.domainId, doc.courseId);
        if (portraitStore.has(key)) {
            const err: any = new Error('E11000 duplicate key');
            err.code = 11000;
            throw err;
        }
        portraitStore.set(key, cloneBsonDoc(doc));
        return { insertedId: doc._id };
    },
    async updateOne(filter: Record<string, any>, update: Record<string, any>) {
        const key = docKey(filter.domainId, filter.courseId);
        const current = portraitStore.get(key);
        if (!current) return { matchedCount: 0, modifiedCount: 0 };
        if ('config.revision' in filter && current.config.revision !== filter['config.revision']) {
            return { matchedCount: 0, modifiedCount: 0 };
        }
        const next = cloneBsonDoc(current);
        if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
                next[k] = cloneBsonDoc(v);
            }
        }
        portraitStore.set(key, next);
        return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteMany(filter: Record<string, any>) {
        let deleted = 0;
        for (const [key, doc] of portraitStore.entries()) {
            if (filter.domainId && doc.domainId !== filter.domainId) continue;
            if (filter.courseId && !doc.courseId.equals(filter.courseId)) continue;
            portraitStore.delete(key);
            deleted++;
        }
        return { deletedCount: deleted };
    },
};

function runSimpleAggregate(items: any[], pipeline: Array<Record<string, any>>) {
    let rows = [...items];
    for (const stage of pipeline) {
        if ('$match' in stage) {
            rows = rows.filter((d) => matchesSimpleFilter(d, stage.$match));
        } else if ('$project' in stage && stage.$project && typeof stage.$project === 'object') {
            rows = rows.map((d) => {
                const projected: Record<string, any> = {};
                for (const [key, spec] of Object.entries(stage.$project as Record<string, any>)) {
                    if (spec === 1 || spec === true) {
                        if (d[key] !== undefined) projected[key] = d[key];
                    } else if (key === 'codeLength') {
                        projected.codeLength = typeof d.code === 'string' ? [...d.code].length : 0;
                    }
                }
                return projected;
            });
        } else if ('$group' in stage && typeof stage.$group?._id === 'string' && stage.$group._id.startsWith('$')) {
            const field = stage.$group._id.slice(1);
            const seen = new Map<string, unknown>();
            for (const row of rows) {
                const val = row[field];
                if (val === undefined) continue;
                const key = val instanceof ObjectId ? `oid:${val.toHexString()}` : `${typeof val}:${String(val)}`;
                if (!seen.has(key)) seen.set(key, val);
            }
            rows = [...seen.values()].map((val) => ({ _id: val }));
        }
    }
    return makeCursor(rows);
}

const dbStub = {
    collection(name: string) {
        if (name === 'course.portraits') return portraitCollectionStub;
        if (name === 'record') {
            return {
                find(filter: Record<string, any>) {
                    recordFindCount++;
                    return makeCursor(recordDocs.filter((d) => matchesSimpleFilter(d, filter)));
                },
                async findOne(filter: Record<string, any>) {
                    recordFindOneCount++;
                    return recordDocs.find((d) => matchesSimpleFilter(d, filter)) ?? null;
                },
                aggregate(pipeline: Array<Record<string, any>>) {
                    recordAggregateCount++;
                    return runSimpleAggregate(recordDocs, pipeline);
                },
            };
        }
        if (name === 'contest.rounds') {
            return {
                find(filter: Record<string, any>) {
                    return makeCursor(roundDocs.filter((d) => matchesSimpleFilter(d, filter)));
                },
                async findOne(filter: Record<string, any>) {
                    return roundDocs.find((d) => matchesSimpleFilter(d, filter)) ?? null;
                },
                aggregate(pipeline: Array<Record<string, any>>) {
                    return runSimpleAggregate(roundDocs, pipeline);
                },
            };
        }
        if (name === 'document.status') {
            return {
                find(filter: Record<string, any>) {
                    return makeCursor(statusDocs.filter((d) => matchesSimpleFilter(d, filter)));
                },
                async findOne(filter: Record<string, any>) {
                    return statusDocs.find((d) => matchesSimpleFilter(d, filter)) ?? null;
                },
                aggregate(pipeline: Array<Record<string, any>>) {
                    return runSimpleAggregate(statusDocs, pipeline);
                },
            };
        }
        if (name === 'contest.answers') {
            return {
                find(filter: Record<string, any>) {
                    return makeCursor(answerDocs.filter((d) => matchesSimpleFilter(d, filter)));
                },
            };
        }
        return {
            find: () => makeCursor([]),
            aggregate: () => makeCursor([]),
            findOne: async () => null,
            insertOne: async () => ({ insertedId: new ObjectId() }),
            updateOne: async () => ({ matchedCount: 0 }),
            deleteMany: async () => ({ deletedCount: 0 }),
        };
    },
    async ensureIndexes() {
        return undefined;
    },
};

const busStub = {
    parallel: async () => undefined,
    emit: () => undefined,
    on: () => () => undefined,
    once: () => () => undefined,
    parallelAllSettled: async () => undefined,
};

const trainingStub = {
    async get(domainId: string, id: ObjectId | string) {
        const found = coursesStore.get(docKey(domainId, id));
        if (!found) throw new TrainingNotFoundError(domainId, id);
        return found;
    },
    getMulti(domainId: string, filter: Record<string, any> = {}) {
        const all = [...coursesStore.values()].filter((c) => c.domainId === domainId && matchesSimpleFilter(c, filter));
        return makeCursor(all);
    },
    async getStatus() {
        return null;
    },
    getMultiStatus() {
        return makeCursor([]);
    },
    async add(domainId: string, title: string, content: string, owner: number, dag: any[], description: string, _pin: number, extra: any) {
        const docId = new ObjectId();
        coursesStore.set(docKey(domainId, docId), {
            _id: docId,
            docId,
            domainId,
            title,
            content,
            owner,
            maintainer: [],
            dag,
            description,
            ...extra,
        });
        return docId;
    },
    async edit(domainId: string, tid: ObjectId, $set: any) {
        const cur = coursesStore.get(docKey(domainId, tid));
        if (cur) Object.assign(cur, $set);
    },
    async del(domainId: string, tid: ObjectId) {
        coursesStore.delete(docKey(domainId, tid));
    },
    getPids(dag: any[] = []) {
        const out: number[] = [];
        for (const n of dag) {
            out.push(...(n.pids || []));
            for (const s of n.sections || []) out.push(...(s.pids || []));
        }
        return [...new Set(out)];
    },
};

const contestStub = {
    async get(domainId: string, tid: ObjectId) {
        individualSourceReads++;
        const found = contestsStore.get(docKey(domainId, tid));
        if (!found) {
            const err = new Error('ContestNotFoundError');
            err.name = 'ContestNotFoundError';
            throw err;
        }
        return found;
    },
    getMulti(domainId: string, filter: Record<string, any> = {}) {
        if (filter.docId?.$in) sourceBatchSizes.push(filter.docId.$in.length);
        const all = [...contestsStore.values()].filter((c) => c.domainId === domainId && matchesSimpleFilter(c, filter));
        return makeCursor(all);
    },
    getMultiStatus(domainId: string, filter: Record<string, any> = {}) {
        const all = statusDocs.filter((s) => s.domainId === domainId && matchesSimpleFilter(s, filter));
        return makeCursor(all);
    },
};

const userStub = {
    async getById(_domainId: string, uid: number) {
        return { _id: uid, uname: `user_${uid}` };
    },
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, any> = {};
        for (const uid of uids) out[uid] = { _id: uid, uname: `user_${uid}` };
        return out;
    },
    async getListForRender(_domainId: string, uids: number[]) {
        const out: Record<number, any> = {};
        for (const uid of uids) out[uid] = { _id: uid, uname: `acct_${uid}` };
        return out;
    },
};

const oplogStub = {
    async log() {
        return undefined;
    },
};

const storageStub = {
    async list() {
        return [];
    },
    async del() {
        return undefined;
    },
    async copy() {
        return undefined;
    },
};

const problemStub = {
    PROJECTION_LIST: ['_id', 'docId', 'pid', 'title'],
    assertProblemAclDomain() {
        return undefined;
    },
    async getList(_domainId: string, pids: number[]) {
        const out: Record<number, any> = {};
        for (const pid of pids) {
            const found = problemDocs.get(pid);
            if (found) out[pid] = found;
        }
        return out;
    },
    async getListViewableAuthorized() {
        return {};
    },
    async getListStatus() {
        return {};
    },
};

const practiceIntegrityStub = {
    practiceIntegrityService: {
        async getLatestPublished() {
            return null;
        },
    },
};

const contextualCompletionStub = {
    contextualCompletionService: {
        async getCompletedByScope() {
            return new Map();
        },
    },
};

const collectStub = {
    async listByCourse() {
        return [];
    },
    async existsByCourse() {
        return false;
    },
    async existsRequiringCourseExam() {
        return false;
    },
};

const problemSetAccessStub = {
    canManageProblemSet: () => true,
    problemSetAccessService: {
        async listActiveTargetIds() {
            return [];
        },
        async hasActiveEntitlement() {
            return false;
        },
    },
};

const busPath = require.resolve('../src/service/bus.ts');
const dbPath = require.resolve('../src/service/db.ts');
const trainingPath = require.resolve('../src/model/training.ts');
const contestPath = require.resolve('../src/model/contest.ts');
const userPath = require.resolve('../src/model/user.ts');
const oplogPath = require.resolve('../src/model/oplog.ts');
const storagePath = require.resolve('../src/model/storage.ts');
const problemPath = require.resolve('../src/model/problem.ts');
const practiceIntegrityPath = require.resolve('../src/model/practice-integrity.ts');
const contextualCompletionPath = require.resolve('../src/model/contextual-completion.ts');
const problemSetAccessPath = require.resolve('../src/model/problem-set-access.ts');
const problemAccessPath = require.resolve('../src/model/problem-access.ts');
const userGroupAttachPath = require.resolve('../src/lib/user-group-attach.ts');

for (const cached of [
    require.resolve('../src/handler/course.ts'),
    require.resolve('../src/handler/course-portrait.ts'),
    require.resolve('../src/model/course-portrait.ts'),
    require.resolve('../src/model/course-portrait-data.ts'),
    require.resolve('../src/model/course-video-progress.ts'),
]) {
    delete require.cache[cached];
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '@hydrooj/krypton-collect' || request === '@hydrooj/krypton-collect/src/course-query') {
        return collectStub;
    }
    if (typeof request === 'string') {
        try {
            const resolved = Module._resolveFilename(request, parent, isMain);
            if (resolved === busPath) return busStub;
            if (resolved === dbPath) return dbStub;
            if (resolved === trainingPath) return trainingStub;
            if (resolved === contestPath) return contestStub;
            if (resolved === userPath) return userStub;
            if (resolved === oplogPath) return oplogStub;
            if (resolved === storagePath) return storageStub;
            if (resolved === problemPath) return problemStub;
            if (resolved === practiceIntegrityPath) return practiceIntegrityStub;
            if (resolved === contextualCompletionPath) return contextualCompletionStub;
            if (resolved === problemSetAccessPath) return problemSetAccessStub;
            if (resolved === problemAccessPath) {
                return {
                    PROBLEM_ACL_INTERNAL_FIELDS: [],
                    assertProblemBankSelection: async () => undefined,
                    readContextViewableProblems: async () => [],
                };
            }
            if (resolved === userGroupAttachPath) {
                return {
                    assertGroupsAttachable: async () => undefined,
                    describeGroupRefs: async () => [],
                    listAttachableGroups: async () => [],
                    parseGroupIdList: (_field: string, ids: string[]) => ids.map((id) => new ObjectId(id)),
                };
            }
        } catch {
            // Keep original loader
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

const portraitHandlerMod = require('../src/handler/course-portrait.ts') as typeof import('../src/handler/course-portrait');
const courseHandlerMod = require('../src/handler/course.ts') as typeof import('../src/handler/course');
const portraitModelMod = require('../src/model/course-portrait.ts') as typeof import('../src/model/course-portrait');

Module._load = function runtimeLoad(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '@hydrooj/krypton-collect' || request === '@hydrooj/krypton-collect/src/course-query') {
        return collectStub;
    }
    return originalLoad.call(this, request, parent, isMain);
};

const routes: Record<string, any> = {};
void portraitHandlerMod.apply({
    Route(name: string, _path: string, Ctor: any) {
        routes[name] = Ctor;
    },
});
void courseHandlerMod.apply({
    Route(name: string, _path: string, Ctor: any) {
        routes[name] = Ctor;
    },
} as any);

const CoursePortraitHandler = routes.course_portrait;
const CoursePortraitConfigHandler = routes.course_portrait_config;
const CoursePortraitRefreshHandler = routes.course_portrait_refresh;
const CoursePortraitCsvHandler = routes.course_portrait_csv;
const CourseDetailHandler = routes.course_detail;
const CourseEditHandler = routes.course_edit;

interface MockStudentRow {
    uid: number;
    studentId: string;
    realName: string;
    groupIds: ObjectId[];
}

let rosterStudents: MockStudentRow[] = [];

const directoryAdapter: StudentDirectory = {
    async listSchools() {
        return [];
    },
    async getSchool() {
        return null;
    },
    async listUserGroups() {
        return [
            { _id: GROUP_ID, domainId: DOMAIN_ID, schoolId: new ObjectId(), name: '计科2601班', ownerUid: TEACHER_A_UID },
        ];
    },
    async findStudentByUserId(_domainId: string, uid: number) {
        const hit = rosterStudents.find((s) => s.uid === uid);
        if (!hit) return null;
        return {
            _id: new ObjectId(),
            domainId: DOMAIN_ID,
            schoolId: new ObjectId(),
            studentId: hit.studentId,
            realName: hit.realName,
            groupIds: hit.groupIds,
            boundUserId: hit.uid,
            boundAt: new Date(),
        };
    },
    async findStudentsByUserIds(_domainId: string, uids: number[]) {
        const out: Record<string, any> = {};
        for (const uid of uids) {
            const hit = rosterStudents.find((s) => s.uid === uid);
            if (hit) {
                out[String(uid)] = {
                    _id: new ObjectId(),
                    domainId: DOMAIN_ID,
                    schoolId: new ObjectId(),
                    studentId: hit.studentId,
                    realName: hit.realName,
                    groupIds: hit.groupIds,
                    boundUserId: hit.uid,
                    boundAt: new Date(),
                };
            }
        }
        return out;
    },
    async searchBoundStudents() {
        return [];
    },
    async findBoundStudentsByGroupIds(_domainId: string, groupIds: ObjectId[]) {
        return rosterStudents
            .filter((s) => s.groupIds.some((g) => groupIds.some((q) => q.equals(g))))
            .map((s) => ({
                _id: new ObjectId(),
                domainId: DOMAIN_ID,
                schoolId: new ObjectId(),
                studentId: s.studentId,
                realName: s.realName,
                groupIds: s.groupIds,
                boundUserId: s.uid,
                boundAt: new Date(),
            }));
    },
    async findStudentsByGroupIds(_domainId: string, groupIds: ObjectId[]) {
        return this.findBoundStudentsByGroupIds(_domainId, groupIds);
    },
    async loadExamRosterUserbindSnapshot() {
        throw new Error('not needed');
    },
    async lookupStudent() {
        return { found: false, eligibleContestIds: [] };
    },
};

try {
    registerStudentDirectory(directoryAdapter);
} catch {
    // Already registered in shared process
}

function makeActor(uid: number, perms: bigint[], privs: number[] = [PRIV.PRIV_USER_PROFILE]) {
    const permSet = new Set(perms);
    const privSet = new Set(privs);
    return {
        _id: uid,
        _problemAclLoaded: true,
        _problemAclDomainId: DOMAIN_ID,
        _pidNamespaceAclLoaded: true,
        _pidNamespaceAclDomainId: DOMAIN_ID,
        hasPerm: (...wanted: bigint[]) => wanted.some((p) => permSet.has(p)),
        hasPriv: (...wanted: number[]) => wanted.some((p) => privSet.has(p)),
        checkPriv(priv: number) {
            if (!privSet.has(priv)) throw new PermissionError(priv);
        },
        own: (doc: { owner?: number; maintainer?: number[] }) =>
            doc?.owner === uid || (doc?.maintainer || []).includes(uid),
    };
}

function instantiateHandler(Ctor: any, actor: any, body: Record<string, unknown> = {}) {
    const request = {
        body,
        headers: { accept: 'application/json' },
        method: 'get',
        path: '/course',
        ip: '127.0.0.1',
        json: true,
    };
    const response: { body: any; type?: string; disposition?: string; redirect?: string; template?: string | null } = {
        body: {},
    };
    const context = {
        session: {},
        holdFiles: [],
        HydroContext: {
            args: {},
            request,
            response,
            UiContext: {},
        },
    };
    const h = new Ctor(context, { parallel: async () => undefined });
    h.user = actor;
    h.domain = { _id: DOMAIN_ID };
    h.checkPriv = actor.checkPriv.bind(actor);
    h.url = (route: string, params?: Record<string, unknown>) => `/${route}/${params?.tid ?? ''}`;
    return h;
}

async function expectError<T extends Error>(fn: () => Promise<unknown>, ErrType: new (...args: any[]) => T): Promise<T> {
    try {
        await fn();
    } catch (error) {
        expect(error).to.be.instanceOf(ErrType);
        return error as T;
    }
    throw new Error(`Expected ${ErrType.name} to be thrown`);
}

function oidAt(date: Date): ObjectId {
    return ObjectId.createFromTime(Math.floor(date.getTime() / 1000));
}

function seedFixture() {
    const hw1Id = new ObjectId('66b700000000000000000b01');
    const hw2Id = new ObjectId('66b700000000000000000b02');
    const ongoingHwId = new ObjectId('66b700000000000000000b03');
    const otherTeacherPrivateHwId = new ObjectId('66b700000000000000000b04');
    const draftHwId = new ObjectId('66b700000000000000000b05');
    const courseId = new ObjectId('66b700000000000000000c01');

    const now = Date.now();
    const pastBegin1 = new Date(now - 20 * 86400_000);
    const pastEnd1 = new Date(now - 15 * 86400_000);
    const pastBegin2 = new Date(now - 12 * 86400_000);
    const pastEnd2 = new Date(now - 7 * 86400_000);
    const ongoingBegin = new Date(now - 86400_000);
    const ongoingEnd = new Date(now + 5 * 86400_000);

    for (let pid = 1; pid <= 11; pid++) {
        problemDocs.set(pid, { docId: pid, problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
    }
    contestsStore.set(docKey(DOMAIN_ID, hw1Id), {
        docId: hw1Id,
        domainId: DOMAIN_ID,
        title: '实验一：顺序结构',
        rule: 'homework',
        owner: TEACHER_A_UID,
        maintainer: [],
        beginAt: pastBegin1,
        endAt: pastEnd1,
        pids: [1, 2, 3, 4],
    });
    contestsStore.set(docKey(DOMAIN_ID, hw2Id), {
        docId: hw2Id,
        domainId: DOMAIN_ID,
        title: '实验二：分支结构拔高题',
        rule: 'homework',
        owner: TEACHER_A_UID,
        maintainer: [],
        beginAt: pastBegin2,
        endAt: pastEnd2,
        pids: [5, 6, 7],
    });
    contestsStore.set(docKey(DOMAIN_ID, ongoingHwId), {
        docId: ongoingHwId,
        domainId: DOMAIN_ID,
        title: '实验三：循环结构（进行中）',
        rule: 'homework',
        owner: TEACHER_A_UID,
        maintainer: [],
        beginAt: ongoingBegin,
        endAt: ongoingEnd,
        pids: [8, 9],
    });
    contestsStore.set(docKey(DOMAIN_ID, otherTeacherPrivateHwId), {
        docId: otherTeacherPrivateHwId,
        domainId: DOMAIN_ID,
        title: '其他老师私有作业',
        rule: 'homework',
        owner: TEACHER_B_UID,
        maintainer: [],
        beginAt: pastBegin1,
        endAt: pastEnd1,
        pids: [10],
    });
    contestsStore.set(docKey(DOMAIN_ID, draftHwId), {
        docId: draftHwId,
        domainId: DOMAIN_ID,
        title: '未发布草稿作业',
        rule: 'homework',
        owner: TEACHER_A_UID,
        maintainer: [],
        beginAt: pastBegin1,
        endAt: pastEnd1,
        pids: [11],
        setConfig: {
            schemaVersion: SET_CONFIG_SCHEMA_VERSION,
            purpose: 'homework',
            publication: 'draft',
            revision: 1,
            settings: presetSettings('homework'),
        },
    });

    coursesStore.set(docKey(DOMAIN_ID, courseId), {
        _id: courseId,
        docId: courseId,
        domainId: DOMAIN_ID,
        kind: 'course',
        title: '程序设计基础(I)',
        content: '课程介绍',
        description: '',
        owner: TEACHER_A_UID,
        maintainer: [],
        courseGroupIds: [GROUP_ID],
        courseHidden: false,
        dag: [
            {
                _id: 1,
                title: '第一章',
                requireNids: [],
                pids: [],
                tids: [hw1Id, hw2Id, ongoingHwId],
            },
        ],
    });

    // 10 bound students (1001..1010), including formula-injection name on 1010 for CSV verification
    rosterStudents = Array.from({ length: 10 }, (_, idx) => ({
        uid: 1001 + idx,
        studentId: `2603400${String(idx + 1).padStart(2, '0')}`,
        realName: idx === 9 ? '=CMD("calc")' : `学员姓名_${idx + 1}`,
        groupIds: [GROUP_ID],
    }));

    // Submissions:
    // uid 1001 triggers speed_burst on hw1 (3 long code 1-shot ACs within 30s)
    const burstBase = pastBegin1.getTime() + 3600_000;
    const longSecretCode = `int main() { /* SECRET_STUDENT_SOURCE_CODE_TOKEN */ return ${'0 + '.repeat(40)}0; }`;
    for (let p = 1; p <= 3; p++) {
        recordDocs.push({
            _id: oidAt(new Date(burstBase + p * 10_000)),
            domainId: DOMAIN_ID,
            contest: hw1Id,
            uid: 1001,
            pid: p,
            lang: 'cc.cc17o2',
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
            setAcceptedAt: new Date(burstBase + p * 10_000),
            code: longSecretCode,
        });
    }

    // All students 1001..1009 submit across hw1 & hw2; 1010 has 0 submissions
    for (let idx = 0; idx < 9; idx++) {
        const uid = 1001 + idx;
        if (uid !== 1001) {
            recordDocs.push({
                _id: oidAt(new Date(pastBegin1.getTime() + (idx + 2) * 7200_000)),
                domainId: DOMAIN_ID,
                contest: hw1Id,
                uid,
                pid: 1,
                lang: 'cc.cc17o2',
                status: STATUS.STATUS_ACCEPTED,
                score: 100,
                setAcceptedAt: new Date(pastBegin1.getTime() + (idx + 2) * 7200_000),
                code: longSecretCode,
            });
        }
        recordDocs.push({
            _id: oidAt(new Date(pastBegin2.getTime() + (idx + 1) * 5400_000)),
            domainId: DOMAIN_ID,
            contest: hw2Id,
            uid,
            pid: 5,
            lang: 'cc.cc17o2',
            status: idx % 2 === 0 ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
            score: idx % 2 === 0 ? 100 : 40,
            setAcceptedAt: new Date(pastBegin2.getTime() + (idx + 1) * 5400_000),
            code: longSecretCode,
        });
        statusDocs.push(
            { domainId: DOMAIN_ID, docType: 30, docId: hw1Id, uid, attend: 1, score: 300 - idx * 20 },
            { domainId: DOMAIN_ID, docType: 30, docId: hw2Id, uid, attend: 1, score: 200 - idx * 15 },
        );
    }

    // Ongoing homework submission near its future endAt for 1002 -> must NOT count as rush or penalize 1001
    recordDocs.push({
        _id: oidAt(new Date()),
        domainId: DOMAIN_ID,
        contest: ongoingHwId,
        uid: 1002,
        pid: 8,
        lang: 'cc.cc17o2',
        status: STATUS.STATUS_ACCEPTED,
        score: 100,
        setAcceptedAt: new Date(ongoingEnd.getTime() - 1200_000),
        code: longSecretCode,
    });

    return {
        courseId,
        hw1Id,
        hw2Id,
        ongoingHwId,
        otherTeacherPrivateHwId,
        draftHwId,
    };
}

function seedPortraitSources(count: number) {
    const { courseId, hw1Id } = seedFixture();
    const course = coursesStore.get(docKey(DOMAIN_ID, courseId));
    const tids: ObjectId[] = course.dag[0].tids;
    const base = contestsStore.get(docKey(DOMAIN_ID, hw1Id));
    while (tids.length < count) {
        const tid = new ObjectId();
        tids.push(tid);
        contestsStore.set(docKey(DOMAIN_ID, tid), { ...base, docId: tid, title: `作业 ${tids.length}` });
        recordDocs.push({ ...recordDocs[0], contest: tid });
    }
    const teacher = makeActor(TEACHER_A_UID, [PERM.PERM_CREATE_COURSE, PERM.PERM_CREATE_HOMEWORK, PERM.PERM_EDIT_HOMEWORK_SELF]);
    return { teacher, courseId, tids };
}

beforeEach(() => {
    coursesStore.clear();
    contestsStore.clear();
    portraitStore.clear();
    recordDocs = [];
    roundDocs = [];
    answerDocs = [];
    statusDocs = [];
    problemDocs.clear();
    recordFindCount = 0;
    recordFindOneCount = 0;
    recordAggregateCount = 0;
    sourceBatchSizes.length = 0;
    individualSourceReads = 0;
    rosterStudents = [];
});

describe('course portrait HTTP/CSV handlers, permissions & privacy isolation', { concurrency: false }, () => {
    it('previews 64 sources, then authorizes and computes in one batch inside the revision check', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { teacher, courseId } = seedPortraitSources(PORTRAIT_MAX_SOURCES);
            const preview = instantiateHandler(CoursePortraitHandler, teacher);
            await preview.get(DOMAIN_ID, courseId, '');
            const { config } = preview.response.body;
            expect(config.sources).to.have.length(PORTRAIT_MAX_SOURCES);
            expect(portraitStore.size).to.equal(0);
            const previewReads = individualSourceReads;
            individualSourceReads = 0;
            sourceBatchSizes.length = 0;
            const input = {
                expectedRevision: 0,
                sources: [...config.sources].reverse(),
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            };
            const save = instantiateHandler(CoursePortraitConfigHandler, teacher, input);
            await save.post(DOMAIN_ID, courseId);
            expect(save.response.body.config.sources).to.deep.equal(input.sources);
            expect(save.response.body.result.closedSourceCount + save.response.body.result.ongoingSourceCount).to.equal(PORTRAIT_MAX_SOURCES);
            const stale = instantiateHandler(CoursePortraitConfigHandler, teacher, input);
            await expectError(() => stale.post(DOMAIN_ID, courseId), CoursePortraitConflictError);
            expect(individualSourceReads).to.equal(0);
            expect(previewReads).to.equal(0);
            expect(sourceBatchSizes).to.deep.equal([PORTRAIT_MAX_SOURCES]);
        });
    });

    it('keeps all 65 candidates available and requires a teacher selection before saving, refreshing or exporting', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { teacher, courseId, tids } = seedPortraitSources(PORTRAIT_MAX_SOURCES + 1);
            const preview = instantiateHandler(CoursePortraitHandler, teacher);
            await preview.get(DOMAIN_ID, courseId, '');
            const { config, candidateSources, result } = preview.response.body;
            expect(candidateSources.filter((s: { inCourseDag: boolean }) => s.inCourseDag)).to.have.length(tids.length);
            expect(config.sources).to.deep.equal([]);
            expect(result.emptyReason).to.equal('no_sources');
            const save = instantiateHandler(CoursePortraitConfigHandler, teacher, {
                expectedRevision: 0,
                sources: tids.map((tid) => ({ tid: tid.toHexString(), optional: false })),
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => save.post(DOMAIN_ID, courseId), ValidationError);
            const refresh = instantiateHandler(CoursePortraitRefreshHandler, teacher);
            await expectError(() => refresh.post(DOMAIN_ID, courseId), ValidationError);
            const csv = instantiateHandler(CoursePortraitCsvHandler, teacher);
            await expectError(() => csv.get(DOMAIN_ID, courseId), ValidationError);
            expect(portraitStore.size).to.equal(0);
            expect(sourceBatchSizes).to.deep.equal([]);
        });
    });

    it('includes the entire course when newer unrelated assignments fill the recent list', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { teacher, courseId, tids } = seedPortraitSources(PORTRAIT_MAX_SOURCES + 1);
            const assignment = contestsStore.get(docKey(DOMAIN_ID, tids[0]));
            for (let i = 0; i < 200; i++) {
                const docId = new ObjectId();
                contestsStore.set(docKey(DOMAIN_ID, docId), { ...assignment, docId, beginAt: new Date() });
            }
            const preview = instantiateHandler(CoursePortraitHandler, teacher);
            await preview.get(DOMAIN_ID, courseId, '');
            const linked = preview.response.body.candidateSources.filter((s: { inCourseDag: boolean }) => s.inCourseDag);
            expect(linked).to.have.length(tids.length);
            expect(preview.response.body.config.sources).to.deep.equal([]);
            expect(individualSourceReads).to.equal(0);
            expect(sourceBatchSizes).to.deep.equal([tids.length]);
        });
    });

    it('enforces write/CSV permission gates: students are rejected with PermissionError on config, refresh, and csv', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id } = seedFixture();
            const studentActor = makeActor(1001, []);

            const cfgHandler = instantiateHandler(CoursePortraitConfigHandler, studentActor, {
                expectedRevision: 0,
                sources: [{ tid: hw1Id.toHexString(), optional: false }],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => cfgHandler.post(DOMAIN_ID, courseId), PermissionError);

            const refreshHandler = instantiateHandler(CoursePortraitRefreshHandler, studentActor);
            await expectError(() => refreshHandler.post(DOMAIN_ID, courseId), PermissionError);

            const csvHandler = instantiateHandler(CoursePortraitCsvHandler, studentActor);
            await expectError(() => csvHandler.get(DOMAIN_ID, courseId), PermissionError);
        });
    });

    it('rejects cross-teacher unauthorized homework and unpublished drafts when saving config', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, otherTeacherPrivateHwId, draftHwId } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);

            // Attempt to select Teacher B's private homework -> PermissionError
            const h1 = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [{ tid: otherTeacherPrivateHwId.toHexString(), optional: false }],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => h1.post(DOMAIN_ID, courseId), PermissionError);
            expect(portraitStore.size).to.equal(0);

            // Attempt to select unpublished draft -> ValidationError
            const h2 = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [{ tid: draftHwId.toHexString(), optional: false }],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => h2.post(DOMAIN_ID, courseId), ValidationError);
            expect(portraitStore.size).to.equal(0);
        });
    });

    it('keeps teacher first-open GET read-only, blocks student GET before publish, and enforces CAS revision on save', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id, hw2Id, ongoingHwId } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);
            const student1 = makeActor(1001, []);

            // 1. Teacher first-open GET previews auto-selected dag sources WITHOUT writing to MongoDB
            const getPreview = instantiateHandler(CoursePortraitHandler, teacherA);
            await getPreview.get(DOMAIN_ID, courseId, '');
            expect(getPreview.response.body.role).to.equal('teacher');
            expect(getPreview.response.body.persisted).to.equal(false);
            expect(getPreview.response.body.config.revision).to.equal(0);
            expect(getPreview.response.body.config.sources).to.have.length(3);
            expect(portraitStore.size).to.equal(0);

            // CourseDetailHandler projects portraitPublished: false
            const detailBefore = instantiateHandler(CourseDetailHandler, student1);
            await detailBefore.get(DOMAIN_ID, courseId, '');
            expect(detailBefore.response.body.portraitPublished).to.equal(false);

            // Student GET before publish -> NotFoundError
            const stuBefore = instantiateHandler(CoursePortraitHandler, student1);
            await expectError(() => stuBefore.get(DOMAIN_ID, courseId, ''), NotFoundError);

            // 2. Teacher saves config with expectedRevision: 0, published: false
            const save1 = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                    { tid: ongoingHwId.toHexString(), optional: false },
                ],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await save1.post(DOMAIN_ID, courseId);
            expect(save1.response.body.persisted).to.equal(true);
            expect(save1.response.body.config.revision).to.equal(1);

            // Verify persisted document in MongoDB does NOT store source code!
            const rawStoredJson = JSON.stringify([...portraitStore.values()]);
            expect(rawStoredJson).to.not.include('SECRET_STUDENT_SOURCE_CODE_TOKEN');

            // Still unpublished -> student blocked
            const stuStillUnpub = instantiateHandler(CoursePortraitHandler, student1);
            await expectError(() => stuStillUnpub.get(DOMAIN_ID, courseId, ''), NotFoundError);

            // 3. Stale expectedRevision: 0 -> CAS 409 CoursePortraitConflictError
            const staleSave = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [{ tid: hw1Id.toHexString(), optional: false }],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            const casErr = await expectError(() => staleSave.post(DOMAIN_ID, courseId), CoursePortraitConflictError);
            expect((casErr as unknown as { code: number }).code).to.equal(409);

            // 4. Valid CAS expectedRevision: 1 -> publishes portrait!
            const save2 = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 1,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                    { tid: ongoingHwId.toHexString(), optional: false },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await save2.post(DOMAIN_ID, courseId);
            expect(save2.response.body.config.revision).to.equal(2);
            expect(save2.response.body.config.published).to.equal(true);

            // CourseDetailHandler now projects portraitPublished: true and supports view === 'portrait'
            const detailAfter = instantiateHandler(CourseDetailHandler, student1);
            await detailAfter.get(DOMAIN_ID, courseId, 'portrait');
            expect(detailAfter.response.body.portraitPublished).to.equal(true);
            expect(detailAfter.response.body.view).to.equal('portrait');
        });
    });

    it('guarantees zero PII leakage in student JSON, never scans records on student GET, and honors showSpeedBurstAward', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id, hw2Id, ongoingHwId } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);
            const student1 = makeActor(1001, []);
            const outsiderStudent = makeActor(2999, []);
            rosterStudents.push({
                uid: 2999,
                studentId: '269999999',
                realName: '外班学生',
                groupIds: [OUTSIDER_GROUP_ID],
            });

            // Save published portrait
            const save = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                    { tid: ongoingHwId.toHexString(), optional: false },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await save.post(DOMAIN_ID, courseId);

            // Outsider not in courseGroupIds cannot access course portrait
            const outsiderGet = instantiateHandler(CoursePortraitHandler, outsiderStudent);
            await expectError(() => outsiderGet.get(DOMAIN_ID, courseId, ''), TrainingNotFoundError);

            // Reset record query counters to prove student GET NEVER scans `record` collection!
            recordFindCount = 0;
            recordAggregateCount = 0;
            const stuGet = instantiateHandler(CoursePortraitHandler, student1);
            await stuGet.get(DOMAIN_ID, courseId, '');
            expect(recordFindCount).to.equal(0);
            expect(recordAggregateCount).to.equal(0);

            const body = stuGet.response.body;
            const jsonText = JSON.stringify(body);

            expect(body.role).to.equal('student');
            expect(body.me).to.not.equal(null);
            expect(body.myPointIndex).to.be.a('number');
            expect(body.me.awards.some((a: any) => a.id === 'speed_burst')).to.equal(true);
            // Ongoing homework did not inflate closedRequiredCount! (Only hw1 is closed & required)
            expect(body.me.rawMetrics.closedRequiredCount).to.equal(1);
            expect(body.me.rawMetrics.participatedRequiredCount).to.equal(1);

            // Strict PII scan across entire serialized JSON!
            for (const st of rosterStudents) {
                expect(jsonText).to.not.include(st.studentId);
                expect(jsonText).to.not.include(st.realName);
                expect(jsonText).to.not.include(`acct_${st.uid}`);
            }
            for (let uid = 1001; uid <= 1010; uid++) {
                expect(jsonText).to.not.include(`"uid":${uid}`);
                expect(jsonText).to.not.include(`"${uid}"`);
            }
            expect(jsonText).to.not.include('speedBurst');
            expect(jsonText).to.not.include('SECRET_STUDENT_SOURCE_CODE_TOKEN');

            // Teacher turns OFF showSpeedBurstAward -> student response drops speed_burst immediately
            const saveHideBurst = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 1,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                    { tid: ongoingHwId.toHexString(), optional: false },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: false,
                archetypeOverrides: {},
            });
            await saveHideBurst.post(DOMAIN_ID, courseId);

            const stuGetAfterHide = instantiateHandler(CoursePortraitHandler, student1);
            await stuGetAfterHide.get(DOMAIN_ID, courseId, '');
            expect(JSON.stringify(stuGetAfterHide.response.body)).to.not.include('speed_burst');

            // Teacher previewing student perspective gets me: null and anonymous scatter
            const teacherPreview = instantiateHandler(CoursePortraitHandler, teacherA);
            await teacherPreview.get(DOMAIN_ID, courseId, 'student');
            expect(teacherPreview.response.body.role).to.equal('student');
            expect(teacherPreview.response.body.me).to.equal(null);
            expect(teacherPreview.response.body.myPointIndex).to.equal(null);
        });
    });

    it('auto-refreshes teacher GET when persisted result is older than 10 minutes, exports safe CSV with BOM, and cleans up on course delete without copying on course copy', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id, hw2Id } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_EDIT_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);

            const save = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: false },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await save.post(DOMAIN_ID, courseId);

            // Backdate computedAt by 15 minutes (> PORTRAIT_STALE_MS)
            const key = docKey(DOMAIN_ID, courseId);
            const stored = portraitStore.get(key);
            const staleTime = new Date(Date.now() - portraitModelMod.PORTRAIT_STALE_MS - 5 * 60_000);
            stored.result.computedAt = staleTime;
            portraitStore.set(key, stored);

            const teacherGet = instantiateHandler(CoursePortraitHandler, teacherA);
            await teacherGet.get(DOMAIN_ID, courseId, '');
            const refreshedAt = new Date(teacherGet.response.body.result.computedAt).getTime();
            expect(refreshedAt).to.be.greaterThan(staleTime.getTime());

            // CSV export includes UTF-8 BOM and neutralizes `=CMD("calc")` formula injection!
            const csvHandler = instantiateHandler(CoursePortraitCsvHandler, teacherA);
            await csvHandler.get(DOMAIN_ID, courseId);
            expect(csvHandler.response.type).to.equal('text/csv');
            expect(csvHandler.response.disposition).to.include(`course-portrait-${courseId.toHexString()}.csv`);
            const csvBody: string = csvHandler.response.body;
            expect(csvBody.startsWith('\uFEFF')).to.equal(true);
            expect(csvBody).to.include('\'=CMD(""calc"")');

            // Copy course -> does NOT copy portrait document
            const editForCopy = instantiateHandler(CourseEditHandler, teacherA);
            editForCopy.tdoc = coursesStore.get(docKey(DOMAIN_ID, courseId));
            await editForCopy.postCopy(DOMAIN_ID, courseId);
            const copiedTid: ObjectId = editForCopy.response.body.tid;
            expect(portraitStore.has(docKey(DOMAIN_ID, copiedTid))).to.equal(false);
            expect(portraitStore.has(docKey(DOMAIN_ID, courseId))).to.equal(true);

            // Delete original course -> deletes its portrait document
            const editForDelete = instantiateHandler(CourseEditHandler, teacherA);
            editForDelete.tdoc = coursesStore.get(docKey(DOMAIN_ID, courseId));
            await editForDelete.postDelete(DOMAIN_ID, courseId);
            expect(portraitStore.has(docKey(DOMAIN_ID, courseId))).to.equal(false);
        });
    });

    it('uses $group aggregation for candidate submission detection, prevents cross-group course existence leaks, allows saving after a persisted source is deleted, ignores empty opened rounds, and uses real problem rawMax', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id, hw2Id } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);

            // 1. Outsider belonging to ANOTHER class group must get TrainingNotFoundError (NOT 403 PermissionError)
            const outsiderInAnotherGroup = makeActor(2998, []);
            rosterStudents.push({
                uid: 2998,
                studentId: '269999998',
                realName: '外班有组同学',
                groupIds: [OUTSIDER_GROUP_ID],
            });
            const outsiderCfg = instantiateHandler(CoursePortraitConfigHandler, outsiderInAnotherGroup, {
                expectedRevision: 0,
                sources: [{ tid: hw1Id.toHexString(), optional: false }],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => outsiderCfg.post(DOMAIN_ID, courseId), TrainingNotFoundError);
            const outsiderRefresh = instantiateHandler(CoursePortraitRefreshHandler, outsiderInAnotherGroup);
            await expectError(() => outsiderRefresh.post(DOMAIN_ID, courseId), TrainingNotFoundError);
            const outsiderCsv = instantiateHandler(CoursePortraitCsvHandler, outsiderInAnotherGroup);
            await expectError(() => outsiderCsv.get(DOMAIN_ID, courseId), TrainingNotFoundError);

            // 2. Candidate submission detection uses $group aggregate instead of unbounded record.find
            recordFindCount = 0;
            recordAggregateCount = 0;
            const saveInitial = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                ],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await saveInitial.post(DOMAIN_ID, courseId);
            expect(recordAggregateCount).to.be.greaterThan(0);

            // 3. Delete hw2 after persistence -> teacher can still publish or edit overrides without lockout, and can remove hw2
            contestsStore.delete(docKey(DOMAIN_ID, hw2Id));
            const publishWithStaleSource = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 1,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await publishWithStaleSource.post(DOMAIN_ID, courseId);
            expect(publishWithStaleSource.response.body.config.published).to.equal(true);
            expect(publishWithStaleSource.response.body.result.invalidSourceTids).to.deep.equal([hw2Id.toHexString()]);

            // Adding a brand-new deleted/non-existent tid is STILL rejected
            const addFakeSource = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 2,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: '66b700000000000000000fff', optional: false },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await expectError(() => addFakeSource.post(DOMAIN_ID, courseId), ValidationError);

            // 4. setConfig homework: empty opened round does NOT count as participated; non-100 rawMax computes exact score ratio
            const setHwId = new ObjectId('66b700000000000000000b99');
            const now = Date.now();
            const setBegin = new Date(now - 10 * 86400_000);
            const setEnd = new Date(now - 2 * 86400_000);
            contestsStore.set(docKey(DOMAIN_ID, setHwId), {
                docId: setHwId,
                domainId: DOMAIN_ID,
                title: '新版 PAT 20分题集',
                rule: 'homework',
                owner: TEACHER_A_UID,
                maintainer: [],
                beginAt: setBegin,
                endAt: setEnd,
                pids: [501, 502],
                setConfig: {
                    schemaVersion: SET_CONFIG_SCHEMA_VERSION,
                    purpose: 'homework',
                    publication: 'published',
                    revision: 1,
                    settings: presetSettings('homework'),
                },
            });
            problemDocs.set(501, { docId: 501, problemKind: 'programming', config: { type: 'default', maxScore: 20 } });
            problemDocs.set(502, { docId: 502, problemKind: 'programming', config: { type: 'default', maxScore: 20 } });

            // Student 1001 submits both 20-point problems and scores 40/40 => ratio must be 1.0 (NOT 40/200 = 0.2)
            recordDocs.push(
                {
                    _id: oidAt(new Date(setBegin.getTime() + 3600_000)),
                    domainId: DOMAIN_ID,
                    contest: setHwId,
                    uid: 1001,
                    pid: 501,
                    lang: 'cc.cc17o2',
                    status: STATUS.STATUS_ACCEPTED,
                    score: 20,
                    setAcceptedAt: new Date(setBegin.getTime() + 3600_000),
                    code: 'int main() { return 0; }',
                },
                {
                    _id: oidAt(new Date(setBegin.getTime() + 7200_000)),
                    domainId: DOMAIN_ID,
                    contest: setHwId,
                    uid: 1001,
                    pid: 502,
                    lang: 'cc.cc17o2',
                    status: STATUS.STATUS_ACCEPTED,
                    score: 20,
                    setAcceptedAt: new Date(setBegin.getTime() + 7200_000),
                    code: 'int main() { return 0; }',
                },
            );
            roundDocs.push(
                ...[1002, 1003, 1004].map((uid) => ({
                    _id: new ObjectId(), domainId: DOMAIN_ID, tid: setHwId, participantKey: `u:${uid}`,
                    roundNo: 1, state: 'closed', startedAt: setBegin, closedAt: setEnd, paperPids: [501, 502],
                    total: uid === 1004 ? 30 : 70, passed: true, legacy: { scoreLocked: true },
                    ...(uid === 1003 ? { maxPoints: 100 } : {}),
                    ...(uid === 1004 ? { detail: { 501: { pid: 501, score: 30 } } } : {}),
                })),
                {
                    _id: new ObjectId(),
                    domainId: DOMAIN_ID,
                    tid: setHwId,
                    participantKey: 'u:1001',
                    roundNo: 1,
                    state: 'closed',
                    startedAt: setBegin,
                    closedAt: setEnd,
                    paperPids: [501, 502],
                    total: 40,
                    passed: true,
                    accept: 2,
                },
                // Student 1010 (0 submissions) only opened the round with total=0, accept=0 -> must NOT count as participated!
                {
                    _id: new ObjectId(),
                    domainId: DOMAIN_ID,
                    tid: setHwId,
                    participantKey: 'u:1010',
                    roundNo: 1,
                    state: 'open',
                    startedAt: setBegin,
                    closedAt: null,
                    paperPids: [501, 502],
                    total: 0,
                    passed: false,
                    accept: 0,
                },
            );

            const saveSetHw = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 2,
                sources: [{ tid: setHwId.toHexString(), optional: false }],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await saveSetHw.post(DOMAIN_ID, courseId);

            const studentsAfter: any[] = saveSetHw.response.body.students;
            const stu1001 = studentsAfter.find((s) => s.uid === 1001);
            const stu1010 = studentsAfter.find((s) => s.uid === 1010);
            expect(stu1001.rawMetrics.participatedRequiredCount).to.equal(1);
            expect(stu1001.rawMetrics.avgScoreRatio).to.be.closeTo(1, 1e-6);
            expect(studentsAfter.find((s) => s.uid === 1002).rawMetrics).to.include({ participatedRequiredCount: 1, avgScoreRatio: null });
            expect(studentsAfter.find((s) => s.uid === 1003).rawMetrics.avgScoreRatio).to.equal(0.7);
            expect(studentsAfter.find((s) => s.uid === 1004).rawMetrics.avgScoreRatio).to.equal(null);
            expect(stu1010.rawMetrics.participatedRequiredCount).to.equal(0);
            expect(stu1010.lowActivity).to.equal(true);

            const csv = instantiateHandler(CoursePortraitCsvHandler, teacherA);
            await csv.get(DOMAIN_ID, courseId);
            const rows: string[] = csv.response.body.split('\r\n');
            expect(rows.find((row) => row.includes('acct_1002'))?.split(',')[7]).to.equal('');
            expect(rows.find((row) => row.includes('acct_1003'))?.split(',')[7]).to.equal('70');
        });
    });

    it('reuses existing result without scanning records while returning complete model-derived candidateSources with real hasSubmissions (F27 & ARCH-010)', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id, hw2Id, ongoingHwId } = seedFixture();
            const noSubmissionHwId = new ObjectId('66b700000000000000000b06');
            const nowMs = Date.now();
            contestsStore.set(docKey(DOMAIN_ID, noSubmissionHwId), {
                docId: noSubmissionHwId,
                domainId: DOMAIN_ID,
                title: '实验四：尚未提交作业',
                rule: 'homework',
                owner: TEACHER_A_UID,
                maintainer: [],
                beginAt: new Date(nowMs - 3600_000),
                endAt: new Date(nowMs + 3 * 86400_000),
                pids: [1, 2],
            });
            coursesStore.get(docKey(DOMAIN_ID, courseId)).dag[0].tids.push(noSubmissionHwId);

            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);

            const initialSave = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                ],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await initialSave.post(DOMAIN_ID, courseId);
            const initialComputedAt = initialSave.response.body.result.computedAt;
            const firstCluster = initialSave.response.body.result.clusters[0];
            expect(firstCluster).to.not.equal(undefined);

            // Display-only toggle + custom archetype override -> fast path (0 record finds/aggregates, computedAt unchanged)
            // while returning complete model-derived candidateSources including unselected & zero-submission sources
            recordFindCount = 0;
            recordFindOneCount = 0;
            recordAggregateCount = 0;
            const displaySave = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 1,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: false,
                archetypeOverrides: {
                    [firstCluster.archetypeId]: { name: '快车道领航员', tagline: '早早完成并保持高通过率' },
                },
            });
            await displaySave.post(DOMAIN_ID, courseId);
            expect(recordFindCount).to.equal(0);
            expect(recordAggregateCount).to.equal(0);
            expect(recordFindOneCount).to.be.greaterThan(0);
            expect(displaySave.response.body.config.revision).to.equal(2);
            expect(displaySave.response.body.config.published).to.equal(true);
            expect(displaySave.response.body.config.showSpeedBurstAward).to.equal(false);
            expect(displaySave.response.body.result.computedAt).to.equal(initialComputedAt);
            expect(displaySave.response.body.result.configRevision).to.equal(2);
            expect(displaySave.response.body.result.clusters[0].name).to.equal('快车道领航员');
            expect(displaySave.response.body.result.clusters[0].tagline).to.equal('早早完成并保持高通过率');
            const fastCandidates = displaySave.response.body.candidateSources as Array<{ tid: string; hasSubmissions: boolean }>;
            expect(fastCandidates.map((c) => c.tid)).to.have.members([
                hw1Id.toHexString(),
                hw2Id.toHexString(),
                ongoingHwId.toHexString(),
                noSubmissionHwId.toHexString(),
            ]);
            expect(fastCandidates.find((c) => c.tid === hw1Id.toHexString())?.hasSubmissions).to.equal(true);
            expect(fastCandidates.find((c) => c.tid === noSubmissionHwId.toHexString())?.hasSubmissions).to.equal(false);

            // Clearing override restores default name/tagline while staying on fast path
            recordFindCount = 0;
            recordFindOneCount = 0;
            recordAggregateCount = 0;
            const clearOverride = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 2,
                sources: [
                    { tid: hw1Id.toHexString(), optional: false },
                    { tid: hw2Id.toHexString(), optional: true },
                ],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await clearOverride.post(DOMAIN_ID, courseId);
            expect(recordFindCount).to.equal(0);
            expect(recordAggregateCount).to.equal(0);
            expect(recordFindOneCount).to.be.greaterThan(0);
            expect(clearOverride.response.body.result.computedAt).to.equal(initialComputedAt);
            expect(clearOverride.response.body.result.clusters[0].name).to.equal(firstCluster.name);
        });
    });

    it('hydrates student identities on coalesced stale GET and POST /refresh without falling back to empty UID rows (#101:T07B-03)', async () => {
        await withStudentDirectory(directoryAdapter, async () => {
            const { courseId, hw1Id } = seedFixture();
            const teacherA = makeActor(TEACHER_A_UID, [
                PERM.PERM_CREATE_COURSE,
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_EDIT_HOMEWORK_SELF,
            ]);

            const initial = instantiateHandler(CoursePortraitConfigHandler, teacherA, {
                expectedRevision: 0,
                sources: [{ tid: hw1Id.toHexString(), optional: false }],
                requestedK: 'auto',
                published: true,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            });
            await initial.post(DOMAIN_ID, courseId);

            // Force persisted portrait stale so GET & POST /refresh enter refreshCoursePortraitResult
            const key = docKey(DOMAIN_ID, courseId);
            const stored = portraitStore.get(key);
            stored.result.computedAt = new Date(Date.now() - 8 * 86400_000);

            const origGetMulti = contestStub.getMulti;
            let pauseOnce = true;
            let enteredCompute!: () => void;
            let releaseCompute!: () => void;
            const enteredPromise = new Promise<void>((resolve) => { enteredCompute = resolve; });
            const releasePromise = new Promise<void>((resolve) => { releaseCompute = resolve; });

            contestStub.getMulti = ((domainIdArg: string, filter: Record<string, any> = {}) => {
                const cursor = origGetMulti(domainIdArg, filter);
                const origToArray = cursor.toArray.bind(cursor);
                return {
                    ...cursor,
                    async toArray() {
                        if (pauseOnce && filter.docId?.$in) {
                            pauseOnce = false;
                            enteredCompute();
                            await releasePromise;
                        }
                        return origToArray();
                    },
                };
            }) as typeof contestStub.getMulti;

            try {
                const getA = instantiateHandler(CoursePortraitHandler, teacherA);
                const getB = instantiateHandler(CoursePortraitHandler, teacherA);
                const runA = getA.get(DOMAIN_ID, courseId);
                await enteredPromise;
                const runB = getB.get(DOMAIN_ID, courseId);
                // Let runB reach the lock wait before releasing runA
                await new Promise((r) => setTimeout(r, 15));
                releaseCompute();
                await Promise.all([runA, runB]);

                for (const resp of [getA.response.body, getB.response.body]) {
                    const stu1001 = (resp.students as Array<Record<string, unknown>>).find((s) => s.uid === 1001);
                    expect(stu1001).to.not.equal(undefined);
                    expect(stu1001?.studentId).to.equal('260340001');
                    expect(stu1001?.realName).to.equal('学员姓名_1');
                    expect(stu1001?.uname).to.equal('acct_1001');
                }

                // Now coalesce concurrent POST /refresh calls on a stale persisted portrait
                portraitStore.get(key).result.computedAt = new Date(Date.now() - 8 * 86400_000);
                pauseOnce = true;
                const enteredPromise2 = new Promise<void>((resolve) => { enteredCompute = resolve; });
                const releasePromise2 = new Promise<void>((resolve) => { releaseCompute = resolve; });
                const origGetMulti2 = origGetMulti;
                contestStub.getMulti = ((domainIdArg: string, filter: Record<string, any> = {}) => {
                    const cursor = origGetMulti2(domainIdArg, filter);
                    const origToArray = cursor.toArray.bind(cursor);
                    return {
                        ...cursor,
                        async toArray() {
                            if (pauseOnce && filter.docId?.$in) {
                                pauseOnce = false;
                                enteredCompute();
                                await releasePromise2;
                            }
                            return origToArray();
                        },
                    };
                }) as typeof contestStub.getMulti;

                const refreshA = instantiateHandler(CoursePortraitRefreshHandler, teacherA);
                const refreshB = instantiateHandler(CoursePortraitRefreshHandler, teacherA);
                const runRefA = refreshA.post(DOMAIN_ID, courseId);
                await enteredPromise2;
                const runRefB = refreshB.post(DOMAIN_ID, courseId);
                await new Promise((r) => setTimeout(r, 15));
                releaseCompute();
                await Promise.all([runRefA, runRefB]);

                for (const resp of [refreshA.response.body, refreshB.response.body]) {
                    const stu1001 = (resp.students as Array<Record<string, unknown>>).find((s) => s.uid === 1001);
                    expect(stu1001).to.not.equal(undefined);
                    expect(stu1001?.studentId).to.equal('260340001');
                    expect(stu1001?.realName).to.equal('学员姓名_1');
                    expect(stu1001?.uname).to.equal('acct_1001');
                }
            } finally {
                contestStub.getMulti = origGetMulti;
            }
        });
    });

    it('isolates unconfirmed videos, hidden contests, and raw dag/files on student CourseDetailHandler.get while projecting setConfig.purpose (#42:BUG-06 & #57:T07-D-10)', async () => {
        const courseId = new ObjectId('66b700000000000000000c10');
        const hiddenContestId = new ObjectId('66b700000000000000000c11');
        const homeworkSetId = new ObjectId('66b700000000000000000c12');
        const examSetId = new ObjectId('66b700000000000000000c13');

        coursesStore.set(docKey(DOMAIN_ID, courseId), {
            _id: courseId,
            docId: courseId,
            domainId: DOMAIN_ID,
            kind: 'course',
            title: '可见性与投影测试课',
            term: '2026秋',
            content: '简介',
            owner: TEACHER_A_UID,
            maintainer: [999],
            courseGroupIds: [],
            files: [{ _id: 'course.pdf', name: 'course.pdf', size: 100 }],
            dag: [
                {
                    _id: 1,
                    title: '第一章',
                    requireNids: [],
                    pids: [],
                    tids: [hiddenContestId, homeworkSetId, examSetId],
                    files: [{ _id: 'chapter.pptx', name: 'chapter.pptx', size: 50 }],
                    videos: [
                        {
                            id: 'cv_unconfirmed00000001',
                            title: '未确认草稿视频',
                            filename: 'draft.mp4',
                            ext: 'mp4',
                            size: 512,
                            sha256: 'f'.repeat(64),
                            durationMs: 0,
                            confirmed: false,
                            contentRevision: 1,
                        },
                    ],
                },
            ],
        });
        contestsStore.set(docKey(DOMAIN_ID, hiddenContestId), {
            docId: hiddenContestId,
            domainId: DOMAIN_ID,
            title: '隐藏小测',
            rule: 'homework',
            hidden: true,
        });
        contestsStore.set(docKey(DOMAIN_ID, homeworkSetId), {
            docId: homeworkSetId,
            domainId: DOMAIN_ID,
            title: '统一配置作业',
            rule: 'contest',
            setConfig: { purpose: 'homework' },
            hidden: false,
        });
        contestsStore.set(docKey(DOMAIN_ID, examSetId), {
            docId: examSetId,
            domainId: DOMAIN_ID,
            title: '统一配置考试',
            rule: 'contest',
            setConfig: { purpose: 'exam' },
            hidden: false,
        });

        const origGetMulti = contestStub.getMulti;
        contestStub.getMulti = ((domainIdArg: string, filter: Record<string, any> = {}) => {
            const all = [...contestsStore.values()].filter((c) => c.domainId === domainIdArg && matchesSimpleFilter(c, filter));
            let activeProjection: Record<string, number> | null = null;
            const cursor = {
                project(spec: Record<string, number>) {
                    activeProjection = spec;
                    return cursor;
                },
                sort() {
                    return cursor;
                },
                limit() {
                    return cursor;
                },
                skip() {
                    return cursor;
                },
                async toArray() {
                    if (!activeProjection) return all;
                    return all.map((doc) => {
                        const out: Record<string, any> = {};
                        for (const key of Object.keys(activeProjection!)) {
                            if (key === 'setConfig.purpose') {
                                if (doc.setConfig?.purpose !== undefined) {
                                    out.setConfig = { purpose: doc.setConfig.purpose };
                                }
                            } else if (doc[key] !== undefined) {
                                out[key] = doc[key];
                            }
                        }
                        return out;
                    });
                },
            };
            return cursor;
        }) as unknown as typeof contestStub.getMulti;

        try {
            const student = makeActor(1001, []);
            const detail = instantiateHandler(CourseDetailHandler, student);
            await detail.get(DOMAIN_ID, courseId, 'overview');

            const body = detail.response.body;
            expect(Object.hasOwn(body.cdict, hiddenContestId.toHexString())).to.equal(false);
            expect(body.cdict[homeworkSetId.toHexString()]?.setConfig?.purpose).to.equal('homework');
            expect(body.cdict[examSetId.toHexString()]?.setConfig?.purpose).to.equal('exam');
            expect(body.chapters[0]?.tids).to.deep.equal([
                homeworkSetId.toHexString(),
                examSetId.toHexString(),
            ]);
            expect(body.tdoc).to.not.have.property('dag');
            expect(body.tdoc).to.not.have.property('files');
            expect(body.tdoc).to.not.have.property('maintainer');
            expect(body.chapters[0]?.videos).to.deep.equal([]);

            const guest = makeActor(0, [], []);
            const guestDetail = instantiateHandler(CourseDetailHandler, guest);
            await guestDetail.get(DOMAIN_ID, courseId, 'overview');
            expect(guestDetail.response.body.chapters[0]?.tids).to.deep.equal([
                homeworkSetId.toHexString(),
                examSetId.toHexString(),
            ]);
            expect(guestDetail.response.body.chapters[0]?.files).to.deep.equal([]);
            expect(guestDetail.response.body.tdoc).to.not.have.property('dag');
            expect(guestDetail.response.body.tdoc).to.not.have.property('files');
        } finally {
            contestStub.getMulti = origGetMulti;
        }
    });

    it('protects chapters referenced by archived or co-teacher draft collects in postGenerateChapters (#101:T07B-02)', async () => {
        const courseId = new ObjectId('66b700000000000000000c20');
        const mapId = new ObjectId('66b700000000000000000c21');
        const rootNodeId = '66b700000000000000000c22';
        const removedNodeId = '66b700000000000000000c23';
        const newNodeId = '66b700000000000000000c24';

        coursesStore.set(docKey(DOMAIN_ID, courseId), {
            _id: courseId,
            docId: courseId,
            domainId: DOMAIN_ID,
            kind: 'course',
            title: '导图生成收集保护测试',
            owner: TEACHER_A_UID,
            maintainer: [],
            mindmapId: mapId,
            dag: [
                {
                    _id: 4,
                    title: '已有归档或他人草稿收集的章节',
                    requireNids: [],
                    pids: [],
                    sourceMindmapNodeId: removedNodeId,
                },
            ],
        });

        const hydroGlobal = global as unknown as { Hydro: { model: Record<string, unknown> } };
        const prevMindmap = hydroGlobal.Hydro.model.mindmap;
        const prevCollect = { ...collectStub };
        hydroGlobal.Hydro.model.mindmap = {
            getMindmapById: async () => ({ _id: mapId, kind: 'teacher', domainId: DOMAIN_ID, ownerUid: TEACHER_A_UID }),
            canGenerateCourseChaptersFromMindmap: () => true,
            getMindmapSourceForCourse: async () => ({
                title: '导图标题',
                rootNodeId,
                nodes: [
                    { id: newNodeId, parentId: null, title: '保留的新章', order: 0 },
                ],
            }),
            listAllNodes: async () => [],
            listPublicMindmaps: async () => [],
            listTeacherMindmaps: async () => [],
            canBindMindmapToCourse: () => true,
        };
        collectStub.listByCourse = async () => [];
        (collectStub as Record<string, unknown>).listReferencedChapterIdsByCourse = async () => [4];

        try {
            const teacherA = makeActor(TEACHER_A_UID, [PERM.PERM_EDIT_COURSE]);
            const edit = instantiateHandler(CourseEditHandler, teacherA);
            edit.tdoc = coursesStore.get(docKey(DOMAIN_ID, courseId));
            await edit.postGenerateChapters(DOMAIN_ID, courseId);
            const savedDag = coursesStore.get(docKey(DOMAIN_ID, courseId)).dag as Array<{ _id: number }>;
            expect(savedDag.some((node) => node._id === 4)).to.equal(true);
        } finally {
            hydroGlobal.Hydro.model.mindmap = prevMindmap;
            Object.assign(collectStub, prevCollect);
            delete (collectStub as Record<string, unknown>).listReferencedChapterIdsByCourse;
        }
    });
});
