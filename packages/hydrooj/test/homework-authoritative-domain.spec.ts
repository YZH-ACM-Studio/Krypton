import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { after, beforeEach, describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';
import { requirePublishedForStudent } from '../src/lib/set-publication';

const Module = require('module');

const PERM = new Proxy({}, { get: (_target, key: string) => key });
const PRIV = new Proxy({}, { get: (_target, key: string) => key });

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

class HandlerStub {}
const serverStub = {
    Handler: HandlerStub,
    param: noopDecorator,
    post: noopDecorator,
    Types: new Proxy({}, { get: () => () => ({}) }),
};

const errors = new Proxy(
    {},
    {
        get: (_target, key: string) =>
            class extends Error {
                name = key;
            },
    },
);

function cursor(rows: any[] = []) {
    const value: any = {
        project() {
            return value;
        },
        sort() {
            return value;
        },
        async toArray() {
            return rows;
        },
    };
    return value;
}

const calls: Array<{ model: string; domainId: string }> = [];
const contestAdds: any[][] = [];
const infoLogs: unknown[][] = [];
const courseAttaches: any[][] = [];
const contestDeletes: any[][] = [];
let currentHomework: any;
let currentStatus: any;
let currentCourse: any;
let studentGroupIds: ObjectId[] = [];
let contestDone = true;
let attachSucceeds = true;
const groupA = new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa');
const groupB = new ObjectId('bbbbbbbbbbbbbbbbbbbbbbbb');
const courseId = new ObjectId('cccccccccccccccccccccccc');
const homeworkId = new ObjectId('dddddddddddddddddddddddd');

const groupSchoolId = new ObjectId('eeeeeeeeeeeeeeeeeeeeeeee');

class HomeworkScopeDirectory extends InMemoryStudentDirectory {
    async findStudentByUserId(domainId: string, userId: number) {
        return studentRecord({ domainId, boundUserId: userId, groupIds: studentGroupIds });
    }

    async listUserGroups(domainId: string) {
        return [
            { _id: groupA, domainId, schoolId: groupSchoolId, name: 'A 班' },
            { _id: groupB, domainId, schoolId: groupSchoolId, name: 'B 班' },
        ];
    }
}
registerStudentDirectory(new HomeworkScopeDirectory());

(global as any).Hydro = { model: {} };
const { homeworkParticipantScopeAllows } = require('../src/model/homework-access.ts');

const contestStub: any = {
    requirePublishedForStudent,
    async get(domainId: string) {
        calls.push({ model: 'contest.get', domainId });
        return currentHomework;
    },
    async getStatus(domainId: string) {
        calls.push({ model: 'contest.getStatus', domainId });
        return currentStatus;
    },
    async add(...args: any[]) {
        contestAdds.push(args);
        return homeworkId;
    },
    async attend(domainId: string) {
        calls.push({ model: 'contest.attend', domainId });
    },
    async del(...args: any[]) {
        contestDeletes.push(args);
    },
    getMulti(domainId: string, _query: any) {
        calls.push({ model: 'contest.getMulti', domainId });
        return cursor();
    },
    isExtended: () => false,
    isNotStarted: () => false,
    isDone: () => contestDone,
    isOngoing: () => false,
    canShowSelfRecordForUser: async () => true,
    canShowScoreboardForUser: async () => true,
};

const trainingStub = {
    getMulti(domainId: string) {
        calls.push({ model: 'training.getMulti', domainId });
        return cursor();
    },
    async get(domainId: string) {
        calls.push({ model: 'training.get', domainId });
        return currentCourse;
    },
    async attachContestToCourseChapter(...args: any[]) {
        courseAttaches.push(args);
        return attachSucceeds;
    },
};

const discussionStub = {
    getMulti(domainId: string) {
        calls.push({ model: 'discussion.getMulti', domainId });
        return cursor();
    },
};

const problemStub = {
    PROJECTION_CONTEST_LIST: ['docId', 'title'],
    PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'content', 'config'],
    async getList(domainId: string) {
        calls.push({ model: 'problem.getList', domainId });
        return {};
    },
    assertProblemAclDomain() {
        return undefined;
    },
};

const recordStub = {
    async getList(domainId: string) {
        calls.push({ model: 'record.getList', domainId });
        return {};
    },
};

