import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    presetSettings,
    STATUS,
    type SetConfig,
    type SetPaperPoints,
    type SetSettings,
} from '@hydrooj/common';

type Doc = Record<string, any>;

function matchesFilter(doc: Doc, filter: Doc): boolean {
    if (!filter) return true;
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and') {
            if (!(expected as Doc[]).every((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        if (key === '$or') {
            if (!(expected as Doc[]).some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const value = key.split('.').reduce<any>((cur, part) => (cur == null ? undefined : cur[part]), doc);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
            if ('$in' in expected) {
                const list = expected.$in as any[];
                const matched = Array.isArray(value)
                    ? value.some((item) => list.some((candidate) => String(candidate) === String(item)))
                    : list.some((candidate) => String(candidate) === String(value));
                if (!matched) return false;
                continue;
            }
            if ('$nin' in expected) {
                const list = expected.$nin as any[];
                if (list.some((candidate) => String(candidate) === String(value))) return false;
                continue;
            }
            if ('$ne' in expected) {
                if (Array.isArray(value)) {
                    if (value.some((item) => String(item) === String(expected.$ne))) return false;
                } else if (String(value) === String(expected.$ne)) {
                    return false;
                }
                continue;
            }
            if ('$exists' in expected) {
                const exists = value !== undefined;
                if (exists !== Boolean(expected.$exists)) return false;
                continue;
            }
            if ('$lte' in expected) {
                if (!(value instanceof Date) || value.getTime() > (expected.$lte as Date).getTime()) return false;
                continue;
            }
        }
        if (expected instanceof ObjectId || value instanceof ObjectId) {
            if (String(value) !== String(expected)) return false;
        } else if (expected instanceof Date || value instanceof Date) {
            if (!(value instanceof Date) || !(expected instanceof Date) || value.getTime() !== expected.getTime()) return false;
        } else if (value !== expected) {
            return false;
        }
    }
    return true;
}

function setNested(doc: Doc, path: string, val: any) {
    const parts = path.split('.');
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
}

function unsetNested(doc: Doc, path: string) {
    const parts = path.split('.');
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') return;
        cur = cur[parts[i]];
    }
    delete cur[parts[parts.length - 1]];
}

function cloneDoc<T>(doc: T): T {
    if (doc instanceof ObjectId) return new ObjectId(doc.toHexString()) as unknown as T;
    if (doc instanceof Date) return new Date(doc.getTime()) as unknown as T;
    if (Array.isArray(doc)) return doc.map((item) => cloneDoc(item)) as unknown as T;
    if (doc && typeof doc === 'object') {
        const out: Doc = {};
        for (const [k, v] of Object.entries(doc as Doc)) out[k] = cloneDoc(v);
        return out as T;
    }
    return doc;
}

function createMemoryCollection(initial: Doc[] = []) {
    const docs: Doc[] = initial.map((doc) => cloneDoc(doc));
    const applySort = (items: Doc[], sortSpec?: Doc) => {
        if (!sortSpec) return items;
        const entries = Object.entries(sortSpec);
        return [...items].sort((a, b) => {
            for (const [field, dir] of entries) {
                const av = a[field];
                const bv = b[field];
                if (av === bv) continue;
                const cmp = av < bv ? -1 : 1;
                return (dir as number) < 0 ? -cmp : cmp;
            }
            return 0;
        });
    };
    return {
        docs,
        find(filter: Doc = {}) {
            let sortSpec: Doc | undefined;
            const cursor = {
                sort(spec: Doc) {
                    sortSpec = spec;
                    return cursor;
                },
                project() {
                    return cursor;
                },
                limit(n: number) {
                    return {
                        async toArray() {
                            const matched = docs.filter((doc) => matchesFilter(doc, filter));
                            return applySort(matched, sortSpec).slice(0, n).map((doc) => cloneDoc(doc));
                        },
                    };
                },
                async toArray() {
                    const matched = docs.filter((doc) => matchesFilter(doc, filter));
                    return applySort(matched, sortSpec).map((doc) => cloneDoc(doc));
                },
            };
            return cursor;
        },
        async findOne(filter: Doc = {}) {
            const found = docs.find((doc) => matchesFilter(doc, filter));
            return found ? cloneDoc(found) : null;
        },
        async insertOne(doc: Doc) {
            const copy = cloneDoc(doc);
            if (!copy._id) copy._id = new ObjectId();
            docs.push(copy);
            return { insertedId: copy._id };
        },
        async updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }) {
            const idx = docs.findIndex((doc) => matchesFilter(doc, filter));
            if (idx === -1) {
                if (options?.upsert) {
                    const created: Doc = {};
                    for (const [k, v] of Object.entries(filter)) {
                        if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof ObjectId || v instanceof Date)) {
                            setNested(created, k, cloneDoc(v));
                        }
                    }
                    if (update.$set) for (const [k, v] of Object.entries(update.$set)) setNested(created, k, cloneDoc(v));
                    if (!created._id) created._id = new ObjectId();
                    docs.push(created);
                    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 1 };
                }
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (update.$set) for (const [k, v] of Object.entries(update.$set)) setNested(docs[idx], k, cloneDoc(v));
            if (update.$unset) for (const k of Object.keys(update.$unset)) unsetNested(docs[idx], k);
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter: Doc, update: Doc) {
            let matched = 0;
            for (const doc of docs) {
                if (!matchesFilter(doc, filter)) continue;
                matched++;
                if (update.$set) for (const [k, v] of Object.entries(update.$set)) setNested(doc, k, cloneDoc(v));
                if (update.$unset) for (const k of Object.keys(update.$unset)) unsetNested(doc, k);
            }
            return { matchedCount: matched, modifiedCount: matched };
        },
        async countDocuments(filter: Doc = {}) {
            return docs.filter((doc) => matchesFilter(doc, filter)).length;
        },
    };
}

