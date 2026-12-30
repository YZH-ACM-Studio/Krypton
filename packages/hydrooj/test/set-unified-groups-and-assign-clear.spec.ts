import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS } from '@hydrooj/common';
import { PermissionError, ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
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
const studentUid = 88;
const schoolA = new ObjectId('66d200000000000000000001');
const schoolB = new ObjectId('66d200000000000000000002');
const missingSchool = new ObjectId('66d200000000000000000099');
const ownGroupId = new ObjectId('66d210000000000000000001');
const syncedGroupId = new ObjectId('66d210000000000000000002');
const foreignGroupId = new ObjectId('66d210000000000000000003');
const setId = new ObjectId('64b000000000000000000088');

const originalLoad = Module._load;
const setSettingsTarget = require.resolve('../src/handler/set-settings.ts');
const contestHandlerTarget = require.resolve('../src/handler/contest.ts');
const teachWorkbenchLibTarget = require.resolve('../src/lib/teach-workbench.ts');
const busPath = require.resolve('../src/service/bus.ts');
const dbPath = require.resolve('../src/service/db.ts');
const contestModelPath = require.resolve('../src/model/contest.ts');
const contestTeamBatchPath = require.resolve('../src/model/contest-team-batch.ts');

let currentDoc: Tdoc;
const editWrites: Array<Partial<Tdoc>> = [];
const oplogCalls: Array<{ type: string; data: unknown }> = [];
const plannedBatchCalls: Array<{ domainId: string; contestId: ObjectId; nextBatchId: ObjectId | null; expectedBatchId: ObjectId | null }> = [];
const clearBatchCalls: Array<{ domainId: string; contestId: ObjectId }> = [];
let allowManageTeamBatches = true;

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
    if (parent?.filename === setSettingsTarget) {
        if (request === './contest') return { scheduleContestUnhide: async () => undefined };
        if (request === '../service/server') {
            return {
                Handler: class {},
                param: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
                Types: { String: {} },
            };
        }
        if (request === '../lib/teach-access') {
            return {
                assertTeachManage: async () => currentDoc,
                assertTeachCapability: async () => currentDoc,
                assertTeachView: async () => ({ doc: currentDoc, access: { canView: true, canEditContent: true } }),
            };
        }
        if (request === '../model/oplog') {
            return {
                log: async (_handler: unknown, type: string, data: unknown) => {
                    oplogCalls.push({ type, data });
                },
            };
        }
        if (request === '../model/setting') return { langs: { cc: { display: 'C++' } } };
        if (request === '../lib/set-publish-facts') {
            return {
                loadSetPublishFacts: async (doc: Tdoc) => ({
                    beginAt: doc.beginAt,
                    endAt: doc.endAt,
                    problemCount: doc.pids.length,
                    audienceConfirmed: true,
                    participantScopeMode: doc.participantScopeMode,
                    participantGroupIds: doc.participantGroupIds,
                }),
            };
        }
        if (request === '../model/contest') {
            return {
                edit: async (_domain: string, _id: ObjectId, patch: Partial<Tdoc>) => {
                    editWrites.push(patch);
                    currentDoc = { ...currentDoc, ...patch };
                },
                recalcStatus: async () => undefined,
                recalcConfiguredSet: async () => undefined,
            };
        }
        if (request === '../model/document') {
            return { TYPE_CONTEST: 30, coll: { updateOne: async () => ({}) } };
        }
        if (request === '../service/db') return { __esModule: true, default: dbStub };
    }
    if (parent?.filename === teachWorkbenchLibTarget) {
        if (request === '../model/user') {
            return {
                __esModule: true,
                default: {
                    async getList(_domain: string, uids: number[]) {
                        return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
                    },
                },
            };
        }
        if (request === '../model/problem') {
            return {
                __esModule: true,
                default: {
                    PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title'],
                    async getList(_domain: string, pids: number[]) {
                        return Object.fromEntries(pids.map((pid) => [
                            pid,
                            { docId: pid, pid: `P${pid}`, title: `题 ${pid}`, owner: teacherUid, problemKind: 'programming', config: { maxScore: 100 } },
                        ]));
                    },
                },
            };
        }
        if (request === '../model/system') return { __esModule: true, default: { get: () => null } };
    }
    if (typeof request === 'string') {
        try {
            const resolved = Module._resolveFilename(request, parent, isMain);
            if (resolved === contestModelPath && contestFacade) return contestFacade;
            if (resolved === busPath) return busStub;
            if (resolved === dbPath) return dbStub;
        } catch {
            // Keep default module loader for optional modules.
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

const contestModel = require(contestModelPath) as typeof import('../src/model/contest');
contestFacade = new Proxy(contestModel, {
    get(target, prop, receiver) {
        if (prop === 'getScoreboard') {
            return async () => [
                currentDoc,
                [
                    [{ type: 'rank', value: '#' }, { type: 'user', value: '用户' }],
                    [{ type: 'rank', value: 1 }, { type: 'user', value: studentUid, raw: studentUid }],
                ],
                { [studentUid]: { _id: studentUid, uname: 'alice' } },
                {},
            ];
        }
        if (prop === 'canShowScoreboardForUser') return async () => true;
        if (prop === 'isNotStarted') return () => false;
        if (prop === 'isDone') return () => false;
        if (prop === 'isLocked') return () => false;
        if (prop === 'getParticipationMode') return () => 'individual';
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
    },
});

delete require.cache[setSettingsTarget];
delete require.cache[contestHandlerTarget];
delete require.cache[teachWorkbenchLibTarget];

const setSettingsModule = require(setSettingsTarget) as { apply: (ctx: { Route: (...args: unknown[]) => void }) => Promise<void> };
const contestModule = require(contestHandlerTarget) as typeof import('../src/handler/contest');
const { buildTeachWorkbenchPayload } = require(teachWorkbenchLibTarget) as typeof import('../src/lib/teach-workbench');
const { PERM, PRIV } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');

Module._load = originalLoad;

interface SettingsHandlerInstance {
    domain: { _id: string };
    user: {
        _id: number;
        parentSchoolId: ObjectId[];
        hasPriv: (...privs: number[]) => boolean;
        hasPerm: (...perms: bigint[]) => boolean;
        own: (doc: { owner?: number }) => boolean;
    };
    args: Record<string, unknown>;
    request: { body: Record<string, unknown> };
    response: { body?: Record<string, unknown>; template?: string | null };
    checkPriv: () => void;
    get: (domain: string, type: string, id: string) => Promise<void>;
    post: (domain: string, type: string, id: string) => Promise<void>;
}

const settingsRoutes: Record<string, new () => SettingsHandlerInstance> = {};
void setSettingsModule.apply({
    Route(name: string, _path: string, Ctor: new () => SettingsHandlerInstance) {
        settingsRoutes[name] = Ctor;
    },
});

function makeDirectory() {
    const schools: StudentDirectorySchool[] = [
        { _id: schoolA, domainId, name: '民航大学', staffUids: [teacherUid] },
        { _id: schoolB, domainId, name: '外校大学', staffUids: [999] },
    ];
    const groups: StudentDirectoryGroup[] = [
        { _id: ownGroupId, domainId, name: '软工一班', schoolId: schoolA, ownerUid: teacherUid, origin: 'local' },
        { _id: syncedGroupId, domainId, name: '签到同步班', schoolId: schoolA, teacherAttachable: true, origin: 'classsignin' },
        { _id: foreignGroupId, domainId, name: '外校班', schoolId: schoolB, teacherAttachable: true },
    ];
    const students = [
        studentRecord({
            domainId,
            boundUserId: studentUid,
            studentId: '20260001',
            realName: '张三',
            schoolId: schoolA,
            groupIds: [ownGroupId, syncedGroupId],
        }),
    ];
    return new InMemoryStudentDirectory({ schools, groups, students });
}

function makeActor(options: {
    uid?: number;
    sysAdmin?: boolean;
    editContest?: boolean;
    editContestSelf?: boolean;
    editHomework?: boolean;
    owner?: boolean;
} = {}) {
    const uid = options.uid ?? teacherUid;
    return {
        _id: uid,
        parentSchoolId: [] as ObjectId[],
        hasPriv: (...privs: number[]) => Boolean(options.sysAdmin) && privs.every((p) => p === PRIV.PRIV_EDIT_SYSTEM),
        hasPerm: (...perms: bigint[]) => perms.every((p) => {
            if (p === PERM.PERM_EDIT_CONTEST) return Boolean(options.editContest);
            if (p === PERM.PERM_EDIT_CONTEST_SELF) return Boolean(options.editContestSelf);
            if (p === PERM.PERM_EDIT_HOMEWORK) return Boolean(options.editHomework);
            return false;
        }),
        own: (doc: { owner?: number }) => options.owner ?? (doc.owner === uid),
    };
}

function makeSettingsHandler(
    routeName: 'set_settings' | 'teach_clear_legacy_assign',
    body: Record<string, unknown> = {},
    actorOptions: Parameters<typeof makeActor>[0] = {},
): SettingsHandlerInstance {
    const Ctor = settingsRoutes[routeName];
    const instance = new Ctor();
    instance.domain = { _id: domainId };
    instance.user = makeActor(actorOptions);
    instance.args = {};
    instance.request = { body };
    instance.response = {};
    instance.checkPriv = () => undefined;
    return instance;
}

async function capture(work: Promise<unknown>): Promise<unknown> {
    try {
        await work;
        return undefined;
    } catch (error) {
        return error;
    }
}

after(() => {
    Module._load = originalLoad;
    delete require.cache[contestTeamBatchPath];
});

beforeEach(() => {
    editWrites.length = 0;
    oplogCalls.length = 0;
    plannedBatchCalls.length = 0;
    clearBatchCalls.length = 0;
    allowManageTeamBatches = true;
    require.cache[contestTeamBatchPath] = {
        id: contestTeamBatchPath,
        filename: contestTeamBatchPath,
        loaded: true,
        exports: {
            canManageTeamBatches: () => allowManageTeamBatches,
            async setContestPlannedBatch(
                d: string,
                cid: ObjectId,
                nextBatchId: ObjectId | null,
                expectedBatchId: ObjectId | null,
            ) {
                plannedBatchCalls.push({ domainId: d, contestId: cid, nextBatchId, expectedBatchId });
            },
            async clearContestTeamBatchPointers(d: string, cid: ObjectId) {
                clearBatchCalls.push({ domainId: d, contestId: cid });
            },
        },
    } as NodeModule;
    currentDoc = {
        _id: setId,
        docId: setId,
        domainId,
        docType: 30,
        owner: teacherUid,
        maintainer: [],
        rule: 'exam',
        title: '期中测验',
        content: '',
        pids: [101],
        attend: 0,
        assign: ['legacy-class-1', 'legacy-class-2'],
        beginAt: new Date('2099-01-01T00:00:00Z'),
        endAt: new Date('2099-01-01T02:00:00Z'),
        duration: 0,
        participantScopeMode: 'groups',
        participantGroupIds: [ownGroupId, syncedGroupId],
        participantSchoolIds: [],
        setConfig: createDraftConfig('exam'),
        unlocked: true,
        allowPrint: false,
        allowVirtual: false,
    };
});

after(() => {
    Module._load = originalLoad;
});

describe('Unified set-settings audience + authorization, school scope, legacyAssign clear, and scoreboard privacy', () => {
    it('merges audience and authorization in one CAS write, enforces authorization.groups ⊆ participantGroupIds, and sets setAudienceConfirmed', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const reader = makeSettingsHandler('set_settings');
            await reader.get(domainId, 'exam', setId.toHexString());
            const body = reader.response.body!;
            expect(body.legacyAssign).to.deep.equal(['legacy-class-1', 'legacy-class-2']);
            expect((body.schools as Array<{ _id: string }>).map((s) => s._id)).to.deep.equal([schoolA.toHexString()]);
            const syncedView = (body.groups as Array<Record<string, unknown>>).find((g) => g._id === syncedGroupId.toHexString());
            expect(syncedView).to.deep.include({ schoolName: '民航大学', origin: 'classsignin', attachable: true });

            // Out-of-scope authorization group must be rejected when participantScopeMode === 'groups'
            const outOfScopeSettings = {
                ...currentDoc.setConfig!.settings,
                authorization: {
                    defaults: SET_DEFAULT_PERMISSIONS,
                    groups: [{ ...SET_DEFAULT_PERMISSIONS, groupId: syncedGroupId.toHexString(), records: 'list' as const }],
                },
            };
            const errStray = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: outOfScopeSettings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                },
            }).post(domainId, 'exam', setId.toHexString()));
            expect(errStray).to.be.instanceOf(ValidationError);
            expect(editWrites).to.have.length(0);

            // Cleaning authorization.groups in the same request succeeds atomically in one revision bump
            const cleanedSettings = {
                ...currentDoc.setConfig!.settings,
                authorization: {
                    defaults: SET_DEFAULT_PERMISSIONS,
                    groups: [{ ...SET_DEFAULT_PERMISSIONS, groupId: ownGroupId.toHexString(), records: 'list' as const }],
                },
            };
            const post = makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: cleanedSettings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                },
            });
            await post.post(domainId, 'exam', setId.toHexString());
            expect(editWrites).to.have.length(1);
            expect(currentDoc.setConfig!.revision).to.equal(2);
            expect(currentDoc.setAudienceConfirmed).to.equal(true);
            expect(currentDoc.participantGroupIds?.map(String)).to.deep.equal([ownGroupId.toHexString()]);
            expect(currentDoc.setConfig!.settings.authorization?.groups.map((g) => g.groupId)).to.deep.equal([ownGroupId.toHexString()]);

            // Concurrent stale expectedRevision is rejected
            const errStale = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: cleanedSettings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                },
            }).post(domainId, 'exam', setId.toHexString()));
            expect(errStale).to.be.instanceOf(ValidationError);
            expect(editWrites).to.have.length(1);
        });
    });

    it('recognizes PERM_EDIT_CONTEST / PERM_EDIT_HOMEWORK as unrestricted and enforces resolveStaffSchoolScope for restricted teachers', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            // Restricted teacher cannot pick foreign schoolB or nonexistent missingSchool
            const errForeignSchool = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: currentDoc.setConfig!.settings,
                audience: {
                    participantScopeMode: 'schools',
                    participantSchoolIds: [schoolB.toHexString()],
                },
            }).post(domainId, 'exam', setId.toHexString()));
            expect(errForeignSchool).to.be.instanceOf(ValidationError);

            const errMissingSchool = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: currentDoc.setConfig!.settings,
                audience: {
                    participantScopeMode: 'schools',
                    participantSchoolIds: [missingSchool.toHexString()],
                },
            }, { editContest: true }).post(domainId, 'exam', setId.toHexString()));
            expect(errMissingSchool).to.be.instanceOf(ValidationError);

            // PERM_EDIT_CONTEST actor is unrestricted and can pick foreignGroupId and schoolB
            const adminRead = makeSettingsHandler('set_settings', {}, { editContest: true });
            await adminRead.get(domainId, 'exam', setId.toHexString());
            expect((adminRead.response.body!.schools as Array<{ _id: string }>).map((s) => s._id)).to.include(schoolB.toHexString());

            await makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: currentDoc.setConfig!.settings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [foreignGroupId.toHexString()],
                },
            }, { editContest: true }).post(domainId, 'exam', setId.toHexString());
            expect(currentDoc.participantGroupIds?.map(String)).to.deep.equal([foreignGroupId.toHexString()]);
        });
    });

    it('clears legacyAssign only via explicit clear-legacy-assign endpoint or operation with oplog audit and exposes it on TeachWorkbenchPayload', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const restricted = await buildTeachWorkbenchPayload(
                domainId,
                makeActor() as unknown as Parameters<typeof buildTeachWorkbenchPayload>[1],
                'exam',
                currentDoc,
            );
            expect(restricted.legacyAssign).to.deep.equal([]);
            const payload = await buildTeachWorkbenchPayload(
                domainId,
                makeActor({ editContestSelf: true }) as unknown as Parameters<typeof buildTeachWorkbenchPayload>[1],
                'exam',
                currentDoc,
            );
            expect(payload.legacyAssign).to.deep.equal(['legacy-class-1', 'legacy-class-2']);

            // Normal settings save does NOT wipe assign
            await makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: currentDoc.setConfig!.settings,
            }).post(domainId, 'exam', setId.toHexString());
            expect(currentDoc.assign).to.deep.equal(['legacy-class-1', 'legacy-class-2']);
            expect(oplogCalls).to.have.length(0);

            // Explicit POST /teach/:type/:id/clear-legacy-assign clears assign and writes oplog
            const clearHandler = makeSettingsHandler('teach_clear_legacy_assign');
            await clearHandler.post(domainId, 'exam', setId.toHexString());
            expect(currentDoc.assign).to.deep.equal([]);
            expect(clearHandler.response.body).to.deep.equal({
                legacyAssign: [],
                clearedCount: 2,
            });
            expect(oplogCalls).to.have.length(1);
            expect(oplogCalls[0].type).to.equal('teach.clear_legacy_assign');
            expect(oplogCalls[0].data).to.deep.include({
                domainId,
                teachType: 'exam',
                previousAssign: ['legacy-class-1', 'legacy-class-2'],
            });

            // Explicit operation='clear_legacy_assign' on set_settings also works
            currentDoc.assign = ['legacy-class-3'];
            const opHandler = makeSettingsHandler('set_settings', { operation: 'clear_legacy_assign' });
            await opHandler.post(domainId, 'exam', setId.toHexString());
            expect(currentDoc.assign).to.deep.equal([]);
            expect(oplogCalls).to.have.length(2);
        });
    });

    it('emits userbind scoreboardGroups and studentDict.groupIds ONLY to managers and leaks ZERO group/student info to ordinary students', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const registeredViews = new Map<string, { args: Record<string, unknown>; display: (...args: unknown[]) => Promise<void> }>();
            const fakeScoreboard = {
                addView(id: string, _name: string, args: Record<string, unknown>, opts: { display: (...a: unknown[]) => Promise<void> }) {
                    registeredViews.set(id, { args, display: opts.display });
                },
                getView(id: string) {
                    return registeredViews.get(id);
                },
                getAvailableViews: () => [{ id: 'default', name: 'Default' }],
            };
            const fakeCtx = {
                scoreboard: fakeScoreboard,
                worker: { addHandler() {} },
                plugin() {},
                Route() {},
                inject(_deps: string[], cb?: (injected: { Route: () => void; scoreboard: typeof fakeScoreboard }) => unknown) {
                    return cb ? cb({ Route() {}, scoreboard: fakeScoreboard }) : undefined;
                },
                provide() {},
                on() {},
                i18n: { load() {} },
            };
            await contestModule.apply(fakeCtx as unknown as Parameters<typeof contestModule.apply>[0]);
            expect(registeredViews.has('default')).to.equal(true);

            const ScoreboardHandler = contestModule.ContestScoreboardHandler as unknown as new () => {
                ctx: typeof fakeCtx;
                domain: { _id: string };
                tdoc: Tdoc;
                tsdoc?: Record<string, unknown>;
                user: ReturnType<typeof makeActor>;
                args: Record<string, unknown>;
                response: { body?: Record<string, unknown>; template?: string; pjax?: string };
                authoritativeDomainId: () => string;
                tsdocAsPublic: () => Record<string, unknown> | undefined;
                checkPerm: () => void;
                get: (domain: string, tid: ObjectId, viewId?: string) => Promise<void>;
            };

            // 1. Ordinary student: MUST NOT receive userbind groups or studentDict
            const studentHandler = Object.create(ScoreboardHandler.prototype) as InstanceType<typeof ScoreboardHandler>;
            studentHandler.ctx = fakeCtx;
            studentHandler.domain = { _id: domainId };
            studentHandler.tdoc = currentDoc;
            studentHandler.user = makeActor({ uid: studentUid, owner: false });
            studentHandler.args = {};
            studentHandler.response = {};
            studentHandler.authoritativeDomainId = () => domainId;
            studentHandler.tsdocAsPublic = () => undefined;
            studentHandler.checkPerm = () => { throw new Error('forbidden'); };

            await studentHandler.get(domainId, setId);
            expect(studentHandler.response.body!.studentDict).to.deep.equal({});
            expect(studentHandler.response.body!.groups).to.deep.equal([]);
            expect(studentHandler.response.body!.scoreboardGroups).to.deep.equal([]);

            // 2. Teacher owner: receives userbind scoreboardGroups (GroupRefView) and studentDict[uid].groupIds
            const teacherHandler = Object.create(ScoreboardHandler.prototype) as InstanceType<typeof ScoreboardHandler>;
            teacherHandler.ctx = fakeCtx;
            teacherHandler.domain = { _id: domainId };
            teacherHandler.tdoc = currentDoc;
            teacherHandler.user = makeActor({ uid: teacherUid, owner: true, editContestSelf: true });
            teacherHandler.args = {};
            teacherHandler.response = {};
            teacherHandler.authoritativeDomainId = () => domainId;
            teacherHandler.tsdocAsPublic = () => undefined;
            teacherHandler.checkPerm = () => undefined;

            await teacherHandler.get(domainId, setId);
            const tBody = teacherHandler.response.body!;
            expect(tBody.studentDict).to.deep.equal({
                [String(studentUid)]: {
                    studentId: '20260001',
                    realName: '张三',
                    groupIds: [ownGroupId.toHexString(), syncedGroupId.toHexString()],
                },
            });
            const sg = tBody.scoreboardGroups as Array<Record<string, unknown>>;
            expect(sg.map((g) => g._id)).to.have.members([ownGroupId.toHexString(), syncedGroupId.toHexString()]);
            expect(sg.find((g) => g._id === syncedGroupId.toHexString())).to.deep.include({
                schoolName: '民航大学',
                origin: 'classsignin',
            });
            expect(tBody.groups).to.deep.equal(sg);
        });
    });

    it('blocks switching participationMode to team when unrankRoster is enabled on SetSettingsHandler', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const acmConfig = createDraftConfig('contest');
            acmConfig.settings.codePolicy = 'acm';
            currentDoc.rule = 'contest';
            currentDoc.setConfig = acmConfig;
            currentDoc.unrankRosterEnabled = true;
            currentDoc.unrankRosterUids = [studentUid];

            const err = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: acmConfig.settings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                    participationMode: 'team',
                    participationRevision: 0,
                },
            }).post(domainId, 'exam', setId.toHexString()));

            expect(err).to.be.instanceOf(ValidationError);
            expect((err as InstanceType<typeof ValidationError>).params[0]).to.equal('rule');
            expect(String((err as InstanceType<typeof ValidationError>).params[2])).to.include('指定打星名单');
            expect(editWrites).to.have.length(0);
        });
    });

    it('checks canManageTeamBatches and unbinds plannedTeamBatchId when switching from team back to individual via SetSettingsHandler', async () => {
        await withStudentDirectory(makeDirectory(), async () => {
            const plannedBatchId = new ObjectId('66d290000000000000000001');
            const acmConfig = createDraftConfig('contest');
            acmConfig.settings.codePolicy = 'acm';
            currentDoc.rule = 'contest';
            currentDoc.setConfig = acmConfig;
            currentDoc.participationMode = 'team';
            currentDoc.plannedTeamBatchId = plannedBatchId;
            delete currentDoc.teamBatchId;

            // 1. Actor without canManageTeamBatches is rejected BEFORE any contest.edit write
            allowManageTeamBatches = false;
            const errPerm = await capture(makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: acmConfig.settings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                    participationMode: 'individual',
                    participationRevision: 0,
                },
            }).post(domainId, 'exam', setId.toHexString()));
            expect(errPerm).to.be.instanceOf(PermissionError);
            expect(editWrites).to.have.length(0);
            expect(plannedBatchCalls).to.have.length(0);

            // 2. Actor with canManageTeamBatches succeeds and unbinds plannedTeamBatchId
            allowManageTeamBatches = true;
            await makeSettingsHandler('set_settings', {
                expectedRevision: 1,
                settings: acmConfig.settings,
                audience: {
                    participantScopeMode: 'groups',
                    participantGroupIds: [ownGroupId.toHexString()],
                    participationMode: 'individual',
                    participationRevision: 0,
                },
            }).post(domainId, 'exam', setId.toHexString());
            expect(editWrites).to.have.length(1);
            expect(clearBatchCalls).to.have.length(0);
            expect(plannedBatchCalls).to.have.length(1);
            expect(plannedBatchCalls[0].domainId).to.equal(domainId);
            expect(plannedBatchCalls[0].contestId.equals(setId)).to.equal(true);
            expect(plannedBatchCalls[0].nextBatchId).to.equal(null);
            expect(plannedBatchCalls[0].expectedBatchId?.equals(plannedBatchId)).to.equal(true);
        });
    });
});