const userStub = {
    async getList(domainId: string) {
        calls.push({ model: 'user.getList', domainId });
        return {};
    },
    async listGroup() {
        return [];
    },
};

const contestHandlerStub = {
    ContestCodeHandler: class {},
    ContestFileDownloadHandler: class {},
    ContestScoreboardHandler: class {},
};

const homeworkPath = require.resolve('../src/handler/homework.ts');
const isolatedHelpers = new Set([
    '../src/lib/set-student-state.ts', '../src/lib/set-publish-facts.ts',
    '../src/lib/set-participation-access.ts', '../src/lib/container-visibility.ts',
].map((request) => require.resolve(request)));
function unexpectedFormalRound() {
    throw new Error('Legacy homework fixture must not access formal round persistence');
}
const roundStub = {
    participantKey: unexpectedFormalRound,
    settleParticipantRounds: unexpectedFormalRound,
    getOfficialAnswers: unexpectedFormalRound,
};
const originalLoad = Module._load;
const cacheBefore = new Set(Object.keys(require.cache));
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const fromHomework = parent?.filename === homeworkPath || isolatedHelpers.has(parent?.filename);
    if (fromHomework && request === '@hydrooj/utils/lib/utils') {
        return { sortFiles: (files: any[]) => files, Time: { day: 86400000 } };
    }
    if (fromHomework && request === '@hydrooj/utils') {
        return {
            Logger: class {
                error() {}

                info(...args: unknown[]) {
                    infoLogs.push(args);
                }

                warn() {}
            },
        };
    }
    if (fromHomework && request === '../error') return errors;
    if (fromHomework && request === '../interface') return {};
    if (fromHomework && request === '../model/builtin') return { PERM, PRIV };
    if (fromHomework && request === '../model/contest') return contestStub;
    if (fromHomework && request === '../model/exam-control') {
        return {
            async latchContestFeedbackBeforeSettingsChange() { return undefined; },
            async latchContestFeedbackAfterSettingsChange() { return undefined; },
            async recordExamParticipantEntry() { return undefined; },
            async assertParticipantCanOpenRound() { return undefined; },
            async assertParticipantCanWrite() { return undefined; },
            async hasActiveExtendedRoundForUser() { return false; },
            async resolveContestAfterDeadlineState(_d: string, _t: ObjectId, now = new Date()) {
                return { open: false, bufferEndAt: now, blockingCount: 0, latestBlockingDeadline: null };
            },
            async getParticipantControl() {
                return {
                    firstEnteredAt: null,
                    paused: false,
                    pausedAt: null,
                    pausedBy: null,
                    controlVersion: 0,
                    networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null },
                    roundFeedbackFacts: {},
                };
            },
            computeEffectiveNetworkWait(control: any) {
                return control?.networkWait ?? { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null };
            },
        };
    }
    if (fromHomework && request === '../model/set-round') return roundStub;
    if (fromHomework && request === '../lib/set-basic-edit') {
        return { assertSetBasicEdit: unexpectedFormalRound, planSetPaperEdit: unexpectedFormalRound };
    }
    if (fromHomework && request === './course-exam-gate') return { async assertCourseExamWatchGate() { return undefined; } };
    if (fromHomework && request === '../model/discussion') return discussionStub;
    if (fromHomework && request === '../model/document') return { TYPE_CONTEST: 30 };
    if (fromHomework && request === '../model/oplog') return { add() { throw new Error('Unexpected score edit'); } };
    if (fromHomework && request === '../model/problem') return problemStub;
    if (fromHomework && request === '../model/problem-access') {
        return {
            assertProblemBankSelection: async () => undefined,
            async readContextViewableProblems(domainId: string, _user: unknown, pids: number[], context: { kind: string }, adapters: any) {
                calls.push({ model: 'readContextViewableProblems', domainId });
                if (context.kind !== 'homework-membership') throw new TypeError(context.kind);
                return adapters.readContainer(pids);
            },
        };
    }
    if (fromHomework && request === '../model/record') return recordStub;
    if (fromHomework && request === '../model/storage') return {};
    if (fromHomework && request === '../model/system') return { get: () => 1024 };
    if (fromHomework && request === '../model/training') return trainingStub;
    if (fromHomework && request === '../lib/course-access') {
        return {
            canManageCourse(user: any, tdoc: any, perm: unknown) {
                return user.own(tdoc) || user.hasPerm(perm) || user.hasPriv('PRIV_EDIT_SYSTEM');
            },
            async assertCourseAccessible() {
                return undefined;
            },
        };
    }
    if (fromHomework && request === '../model/user') return userStub;
    if (fromHomework && request === '../service/server') return serverStub;
    if (fromHomework && request === './contest') return contestHandlerStub;
    // P4 reads drafts, student-safe statements, and the teach manage check while building the workspace.
    if (fromHomework && (request === '../model/paper-draft' || request === '../model/paper-draft.ts')) {
        return {
            async getDraftsForUser(domainId: string) {
                calls.push({ model: 'paperDraft.getDraftsForUser', domainId: String(domainId) });
                return [];
            },
        };
    }
    if (fromHomework && (request === './paper' || request === './paper.ts')) {
        return {
            projectAndAbsolutizeStudentPdict(_handler: unknown, pdict: Record<string, Record<string, unknown>> | null | undefined) {
                const out: Record<string, Record<string, unknown>> = {};
                if (!pdict || typeof pdict !== 'object') return out;
                for (const [key, doc] of Object.entries(pdict)) {
                    if (!doc || typeof doc !== 'object') continue;
                    const next: Record<string, unknown> = { ...doc };
                    const config = next.config;
                    if (config && typeof config === 'object' && !Array.isArray(config)) {
                        const safe: Record<string, unknown> = { ...(config as Record<string, unknown>) };
                        delete safe.answers;
                        next.config = safe;
                    }
                    out[key] = next;
                }
                return out;
            },
            workspaceCodeLangRange() {
                return {};
            },
        };
    }
    if (fromHomework && (request === '../lib/teach-access' || request === '../lib/teach-access.ts')) {
        return {
            canManageTeachContainer(
                actor: { own: (doc: { owner?: number }) => boolean; hasPerm: (perm: unknown) => boolean; hasPriv: (priv: unknown) => boolean },
                type: string,
                doc: { owner?: number },
            ) {
                if (type !== 'homework') return false;
                const perm = PERM as Record<string, unknown>;
                const priv = PRIV as Record<string, unknown>;
                return actor.hasPriv(priv.PRIV_EDIT_SYSTEM)
                    || (actor.own(doc) ? actor.hasPerm(perm.PERM_EDIT_HOMEWORK_SELF) : actor.hasPerm(perm.PERM_EDIT_HOMEWORK));
            },
        };
    }
    if (fromHomework && (request === '../model/setting' || request === '../model/setting.ts')) {
        return { SETTINGS_BY_KEY: { codeLang: { range: {} } } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let homeworkModule: typeof import('../src/handler/homework');
try {
    delete require.cache[homeworkPath];
    homeworkModule = require(homeworkPath);
} catch (error) {
    Module._load = originalLoad;
    throw error;
}

after(() => {
    Module._load = originalLoad;
    for (const key of Object.keys(require.cache)) if (!cacheBefore.has(key)) delete require.cache[key];
});

const routes: Record<string, any> = {};
void homeworkModule.apply({
    Route(name: string, _path: string, HandlerClass: any) {
        routes[name] = HandlerClass;
    },
    async inject(_deps: string[], callback: (ctx: any) => unknown) {
        return callback({
            Route() {
                return undefined;
            },
        });
    },
} as any);

function makeHandler(HandlerClass: any, userOverrides: Record<string, unknown> = {}) {
    const handler = new HandlerClass();
    Object.assign(handler, {
        domain: { _id: 'system' },
        user: {
            _id: 42,
            group: [],
            hasPerm: () => true,
            hasPriv: () => false,
            own: () => true,
            timeZone: 'UTC',
            ...userOverrides,
        },
        response: { body: {} },
        request: { ip: '127.0.0.1' },
        paginate: async () => [[], 1, 0],
        url: (name: string, args: any = {}) => (name === 'course_detail' ? `/course/${args.tid}` : '/target'),
        back: () => undefined,
        checkPerm: () => undefined,
    });
    return handler;
}

beforeEach(() => {
    calls.length = 0;
    contestAdds.length = 0;
    infoLogs.length = 0;
    courseAttaches.length = 0;
    contestDeletes.length = 0;
    studentGroupIds = [];
    contestDone = true;
    attachSucceeds = true;
    const openAt = Date.now();
    currentHomework = {
        domainId: 'system',
        docId: homeworkId,
        owner: 42,
        maintainer: [],
        rule: 'homework',
        title: 'Homework',
        content: '',
        pids: [11],
        assign: [],
        files: [],
        beginAt: new Date(openAt - 60 * 60 * 1000),
        endAt: new Date(openAt + 4 * 60 * 60 * 1000),
        penaltySince: new Date(openAt + 4 * 60 * 60 * 1000),
    };
    currentStatus = {
        attend: 1,
        startAt: new Date(),
        journal: [{ pid: 11, rid: 'record-1', status: 1, score: 0 }],
    };
    currentCourse = {
        domainId: 'system',
        docId: courseId,
        owner: 42,
        kind: 'course',
        title: '程序设计',
        courseGroupIds: [groupA],
        dag: [{ _id: 3, title: '循环', pids: [], requireNids: [], tids: [] }],
    };
});

describe('homework authoritative domain', () => {
    it('keeps prepare, status, discussion, user, problem and record reads in the handler domain', async () => {
        const handler = makeHandler(routes.homework_detail);

        await handler.prepare('forged-domain', 'homework');
        await handler.get('forged-domain', 'homework', 1);

        expect(calls.map((call) => call.model)).to.include.members([
            'contest.get',
            'contest.getStatus',
            'discussion.getMulti',
            'user.getList',
            'readContextViewableProblems',
            'problem.getList',
            'record.getList',
        ]);
        expect(calls.filter((call) => call.domainId !== 'system')).to.deep.equal([]);
        expect(handler.response.body.tdoc).to.equal(currentHomework);
    });

    it('contains no homework handler model path that consumes a raw method domain', () => {
        const source = readFileSync(homeworkPath, 'utf8');
        const sections = [
            ['class HomeworkMainHandler', 'class HomeworkDetailHandler'],
            ['class HomeworkDetailHandler', 'class HomeworkEditHandler'],
            ['class HomeworkEditHandler', 'export class HomeworkFilesHandler'],
            ['export class HomeworkFilesHandler', 'export async function apply'],
        ];
        for (const [start, end] of sections) {
            const body = source.slice(source.indexOf(start), source.indexOf(end));
            expect(body, start).not.to.match(/async\s+\w+\s*\(\s*(?:\{\s*)?domainId\b/);
            expect(body, start).not.to.match(/(?:contest|problem|user|discussion|record)\.\w+\(\s*_?domainId\b/);
        }
    });

    it('declares homework-membership and injects getList(..., true) as the container adapter', () => {
        const source = readFileSync(homeworkPath, 'utf8');
        expect(source).to.include("kind: 'homework-membership'");
        expect(source).to.include('readContextViewableProblems(');
        expect(source).to.include('problem.getList(authoritativeDomainId, pids, true, true, problem.PROJECTION_CONTEST_LIST)');
        expect(source).not.to.include('canViewAllContestProblems');
        expect(source).not.to.include('contest-membership');
        expect(source).not.to.include('loadManagedContainerPids');
    });
});

describe('P3.7 course homework scope', () => {
    it('allows A class and rejects B class before detail or attend', async () => {
        currentHomework = {
            ...currentHomework,
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        };
        const user = { own: () => false, hasPerm: () => false };

        studentGroupIds = [groupA];
        const allowed = makeHandler(routes.homework_detail, user);
        await allowed.prepare('forged-domain', homeworkId);
        contestDone = false;
        await allowed.postAttend({ domainId: 'forged-domain' });
        expect(calls.filter((call) => call.model === 'contest.attend')).to.have.length(1);

        studentGroupIds = [groupB];
        const denied = makeHandler(routes.homework_detail, user);
        let error: any;
        try {
            await denied.prepare('forged-domain', homeworkId);
        } catch (caught) {
            error = caught;
        }
        expect(error?.name).to.equal('NotAssignedError');
        expect(calls.filter((call) => call.model === 'contest.attend')).to.have.length(1);
    });

    it('sends the old homework list to the unified problem-set list without querying', async () => {
        // student-sets-entry D9: GET /homework redirects to /problem-sets. The group-scoped
        // student list query now lives in lib/student-sets-load.ts (student-sets-load.spec.ts).
        studentGroupIds = [groupA];
        const handler = makeHandler(routes.homework_main, {
            hasPerm: () => false,
        });
        handler.url = (name: string) => (name === 'training_main' ? '/problem-sets' : '/target');
        await handler.get('forged-domain', '', 1, '');
        expect(handler.response.redirect).to.equal('/problem-sets');
        expect(calls.filter((call) => call.model.startsWith('contest.'))).to.deep.equal([]);
    });

    it('combines legacy assign and participant groups while preserving manager bypass', async () => {
        currentHomework = {
            ...currentHomework,
            assign: ['legacy-a'],
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
        };
        studentGroupIds = [groupA];
        const student = makeHandler(routes.homework_detail, {
            own: () => false,
            hasPerm: () => false,
            group: [],
        });
        let error: any;
        try {
            await student.prepare('forged-domain', homeworkId);
        } catch (caught) {
            error = caught;
        }
        expect(error?.name).to.equal('NotAssignedError');

        studentGroupIds = [groupB];
        const manager = makeHandler(routes.homework_detail, {
            own: () => false,
            hasPerm: () => true,
            group: [],
        });
        await manager.prepare('forged-domain', homeworkId);
    });

    it('prefills a course quiz, stores the canonical groups, and attaches it atomically to the chapter', async () => {
        const handler = makeHandler(routes.homework_create);
        await handler.get('forged-domain', undefined, courseId, 3);
        expect(handler.response.body.tdoc.title).to.equal('程序设计 · 循环');
        expect(handler.response.body.participantGroupIds).to.deep.equal([String(groupA)]);

        await handler.postUpdate(
            'forged-domain',
            undefined,
            '2026-07-13',
            '00:00',
            '2026-07-20',
            '23:59',
            1,
            { 1: 0.9 },
            '程序设计 · 循环',
            '',
            '101',
            false,
            [],
            [],
            [],
            'none',
            [],
            courseId,
            3,
        );
        const createData = contestAdds[0][9];
        expect(createData.participantScopeMode).to.equal('groups');
        expect(createData.participantGroupIds.map(String)).to.deep.equal([String(groupA)]);
        expect(courseAttaches).to.deep.equal([['system', courseId, 3, homeworkId]]);
        expect(handler.response.redirect).to.equal(`/course/${courseId}?chapter=3`);
        expect(calls.filter((call) => call.domainId !== 'system')).to.deep.equal([]);
    });

    it('rejects a forged course shortcut before creating a homework', async () => {
        const handler = makeHandler(routes.homework_create, {
            own: () => false,
            hasPerm: () => false,
            hasPriv: () => false,
        });
        let error: any;
        try {
            await handler.get('forged-domain', undefined, courseId, 3);
        } catch (caught) {
            error = caught;
        }
        expect(error?.name).to.equal('PermissionError');
        expect(contestAdds).to.deep.equal([]);
        expect(courseAttaches).to.deep.equal([]);
    });

    it('lets PRIV open homework create without CREATE_HOMEWORK', async () => {
        const handler = makeHandler(routes.homework_create, {
            hasPerm: () => false,
            hasPriv: (priv: string) => priv === 'PRIV_EDIT_SYSTEM',
        });
        handler.checkPerm = () => {
            throw new Error('CREATE_HOMEWORK should not be required for PRIV');
        };
        await handler.get('forged-domain');
        expect(handler.response.body.page_name).to.equal('homework_create');
    });

    it('rejects homework create GET when the course shortcut is stale', async () => {
        const missingCourse = makeHandler(routes.homework_create);
        currentCourse = { ...currentCourse, kind: 'problem_set' };
        let missingCourseError: any;
        try {
            await missingCourse.get('forged-domain', undefined, courseId, 3);
        } catch (caught) {
            missingCourseError = caught;
        }
        expect(missingCourseError?.name).to.equal('ValidationError');

        currentCourse = {
            domainId: 'system',
            docId: courseId,
            owner: 42,
            kind: 'course',
            title: '程序设计',
            courseGroupIds: [groupA],
            dag: [{ _id: 3, title: '循环', pids: [], requireNids: [], tids: [] }],
        };
        const missingChapter = makeHandler(routes.homework_create);
        let missingChapterError: any;
        try {
            await missingChapter.get('forged-domain', undefined, courseId, 9);
        } catch (caught) {
            missingChapterError = caught;
        }
        expect(missingChapterError?.name).to.equal('ValidationError');
    });

    it('still rejects a stale course shortcut on homework create POST', async () => {
        const handler = makeHandler(routes.homework_create);
        currentCourse = { ...currentCourse, kind: 'problem_set' };
        let error: any;
        try {
            await handler.postUpdate(
                'forged-domain',
                undefined,
                '2026-07-13',
                '00:00',
                '2026-07-20',
                '23:59',
                1,
                { 1: 0.9 },
                '程序设计 · 循环',
                '',
                '101',
                false,
                [],
                [],
                [],
                'none',
                [],
                courseId,
                3,
            );
        } catch (caught) {
            error = caught;
        }
        expect(error?.name).to.equal('ValidationError');
        expect(contestAdds).to.deep.equal([]);
    });

    it('rejects ordinary homework when participant scope is none or missing', () => {
        expect(homeworkParticipantScopeAllows({ participantScopeMode: 'none' } as any, new Set())).to.equal(false);
        expect(homeworkParticipantScopeAllows({} as any, new Set())).to.equal(false);
    });

    it('creates an ordinary homework without course scope or chapter attachment', async () => {
        const handler = makeHandler(routes.homework_create);
        await handler.postUpdate(
            'forged-domain',
            undefined,
            '2026-07-13',
            '00:00',
            '2026-07-20',
            '23:59',
            1,
            { 1: 0.9 },
            '普通作业',
            '',
            '101',
            false,
            [],
            [],
            [],
            'none',
            [],
            undefined,
            0,
        );
        expect(contestAdds[0][9]).to.deep.include({
            participantScopeMode: 'none',
            participantGroupIds: [],
        });
        expect(courseAttaches).to.deep.equal([]);
        expect(handler.response.redirect).to.equal('/target');
        const saveLog = infoLogs.find(([message]) => String(message).startsWith('Homework save '));
        expect(saveLog?.slice(1, 4)).to.deep.equal(['system', 42, homeworkId]);
    });

    it('deletes the newly created homework when chapter attachment loses the race', async () => {
        attachSucceeds = false;
        const handler = makeHandler(routes.homework_create);
        let error: any;
        try {
            await handler.postUpdate(
                'forged-domain',
                undefined,
                '2026-07-13',
                '00:00',
                '2026-07-20',
                '23:59',
                1,
                { 1: 0.9 },
                '程序设计 · 循环',
                '',
                '101',
                false,
                [],
                [],
                [],
                'none',
                [],
                courseId,
                3,
            );
        } catch (caught) {
            error = caught;
        }
        expect(error?.name).to.equal('ValidationError');
        expect(contestDeletes).to.deep.equal([['system', homeworkId]]);
    });

    it('routes every homework enumeration and reused contest entry through the shared access boundary', () => {
        const homework = readFileSync(homeworkPath, 'utf8');
        const home = readFileSync(require.resolve('../src/handler/home.ts'), 'utf8');
        const contest = readFileSync(require.resolve('../src/handler/contest.ts'), 'utf8');
        const homeworkMain = homework.slice(
            homework.indexOf('class HomeworkMainHandler'),
            homework.indexOf('class HomeworkDetailHandler'),
        );
        expect(homeworkMain).to.include("this.response.redirect = this.url('training_main')");
        expect(homeworkMain).not.to.include('@param(');
        expect(homework).to.include('assertHomeworkAccess(authoritativeDomainId, this.tdoc, this.user)');
        expect(homework).to.include('canManageCourse(handlerUser, course, PERM.PERM_EDIT_COURSE)');
        expect(homework).to.include('assertCourseAccessible(domainId, handlerUser._id, course)');
        expect(homework).to.include('else if (!canCreateHomework(this.user)) this.checkPerm(PERM.PERM_CREATE_HOMEWORK)');
        expect(homework).to.include('canDeleteHomework: canDeleteHomework(this.user, this.tdoc)');
        expect(homework).to.include('throw error;');
        expect(homework).not.to.include('HomeworkMainHandler, PERM.PERM_VIEW_HOMEWORK');
        expect(homework).not.to.include('HomeworkDetailHandler, PERM.PERM_VIEW_HOMEWORK');
        expect(homework).not.to.include('HomeworkFilesHandler, PERM.PERM_VIEW_HOMEWORK');
        expect(homework).not.to.include('ContestFileDownloadHandler, PERM.PERM_VIEW_HOMEWORK');
        expect(homework).to.include('class HomeworkFileDownloadHandler extends ContestFileDownloadHandler');
        expect(homework).to.include("this.tdoc.rule !== 'homework'");
        expect(homework).to.include('HomeworkFileDownloadHandler');
        expect(homework).to.include('ContestCodeHandler, PERM.PERM_VIEW_HOMEWORK');
        expect(homework).to.include('async function assertHomeworkManageOrHide(');
        expect(homework).to.include("tdoc.rule !== 'homework'");
        expect(homework).to.include('assertHomeworkAccess(domainId, tdoc, actor)');
        expect(homework).to.include("error.name === 'NotAssignedError'");
        const editSection = homework.slice(homework.indexOf('class HomeworkEditHandler'), homework.indexOf('export class HomeworkFilesHandler'));
        const filesSection = homework.slice(homework.indexOf('export class HomeworkFilesHandler'), homework.indexOf('export async function apply'));
        expect(editSection).to.include('assertHomeworkManageOrHide(authoritativeDomainId, tdoc, this.user, canEditHomework(this.user, tdoc)');
        expect(editSection).to.include('assertHomeworkManageOrHide(authoritativeDomainId, tdoc, this.user, canDeleteHomework(this.user, tdoc)');
        expect(filesSection).not.to.include('assertCanEditHomework');
        expect(filesSection).to.include('assertHomeworkManageOrHide(');
        expect(filesSection).to.include('PERM.PERM_EDIT_HOMEWORK');
        const management = contest.slice(
            contest.indexOf('export class ContestManagementBaseHandler'),
            contest.indexOf('export class ContestCodeHandler'),
        );
        expect(management).to.include('async __prepare(');
        expect(management).to.include('NotAssignedError');
        expect(management).to.include('if (!storedRuleAllows(this.tdoc))');
        const ruleGate = contest.slice(contest.indexOf('function storedRuleAllows('), contest.indexOf('function unrankRosterRule('));
        expect(ruleGate, 'legacy rule visibility remains checked by the shared entry gate')
            .to.include('return !!rule && (!rule.hidden || (!!feature && rule.features?.includes(feature)));');
        expect(management).to.include('throw new ContestNotFoundError(this.authoritativeDomainId(), tid)');
        expect(home).to.include('buildHomeworkListAccessFilter(');
        expect(contest).to.include('async function assertHomeworkAccessOrHide(');
        expect(contest.match(/assertHomeworkAccess\(/g)).to.have.length(1);
        const hideAssign = contest.slice(
            contest.indexOf('async function hideAssignRestrictedContest'),
            contest.indexOf('async function assertHomeworkAccessOrHide'),
        );
        expect(hideAssign).to.include('PERM.PERM_EDIT_CONTEST');
        expect(hideAssign).to.include('PERM.PERM_VIEW_HIDDEN_CONTEST');
        expect(hideAssign).not.to.include('PRIV.PRIV_EDIT_SYSTEM');
        const detailPrepare = contest.slice(
            contest.indexOf('export class ContestDetailBaseHandler'),
            contest.indexOf('const isAdminBypass = this.user.own(this.tdoc)'),
        );
        expect(detailPrepare).to.include('if (!postContestPracticeEligible) {');
        expect(detailPrepare).to.include('await hideAssignRestrictedContest(authoritativeDomainId, this.tdoc, this.user)');
        expect(detailPrepare).not.to.include('NotAssignedError');
        const legacyAssignGate = detailPrepare.slice(detailPrepare.indexOf('const postContestPracticeEligible ='));
        expect(legacyAssignGate, 'publication preview permission does not bypass the legacy assign gate')
            .not.to.include('PRIV.PRIV_EDIT_SYSTEM');
        expect(detailPrepare).to.include('contest.requirePublishedForStudent(this.tdoc, contestManager)');
        const scopeMiss = contest.slice(contest.indexOf("result.reason === 'scope_miss'"), contest.indexOf("result.reason === 'client_only'"));
        expect(scopeMiss).to.include('throw new ContestNotFoundError(authoritativeDomainId, tid)');
        expect(contest).to.include('else await hideAssignRestrictedContest(authoritativeDomainId, tdoc, this.user)');
        const fileDownload = contest.slice(
            contest.indexOf('export class ContestFileDownloadHandler'),
            contest.indexOf('export class ContestUserHandler'),
        );
        expect(fileDownload).to.include('requireContestViewUnlessEditor(this, this.tdoc)');
        expect(fileDownload).to.include("throw localizeError(new NotFoundError(filename), 'Resource {0} not found.', filename)");
        expect(fileDownload.indexOf("throw localizeError(new NotFoundError(filename), 'Resource {0} not found.', filename)")).to.be.lessThan(
            fileDownload.indexOf("type === 'private' && !this.user.own(this.tdoc)"),
        );
        const codeHandler = contest.slice(contest.indexOf('export class ContestCodeHandler'), contest.indexOf('export class ContestManagementHandler'));
        const downloadGateAt = codeHandler.indexOf("if (!storedRuleAllows(tdoc, 'download'))");
        expect(downloadGateAt).to.be.at.least(0);
        expect(downloadGateAt).to.be.lessThan(codeHandler.indexOf('getAndListStatus'));
        expect(codeHandler.indexOf('hideAssignRestrictedContest(authoritativeDomainId, tdoc, this.user)')).to.be.lessThan(
            codeHandler.indexOf('getAndListStatus'),
        );
        expect(contest).to.include('export function requireContestViewUnlessEditor');
        expect(readFileSync(require.resolve('../src/handler/contest-team-batch.ts'), 'utf8')).not.to.include(
            'TeamBatchListHandler, PERM.PERM_VIEW_CONTEST',
        );
        const records = readFileSync(require.resolve('../src/handler/record.ts'), 'utf8');
        expect(records).to.include('this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) && this.tdoc && isContestNotFoundError(error)');
        expect(records).to.include("error.name === 'ContestNotFoundError'");
    });

    it('rejects HomeworkDetailHandler.postAttend during [formalEnd, endAt) for both setConfig and legacyDeadline while keeping active late windows open (CR3-O2-04)', async () => {
        const scheduledEnd = new Date(Date.now() + 4 * 60 * 60 * 1000);
        const onTimeAt = new Date(Date.now() - 30 * 60 * 1000);
        const closedAt = new Date(Date.now() - 10 * 60 * 1000);
        const closedLate = {
            enabled: false as const,
            history: [{
                until: closedAt,
                endAt: scheduledEnd,
                revision: 1,
                terms: { enabled: true as const, onTimeAt, rules: { 1: 0.9 } },
            }],
        };
        const origIsDone = contestStub.isDone;
        contestStub.isDone = (tdoc: { endAt?: Date }) => Boolean(tdoc.endAt && tdoc.endAt <= new Date());
        try {
            studentGroupIds = [groupA];
            const user = { own: () => false, hasPerm: () => false };
            const baseHw = { ...currentHomework, participantScopeMode: 'groups', participantGroupIds: [groupA], beginAt: new Date(Date.now() - 3_600_000), endAt: scheduledEnd };

            // 1. Configured homework with closed late window (direct postAttend guard)
            const closedCfg = createDraftConfig('homework');
            closedCfg.publication = 'published';
            closedCfg.settings.late = closedLate;
            const cfgHandler = makeHandler(routes.homework_detail, user);
            cfgHandler.tdoc = { ...baseHw, setConfig: closedCfg };
            const cfgErr = await cfgHandler.postAttend({ domainId: 'forged-domain' }).then(() => null, (e: Error) => e);
            expect(cfgErr?.name).to.equal('HomeworkNotLiveError');

            // 2. Legacy homework with early-closed legacyDeadline (through prepare + postAttend)
            currentHomework = { ...baseHw, legacyDeadline: { revision: 2, late: closedLate } };
            const legacyHandler = makeHandler(routes.homework_detail, user);
            await legacyHandler.prepare('forged-domain', homeworkId);
            const legacyErr = await legacyHandler.postAttend({ domainId: 'forged-domain' }).then(() => null, (e: Error) => e);
            expect(legacyErr?.name).to.equal('HomeworkNotLiveError');
            expect(calls.filter((c) => c.model === 'contest.attend')).to.have.length(0);

            // 3. Active late window remains attendable
            currentHomework = { ...baseHw, legacyDeadline: { revision: 3, late: { enabled: true, onTimeAt, rules: { 1: 0.9 } } } };
            const openHandler = makeHandler(routes.homework_detail, user);
            await openHandler.prepare('forged-domain', homeworkId);
            await openHandler.postAttend({ domainId: 'forged-domain' });
            expect(calls.filter((c) => c.model === 'contest.attend')).to.have.length(1);
        } finally {
            contestStub.isDone = origIsDone;
        }
    });
});