describe('ADD.2 mid-exam supplement answering, scoring, and downstream consistency', () => {
    const domainId = 'system';
    const tid = new ObjectId('65f000000000000000000201');
    const T_BEGIN = new Date('2028-06-01T09:00:00.000Z');
    const T_END = new Date('2028-06-01T10:00:00.000Z');
    const atMin = (m: number) => new Date(T_BEGIN.getTime() + m * 60_000);

    let origLoad: any;
    let prevHydro: any;
    let prevApp: any;
    let collections: Record<string, ReturnType<typeof createMemoryCollection>>;
    let contestDoc: Doc;
    let problemsByPid: Map<number, Doc>;
    let controlByUid: Map<number, Doc>;
    let statusesByUid: Map<number, Doc>;
    let afterDeadlineOpen: boolean;

    let setRoundModel: typeof import('../src/model/set-round');
    let paperEditLib: typeof import('../src/lib/set-paper-edit');
    let studentStateLib: typeof import('../src/lib/set-student-state');
    let workspaceLib: typeof import('../src/lib/set-workspace');
    let recalcLib: typeof import('../src/lib/set-recalc');
    let studentExportLib: typeof import('../src/lib/teach-student-export-rounds');
    let paperExportLib: typeof import('../src/lib/teach-paper-export');
    let practiceLib: typeof import('../src/lib/set-practice');
    let workbenchLib: typeof import('../src/lib/teach-workbench');
    let examControlModel: typeof import('../src/model/exam-control');

    function makeSettings(overrides: Partial<SetSettings> = {}): SetSettings {
        const base = presetSettings('exam');
        return {
            ...base,
            earlyHandIn: true,
            retake: { ...base.retake, extra: 2, pick: 'highest_total' },
            feedback: {
                ...base.feedback,
                objective: { when: 'after_deadline', reveal: 'full' },
                code: { when: 'after_deadline', reveal: 'full', afterDeadline: 'full' },
            },
            ...overrides,
        };
    }

    function makeObjectiveProblem(docId: number, title: string, answerIndex = 0): Doc {
        const letters = ['A', 'B', 'C', 'D'];
        return {
            domainId,
            docId,
            pid: `P${docId}`,
            title,
            problemKind: 'single',
            content: `题目 ${docId}`,
            config: {
                type: 'objective',
                maxScore: 100,
                answers: { main: [letters[answerIndex] ?? 'A', 100, { kind: 'single' }] },
                main: { kind: 'single', options: ['A', 'B', 'C', 'D'], answerIndex },
                questions: [{ key: 'main', kind: 'single', score: 100, choices: ['A', 'B', 'C', 'D'] }],
            },
            hidden: false,
            owner: 1,
        };
    }

    function makeCodingProblem(docId: number, title: string): Doc {
        return {
            domainId,
            docId,
            pid: `P${docId}`,
            title,
            problemKind: 'programming',
            content: `编程题 ${docId}`,
            config: {
                type: 'default',
                maxScore: 100,
                langs: ['cc.cc17o2'],
                subtasks: [{ id: 1, score: 100, cases: [{ input: '1.in', output: '1.out' }] }],
            },
            hidden: false,
            owner: 1,
        };
    }

    function makeSubjectiveProblem(docId: number, title: string): Doc {
        return {
            domainId,
            docId,
            pid: `P${docId}`,
            title,
            problemKind: 'subjective',
            content: `简答题 ${docId}`,
            config: {
                type: 'objective',
                maxScore: 100,
                answers: { main: ['', 100, { kind: 'subjective' }] },
                questions: [{ key: 'main', kind: 'subjective', score: 100 }],
            },
            hidden: false,
            owner: 1,
        };
    }

    beforeEach(() => {
        prevHydro = (globalThis as any).Hydro;
        prevApp = (globalThis as any).app;
        (globalThis as any).Hydro = (globalThis as any).Hydro ?? {
            model: {}, ui: {}, error: {}, lib: {}, service: {}, module: { hash: {} }, script: {}, handler: {},
        };
        (globalThis as any).Hydro.module = (globalThis as any).Hydro.module ?? { hash: {} };
        (globalThis as any).Hydro.module.hash = (globalThis as any).Hydro.module.hash ?? {};
        (globalThis as any).Hydro.ui = (globalThis as any).Hydro.ui ?? {};
        (globalThis as any).Hydro.model = (globalThis as any).Hydro.model ?? {};
        (globalThis as any).app = (globalThis as any).app ?? { on: () => {}, broadcast: () => {}, get: () => undefined, inject: () => {} };
        afterDeadlineOpen = false;
        problemsByPid = new Map([
            [1, makeObjectiveProblem(1, '原单选题 1', 0)],
            [2, makeCodingProblem(2, '原编程题 2')],
            [3, makeObjectiveProblem(3, '原单选题 3', 1)],
            [98, makeObjectiveProblem(98, '考中追加单选 98', 2)],
            [99, makeCodingProblem(99, '考中追加编程 99')],
            [100, makeObjectiveProblem(100, '二次追加单选 100', 3)],
            [101, makeSubjectiveProblem(101, '考中追加主观题 101')],
        ]);
        controlByUid = new Map();
        statusesByUid = new Map();

        const points: SetPaperPoints = {
            1: { points: 40, rawMax: 100 },
            2: { points: 60, rawMax: 100 },
        };
        const setConfig: SetConfig = {
            schemaVersion: 1,
            purpose: 'exam',
            publication: 'published',
            revision: 1,
            settings: makeSettings(),
        };
        contestDoc = {
            _id: new ObjectId(),
            domainId,
            docType: 30,
            docId: tid,
            title: 'ADD.2 补答测试考试',
            content: '考试说明',
            rule: 'exam',
            beginAt: T_BEGIN,
            endAt: T_END,
            pids: [1, 2],
            score: { 1: 40, 2: 60 },
            setPoints: points,
            setConfig,
            owner: 1,
            entryMode: 'open',
            allowPostContestView: true,
            allowPostContestSubmit: true,
            allowPostContestPractice: true,
        };

        collections = {
            document: createMemoryCollection([contestDoc]),
            'document.status': createMemoryCollection([]),
            'contest.rounds': createMemoryCollection([]),
            'contest.answers': createMemoryCollection([]),
            'contest.answerOperations': createMemoryCollection([]),
            'contest.midExamAppendBatches': createMemoryCollection([]),
            'contest.participantControl': createMemoryCollection([]),
            record: createMemoryCollection([]),
            'exam.events': createMemoryCollection([{
                _id: new ObjectId(),
                domainId,
                contestId: tid,
                title: '机房期中考试',
                status: 'scheduled',
                examType: 'krypton',
            }]),
        };

        const dbStub = {
            collection(name: string) {
                if (!collections[name]) collections[name] = createMemoryCollection([]);
                return collections[name];
            },
        };

        const contestStub = {
            async get(_d: string, id: ObjectId) {
                if (String(id) !== String(tid)) return null;
                return contestDoc;
            },
            async edit(_d: string, _id: ObjectId, patch: Doc) {
                Object.assign(contestDoc, cloneDoc(patch));
                const docRow = collections.document.docs.find((d) => String(d.docId) === String(tid));
                if (docRow) Object.assign(docRow, cloneDoc(patch));
            },
            async persistSetParticipantStatus(_d: string, _id: ObjectId, uid: number, _team: any, projection: Doc) {
                const existing = statusesByUid.get(uid) ?? { domainId, docType: 30, docId: tid, uid, attend: 1 };
                const next = { ...existing, ...cloneDoc(projection) };
                statusesByUid.set(uid, next);
                await collections['document.status'].updateOne(
                    { domainId, docType: 30, docId: tid, uid },
                    { $set: next },
                    { upsert: true },
                );
            },
            async getStatus(_d: string, _id: ObjectId, uid: number) {
                return statusesByUid.get(uid) ?? null;
            },
            getParticipationMode() {
                return 'individual';
            },
            async recalcConfiguredSet(_d: string, _id: ObjectId, opts: { changedPids?: number[]; expectedRevision?: number } | number[]) {
                const changedPids = Array.isArray(opts) ? opts : (opts?.changedPids ?? contestDoc.pids);
                await recalcLib.recalcSetScores({
                    domainId,
                    tid,
                    changedPids,
                    score: contestDoc.score,
                    points: contestDoc.setPoints,
                    codePids: new Set([2, 99]),
                    collections: {
                        contests: collections.document as any,
                        statuses: collections['document.status'] as any,
                        rounds: collections['contest.rounds'] as any,
                        answers: collections['contest.answers'] as any,
                        records: collections.record as any,
                    },
                    logger: { info() {}, error() {} },
                });
            },
        };

        const problemStub = {
            PROJECTION_PUBLIC: ['docId', 'pid', 'title', 'content', 'config', 'problemKind'],
            PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title'],
            async get(_d: string, pid: number) {
                const doc = problemsByPid.get(pid);
                return doc ? cloneDoc(doc) : null;
            },
            async getList(_d: string, pids: number[]) {
                const out: Record<number, Doc> = {};
                for (const pid of pids) {
                    const doc = problemsByPid.get(pid);
                    if (doc) out[pid] = cloneDoc(doc);
                }
                return out;
            },
            getMulti(_d: string, filter: Doc) {
                const ids: number[] = filter?.docId?.$in ?? [];
                const rows = ids.map((id) => problemsByPid.get(id)).filter(Boolean).map((d) => cloneDoc(d));
                return {
                    project() { return this; },
                    async toArray() { return rows; },
                };
            },
            async claimStructureLockForSubmission(_d: string, pid: number) {
                const doc = problemsByPid.get(pid);
                if (!doc) throw new Error(`missing problem ${pid}`);
                return cloneDoc(doc);
            },
        };

        const recordStub = {
            coll: collections.record,
            async ensureManualSetAnswerRecord(input: {
                domainId: string; tid: ObjectId; roundId: ObjectId; uid: number;
                pid: number; answerVersion: number; operationId: string; rid: ObjectId; acceptedAt: Date; body: unknown;
            }) {
                const existing = await collections.record.findOne({ _id: input.rid });
                if (existing) return existing;
                const doc = {
                    _id: input.rid,
                    domainId: input.domainId,
                    contest: input.tid,
                    setRoundId: input.roundId,
                    pid: input.pid,
                    uid: input.uid,
                    setAnswerVersion: input.answerVersion,
                    setAcceptedAt: input.acceptedAt,
                    status: STATUS.STATUS_WAITING,
                    score: 0,
                    code: JSON.stringify(input.body),
                    lang: '_',
                };
                await collections.record.insertOne(doc);
                return doc;
            },
        };

        class TestExamControlActionError extends Error {
            controlCode: string;
            constructor(code: string) {
                super(code);
                this.controlCode = code;
            }
        }

        const getControl = (uid: number) => controlByUid.get(uid) ?? {
            firstEnteredAt: atMin(1),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 1,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null },
            vigilSync: null,
            roundFeedbackFacts: {},
        };

        const common = require('@hydrooj/common') as typeof import('@hydrooj/common');
        const realExamControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        examControlModel = {
            ExamControlActionError: TestExamControlActionError,
            computeEffectiveNetworkWait: realExamControl.computeEffectiveNetworkWait,
            async getParticipantControl(_d: string, _t: ObjectId, uid: number) {
                return getControl(uid);
            },
            async assertParticipantCanOpenRound(_d: string, _t: ObjectId, uid: number, opts: any = {}) {
                const ctrl = getControl(uid);
                if (opts.expectedControlVersion !== undefined && opts.expectedControlVersion !== ctrl.controlVersion) {
                    throw new TestExamControlActionError('exam_control_stale_version');
                }
                if (ctrl.paused) throw new TestExamControlActionError('exam_control_paused');
            },
            async assertParticipantCanWrite(_d: string, _t: ObjectId, uid: number, input: any) {
                const ctrl = getControl(uid);
                const decision = common.canAcceptStudentWrite({
                    roundState: input.roundState,
                    closeReason: input.closeReason,
                    now: input.now,
                    effectiveDeadline: input.effectiveDeadline,
                    paused: ctrl.paused,
                    networkWait: ctrl.networkWait,
                    currentControlVersion: ctrl.controlVersion,
                    expectedControlVersion: input.expectedControlVersion,
                    supplementPids: input.supplementPids,
                    targetPid: input.targetPid,
                });
                if (!decision.accept && 'code' in decision) throw new TestExamControlActionError(decision.code);
            },
            async resolveContestAfterDeadlineState() {
                return {
                    open: afterDeadlineOpen,
                    bufferEndAt: T_END,
                    latestBlockingDeadline: null,
                    blockedReason: afterDeadlineOpen ? null : 'active_supplement',
                };
            },
            async computeContestAfterDeadlineState() {
                return {
                    open: afterDeadlineOpen,
                    bufferEndAt: T_END,
                    latestBlockingDeadline: null,
                    blockedReason: afterDeadlineOpen ? null : 'active_supplement',
                };
            },
        } as any;

        const targetModules = [
            '../src/model/set-round',
            '../src/lib/set-paper-edit',
            '../src/lib/set-student-state',
            '../src/lib/set-workspace',
            '../src/lib/set-recalc',
            '../src/lib/set-result-visibility',
            '../src/lib/teach-student-export-rounds',
            '../src/lib/teach-paper-export',
            '../src/lib/set-practice',
        ];
        for (const mod of targetModules) {
            delete require.cache[require.resolve(mod)];
        }

        origLoad = (Module as any)._load;
        (Module as any)._load = function patched(request: string, parent: any, isMain: boolean) {
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { on: () => {}, broadcast: () => {}, parallel: async () => {} } };
            }
            if (request === '../model/oplog' || request === './oplog') {
                return { default: { log: async () => {}, add: async () => {} }, log: async () => {}, add: async () => {} };
            }
            if (request === '../service/db' || request === './db') return dbStub;
            if (request === './contest' || request === '../model/contest') return contestStub;
            if (request === './problem' || request === '../model/problem') return problemStub;
            if (request === './record' || request === '../model/record') return recordStub;
            if (request === './exam-control' || request === '../model/exam-control') return examControlModel;
            if (request === '../lib/contest-correction' || request === './contest-correction') {
                return {
                    resolveContestAfterDeadline: () => examControlModel.resolveContestAfterDeadlineState(domainId, tid, new Date(), contestDoc as any),
                    allowsPostContestView: () => true,
                    allowsPostContestSubmit: () => true,
                };
            }
            if (request === '../lib/issued-paper' || request === './issued-paper') {
                return {
                    captureIssuedStatements: async (_t: any, pids: number[]) => Object.fromEntries(pids.map((p) => [p, `ed-${p}`])),
                    restoreIssuedStatements: async () => {},
                };
            }
            if (request === '../lib/set-permissions' || request === './set-permissions') {
                return {
                    createSetPermissionReader: () => async () => ({ problems: 'answer', afterEnd: true }),
                    canUseSetCapability: async () => true,
                };
            }
            if (request === '../lib/container-visibility' || request === './container-visibility') {
                return { decideContainerVisibility: async () => 'allow' };
            }
            if (request === '../lib/set-participation-access' || request === './set-participation-access') {
                return { assertSetAudience: async () => {} };
            }
            if (request === '../lib/course-exam-gate' || request === './course-exam-gate') {
                return { assertCourseExamWatchGate: async () => {} };
            }
            if (request === '../lib/teach-permissions' || request === './teach-permissions') {
                return {
                    canManageTeachContainer: () => false,
                    isActiveTeachCollaboratorForContestDoc: async () => false,
                };
            }
            if (request === '../model/exam-event' || request === './exam-event') {
                return {
                    hasActiveKryptonEventForContest: async () => true,
                    listActiveEventsForContest: async () => collections['exam.events'].docs,
                };
            }
            if (request === '../model/contest-participation' || request === './contest-participation') {
                return {
                    getParticipationMode: () => 'individual',
                    isTeamBatchFinalizationPending: () => false,
                };
            }
            if (request === '../lib/set-participant-boundary' || request === './set-participant-boundary') {
                return {
                    participantKey: (uid: number, teamId?: ObjectId | null) => (teamId ? `t:${teamId.toHexString()}` : `u:${uid}`),
                    withSetParticipantBoundary: async (_d: any, _t: any, _k: any, fn: () => any) => fn(),
                };
            }
            if (request === '../lib/contest-edit-boundary' || request === './contest-edit-boundary') {
                return {
                    withContestEditBoundary: async (_d: any, _t: any, fn: () => any) => fn(),
                };
            }
            if (request === '../lib/teach-student-export-content' || request === './teach-student-export-content') {
                return {
                    exportIdentity: (student: any) => ({ uid: student.uid, uname: student.uname ?? `u${student.uid}`, realName: '', studentId: '' }),
                    formatExportAnswer: (_kind: string, body: any) => JSON.stringify(body),
                    submittedCode: (_kind: string, code: string) => code,
                    unstartedStudent: (student: any) => ({ uid: student.uid, roundNo: null, state: 'unstarted', total: 0, maxScore: null, problems: [] }),
                    loadExportProblems: async (_t: any, pids: number[]) => new Map(pids.map((pid) => {
                        const p = problemsByPid.get(pid)!;
                        const judged = p.problemKind === 'programming';
                        return [pid, {
                            pid,
                            title: p.title,
                            kind: p.problemKind,
                            judged,
                            displayPid: p.pid,
                            rawMax: 100,
                            statement: p.content,
                            options: p.config?.main?.options ?? null,
                        }];
                    })),
                };
            }
            if (request === '../lib/teach-student-export-facts' || request === './teach-student-export-facts') {
                return {
                    readExportRows: async (_t: any, roundsList: any[]) => {
                        const rids = roundsList.map((r) => r._id);
                        const saved = await collections['contest.answers'].find({ domainId, roundId: { $in: rids } }).toArray();
                        const recs = await collections.record.find({ domainId, setRoundId: { $in: rids } }).toArray();
                        return {
                            answers: saved.map((a) => ({ ...a, hasAnswer: true, textBody: false })),
                            records: recs,
                        };
                    },
                    readExportJournals: async () => new Map(),
                };
            }
            return origLoad.call(this, request, parent, isMain);
        };

        setRoundModel = require('../src/model/set-round');
        paperEditLib = require('../src/lib/set-paper-edit');
        studentStateLib = require('../src/lib/set-student-state');
        workspaceLib = require('../src/lib/set-workspace');
        recalcLib = require('../src/lib/set-recalc');
        studentExportLib = require('../src/lib/teach-student-export-rounds');
        paperExportLib = require('../src/lib/teach-paper-export');
        practiceLib = require('../src/lib/set-practice');
        workbenchLib = require('../src/lib/teach-workbench');
    });

    afterEach(() => {
        (Module as any)._load = origLoad;
        (globalThis as any).Hydro = prevHydro;
        (globalThis as any).app = prevApp;
    });

    async function openRound(uid: number, now: Date) {
        const poolPids = [...contestDoc.pids];
        const poolKinds = new Map(poolPids.map((pid) => [pid, problemsByPid.get(pid)!.problemKind]));
        const round = await setRoundModel.openOrResumeRound({
            domainId,
            tid,
            uid,
            settings: contestDoc.setConfig.settings,
            beginAt: T_BEGIN,
            endAt: T_END,
            clock: () => now,
            poolPids,
            poolKinds,
            issuedWithPaperPoints: true,
            randomInt: () => 0,
        });
        await collections['document.status'].updateOne(
            { domainId, docType: 30, docId: tid, uid },
            { $set: { domainId, docType: 30, docId: tid, uid, attend: 1, setRoundId: round._id } },
            { upsert: true },
        );
        return round;
    }

    async function appendBatch(batchId: string, items: Array<{ pid: number; points: number }>, now: Date) {
        const preview = await paperEditLib.previewMidExamAppend({
            domainId,
            tdoc: contestDoc as any,
            expectedRevision: contestDoc.setConfig.revision,
            items,
            now,
        });
        return paperEditLib.applyMidExamAppend({
            domainId,
            tid,
            actorUid: 1,
            batchId,
            expectedRevision: contestDoc.setConfig.revision,
            items,
            confirmFingerprint: preview.fingerprint,
            now,
        });
    }

    it('A65 / A66: allows supplement-only objective save & code submit, atomically rejects mixed batch and locked original PIDs, and preserves original round facts on supplement hand-in', async () => {
        // Student 20 voluntarily hands in round 1 with pid 1 answered A (40 pts)
        const r1 = await openRound(20, atMin(2));
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 20, roundId: r1._id, kind: 'single', operationId: 'op-orig-1',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            round: r1, settings: contestDoc.setConfig.settings, now: atMin(4), finalEnd: T_END,
        });
        await setRoundModel.handInRound(r1, contestDoc.setConfig.settings, atMin(8), T_END, {
            closeReason: 'student_hand_in',
        });
        const originalClosedAt = (await setRoundModel.listRounds(domainId, tid, 'u:20'))[0].closedAt!;

        // Teacher appends objective pid 98 (5 pts) + coding pid 99 (5 pts) -> 100 -> 110
        await appendBatch('batch-add2-1', [{ pid: 98, points: 5 }, { pid: 99, points: 5 }], atMin(10));

        const rAfterAppend = (await setRoundModel.listRounds(domainId, tid, 'u:20'))[0];
        assert.equal(rAfterAppend.state, 'closed');
        assert.equal(rAfterAppend.closeReason, 'student_hand_in');
        assert.deepEqual(rAfterAppend.supplementPids, [98, 99]);

        // 1) Trying to overwrite locked original objective pid 1 MUST fail with exam_control_original_problem_locked
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 20, roundId: rAfterAppend._id, kind: 'single', operationId: 'op-locked-1',
                items: [{ pid: 1, baseVersion: 1, body: { main: 'B' } }],
                round: rAfterAppend, settings: contestDoc.setConfig.settings, now: atMin(12), finalEnd: T_END,
            }),
            (err: any) => err?.controlCode === 'exam_control_original_problem_locked',
        );

        // 2) Mixed batch [locked original pid 1, supplement pid 98] MUST fail ATOMICALLY with ZERO partial writes
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 20, roundId: rAfterAppend._id, kind: 'single', operationId: 'op-mixed-1',
                items: [
                    { pid: 1, baseVersion: 1, body: { main: 'B' } },
                    { pid: 98, baseVersion: 0, body: { main: 'C' } },
                ],
                round: rAfterAppend, settings: contestDoc.setConfig.settings, now: atMin(12), finalEnd: T_END,
            }),
            (err: any) => err?.controlCode === 'exam_control_original_problem_locked',
        );
        const answersAfterMixed = await setRoundModel.getOfficialAnswers(domainId, rAfterAppend);
        assert.equal(answersAfterMixed.length, 1, 'mixed batch must NOT partially write supplement pid 98');
        assert.deepEqual(answersAfterMixed[0].body, { main: 'A' }, 'locked original pid 1 answer must stay unchanged');

        // 3) Pure supplement objective save (pid 98) succeeds on original round 1
        const saved = await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 20, roundId: rAfterAppend._id, kind: 'single', operationId: 'op-supp-98',
            items: [{ pid: 98, baseVersion: 0, body: { main: 'C' } }],
            round: rAfterAppend, settings: contestDoc.setConfig.settings, now: atMin(13), finalEnd: T_END,
        });
        assert.deepEqual(saved.changed, [98]);

        // 4) Code submit binding: original locked coding pid 2 MUST be rejected; supplement pid 99 succeeds on original round 1
        await assert.rejects(
            () => setRoundModel.bindCodeSubmitToRound(domainId, tid, 20, 2, null, atMin(14)),
            (err: any) => err?.controlCode === 'exam_control_original_problem_locked',
        );
        const bound = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 20, 99, null, atMin(14));
        assert.ok(bound);
        assert.equal(String(bound.roundId), String(rAfterAppend._id));
        await collections.record.insertOne({
            _id: new ObjectId(),
            domainId,
            contest: tid,
            setRoundId: bound.roundId,
            pid: 99,
            uid: 20,
            status: STATUS.STATUS_ACCEPTED,
            score: 100,
            judgeAt: atMin(15),
            setAcceptedAt: bound.acceptedAt,
            code: 'int main(){}',
            lang: 'cc.cc17o2',
        });

        // 5) Supplement hand-in closes ONLY supplementPids; roundNo, closedAt, closeReason stay untouched
        await setRoundModel.handInRound(rAfterAppend, contestDoc.setConfig.settings, atMin(16), T_END, {
            closeReason: 'student_hand_in',
        });
        const rAfterHandIn = (await setRoundModel.listRounds(domainId, tid, 'u:20'))[0];
        assert.equal(rAfterHandIn.roundNo, 1);
        assert.equal(rAfterHandIn.state, 'closed');
        assert.equal(rAfterHandIn.closeReason, 'student_hand_in');
        assert.equal(rAfterHandIn.closedAt!.getTime(), originalClosedAt.getTime());
        assert.equal(rAfterHandIn.supplementPids, undefined);

        // Score projection reflects 40 (orig pid 1) + 5 (supp pid 98) + 5 (supp pid 99) = 50 / 110
        const projection = await setRoundModel.projectParticipantStatus(domainId, tid, 20, null, rAfterHandIn._id, atMin(17));
        assert.equal(projection.score, 50);
        assert.equal(projection.maxPoints, 110);
        assert.equal(projection.setRoundNo, 1);

        // Further writes to pid 98 or 99 are now closed
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 20, roundId: rAfterHandIn._id, kind: 'single', operationId: 'op-after-supp-close',
                items: [{ pid: 98, baseVersion: 1, body: { main: 'D' } }],
                round: rAfterHandIn, settings: contestDoc.setConfig.settings, now: atMin(18), finalEnd: T_END,
            }),
        );

        // 6) 2nd batch append (pid 100) ONLY opens [100] in supplementPids; batch 1 (98, 99) MUST NOT reopen!
        await appendBatch('batch-add2-2', [{ pid: 100, points: 10 }], atMin(20));
        const rAfterBatch2 = (await setRoundModel.listRounds(domainId, tid, 'u:20'))[0];
        assert.deepEqual(rAfterBatch2.supplementPids, [100]);
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 20, roundId: rAfterBatch2._id, kind: 'single', operationId: 'op-batch1-reopen-attempt',
                items: [{ pid: 98, baseVersion: 1, body: { main: 'D' } }],
                round: rAfterBatch2, settings: contestDoc.setConfig.settings, now: atMin(21), finalEnd: T_END,
            }),
            (err: any) => err?.controlCode === 'exam_control_original_problem_locked',
        );

        // 7) Opening round 2 (retake) includes ALL appended problems and clears round 1's pending supplementPids so old batches never reopen
        const r2 = await openRound(20, atMin(22));
        assert.equal(r2.roundNo, 2);
        assert.deepEqual(r2.paperPids, [1, 2, 98, 99, 100]);
        const roundsNow = await setRoundModel.listRounds(domainId, tid, 'u:20');
        assert.equal(roundsNow[0].supplementPids, undefined, 'opening round 2 must clear pending supplementPids on round 1');
    });

    it('A67: blocks forced hand-in and unreopened timed-out rounds from entering supplement mode or writing', async () => {
        contestDoc.setConfig.settings = makeSettings({
            personalLimit: { hours: 0.2, requireFullWindow: false }, // 12 min personal limit
        });

        // Student 30: admin force-handed in
        const rForced = await openRound(30, atMin(1));
        await setRoundModel.handInRound(rForced, contestDoc.setConfig.settings, atMin(5), T_END, {
            closeReason: 'admin_force_hand_in',
            bypassControlChecks: true,
        });

        // Student 31: natural timeout at 13 min (started at 1 min + 12 min = 13 min)
        await openRound(31, atMin(1));
        await setRoundModel.settleParticipantRounds(domainId, tid, 31, null, atMin(14));

        // Student 32: legacy closed round (closeReason absent -> legacy_unknown) closed before personal deadline (22 min > 15 min)
        const rLegacyClosed = await openRound(32, atMin(10));
        await collections['contest.rounds'].updateOne(
            { _id: rLegacyClosed._id },
            { $set: { state: 'closed', closedAt: atMin(11) }, $unset: { closeReason: '' } },
        );

        // Append pid 98 at 15 min (while T_END is 60 min)
        await appendBatch('batch-a67-1', [{ pid: 98, points: 10 }], atMin(15));

        const legacyRounds = await setRoundModel.listRounds(domainId, tid, 'u:32');
        assert.deepEqual(legacyRounds[0].paperPids, [1, 2], 'CORE-06(b): legacy_unknown closed round must NOT have paperPids inflated');
        assert.deepEqual(legacyRounds[0].skippedAppendBatchIds, ['batch-a67-1']);
        assert.equal(legacyRounds[0].supplementPids, undefined, 'legacy_unknown closed round before deadline must NEVER get supplementPids');

        const forcedRounds = await setRoundModel.listRounds(domainId, tid, 'u:30');
        assert.equal(forcedRounds[0].closeReason, 'admin_force_hand_in');
        assert.deepEqual(forcedRounds[0].paperPids, [1, 2]);
        assert.equal(forcedRounds[0].supplementPids, undefined);

        const forcedStatus = studentStateLib.buildStudentExamControlStatus({
            tdoc: contestDoc as any,
            uid: 30,
            now: atMin(16),
            control: await examControlModel.getParticipantControl(domainId, tid, 30),
            rounds: forcedRounds,
            statusUrl: `/paper/${tid.toHexString()}/round/control-status`,
        });
        assert.equal(forcedStatus.entryStage, 'finished');
        assert.deepEqual(forcedStatus.supplementPids, []);
        assert.equal(forcedStatus.canWrite, false);
        assert.equal(forcedStatus.paperVersion, null);

        // CORE-06(b): Timed-out student keeps original paperPids [1, 2] (not inflated), records skippedAppendBatchIds, NO supplementPids, NO write allowed!
        const timedOutRounds = await setRoundModel.listRounds(domainId, tid, 'u:31');
        assert.equal(timedOutRounds[0].closeReason, 'timeout');
        assert.deepEqual(timedOutRounds[0].paperPids, [1, 2]);
        assert.deepEqual(timedOutRounds[0].skippedAppendBatchIds, ['batch-a67-1']);
        assert.equal(timedOutRounds[0].supplementPids, undefined, 'unreopened timed-out round must NEVER get supplementPids');

        const timedOutStatus = studentStateLib.buildStudentExamControlStatus({
            tdoc: contestDoc as any,
            uid: 31,
            now: atMin(16),
            control: await examControlModel.getParticipantControl(domainId, tid, 31),
            rounds: timedOutRounds,
            statusUrl: `/paper/${tid.toHexString()}/round/control-status`,
        });
        assert.equal(timedOutStatus.entryStage, 'finished');
        assert.deepEqual(timedOutStatus.supplementPids, []);
        assert.equal(timedOutStatus.canWrite, false);

        // Even if a crafted timed-out round had supplementPids and an extended deadline, save & bind MUST reject!
        await collections['contest.rounds'].updateOne(
            { _id: timedOutRounds[0]._id },
            { $set: { supplementPids: [98], effectiveDeadlineAt: atMin(40) } },
        );
        const craftedTimedOut = (await setRoundModel.listRounds(domainId, tid, 'u:31'))[0];
        const { isRoundActiveAt } = require('../src/lib/set-result-visibility') as typeof import('../src/lib/set-result-visibility');
        assert.equal(isRoundActiveAt(contestDoc.setConfig.settings, T_END, craftedTimedOut, atMin(16)), false, 'isRoundActiveAt must reject timeout supplement');
        assert.equal(isRoundActiveAt(contestDoc.setConfig.settings, T_END, { ...craftedTimedOut, closeReason: undefined }, atMin(16)), false, 'isRoundActiveAt must reject legacy_unknown supplement');
        assert.equal(isRoundActiveAt(contestDoc.setConfig.settings, T_END, { ...craftedTimedOut, closeReason: 'student_hand_in', legacy: { scoreLocked: true } as any }, atMin(16)), false, 'isRoundActiveAt must reject scoreLocked supplement');
        assert.equal(isRoundActiveAt(contestDoc.setConfig.settings, T_END, { ...craftedTimedOut, closeReason: 'student_hand_in' }, atMin(16)), true, 'isRoundActiveAt must accept active student_hand_in supplement');
        const craftedStatus = studentStateLib.buildStudentExamControlStatus({
            tdoc: contestDoc as any,
            uid: 31,
            now: atMin(16),
            control: await examControlModel.getParticipantControl(domainId, tid, 31),
            rounds: [craftedTimedOut],
            statusUrl: `/paper/${tid.toHexString()}/round/control-status`,
        });
        assert.equal(craftedStatus.entryStage, 'finished');
        assert.deepEqual(craftedStatus.supplementPids, []);
        assert.equal(craftedStatus.canWrite, false);
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 31, roundId: craftedTimedOut._id, kind: 'single', operationId: 'op-timeout-crafted',
                items: [{ pid: 98, baseVersion: 0, body: { main: 'C' } }],
                round: craftedTimedOut, settings: contestDoc.setConfig.settings, now: atMin(16), finalEnd: T_END,
            }),
        );
        await assert.rejects(
            () => setRoundModel.bindCodeSubmitToRound(domainId, tid, 31, 98, null, atMin(16)),
        );
    });

    it('X20: maintains end-to-end consistency across student state, workspace, paperVersion, scoring-round vs latest-round exports, recalc, and legacy draw.quotas paper export', async () => {
        // Student 40: Round 1 scored 100/100 (40 on pid 1 + 60 on pid 2), voluntarily handed in;
        // then opened Round 2 (scored 40 on pid 1), handed in; THEN teacher appends 10-pt pid 98 ->
        // Round 1 stays 100 max (scoring round!), Round 2 becomes 110 max with supplementPids=[98]
        const s40r1 = await openRound(40, atMin(1));
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 40, roundId: s40r1._id, kind: 'single', operationId: 's40-r1-1',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            round: s40r1, settings: contestDoc.setConfig.settings, now: atMin(2), finalEnd: T_END,
        });
        const b40 = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 40, 2, null, atMin(3));
        await collections.record.insertOne({
            _id: new ObjectId(), domainId, contest: tid, setRoundId: b40!.roundId,
            pid: 2, uid: 40, status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: atMin(4), setAcceptedAt: b40!.acceptedAt,
            code: 'int main(){return 0;}', lang: 'cc.cc17o2',
        });
        await setRoundModel.handInRound(s40r1, contestDoc.setConfig.settings, atMin(5), T_END, { closeReason: 'student_hand_in' });

        const s40r2 = await openRound(40, atMin(6));
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 40, roundId: s40r2._id, kind: 'single', operationId: 's40-r2-1',
            items: [{ pid: 1, baseVersion: 0, body: { main: 'A' } }],
            round: s40r2, settings: contestDoc.setConfig.settings, now: atMin(7), finalEnd: T_END,
        });
        await setRoundModel.handInRound(s40r2, contestDoc.setConfig.settings, atMin(8), T_END, { closeReason: 'student_hand_in' });

        // Student 41: extended open round (personalLimit 10 min -> base 12 min, extended to 45 min)
        const s41r1 = await openRound(41, atMin(2));
        await collections['contest.rounds'].updateOne(
            { _id: s41r1._id },
            { $set: { effectiveDeadlineAt: atMin(45) } },
        );

        // Append 10-pt fixed objective pid 98 at 10 min
        await appendBatch('batch-x20-1', [{ pid: 98, points: 10 }], atMin(10));

        // 1) Student 40 state + workspace during supplement mode:
        //    - examControl.paperVersion is integer 1 (compatible with ExamControlPoller)
        //    - examControl.entryStage is 'supplement_answering'
        //    - officialRound carries supplementPids=[98] & paperVersion
        //    - buildSetWorkspace sets phase='answering', action.canSubmit=true, action.canFinalize=true!
        //    - officialResult picks Round 1 (100/100) because highest_score!
        const state40 = await studentStateLib.loadSetStudentState(contestDoc as any, 40, null, atMin(12));
        assert.equal(state40.examControl.paperVersion, 1);
        assert.equal(state40.examControl.entryStage, 'supplement_answering');
        assert.deepEqual(state40.examControl.supplementPids, [98]);
        assert.equal(state40.examControl.canWrite, true);
        assert.deepEqual(state40.officialRound?.supplementPids, [98]);
        assert.ok(typeof state40.officialRound?.paperVersion === 'string' && state40.officialRound.paperVersion.length > 0);

        const ws40 = workspaceLib.buildSetWorkspace({
            kind: 'paper',
            tdoc: contestDoc as any,
            tsdoc: { attend: 1 },
            now: atMin(12),
            mode: 'browser',
            problems: [
                { pid: 1, title: '原单选题 1', kind: 'single', score: 40 },
                { pid: 2, title: '原编程题 2', kind: 'programming', score: 60, judged: true },
                { pid: 98, title: '考中追加单选 98', kind: 'single', score: 10 },
            ],
            ...studentStateLib.setWorkspaceState(state40),
            paperFacts: null,
            canAttend: false,
            canUnrank: false,
            canShowScoreboard: false,
            postContestPracticeOpen: false,
            postContestViewClosed: false,
            virtualAvailable: false,
            canClarify: false,
            team: null,
            announcements: [],
            clarifications: [],
            student: { name: 's40', studentId: '40' },
            urls: {
                back: '/paper', manage: null, overview: `/paper/${tid.toHexString()}`,
                problem: null, submit: null, pretest: null, submitCode: `/paper/${tid.toHexString()}/submit-code/__PID__`,
                recordDetail: '/record/__RID__', records: '/record', ranking: null, clarify: null, print: null,
                start: `/paper/${tid.toHexString()}/round/start`, attend: null,
                draftList: `/paper/${tid.toHexString()}/round/answers`,
                saveAnswers: `/paper/${tid.toHexString()}/round/save`,
                draftUpsert: null, submitKind: null, lockKind: null,
                finalize: `/paper/${tid.toHexString()}/round/hand-in`,
                virtual: null, practice: null, teamProblem: null,
            },
        });
        assert.equal(ws40.phase, 'answering');
        assert.equal(ws40.action.canSubmit, true);
        assert.equal(ws40.action.canFinalize, true, 'supplement mode MUST allow hand-in of supplemented problems');
        assert.deepEqual(ws40.officialRound?.supplementPids, [98]);

        // Supplement pid 98 on Round 2 (+10 pts -> Round 2 becomes 50/110, still below Round 1's 100/100)
        const s40r2Live = (await setRoundModel.listRounds(domainId, tid, 'u:40'))[1];
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 40, roundId: s40r2Live._id, kind: 'single', operationId: 's40-r2-98',
            items: [{ pid: 98, baseVersion: 0, body: { main: 'C' } }],
            round: s40r2Live, settings: contestDoc.setConfig.settings, now: atMin(13), finalEnd: T_END,
        });
        await setRoundModel.handInRound(s40r2Live, contestDoc.setConfig.settings, atMin(14), T_END, { closeReason: 'student_hand_in' });
        await setRoundModel.projectParticipantStatus(domainId, tid, 40, null, s40r2Live._id, atMin(15));

        // 2) Student export: 'scored' picks Round 1 (100 max, 2 problems), 'latest' picks Round 2 (110 max, 3 problems)!
        const studentsList = [{ uid: 40, uname: 's40' }, { uid: 41, uname: 's41' }] as any[];
        const exportedScored = await studentExportLib.configuredStudentExports(
            contestDoc as any, contestDoc.setConfig, studentsList, { kind: 'grades', round: 'scored' } as any, atMin(20),
        );
        const exportedLatest = await studentExportLib.configuredStudentExports(
            contestDoc as any, contestDoc.setConfig, studentsList, { kind: 'grades', round: 'latest' } as any, atMin(20),
        );
        assert.equal(exportedScored[0].roundNo, 1);
        assert.equal(exportedScored[0].total, 100);
        assert.equal(exportedScored[0].maxScore, 100);
        assert.deepEqual(exportedScored[0].problems.map((p) => p.pid), [1, 2]);

        assert.equal(exportedLatest[0].roundNo, 2);
        assert.equal(exportedLatest[0].total, 50);
        assert.equal(exportedLatest[0].maxScore, 110);
        assert.deepEqual(exportedLatest[0].problems.map((p) => p.pid), [1, 2, 98]);

        // Extended open round for Student 41 stays 'open' in export at min 20 (even if personalLimit was 10 min)
        contestDoc.setConfig.settings = makeSettings({ personalLimit: { hours: 10 / 60, requireFullWindow: false } });
        const exportedExtended = await studentExportLib.configuredStudentExports(
            contestDoc as any, contestDoc.setConfig, [{ uid: 41, uname: 's41' }] as any[], { kind: 'grades', round: 'latest' } as any, atMin(20),
        );
        assert.equal(exportedExtended[0].state, 'open', 'exportRounds MUST respect roundEffectiveEnd extension');

        // 3) recalcSetScores keeps Round 1 = 100/100 (chosen!) and Round 2 = 50/110
        await recalcLib.recalcSetScores({
            domainId,
            tid,
            changedPids: [98],
            score: contestDoc.score,
            points: contestDoc.setPoints,
            codePids: new Set([2, 99]),
            collections: {
                contests: collections.document as any,
                statuses: collections['document.status'] as any,
                rounds: collections['contest.rounds'] as any,
                answers: collections['contest.answers'] as any,
                records: collections.record as any,
            },
            logger: { info() {}, error() {} },
        });
        const status40 = await collections['document.status'].findOne({ domainId, docId: tid, uid: 40 });
        assert.equal(status40!.score, 100);
        assert.equal(status40!.maxPoints, 100);
        assert.equal(status40!.setRoundNo, 1);

        // 4) Legacy draw.quotas paper export with mid-exam appended fixed programming problem (pid 99)
        const quotaTid = new ObjectId('65f000000000000000000202');
        const quotaDoc: Doc = {
            _id: new ObjectId(),
            domainId,
            docType: 30,
            docId: quotaTid,
            title: '旧配额抽题 + 考中追加固定编程题',
            rule: 'exam',
            pids: [1, 3, 99],
            score: { 1: 50, 3: 50, 99: 10 },
            setPoints: {
                1: { points: 50, rawMax: 100 },
                3: { points: 50, rawMax: 100 },
                99: { points: 10, rawMax: 100 },
            },
            midExamAppendCount: 1,
            setConfig: {
                schemaVersion: 1,
                purpose: 'exam',
                publication: 'published',
                revision: 2,
                settings: makeSettings({
                    draw: {
                        enabled: true,
                        quotas: { single: 1 },
                        redrawEachRound: true,
                        allowRepeatAcrossRounds: true,
                    },
                }),
            },
        };
        await collections['contest.midExamAppendBatches'].insertOne({
            _id: new ObjectId(),
            domainId,
            tid: quotaTid,
            batchId: 'quota-batch-1',
            order: 1,
            pids: [99],
            pointsByPid: { 99: 10 },
            addedBy: 1,
            addedAt: atMin(10),
            paperVersion: 'quota-v1',
            targetContestRevision: 2,
            state: 'completed',
        });

        const sampleExport = await paperExportLib.buildTeachPaperExport(domainId, 'exam', quotaDoc, false, {
            scope: 'sample',
            sampleSeed: 42,
        });
        const samplePids = sampleExport.sections.flatMap((section) => section.items.map((item) => item.pid));
        assert.equal(samplePids.length, 2, 'sample export MUST include 1 drawn single + 1 appended fixed programming');
        assert.ok(samplePids.includes(99), 'sample export MUST include appended fixed programming pid 99');

        const poolExport = await paperExportLib.buildTeachPaperExport(domainId, 'exam', quotaDoc, false, {
            scope: 'pool',
        });
        const progSection = poolExport.sections.find((s) => s.kind === 'programming');
        assert.ok(progSection, 'pool export MUST include appended fixed programming section');
        assert.match(progSection!.drawNote ?? '', /每人必答 1 道/);
        assert.deepEqual(progSection!.items.map((i) => i.pid), [99]);
    });

    it('Q30 / X20: enforces pause & stale controlVersion during supplement, supports manual subjective grade & late code writeback, scoreboard parity, scoreLocked preservation, and practice open gate', async () => {
        // Student 50: voluntary hand-in round 1 -> appended subjective pid 101 (5 pts) + coding pid 99 (5 pts)
        const r50 = await openRound(50, atMin(2));
        await setRoundModel.handInRound(r50, contestDoc.setConfig.settings, atMin(5), T_END, { closeReason: 'student_hand_in' });

        // Student 51: legacy scoreLocked round -> MUST be completely untouched by append & recalc
        const lockedRoundId = new ObjectId();
        await collections['contest.rounds'].insertOne({
            _id: lockedRoundId,
            domainId,
            tid,
            participantKey: 'u:51',
            roundNo: 1,
            state: 'closed',
            startedAt: atMin(1),
            closedAt: atMin(4),
            closeReason: 'student_hand_in',
            paperPids: [1, 2],
            total: 88,
            maxPoints: 100,
            passed: true,
            accept: 1,
            penaltySeconds: 0,
            detail: { 1: { pid: 1, score: 40, status: STATUS.STATUS_ACCEPTED }, 2: { pid: 2, score: 48, status: STATUS.STATUS_WRONG_ANSWER } },
            legacy: { scoreLocked: true, sourceRule: 'exam' },
        });
        await collections['document.status'].insertOne({
            domainId, docType: 30, docId: tid, uid: 51, attend: 1, setRoundId: lockedRoundId, score: 88, maxPoints: 100,
        });

        await appendBatch('batch-q30-1', [{ pid: 99, points: 5 }, { pid: 101, points: 5 }], atMin(10));
        const r50Supp = (await setRoundModel.listRounds(domainId, tid, 'u:50'))[0];
        assert.deepEqual(r50Supp.supplementPids, [99, 101]);

        // Legacy scoreLocked round untouched!
        const r51After = (await setRoundModel.listRounds(domainId, tid, 'u:51'))[0];
        assert.deepEqual(r51After.paperPids, [1, 2]);
        assert.equal(r51After.total, 88);
        assert.equal(r51After.supplementPids, undefined);

        // Pause blocks supplement save, code bind, and supplement hand-in!
        controlByUid.set(50, {
            firstEnteredAt: atMin(1),
            paused: true,
            pausedAt: atMin(11),
            pausedBy: 1,
            controlVersion: 3,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null },
            vigilSync: null,
            roundFeedbackFacts: {},
        });
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 50, roundId: r50Supp._id, kind: 'subjective', operationId: 'op-paused-subj',
                items: [{ pid: 101, baseVersion: 0, body: { main: '说明文字' } }],
                round: r50Supp, settings: contestDoc.setConfig.settings, now: atMin(12), finalEnd: T_END,
                expectedControlVersion: 3,
            }),
            (err: any) => err?.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            () => setRoundModel.bindCodeSubmitToRound(domainId, tid, 50, 99, null, atMin(12), undefined, { expectedControlVersion: 3 }),
            (err: any) => err?.controlCode === 'exam_control_paused',
        );
        await assert.rejects(
            () => setRoundModel.handInRound(r50Supp, contestDoc.setConfig.settings, atMin(12), T_END, {
                closeReason: 'student_hand_in', expectedControlVersion: 3,
            }),
            (err: any) => err?.controlCode === 'exam_control_paused',
        );

        // Unpause with controlVersion=4: stale version 3 rejected, current version 4 succeeds
        controlByUid.set(50, { ...controlByUid.get(50)!, paused: false, pausedAt: null, controlVersion: 4 });
        await assert.rejects(
            () => setRoundModel.saveOfficialKind({
                domainId, tid, uid: 50, roundId: r50Supp._id, kind: 'subjective', operationId: 'op-stale-subj',
                items: [{ pid: 101, baseVersion: 0, body: { main: '说明文字' } }],
                round: r50Supp, settings: contestDoc.setConfig.settings, now: atMin(13), finalEnd: T_END,
                expectedControlVersion: 3,
            }),
            (err: any) => err?.controlCode === 'exam_control_stale_version',
        );

        // Save supplemented subjective answer + submit supplemented code (initially waiting -> late judge after supplement hand-in)
        await setRoundModel.saveOfficialKind({
            domainId, tid, uid: 50, roundId: r50Supp._id, kind: 'subjective', operationId: 'op-ok-subj',
            items: [{ pid: 101, baseVersion: 0, body: { main: '完整论述' } }],
            round: r50Supp, settings: contestDoc.setConfig.settings, now: atMin(14), finalEnd: T_END,
            expectedControlVersion: 4,
        });
        const boundCode = await setRoundModel.bindCodeSubmitToRound(domainId, tid, 50, 99, null, atMin(14), undefined, { expectedControlVersion: 4 });
        const lateCodeRid = new ObjectId();
        await collections.record.insertOne({
            _id: lateCodeRid, domainId, contest: tid, setRoundId: boundCode!.roundId,
            pid: 99, uid: 50, status: STATUS.STATUS_WAITING, score: 0, judgeAt: null, setAcceptedAt: boundCode!.acceptedAt,
            code: 'int main(){}', lang: 'cc.cc17o2',
        });

        // Student hands in supplement while code is still judging and subjective is awaiting manual grade
        await setRoundModel.handInRound(r50Supp, contestDoc.setConfig.settings, atMin(15), T_END, {
            closeReason: 'student_hand_in', expectedControlVersion: 4,
        });

        // Late code judge completes AND teacher applies manual subjective grade (80/100 raw -> 4/5 pts)
        await collections.record.updateOne(
            { _id: lateCodeRid },
            { $set: { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: atMin(18) } },
        );
        const subjAns = (await setRoundModel.getOfficialAnswers(domainId, r50Supp)).find((a) => a.pid === 101)!;
        const graded = await setRoundModel.applyManualAnswerGrade(
            domainId, tid, r50Supp._id, 101, new ObjectId(subjAns.rid!), subjAns.version, 80, STATUS.STATUS_ACCEPTED,
        );
        assert.equal(graded, true);

        const proj50 = await setRoundModel.projectParticipantStatus(domainId, tid, 50, null, r50Supp._id, atMin(19));
        assert.equal(proj50.score, 9, '5 (late code 99) + 4 (manual subjective 101) = 9');
        assert.equal(proj50.maxPoints, 110);

        // Scoreboard projection agrees 100% for both supplemented student 50 and scoreLocked student 51
        const board = await setRoundModel.readSetScoreboardParticipants(contestDoc as any, ['u:50', 'u:51']);
        assert.equal(board.get('u:50')!.score, 9);
        assert.equal(board.get('u:50')!.maxPoints, 110);
        assert.equal(board.get('u:51')!.score, 88);
        assert.equal(board.get('u:51')!.maxPoints, 100);

        // Teach workbench problemStatsFor counts appended pid 99 & 101 accurately
        const pStats = workbenchLib.problemStatsFor(contestDoc.pids, [
            { submitted: true, attempted: new Set([99, 101]), accepted: new Set([99, 101]) },
            { submitted: true, attempted: new Set([1, 2]), accepted: new Set([1]) },
        ]);
        const stat99 = pStats.find((s) => s.docId === 99);
        assert.deepEqual(stat99, { docId: 99, accepted: 1, attempted: 1 });

        // Q4 / Q5 / Q16 / Q34: set-practice blocked while afterDeadlineOpen === false, opens with exact scoring round paper once true
        contestDoc.setConfig.settings = makeSettings({
            late: { enabled: false, practice: true },
        });
        const mockActor = {
            domain: { _id: domainId },
            user: {
                _id: 50,
                hasPriv: () => true,
                hasPerm: () => true,
            },
            session: {},
        } as any;
        (global as any).Hydro = (global as any).Hydro ?? { model: {} };
        afterDeadlineOpen = false;
        let deniedReason = '';
        const blockedPractice = await practiceLib.practicePaperFor(mockActor, contestDoc as any, atMin(65), (r) => { deniedReason = r; });
        assert.equal(blockedPractice, null);
        assert.equal(deniedReason, 'before_unlock');

        afterDeadlineOpen = true;
        const openPractice = await practiceLib.practicePaperFor(mockActor, contestDoc as any, atMin(65));
        assert.ok(openPractice);
        assert.deepEqual(openPractice!.pids, [1, 2, 99, 101]);
    });

    it('CORE-06(b): timed-out closed round is skipped during mid-exam append and synced on demand once reopened via reopen_timeout_round', async () => {
        contestDoc.setConfig.settings = makeSettings({
            personalLimit: { hours: 0.2, requireFullWindow: false }, // 12 min personal limit
        });

        // Student 61 starts at 1m, times out at 13m
        await openRound(61, atMin(1));
        await setRoundModel.settleParticipantRounds(domainId, tid, 61, null, atMin(14));

        // Append pid 98 (10 pts) at 15m: timed-out student 61 must NOT get pid 98 in paperPids, instead skippedAppendBatchIds=['batch-core06-reopen']
        await appendBatch('batch-core06-reopen', [{ pid: 98, points: 10 }], atMin(15));
        const beforeReopen = (await setRoundModel.listRounds(domainId, tid, 'u:61'))[0];
        assert.deepEqual(beforeReopen.paperPids, [1, 2]);
        assert.deepEqual(beforeReopen.skippedAppendBatchIds, ['batch-core06-reopen']);
        assert.equal(beforeReopen.supplementPids, undefined);

        // Once reopened to open state (with extended deadline), settleParticipant / syncMidExamBatchesForParticipantInside syncs the skipped batch!
        await collections['contest.rounds'].updateOne(
            { _id: beforeReopen._id },
            {
                $set: { state: 'open', closedAt: null, effectiveDeadlineAt: atMin(36), openSlot: 'u:61' },
                $unset: { closeReason: '' },
            },
        );
        await setRoundModel.settleParticipantRounds(domainId, tid, 61, null, atMin(16));
        const afterReopen = (await setRoundModel.listRounds(domainId, tid, 'u:61'))[0];
        assert.equal(afterReopen.state, 'open');
        assert.deepEqual(afterReopen.paperPids, [1, 2, 98], 'reopened timed-out round must sync previously skipped mid-exam batch');
        assert.ok(afterReopen.appliedBatchIds?.includes('batch-core06-reopen'));
        assert.equal(afterReopen.skippedAppendBatchIds, undefined);
        assert.equal(afterReopen.supplementPids, undefined);
    });
});
