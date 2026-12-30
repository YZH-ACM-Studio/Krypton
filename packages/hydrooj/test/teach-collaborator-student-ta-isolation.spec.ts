import { expect } from 'chai';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    createDraftConfig,
    PERM,
    PRIV,
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import * as teachCollaborator from '../src/model/teach-collaborator';
import type { TeachCollaboratorDoc } from '../src/model/teach-collaborator';
import {
    canDeleteTeachContainer,
    canShareTeachContainer,
    resolveTeachCapabilities,
} from '../src/lib/teach-permissions';
import type { RecordDoc, Tdoc, TrainingDoc } from '../src/interface';

const Module = require('module');

function createTestCollabColl() {
    const rows: TeachCollaboratorDoc[] = [];
    function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
        for (const [k, v] of Object.entries(filter)) {
            const actual = doc[k];
            if (v && typeof v === 'object' && !(v instanceof ObjectId) && !Array.isArray(v)) {
                const ops = v as Record<string, unknown>;
                if ('$in' in ops && Array.isArray(ops.$in)) {
                    if (!ops.$in.some((item) => (item instanceof ObjectId && actual instanceof ObjectId ? item.equals(actual) : item === actual))) {
                        return false;
                    }
                    continue;
                }
            }
            if (v instanceof ObjectId && actual instanceof ObjectId) {
                if (!v.equals(actual)) return false;
            } else if (actual !== v) {
                return false;
            }
        }
        return true;
    }
    return {
        rows,
        async findOne(filter: Record<string, unknown>) {
            return rows.find((r) => matches(r as unknown as Record<string, unknown>, filter)) ?? null;
        },
        find(filter: Record<string, unknown>) {
            const matched = rows.filter((r) => matches(r as unknown as Record<string, unknown>, filter));
            return {
                project() {
                    return this;
                },
                sort() {
                    return this;
                },
                async toArray() {
                    return [...matched];
                },
            };
        },
    };
}

function makeCollabRow(input: {
    domainId: string;
    docType: 30 | 40;
    docId: ObjectId;
    uid: number;
    capabilities: readonly TeachCollaboratorCapability[];
    active?: boolean;
}): TeachCollaboratorDoc {
    return {
        _id: new ObjectId(),
        domainId: input.domainId,
        docType: input.docType,
        docId: input.docId,
        uid: input.uid,
        active: input.active ?? true,
        preset: 'custom',
        capabilities: [...input.capabilities],
        syncProblemVerify: false,
        source: 'direct',
        revision: 1,
        grantedBy: 10,
        grantedAt: new Date(),
        updatedBy: 10,
        updatedAt: new Date(),
    };
}

function makeStudentTa(uid: number, perms: readonly bigint[] = [PERM.PERM_ATTEND_CONTEST, PERM.PERM_ATTEND_HOMEWORK, PERM.PERM_SUBMIT_PROBLEM, PERM.PERM_VIEW_CONTEST, PERM.PERM_VIEW_HOMEWORK, PERM.PERM_VIEW_TRAINING]) {
    const permSet = new Set(perms);
    return {
        _id: uid,
        uname: `ta_${uid}`,
        group: [] as string[],
        hasPerm: (...wanted: bigint[]) => wanted.some((p) => permSet.has(p)),
        hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
        own: (doc: { owner?: number; maintainer?: number[] }, exact?: boolean) =>
            exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer || []).includes(uid),
    };
}

