import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
import { assertSetPublishable, createDraftConfig, SET_DEFAULT_PERMISSIONS } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory, type StudentDirectoryGroup, type StudentDirectorySchool } from '../src/service/student-directory';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    _resolveFilename: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => string;
};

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

const domainId = 'system';
const teacherUid = 21;
const schoolId = new ObjectId('66d200000000000000000001');
const ownGroupId = new ObjectId('66d210000000000000000001');
const otherGroupId = new ObjectId('66d210000000000000000002');
const courseId = new ObjectId('66d220000000000000000001');
const homeworkId = new ObjectId('66d230000000000000000001');

interface CourseStubDoc {
    docId: ObjectId;
    domainId: string;
    kind: 'course';
    owner: number;
    title: string;
    dag: Array<{ _id: number; title: string; requireNids: number[]; pids: number[] }>;
    courseGroupIds: ObjectId[];
}

interface HomeworkStubDoc {
    _id: ObjectId;
    docId: ObjectId;
    domainId: string;
    docType: number;
    owner: number;
    maintainer: number[];
    rule: 'homework';
    title: string;
    content: string;
    beginAt: Date;
    endAt: Date;
    penaltySince: Date;
    penaltyRules: Record<string, number>;
    pids: number[];
    assign: string[];
    participantScopeMode?: 'none' | 'groups' | 'schools';
    participantGroupIds?: ObjectId[];
    setConfig?: ReturnType<typeof createDraftConfig>;
    setAudienceConfirmed?: boolean;
}

let currentCourse: CourseStubDoc | null = null;
let currentHomework: HomeworkStubDoc | null = null;
const addCalls: Array<Record<string, unknown>> = [];
const editCalls: Array<Record<string, unknown>> = [];

const originalLoad = Module._load;
const homeworkPath = require.resolve('../src/handler/homework.ts');
const teachWorkbenchPath = require.resolve('../src/handler/teach-workbench.ts');
const publishFactsPath = require.resolve('../src/lib/set-publish-facts.ts');
const busPath = require.resolve('../src/service/bus.ts');
const dbPath = require.resolve('../src/service/db.ts');
const trainingPath = require.resolve('../src/model/training.ts');
const contestModelPath = require.resolve('../src/model/contest.ts');

const trainingStub = {
    async get() {
        return currentCourse;
    },
    async attachContestToCourseChapter() {
        return true;
    },
    getPids() {
        return [];
    },
};

const busStub = {
    parallel: async () => undefined,
    emit: () => undefined,
    on: () => () => undefined,
    once: () => undefined,
    parallelAllSettled: async () => undefined,
};

const dbStub = {
    collection() {
        const cursor = {
            toArray: async () => [],
            limit() { return this; },
            skip() { return this; },
            sort() { return this; },
            project() { return this; },
        };
        return {
            find: () => cursor,
            findOne: async () => null,
            countDocuments: async () => 0,
            updateOne: async () => ({ matchedCount: 0 }),
        };
    },
};

let contestFacade: object | null = null;

