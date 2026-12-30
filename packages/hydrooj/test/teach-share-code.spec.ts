import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    createDraftConfig,
    isRecord,
    PERM,
    PRIV,
    SET_DEFAULT_PERMISSIONS,
    SET_EXPERIENCE_DEFAULTS,
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import { Router } from '@hydrooj/framework';
import { get, param, post, route as routeParam } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import {
    ContestNotFoundError,
    PermissionError,
    PrivilegeError,
    TrainingNotFoundError,
} from '../src/error';
import type { ProblemShareGrantDoc } from '../src/model/problem-share-grant';
import type { TeachCollaboratorDoc } from '../src/model/teach-collaborator';
import type { TeachShareCodeClaimDoc, TeachShareCodeDoc } from '../src/model/teach-share-code';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory } from '../src/service/student-directory';
import { teachRoutes } from './helpers/teach-routes';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown>; ui?: Record<string, unknown> } };
hydroHost.Hydro ||= { model: {}, ui: {} };
hydroHost.Hydro.model ||= {};
hydroHost.Hydro.ui ||= {};
const Module = requireFromTest('module') as {
    _cache: Record<string, NodeModule | undefined>;
};

const DOMAIN = 'share-code-domain';
const OTHER_DOMAIN = 'other-share-domain';
const OWNER_UID = 10;
const MANAGER_UID = 11;
const LIMITED_COLLAB_MGR_UID = 12;
const VIEWER_UID = 13;
const RECIPIENT_UID = 20;
const RECIPIENT_B_UID = 21;
const RECIPIENT_C_UID = 22;
const NO_CREATE_UID = 23;
const ADMIN_UID = 2;
const OTHER_PROBLEM_OWNER = 30;
const TYPE_PROBLEM = 10;
const TYPE_CONTEST = 30;
const TYPE_TRAINING = 40;

const USER_NAMES: Record<number, string> = {
    [OWNER_UID]: '陈老师',
    [MANAGER_UID]: '王管理',
    [LIMITED_COLLAB_MGR_UID]: '受限协管',
    [VIEWER_UID]: '只读助教',
    [RECIPIENT_UID]: '李老师',
    [RECIPIENT_B_UID]: '赵老师',
    [RECIPIENT_C_UID]: '孙老师',
    [NO_CREATE_UID]: '无建权账号',
    [ADMIN_UID]: '系统管理员',
    [OTHER_PROBLEM_OWNER]: '外校出题人',
};

function matchesMongo(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((branch) => isRecord(branch) && matchesMongo(doc, branch))) return false;
            continue;
        }
        if (key === '$and' && Array.isArray(expected)) {
            if (!expected.every((branch) => isRecord(branch) && matchesMongo(doc, branch))) return false;
            continue;
        }
        const actual = doc[key];
        if (isRecord(expected) && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
            for (const [op, rhs] of Object.entries(expected)) {
                if (op === '$lt') {
                    if (typeof actual !== 'number' || typeof rhs !== 'number' || actual >= rhs) return false;
                } else if (op === '$gt') {
                    if (actual instanceof Date && rhs instanceof Date) {
                        if (actual.getTime() <= rhs.getTime()) return false;
                    } else if (typeof actual !== 'number' || typeof rhs !== 'number' || actual <= rhs) {
                        return false;
                    }
                } else if (op === '$nin' && Array.isArray(rhs)) {
                    const list = Array.isArray(actual) ? actual : [actual];
                    if (list.some((item) => rhs.includes(item))) return false;
                } else if (op === '$in' && Array.isArray(rhs)) {
                    const hit = rhs.some((item) =>
                        item instanceof ObjectId && actual instanceof ObjectId ? item.equals(actual) : item === actual,
                    );
                    if (!hit) return false;
                } else if (op === '$ne') {
                    if (actual === rhs) return false;
                } else if (op === '$exists') {
                    if ((actual !== undefined) !== Boolean(rhs)) return false;
                }
            }
            continue;
        }
        if (Array.isArray(actual) && !Array.isArray(expected)) {
            if (!actual.includes(expected)) return false;
            continue;
        }
        if (expected instanceof ObjectId && actual instanceof ObjectId) {
            if (!expected.equals(actual)) return false;
        } else if (expected instanceof Date && actual instanceof Date) {
            if (expected.getTime() !== actual.getTime()) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function applyMongoUpdate(doc: Record<string, unknown>, update: Record<string, Record<string, unknown>>) {
    if (update.$set) {
        for (const [key, value] of Object.entries(update.$set)) {
            doc[key] = value;
        }
    }
    if (update.$unset) {
        for (const key of Object.keys(update.$unset)) {
            delete doc[key];
        }
    }
    if (update.$inc) {
        for (const [key, delta] of Object.entries(update.$inc)) {
            doc[key] = Number(doc[key] ?? 0) + Number(delta);
        }
    }
    if (update.$addToSet) {
        for (const [key, value] of Object.entries(update.$addToSet)) {
            const list = Array.isArray(doc[key]) ? [...(doc[key] as unknown[])] : [];
            if (!list.includes(value)) list.push(value);
            doc[key] = list;
        }
    }
    if (update.$pull) {
        for (const [key, value] of Object.entries(update.$pull)) {
            const list = Array.isArray(doc[key]) ? (doc[key] as unknown[]) : [];
            doc[key] = list.filter((item) => item !== value);
        }
    }
}

function cloneValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as unknown as T;
    if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = cloneValue(v);
        }
        return out as T;
    }
    return value;
}

function createInMemoryColl<T extends { _id: ObjectId }>(uniqueKey?: (doc: T) => string) {
    const rows: T[] = [];
    const indexes: Array<{ key: Record<string, number>; options: Record<string, unknown> }> = [];
    return {
        rows,
        indexes,
        async createIndex(key: Record<string, number>, options: Record<string, unknown> = {}) {
            indexes.push({ key, options });
            return String(options.name || 'idx');
        },
        async findOne(filter: Record<string, unknown>) {
            const found = rows.find((row) => matchesMongo(row as unknown as Record<string, unknown>, filter));
            return found ? cloneValue(found) : null;
        },
        find(filter: Record<string, unknown>) {
            let matched = rows.filter((row) => matchesMongo(row as unknown as Record<string, unknown>, filter));
            return {
                sort(spec: Record<string, 1 | -1>) {
                    const entries = Object.entries(spec);
                    matched = [...matched].sort((a, b) => {
                        for (const [field, dir] of entries) {
                            const av = (a as unknown as Record<string, unknown>)[field];
                            const bv = (b as unknown as Record<string, unknown>)[field];
                            const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
                            const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
                            if (an !== bn) return (an - bn) * dir;
                        }
                        return 0;
                    });
                    return this;
                },
                async toArray() {
                    return matched.map((row) => cloneValue(row));
                },
            };
        },
        async insertOne(doc: T) {
            if (uniqueKey) {
                const key = uniqueKey(doc);
                if (rows.some((row) => uniqueKey(row) === key)) {
                    const err = new Error('E11000 duplicate key') as Error & { code: number };
                    err.code = 11000;
                    throw err;
                }
            }
            rows.push(cloneValue(doc));
            return { insertedId: doc._id };
        },
        async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) {
            const found = rows.find((row) => matchesMongo(row as unknown as Record<string, unknown>, filter));
            if (!found) return null;
            applyMongoUpdate(found as unknown as Record<string, unknown>, update);
            return cloneValue(found);
        },
        async updateOne(
            filter: Record<string, unknown>,
            update: Record<string, Record<string, unknown>>,
            options?: { upsert?: boolean },
        ) {
            const found = rows.find((row) => matchesMongo(row as unknown as Record<string, unknown>, filter));
            if (found) {
                applyMongoUpdate(found as unknown as Record<string, unknown>, update);
                return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
            }
            if (options?.upsert) {
                const inserted = { ...(update.$setOnInsert ?? {}), ...(update.$set ?? {}) } as unknown as T;
                rows.push(cloneValue(inserted));
                return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        },
        async deleteMany(filter: Record<string, unknown>) {
            let deleted = 0;
            for (let i = rows.length - 1; i >= 0; i -= 1) {
                if (matchesMongo(rows[i] as unknown as Record<string, unknown>, filter)) {
                    rows.splice(i, 1);
                    deleted += 1;
                }
            }
            return { deletedCount: deleted };
        },
    };
}

// Fixtures
const contests = new Map<string, Record<string, unknown>>();
const trainings = new Map<string, Record<string, unknown>>();
const problems = new Map<string, Record<string, unknown>>();
const systemStore = new Map<string, unknown>();
const oplogEntries: Array<{ type: string; data: unknown }> = [];
const rateLimitCalls: Array<{ key: string; period: number; max: number }> = [];
const syncVerifyCalls: Array<{ domainId: string; containerId: ObjectId; pids: number[]; verifiers: number[] }> = [];
const invalidatedLockouts: Array<{ domainId: string; uid: number }> = [];
let failNextAddDraft = false;
let failNextTrainingAdd = false;

function problemKey(domainId: string, docId: number): string {
    return `${domainId}:${docId}`;
}

function putProblem(domainId: string, docId: number, fields: Record<string, unknown> = {}) {
    problems.set(problemKey(domainId, docId), {
        domainId,
        docType: TYPE_PROBLEM,
        docId,
        pid: `P${docId}`,
        title: `题目${docId}`,
        owner: OWNER_UID,
        hidden: false,
        problemKind: 'programming',
        ...fields,
    });
}

