import { expect } from 'chai';
import { createRequire, type Module as NodeModuleType } from 'node:module';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
(globalThis as any).Hydro ||= { model: {}, ui: {}, module: { hash: {} } };
(globalThis as any).Hydro.model ||= {};
(globalThis as any).Hydro.ui ||= {};
const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModuleType | undefined, isMain: boolean) => unknown;
    _resolveFilename: (request: string, parent: NodeModuleType | undefined, isMain: boolean) => string;
};

describe('UserDetailHandler.get attended tdocs visibility (#25:T08-A4 & #59:T08-B8)', () => {
    const groupA = new ObjectId('66c1000000000000000000a1');
    const groupB = new ObjectId('66c1000000000000000000b1');
    const publicContestId = new ObjectId('66c100000000000000000001');
    const hiddenContestId = new ObjectId('66c100000000000000000002');
    const draftExamId = new ObjectId('66c100000000000000000003');
    const groupContestId = new ObjectId('66c100000000000000000004');
    const groupHomeworkId = new ObjectId('66c100000000000000000005');

    const storedContests = [
        {
            docId: publicContestId,
            domainId: 'system',
            title: '公开比赛',
            rule: 'acm',
            owner: 10,
            maintainer: [],
            hidden: false,
            setConfig: { purpose: 'contest', publication: 'published' },
        },
        {
            docId: hiddenContestId,
            domainId: 'system',
            title: '隐藏机考',
            rule: 'exam',
            owner: 10,
            maintainer: [],
            hidden: true,
            setConfig: { purpose: 'exam', publication: 'published' },
        },
        {
            docId: draftExamId,
            domainId: 'system',
            title: '未发布草稿测验',
            rule: 'exam',
            owner: 10,
            maintainer: [],
            hidden: false,
            setConfig: { purpose: 'exam', publication: 'draft' },
        },
        {
            docId: groupContestId,
            domainId: 'system',
            title: 'A班专享比赛',
            rule: 'acm',
            owner: 10,
            maintainer: [],
            hidden: false,
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
            setConfig: { purpose: 'contest', publication: 'published' },
        },
        {
            docId: groupHomeworkId,
            domainId: 'system',
            title: 'A班私密作业',
            rule: 'homework',
            owner: 10,
            maintainer: [],
            hidden: false,
            participantScopeMode: 'groups',
            participantGroupIds: [groupA],
            setConfig: { purpose: 'homework', publication: 'published' },
        },
    ];

    const attendedStatuses = storedContests.map((c) => ({ domainId: 'system', docId: c.docId, uid: 50, attend: 1 }));
    const studentGroupsByUid: Record<number, ObjectId[]> = {
        20: [groupB],
        21: [groupA],
    };
    const problemSetId = new ObjectId('66c100000000000000000099');
    let targetTimeZone: unknown = 'Asia/Shanghai';
    let problemSetsEnabled = false;
    const aggregatePipelines: any[][] = [];

    const userHandlerPath = requireFromTest.resolve('../src/handler/user.ts');
    const homeworkAccessPath = requireFromTest.resolve('../src/model/homework-access.ts');
    const containerVisibilityPath = requireFromTest.resolve('../src/lib/container-visibility.ts');
    const studentDirPath = requireFromTest.resolve('../src/service/student-directory.ts');
    const busPath = requireFromTest.resolve('../src/service/bus.ts');
    const dbPath = requireFromTest.resolve('../src/service/db.ts');
    const trainingPath = requireFromTest.resolve('../src/model/training.ts');
    const teachCollabPath = requireFromTest.resolve('../src/model/teach-collaborator.ts');
    const studentDirStub = {
        studentDirectory: () => ({
            async findStudentByUserId(domainId: string, uid: number) {
                const groupIds = studentGroupsByUid[uid];
                return groupIds ? { domainId, boundUserId: uid, groupIds } : null;
            },
            async listSchools() {
                return [];
            },
        }),
    };
    const savedCache = new Map<string, NodeModule | undefined>();
    const beforeKeys = new Set(Object.keys(requireFromTest.cache));

    function makeCursor<T extends Record<string, any>>(items: T[]) {
        let proj: Record<string, number> | null = null;
        return {
            project(spec: Record<string, number>) {
                proj = spec;
                return this;
            },
            sort() {
                return this;
            },
            limit() {
                return this;
            },
            async toArray() {
                if (!proj) return items.map((d) => ({ ...d }));
                return items.map((doc) => {
                    const out: Record<string, any> = {};
                    for (const key of Object.keys(proj!)) {
                        if (key === 'setConfig.publication') {
                            if (doc.setConfig?.publication !== undefined) {
                                out.setConfig = { publication: doc.setConfig.publication };
                            }
                        } else if (doc[key] !== undefined) {
                            out[key] = doc[key];
                        }
                    }
                    return out;
                });
            },
        };
    }

    const { isListVisibleToUser, listAccessQuery } = requireFromTest('../src/lib/contest-list-access');
    const contestStub = {
        RULES: {
            acm: { hidden: false },
            oi: { hidden: false },
            exam: { hidden: false },
            homework: { hidden: true },
        },
        isListVisibleToUser,
        listAccessQuery,
        parentSchoolIdsFromUser: () => [],
        async resolveContestListParticipantScope(domainId: string, uid: number, canBrowseRestricted: boolean) {
            if (canBrowseRestricted) return 'ignore';
            return { groupIds: studentGroupsByUid[uid] || [], schoolIds: [] };
        },
        getMultiStatus: () => makeCursor(attendedStatuses),
        getMulti: (_domainId: string, filter: Record<string, any>) => {
            const wantedIds = Array.isArray(filter.docId?.$in) ? new Set(filter.docId.$in.map(String)) : null;
            const matched = storedContests.filter((doc) => !wantedIds || wantedIds.has(String(doc.docId)));
            return makeCursor(matched);
        },
    };

    const originalLoad = Module._load;
    for (const key of [userHandlerPath, homeworkAccessPath, containerVisibilityPath, busPath, dbPath, trainingPath, teachCollabPath]) {
        savedCache.set(key, requireFromTest.cache[key]);
        delete requireFromTest.cache[key];
    }

    Module._load = function patchedLoad(request: string, parent: NodeModuleType | undefined, isMain: boolean) {
        if (typeof request === 'string' && parent?.filename?.includes('/packages/hydrooj/src/')) {
            try {
                const resolved = Module._resolveFilename(request, parent, isMain);
                if (resolved === studentDirPath) return studentDirStub;
                if (resolved === busPath) {
                    return { __esModule: true, default: { on: () => () => undefined, emit: () => undefined, parallel: async () => undefined } };
                }
                if (resolved === dbPath) {
                    return { __esModule: true, default: { collection: () => ({ find: () => makeCursor([]), findOne: async () => null }) } };
                }
                if (resolved === trainingPath) {
                    return {
                        getMulti: () => makeCursor(problemSetsEnabled ? [{ docId: problemSetId, title: 'Set 1', dag: [{ pids: [101] }] }] : []),
                        getListStatus: async () => ({}),
                        getPids: () => (problemSetsEnabled ? [101] : []),
                    };
                }
                if (resolved === teachCollabPath) {
                    return { TEACH_COLLAB_DOC_TYPE_CONTEST: 30, listActiveDocIdsForUser: async () => [] };
                }
            } catch {
                // ignore
            }
        }
        if (parent?.filename === userHandlerPath) {
            if (request === '../service/server') {
                const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
                return {
                    Handler: class {
                        response: any = {};
                        UiContext: any = {};
                        domain: any = { _id: 'system' };
                        args: any = {};
                        request: any = { headers: {}, query: {}, body: {} };
                        url(name: string, kwargs: Record<string, any> = {}) {
                            const prefix = this.domain?._id && this.domain._id !== 'system' ? `/d/${this.domain._id}` : '';
                            if (name === 'training_detail') return `${prefix}/problem-sets/${kwargs.tid}`;
                            return `${prefix}/${name}`;
                        }
                    },
                    param: noop,
                    post: noop,
                    Query: noop,
                    Types: new Proxy({}, { get: () => () => ({}) }),
                };
            }
            if (request === '../model/contest') return contestStub;
            if (request === '../model/user') {
                return {
                    __esModule: true,
                    deleteUserCache: () => undefined,
                    default: {
                        async getById(_d: string, uid: number) {
                            return { _id: uid, uname: `u${uid}`, rp: 100, rank: 1, avatar: '', timeZone: targetTimeZone };
                        },
                        async listGroup() {
                            return [];
                        },
                    },
                };
            }
            if (request === '../model/token') return { __esModule: true, default: { getMostRecentSessionByUid: async () => null } };
            if (request === '../model/system') return { __esModule: true, default: { get: () => false } };
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        PROJECTION_LIST: ['docId', 'pid', 'title', 'tag'],
                        getMultiStatus: () => makeCursor(problemSetsEnabled ? [{ docId: 101 }] : []),
                        getListViewableAuthorized: async () => (problemSetsEnabled ? { 101: { docId: 101, pid: 'P101', title: 'P101', tag: [] } } : {}),
                    },
                };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        RECORD_PRETEST: new ObjectId(),
                        RECORD_GENERATE: new ObjectId(),
                        RECORD_VERIFY: new ObjectId(),
                        coll: {
                            aggregate: (pipeline: any[]) => {
                                aggregatePipelines.push(pipeline);
                                return {
                                    next: async () => ({ nSubmit: 0, nAccept: 0 }),
                                    toArray: async () => [],
                                };
                            },
                        },
                    },
                };
            }
            if (request === '../model/solution') {
                return {
                    __esModule: true,
                    default: {
                        getParentIdsByUser: async () => [],
                        getByUser: () => makeCursor([]),
                    },
                };
            }
            if (request === '../model/training') {
                return {
                    getMulti: () => makeCursor(problemSetsEnabled ? [{ docId: problemSetId, title: 'Set 1', dag: [{ pids: [101] }] }] : []),
                    getListStatus: async () => ({}),
                    getPids: () => (problemSetsEnabled ? [101] : []),
                };
            }
            if (request === '../model/domain') return { __esModule: true, default: { collUser: {}, getMultiUserInDomain: () => makeCursor([]) } };
            if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => null } };
            if (request === '../model/oplog') return { log: async () => undefined };
            if (request === '../model/schedule') return { __esModule: true, default: {} };
            if (request === '../model/contextual-completion') return { contextualCompletionService: {} };
            if (request === '../model/practice-integrity') {
                return { practiceIntegrityService: { listLatestPublished: async () => [] } };
            }
            if (request === '../model/problem-set-access') {
                return {
                    problemSetAccessService: {
                        evaluateMany: async () => new Map([[String(problemSetId), { discoverable: true }]]),
                    },
                };
            }
            if (request === '../model/virtual-account') {
                return {
                    isReservedVirtualAccountEmail: () => false,
                    isVirtualAccountDoc: () => false,
                };
            }
            if (request === '../script/deleteUser') return { assertUserHasNoSharedAssets: async () => undefined };
            if (request === '../model/teach-collaborator') {
                return {
                    TEACH_COLLAB_DOC_TYPE_CONTEST: 30,
                    listActiveDocIdsForUser: async () => [],
                };
            }
            if (request === '../service/student-directory') {
                return studentDirStub;
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    let UserDetailHandlerCtor: new () => any;
    try {
        const userMod = requireFromTest(userHandlerPath) as typeof import('../src/handler/user');
        const routes: Record<string, any> = {};
        void userMod.apply({
            Route(name: string, _path: string, ctor: any) {
                routes[name] = ctor;
            },
            oauth: { provide() {} },
            inject: async () => undefined,
        } as any);
        UserDetailHandlerCtor = routes.user_detail;
    } finally {
        Module._load = originalLoad;
    }

    after(() => {
        for (const key of Object.keys(requireFromTest.cache)) {
            if (!beforeKeys.has(key)) delete requireFromTest.cache[key];
        }
        for (const [key, snap] of savedCache) {
            if (snap) requireFromTest.cache[key] = snap;
            else delete requireFromTest.cache[key];
        }
    });

    function makeViewer(uid: number, perms: bigint[] = [], privs: number[] = []) {
        return {
            _id: uid,
            group: [],
            hasPerm: (...wanted: bigint[]) => wanted.some((p) => perms.includes(p)),
            hasPriv: (...wanted: number[]) => wanted.some((p) => privs.includes(p)),
            own: (doc: { owner?: number; maintainer?: number[] }) =>
                doc?.owner === uid || (doc?.maintainer || []).includes(uid),
        };
    }

    async function fetchTdocTitles(viewer: ReturnType<typeof makeViewer>) {
        const h = new UserDetailHandlerCtor();
        h.user = viewer;
        h.domain = { _id: 'system' };
        h.response = {};
        h.UiContext = {};
        await h.get('system', 50);
        const rows = h.response.body.tdocs as Array<{ docId: ObjectId; title: string; rule: string }>;
        return rows.map((r) => r.title);
    }

    it('hides hidden contests, draft sets, and restricted group containers from guests, outside students, and unrelated teachers', async () => {
        const guestTitles = await fetchTdocTitles(makeViewer(0, [PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK]));
        expect(guestTitles).to.deep.equal(['公开比赛']);

        const outsideStudentTitles = await fetchTdocTitles(makeViewer(20, [PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK]));
        expect(outsideStudentTitles).to.deep.equal(['公开比赛']);

        const groupAStudentTitles = await fetchTdocTitles(makeViewer(21, [PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK]));
        expect(groupAStudentTitles).to.have.members(['公开比赛', 'A班专享比赛', 'A班私密作业']);
        expect(groupAStudentTitles).to.not.include('隐藏机考');
        expect(groupAStudentTitles).to.not.include('未发布草稿测验');

        const unrelatedTeacherTitles = await fetchTdocTitles(
            makeViewer(11, [PERM.PERM_CREATE_CONTEST, PERM.PERM_CREATE_HOMEWORK, PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK]),
        );
        expect(unrelatedTeacherTitles).to.deep.equal([]);

        const ownerTeacherTitles = await fetchTdocTitles(
            makeViewer(10, [PERM.PERM_CREATE_CONTEST, PERM.PERM_CREATE_HOMEWORK, PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK]),
        );
        expect(ownerTeacherTitles).to.have.members(['公开比赛', '隐藏机考', '未发布草稿测验', 'A班专享比赛', 'A班私密作业']);

        const adminTitles = await fetchTdocTitles(makeViewer(1, [], [PRIV.PRIV_EDIT_SYSTEM]));
        expect(adminTitles).to.have.members(['公开比赛', '隐藏机考', '未发布草稿测验', 'A班专享比赛', 'A班私密作业']);
    });

    it('passes user timeZone (with Asia/Shanghai fallback) to heatmap $dateToString aggregation and builds domain-prefixed training href (#48:T01-C-05, #83:T01A-10, #25:T08-A6)', async () => {
        const readProfile = async (domainId: string, tz: unknown, withSets = false) => {
            aggregatePipelines.length = 0;
            targetTimeZone = tz;
            problemSetsEnabled = withSets;
            const h = new UserDetailHandlerCtor();
            h.user = makeViewer(1, [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_TRAINING], [PRIV.PRIV_EDIT_SYSTEM]);
            h.domain = { _id: domainId };
            h.args = { domainId };
            h.response = {};
            h.UiContext = {};
            await h.get(domainId, 50);
            const heatmapPipeline = aggregatePipelines.find((p) => p.some((stage) => stage.$group?._id?.$dateToString));
            return {
                timezone: heatmapPipeline?.find((stage) => stage.$group)?.$group?._id?.$dateToString?.timezone,
                completions: h.response.body.problemSetCompletions as Array<{ href: string }>,
            };
        };

        try {
            const defaultTz = await readProfile('system', 'Asia/Shanghai');
            expect(defaultTz.timezone).to.equal('Asia/Shanghai');

            const customTz = await readProfile('system', 'America/New_York');
            expect(customTz.timezone).to.equal('America/New_York');

            const invalidTz = await readProfile('system', 'Invalid/Zone');
            expect(invalidTz.timezone).to.equal('Asia/Shanghai');

            const domainProfile = await readProfile('schoolA', 'Asia/Shanghai', true);
            expect(domainProfile.completions).to.have.lengthOf(1);
            expect(domainProfile.completions[0].href).to.equal(`/d/schoolA/problem-sets/${problemSetId.toHexString()}`);
        } finally {
            targetTimeZone = 'Asia/Shanghai';
            problemSetsEnabled = false;
        }
    });
});