Module._load = function load(request, parent, isMain) {
    if (typeof request === 'string') {
        if (parent?.filename === teachWorkbenchPath && request === '../lib/teach-access') {
            return {
                assertTeachManage: async () => currentHomework,
                assertTeachCapability: async () => currentHomework,
                assertTeachView: async () => ({ doc: currentHomework, access: { canView: true, canEditContent: true } }),
            };
        }
        if (parent?.filename === publishFactsPath && request === '../model/problem') {
            return { getList: async () => ({ 101: { docId: 101, problemKind: 'programming', config: { maxScore: 100 } } }) };
        }
        if (parent?.filename?.endsWith('/lib/set-paper-facts.ts') && request === '../model/problem') {
            return { getList: async () => ({ 101: { docId: 101, problemKind: 'programming', config: { maxScore: 100 } } }) };
        }
        try {
            const resolved = Module._resolveFilename(request, parent, isMain);
            if (resolved === contestModelPath && contestFacade) return contestFacade;
            if (resolved === busPath) return busStub;
            if (resolved === dbPath) return dbStub;
            if (resolved === trainingPath) return trainingStub;
        } catch {
            // Keep default module loader for optional modules.
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

const contestModel = require('../src/model/contest.ts') as typeof import('../src/model/contest');
contestFacade = new Proxy(contestModel, {
    get(target, prop, receiver) {
        if (prop === 'get') {
            return async () => currentHomework;
        }
        if (prop === 'add') {
            return async (...args: unknown[]) => {
                addCalls.push((args[9] ?? {}) as Record<string, unknown>);
                return homeworkId;
            };
        }
        if (prop === 'edit') {
            return async (_domain: string, _id: ObjectId, patch: Record<string, unknown>) => {
                editCalls.push(patch);
                if (currentHomework) Object.assign(currentHomework, patch);
            };
        }
        if (prop === 'recalcStatus') return async () => undefined;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
    },
});

delete require.cache[homeworkPath];
delete require.cache[teachWorkbenchPath];
delete require.cache[publishFactsPath];

const homeworkModule = require(homeworkPath) as typeof import('../src/handler/homework');
const teachWorkbenchModule = require(teachWorkbenchPath) as typeof import('../src/handler/teach-workbench');
const { loadSetPublishFacts } = require(publishFactsPath) as typeof import('../src/lib/set-publish-facts');
const { PERM } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');

Module._load = originalLoad;

interface HandlerStub {
    domain: { _id: string };
    user: {
        _id: number;
        parentSchoolId: ObjectId[];
        timeZone: string;
        _problemAclLoaded: true;
        _problemAclDomainId: string;
        _pidNamespaceAclLoaded: true;
        _pidNamespaceAclDomainId: string;
        hasPerm: (...perms: bigint[]) => boolean;
        hasPriv: () => boolean;
        own: (doc: { owner?: number }) => boolean;
    };
    args: Record<string, unknown>;
    request: { body: Record<string, unknown>; headers: Record<string, string>; method: string; path: string; ip: string };
    response: { body: Record<string, unknown>; template?: string; redirect?: string };
    checkPerm: () => void;
    get?: (...args: unknown[]) => Promise<void>;
    post?: (...args: unknown[]) => Promise<void>;
    postUpdate?: (...args: unknown[]) => Promise<void>;
}

const hwRoutes: Record<string, new () => HandlerStub> = {};
void homeworkModule.apply({
    Route(name: string, _path: string, HandlerClass: new () => HandlerStub) {
        hwRoutes[name] = HandlerClass;
    },
    inject: async () => undefined,
} as unknown as Parameters<typeof homeworkModule.apply>[0]);

const teachRoutes: Record<string, new () => HandlerStub> = {};
void teachWorkbenchModule.apply({
    Route(name: string, _path: string, HandlerClass: new () => HandlerStub) {
        teachRoutes[name] = HandlerClass;
    },
});

function makeDirectory() {
    const schools: StudentDirectorySchool[] = [
        { _id: schoolId, domainId, name: '民航大学', staffUids: [teacherUid] },
    ];
    const groups: StudentDirectoryGroup[] = [
        { _id: ownGroupId, domainId, name: '软工一班', schoolId, ownerUid: teacherUid, origin: 'local' },
        { _id: otherGroupId, domainId, name: '同事二班', schoolId, ownerUid: 99, teacherAttachable: true },
    ];
    return new InMemoryStudentDirectory({ schools, groups });
}

function makeTeacherHandler<T extends HandlerStub>(Ctor: new () => T, body: Record<string, unknown> = {}): T {
    const h = Object.create(Ctor.prototype) as T;
    h.domain = { _id: domainId };
    h.user = {
        _id: teacherUid,
        parentSchoolId: [],
        timeZone: 'Asia/Shanghai',
        _problemAclLoaded: true,
        _problemAclDomainId: domainId,
        _pidNamespaceAclLoaded: true,
        _pidNamespaceAclDomainId: domainId,
        hasPerm: (...perms) => perms.every((perm) => perm === PERM.PERM_CREATE_HOMEWORK || perm === PERM.PERM_EDIT_HOMEWORK_SELF),
        hasPriv: () => false,
        own: (doc) => doc.owner === teacherUid,
    };
    h.args = {};
    h.request = { body, headers: {}, method: 'POST', path: '/', ip: '127.0.0.1' };
    h.response = { body: {} };
    h.checkPerm = () => undefined;
    return h;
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
    currentCourse = null;
    currentHomework = null;
    addCalls.length = 0;
    editCalls.length = 0;
});

after(() => {
    Module._load = originalLoad;
});

describe('Homework mandatory user groups and publish gate', () => {
    it('rejects homework postUpdate with mode none or empty participantGroupIds', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const editor = makeTeacherHandler(hwRoutes.homework_edit);
            const errNone = await capture(editor.postUpdate!(
                domainId, undefined, '2026-10-10', '08:00', '2026-10-12', '23:59', 0, {},
                '第一章作业', '说明', '', false, [], undefined, [], 'none', [], undefined, 0,
            ));
            expect(errNone).to.be.instanceOf(ValidationError);
            expect(String((errNone as InstanceType<typeof ValidationError>).params[2])).to.include('作业必须指定至少一个用户组');

            const errEmpty = await capture(editor.postUpdate!(
                domainId, undefined, '2026-10-10', '08:00', '2026-10-12', '23:59', 0, {},
                '第一章作业', '说明', '', false, [], undefined, [], 'groups', [], undefined, 0,
            ));
            expect(errEmpty).to.be.instanceOf(ValidationError);
            expect(addCalls).to.have.length(0);
        });
    });

    it('unlocks group selection for full-site course quizzes and enforces valid attachable groups on create', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentCourse = {
                docId: courseId,
                domainId,
                kind: 'course',
                owner: teacherUid,
                title: '全站算法公开课',
                dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [] }],
                courseGroupIds: [],
            };

            const editor = makeTeacherHandler(hwRoutes.homework_edit);
            await editor.get!(domainId, undefined, courseId, 1);
            const courseContext = editor.response.body.courseContext as { groupsLocked?: boolean };
            expect(courseContext.groupsLocked).to.equal(false);
            expect(editor.response.body.participantGroupIds).to.deep.equal([]);
            const scopeGroups = editor.response.body.scopeGroups as Array<Record<string, unknown>>;
            expect(scopeGroups.map((item) => item._id)).to.deep.equal([ownGroupId.toHexString()]);
            expect(scopeGroups[0]).to.deep.include({ schoolName: '民航大学', kind: 'own', attachable: true, origin: 'local' });

            // Creating a quiz on a full-site course without groups is rejected (never silently falls back to 'none')
            const errNoGroup = await capture(editor.postUpdate!(
                domainId, undefined, '2026-10-10', '08:00', '2026-10-12', '23:59', 0, {},
                '章节测验', '说明', '', false, [], undefined, [], 'none', [], courseId, 1,
            ));
            expect(errNoGroup).to.be.instanceOf(ValidationError);
            expect(addCalls).to.have.length(0);

            // Creating with foreign group is rejected by assertGroupsAttachable
            const errForeign = await capture(editor.postUpdate!(
                domainId, undefined, '2026-10-10', '08:00', '2026-10-12', '23:59', 0, {},
                '章节测验', '说明', '', false, [], undefined, [], 'groups', [otherGroupId.toHexString()], courseId, 1,
            ));
            expect(errForeign).to.be.instanceOf(ValidationError);
            expect(addCalls).to.have.length(0);

            // Creating with teacher's own group succeeds and writes participantScopeMode='groups'
            await editor.postUpdate!(
                domainId, undefined, '2026-10-10', '08:00', '2026-10-12', '23:59', 0, {},
                '章节测验', '说明', '', false, [], undefined, [], 'groups', [ownGroupId.toHexString()], courseId, 1,
            );
            expect(addCalls).to.have.length(1);
            expect(addCalls[0].participantScopeMode).to.equal('groups');
            expect((addCalls[0].participantGroupIds as ObjectId[]).map(String)).to.deep.equal([ownGroupId.toHexString()]);
        });
    });

    it('keeps group selection locked when the parent course already specifies courseGroupIds', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            currentCourse = {
                docId: courseId,
                domainId,
                kind: 'course',
                owner: teacherUid,
                title: '班级算法课',
                dag: [{ _id: 1, title: '第一章', requireNids: [], pids: [] }],
                courseGroupIds: [ownGroupId],
            };
            const editor = makeTeacherHandler(hwRoutes.homework_edit);
            await editor.get!(domainId, undefined, courseId, 1);
            const courseContext = editor.response.body.courseContext as { groupsLocked?: boolean };
            expect(courseContext.groupsLocked).to.equal(true);
            expect(editor.response.body.participantGroupIds).to.deep.equal([ownGroupId.toHexString()]);
        });
    });

    it('hard-blocks publishing empty-group homework even with confirmAudience=true and succeeds once a group is bound', async () => {
        const draftConfig = createDraftConfig('homework');
        currentHomework = {
            _id: homeworkId,
            docId: homeworkId,
            domainId,
            docType: 30,
            owner: teacherUid,
            maintainer: [],
            rule: 'homework',
            title: '待发布作业',
            content: '',
            beginAt: new Date('2099-10-10T08:00:00Z'),
            endAt: new Date('2099-10-12T08:00:00Z'),
            penaltySince: new Date('2099-10-12T08:00:00Z'),
            penaltyRules: {},
            pids: [101],
            assign: [],
            participantScopeMode: 'none',
            participantGroupIds: [],
            setConfig: draftConfig,
            setAudienceConfirmed: true,
        };

        // 1. Canonical assertSetPublishable + loadSetPublishFacts rejects empty-group homework
        const factsEmpty = await loadSetPublishFacts(currentHomework as unknown as Parameters<typeof loadSetPublishFacts>[0]);
        expect(factsEmpty.participantScopeMode).to.equal('none');
        expect(factsEmpty.participantGroupIds).to.deep.equal([]);
        expect(() => assertSetPublishable(draftConfig, factsEmpty)).to.throw(TypeError, 'set_config_homework_groups_required');

        // 2. TeachPublishHandler hard-blocks publish even with confirmAudience: true
        const publishEmpty = makeTeacherHandler(teachRoutes.teach_publish, { confirmAudience: true });
        const errPublish = await capture(publishEmpty.post!(domainId, 'homework', homeworkId.toHexString()));
        expect(errPublish).to.be.instanceOf(ValidationError);
        expect(String((errPublish as InstanceType<typeof ValidationError>).params[2])).to.include('作业发布前必须指定至少一个用户组');
        expect(editCalls).to.have.length(0);

        // 3. Once participantScopeMode='groups' with non-empty participantGroupIds, publishing succeeds
        currentHomework.participantScopeMode = 'groups';
        currentHomework.participantGroupIds = [ownGroupId];
        const publishOk = makeTeacherHandler(teachRoutes.teach_publish, { confirmAudience: true });
        await publishOk.post!(domainId, 'homework', homeworkId.toHexString());
        expect(editCalls).to.have.length(1);
        expect(publishOk.response.body.publication).to.equal('published');
    });

    it('rejects removing a group still referenced by setConfig.settings.authorization.groups on both legacy homework edit paths', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const draftConfig = createDraftConfig('homework');
            draftConfig.settings.authorization = {
                defaults: SET_DEFAULT_PERMISSIONS,
                groups: [{ ...SET_DEFAULT_PERMISSIONS, groupId: otherGroupId.toHexString(), records: 'list' }],
            };
            currentHomework = {
                _id: homeworkId,
                docId: homeworkId,
                domainId,
                docType: 30,
                owner: teacherUid,
                maintainer: [],
                rule: 'homework',
                title: '带分组授权作业',
                content: '',
                beginAt: new Date('2099-10-10T08:00:00Z'),
                endAt: new Date('2099-10-12T08:00:00Z'),
                penaltySince: new Date('2099-10-12T08:00:00Z'),
                penaltyRules: {},
                pids: [],
                assign: [],
                participantScopeMode: 'groups',
                participantGroupIds: [ownGroupId, otherGroupId],
                setConfig: draftConfig,
            };

            const editor = makeTeacherHandler(hwRoutes.homework_edit);

            // 1. Audience-only path (setConfig && !endAtDate) rejects stray authorization group
            const errAudienceOnly = await capture(editor.postUpdate!(
                domainId, homeworkId, '2099-10-10', '08:00', '2099-10-12', '23:59', 0, {},
                '带分组授权作业', '', '', false, [], undefined, [], 'groups', [ownGroupId.toHexString()], undefined, 0,
            ));
            expect(errAudienceOnly).to.be.instanceOf(ValidationError);
            expect((errAudienceOnly as InstanceType<typeof ValidationError>).params[0]).to.equal('authorization.groups');
            expect(editCalls).to.have.length(0);

            // 2. Full update path (with endAtDate/endAtTime) also rejects stray authorization group
            const errFull = await capture(editor.postUpdate!(
                domainId, homeworkId, '2099-10-10', '08:00', '2099-10-12', '23:59', 0, {},
                '带分组授权作业', '', '', false, [], undefined, [], 'groups', [ownGroupId.toHexString()], undefined, 0,
                undefined, undefined, undefined, false, '2099-10-12', '23:59',
            ));
            expect(errFull).to.be.instanceOf(ValidationError);
            expect((errFull as InstanceType<typeof ValidationError>).params[0]).to.equal('authorization.groups');
            expect(editCalls).to.have.length(0);

            // 3. Keeping the authorized group succeeds
            await editor.postUpdate!(
                domainId, homeworkId, '2099-10-10', '08:00', '2099-10-12', '23:59', 0, {},
                '带分组授权作业', '', '', false, [], undefined, [], 'groups', [ownGroupId.toHexString(), otherGroupId.toHexString()], undefined, 0,
            );
            expect(editCalls).to.have.length(1);
        });
    });
});