function putContest(domainId: string, fields: Record<string, unknown> = {}): ObjectId {
    const id = new ObjectId();
    const doc = {
        _id: id,
        docId: id,
        domainId,
        docType: TYPE_CONTEST,
        owner: OWNER_UID,
        maintainer: [] as number[],
        rule: 'homework',
        title: '数据结构作业',
        content: '作业说明',
        pids: [101],
        beginAt: new Date('2026-12-20T00:00:00Z'),
        endAt: new Date('2026-12-30T00:00:00Z'),
        penaltySince: new Date('2026-12-28T00:00:00Z'),
        participantScopeMode: 'groups',
        participantGroupIds: [new ObjectId()],
        ...fields,
    };
    contests.set(id.toHexString(), doc);
    return id;
}

function putPractice(domainId: string, fields: Record<string, unknown> = {}): ObjectId {
    const id = new ObjectId();
    const doc = {
        _id: id,
        docId: id,
        domainId,
        docType: TYPE_TRAINING,
        owner: OWNER_UID,
        maintainer: [] as number[],
        kind: 'problem_set',
        title: '链表练习集',
        description: '练习简介',
        content: '练习正文',
        dag: [{ _id: 1, title: '第一阶段', requireNids: [], pids: [101] }],
        problemSetAudience: { public: false, groupIds: [new ObjectId().toHexString()] },
        ...fields,
    };
    trainings.set(id.toHexString(), doc);
    return id;
}

interface TestActor {
    _id: number;
    uname: string;
    hasPerm: (...perms: bigint[]) => boolean;
    hasPriv: (...privs: number[]) => boolean;
    own: (doc: { owner?: number; maintainer?: number[] }, exact?: boolean) => boolean;
    _problemAclLoaded: boolean;
    _problemAclDomainId: string;
    _pidNamespaceAclLoaded: boolean;
    _pidNamespaceAclDomainId: string;
    _permitPids: Set<number>;
    _authoredPids: Set<number>;
    _maintainedPids: Set<number>;
    _dataContributionPids: Set<number>;
    _tagContributionPids: Set<number>;
    _aclFencedPids: Set<number>;
    _ownsLegacyProblems: boolean;
    _shareGrantPids: Set<number>;
    _managedContainerPids: Set<number>;
    _managedContainerPidsLoaded: boolean;
    _pidNamespaceAuthorIds: Set<string>;
    _pidNamespaceManagerIds: Set<string>;
    _pidNamespaceEditAllIds: Set<string>;
}

function makeActor(uid: number, perms: readonly bigint[], privs: readonly number[] = [PRIV.PRIV_USER_PROFILE]): TestActor {
    let permMask = 0n;
    for (const perm of perms) permMask |= perm;
    let privMask = 0;
    for (const priv of privs) privMask |= priv;
    return {
        _id: uid,
        uname: USER_NAMES[uid] ?? `用户${uid}`,
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => (permMask & perm) === perm),
        hasPriv: (...wanted: number[]) => wanted.some((priv) => (privMask & priv) === priv),
        own: (doc, exact) => (exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer ?? []).includes(uid)),
        _problemAclLoaded: true,
        _problemAclDomainId: DOMAIN,
        _pidNamespaceAclLoaded: true,
        _pidNamespaceAclDomainId: DOMAIN,
        _permitPids: new Set(),
        _authoredPids: new Set(),
        _maintainedPids: new Set(),
        _dataContributionPids: new Set(),
        _tagContributionPids: new Set(),
        _aclFencedPids: new Set(),
        _ownsLegacyProblems: false,
        _shareGrantPids: new Set(),
        _managedContainerPids: new Set(),
        _managedContainerPidsLoaded: true,
        _pidNamespaceAuthorIds: new Set(),
        _pidNamespaceManagerIds: new Set(),
        _pidNamespaceEditAllIds: new Set(),
    };
}

const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];
function installStub(relativePath: string, exports: Record<string, unknown>): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: Module._cache[resolved] });
    const entry = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports,
        children: [],
        paths: [],
    } as NodeModule;
    Module._cache[resolved] = entry;
    requireFromTest.cache[resolved] = entry;
}

const contestApi = {
    RULES: {
        acm: {},
        oi: {},
        ioi: {},
        ledo: {},
        strictioi: {},
        exam: {},
        contest: {},
        homework: { hidden: true },
    },
    async get(domainId: string, id: ObjectId) {
        const doc = contests.get(id.toHexString());
        if (!doc || doc.domainId !== domainId) throw new ContestNotFoundError(domainId, id);
        return cloneValue(doc);
    },
    async addDraft(domainId: string, owner: number, purpose: string, title: string) {
        if (failNextAddDraft) {
            failNextAddDraft = false;
            throw new Error('simulated addDraft failure');
        }
        const id = new ObjectId();
        contests.set(id.toHexString(), {
            _id: id,
            docId: id,
            domainId,
            docType: TYPE_CONTEST,
            owner,
            title,
            rule: purpose,
            pids: [],
            content: '',
            assign: [],
            rated: false,
            attend: 0,
            setConfig: createDraftConfig(purpose as 'homework' | 'exam' | 'contest'),
        });
        return id;
    },
    async edit(domainId: string, id: ObjectId, $set: Record<string, unknown>) {
        const doc = contests.get(id.toHexString());
        if (!doc || doc.domainId !== domainId) throw new ContestNotFoundError(domainId, id);
        Object.assign(doc, cloneValue($set));
        return cloneValue(doc);
    },
};

const trainingApi = {
    getPids(dag: Array<{ pids?: number[] }>) {
        return Array.from(new Set(dag.flatMap((node) => node.pids ?? [])));
    },
    async get(domainId: string, id: ObjectId) {
        const doc = trainings.get(id.toHexString());
        if (!doc || doc.domainId !== domainId) throw new TrainingNotFoundError(domainId, id);
        return cloneValue(doc);
    },
    async add(
        domainId: string,
        title: string,
        content: string,
        owner: number,
        dag: unknown[],
        description: string,
        pin: number,
        extra: Record<string, unknown>,
    ) {
        if (failNextTrainingAdd) {
            failNextTrainingAdd = false;
            throw new Error('simulated training.add failure');
        }
        const id = new ObjectId();
        trainings.set(id.toHexString(), {
            _id: id,
            docId: id,
            domainId,
            docType: TYPE_TRAINING,
            title,
            content,
            owner,
            dag: cloneValue(dag),
            description,
            pin,
            attend: 0,
            ...cloneValue(extra),
        });
        return id;
    },
    async edit(domainId: string, id: ObjectId, $set: Record<string, unknown>) {
        const doc = trainings.get(id.toHexString());
        if (!doc || doc.domainId !== domainId) throw new TrainingNotFoundError(domainId, id);
        Object.assign(doc, cloneValue($set));
        return cloneValue(doc);
    },
};

function matchesProblemFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$and)) {
        return filter.$and.every((clause) => isRecord(clause) && matchesProblemFilter(doc, clause));
    }
    if (Array.isArray(filter.$or)) {
        return filter.$or.some((clause) => isRecord(clause) && matchesProblemFilter(doc, clause));
    }
    for (const [key, expected] of Object.entries(filter)) {
        if (key === 'schoolBank.sharedAt') {
            const exists = isRecord(doc.schoolBank) && doc.schoolBank.sharedAt instanceof Date;
            if (isRecord(expected) && '$exists' in expected && exists !== Boolean(expected.$exists)) return false;
            continue;
        }
        if (key === 'aclMutationLocks.uid') continue;
        if (!matchesMongo(doc, { [key]: expected })) return false;
    }
    return true;
}

const documentApi = {
    TYPE_PROBLEM,
    TYPE_CONTEST,
    TYPE_TRAINING,
    getMulti(domainId: string, docType: number, query: Record<string, unknown>) {
        const rows = [...problems.values()].filter(
            (doc) => doc.domainId === domainId && docType === TYPE_PROBLEM && matchesProblemFilter(doc, query),
        );
        return {
            project() { return this; },
            sort() { return this; },
            limit() { return this; },
            async toArray() {
                return rows.map((row) => cloneValue(row));
            },
        };
    },
    async count(domainId: string, docType: number, query: Record<string, unknown>) {
        const rows = [...problems.values()].filter(
            (doc) => doc.domainId === domainId && docType === TYPE_PROBLEM && matchesProblemFilter(doc, query),
        );
        return rows.length;
    },
    async deleteOne(domainId: string, docType: number, id: ObjectId) {
        if (docType === TYPE_TRAINING) {
            const doc = trainings.get(id.toHexString());
            if (doc && doc.domainId === domainId) trainings.delete(id.toHexString());
        }
        return { deletedCount: 1 };
    },
    async deleteMultiStatus() {
        return { deletedCount: 0 };
    },
    coll: {
        find: () => ({ toArray: async () => [] }),
    },
};

const liveUsers = new Map<number, TestActor>();
const userApi = {
    async getById(domainId: string, uid: number) {
        return domainId === DOMAIN ? liveUsers.get(uid) ?? null : null;
    },
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) {
            const uname = USER_NAMES[uid];
            if (uname) out[uid] = { _id: uid, uname };
        }
        return out;
    },
};

const systemApi = {
    get(key: string) {
        return systemStore.get(key);
    },
    async set(key: string, value: unknown) {
        systemStore.set(key, cloneValue(value));
    },
};

const oplogApi = {
    async log(_handler: unknown, type: string, data: unknown) {
        oplogEntries.push({ type, data: cloneValue(data) });
        return new ObjectId();
    },
};

class ShareCodeTestHandler {
    user!: TestActor;

    domain = { _id: DOMAIN };