describe('student TA 4-layer isolation, delete lock, scoped grants & 5-step rejudge_records', () => {
    const domainId = 'system';
    const ownerUid = 10;
    const studentTaUid = 88;
    const contestA = new ObjectId();
    const contestB = new ObjectId();
    const homeworkA = new ObjectId();
    const practiceA = new ObjectId();

    let coll: ReturnType<typeof createTestCollabColl>;

    beforeEach(() => {
        coll = createTestCollabColl();
        teachCollaborator.setTeachCollaboratorCollectionForTest(coll as unknown as Parameters<typeof teachCollaborator.setTeachCollaboratorCollectionForTest>[0]);
    });

    afterEach(() => {
        teachCollaborator.setTeachCollaboratorCollectionForTest(null);
    });

    it('never grants delete or school-share permissions even to a full manager collaborator', async () => {
        const doc: Pick<Tdoc, '_id' | 'docId' | 'domainId' | 'owner' | 'maintainer' | 'rule'> = {
            _id: contestA,
            docId: contestA,
            domainId,
            owner: ownerUid,
            maintainer: [studentTaUid],
            rule: 'acm',
        };
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: [...TEACH_COLLABORATOR_PRESETS.manager, 'manage_collaborators'],
            }),
        );

        const ta = makeStudentTa(studentTaUid);
        const access = await resolveTeachCapabilities(domainId, ta, 'acm', doc);
        expect(access.role).to.equal('collaborator');
        expect(access.canEditContent).to.equal(true);
        expect(access.canManageCollaborators).to.equal(true);
        expect(access.canDelete).to.equal(false);
        expect(access.canShareSchool).to.equal(false);
        expect(access.canTransferOwner).to.equal(false);
        expect(canDeleteTeachContainer(ta, 'acm', doc)).to.equal(false);
        expect(canDeleteTeachContainer(ta, 'homework', doc)).to.equal(false);
        expect(canDeleteTeachContainer(ta, 'practice', doc)).to.equal(false);
        expect(canShareTeachContainer(ta, doc)).to.equal(false);

        // Direct handler POST delete check on ContestEditHandler.postDelete
        const contestPath = require.resolve('../src/handler/contest.ts');
        const originalLoad = Module._load;
        let delCalls = 0;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === contestPath) {
                if (request === '../context') return { Context: class {}, Service: class {} };
            if (request === '../service/bus' || request === '../service/db' || request === './bus' || request === './db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}), ranked: async (d: unknown[]) => d.map((x, i) => [i + 1, x]) } };
            }
                if (request === '../service/server') {
                    return {
                        Handler: class {},
                        param: () => () => undefined,
                        post: () => () => undefined,
                        Type: {},
                        Types: new Proxy({}, { get: () => () => 'Any' }),
                    };
                }
                if (request === '../model/builtin') return { PERM, PRIV, STATUS: {}, getScoreColor: () => '' };
                if (request === '../model/contest') {
                    return {
                        RULES: { acm: { hidden: false } },
                        get: async () => doc,
                        del: async () => {
                            delCalls += 1;
                        },
                    };
                }
                if (request === '../lib/teach-permissions') return originalLoad.call(this, request, parent, isMain);
                if (request === '../lib/contest-edit-boundary') {
                    return { withContestEditBoundary: (_d: string, _id: ObjectId, fn: (waited: boolean) => unknown) => fn(false) };
                }
                if (request === '../model/contest-team-gate') {
                    return { withContestTeamBoundary: (_d: string, _id: ObjectId, fn: () => unknown) => fn() };
                }
                if (request === '../lib/set-publication') {
                    return { storedSetConfigOrNull: () => null };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let ContestEditHandler: new () => {
            domain: { _id: string };
            user: unknown;
            tdoc: unknown;
            postDelete: (d: string, tid: ObjectId) => Promise<void>;
        };
        try {
            delete require.cache[contestPath];
            ({ ContestEditHandler } = require(contestPath));
        } finally {
            Module._load = originalLoad;
        }
        const delHandler = new ContestEditHandler();
        delHandler.domain = { _id: domainId };
        delHandler.user = ta;
        delHandler.tdoc = doc;
        const savedHydro = (globalThis as { Hydro?: unknown }).Hydro;
        (globalThis as { Hydro?: unknown }).Hydro = { model: {} };
        let delErr: unknown = null;
        try {
            await delHandler.postDelete(domainId, contestA);
        } catch (err) {
            delErr = err;
        } finally {
            (globalThis as { Hydro?: unknown }).Hydro = savedHydro;
        }
        expect((delErr as { name?: string })?.name, String(delErr)).to.equal('PermissionError');
        expect(delCalls).to.equal(0);
    });

    it('blocks active collaborators from creating formal rounds in assertSetParticipation (Layer 1)', async () => {
        const participationPath = require.resolve('../src/lib/set-participation-access.ts');
        const originalLoad = Module._load;
        const savedHydro = (globalThis as { Hydro?: unknown }).Hydro;
        (globalThis as { Hydro?: unknown }).Hydro = { model: {} };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === participationPath) {
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent() {},
                        isClientRequired: () => false,
                        isClientFinished: () => false,
                        getStatus: async () => null,
                        studentRecordHitsContestScope: async () => true,
                    };
                }
                if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
                if (request === './container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === './contest-correction') return { allowsPostContestView: () => true };
                if (request === './set-permissions') {
                    return { isSetManager: () => false, assertSetCapability: async () => undefined };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let assertSetParticipation: (
            handler: { domain: { _id: string }; user: ReturnType<typeof makeStudentTa>; session: Record<string, unknown> },
            tdoc: Tdoc,
            writing: boolean,
        ) => Promise<unknown>;
        try {
            delete require.cache[participationPath];
            ({ assertSetParticipation } = require(participationPath));
        } finally {
            Module._load = originalLoad;
        }

        const setConfig = { ...createDraftConfig('exam'), publication: 'published' as const };
        const tdoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            owner: ownerUid,
            rule: 'exam',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            setConfig,
        } as unknown as Tdoc;

        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: ['view_set', 'view_roster'],
            }),
        );

        const ta = makeStudentTa(studentTaUid);
        let writeErr: unknown = null;
        try {
            await assertSetParticipation({ domain: { _id: domainId }, user: ta, session: {} }, tdoc, true);
        } catch (err) {
            writeErr = err;
        }
        expect(writeErr).to.be.an('error');
        expect((writeErr as { name?: string }).name).to.equal('ValidationError');

        // Read-only preview (writing=false) is still allowed for collaborators
        await assertSetParticipation({ domain: { _id: domainId }, user: ta, session: {} }, tdoc, false);
        (globalThis as { Hydro?: unknown }).Hydro = savedHydro;
    });

    it('enforces the 5-step rejudge_records security check without reading handler.tdoc', async () => {
        const recordPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;

        const contestADoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            owner: ownerUid,
            rule: 'acm',
        } as unknown as Tdoc;
        const contestBDoc = {
            _id: contestB,
            docId: contestB,
            domainId,
            owner: ownerUid,
            rule: 'acm',
        } as unknown as Tdoc;

        const RECORD_PRETEST = new ObjectId('000000000000000000000000');
        const RECORD_GENERATE = new ObjectId('000000000000000000000001');
        const RECORD_VERIFY = new ObjectId('000000000000000000000002');

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/contest') {
                    return {
                        async get(d: string, id: ObjectId) {
                            if (d !== domainId) return null;
                            if (id.equals(contestA)) return contestADoc;
                            if (id.equals(contestB)) return contestBDoc;
                            return null;
                        },
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST,
                            RECORD_GENERATE,
                            RECORD_VERIFY,
                            PROJECTION_LIST: [],
                            coll: {},
                            collHistory: {},
                        },
                    };
                }
                if (request === '../model/system') {
                    return { __esModule: true, default: { get: () => 20 } };
                }
                if (request === '../model/builtin') {
                    return { PERM, PRIV, STATUS: {} };
                }
                if (request === '../logger') {
                    return {
                        Logger: class {
                            info() {}
                            warn() {}
                            error() {}
                        },
                    };
                }
                if (request === '../context') {
                    return { Context: class {} };
                }
                if (request === '../utils') {
                    return { buildProjection: () => ({}), Time: {} };
                }
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {},
                        Handler: class {},
                        param: () => () => undefined,
                        query: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {},
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (
                    request.startsWith('../model/') ||
                    request.startsWith('../lib/') ||
                    request.startsWith('../service/')
                ) {
                    if (request === '../lib/teach-permissions') {
                        return originalLoad.call(this, request, parent, isMain);
                    }
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let canRejudgeOrCancelRecord: (domainId: string, actor: ReturnType<typeof makeStudentTa>, rdoc: RecordDoc) => Promise<boolean>;
        try {
            delete require.cache[recordPath];
            ({ canRejudgeOrCancelRecord } = require(recordPath));
        } finally {
            Module._load = originalLoad;
        }

        // Grant studentTaUid rejudge_records ONLY on contestA (no global PERM_REJUDGE)
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: ['view_set', 'rejudge_records'],
            }),
        );
        const ta = makeStudentTa(studentTaUid);

        // Allowed: formal record of contestA in same domain
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: contestA } as RecordDoc)).to.equal(true);
        // Denied Step 1: cross-domain record
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId: 'other', contest: contestA } as RecordDoc)).to.equal(false);
        // Denied Step 2: ordinary problem bank record (no contest) & non-contest sentinels
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId } as RecordDoc)).to.equal(false);
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: RECORD_PRETEST } as RecordDoc)).to.equal(false);
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: RECORD_VERIFY } as RecordDoc)).to.equal(false);
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: RECORD_GENERATE } as RecordDoc)).to.equal(false);
        // Denied Step 3: virtual attempt & setPractice / setPracticePretest
        expect(
            await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: contestA, virtualAttemptId: new ObjectId() } as RecordDoc),
        ).to.equal(false);
        expect(
            await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: contestA, setPractice: { tid: contestA } } as unknown as RecordDoc),
        ).to.equal(false);
        expect(
            await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: contestA, setPracticePretest: { tid: contestA } } as unknown as RecordDoc),
        ).to.equal(false);
        // Denied Step 4: different contest B where user is NOT a collaborator
        expect(await canRejudgeOrCancelRecord(domainId, ta, { domainId, contest: contestB } as RecordDoc)).to.equal(false);
        // Denied when collaborator lacks rejudge_records (only view_set + view_code)
        const viewerOnly = makeStudentTa(99);
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: 99,
                capabilities: ['view_set', 'view_code'],
            }),
        );
        expect(await canRejudgeOrCancelRecord(domainId, viewerOnly, { domainId, contest: contestA } as RecordDoc)).to.equal(false);
    });

    it('includes active teach.collaborators (both contest 30 and practice 40) in _managedContainerPids and excludes revoked ones', async () => {
        const problemAccessPath = require.resolve('../src/model/problem-access.ts');
        const originalLoad = Module._load;

        const fakeDocs = [
            {
                domainId,
                docType: 30,
                docId: homeworkA,
                owner: ownerUid,
                maintainer: [studentTaUid], // legacy field still present even if revoked!
                pids: [501],
            },
            {
                domainId,
                docType: 30,
                docId: contestA,
                owner: ownerUid,
                pids: [502],
            },
            {
                domainId,
                docType: 40,
                docId: practiceA,
                kind: 'problem_set',
                owner: ownerUid,
                dag: [{ _id: 1, pids: [503], sections: [{ pids: [504] }] }],
            },
        ];

        function matchesDoc(doc: Record<string, unknown>, query: Record<string, unknown>): boolean {
            for (const [k, v] of Object.entries(query)) {
                if (k === '$or' && Array.isArray(v)) {
                    if (!v.some((clause) => matchesDoc(doc, clause as Record<string, unknown>))) return false;
                    continue;
                }
                if (k === 'kind' && v && typeof v === 'object') {
                    const ops = v as Record<string, unknown>;
                    if ('$ne' in ops && doc.kind === ops.$ne) return false;
                    if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(doc.kind)) return false;
                    continue;
                }
                if (k === 'pids' && typeof v === 'number') {
                    if (!Array.isArray(doc.pids) || !doc.pids.includes(v)) return false;
                    continue;
                }
                if (k === 'dag.pids' && typeof v === 'number') {
                    const dag = Array.isArray(doc.dag) ? doc.dag : [];
                    if (!dag.some((n: { pids?: number[] }) => Array.isArray(n.pids) && n.pids.includes(v))) return false;
                    continue;
                }
                if (k === 'dag.sections.pids' && typeof v === 'number') {
                    const dag = Array.isArray(doc.dag) ? doc.dag : [];
                    if (
                        !dag.some((n: { sections?: Array<{ pids?: number[] }> }) =>
                            (n.sections || []).some((s) => Array.isArray(s.pids) && s.pids.includes(v)),
                        )
                    ) {
                        return false;
                    }
                    continue;
                }
                if (k === 'docId' && v && typeof v === 'object' && '$in' in (v as Record<string, unknown>)) {
                    const list = (v as { $in: unknown[] }).$in;
                    if (!list.some((item) => (item instanceof ObjectId && doc.docId instanceof ObjectId ? item.equals(doc.docId) : item === doc.docId))) {
                        return false;
                    }
                    continue;
                }
                if (doc[k] !== v) return false;
            }
            return true;
        }

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === problemAccessPath) {
                if (request === './builtin') {
                    return { PERM, PRIV };
                }
                if (request === './document') {
                    return {
                        TYPE_CONTEST: 30,
                        TYPE_TRAINING: 40,
                        coll: {
                            find(query: Record<string, unknown>) {
                                return {
                                    async toArray() {
                                        return fakeDocs.filter((d) => matchesDoc(d as unknown as Record<string, unknown>, query));
                                    },
                                };
                            },
                        },
                    };
                }
                if (request === './problem-share-grant') {
                    return {
                        isCollectionAvailable: () => false,
                        loadActiveGrantedPidsForUser: async () => new Set<number>(),
                    };
                }
                if (
                    request === './managed-problem-authoring' ||
                    request === './problem-pid-namespace' ||
                    request === './problem-school-bank' ||
                    request === './structured-problem-metadata' ||
                    request === './code-evaluation-lifecycle' ||
                    request === './managed-problem-patch'
                ) {
                    return {
                        CODE_EVALUATION_CANDIDATE_FILTER: {},
                        isProblemInSchoolBank: () => false,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let loadManagedContainerPids: (user: ReturnType<typeof makeStudentTa>, domainId: string) => Promise<Set<number>>;
        let hasManagedContainerPid: (user: ReturnType<typeof makeStudentTa>, domainId: string, pid: number) => Promise<boolean>;
        try {
            delete require.cache[problemAccessPath];
            ({ loadManagedContainerPids, hasManagedContainerPid } = require(problemAccessPath));
        } finally {
            Module._load = originalLoad;
        }

        // Revoked on homeworkA (501), active on contestA (502) and practiceA (503, 504)
        coll.rows.push(
            makeCollabRow({ domainId, docType: 30, docId: homeworkA, uid: studentTaUid, capabilities: ['view_set'], active: false }),
            makeCollabRow({ domainId, docType: 30, docId: contestA, uid: studentTaUid, capabilities: ['view_set'], active: true }),
            makeCollabRow({ domainId, docType: 40, docId: practiceA, uid: studentTaUid, capabilities: ['view_set'], active: true }),
        );

        const ta = makeStudentTa(studentTaUid);
        const loaded = await loadManagedContainerPids(ta, domainId);
        expect(loaded.has(501)).to.equal(false); // revoked! legacy maintainer does NOT leak hidden problem
        expect(loaded.has(502)).to.equal(true);
        expect(loaded.has(503)).to.equal(true);
        expect(loaded.has(504)).to.equal(true);

        expect(await hasManagedContainerPid(ta, domainId, 501)).to.equal(false);
        expect(await hasManagedContainerPid(ta, domainId, 502)).to.equal(true);
        expect(await hasManagedContainerPid(ta, domainId, 503)).to.equal(true);
        expect(await hasManagedContainerPid(ta, domainId, 504)).to.equal(true);
    });

    it('grants scoped verify_set and export_answers cleanly via resolveTeachCapabilities', async () => {
        const doc: Pick<TrainingDoc, '_id' | 'docId' | 'domainId' | 'owner' | 'maintainer'> = {
            _id: practiceA,
            docId: practiceA,
            domainId,
            owner: ownerUid,
        };
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 40,
                docId: practiceA,
                uid: studentTaUid,
                capabilities: ['view_set', 'view_roster', 'verify_set'],
            }),
        );
        const ta = makeStudentTa(studentTaUid);
        const access = await resolveTeachCapabilities(domainId, ta, 'practice', doc);
        expect(access.canView).to.equal(true);
        expect(access.canViewRoster).to.equal(true);
        expect(access.canVerify).to.equal(true);
        expect(access.canExportAnswers).to.equal(false);
        expect(access.canEditContent).to.equal(false);
        expect(access.canViewCode).to.equal(false);
    });

    it('awaits canSearchRecordStudents so ordinary students get empty studentDict and false flag (Finding 1)', async () => {
        const recordPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;
        let studentLookupCalls = 0;
        const contestDoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            docType: 30,
            rule: 'acm',
            owner: ownerUid,
            title: '实名隐私测试赛',
            pids: [101],
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
        };
        const recordRows = [
            {
                _id: new ObjectId(),
                domainId,
                contest: contestA,
                pid: 101,
                uid: 188,
                lang: 'cc',
                status: 1,
                score: 100,
                judgeAt: new Date(),
            },
        ];
        const fakeRecordCursor = {
            sort() { return this; },
            skip() { return this; },
            limit() { return this; },
            project() { return this; },
            async toArray() { return [...recordRows]; },
        };
        const RECORD_PRETEST = new ObjectId('000000000000000000000000');
        const RECORD_GENERATE = new ObjectId('000000000000000000000001');
        const RECORD_VERIFY = new ObjectId('000000000000000000000002');
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/contest') {
                    return {
                        get: async () => contestDoc,
                        getStatus: async () => ({ attend: 1 }),
                        getParticipationMode: () => 'individual',
                        canShowRecordForUser: async () => true,
                        canShowSelfRecordForUser: async () => true,
                        canShowScoreboardForUser: async () => true,
                        applyProjectionBatch: async (_t: unknown, rows: unknown[]) => rows,
                        applyProjection: async (_t: unknown, row: unknown) => row,
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST,
                            RECORD_GENERATE,
                            RECORD_VERIFY,
                            PROJECTION_LIST: [],
                            get: async () => recordRows[0],
                            getMulti: () => fakeRecordCursor,
                            coll: {},
                            collHistory: {},
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_CONTEST_LIST: [],
                            PROJECTION_LIST: [],
                            getList: async () => ({ 101: { docId: 101, pid: 'P101', title: 'T1' } }),
                            getListViewableAuthorized: async () => ({ 101: { docId: 101, pid: 'P101', title: 'T1' } }),
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            getList: async () => ({ 188: { _id: 188, uname: 'student188' } }),
                            getListForRender: async () => ({ 188: { _id: 188, uname: 'student188' } }),
                        },
                    };
                }
                if (request === '../service/student-directory') {
                    return {
                        studentDirectory: () => ({
                            async findStudentsByUserIds() {
                                studentLookupCalls += 1;
                                return { 188: { studentId: '20260188', realName: '张三真实姓名' } };
                            },
                        }),
                    };
                }
                if (request === '../model/system') {
                    return { __esModule: true, default: { get: () => 20 } };
                }
                if (request === '../model/builtin') {
                    return { PERM, PRIV, STATUS: { STATUS_ACCEPTED: 1 }, STATUS_TEXTS: {} };
                }
                if (request === '../logger') {
                    return { Logger: class { info() {} warn() {} error() {} } };
                }
                if (request === '../context') return { Context: class {} };
                if (request === '../utils') return { buildProjection: () => ({}), Time: {} };
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {},
                        Handler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                        },
                        param: () => () => undefined,
                        query: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                        },
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return originalLoad.call(this, request, parent, isMain);
                }
                if (request === '../lib/set-permissions') {
                    return {
                        isSetManager: () => false,
                        canUseSetCapability: async () => true,
                    };
                }
                if (request === '../lib/set-problem-access') {
                    return {
                        currentSetProblemPids: async () => null,
                        projectCurrentSetTdoc: async (t: unknown) => t,
                    };
                }
                if (request === '../lib/contest-correction') {
                    return {
                        canAccessPostContestPracticeRecord: () => false,
                        canUsePostContestPractice: () => false,
                    };
                }
                if (request === '../lib/homework-objective-verdict') {
                    return {
                        concealHomeworkObjectiveFromStudent: () => false,
                        concealObjectiveRecord: (r: unknown) => r,
                        loadHomeworkProblemKinds: async () => new Map(),
                    };
                }
                if (request === '../lib/set-permissions') {
                    return {
                        isSetManager: () => false,
                        canUseSetCapability: async () => false,
                    };
                }
                if (request === '../lib/record-list-filter') {
                    return {
                        recordDateRange: () => null,
                        resolveRecordUserIds: async () => [],
                    };
                }
                if (request === '../model/record-score-cancellation') {
                    return { getRecordScoreAction: async () => null };
                }
                if (request === '../lib/rejudge-eligibility') {
                    return {
                        assertSingleRecordRejudgeAllowed: () => undefined,
                        filterRejudgeRecords: () => [],
                    };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        type RecordMainCtor = new () => {
            user: unknown;
            tdoc?: unknown;
            response: { body?: Record<string, unknown> };
            get: (...args: unknown[]) => Promise<void>;
        };
        type RecordDetailCtor = new () => {
            user: unknown;
            tdoc?: unknown;
            rdoc?: RecordDoc;
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            prepare: (d: string, rid: ObjectId) => Promise<void>;
            get: (d: string, rid: ObjectId, download?: boolean) => Promise<void>;
        };
        const recordRoutes: Record<string, unknown> = {};
        try {
            delete require.cache[recordPath];
            const mod = require(recordPath) as {
                apply: (ctx: { Route: (name: string, p: string, cls: unknown) => void; Connection: () => void; on: () => void }) => Promise<void>;
                RecordDetailHandler: RecordDetailCtor;
            };
            await mod.apply({
                Route(name: string, _p: string, cls: unknown) {
                    recordRoutes[name] = cls;
                },
                Connection() {},
                on() {},
            });
            recordRoutes.record_detail = mod.RecordDetailHandler;
        } finally {
            Module._load = originalLoad;
        }
        const RecordMainHandler = recordRoutes.record_main as RecordMainCtor;
        const RecordDetailHandler = recordRoutes.record_detail as RecordDetailCtor;

        // Ordinary student (NO view_roster, NO PRIV_EDIT_SYSTEM) -> studentDict MUST be empty & canSearchStudents === false
        const ordinaryStudent = {
            _id: 99,
            hasPriv: () => false,
            hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_VIEW_RECORD),
            own: () => false,
        };
        const studentHandler = new RecordMainHandler();
        studentHandler.user = ordinaryStudent;
        studentHandler.tdoc = contestDoc;
        await studentHandler.get(domainId, undefined, undefined, contestA);
        expect(studentHandler.response.body?.canSearchStudents).to.equal(false);
        expect(studentHandler.response.body?.studentDict).to.deep.equal({});
        expect(studentLookupCalls).to.equal(0);

        // Collaborator WITH view_roster -> gets canSearchStudents === true & populated studentDict
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: ['view_set', 'view_grades', 'view_roster'],
            }),
        );
        const taHandler = new RecordMainHandler();
        taHandler.user = makeStudentTa(studentTaUid);
        taHandler.tdoc = contestDoc;
        await taHandler.get(domainId, undefined, undefined, contestA);
        expect(taHandler.response.body?.canSearchStudents).to.equal(true);
        expect(taHandler.response.body?.studentDict).to.deep.equal({
            188: { studentId: '20260188', realName: '张三真实姓名' },
        });
        expect(studentLookupCalls).to.equal(1);

        // Finding 4: viewer (only view_set + view_grades + view_roster, NO view_code/grade_manual/rejudge_records)
        // MUST NOT be allowed to bypass PERM_VIEW_RECORD on RecordDetailHandler.prepare for another student's record!
        const detailHandler = new RecordDetailHandler();
        detailHandler.user = makeStudentTa(studentTaUid);
        let permChecked = false;
        (detailHandler as unknown as { checkPerm: (p: bigint) => void }).checkPerm = (p: bigint) => {
            permChecked = true;
            throw new Error(`perm_required:${String(p)}`);
        };
        let prepareError: unknown = null;
        try {
            await detailHandler.prepare(domainId, recordRows[0]._id);
        } catch (err) {
            prepareError = err;
        }
        expect(prepareError instanceof Error ? prepareError.message : String(prepareError)).to.match(/^perm_required:/);
        expect(permChecked).to.equal(true);
    });

    it('lets non-owner teacher collaborator bypass decideContainerVisibility and denies non-collaborator teacher (Finding 2)', async () => {
        const visPath = require.resolve('../src/lib/container-visibility.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === visPath) {
                if (request === '../model/builtin') return { PERM, PRIV };
                if (request === '../model/training') {
                    return {
                        getMulti: () => ({
                            project: () => ({ toArray: async () => [] }),
                        }),
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let decideContainerVisibility: typeof import('../src/lib/container-visibility').decideContainerVisibility;
        let loadTeacherContainerScope: typeof import('../src/lib/container-visibility').loadTeacherContainerScope;
        let teacherSeesContest: typeof import('../src/lib/container-visibility').teacherSeesContest;
        try {
            delete require.cache[visPath];
            ({ decideContainerVisibility, loadTeacherContainerScope, teacherSeesContest } = require(visPath));
        } finally {
            Module._load = originalLoad;
        }

        const teacherBUid = 202;
        const teacherCUid = 203;
        const makeOrdinaryTeacher = (uid: number) => ({
            _id: uid,
            own: (doc: { owner: number }) => doc.owner === uid,
            hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_CREATE_CONTEST) || perms.includes(PERM.PERM_CREATE_HOMEWORK),
            hasPriv: () => false,
        });
        const draftContest = {
            _id: contestA,
            docId: contestA,
            domainId,
            owner: ownerUid,
            maintainer: [],
            rule: 'acm',
            assign: ['ClassA'],
            setConfig: createDraftConfig('contest'),
        } as unknown as Tdoc;

        // Teacher B invited as viewer collaborator -> MUST bypass decideContainerVisibility (no 404!)
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: teacherBUid,
                capabilities: ['view_set', 'view_grades'],
            }),
        );
        expect(await decideContainerVisibility(domainId, draftContest, makeOrdinaryTeacher(teacherBUid))).to.equal('bypass');
        const scopeB = await loadTeacherContainerScope(domainId, teacherBUid);
        expect(teacherSeesContest(scopeB, draftContest)).to.equal(true);

        // Student TA collaborator -> ALSO bypasses decideContainerVisibility (no 404 on assign/group-restricted sets!)
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: ['view_set', 'view_roster'],
            }),
        );
        expect(await decideContainerVisibility(domainId, draftContest, makeStudentTa(studentTaUid))).to.equal('bypass');

        // Unrelated Teacher C (not owner, not collaborator) -> MUST still throw ContestNotFoundError (404)
        let deniedName = '';
        try {
            await decideContainerVisibility(domainId, draftContest, makeOrdinaryTeacher(teacherCUid));
        } catch (err) {
            deniedName = err instanceof Error ? err.name : '';
        }
        expect(deniedName).to.equal('ContestNotFoundError');
    });

    it('blocks student TA collaborators from joining formal contest teams and allows operate_runtime collaborators to manage teams (Finding 3)', async () => {
        const teamModelPath = require.resolve('../src/model/contest-team.ts');
        const originalLoad = Module._load;
        const teamContestDoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            owner: ownerUid,
            rule: 'acm',
            participationMode: 'team',
            beginAt: new Date(Date.now() + 3600_000),
            endAt: new Date(Date.now() + 7200_000),
        } as unknown as Tdoc;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === teamModelPath) {
                if (request === './builtin') return { PERM, PRIV };
                if (request === './contest') {
                    return {
                        get: async () => teamContestDoc,
                        requirePublishedForStudent: () => undefined,
                        getParticipationMode: () => 'team',
                        usesAcmScoring: () => true,
                        hasParticipantScope: () => false,
                        getStatus: async () => ({ attend: 1 }),
                    };
                }
                if (request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            getById: async (_d: string, uid: number) => ({
                                _id: uid,
                                hasPerm: () => true,
                            }),
                            listGroup: async () => [],
                        },
                    };
                }
                if (request === '../service/db') {
                    return { __esModule: true, default: { collection: () => ({}) } };
                }
                if (request === '../service/bus') {
                    return { __esModule: true, default: { parallel: async () => undefined } };
                }
                if (request === '../context') return { Context: class {} };
                if (request === './domain-lifecycle-boundary') {
                    return { settleDomainCleanupOperations: async () => undefined };
                }
                if (request === './contest-team-gate') {
                    return { withContestTeamBoundary: async (_d: string, _t: ObjectId, fn: () => Promise<unknown>) => fn() };
                }
                if (request === './oplog') {
                    return { log: async () => undefined };
                }
                if (request === '../service/vigil-bridge') {
                    return { notifyTeamRoleChangeOnVigil: async () => undefined };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let assertContestTeamEligibility: typeof import('../src/model/contest-team').assertContestTeamEligibility;
        let canManageContestTeamsForUser: typeof import('../src/model/contest-team').canManageContestTeamsForUser;
        const host = globalThis as unknown as { Hydro?: { model?: Record<string, unknown> } };
        const prevHydro = host.Hydro;
        host.Hydro = { model: {} };
        try {
            delete require.cache[teamModelPath];
            ({ assertContestTeamEligibility, canManageContestTeamsForUser } = require(teamModelPath));
        } finally {
            Module._load = originalLoad;
            host.Hydro = prevHydro;
        }

        // Student TA (active collaborator) MUST be rejected from formal team eligibility
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: studentTaUid,
                capabilities: ['view_set', 'operate_runtime'],
            }),
        );
        let teamBlockName = '';
        try {
            await assertContestTeamEligibility(domainId, teamContestDoc, studentTaUid);
        } catch (err) {
            teamBlockName = err instanceof Error ? err.name : '';
        }
        expect(teamBlockName).to.equal('PermissionError');

        // Regular student (not collaborator) passes eligibility
        await assertContestTeamEligibility(domainId, teamContestDoc, 888);

        // Collaborator WITH operate_runtime can manage contest teams even without PERM_EDIT_CONTEST
        expect(await canManageContestTeamsForUser(domainId, makeStudentTa(studentTaUid) as never, teamContestDoc)).to.equal(true);

        // Viewer collaborator WITHOUT operate_runtime cannot manage contest teams
        const viewerUid = 78;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: viewerUid,
                capabilities: ['view_set', 'view_grades'],
            }),
        );
        expect(await canManageContestTeamsForUser(domainId, makeStudentTa(viewerUid) as never, teamContestDoc)).to.equal(false);
    });

    it('blocks rejudge_records-only collaborator from viewing code even when setConfig.settings.authorization is present (Finding 4)', async () => {
        const recordPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;
        const cfg = createDraftConfig('contest');
        cfg.publication = 'published';
        cfg.settings.authorization = {
            defaults: { problems: 'answer', records: 'details', scoreboard: true, afterEnd: true },
            groups: [],
        };
        const authContestDoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            docType: 30,
            rule: 'contest',
            owner: ownerUid,
            title: '配置化比赛',
            pids: [101],
            setConfig: cfg,
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
        } as unknown as Tdoc;
        const rdoc = {
            _id: new ObjectId(),
            domainId,
            contest: contestA,
            pid: 101,
            uid: 88,
            code: 'SECRET_STUDENT_CODE',
            lang: 'cc',
            status: 1,
            score: 100,
            judgeAt: new Date(),
        } as unknown as RecordDoc;
        const RECORD_PRETEST = new ObjectId('000000000000000000000000');
        const RECORD_GENERATE = new ObjectId('000000000000000000000001');
        const RECORD_VERIFY = new ObjectId('000000000000000000000002');
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/contest') {
                    return {
                        get: async () => authContestDoc,
                        getStatus: async () => null,
                        getParticipationMode: () => 'individual',
                        canShowRecordForUser: async () => true, // returns true for rejudge_records!
                        canShowSelfRecordForUser: async () => false,
                        isClientRequired: () => false,
                        isOngoing: () => true,
                        isDone: () => false,
                        applyProjection: async (_t: unknown, r: unknown) => r,
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST,
                            RECORD_GENERATE,
                            RECORD_VERIFY,
                            PROJECTION_LIST: [],
                            get: async () => rdoc,
                            coll: {},
                            collHistory: {
                                find: () => ({
                                    project: () => ({
                                        sort: () => ({ toArray: async () => [] }),
                                    }),
                                }),
                            },
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_PUBLIC: [],
                            PROJECTION_LIST: [],
                            get: async () => ({ docId: 101, pid: 'P101', title: 'T1', problemKind: 'programming' }),
                            getStatus: async () => null,
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            getById: async () => ({ _id: 88, uname: 'student88' }),
                            getListForRender: async () => ({ 88: { _id: 88, uname: 'student88' } }),
                        },
                    };
                }
                if (request === '../model/system') {
                    return { __esModule: true, default: { get: () => 20 } };
                }
                if (request === '../model/builtin') {
                    return { PERM, PRIV, STATUS: { STATUS_ACCEPTED: 1 }, STATUS_TEXTS: {} };
                }
                if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                if (request === '../context') return { Context: class {} };
                if (request === '../utils') return { buildProjection: () => ({}), Time: {} };
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {},
                        Handler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        param: () => () => undefined,
                        query: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return originalLoad.call(this, request, parent, isMain);
                }
                if (request === '../lib/set-judged-attempts') return originalLoad.call(this, request, parent, isMain);
                if (request === '../lib/exam-mode-record') {
                    return {
                        buildExamModeRecordCodePayload: () => ({}),
                        shouldUseLiveClientRecordCodeOnly: () => false,
                    };
                }
                if (request === '../lib/record-judge-presentation') {
                    return { formatRecordJudgeMessages: (r: unknown) => r };
                }
                if (request === '../lib/homework-objective-verdict') {
                    return {
                        concealHomeworkObjectiveFromStudent: () => false,
                        concealObjectiveRecord: (r: unknown) => r,
                        loadHomeworkProblemKinds: async () => new Map(),
                    };
                }
                if (request === '../model/problem-access') {
                    return {
                        PROBLEM_ACL_INTERNAL_FIELDS: [],
                        readContextViewableProblem: async () => ({ docId: 101, pid: 'P101', title: 'T1', problemKind: 'programming' }),
                    };
                }
                if (request === '../lib/exam-live-record') {
                    return { isLegacyHintsReleased: () => false, projectLiveExamRecord: (_t: unknown, r: unknown) => r };
                }
                if (request === '../lib/set-permissions') {
                    return {
                        isSetManager: () => false,
                        canUseSetCapability: async () => true,
                    };
                }
                if (request === '../lib/set-problem-access') {
                    return { currentSetProblemPids: async () => null, projectCurrentSetTdoc: async (t: unknown) => t };
                }
                if (request === '../model/record-score-cancellation') {
                    return { getRecordScoreAction: async () => null };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let RecordDetailHandler: new () => {
            user: unknown;
            tdoc?: unknown;
            rdoc?: RecordDoc;
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            get: (d: string, rid: ObjectId, download?: boolean) => Promise<void>;
        };
        try {
            delete require.cache[recordPath];
            ({ RecordDetailHandler } = require(recordPath));
        } finally {
            Module._load = originalLoad;
        }

        // Collaborator with rejudge_records ONLY (NO view_code) -> MUST NOT see student's code!
        const rejudgeOnlyUid = 91;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: rejudgeOnlyUid,
                capabilities: ['view_set', 'rejudge_records'],
            }),
        );
        const rejudgeHandler = new RecordDetailHandler();
        rejudgeHandler.user = makeStudentTa(rejudgeOnlyUid);
        rejudgeHandler.rdoc = { ...rdoc };
        await rejudgeHandler.get(domainId, rdoc._id, false);
        expect((rejudgeHandler.response.body?.rdoc as Record<string, unknown> | undefined)?.code).to.equal('');

        // Collaborator WITH view_code -> CAN see student's code
        const codeViewerUid = 92;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: codeViewerUid,
                capabilities: ['view_set', 'view_code'],
            }),
        );
        const codeHandler = new RecordDetailHandler();
        codeHandler.user = makeStudentTa(codeViewerUid);
        codeHandler.rdoc = { ...rdoc };
        await codeHandler.get(domainId, rdoc._id, false);
        expect((codeHandler.response.body?.rdoc as Record<string, unknown> | undefined)?.code).to.equal('SECRET_STUDENT_CODE');

        // Collaborator with ONLY view_set + manage_exam_answers -> MUST NOT see student's code (A38/A39)
        const examAnswerMgrUid = 93;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: examAnswerMgrUid,
                capabilities: ['view_set', 'manage_exam_answers' as TeachCollaboratorCapability],
            }),
        );
        const examAnswerCodeHandler = new RecordDetailHandler();
        examAnswerCodeHandler.user = makeStudentTa(examAnswerMgrUid);
        examAnswerCodeHandler.rdoc = { ...rdoc };
        await examAnswerCodeHandler.get(domainId, rdoc._id, false);
        expect((examAnswerCodeHandler.response.body?.rdoc as Record<string, unknown> | undefined)?.code).to.equal('');
    });

    it('keeps legacy homework objective verdict and score action visible to rejudge_records collaborator across HTTP detail/list and WS (#51:T04-A-01)', async () => {
        const recordPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;
        const hwContestDoc = {
            _id: contestA,
            docId: contestA,
            domainId,
            docType: 30,
            rule: 'homework',
            homeworkShowObjectiveVerdict: false,
            owner: ownerUid,
            title: '客观题作业',
            pids: [101],
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3600_000),
        } as unknown as Tdoc;
        const objRecord = {
            _id: new ObjectId(),
            domainId,
            contest: contestA,
            pid: 101,
            uid: 88,
            code: 'main: A',
            lang: '_',
            status: 1,
            score: 100,
            judgeAt: new Date('2026-12-01T00:00:00.000Z'),
        } as unknown as RecordDoc;
        const objProblem = {
            docId: 101,
            pid: 'P101',
            title: '单选 1',
            problemKind: 'single',
            config: { type: 'objective', answers: { main: ['single', 100, 'A'] } },
        };
        const rejudgeUid = 94;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: rejudgeUid,
                capabilities: ['view_set', 'rejudge_records'],
            }),
        );
        const RECORD_PRETEST = new ObjectId('000000000000000000000000');
        const RECORD_GENERATE = new ObjectId('000000000000000000000001');
        const RECORD_VERIFY = new ObjectId('000000000000000000000002');
        const expectedAction = {
            kind: 'cancel',
            expectedStatus: 1,
            expectedJudgeAt: objRecord.judgeAt.toISOString(),
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../model/contest') {
                    return {
                        get: async () => hwContestDoc,
                        getStatus: async () => ({ attend: 1 }),
                        getParticipationMode: () => 'individual',
                        canShowRecordForUser: async () => true,
                        canShowSelfRecordForUser: async () => false,
                        canShowScoreboardForUser: async () => true,
                        isClientRequired: () => false,
                        isOngoing: () => true,
                        isDone: () => false,
                        applyProjection: async (_t: unknown, r: unknown) => r,
                        applyProjectionBatch: async (_t: unknown, rs: unknown[]) => rs,
                    };
                }
                if (request === '../model/record') {
                    return {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST,
                            RECORD_GENERATE,
                            RECORD_VERIFY,
                            PROJECTION_LIST: ['_id', 'domainId', 'uid', 'pid', 'contest', 'status', 'score', 'judgeAt', 'lang'],
                            get: async () => objRecord,
                            getMulti: () => ({
                                sort: () => ({
                                    project: () => ({
                                        skip: () => ({
                                            limit: () => ({
                                                toArray: async () => [{ ...objRecord }],
                                            }),
                                        }),
                                    }),
                                }),
                            }),
                            coll: {},
                            collHistory: {
                                find: () => ({
                                    project: () => ({
                                        sort: () => ({ toArray: async () => [] }),
                                    }),
                                }),
                            },
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_PUBLIC: ['docId', 'pid', 'title', 'problemKind'],
                            PROJECTION_LIST: ['docId', 'pid', 'title', 'problemKind'],
                            PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title', 'problemKind'],
                            get: async () => ({ ...objProblem }),
                            getList: async () => ({ 101: { ...objProblem } }),
                            getMulti: () => ({ toArray: async () => [{ ...objProblem }] }),
                            assertProblemReadyForUse: () => undefined,
                            getStatus: async () => null,
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            getById: async () => ({ _id: 88, uname: 'student88' }),
                            getList: async () => ({ 88: { _id: 88, uname: 'student88' } }),
                            getListForRender: async () => ({ 88: { _id: 88, uname: 'student88' } }),
                        },
                    };
                }
                if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
                if (request === '../model/builtin') return { PERM, PRIV, STATUS: { STATUS_ACCEPTED: 1, STATUS_WAITING: 0, STATUS_CANCELED: 9 }, STATUS_TEXTS: {} };
                if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                if (request === '../context') return { Context: class {} };
                if (request === '../utils') return { buildProjection: () => ({}), Time: {} };
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: class {
                            domain = { _id: domainId };
                            args: Record<string, unknown> = { domainId };
                            user: unknown;
                            active = true;
                            sent: unknown[] = [];
                            send(payload: unknown) { this.sent.push(payload); }
                            close() {}
                            translate(s: string) { return s; }
                        },
                        Handler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        param: () => () => undefined,
                        query: () => () => undefined,
                        subscribe: () => () => undefined,
                        Types: new Proxy({}, { get: () => 'Any' }),
                    };
                }
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: class {
                            domain = { _id: domainId };
                            request = { method: 'get', query: {} };
                            args: Record<string, unknown> = {};
                            response: { body?: Record<string, unknown>; template?: string } = {};
                            checkPerm() {}
                            translate(s: string) { return s; }
                            url() { return '/'; }
                        },
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
                if (request === '../lib/teach-permissions' || request === '../lib/homework-objective-verdict' || request === '../lib/set-judged-attempts' || request === '../lib/record-list-filter') {
                    return originalLoad.call(this, request, parent, isMain);
                }
                if (request === '../lib/exam-mode-record') {
                    return { buildExamModeRecordCodePayload: () => ({}), shouldUseLiveClientRecordCodeOnly: () => false };
                }
                if (request === '../lib/record-judge-presentation') {
                    return { formatRecordJudgeMessages: (r: unknown) => r };
                }
                if (request === '../model/problem-access') {
                    return { PROBLEM_ACL_INTERNAL_FIELDS: [], readContextViewableProblem: async () => ({ ...objProblem }) };
                }
                if (request === '../lib/exam-live-record') {
                    return { isLegacyHintsReleased: () => false, projectLiveExamRecord: (_t: unknown, r: unknown) => r };
                }
                if (request === '../lib/set-permissions') {
                    return { isSetManager: () => false, canUseSetCapability: async () => true };
                }
                if (request === '../lib/set-problem-access') {
                    return { currentSetProblemPids: async () => null, projectCurrentSetTdoc: async (t: unknown) => t };
                }
                if (request === '../model/record-score-cancellation') {
                    return {
                        buildRecordScoreAction: (r: { status?: number }) => (r.status === 1 ? expectedAction : null),
                        getRecordScoreAction: async (r: { status?: number }) => (r.status === 1 ? expectedAction : null),
                    };
                }
                if (request === '../lib/rejudge-eligibility') {
                    return { filterRejudgeRecords: async (_d: string, rs: unknown[]) => ({ eligible: rs, skippedLockedLegacy: 0 }) };
                }
                if (request === '../model/exam-control') {
                    return { resolveContestAfterDeadlineState: async () => ({ open: false }) };
                }
                if (request === '../lib/problem-config') {
                    return {
                        clientProblemConfig: (c: unknown) => c,
                        getProblemConfigErrorText: () => undefined,
                        parseProblemConfigObject: () => ({ type: 'objective' }),
                        parseStructuredRegionSubmission: () => ({}),
                        validateCompiledStructuredConfig: () => undefined,
                        validateStructuredCodeJudgeConfig: () => undefined,
                    };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return { __esModule: true, default: {}, langs: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let mod: typeof import('../src/handler/record');
        try {
            delete require.cache[recordPath];
            mod = require(recordPath);
        } finally {
            Module._load = originalLoad;
        }

        const actor = makeStudentTa(rejudgeUid);
        const detail = new (mod.RecordDetailHandler as any)();
        detail.user = actor;
        detail.rdoc = { ...objRecord };
        detail.tdoc = hwContestDoc;
        await detail.get(domainId, objRecord._id, false);
        expect(detail.response.body.rdoc.status).to.equal(1);
        expect(detail.response.body.recordScoreAction).to.deep.equal(expectedAction);

        const list = new (mod.RecordListHandler as any)();
        list.user = actor;
        list.tdoc = hwContestDoc;
        await list.get(domainId, 1, undefined, contestA);
        expect(list.response.body.rdocs[0].status).to.equal(1);
        expect(list.response.body.recordScoreActions[objRecord._id.toHexString()]).to.deep.equal(expectedAction);

        const mainConn = new (mod.RecordMainConnectionHandler as any)();
        mainConn.user = actor;
        mainConn.tdoc = hwContestDoc;
        mainConn.tid = contestA.toHexString();
        mainConn.noTemplate = true;
        mainConn.args = { domainId };
        await mainConn.sendListBatch([{ ...objRecord }]);
        expect(mainConn.sent[0].rdoc.status).to.equal(1);
        expect(mainConn.sent[0].recordScoreAction).to.deep.equal(expectedAction);

        const detailConn = new (mod.RecordDetailConnectionHandler as any)();
        detailConn.user = actor;
        detailConn.tdoc = hwContestDoc;
        detailConn.pdoc = objProblem;
        detailConn.noTemplate = true;
        detailConn.args = { domainId };
        await detailConn.sendUpdate({ ...objRecord });
        clearTimeout(detailConn.disconnectTimeout);
        expect(detailConn.sent[0].rdoc.status).to.equal(1);
        expect(detailConn.sent[0].recordScoreAction).to.deep.equal(expectedAction);
    });

    it('keeps manage_exam_answers scoped to the granted contest without opening grades, roster, rapid-pass, rejudge, edit, or Vigil dashboard (A36/A37/A38/A39/X03)', async () => {
        const examA = {
            _id: contestA,
            docId: contestA,
            domainId,
            docType: 30,
            owner: ownerUid,
            maintainer: [],
            rule: 'exam',
            title: '甲场期末考',
            pids: [101],
        } as unknown as Tdoc;
        const examB = {
            _id: contestB,
            docId: contestB,
            domainId,
            docType: 30,
            owner: ownerUid,
            maintainer: [],
            rule: 'exam',
            title: '乙场期末考',
            pids: [102],
        } as unknown as Tdoc;

        const proctorUid = 94;
        const oldTaUid = 95;
        coll.rows.push(
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: proctorUid,
                capabilities: ['view_set', 'manage_exam_answers' as TeachCollaboratorCapability],
            }),
            makeCollabRow({
                domainId,
                docType: 30,
                docId: contestA,
                uid: oldTaUid,
                capabilities: [...TEACH_COLLABORATOR_PRESETS.ta],
            }),
        );

        const proctor = makeStudentTa(proctorUid);
        const oldTa = makeStudentTa(oldTaUid);

        // A36: Existing TA with operate_runtime & grade_manual does NOT have manage_exam_answers
        const oldTaAccess = await resolveTeachCapabilities(domainId, oldTa, 'exam', examA);
        expect(oldTaAccess.canOperateRuntime).to.equal(true);
        expect(oldTaAccess.canGrade).to.equal(true);
        expect(oldTaAccess.canManageExamAnswers).to.equal(false);

        // A38: view_set + manage_exam_answers on examA has ONLY canView + canManageExamAnswers
        const accessA = await resolveTeachCapabilities(domainId, proctor, 'exam', examA);
        expect(accessA.canView).to.equal(true);
        expect(accessA.canManageExamAnswers).to.equal(true);
        expect(accessA.canViewGrades).to.equal(false);
        expect(accessA.canViewRoster).to.equal(false);
        expect(accessA.canViewCode).to.equal(false);
        expect(accessA.canExportAnswers).to.equal(false);
        expect(accessA.canExportStudentPapers).to.equal(false);
        expect(accessA.canVerify).to.equal(false);
        expect(accessA.canGrade).to.equal(false);
        expect(accessA.canRejudgeRecords).to.equal(false);
        expect(accessA.canOperateRuntime).to.equal(false);
        expect(accessA.canEditContent).to.equal(false);
        expect(accessA.canManageCollaborators).to.equal(false);
        expect(proctor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)).to.equal(false);

        // A37/A39: Contest A grant does NOT carry over to Contest B
        const accessB = await resolveTeachCapabilities(domainId, proctor, 'exam', examB);
        expect(accessB.role).to.equal('none');
        expect(accessB.canView).to.equal(false);
        expect(accessB.canManageExamAnswers).to.equal(false);

        // A39: Existing separate gates (grades/roster, rapid-pass) still reject manage_exam_answers-only collaborator
        const { gradeRosterRequested } = require('../src/lib/teach-route') as typeof import('../src/lib/teach-route');
        let gradesErr: unknown = null;
        try {
            gradeRosterRequested('roster', accessA);
        } catch (err) {
            gradesErr = err;
        }
        expect((gradesErr as { name?: string })?.name).to.equal('PermissionError');

        const rapidPassPath = require.resolve('../src/handler/teach-rapid-pass.ts');
        const accessPath = require.resolve('../src/lib/teach-access.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === rapidPassPath) {
                if (request === '../service/server') {
                    return {
                        Handler: class { domain = { _id: domainId }; user = proctor; response = {}; request = {}; },
                        param: () => () => undefined,
                        Types: { String: 'S', ObjectId: 'O' },
                    };
                }
                if (request === '../context') return { Context: class {} };
                if (request === '../logger') return { logger: { info() {}, warn() {}, error() {} } };
                if (request === '../service/db') return { __esModule: true, default: {} };
                if (request === '../model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        getMulti: () => ({ project() { return this; }, sort() { return this; }, toArray: async () => [] }),
                    };
                }
                if (request === '../lib/teach-rapid-pass') return {};
                if (request === '../lib/contest-edit-boundary') return { withContestEditBoundary: (_d: string, _id: ObjectId, fn: () => unknown) => fn() };
            }
            if (request === '../model/contest' && parent?.filename === accessPath) {
                return { RULES: { exam: { hidden: false } }, get: async () => examA };
            }
            if (request === '../model/training' && parent?.filename === accessPath) {
                return { get: async () => null };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let RapidPassCtor: new () => { domain: { _id: string }; user: unknown; get: (args: unknown, type: string, tid: ObjectId) => Promise<void> };
        try {
            delete require.cache[accessPath];
            delete require.cache[rapidPassPath];
            let captured: unknown = null;
            const mod = require(rapidPassPath) as { apply: (ctx: { Route: (_n: string, _p: string, cls: unknown) => void; on: () => void }) => void };
            mod.apply({ Route: (_n, _p, cls) => { captured = cls; }, on: () => undefined });
            RapidPassCtor = captured as typeof RapidPassCtor;
        } finally {
            Module._load = originalLoad;
        }
        const rapidH = new RapidPassCtor();
        rapidH.domain = { _id: domainId };
        rapidH.user = proctor;
        let rapidErr: unknown = null;
        try {
            await rapidH.get({}, 'exam', contestA);
        } catch (err) {
            rapidErr = err;
        }
        expect((rapidErr as { name?: string })?.name).to.equal('PermissionError');

        // A37: Revoking manage_exam_answers row immediately drops access on examA
        const row = coll.rows.find((r) => r.uid === proctorUid)!;
        row.active = false;
        const afterRevoke = await resolveTeachCapabilities(domainId, proctor, 'exam', examA);
        expect(afterRevoke.canManageExamAnswers).to.equal(false);
        expect(afterRevoke.role).to.equal('none');
    });

    it('O-T06-01 / T06-B-1: grants active collaborators preview mode (latch:false, full pool pids, team bypass) and gates verify URLs on canVerify across paper/homework/contest', async () => {
        (globalThis as unknown as { Hydro?: Record<string, unknown> }).Hydro ||= { model: {}, module: {}, ui: {}, error: {}, locales: {}, script: {} };
        const hydroRef = (globalThis as unknown as { Hydro: Record<string, unknown> }).Hydro;
        hydroRef.model ||= {};
        hydroRef.module ||= {};
        hydroRef.ui ||= {};
        hydroRef.error ||= {};
        hydroRef.locales ||= {};
        const { InMemoryStudentDirectory } = require('../src/lib/testing/in-memory-student-directory') as typeof import('../src/lib/testing/in-memory-student-directory');
        const { withStudentDirectory } = require('../src/service/student-directory') as typeof import('../src/service/student-directory');
        const paperPath = require.resolve('../src/handler/paper.ts');
        const homeworkPath = require.resolve('../src/handler/homework.ts');
        const contestPath = require.resolve('../src/handler/contest.ts');
        const examControlPath = require.resolve('../src/model/exam-control.ts');
        const setParticipationPath = require.resolve('../src/lib/set-participation-access.ts');

        const verifierUid = 211;
        const viewerUid = 212;
        const verifier = makeStudentTa(verifierUid);
        const viewer = makeStudentTa(viewerUid);

        const paperTid = new ObjectId();
        const homeworkTid = new ObjectId();
        const contestTid = new ObjectId();

        const makeCfg = (purpose: 'exam' | 'homework' | 'contest') => {
            const cfg = createDraftConfig(purpose);
            cfg.publication = 'published';
            cfg.settings.draw = { enabled: true, quotas: { single: 1 }, redrawEachRound: false, allowRepeatAcrossRounds: false };
            return cfg;
        };

        const docsById = new Map<string, Record<string, unknown>>([
            [paperTid.toHexString(), {
                _id: paperTid, docId: paperTid, domainId, docType: 30, owner: ownerUid,
                title: 'Team Exam Pool', content: '', rule: 'exam', participationMode: 'team',
                pids: [101, 102], beginAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 3_600_000),
                setConfig: makeCfg('exam'),
                setPoints: { 101: { rawMax: 100, points: 50 }, 102: { rawMax: 100, points: 50 } },
            }],
            [homeworkTid.toHexString(), {
                _id: homeworkTid, docId: homeworkTid, domainId, docType: 30, owner: ownerUid,
                title: 'Homework Pool', content: '', rule: 'homework',
                pids: [101, 102], beginAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 3_600_000),
                setConfig: makeCfg('homework'),
                setPoints: { 101: { rawMax: 100, points: 50 }, 102: { rawMax: 100, points: 50 } },
            }],
            [contestTid.toHexString(), {
                _id: contestTid, docId: contestTid, domainId, docType: 30, owner: ownerUid,
                title: 'Team Contest Pool', content: '', rule: 'contest', participationMode: 'team',
                pids: [101, 102], beginAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 3_600_000),
                setConfig: makeCfg('contest'),
                setPoints: { 101: { rawMax: 100, points: 50 }, 102: { rawMax: 100, points: 50 } },
            }],
        ]);

        for (const docId of [paperTid, homeworkTid, contestTid]) {
            coll.rows.push(
                makeCollabRow({ domainId, docType: 30, docId, uid: verifierUid, capabilities: [...TEACH_COLLABORATOR_PRESETS.verifier] }),
                makeCollabRow({ domainId, docType: 30, docId, uid: viewerUid, capabilities: [...TEACH_COLLABORATOR_PRESETS.viewer] }),
            );
        }

        const latchCalls: Array<{ tid: string; latch: boolean }> = [];
        const teamMembershipCalls: number[] = [];

        const pdictDocs: Record<number, Record<string, unknown>> = {
            101: { docId: 101, pid: 'P101', title: 'Q1', content: 'C1', problemKind: 'single', config: { type: 'objective', maxScore: 100, answers: { q1: ['A', 100, { kind: 'single', choices: ['1', '2'] }] } } },
            102: { docId: 102, pid: 'P102', title: 'Q2', content: 'C2', problemKind: 'single', config: { type: 'objective', maxScore: 100, answers: { q1: ['B', 100, { kind: 'single', choices: ['3', '4'] }] } } },
        };

        const hydroGlobal = global as unknown as { Hydro?: Record<string, any> };
        hydroGlobal.Hydro ||= {};
        hydroGlobal.Hydro.model ||= {};
        hydroGlobal.Hydro.module ||= {};
        hydroGlobal.Hydro.module.hash ||= {};
        hydroGlobal.Hydro.ui ||= {};
        hydroGlobal.Hydro.error ||= {};
        hydroGlobal.Hydro.locales ||= {};

        class FakeHandler {
            domain = { _id: domainId };
            user: any;
            session = {};
            request = { method: 'get', json: false, ip: '127.0.0.1', body: {}, query: {} };
            response: { body?: any; template?: string; redirect?: string } = { body: {} };
            url(name: string, params?: Record<string, unknown>) {
                if (name === 'problem_file_download') return `/p/${String(params?.pid)}/file/${String(params?.filename)}`;
                return `/${name}`;
            }

            translate(s: string) { return s; }
            checkPerm() {}
            checkPriv() {}
            paginate() { return [[], 0, 0]; }
        }

        const examControlStub = {
            resolveContestAfterDeadlineState: async (_d: string, id: ObjectId, _now: Date, _doc: unknown, opts?: { latch?: boolean }) => {
                latchCalls.push({ tid: id.toHexString(), latch: opts?.latch ?? true });
                return { open: false, bufferEndAt: new Date(Date.now() + 3_600_000), blockingCount: 0, latestBlockingDeadline: null };
            },
            hasActiveExtendedRoundForUser: async () => false,
            getParticipantControl: async () => null,
            computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false }),
            recordExamParticipantEntry: async () => undefined,
        };

        const problemStub = {
            __esModule: true,
            PROJECTION_PUBLIC: ['docId', 'pid', 'title', 'content', 'config', 'additional_file', 'reference', 'problemKind'],
            PROJECTION_CONTEST_DETAIL: ['docId', 'pid', 'title', 'content', 'config', 'additional_file', 'reference'],
            PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title', 'config'],
            assertProblemAclDomain() {},
            async get(_d: string, pid: number) { return pdictDocs[pid] ? { ...pdictDocs[pid] } : null; },
            getMulti(_d: string, query: { docId?: { $in?: number[] } }) {
                const req = query?.docId?.$in ?? [];
                return {
                    sort() { return this; },
                    toArray: async () => req.map((id) => pdictDocs[id]).filter(Boolean).map((d) => ({ ...d })),
                };
            },
            async getList(_d: string, reqPids: number[]) {
                return Object.fromEntries(reqPids.map((id) => [id, { ...pdictDocs[id] }]));
            },
            async getListViewableAuthorized(_d: string, reqPids: number[]) {
                return Object.fromEntries(reqPids.map((id) => [id, { ...pdictDocs[id] }]));
            },
        };
        (problemStub as Record<string, unknown>).default = problemStub;

        const contestStub = {
            RULES: { exam: { hidden: false }, homework: { hidden: false }, contest: { hidden: false } },
            get: async (_d: string, id: ObjectId) => ({ ...docsById.get(id.toHexString())! }),
            getStatus: async () => null,
            getMultiClarification: async () => [],
            isDone: () => false,
            isNotStarted: () => false,
            isOngoing: () => true,
            isClientRequired: () => false,
            isClientFinished: () => false,
            getParticipationMode: (doc: { participationMode?: string }) => doc.participationMode || 'individual',
            canShowScoreboardForUser: async () => false,
            canShowSelfRecordForUser: async () => false,
            requirePublishedForStudent() {},
            usesAcmScoring: () => false,
        };

        const originalLoad = Module._load;
        const savedExamControl = require.cache[examControlPath];
        require.cache[examControlPath] = { id: examControlPath, filename: examControlPath, loaded: true, exports: examControlStub } as NodeModule;

        const intercept = (request: string, parent: NodeModule | undefined): unknown => {
            if (!parent?.filename) return undefined;
            if (request === '../context') return { Context: class {}, Service: class {} };
            if (request === '../service/bus' || request === '../service/db' || request === './bus' || request === './db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}), ranked: async (d: unknown[]) => d.map((x, i) => [i + 1, x]) } };
            }
            if (request === '../service/server') {
                return {
                    Handler: FakeHandler,
                    ConnectionHandler: class {},
                    param: () => () => undefined,
                    query: () => () => undefined,
                    route: () => () => undefined,
                    post: () => () => undefined,
                    subscribe: () => () => undefined,
                    Type: class {},
                    Types: new Proxy({}, { get: () => () => ({}) }),
                };
            }
            if (request === '../model/builtin') return { PERM, PRIV, STATUS: { STATUS_ACCEPTED: 1, STATUS_CANCELED: 9, STATUS_IGNORED: 30 } };
            if (request === '../model/contest') return contestStub;
            if (parent?.filename === paperPath && request === './problem') return { ProblemDetailHandler: class {}, ProblemSubmitHandler: class {} };
            if (parent?.filename === paperPath && request === './discussion') return { DiscussionDetailHandler: class {} };
            if (parent?.filename === paperPath && request === './record') return { RecordDetailHandler: class {}, RecordListHandler: class {} };
            if (request === '../model/problem' || request === './problem') return problemStub;
            if (request === '../model/exam-control') return examControlStub;
            if (request === '../model/user') return { __esModule: true, default: { getList: async () => ({}), getListForRender: async () => ({}), listGroup: async () => [] } };
            if (request === '../model/discussion') return { getMulti: () => ({ project() { return this; }, toArray: async () => [] }) };
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        coll: {
                            aggregate: () => ({ toArray: async () => [] }),
                            find: () => ({ project() { return this; }, sort() { return this; }, toArray: async () => [] }),
                        },
                        getList: async () => ({}),
                    },
                };
            }
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30,
                    getMulti: () => ({ project() { return this; }, sort() { return this; }, toArray: async () => [] }),
                };
            }
            if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cc: 'C++' } } }, langs: { cc: { display: 'C++' } } };
            if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
            if (request === '../model/contest-team') {
                return {
                    countActiveTeams: async () => 0,
                    getTeamByMember: async (_d: string, _tid: ObjectId, uid: number) => {
                        teamMembershipCalls.push(uid);
                        return null;
                    },
                };
            }
            if (request === '../model/contest-team-gate') return { withContestTeamBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn(), withContestTeamReadBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn() };
            if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
            if (request === '../model/training') return { getMulti: () => ({ toArray: async () => [] }), get: async () => null };
            if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => 'allow' };
            if (request === '../lib/course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
            if (request === '../lib/course-access') return { canManageCourse: () => false };
            if (request === '../lib/set-student-state') {
                return {
                    loadSetStudentState: async () => {
                        throw new Error('Preview mode must not call loadSetStudentState');
                    },
                    loadStudentExamControlProjection: async () => null,
                    attachExamControlToWorkspace: (ws: unknown) => ws,
                    setWorkspaceState: () => ({}),
                    parseOptionalExpectedControlVersion: () => undefined,
                };
            }
            if (request === '../lib/issued-workspace') return { workspaceEdition: async (_t: unknown, _u: unknown, _s: unknown, _r: unknown, visible: number[]) => ({ pids: visible, views: undefined }) };
            if (request === '../lib/set-practice') return { setPracticeLink: async () => null };
            if (request === '../lib/problem-access') {
                return {
                    readContextViewableProblems: async (_d: string, _u: unknown, ids: number[], _ctx: unknown, adapters: { readContainer: (ids: number[]) => Promise<unknown[]> }) => adapters.readContainer(ids),
                    problemViewReadFace: () => 'container',
                };
            }
            return undefined;
        };

        let contestMod: typeof import('../src/handler/contest');
        let paperMod: typeof import('../src/handler/paper');
        let homeworkMod: typeof import('../src/handler/homework');
        const paperRoutes: Record<string, new () => any> = {};
        const hwRoutes: Record<string, new () => any> = {};

        Module._load = function patched(request: string, parent: NodeModule, isMain: boolean) {
            if (request === './contest' && (parent?.filename === paperPath || parent?.filename === homeworkPath)) return contestMod;
            if (request === './paper' && parent?.filename === homeworkPath) return paperMod;
            if (request === 'hydrooj' && parent?.filename === paperPath) {
                return {
                    Context: class {},
                    Handler: FakeHandler,
                    ProblemModel: problemStub,
                    UserModel: { getList: async () => ({}), getListForRender: async () => ({}) },
                    OplogModel: { log: async () => undefined },
                    PaperDraftModel: { getDraftsForUser: async () => [] },
                    PERM,
                    PRIV,
                    ValidationError: require('../src/error').ValidationError,
                    NotFoundError: require('../src/error').NotFoundError,
                    localizedErrorText: (strings: TemplateStringsArray) => strings.join(''),
                    parseProblemConfigObject: require('../src/lib/problem-config').parseProblemConfigObject,
                    parseStructuredRegionSubmission: require('../src/lib/problem-config').parseStructuredRegionSubmission,
                    problemFingerprint: () => 'fp',
                    questionKindMap: () => new Map(),
                    validateCompiledStructuredConfig: () => undefined,
                    validateStructuredCodeJudgeConfig: () => undefined,
                    getProblemConfigErrorText: () => undefined,
                    localizeErrorParameter: (e: unknown) => e,
                    param: () => () => undefined,
                    route: () => () => undefined,
                    Types: new Proxy({}, { get: () => () => ({}) }),
                };
            }
            const rep = intercept(request, parent);
            if (rep !== undefined) return rep;
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[setParticipationPath];
            delete require.cache[contestPath];
            delete require.cache[paperPath];
            delete require.cache[homeworkPath];
            contestMod = require(contestPath);
            paperMod = require(paperPath);
            homeworkMod = require(homeworkPath);

            await paperMod.apply({ Route: (n: string, _p: string, c: new () => any) => { paperRoutes[n] = c; }, Connection: () => undefined, inject: async () => undefined } as never);
            await homeworkMod.apply({ Route: (n: string, _p: string, c: new () => any) => { hwRoutes[n] = c; }, inject: async () => undefined } as never);

            const runPaper = async (actor: ReturnType<typeof makeStudentTa>) => {
                const PaperLayoutCtor = paperRoutes.paper_layout;
                const h = new PaperLayoutCtor();
                h.user = actor;
                await h._prepare(domainId, paperTid);
                await h.get(domainId, paperTid);
                return h.response.body;
            };
            const runHomework = async (actor: ReturnType<typeof makeStudentTa>) => {
                const HomeworkDetailCtor = hwRoutes.homework_detail;
                const h = new HomeworkDetailCtor();
                h.user = actor;
                await h.prepare(domainId, homeworkTid);
                await h.get(domainId, homeworkTid);
                return h.response.body;
            };
            const runContest = async (actor: ReturnType<typeof makeStudentTa>) => {
                const h = new (contestMod.ContestDetailHandler as unknown as new () => any)();
                h.user = actor;
                await h.__prepare(domainId, contestTid);
                await h.prepare(domainId, contestTid);
                await h.get(domainId, contestTid);
                return h.response.body;
            };

            await withStudentDirectory(new InMemoryStudentDirectory({}), async () => {
                for (const [label, actor, expectVerify] of [
                    ['verifier', verifier, true],
                    ['viewer', viewer, false],
                ] as const) {
                    for (const [kind, body] of [
                        ['paper', await runPaper(actor)],
                        ['homework', await runHomework(actor)],
                        ['contest', await runContest(actor)],
                    ] as const) {
                        const ws = body.workspace;
                        expect(ws.mode, `${label} ${kind} mode`).to.equal('preview');
                        expect(ws.groups.flatMap((g: { items: Array<{ pid: number }> }) => g.items.map((i) => i.pid)), `${label} ${kind} full pool`).to.deep.equal([101, 102]);
                        if (expectVerify) {
                            expect(ws.urls.verifyObjective, `${label} ${kind} verifyObjective`).to.be.a('string').and.include('/verify/objective');
                            expect(ws.urls.verifySubmit, `${label} ${kind} verifySubmit`).to.be.a('string').and.include('/verify/submit');
                        } else {
                            expect(ws.urls.verifyObjective, `${label} ${kind} verifyObjective`).to.equal(null);
                            expect(ws.urls.verifySubmit, `${label} ${kind} verifySubmit`).to.equal(null);
                        }
                    }
                }
            });
        } finally {
            Module._load = originalLoad;
            if (savedExamControl) require.cache[examControlPath] = savedExamControl;
            else delete require.cache[examControlPath];
        }

        expect(teamMembershipCalls).to.deep.equal([]);
        expect(latchCalls.length).to.be.greaterThan(0);
        expect(latchCalls.every((c) => c.latch === false)).to.equal(true);
    });
});
