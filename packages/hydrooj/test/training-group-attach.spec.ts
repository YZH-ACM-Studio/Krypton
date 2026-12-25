import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { param, post as postParam } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { ObjectId } from 'mongodb';
import { PermissionError, ValidationError } from '../src/error';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory, type StudentDirectoryGroup, type StudentDirectorySchool } from '../src/service/student-directory';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

const domainId = 'system';
const teacherUid = 21;
const otherTeacherUid = 44;
const schoolId = new ObjectId('66d200000000000000000001');
const ownGroupId = new ObjectId('66d210000000000000000001');
const otherGroupId = new ObjectId('66d210000000000000000002');
const openSchoolGroupId = new ObjectId('66d210000000000000000003');
const closedSchoolGroupId = new ObjectId('66d210000000000000000004');
const archivedGroupId = new ObjectId('66d210000000000000000005');
const deletedGroupId = new ObjectId('66d210000000000000000006');
const syncedGroupId = new ObjectId('66d210000000000000000007');
const trainingId = new ObjectId('64b0000000000000000000b1');
const createdId = new ObjectId('64b0000000000000000000b2');
const emptyDag = '[{"_id":1,"title":"阶段一","requireNids":[],"pids":[]}]';

interface TrainingDocFixture {
    docId: ObjectId;
    kind: string;
    owner: number;
    pin: number;
    title: string;
    content: string;
    description: string;
    dag: Array<{ _id: number; title: string; requireNids: number[]; pids: number[] }>;
    problemSetAudience?: { public: boolean; groupIds: ObjectId[] };
}

interface TestUser {
    _id: number;
    parentSchoolId: ObjectId[];
    hasPerm: (...perms: bigint[]) => boolean;
    hasPriv: (...privs: number[]) => boolean;
    own: (doc: { owner?: number }) => boolean;
}

interface TrainingEditor {
    tdoc?: TrainingDocFixture;
    user: TestUser;
    domain: { _id: string };
    response: { body?: Record<string, unknown>; template?: string; redirect?: string };
    checkPerm: (...perms: bigint[]) => void;
    checkPriv: (...privs: number[]) => void;
    url: (name: string, args?: Record<string, unknown>) => string;
    prepare: (rawArgs: Record<string, unknown>) => Promise<void>;
    get: () => Promise<void>;
    post: (rawArgs: Record<string, unknown>) => Promise<void>;
}

interface TrainingHandlerModule {
    apply: (ctx: { Route: (name: string, path: string, HandlerClass: new () => TrainingEditor) => void }) => Promise<void> | void;
}