    response: { body?: unknown; template: string | null; headers: Record<string, string>; addHeader: (k: string, v: string) => void } = {
        template: null,
        headers: {},
        addHeader(k: string, v: string) {
            this.headers[k] = v;
        },
    };

    request = {
        json: true,
        method: 'GET',
        body: {} as Record<string, unknown>,
        query: {} as Record<string, unknown>,
        params: {} as Record<string, string>,
        headers: {} as Record<string, string>,
    };

    args: Record<string, unknown> = {};

    session: Record<string, unknown> = {};

    ctx: Record<string, unknown> = {};

    checkPerm(...perms: bigint[]) {
        if (!this.user.hasPerm(...perms)) throw new PermissionError(...perms);
    }

    checkPriv(...privs: number[]) {
        if (!this.user.hasPriv(...privs)) throw new PrivilegeError(...privs);
    }

    async limitRate(key: string, period: number, max: number) {
        rateLimitCalls.push({ key, period, max });
    }
}

installStub('../src/model/contest.ts', { __esModule: true, ...contestApi, default: contestApi });
installStub('../src/model/training.ts', { __esModule: true, ...trainingApi, default: trainingApi });
installStub('../src/model/document.ts', { __esModule: true, ...documentApi, default: documentApi });
installStub('../src/model/user.ts', { __esModule: true, ...userApi, default: userApi });
installStub('../src/model/system.ts', { __esModule: true, ...systemApi, default: systemApi });
installStub('../src/model/oplog.ts', { __esModule: true, ...oplogApi, default: oplogApi });
installStub('../src/service/db.ts', { __esModule: true, default: { collection: () => ({}) } });
installStub('../src/service/bus.ts', { __esModule: true, default: { parallel: async () => undefined, on: () => undefined } });
installStub('../src/service/server.ts', {
    Handler: ShareCodeTestHandler,
    param,
    post,
    get,
    route: routeParam,
    Types,
});

const problemShareGrant = requireFromTest('../src/model/problem-share-grant.ts') as typeof import('../src/model/problem-share-grant');
const teachCollaborator = requireFromTest('../src/model/teach-collaborator.ts') as typeof import('../src/model/teach-collaborator');
const teachShareCode = requireFromTest('../src/model/teach-share-code.ts') as typeof import('../src/model/teach-share-code');
const teachShare = requireFromTest('../src/model/teach-share.ts') as typeof import('../src/model/teach-share');
const problemAccess = requireFromTest('../src/model/problem-access.ts') as typeof import('../src/model/problem-access');
const shareCodeHandler = requireFromTest('../src/handler/teach-share-code.ts');
const { routeNamed } = teachRoutes<ShareCodeTestHandler>(shareCodeHandler);

let codesColl: ReturnType<typeof createInMemoryColl<TeachShareCodeDoc>>;
let claimsColl: ReturnType<typeof createInMemoryColl<TeachShareCodeClaimDoc>>;
let grantsColl: ReturnType<typeof createInMemoryColl<ProblemShareGrantDoc>>;
let collabColl: ReturnType<typeof createInMemoryColl<TeachCollaboratorDoc>>;
let currentNow: Date;

async function callHandler(
    routeName: string,
    method: 'get' | 'post',
    actor: TestActor,
    params: Record<string, unknown> = {},
    body: Record<string, unknown> = {},
    domainId = DOMAIN,
) {
    const route = routeNamed(routeName);
    const handler = new route.HandlerClass();
    handler.user = actor;
    handler.domain = { _id: domainId };
    handler.response = {
        template: null,
        headers: {},
        addHeader(k: string, v: string) {
            this.headers[k] = v;
        },
    };
    handler.request = {
        json: true,
        method: method.toUpperCase(),
        body: { ...body },
        query: {},
        params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
        headers: {},
    };
    handler.args = { domainId, ...params, ...body };
    for (const extra of route.extras) {
        if (typeof extra === 'number') handler.checkPriv(extra);
        else if (typeof extra === 'bigint') handler.checkPerm(extra);
    }
    await (handler as unknown as Record<string, (args: Record<string, unknown>) => Promise<void>>)[method](handler.args);
    return handler.response;
}

async function rejectionOf(fn: () => Promise<unknown>): Promise<Error> {
    try {
        await fn();
    } catch (error) {
        return error as Error;
    }
    throw new Error('expected rejection');
}

after(() => {
    teachShareCode.setTeachShareCodeTestOverrides(null);
    problemShareGrant.setProblemShareGrantCollectionForTest(null);
    teachCollaborator.setTeachCollaboratorCollectionForTest(null);
    for (const item of replaced) {
        if (item.previous) {
            Module._cache[item.resolved] = item.previous;
            requireFromTest.cache[item.resolved] = item.previous;
        } else {
            delete Module._cache[item.resolved];
            delete requireFromTest.cache[item.resolved];
        }
    }
});

beforeEach(() => {
    contests.clear();
    trainings.clear();
    problems.clear();
    systemStore.clear();
    liveUsers.clear();
    for (const uid of Object.keys(USER_NAMES).map(Number)) liveUsers.set(uid, makeActor(uid, [PERM.PERM_VIEW]));
    liveUsers.set(OWNER_UID, makeActor(OWNER_UID, [
        PERM.PERM_VIEW, PERM.PERM_EDIT_HOMEWORK_SELF, PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_TRAINING_SELF,
    ]));
    oplogEntries.length = 0;
    rateLimitCalls.length = 0;
    syncVerifyCalls.length = 0;
    invalidatedLockouts.length = 0;
    failNextAddDraft = false;
    failNextTrainingAdd = false;
    currentNow = new Date('2026-12-25T10:00:00.000Z');

    codesColl = createInMemoryColl<TeachShareCodeDoc>((doc) => `${doc.domainId}:${doc.digest}`);
    claimsColl = createInMemoryColl<TeachShareCodeClaimDoc>();
    grantsColl = createInMemoryColl<ProblemShareGrantDoc>((doc) => `${doc.domainId}:${doc.pid}:${doc.granteeUid}`);
    collabColl = createInMemoryColl<TeachCollaboratorDoc>((doc) => `${doc.domainId}:${doc.docType}:${doc.docId.toHexString()}:${doc.uid}`);

    teachShareCode.setTeachShareCodeTestOverrides({
        codes: codesColl as any,
        claims: claimsColl as any,
        now: () => currentNow,
    });
    problemShareGrant.setProblemShareGrantCollectionForTest(grantsColl as any);
    teachCollaborator.setTeachCollaboratorCollectionForTest(collabColl as any);

    hydroHost.Hydro!.model!.problemShareGrant = problemShareGrant.default;
    hydroHost.Hydro!.model!.permits = {
        async loadAclForUser() {
            return {
                permitPids: new Set<number>(),
                authoredPids: new Set<number>(),
                maintainedPids: new Set<number>(),
                dataContributionPids: new Set<number>(),
                tagContributionPids: new Set<number>(),
                fencedPids: new Set<number>(),
                ownsLegacyProblems: false,
            };
        },
        async syncContainerVerifiers(domainId: string, containerId: ObjectId, pids: number[], verifiers: number[]) {
            syncVerifyCalls.push({ domainId, containerId, pids: [...pids], verifiers: [...verifiers] });
            return { added: verifiers.length, removed: 0 };
        },
    };
    hydroHost.Hydro!.model!.pidNamespaces = {
        async loadAclForUser() {
            return {
                authorNamespaceIds: new Set<string>(),
                managerNamespaceIds: new Set<string>(),
                editAllNamespaceIds: new Set<string>(),
            };
        },
    };
    hydroHost.Hydro!.model!.vigilguard = {
        invalidateLockoutCache(domainId: string, uid: number) {
            invalidatedLockouts.push({ domainId, uid });
        },
    };
    hydroHost.Hydro!.model!.problem = {
        refreshProblemAcl: problemAccess.refreshProblemAcl,
        assertProblemAclDomain: problemAccess.assertProblemAclDomain,
    };
});

