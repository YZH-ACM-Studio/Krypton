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
});