interface ModuleWithLoad {
    _load: (this: unknown, request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
}

const hydroHost = globalThis as unknown as { Hydro?: { model?: Record<string, unknown> } };
if (!hydroHost.Hydro) hydroHost.Hydro = {};
if (!hydroHost.Hydro.model) hydroHost.Hydro.model = {};

const { PERM, PRIV } = requireFromTest('../src/model/builtin.ts') as {
    PERM: { PERM_CREATE_TRAINING: bigint; PERM_EDIT_TRAINING: bigint; PERM_EDIT_TRAINING_SELF: bigint };
    PRIV: { PRIV_EDIT_SYSTEM: number };
};

const trainingFile = requireFromTest.resolve('../src/handler/training.ts');
const moduleApi = requireFromTest('module') as ModuleWithLoad;
const originalLoad = moduleApi._load;

let currentTraining: TrainingDocFixture | null = null;
const addCalls: Array<{ options?: { problemSetAudience?: { public: boolean; groupIds: ObjectId[] } } }> = [];
const editCalls: Array<{ set: Record<string, unknown> }> = [];
const routes = new Map<string, new () => TrainingEditor>();

const trainingApi = {
    async add(
        _domain: string,
        _title: string,
        _content: string,
        _owner: number,
        _dag: unknown,
        _description: string,
        _pin: number,
        options?: { problemSetAudience?: { public: boolean; groupIds: ObjectId[] } },
    ) {
        addCalls.push({ options });
        return createdId;
    },
    async edit(_domain: string, _tid: ObjectId, set: Record<string, unknown>) {
        editCalls.push({ set });
    },
    async get(_domain: string, tid: ObjectId) {
        if (!currentTraining || String(currentTraining.docId) !== String(tid)) throw new Error('training not found');
        return currentTraining;
    },
    getPids() {
        return [];
    },
};

moduleApi._load = function load(request, parent, isMain) {
    if (parent?.filename === trainingFile) {
        if (request === '../model/problem') return { __esModule: true, default: { assertProblemAclDomain() {} } };
        if (request === '../model/problem-access') return { __esModule: true, async assertProblemBankSelection() { return undefined; } };
        if (request === '../model/training') return { __esModule: true, ...trainingApi };
        if (request === '../model/problem-set-access') {
            return {
                __esModule: true,
                canManageProblemSet: () => true,
                problemSetAccessService: { async assertAccessible() { return undefined; } },
            };
        }
        if (request === '../model/contextual-completion') return { __esModule: true, contextualCompletionService: {} };
        if (request === '../model/oplog') return { __esModule: true, async log() { return undefined; } };
        if (request === '../model/practice-integrity') return { __esModule: true, practiceIntegrityService: {} };
        if (request === '../model/storage') return { __esModule: true, default: {} };
        if (request === '../model/system') return { __esModule: true, default: { get: () => 0 } };
        if (request === '../model/user') return { __esModule: true, default: {} };
        if (request === '../lib/container-problem-kinds') return { __esModule: true, async assertContainerProblemKinds() { return undefined; } };
        if (request === '../lib/practice-roster-load') return { __esModule: true, async loadCompletedPidsByUid() { return new Map(); } };
        if (request === './problem-reference') {
            return {
                __esModule: true,
                normalizeProblemDocIds: (values: unknown[]) => values.map(Number),
                async getVisibleReferencedProblems() { return {}; },
            };
        }
        if (request === '../service/server') {
            return { __esModule: true, Handler: class Handler {}, param, post: postParam, Types };
        }
        if (request === '../logger') return { __esModule: true, logger: { info() {}, warn() {}, error() {} } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    delete requireFromTest.cache[trainingFile];
    const loaded = requireFromTest('../src/handler/training.ts') as TrainingHandlerModule;
    void loaded.apply({
        Route(name, _path, HandlerClass) {
            routes.set(name, HandlerClass);
        },
    });
} finally {
    moduleApi._load = originalLoad;
}

function makeDirectory() {
    const schools: StudentDirectorySchool[] = [
        { _id: schoolId, domainId, name: '民航大学', staffUids: [teacherUid] },
    ];
    const groups: StudentDirectoryGroup[] = [
        { _id: ownGroupId, domainId, name: '我的算法班', schoolId, ownerUid: teacherUid, origin: 'local' },
        { _id: otherGroupId, domainId, name: '同事班', schoolId, ownerUid: otherTeacherUid, teacherAttachable: true },
        { _id: openSchoolGroupId, domainId, name: '开放学校班', schoolId, teacherAttachable: true },
        { _id: closedSchoolGroupId, domainId, name: '未开放学校班', schoolId, teacherAttachable: false },
        { _id: archivedGroupId, domainId, name: '归档班', schoolId, ownerUid: teacherUid, archivedAt: new Date('2026-09-01T00:00:00Z') },
        { _id: syncedGroupId, domainId, name: '签到同步班', schoolId, teacherAttachable: true, origin: 'classsignin' },
    ];
    return new InMemoryStudentDirectory({ schools, groups });
}

function makeEditor(options: { sysAdmin?: boolean; editTraining?: boolean; editTrainingSelf?: boolean; createTraining?: boolean } = {}): TrainingEditor {
    const HandlerClass = routes.get('training_edit');
    if (!HandlerClass) throw new Error('missing training_edit');
    const perms = new Set<bigint>();
    if (options.createTraining !== false) perms.add(PERM.PERM_CREATE_TRAINING);
    if (options.editTrainingSelf !== false) perms.add(PERM.PERM_EDIT_TRAINING_SELF);
    if (options.editTraining) perms.add(PERM.PERM_EDIT_TRAINING);
    const user: TestUser = {
        _id: teacherUid,
        parentSchoolId: [],
        hasPerm: (...wanted) => wanted.every((perm) => perms.has(perm)),
        hasPriv: (...privs) => Boolean(options.sysAdmin) && privs.every((priv) => priv === PRIV.PRIV_EDIT_SYSTEM),
        own: (doc) => doc.owner === teacherUid,
    };
    const handler = new HandlerClass();
    handler.user = user;
    handler.domain = { _id: domainId };
    handler.response = {};
    handler.checkPerm = (...wanted) => {
        if (!user.hasPerm(...wanted)) throw new Error('missing perm');
    };
    handler.checkPriv = () => {
        if (!options.sysAdmin) throw new Error('missing priv');
    };
    handler.url = () => '/problem-sets/next';
    return handler;
}

async function capture(work: Promise<unknown>): Promise<unknown> {
    try {
        await work;
        return undefined;
    } catch (error) {
        return error;
    }
}

beforeEach(() => {
    currentTraining = null;
    addCalls.length = 0;
    editCalls.length = 0;
});

after(() => {
    moduleApi._load = originalLoad;
});

describe('TrainingEditHandler group attach and GroupRefView', () => {
    it('returns filtered GroupRefView with origin for restricted teachers and merges already-attached unattachable/deleted groups', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentTraining = {
                docId: trainingId,
                kind: 'problem_set',
                owner: teacherUid,
                pin: 0,
                title: '数据结构练习',
                content: '',
                description: '',
                dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [] }],
                problemSetAudience: { public: false, groupIds: [otherGroupId, deletedGroupId, ownGroupId] },
            };
            const editor = makeEditor();
            await editor.prepare({ domainId, tid: trainingId.toHexString() });
            await editor.get();

            const groups = editor.response.body?.groups as Array<Record<string, unknown>>;
            const byId = new Map(groups.map((item) => [String(item._id), item]));
            expect(byId.has(ownGroupId.toHexString())).to.equal(true);
            expect(byId.has(openSchoolGroupId.toHexString())).to.equal(true);
            expect(byId.has(syncedGroupId.toHexString())).to.equal(true);
            expect(byId.has(closedSchoolGroupId.toHexString())).to.equal(false);
            expect(byId.has(archivedGroupId.toHexString())).to.equal(false);
            expect(byId.get(syncedGroupId.toHexString())).to.deep.include({
                name: '签到同步班',
                schoolName: '民航大学',
                kind: 'school',
                state: 'active',
                attachable: true,
                origin: 'classsignin',
            });
            expect(byId.get(otherGroupId.toHexString())).to.deep.include({
                name: '同事班',
                schoolName: '民航大学',
                kind: 'other-teacher',
                attachable: false,
            });
            expect(byId.get(deletedGroupId.toHexString())).to.deep.include({
                name: null,
                state: 'deleted',
                attachable: false,
            });
            // Deduplicated when ownGroupId is both attachable and saved
            expect(groups.filter((item) => String(item._id) === ownGroupId.toHexString())).to.have.length(1);
        });
    });

    it('grants unrestricted group list and attach to PERM_EDIT_TRAINING as well as PRIV_EDIT_SYSTEM', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentTraining = {
                docId: trainingId,
                kind: 'problem_set',
                owner: teacherUid,
                pin: 0,
                title: '算法练习',
                content: '',
                description: '',
                dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [] }],
                problemSetAudience: { public: true, groupIds: [] },
            };
            const permEditor = makeEditor({ editTraining: true });
            await permEditor.prepare({ domainId, tid: trainingId.toHexString() });
            await permEditor.get();
            const ids = (permEditor.response.body?.groups as Array<{ _id: string }>).map((item) => item._id);
            expect(ids).to.include(closedSchoolGroupId.toHexString());
            expect(ids).to.include(archivedGroupId.toHexString());
            expect(ids).to.include(otherGroupId.toHexString());

            await permEditor.post({
                domainId,
                tid: trainingId.toHexString(),
                title: '算法练习',
                dag: emptyDag,
                pin: 0,
                audiencePublic: '0',
                audienceGroupIds: [archivedGroupId.toHexString(), otherGroupId.toHexString()].join(','),
            });
            expect(editCalls).to.have.length(1);
            const savedAudience = editCalls[0].set.problemSetAudience as { public: boolean; groupIds: ObjectId[] };
            expect(savedAudience.public).to.equal(false);
            expect(savedAudience.groupIds.map(String)).to.deep.equal([
                archivedGroupId.toHexString(),
                otherGroupId.toHexString(),
            ]);
        });
    });

    it('rejects unattachable groups for restricted teachers, keeps previous unattachable groups, and allows redeem-only', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentTraining = {
                docId: trainingId,
                kind: 'problem_set',
                owner: teacherUid,
                pin: 0,
                title: '练习题单',
                content: '',
                description: '',
                dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [] }],
                problemSetAudience: { public: false, groupIds: [otherGroupId] },
            };

            const editor = makeEditor();
            await editor.prepare({ domainId, tid: trainingId.toHexString() });

            // Adding archived or closed school group fails for restricted teacher
            const errArchived = await capture(editor.post({
                domainId,
                tid: trainingId.toHexString(),
                title: '练习题单',
                dag: emptyDag,
                pin: 0,
                audiencePublic: '0',
                audienceGroupIds: `${otherGroupId.toHexString()},${archivedGroupId.toHexString()}`,
            }));
            expect(errArchived).to.be.instanceOf(ValidationError);
            expect(editCalls).to.have.length(0);

            // Invalid ObjectId fails fast
            const errInvalid = await capture(editor.post({
                domainId,
                tid: trainingId.toHexString(),
                title: '练习题单',
                dag: emptyDag,
                pin: 0,
                audiencePublic: '0',
                audienceGroupIds: 'not-an-objectid',
            }));
            expect(errInvalid).to.be.instanceOf(ValidationError);
            expect(editCalls).to.have.length(0);

            // Keeping already-attached otherGroupId while adding ownGroupId succeeds
            await editor.post({
                domainId,
                tid: trainingId.toHexString(),
                title: '练习题单',
                dag: emptyDag,
                pin: 0,
                audiencePublic: '0',
                audienceGroupIds: `${otherGroupId.toHexString()},${ownGroupId.toHexString()}`,
            });
            expect(editCalls).to.have.length(1);

            // Switching to redeem-only (public=false, groupIds=[]) succeeds
            await editor.post({
                domainId,
                tid: trainingId.toHexString(),
                title: '练习题单',
                dag: emptyDag,
                pin: 0,
                audiencePublic: '0',
                audienceGroupIds: '',
            });
            expect(editCalls).to.have.length(2);
            expect(editCalls[1].set.problemSetAudience).to.deep.equal({ public: false, groupIds: [] });
        });
    });

    it('rejects editing own problem set when actor explicitly lacks PERM_EDIT_TRAINING_SELF', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentTraining = {
                docId: trainingId,
                kind: 'problem_set',
                owner: teacherUid,
                pin: 0,
                title: '无自编辑权限练习',
                content: '',
                description: '',
                dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [] }],
                problemSetAudience: { public: true, groupIds: [] },
            };
            const editor = makeEditor({ editTrainingSelf: false });
            const err = await capture(editor.prepare({ domainId, tid: trainingId.toHexString() }));
            expect(err).to.be.instanceOf(PermissionError);
        });
    });
});