describe('teach dual-mode share codes (copy + collaborate)', { concurrency: false }, () => {
    it('ensures indexes and lazily initializes independent HMAC keys without ever storing plaintext', async () => {
        await teachShareCode.ensureIndexes();
        expect(codesColl.indexes.map((idx) => idx.key)).to.deep.equal([
            { domainId: 1, digest: 1 },
            { domainId: 1, docType: 1, docId: 1, createdAt: -1 },
            { domainId: 1, status: 1, expiresAt: 1 },
        ]);
        expect(codesColl.indexes[0].options.unique).to.equal(true);
        expect(claimsColl.indexes.map((idx) => idx.key)).to.deep.equal([
            { domainId: 1, codeId: 1, claimedAt: -1 },
        ]);

        putProblem(DOMAIN, 101, { hidden: false });
        const hwId = putContest(DOMAIN, { rule: 'homework', pids: [101] });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]);

        const res = await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 3,
            note: '发给隔壁班老师',
        });
        expect(res.headers['Cache-Control']).to.equal('no-store');
        const body = res.body as { code: string; sharePath: string; item: Record<string, unknown> };
        expect(body.code).to.match(/^KT-[A-Z0-9]{4}(?:-[A-Z0-9]{4}){4}$/);
        expect(body.sharePath).to.equal(`/teach/share/${body.code}`);
        expect(systemStore.has('teach.shareCodeHmacKeys')).to.equal(true);
        expect(codesColl.rows).to.have.lengthOf(1);
        const stored = JSON.stringify(codesColl.rows[0]);
        expect(stored).to.not.include(body.code);
        expect(stored).to.not.include(body.code.replaceAll('-', ''));
        expect(codesColl.rows[0].digest).to.match(/^[0-9a-f]{64}$/);
        expect(codesColl.rows[0].hint).to.equal(codesColl.rows[0].digest.slice(-8));
        // Oplog must never contain plaintext code
        expect(oplogEntries).to.have.lengthOf(1);
        expect(oplogEntries[0].type).to.equal('teach.share_code.create');
        expect(JSON.stringify(oplogEntries[0])).to.not.include(body.code);
    });

    it('returns only the selected code to its current creator without using quota or leaking secrets to lists or audit', async () => {
        const hwId = putContest(DOMAIN, { pids: [] });
        const params = { type: 'homework', id: hwId.toHexString() };
        const owner = liveUsers.get(OWNER_UID)!;
        const admin = makeActor(ADMIN_UID, [PERM.PERM_EDIT_HOMEWORK]);
        const [created, second] = await Promise.all([1, 2].map(async (maxUses) => {
            const res = await callHandler('teach_share_codes', 'post', owner, params, { mode: 'copy', maxUses });
            return res.body as { code: string; sharePath: string; item: { _id: string; canReveal: boolean } };
        }));
        const target = { ...params, codeId: created.item._id };
        const reveal = (actor: TestActor, route = target, domain = DOMAIN) =>
            callHandler('teach_share_code_reveal', 'post', actor, route, {}, domain);
        const stored = codesColl.rows.find((row) => row._id.toHexString() === target.codeId)!;
        expect(stored.sealedCode?.version).to.equal(1);
        expect(created.item.canReveal).to.equal(true);
        const list = await teachShareCode.listShareCodesForContainer(DOMAIN, owner, 'homework', hwId);
        expect(list.codes.every((row) => row.canReveal && !row.legacyDigestOnly)).to.equal(true);
        const publicJson = JSON.stringify(list);
        expect(publicJson).not.to.include(created.code);
        expect(publicJson).not.to.include(second.code);
        expect(publicJson).not.to.include(stored.sealedCode!.ciphertext);
        expect(publicJson).not.to.include(stored.digest);

        const ring = systemStore.get('teach.shareCodeHmacKeys') as { current: number; keys: Record<string, string> };
        ring.current = 2;
        ring.keys[2] = 'ab'.repeat(32);
        for (const item of [created, second, created]) {
            const result = await reveal(owner, { ...params, codeId: item.item._id });
            expect(result.headers['Cache-Control']).to.equal('no-store');
            expect(result.body).to.deep.equal({ code: item.code, sharePath: item.sharePath });
        }
        expect(codesColl.rows.map((row) => row.usedCount)).to.deep.equal([0, 0]);
        expect(claimsColl.rows).to.have.lengthOf(0);
        expect(oplogEntries.filter((entry) => entry.type === 'teach.share_code.reveal')).to.have.lengthOf(3);
        expect(JSON.stringify(oplogEntries)).not.to.include(created.code);
        const adminList = await teachShareCode.listShareCodesForContainer(DOMAIN, admin, 'homework', hwId);
        expect(adminList.codes.some((row) => row.canReveal)).to.equal(false);
        for (const fn of [
            () => reveal(admin),
            () => reveal(owner, { ...target, id: putContest(DOMAIN).toHexString() }),
            () => reveal(owner, target, OTHER_DOMAIN),
        ]) expect((await rejectionOf(fn)).name).to.equal('NotFoundError');

        const original = stored.sealedCode;
        stored.sealedCode = codesColl.rows.find((row) => row._id.toHexString() === second.item._id)!.sealedCode;
        await rejectionOf(() => reveal(owner));
        stored.sealedCode = original;
        liveUsers.set(OWNER_UID, makeActor(OWNER_UID, [PERM.PERM_VIEW]));
        expect((await rejectionOf(() => reveal(owner))).name).to.equal('NotFoundError');
        const recipient = makeActor(RECIPIENT_UID, [PERM.PERM_CREATE_HOMEWORK]);
        const claim = () => teachShareCode.claimShareCode(DOMAIN, recipient, created.code);
        expect((await rejectionOf(claim)).name).to.equal('NotFoundError');
        expect(stored.usedCount).to.equal(0);
        liveUsers.set(OWNER_UID, owner);
        await claim();
        expect(stored.usedCount).to.equal(1);
        expect((await rejectionOf(() => reveal(owner))).name).to.equal('NotFoundError');
    });

    it('blocks shared copies of a conflicting ACM draft before consuming a use or granting a hidden question', async () => {
        putProblem(DOMAIN, 102, { owner: OWNER_UID, hidden: true });
        const setConfig = createDraftConfig('homework');
        const id = putContest(DOMAIN, { pids: [102], setConfig });
        const owner = liveUsers.get(OWNER_UID)!;
        const recipient = makeActor(RECIPIENT_UID, [
            PERM.PERM_VIEW, PERM.PERM_CREATE_HOMEWORK, PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_PROBLEM,
        ]);
        const { code } = await teachShareCode.createShareCode({
            domainId: DOMAIN, actor: owner, type: 'homework', id, mode: 'copy', maxUses: 1,
            grantOwnHidden: true, expectedOwnDocIds: [102],
        });
        const original = structuredClone(setConfig.settings);
        setConfig.settings.codePolicy = 'acm';
        setConfig.settings.draw = { ...setConfig.settings.draw, enabled: true, quotas: { programming: 1 } };
        const claim = () => teachShareCode.claimShareCode(DOMAIN, recipient, code);
        expect((await rejectionOf(claim)).name).to.equal('ValidationError');
        expect((await rejectionOf(() => teachShareCode.previewShareCode(DOMAIN, recipient, code))).name).to.equal('ValidationError');
        expect(codesColl.rows[0].usedCount).to.equal(0);
        expect(grantsColl.rows).to.have.length(0);
        expect(contests.size).to.equal(1);
        setConfig.settings = original;
        await claim();
        expect(codesColl.rows[0].usedCount).to.equal(1);
        expect(grantsColl.rows).to.have.length(1);
    });

    it('requires domain access or the global domain privilege alongside the copy grant', async () => {
        const hwId = putContest(DOMAIN, { pids: [] });
        const owner = liveUsers.get(OWNER_UID)!;
        const { code } = await teachShareCode.createShareCode({
            domainId: DOMAIN, actor: owner, type: 'homework', id: hwId, mode: 'copy', maxUses: 1,
        });
        const record = codesColl.rows[0];
        const recipient = makeActor(RECIPIENT_UID, [PERM.PERM_VIEW, PERM.PERM_CREATE_HOMEWORK]);
        const reveal = () => teachShareCode.revealShareCode(DOMAIN, owner, 'homework', hwId, record._id);
        const preview = () => teachShareCode.previewShareCode(DOMAIN, recipient, code);
        const claim = () => teachShareCode.claimShareCode(DOMAIN, recipient, code);

        liveUsers.set(OWNER_UID, makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]));
        for (const fn of [reveal, preview, claim]) expect((await rejectionOf(fn)).name).to.equal('NotFoundError');
        expect(record.usedCount).to.equal(0);
        expect(record.claimedByUids).to.deep.equal([]);
        expect(claimsColl.rows).to.have.lengthOf(0);
        expect(contests.size).to.equal(1);

        const globalAccess = [PRIV.PRIV_USER_PROFILE, PRIV.PRIV_VIEW_ALL_DOMAIN];
        liveUsers.set(OWNER_UID, makeActor(OWNER_UID, [], globalAccess));
        expect((await rejectionOf(claim)).name).to.equal('NotFoundError');
        liveUsers.set(OWNER_UID, makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF], globalAccess));
        expect((await reveal()).code).to.equal(code);
        expect((await preview()).mode).to.equal('copy');
        await claim();
        expect(record.usedCount).to.equal(1);
    });

    it('keeps digest-only codes redeemable and revocable, with no recovery or permission grandfathering', async () => {
        const hwId = putContest(DOMAIN, { pids: [] });
        const owner = liveUsers.get(OWNER_UID)!;
        const { code } = await teachShareCode.createShareCode({
            domainId: DOMAIN, actor: owner, type: 'homework', id: hwId, mode: 'copy', maxUses: 2,
        });
        const record = codesColl.rows[0];
        delete record.sealedCode;
        const list = await teachShareCode.listShareCodesForContainer(DOMAIN, owner, 'homework', hwId);
        expect(list.codes[0]).to.include({ legacyDigestOnly: true, canReveal: false, canRevoke: true });
        const reveal = () => teachShareCode.revealShareCode(DOMAIN, owner, 'homework', hwId, record._id);
        expect((await rejectionOf(reveal)).name).to.equal('NotFoundError');
        const recipient = makeActor(RECIPIENT_UID, [PERM.PERM_CREATE_HOMEWORK]);
        const claim = () => teachShareCode.claimShareCode(DOMAIN, recipient, code);
        liveUsers.delete(OWNER_UID);
        expect((await rejectionOf(claim)).name).to.equal('NotFoundError');
        expect(record.usedCount).to.equal(0);
        liveUsers.set(OWNER_UID, owner);
        await claim();
        expect(record.usedCount).to.equal(1);
        await teachShareCode.revokeShareCode(DOMAIN, owner, 'homework', hwId, record._id);
        expect(record.status).to.equal('revoked');
        expect(record.sealedCode).to.equal(undefined);
    });

    it('does not generate a replacement key for missing or malformed saved keys', async () => {
        const id = putContest(DOMAIN, { pids: [] });
        const actor = liveUsers.get(OWNER_UID)!;
        const input = { domainId: DOMAIN, actor, type: 'homework' as const, id, mode: 'copy', maxUses: 1 };
        await teachShareCode.createShareCode(input);
        const field = 'teach.shareCodeHmacKeys';
        systemStore.delete(field);
        const reveal = () => teachShareCode.revealShareCode(DOMAIN, actor, 'homework', id, codesColl.rows[0]._id);
        expect((await rejectionOf(reveal)).message).to.include('key ring missing');
        expect(systemStore.has(field)).to.equal(false);
        systemStore.set(field, { current: 1, keys: {} });
        expect((await rejectionOf(() => teachShareCode.createShareCode(input))).message).to.include('Invalid teach share code key ring');
        expect(systemStore.get(field)).to.deep.equal({ current: 1, keys: {} });
        expect(codesColl.rows).to.have.lengthOf(1);
    });

    it('requires the full current grant for a multi-use code and preserves earlier claims after partial issuer revocation', async () => {
        const hwId = putContest(DOMAIN, { pids: [] });
        const issuer = liveUsers.get(LIMITED_COLLAB_MGR_UID)!;
        const setRights = async (caps: TeachCollaboratorCapability[]) => teachCollaborator.upsertCollaborator({
            domainId: DOMAIN, docType: TYPE_CONTEST, docId: hwId, uid: issuer._id, capabilities: caps,
            syncProblemVerify: false, source: 'direct', actorUid: OWNER_UID,
        });
        const granted: TeachCollaboratorCapability[] = ['view_set', 'view_grades', 'export_student_papers'];
        await setRights([...granted, 'manage_collaborators']);
        const { code } = await teachShareCode.createShareCode({
            domainId: DOMAIN, actor: issuer, type: 'homework', id: hwId, mode: 'collaborate', maxUses: 3,
            collabConfig: { preset: 'custom', capabilities: granted, syncProblemVerify: false },
        });
        const record = codesColl.rows[0];
        const reveal = () => teachShareCode.revealShareCode(DOMAIN, issuer, 'homework', hwId, record._id);
        const first = liveUsers.get(RECIPIENT_UID)!;
        const second = liveUsers.get(RECIPIENT_B_UID)!;
        const preview = () => teachShareCode.previewShareCode(DOMAIN, second, code);
        const claim = () => teachShareCode.claimShareCode(DOMAIN, second, code);
        expect((await reveal()).code).to.equal(code);
        await teachShareCode.claimShareCode(DOMAIN, first, code);
        await preview();
        await setRights(['view_set', 'view_grades', 'manage_collaborators']);
        for (const fn of [reveal, preview, claim]) expect((await rejectionOf(fn)).name).to.equal('NotFoundError');
        expect(record.usedCount).to.equal(1);
        expect(record.claimedByUids).to.deep.equal([RECIPIENT_UID]);
        expect(claimsColl.rows).to.have.lengthOf(1);
        expect((await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, hwId, first._id))?.capabilities).to.have.members(granted);
        expect(await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, hwId, second._id)).to.equal(null);
        const list = await teachShareCode.listShareCodesForContainer(DOMAIN, issuer, 'homework', hwId);
        expect(list.codes[0]).to.include({ canReveal: false, canRevoke: true });

        // A collaborator can retain the entire grant after losing domain access.
        await setRights([...granted, 'manage_collaborators']);
        liveUsers.set(issuer._id, makeActor(issuer._id, []));
        for (const fn of [reveal, preview, claim]) expect((await rejectionOf(fn)).name).to.equal('NotFoundError');
        expect(record.usedCount).to.equal(1);

        // Change domain or profile access after the reservation but before the collaborator write.
        const reserve = codesColl.findOneAndUpdate;
        for (const revoked of [makeActor(issuer._id, []), makeActor(issuer._id, [PERM.PERM_VIEW], [])]) {
            liveUsers.set(issuer._id, issuer);
            codesColl.findOneAndUpdate = async (...args) => {
                const row = await reserve(...args);
                liveUsers.set(issuer._id, revoked);
                return row;
            };
            expect((await rejectionOf(claim)).name).to.equal('NotFoundError');
            expect(liveUsers.get(issuer._id)).to.equal(revoked);
            expect(record.usedCount).to.equal(1);
            expect(record.claimedByUids).to.deep.equal([RECIPIENT_UID]);
            expect(claimsColl.rows).to.have.lengthOf(1);
            expect((await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, hwId, first._id))?.capabilities).to.have.members(granted);
            expect(await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, hwId, second._id)).to.equal(null);
        }
        codesColl.findOneAndUpdate = reserve;
        liveUsers.set(issuer._id, issuer);
        await teachShareCode.revokeShareCode(DOMAIN, issuer, 'homework', hwId, record._id);
        expect((await rejectionOf(reveal)).name).to.equal('NotFoundError');
    });

    it('enforces creation/list permissions and blocks capability escalation via collaborate share codes', async () => {
        putProblem(DOMAIN, 101, { hidden: false });
        const hwId = putContest(DOMAIN, { rule: 'homework', pids: [101] });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]);
        const managerCollab = makeActor(MANAGER_UID, []);
        const limitedCollabMgr = makeActor(LIMITED_COLLAB_MGR_UID, []);
        const viewer = makeActor(VIEWER_UID, []);

        // Grant manager (has edit_content, NO manage_collaborators)
        await teachCollaborator.upsertCollaborator({
            domainId: DOMAIN,
            docType: TYPE_CONTEST,
            docId: hwId,
            uid: MANAGER_UID,
            capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: OWNER_UID,
        });
        // Grant limited collaborator with ONLY view_set + view_grades + manage_collaborators
        await teachCollaborator.upsertCollaborator({
            domainId: DOMAIN,
            docType: TYPE_CONTEST,
            docId: hwId,
            uid: LIMITED_COLLAB_MGR_UID,
            capabilities: ['view_set', 'view_grades', 'manage_collaborators'],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: OWNER_UID,
        });
        // Grant viewer (no edit_content, no manage_collaborators)
        await teachCollaborator.upsertCollaborator({
            domainId: DOMAIN,
            docType: TYPE_CONTEST,
            docId: hwId,
            uid: VIEWER_UID,
            capabilities: [...TEACH_COLLABORATOR_PRESETS.viewer],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: OWNER_UID,
        });

        // Viewer cannot list or create
        expect((await rejectionOf(() => callHandler('teach_share_codes', 'get', viewer, { type: 'homework', id: hwId.toHexString() }))).name).to.equal('PermissionError');

        // Owner creates a collaborate code
        await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'collaborate',
            maxUses: 2,
            collabConfig: { preset: 'ta', capabilities: [...TEACH_COLLABORATOR_PRESETS.ta], syncProblemVerify: false },
        });
        // Manager (edit_content only) CAN create copy code, CANNOT create collaborate code, and GET filters out collaborate codes!
        await callHandler('teach_share_codes', 'post', managerCollab, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 2,
        });
        expect((await rejectionOf(() => callHandler('teach_share_codes', 'post', managerCollab, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'collaborate',
            maxUses: 1,
            collabConfig: { preset: 'viewer', capabilities: [...TEACH_COLLABORATOR_PRESETS.viewer], syncProblemVerify: false },
        }))).name).to.equal('PermissionError');

        const managerList = (await callHandler('teach_share_codes', 'get', managerCollab, { type: 'homework', id: hwId.toHexString() })).body as {
            codes: Array<{ mode: string }>;
        };
        expect(managerList.codes.map((c) => c.mode)).to.deep.equal(['copy']);

        // Limited manage_collaborators CANNOT escalate to edit_content or view_code via share code!
        const escalateErr = await rejectionOf(() => callHandler('teach_share_codes', 'post', limitedCollabMgr, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'collaborate',
            maxUses: 1,
            collabConfig: { preset: 'custom', capabilities: ['view_set', 'view_grades', 'edit_content'], syncProblemVerify: false },
        }));
        expect(escalateErr.name).to.equal('PermissionError');

        // Limited manage_collaborators CAN create a share code with a subset of its own capabilities
        const subsetRes = await callHandler('teach_share_codes', 'post', limitedCollabMgr, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'collaborate',
            maxUses: 1,
            collabConfig: { preset: 'custom', capabilities: ['view_set', 'view_grades'], syncProblemVerify: false },
        });
        expect((subsetRes.body as { code: string }).code).to.be.a('string');
    });

    it('enforces hidden-problem CAS, rejects managed/other hidden grants, purifies copied drafts across 4 types, and blocks secondary re-share', async () => {
        putProblem(DOMAIN, 101, { owner: OWNER_UID, hidden: false });
        putProblem(DOMAIN, 102, { owner: OWNER_UID, hidden: true }); // own non-managed hidden
        putProblem(DOMAIN, 103, { owner: OWNER_UID, hidden: true, authoringMode: 'managed' }); // managed hidden
        putProblem(DOMAIN, 104, { owner: OTHER_PROBLEM_OWNER, hidden: true }); // other's hidden
        putProblem(DOMAIN, 105, { owner: OWNER_UID, hidden: false }); // excluded in setPoints

        const draftConfig = createDraftConfig('homework');
        draftConfig.settings.authorization = {
            defaults: { ...SET_DEFAULT_PERMISSIONS },
            groups: [{ ...SET_DEFAULT_PERMISSIONS, groupId: new ObjectId().toHexString(), problems: 'view' }],
        };
        draftConfig.settings.feedback.gradesReleased = true;
        draftConfig.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, announcement: '敏感考前公告' };
        draftConfig.settings.late = {
            enabled: true,
            onTimeAt: new Date('2026-12-28T00:00:00Z'),
            rules: { 24: 0.8 },
        };

        const hwId = putContest(DOMAIN, {
            rule: 'homework',
            title: '草稿作业原件',
            pids: [101, 102, 103, 104, 105],
            setConfig: draftConfig,
            setPoints: {
                101: { points: 50, rawMax: 100 },
                102: { points: 50, rawMax: 100 },
                105: { points: 0, rawMax: 100, excluded: true },
            },
        });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]);
        const recipient = makeActor(RECIPIENT_UID, [
            PERM.PERM_CREATE_HOMEWORK,
            PERM.PERM_CREATE_CONTEST,
            PERM.PERM_CREATE_TRAINING,
            PERM.PERM_EDIT_HOMEWORK_SELF,
            PERM.PERM_VIEW_PROBLEM,
            PERM.PERM_VIEW_PROBLEM_BANK,
            PERM.PERM_CREATE_PROBLEM,
        ]);
        const noCreate = makeActor(NO_CREATE_UID, [PERM.PERM_VIEW_PROBLEM]);

        // Stale expectedOwnDocIds rejected by CAS
        const staleErr = await rejectionOf(() => callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 2,
            grantOwnHidden: true,
            expectedOwnDocIds: [102, 999],
        }));
        expect(staleErr.name).to.equal('ValidationError');

        // Attempting to put managed/other hidden problem into grantOwnHiddenPids rejected
        const managedGrantErr = await rejectionOf(() => callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 2,
            grantOwnHidden: true,
            expectedOwnDocIds: [102],
            grantOwnHiddenPids: [102, 103],
        }));
        expect(managedGrantErr.name).to.equal('ValidationError');

        // Valid creation on draft homework with own hidden grant confirmation
        const created = (await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 2,
            grantOwnHidden: true,
            expectedOwnDocIds: [102],
        })).body as { code: string };
        expect(problems.get(problemKey(DOMAIN, 102))?.schoolBank).to.equal(undefined);

        // Preview computes willGrantHiddenPids=[102] and unusablePids=[103, 104, 105]
        const preview = (await callHandler('teach_share_code_preview', 'post', recipient, {}, { code: created.code })).body as {
            mode: string;
            canCreate: boolean;
            willGrantHiddenPids: number[];
            unusablePids: number[];
        };
        expect(preview.mode).to.equal('copy');
        expect(preview.canCreate).to.equal(true);
        expect(preview.willGrantHiddenPids).to.deep.equal([102]);
        expect(preview.unusablePids).to.deep.equal([103, 104, 105]);
        expect(rateLimitCalls.some((c) => c.key === 'teach_share_preview' && c.period === 60 && c.max === 12)).to.equal(true);

        // Pre-decrement gate: user without PERM_CREATE_HOMEWORK rejected WITHOUT consuming quota!
        const noCreateErr = await rejectionOf(() => callHandler('teach_share_code_claim', 'post', noCreate, {}, { code: created.code }));
        expect(noCreateErr.name).to.equal('PermissionError');
        expect(codesColl.rows[0].usedCount).to.equal(0);
        expect(codesColl.rows[0].claimedByUids).to.deep.equal([]);

        // Claim succeeds: writes problem.shareGrants (NOT schoolBank), creates purified draft
        const claimRes = await callHandler('teach_share_code_claim', 'post', recipient, {}, { code: created.code });
        expect(claimRes.headers['Cache-Control']).to.equal('no-store');
        expect(rateLimitCalls.some((c) => c.key === 'teach_share_claim' && c.period === 60 && c.max === 8)).to.equal(true);
        const claimed = claimRes.body as { ok: true; id: string; grantedPids: number[]; skippedPids: number[]; redirectUrl: string };
        expect(claimed.ok).to.equal(true);
        expect(claimed.grantedPids).to.deep.equal([102]);
        expect(claimed.skippedPids).to.deep.equal([103, 104, 105]);
        expect(grantsColl.rows).to.have.lengthOf(1);
        expect(grantsColl.rows[0].pid).to.equal(102);
        expect(grantsColl.rows[0].granteeUid).to.equal(RECIPIENT_UID);
        expect(problems.get(problemKey(DOMAIN, 102))?.schoolBank).to.equal(undefined);

        const copiedDoc = contests.get(claimed.id)!;
        expect(copiedDoc.pids).to.deep.equal([101, 102]);
        expect((copiedDoc.setConfig as any).publication).to.equal('draft');
        expect((copiedDoc.setConfig as any).settings.authorization).to.equal(undefined);
        expect((copiedDoc.setConfig as any).settings.feedback.gradesReleased).to.equal(false);
        expect((copiedDoc.setConfig as any).settings.late).to.deep.equal({ enabled: false });
        expect((copiedDoc.setConfig as any).settings.experience.announcement).to.equal('');
        expect(copiedDoc.participantGroupIds).to.equal(undefined);
        expect(copiedDoc.beginAt).to.equal(undefined);
        expect(copiedDoc.endAt).to.equal(undefined);
        expect((copiedDoc.copiedFrom as any).ownerUid).to.equal(OWNER_UID);
        expect((copiedDoc.copiedFrom as any).copiedBy).to.equal(RECIPIENT_UID);
        expect(claimsColl.rows).to.have.lengthOf(1);

        // Secondary re-share block: recipient cannot grant problem 102 via a new share code on their copy!
        const recipientList = (await callHandler('teach_share_codes', 'get', recipient, { type: 'homework', id: claimed.id })).body as {
            ownGrantableHiddenProblems: Array<{ docId: number }>;
            unshareableHiddenProblems: Array<{ docId: number; reason: string }>;
        };
        expect(recipientList.ownGrantableHiddenProblems).to.deep.equal([]);
        expect(recipientList.unshareableHiddenProblems).to.deep.equal([
            { docId: 102, pid: 'P102', title: '题目102', reason: 'other_owner', ownerName: '陈老师' },
        ]);
        const reShareErr = await rejectionOf(() => callHandler('teach_share_codes', 'post', recipient, { type: 'homework', id: claimed.id }, {
            mode: 'copy',
            maxUses: 1,
            grantOwnHidden: true,
            expectedOwnDocIds: [102],
        }));
        expect(reShareErr.name).to.equal('ValidationError');

        // Secondary school-share block: recipient cannot open school share on copied set containing share-granted problem 102!
        const recipientSchoolId = new ObjectId();
        const schoolShareErr = await withStudentDirectory(
            new InMemoryStudentDirectory({
                schools: [{ _id: recipientSchoolId, domainId: DOMAIN, name: '受赠学院', staffUids: [RECIPIENT_UID] }],
                groups: [],
            }),
            () => rejectionOf(() => teachShare.updateTeachShare(DOMAIN, recipient as any, 'homework', new ObjectId(claimed.id), {
                shared: true,
                schoolIds: [recipientSchoolId.toHexString()],
            })),
        );
        expect(schoolShareErr.name).to.equal('ValidationError');
        expect(contests.get(claimed.id)?.schoolShared).to.equal(undefined);

        // Also test exam, contest(acm/contest), and practice copy creation aligned to setCreateKindsAllowed!
        putProblem(DOMAIN, 106, { owner: OTHER_PROBLEM_OWNER, hidden: false, codeEvaluationStatus: 'draft' });
        const examId = putContest(DOMAIN, { rule: 'exam', title: '期中考试', pids: [101] });
        const acmId = putContest(DOMAIN, { rule: 'acm', title: '校赛ACM', pids: [101] });
        const contestSetId = putContest(DOMAIN, {
            rule: 'contest',
            title: '统一比赛',
            pids: [101],
            setConfig: createDraftConfig('contest'),
        });
        const practiceId = putPractice(DOMAIN, { title: '链表练习', dag: [{ _id: 1, title: '阶段1', requireNids: [], pids: [101, 106] }] });

        const ownerAll = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_TRAINING_SELF]);
        const examCode = ((await callHandler('teach_share_codes', 'post', ownerAll, { type: 'exam', id: examId.toHexString() }, { mode: 'copy', maxUses: 1 })).body as { code: string }).code;
        const acmCode = ((await callHandler('teach_share_codes', 'post', ownerAll, { type: 'acm', id: acmId.toHexString() }, { mode: 'copy', maxUses: 1 })).body as { code: string }).code;
        const contestSetCode = ((await callHandler('teach_share_codes', 'post', ownerAll, { type: 'exam', id: contestSetId.toHexString() }, { mode: 'copy', maxUses: 1 })).body as { code: string }).code;
        const practiceCode = ((await callHandler('teach_share_codes', 'post', ownerAll, { type: 'practice', id: practiceId.toHexString() }, { mode: 'copy', maxUses: 1 })).body as { code: string }).code;

        const examClaim = (await callHandler('teach_share_code_claim', 'post', recipient, {}, { code: examCode })).body as { id: string; type: string };
        expect(contests.get(examClaim.id)?.rule).to.equal('exam');

        // Non-admin teacher (even with PERM_CREATE_CONTEST + PERM_CREATE_TRAINING) CANNOT copy acm/contest/practice codes!
        for (const restrictedCode of [acmCode, contestSetCode, practiceCode]) {
            const restrictedPreview = (await callHandler('teach_share_code_preview', 'post', recipient, {}, { code: restrictedCode })).body as { canCreate: boolean };
            expect(restrictedPreview.canCreate).to.equal(false);
            const claimErr = await rejectionOf(() => callHandler('teach_share_code_claim', 'post', recipient, {}, { code: restrictedCode }));
            expect(claimErr.name).to.equal('PermissionError');
        }
        for (const codeRow of codesColl.rows.filter((r) => [acmId.toHexString(), contestSetId.toHexString(), practiceId.toHexString()].includes(r.docId.toHexString()))) {
            expect(codeRow.usedCount).to.equal(0);
            expect(codeRow.claimedByUids).to.deep.equal([]);
        }

        // System administrator (PRIV_EDIT_SYSTEM) previews canCreate:true and claims acm, contest, and practice codes.
        const admin = makeActor(ADMIN_UID, [], [PRIV.PRIV_USER_PROFILE, PRIV.PRIV_EDIT_SYSTEM]);
        for (const adminCode of [acmCode, contestSetCode, practiceCode]) {
            const adminPreview = (await callHandler('teach_share_code_preview', 'post', admin, {}, { code: adminCode })).body as { canCreate: boolean };
            expect(adminPreview.canCreate).to.equal(true);
        }
        const acmClaim = (await callHandler('teach_share_code_claim', 'post', admin, {}, { code: acmCode })).body as { id: string; type: string };
        const contestSetClaim = (await callHandler('teach_share_code_claim', 'post', admin, {}, { code: contestSetCode })).body as { id: string; type: string };
        const practiceClaim = (await callHandler('teach_share_code_claim', 'post', admin, {}, { code: practiceCode })).body as { id: string; type: string; skippedPids: number[] };

        expect(contests.get(acmClaim.id)?.rule).to.equal('contest');
        expect(contests.get(contestSetClaim.id)?.rule).to.equal('contest');
        expect(practiceClaim.type).to.equal('practice');
        expect(practiceClaim.skippedPids).to.deep.equal([106]);
        const copiedPractice = trainings.get(practiceClaim.id)!;
        expect(copiedPractice.problemSetAudience).to.deep.equal({ public: false, groupIds: [] });
        expect((copiedPractice.dag as Array<{ pids: number[] }>)[0].pids).to.deep.equal([101]);
    });

    it('prevents oversubscription under concurrency, blocks duplicate claims by same user, and rolls back quota on downstream failure', async () => {
        putProblem(DOMAIN, 101, { hidden: false });
        const hwId = putContest(DOMAIN, { rule: 'homework', pids: [101] });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]);
        const created = (await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 2,
        })).body as { code: string };

        const perms = [PERM.PERM_CREATE_HOMEWORK, PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_PROBLEM];
        const u1 = makeActor(RECIPIENT_UID, perms);
        const u2 = makeActor(RECIPIENT_B_UID, perms);
        const u3 = makeActor(RECIPIENT_C_UID, perms);
        const u4 = makeActor(40, perms);
        const u5 = makeActor(41, perms);

        // First test rollback when downstream addDraft throws!
        failNextAddDraft = true;
        const failedClaim = await rejectionOf(() => callHandler('teach_share_code_claim', 'post', u1, {}, { code: created.code }));
        expect(failedClaim.message).to.include('simulated addDraft failure');
        expect(codesColl.rows[0].usedCount).to.equal(0);
        expect(codesColl.rows[0].claimedByUids).to.deep.equal([]);

        // Now fire 5 concurrent claims on maxUses=2: EXACTLY 2 succeed and 3 fail with generic NotFoundError
        const results = await Promise.allSettled([
            callHandler('teach_share_code_claim', 'post', u1, {}, { code: created.code }),
            callHandler('teach_share_code_claim', 'post', u2, {}, { code: created.code }),
            callHandler('teach_share_code_claim', 'post', u3, {}, { code: created.code }),
            callHandler('teach_share_code_claim', 'post', u4, {}, { code: created.code }),
            callHandler('teach_share_code_claim', 'post', u5, {}, { code: created.code }),
        ]);
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(fulfilled).to.have.lengthOf(2);
        expect(rejected).to.have.lengthOf(3);
        for (const item of rejected) {
            expect((item.reason as Error).name).to.equal('NotFoundError');
        }
        expect(codesColl.rows[0].usedCount).to.equal(2);

        // Same user claiming a multi-use code twice fails on second attempt without incrementing usedCount
        const multiCode = ((await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 5,
        })).body as { code: string }).code;
        await callHandler('teach_share_code_claim', 'post', u1, {}, { code: multiCode });
        const dupErr = await rejectionOf(() => callHandler('teach_share_code_claim', 'post', u1, {}, { code: multiCode }));
        expect(dupErr.name).to.equal('NotFoundError');
        const multiDoc = codesColl.rows[1];
        expect(multiDoc.usedCount).to.equal(1);
    });

    it('supports collaborate share code union upgrade without downgrade, syncProblemVerify, lockout invalidation, and non-retroactive revocation', async () => {
        putProblem(DOMAIN, 101, { hidden: false });
        const examId = putContest(DOMAIN, { rule: 'exam', pids: [101] });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_CONTEST_SELF]);
        const recipient = makeActor(RECIPIENT_UID, []);

        // Pre-seed recipient as existing collaborator with high capability (edit_content)
        await teachCollaborator.upsertCollaborator({
            domainId: DOMAIN,
            docType: TYPE_CONTEST,
            docId: examId,
            uid: RECIPIENT_UID,
            capabilities: ['view_set', 'edit_content'],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: OWNER_UID,
        });

        const created = (await callHandler('teach_share_codes', 'post', owner, { type: 'exam', id: examId.toHexString() }, {
            mode: 'collaborate',
            maxUses: 3,
            collabConfig: {
                preset: 'verifier',
                capabilities: ['view_set', 'verify_set'],
                syncProblemVerify: true,
            },
        })).body as { code: string; item: { _id: string } };

        // Owner trying to claim own collaborate code is rejected BEFORE decrementing quota
        const ownerErr = await rejectionOf(() => callHandler('teach_share_code_claim', 'post', owner, {}, { code: created.code }));
        expect(ownerErr.name).to.equal('ValidationError');
        expect(codesColl.rows[0].usedCount).to.equal(0);

        // Preview shows union resultingCapabilities (keeps edit_content + adds verify_set)
        const preview = (await callHandler('teach_share_code_preview', 'post', recipient, {}, { code: created.code })).body as {
            isExistingCollaborator: boolean;
            resultingCapabilities: TeachCollaboratorCapability[];
            resultingSyncProblemVerify: boolean;
        };
        expect(preview.isExistingCollaborator).to.equal(true);
        expect(preview.resultingCapabilities).to.include('edit_content');
        expect(preview.resultingCapabilities).to.include('verify_set');
        expect(preview.resultingSyncProblemVerify).to.equal(true);

        // Claim upgrades via union (no downgrade!), triggers syncProblemVerify & lockout invalidation
        const claimed = (await callHandler('teach_share_code_claim', 'post', recipient, {}, { code: created.code })).body as {
            ok: true;
            mode: string;
            capabilities: TeachCollaboratorCapability[];
            syncProblemVerify: boolean;
            upgraded: boolean;
        };
        expect(claimed.ok).to.equal(true);
        expect(claimed.upgraded).to.equal(true);
        expect(claimed.capabilities).to.include('edit_content');
        expect(claimed.capabilities).to.include('verify_set');
        expect(claimed.syncProblemVerify).to.equal(true);
        expect(syncVerifyCalls.some((c) => c.verifiers.includes(RECIPIENT_UID))).to.equal(true);
        expect(invalidatedLockouts.some((c) => c.domainId === DOMAIN && c.uid === RECIPIENT_UID)).to.equal(true);

        const row = await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, examId, RECIPIENT_UID);
        expect(row?.source).to.equal('share_code');
        expect(row?.sourceShareCodeId?.toHexString()).to.equal(created.item._id);

        // Revoking the share code blocks future claims, does NOT revoke existing collaborator!
        await callHandler('teach_share_code_revoke', 'post', owner, {
            type: 'exam',
            id: examId.toHexString(),
            codeId: created.item._id,
        });
        const afterRevokeRow = await teachCollaborator.getForUser(DOMAIN, TYPE_CONTEST, examId, RECIPIENT_UID);
        expect(afterRevokeRow?.active).to.equal(true);
        const otherRecipient = makeActor(RECIPIENT_B_UID, []);
        const revokedPreviewErr = await rejectionOf(() => callHandler('teach_share_code_preview', 'post', otherRecipient, {}, { code: created.code }));
        expect(revokedPreviewErr.name).to.equal('NotFoundError');
    });

    it('returns identical generic NotFoundError for invalid/expired/revoked/exhausted/cross-domain codes, serves landing page, and cascades cleanup on delete', async () => {
        putProblem(DOMAIN, 101, { hidden: false });
        const hwId = putContest(DOMAIN, { rule: 'homework', pids: [101] });
        const practiceId = putPractice(DOMAIN);
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF, PERM.PERM_EDIT_TRAINING_SELF]);
        const recipient = makeActor(RECIPIENT_UID, [PERM.PERM_CREATE_HOMEWORK]);

        const created = (await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 1,
            expiresAt: new Date('2026-12-25T11:00:00.000Z').toISOString(),
        })).body as { code: string };

        // Landing route
        const landing = await callHandler('teach_share_landing', 'get', recipient, { code: created.code });
        expect(landing.template).to.equal('teach_share_claim.html');
        expect(landing.headers['Cache-Control']).to.equal('no-store');
        expect(landing.headers['Referrer-Policy']).to.equal('no-referrer');
        expect(landing.body).to.deep.equal({ initialCode: created.code });

        // Invalid code, cross-domain code, expired code -> ALL throw NotFoundError
        const invalidErr = await rejectionOf(() => callHandler('teach_share_code_preview', 'post', recipient, {}, { code: 'BAD!' }));
        const crossDomainErr = await rejectionOf(() => callHandler('teach_share_code_preview', 'post', recipient, {}, { code: created.code }, OTHER_DOMAIN));
        currentNow = new Date('2026-12-25T12:00:00.000Z');
        const expiredErr = await rejectionOf(() => callHandler('teach_share_code_preview', 'post', recipient, {}, { code: created.code }));
        const expiredReveal = await rejectionOf(() => teachShareCode.revealShareCode(DOMAIN, owner, 'homework', hwId, codesColl.rows[0]._id));
        expect(expiredReveal.name).to.equal('NotFoundError');
        expect(invalidErr.name).to.equal('NotFoundError');
        expect(crossDomainErr.name).to.equal('NotFoundError');
        expect(expiredErr.name).to.equal('NotFoundError');

        // Reset clock and create practice code to verify cascade deletion hooks
        currentNow = new Date('2026-12-25T10:00:00.000Z');
        await callHandler('teach_share_codes', 'post', owner, { type: 'practice', id: practiceId.toHexString() }, {
            mode: 'copy',
            maxUses: 1,
        });
        expect(codesColl.rows).to.have.lengthOf(2);

        // contest/del and domain/delete via apply(ctx)
        const hooks = new Map<string, Array<(...args: any[]) => Promise<void>>>();
        await teachShareCode.apply({
            db: {
                collection(name: string) {
                    return name === 'teach.shareCodes' ? codesColl : claimsColl;
                },
            },
            on(event: string, fn: (...args: any[]) => Promise<void>) {
                const list = hooks.get(event) ?? [];
                list.push(fn);
                hooks.set(event, list);
            },
        } as any);

        for (const fn of hooks.get('contest/del') ?? []) {
            await fn(DOMAIN, hwId);
        }
        expect(codesColl.rows).to.have.lengthOf(1);
        expect(codesColl.rows[0].docId.equals(practiceId)).to.equal(true);

        // Explicit container cleanup (as invoked by training.del)
        await teachShareCode.deleteForContainer(DOMAIN, TYPE_TRAINING, practiceId);
        expect(codesColl.rows).to.have.lengthOf(0);

        // Create another code & verify domain/delete clears it
        const hw2 = putContest(DOMAIN, { rule: 'homework', pids: [101] });
        await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hw2.toHexString() }, {
            mode: 'copy',
            maxUses: 1,
        });
        expect(codesColl.rows).to.have.lengthOf(1);
        for (const fn of hooks.get('domain/delete') ?? []) {
            await fn(DOMAIN);
        }
        expect(codesColl.rows).to.have.lengthOf(0);
    });

    it('matches preview and claim grant boundaries: never writes problem.shareGrants for excluded/unready hidden problems or recipients without PERM_CREATE_PROBLEM', async () => {
        putProblem(DOMAIN, 501, { owner: OWNER_UID, hidden: false });
        putProblem(DOMAIN, 502, { owner: OWNER_UID, hidden: true });
        putProblem(DOMAIN, 503, { owner: OWNER_UID, hidden: true });
        putProblem(DOMAIN, 504, {
            owner: OWNER_UID,
            hidden: true,
            statementFormat: 'structured-v1',
            programmingStatement: null,
        });

        const hwId = putContest(DOMAIN, {
            rule: 'homework',
            pids: [501, 502, 503, 504],
            setPoints: {
                501: { points: 100, rawMax: 100 },
                502: { points: 100, rawMax: 100 },
                503: { points: 0, rawMax: 100, excluded: true },
                504: { points: 100, rawMax: 100 },
            },
        });
        const owner = makeActor(OWNER_UID, [PERM.PERM_EDIT_HOMEWORK_SELF]);
        const created = (await callHandler('teach_share_codes', 'post', owner, { type: 'homework', id: hwId.toHexString() }, {
            mode: 'copy',
            maxUses: 5,
            grantOwnHidden: true,
            expectedOwnDocIds: [502, 503, 504],
        })).body as { code: string };

        // Recipient A has PERM_CREATE_PROBLEM + PERM_VIEW_PROBLEM_BANK:
        // ONLY 502 should be granted; 503 (excluded) and 504 (unready structured-v1 draft) MUST NOT be granted!
        const eligibleRecipient = makeActor(RECIPIENT_UID, [
            PERM.PERM_CREATE_HOMEWORK,
            PERM.PERM_VIEW_PROBLEM_BANK,
            PERM.PERM_CREATE_PROBLEM,
            PERM.PERM_VIEW_PROBLEM,
        ]);
        const previewA = (await callHandler('teach_share_code_preview', 'post', eligibleRecipient, {}, { code: created.code })).body as {
            willGrantHiddenPids: number[];
            unusablePids: number[];
        };
        expect(previewA.willGrantHiddenPids).to.deep.equal([502]);
        expect(previewA.unusablePids).to.deep.equal([503, 504]);

        const claimA = (await callHandler('teach_share_code_claim', 'post', eligibleRecipient, {}, { code: created.code })).body as {
            ok: true;
            id: string;
            grantedPids: number[];
            skippedPids: number[];
        };
        expect(claimA.ok).to.equal(true);
        expect(claimA.grantedPids).to.deep.equal([502]);
        expect(claimA.skippedPids).to.deep.equal([503, 504]);
        expect(grantsColl.rows.filter((r) => r.granteeUid === RECIPIENT_UID).map((r) => r.pid)).to.deep.equal([502]);
        const copiedA = contests.get(claimA.id);
        expect(copiedA?.pids).to.deep.equal([501, 502]);

        // Recipient B has PERM_CREATE_HOMEWORK + PERM_VIEW_PROBLEM_BANK + PERM_VIEW_PROBLEM,
        // but NO PERM_CREATE_PROBLEM: preview says willGrantHiddenPids=[], and claim MUST NOT write any problem.shareGrants row!
        const noCreateProblemRecipient = makeActor(RECIPIENT_B_UID, [
            PERM.PERM_CREATE_HOMEWORK,
            PERM.PERM_VIEW_PROBLEM_BANK,
            PERM.PERM_VIEW_PROBLEM,
        ]);
        const previewB = (await callHandler('teach_share_code_preview', 'post', noCreateProblemRecipient, {}, { code: created.code })).body as {
            willGrantHiddenPids: number[];
            unusablePids: number[];
        };
        expect(previewB.willGrantHiddenPids).to.deep.equal([]);
        expect(previewB.unusablePids).to.deep.equal([502, 503, 504]);

        const claimB = (await callHandler('teach_share_code_claim', 'post', noCreateProblemRecipient, {}, { code: created.code })).body as {
            ok: true;
            id: string;
            grantedPids: number[];
            skippedPids: number[];
        };
        expect(claimB.ok).to.equal(true);
        expect(claimB.grantedPids).to.deep.equal([]);
        expect(claimB.skippedPids).to.deep.equal([502, 503, 504]);
        expect(grantsColl.rows.filter((r) => r.granteeUid === RECIPIENT_B_UID)).to.have.lengthOf(0);
        const copiedB = contests.get(claimB.id);
        expect(copiedB?.pids).to.deep.equal([501]);
    });

    it('matches three-segment share-code routes ahead of /teach/:type/:id in real Router under sorted handler registration order', async () => {
        const router = new Router();
        const registerAll = (name: string, path: string) => {
            router.all(name, path, () => undefined);
        };

        // Sorted handler order in entry/worker.ts guarantees teach-share-code.ts finishes before teach-workbench.ts
        expect('teach-share-code.ts' < 'teach-workbench.ts').to.equal(true);
        await shareCodeHandler.apply({ Route: registerAll } as any);
        // Simulate teach-workbench.ts routes registered afterwards (exact route patterns from handler/teach-workbench.ts)
        registerAll('teach_publish', '/teach/:type/:id/publish');
        registerAll('teach_compose', '/teach/:type/:id/compose');
        registerAll('teach_workbench', '/teach/:type/:id');

        const previewMatch = router.match('/teach/share-codes/preview', 'POST');
        expect(previewMatch.pathAndMethod[0]?.name).to.equal('teach_share_code_preview');

        const claimMatch = router.match('/teach/share-codes/claim', 'POST');
        expect(claimMatch.pathAndMethod[0]?.name).to.equal('teach_share_code_claim');

        const landingMatch = router.match('/teach/share/KT-AAAA-BBBB-CCCC-DDDD-EEEE', 'GET');
        expect(landingMatch.pathAndMethod[0]?.name).to.equal('teach_share_landing');

        const listMatch = router.match('/teach/homework/64b7c3a2e4b0f96d1a2c3d4f/share-codes', 'GET');
        expect(listMatch.pathAndMethod[0]?.name).to.equal('teach_share_codes');

        const revokeMatch = router.match('/teach/homework/64b7c3a2e4b0f96d1a2c3d4f/share-codes/64b7c3a2e4b0f96d1a2c3d50/revoke', 'POST');
        expect(revokeMatch.pathAndMethod[0]?.name).to.equal('teach_share_code_revoke');
        const revealMatch = router.match('/teach/homework/64b7c3a2e4b0f96d1a2c3d4f/share-codes/64b7c3a2e4b0f96d1a2c3d50/reveal', 'POST');
        expect(revealMatch.pathAndMethod[0]?.name).to.equal('teach_share_code_reveal');

        const workbenchMatch = router.match('/teach/homework/64b7c3a2e4b0f96d1a2c3d4f', 'GET');
        expect(workbenchMatch.pathAndMethod[0]?.name).to.equal('teach_workbench');
    });
});
