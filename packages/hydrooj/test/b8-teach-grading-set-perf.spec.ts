import { createRequire, type Module as NodeModule } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDraftConfig, PRIV, STATUS, type OfficialAnswer } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { NotFoundError, ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { antiAiMarkerClientView, assertStoredAntiAiMarkers, canonicalAntiAiMarkers } from '../src/lib/anti-ai-marker';
import {
    withStudentDirectory,
    type StudentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectorySchool,
    type StudentDirectoryStudent,
} from '../src/service/student-directory';
import type { RoundDoc } from '../src/model/set-round';

const hydroGlobal = global as unknown as {
    Hydro?: { model?: Record<string, unknown>; module?: Record<string, unknown>; ui?: Record<string, unknown> };
};
hydroGlobal.Hydro ||= {};
hydroGlobal.Hydro.model ||= {};
hydroGlobal.Hydro.module ||= { hash: {} };
hydroGlobal.Hydro.ui ||= {};

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
    _cache: Record<string, NodeModule | undefined>;
};

function loadIsolated<T>(
    relativePath: string,
    intercept: (request: string, parent: NodeModule | undefined) => unknown,
): T {
    const resolved = requireFromTest.resolve(relativePath);
    const previousCache = Module._cache[resolved];
    const previousReqCache = requireFromTest.cache[resolved];
    delete Module._cache[resolved];
    delete requireFromTest.cache[resolved];
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
        const replacement = intercept(request, parent);
        if (replacement !== undefined) return replacement;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return requireFromTest(resolved) as T;
    } finally {
        Module._load = originalLoad;
        if (previousCache) Module._cache[resolved] = previousCache;
        else delete Module._cache[resolved];
        if (previousReqCache) requireFromTest.cache[resolved] = previousReqCache;
        else delete requireFromTest.cache[resolved];
    }
}

describe('PERF-119: anti-ai-marker O(1) grapheme boundary validation', () => {
    function referenceBoundaries(source: string): Set<number> {
        const boundaries = new Set<number>([0, source.length]);
        const seg = new Intl.Segmenter('und', { granularity: 'grapheme' });
        for (const item of seg.segment(source)) boundaries.add(item.index);
        return boundaries;
    }

    it('matches full Intl.Segmenter boundary set at every UTF-16 offset across tricky scripts and emoji', () => {
        const samples = [
            '',
            'ASCII plain text',
            '中文题面描述',
            'e\u0301 and a\u0300\u0323',
            'surrogate 😀 and 𝄞 music',
            'family 👨‍👩‍👧‍👦 and dev 👩‍💻',
            'flags 🇨🇳🇺🇸 and skin 👍🏽',
            'line1\r\nline2\n',
            'lone \uD800 surrogate \uDC00 end',
        ];
        for (const sample of samples) {
            const expected = referenceBoundaries(sample);
            const problem = { content: sample };
            for (let offset = 0; offset <= sample.length; offset += 1) {
                const input = {
                    schemaVersion: 1 as const,
                    markers: [{
                        id: 'marker_0001',
                        anchor: { path: 'content', offset, affinity: 'after' as const },
                        injectionText: 'hint',
                        revision: 0,
                    }],
                };
                if (expected.has(offset)) {
                    const stored = canonicalAntiAiMarkers(input, problem, undefined);
                    expect(assertStoredAntiAiMarkers(stored, problem).markers[0].anchor.offset).to.equal(offset);
                    expect(antiAiMarkerClientView(stored, problem).markers[0].offset).to.equal(offset);
                } else {
                    expect(() => canonicalAntiAiMarkers(input, problem, undefined), `sample=${JSON.stringify(sample)} offset=${offset}`)
                        .to.throw('grapheme boundary');
                    const forgedStored = {
                        schemaVersion: 1 as const,
                        markers: [{
                            id: 'marker_0001',
                            anchor: {
                                path: 'content',
                                offset,
                                affinity: 'after' as const,
                                before: sample.slice(Math.max(0, offset - 24), offset),
                                after: sample.slice(offset, offset + 24),
                            },
                            injectionText: 'hint',
                            revision: 1,
                        }],
                    };
                    expect(() => assertStoredAntiAiMarkers(forgedStored, problem), `stored sample=${JSON.stringify(sample)} offset=${offset}`)
                        .to.throw('grapheme boundary');
                }
            }
        }
    });

    it('validates 1,000 student views on a 32 KB statement without O(L) grapheme iteration', () => {
        const content = `${'题目描述段落 Markdown $x^2 + y^2$ '.repeat(900)}👨‍👩‍👧‍👦 e\u0301 结尾`;
        expect(content.length).to.be.greaterThan(25_000);
        const offsets = [0, 12_000, content.length];
        const stored = canonicalAntiAiMarkers(
            {
                schemaVersion: 1,
                markers: offsets.map((offset, idx) => ({
                    id: `marker_perf_${idx}`,
                    anchor: { path: 'content', offset, affinity: 'after' },
                    injectionText: `hint-${idx}`,
                    revision: 0,
                })),
            },
            { content },
            undefined,
        );
        const start = performance.now();
        for (let i = 0; i < 1000; i += 1) {
            const view = antiAiMarkerClientView(stored, { content });
            expect(view.markers.length).to.equal(3);
        }
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).to.be.lessThan(500);
    });
});

describe('PERF-125: loadSetStudentState lazy rawMax and optional journal/result skip', () => {
    it('uses lightweight getMulti by default, skips RecordModel & getList on save/reload, and lazily fetches rawMax only when needed', async () => {
        const problemMultiCalls: Array<{ domainId: string; query: unknown; projection: unknown }> = [];
        const problemGetListCalls: Array<{ domainId: string; pids: number[] }> = [];
        const recordFindCalls: unknown[] = [];

        const pids = Array.from({ length: 50 }, (_, idx) => idx + 1);
        const problemDocs = new Map<number, Record<string, unknown>>(
            pids.map((pid) => [
                pid,
                pid === 1
                    ? { docId: pid, problemKind: 'single', config: { type: 'objective', maxScore: 100, answers: { q1: ['A', 100] } } }
                    : { docId: pid, problemKind: 'programming', config: { type: 'default', maxScore: 20 } },
            ]),
        );

        let rounds: RoundDoc[] = [];
        let answers: OfficialAnswer[] = [];
        const records = [{ pid: 2, status: 1 }];

        const mod = loadIsolated<typeof import('../src/lib/set-student-state')>('../src/lib/set-student-state.ts', (request, parent) => {
            if (request === '../model/exam-control') {
                return {
                    getParticipantControl: async () => ({
                        firstEnteredAt: null,
                        paused: false,
                        pausedAt: null,
                        pausedBy: null,
                        controlVersion: 0,
                        networkWait: { waiting: false, reason: 'none', obscurePaper: false },
                        vigilSync: null,
                        roundFeedbackFacts: {},
                    }),
                    computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false }),
                    resolveContestAfterDeadlineState: async (_d: string, _tid: ObjectId, _now: Date, doc: Tdoc) => ({
                        open: false,
                        bufferEndAt: doc.endAt,
                        blockingCount: 1,
                        latestBlockingDeadline: null,
                    }),
                };
            }
            if (!parent?.filename?.endsWith('/set-student-state.ts')) return undefined;
            if (request === '../model/set-round') {
                return {
                    participantKey: (uid: number) => `u:${uid}`,
                    settleParticipantRounds: async () => rounds,
                    getOfficialAnswers: async () => answers,
                };
            }
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        getMulti(domainId: string, query: { docId: { $in: number[] } }, projection: unknown) {
                            problemMultiCalls.push({ domainId, query, projection });
                            return {
                                toArray: async () => query.docId.$in.map((pid) => problemDocs.get(pid)).filter(Boolean),
                            };
                        },
                        async getList(domainId: string, reqPids: number[]) {
                            problemGetListCalls.push({ domainId, pids: [...reqPids] });
                            return Object.fromEntries(reqPids.map((pid) => [pid, problemDocs.get(pid)]));
                        },
                    },
                };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        coll: {
                            find(filter: unknown) {
                                recordFindCalls.push(filter);
                                return {
                                    project() {
                                        return this;
                                    },
                                    toArray: async () => records,
                                };
                            },
                        },
                    },
                };
            }
            return undefined;
        });

        const config = createDraftConfig('exam');
        config.publication = 'published';
        config.settings.feedback.objective.when = 'after_release';
        config.settings.feedback.gradesReleased = false;

        const tdoc: Tdoc = {
            _id: new ObjectId(),
            domainId: 'test',
            docId: new ObjectId(),
            docType: 30,
            owner: 1,
            title: '50-problem exam',
            content: '',
            rule: 'exam',
            pids,
            duration: 0,
            attend: 1,
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            setConfig: config,
            setPoints: Object.fromEntries(pids.map((pid) => [pid, { rawMax: pid === 1 ? 100 : 20, points: 2 }])),
        } as Tdoc;

        rounds = [{
            _id: new ObjectId(),
            domainId: 'test',
            tid: tdoc.docId,
            participantKey: 'u:7',
            roundNo: 1,
            state: 'open',
            startedAt: tdoc.beginAt,
            closedAt: null,
            paperPids: pids,
            total: 40,
            passed: false,
            detail: { 1: { pid: 1, score: 2, status: 1 }, 2: { pid: 2, score: 2, status: 1 } },
        }];
        answers = [{
            pid: 1,
            body: { q1: 'A' },
            acceptedAt: new Date(),
            version: 3,
            operationId: 'op-1',
            rawScore: 100,
            status: 1,
            judgeResult: { q1: 'correct' },
        }];

        const examControlResolved = requireFromTest.resolve('../src/model/exam-control.ts');
        const prevExamControlCache = Module._cache[examControlResolved];
        const prevExamControlReqCache = requireFromTest.cache[examControlResolved];
        const examControlStubMod = {
            id: examControlResolved,
            filename: examControlResolved,
            loaded: true,
            exports: {
                getParticipantControl: async () => ({
                    firstEnteredAt: null,
                    paused: false,
                    pausedAt: null,
                    pausedBy: null,
                    controlVersion: 0,
                    networkWait: { waiting: false, reason: 'none', obscurePaper: false },
                    vigilSync: null,
                    roundFeedbackFacts: {},
                }),
                computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false }),
                resolveContestAfterDeadlineState: async (_d: string, _tid: ObjectId, _now: Date, doc: Tdoc) => ({
                    open: false,
                    bufferEndAt: doc.endAt,
                    blockingCount: 1,
                    latestBlockingDeadline: null,
                }),
            },
        } as unknown as NodeModule;
        Module._cache[examControlResolved] = examControlStubMod;
        requireFromTest.cache[examControlResolved] = examControlStubMod;
        try {
            // 1) Save/reload mode: skips RecordModel scan and ProblemModel.getList completely.
            const saveState = await mod.loadSetStudentState(tdoc, 7, null, new Date(), { includeJournalAndResult: false });
            expect(problemMultiCalls.length).to.equal(1);
            expect(problemMultiCalls[0].projection).to.deep.equal(['docId', 'problemKind', 'config']);
            expect(problemGetListCalls.length).to.equal(0);
            expect(recordFindCalls.length).to.equal(0);
            expect(mod.setAnswerResponse(saveState)).to.deep.equal({
                roundId: rounds[0]._id.toHexString(),
                roundNo: 1,
                closedAt: null,
                drafts: [{ pid: 1, answers: { q1: 'A' }, submittedAnswers: { q1: 'A' }, version: 3 }],
            });

            // 2) Workspace mode with setPoints & released grades: still skips ProblemModel.getList!
            tdoc.setConfig.settings.feedback.gradesReleased = true;
            problemMultiCalls.length = 0;
            problemGetListCalls.length = 0;
            recordFindCalls.length = 0;
            const workspaceWithPoints = await mod.loadSetStudentState(tdoc, 7);
            expect(problemMultiCalls.length).to.equal(1);
            expect(problemGetListCalls.length).to.equal(0);
            expect(recordFindCalls.length).to.equal(1);
            expect(workspaceWithPoints.officialResult).to.deep.equal({ score: 40, maxPoints: 100, accepted: 0, showScore: true });

            // 3) Workspace mode WITHOUT setPoints & without round.maxPoints: lazily calls ProblemModel.getList.
            delete tdoc.setPoints;
            problemMultiCalls.length = 0;
            problemGetListCalls.length = 0;
            const workspaceWithoutPoints = await mod.loadSetStudentState(tdoc, 7);
            expect(problemMultiCalls.length).to.equal(1);
            expect(problemGetListCalls.length).to.equal(1);
            expect(problemGetListCalls[0].pids).to.deep.equal(pids);
            expect(workspaceWithoutPoints.officialResult.maxPoints).to.equal(100 + 49 * 20);
        } finally {
            if (prevExamControlCache) Module._cache[examControlResolved] = prevExamControlCache;
            else delete Module._cache[examControlResolved];
            if (prevExamControlReqCache) requireFromTest.cache[examControlResolved] = prevExamControlReqCache;
            else delete requireFromTest.cache[examControlResolved];
        }
    });

    it('passes includeJournalAndResult: false from SetRoundSaveHandler and SetRoundAnswersHandler', async () => {
        const seenOptions: unknown[] = [];
        const tid = new ObjectId();
        const roundId = new ObjectId();
        const round = { _id: roundId, roundNo: 1, state: 'open', startedAt: new Date(), paperPids: [1], closedAt: null };
        const tdoc = {
            domainId: 'test',
            docId: tid,
            rule: 'exam',
            pids: [1],
            beginAt: new Date(Date.now() - 1000),
            endAt: new Date(Date.now() + 60_000),
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        };

        class FakeHandler {
            domain = { _id: 'test' };
            user = { _id: 7 };
            request: Record<string, unknown> = {};
            response: Record<string, unknown> = {};
            checkPriv() {}
            resolveErrorTransport(error: Error) {
                return { error: { message: error.message } };
            }
        }

        const mod = loadIsolated<typeof import('../src/handler/set-answer')>('../src/handler/set-answer.ts', (request, parent) => {
            if (request === '../model/exam-control') {
                return {
                    resolveContestAfterDeadlineState: async () => ({
                        open: false,
                        bufferEndAt: tdoc.endAt,
                        blockingCount: 1,
                        latestBlockingDeadline: null,
                    }),
                    hasActiveExtendedRoundForUser: async () => false,
                };
            }
            if (!parent?.filename?.endsWith('/handler/set-answer.ts')) return undefined;
            if (request === '../service/server') return { Handler: FakeHandler };
            if (request === '../model/contest') {
                return {
                    get: async () => tdoc,
                    persistSetParticipantStatus: async () => undefined,
                };
            }
            if (request === '../lib/set-participation-access') return { assertSetParticipation: async () => ({ hasClient: false }) };
            if (request === '../model/contest-participation') {
                return { getParticipationMode: () => 'individual', isTeamBatchFinalizationPending: () => false };
            }
            if (request === '../model/contest-team') return { getTeamByMember: async () => null };
            if (request === '../model/problem') return { __esModule: true, default: { getList: async () => ({}) } };
            if (request === '../lib/vigil-integration-attendance') return { confirmVigilContestAttendance: async () => undefined };
            if (request === '../model/set-round') {
                return {
                    participantKey: (uid: number) => `u:${uid}`,
                    readParticipantRound: async () => round,
                    saveOfficialKind: async () => ({ changed: [1], unchanged: [], versions: { 1: 2 } }),
                    wasOfficialSaveAccepted: async () => false,
                    projectParticipantStatus: async () => ({}),
                };
            }
            if (request === '../lib/set-student-state') {
                return {
                    parseOptionalExpectedControlVersion: () => undefined,
                    loadSetStudentState: async (_t: unknown, _u: unknown, _team: unknown, _now: unknown, opts: unknown) => {
                        seenOptions.push(opts);
                        return {
                            round,
                            answers: [{ pid: 1, answers: { q1: 'A' }, submittedAnswers: { q1: 'A' }, version: 2 }],
                            officialRound: { id: roundId.toHexString(), roundNo: 1, startedAt: round.startedAt, closedAt: null },
                        };
                    },
                    setAnswerResponse: (state: { answers: unknown }) => ({ drafts: state.answers }),
                };
            }
            return undefined;
        });

        const routes = new Map<string, new () => FakeHandler & { post?: () => Promise<void>; get?: () => Promise<void> }>();
        await mod.apply({ Route: (name, _path, Cls) => routes.set(name, Cls as never) });

        const examControlResolved = requireFromTest.resolve('../src/model/exam-control.ts');
        const prevExamControlCache = Module._cache[examControlResolved];
        const prevExamControlReqCache = requireFromTest.cache[examControlResolved];
        const examControlStubMod = {
            id: examControlResolved,
            filename: examControlResolved,
            loaded: true,
            exports: {
                resolveContestAfterDeadlineState: async () => ({
                    open: false,
                    bufferEndAt: tdoc.endAt,
                    blockingCount: 1,
                    latestBlockingDeadline: null,
                }),
                hasActiveExtendedRoundForUser: async () => false,
            },
        } as unknown as NodeModule;
        Module._cache[examControlResolved] = examControlStubMod;
        requireFromTest.cache[examControlResolved] = examControlStubMod;
        try {
            const SaveCls = routes.get('set_round_save_paper')!;
            const saveHandler = new SaveCls();
            saveHandler.request = {
                params: { tid: tid.toHexString() },
                body: { roundId: roundId.toHexString(), kind: 'single', operationId: 'op-save-1', items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 1 }] },
            };
            await saveHandler.post!();

            const AnswersCls = routes.get('set_round_answers_paper')!;
            const answersHandler = new AnswersCls();
            answersHandler.request = { params: { tid: tid.toHexString() }, body: {} };
            await answersHandler.get!();
        } finally {
            if (prevExamControlCache) Module._cache[examControlResolved] = prevExamControlCache;
            else delete Module._cache[examControlResolved];
            if (prevExamControlReqCache) requireFromTest.cache[examControlResolved] = prevExamControlReqCache;
            else delete requireFromTest.cache[examControlResolved];
        }

        expect(seenOptions).to.have.lengthOf(2);
        expect(seenOptions[0]).to.include({ includeJournalAndResult: false, latchAfterDeadline: false });
        expect(seenOptions[1]).to.include({ includeJournalAndResult: false });
    });
});

describe('PERF-127: teach-bank narrowed tree query, single-pass O(P) counting, and lazy preview', () => {
    it('narrows teachKnowledgeTree problem query to linked/pinned problems, counts in O(P), and skips mindmap on 404 preview', async () => {
        const coursesCount = 15;
        const nodesPerCourse = 100;
        const publicMaps: Array<{
            kind: 'public';
            mapId: string;
            title: string;
            rootNodeId: string;
            order: number;
            publicVisibility: 'public';
            ownerUid: null;
            nodes: Array<{ id: string; parentId: string | null; title: string; order: number; tags: string[] }>;
        }> = [];
        const leafNodeIds: ObjectId[] = [];
        const rootChildIds: ObjectId[] = [];
        const pinnedDocId = 99999;

        for (let c = 0; c < coursesCount; c += 1) {
            const mapId = new ObjectId().toHexString();
            const rootNodeId = new ObjectId().toHexString();
            const nodes: Array<{ id: string; parentId: string | null; title: string; order: number; tags: string[] }> = [];
            let parentId: string | null = null;
            for (let n = 0; n < nodesPerCourse; n += 1) {
                const nodeOid = new ObjectId();
                const id = nodeOid.toHexString();
                if (n === 0) rootChildIds.push(nodeOid);
                if (n === 3) leafNodeIds.push(nodeOid);
                nodes.push({
                    id,
                    parentId: n % 4 === 0 ? null : parentId,
                    title: `C${c}-N${n}`,
                    order: n,
                    tags: [],
                });
                parentId = id;
            }
            publicMaps.push({
                kind: 'public',
                mapId,
                title: `Course ${c}`,
                rootNodeId,
                order: c,
                publicVisibility: 'public',
                ownerUid: null,
                nodes,
            });
        }

        const teacherMapId = new ObjectId().toHexString();
        const teacherRootId = new ObjectId().toHexString();
        const teacherNodeId = new ObjectId().toHexString();
        const myMaps = [
            {
                kind: 'teacher' as const,
                mapId: teacherMapId,
                domainId: 'domain',
                ownerUid: 42,
                title: 'Teacher Map',
                rootNodeId: teacherRootId,
                order: 0,
                sourcePublicMapId: null,
                sourcePublicMapSyncedAt: null,
                rootProblemDocIds: [] as number[],
                nodes: [
                    {
                        id: teacherNodeId,
                        parentId: null,
                        title: 'Pinned Leaf',
                        order: 0,
                        tags: [] as string[],
                        problemDocIds: [pinnedDocId],
                    },
                ],
            },
        ];

        // 1,500 linked problems + 1 teacher-pointed problem
        const linkedProblems: Array<Record<string, unknown>> = [];
        for (let i = 1; i <= 1500; i += 1) {
            const c = i % coursesCount;
            linkedProblems.push({
                docId: i,
                pid: `P${i}`,
                title: `Problem ${i}`,
                owner: 42,
                knowledgeNodeIds: [leafNodeIds[c], rootChildIds[c]],
            });
        }
        linkedProblems.push({ docId: pinnedDocId, pid: `P${pinnedDocId}`, title: 'Pinned only', owner: 42 });

        let capturedQuery: Record<string, unknown> | null = null;
        let mindmapListCalls = 0;
        const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown> } };
        const previousMindmap = hydroHost.Hydro?.model?.mindmap;
        hydroHost.Hydro = hydroHost.Hydro || { model: {} };
        hydroHost.Hydro.model = hydroHost.Hydro.model || {};
        hydroHost.Hydro.model.mindmap = {
            listTeachKnowledgeSources: async () => {
                mindmapListCalls += 1;
                return { publicMaps, myMaps };
            },
        };

        try {
            const mod = loadIsolated<typeof import('../src/lib/teach-bank')>('../src/lib/teach-bank.ts', (request, parent) => {
                if (request === '../service/bus') return { __esModule: true, default: { on() {}, parallel: async () => undefined } };
                if (request === '../service/db') return { __esModule: true, default: { collection: () => ({}) } };
                if (!parent?.filename?.endsWith('/lib/teach-bank.ts')) return undefined;
                if (request === '../model/problem-access') {
                    return { buildProblemContainerSelectionScope: () => ({ hidden: false }) };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            getMulti(_domainId: string, query: Record<string, unknown>) {
                                capturedQuery = query;
                                return {
                                    sort() { return this; },
                                    skip() { return this; },
                                    limit() { return this; },
                                    toArray: async () => linkedProblems,
                                    next: async () => null,
                                };
                            },
                            count: async () => linkedProblems.length,
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: { getList: async () => ({ 42: { _id: 42, uname: 'teacher' } }) },
                    };
                }
                return undefined;
            });

            const actor = {
                _id: 42,
                hasPerm: () => true,
                hasPriv: () => true,
                own: () => true,
            } as unknown as Parameters<typeof mod.teachKnowledgeTree>[1];

            const start = performance.now();
            const tree = await mod.teachKnowledgeTree('domain', actor, { type: 'homework' });
            const elapsedMs = performance.now() - start;

            expect(tree.publicMaps.length).to.equal(coursesCount);
            // Each of the 15 public maps gets 100 linked problems; the teacher map gets 1 pointed problem.
            expect(tree.publicMaps[0].total).to.equal(100);
            expect(tree.publicMaps[0].nodes[0].count).to.equal(100);
            expect(tree.publicMaps[1].total).to.equal(100);
            expect(tree.myMaps.length).to.equal(1);
            expect(tree.myMaps[0].total).to.equal(1);
            expect(tree.myMaps[0].nodes[0].count).to.equal(1);
            expect(tree.virtualAccounts).to.deep.equal([]);
            expect(elapsedMs).to.be.lessThan(200);

            // Verify narrowed query includes $or over knowledgeNodeIds, selectedMindmapNodeIds, and teacher pointer docIds.
            const andClauses = (capturedQuery as { $and?: unknown[] } | null)?.$and ?? [];
            const linkedOr = andClauses.find(
                (clause) => typeof clause === 'object' && clause !== null && '$or' in clause
                    && Array.isArray((clause as { $or?: unknown[] }).$or)
                    && (clause as { $or: Record<string, unknown>[] }).$or.some((item) => 'knowledgeNodeIds' in item),
            ) as { $or: Record<string, unknown>[] } | undefined;
            expect(linkedOr).to.not.equal(undefined);
            expect(linkedOr!.$or.some((item) => 'knowledgeNodeIds' in item)).to.equal(true);
            expect(linkedOr!.$or.some((item) => 'managedAuthoring.selectedMindmapNodeIds' in item)).to.equal(true);
            expect(linkedOr!.$or.some((item) => 'docId' in item)).to.equal(true);

            // Preview of a missing problem skips loading mindmap sources completely.
            mindmapListCalls = 0;
            let previewErr: unknown;
            try {
                await mod.teachBankPreview('domain', actor, { type: 'homework', docId: '88888' });
            } catch (err) {
                previewErr = err;
            }
            expect(previewErr).to.be.instanceOf(NotFoundError);
            expect(mindmapListCalls).to.equal(0);
        } finally {
            if (previousMindmap === undefined) delete hydroHost.Hydro.model.mindmap;
            else hydroHost.Hydro.model.mindmap = previousMindmap;
        }
    });
});

describe('PERF-128: teach-participants status projection/limit and batched user.getMulti', () => {
    it('projects status rows, caps cursor with limit(2001) for fast reject, and uses 1 batched user.getMulti query', async () => {
        const contestId = new ObjectId();
        let capturedProjection: Record<string, unknown> | null = null;
        let capturedLimit: number | null = null;
        let rowsToReturn: Array<Record<string, unknown>> = [];
        let userGetListCalls = 0;
        let userGetMultiCalls = 0;
        let userGetMultiProjection: unknown = null;

        const mod = loadIsolated<typeof import('../src/lib/teach-participants')>('../src/lib/teach-participants.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/lib/teach-participants.ts')) return undefined;
            if (request === './teach-access') {
                const doc = {
                    domainId: 'test',
                    docId: contestId,
                    owner: 1,
                    rule: 'homework',
                    participantScopeMode: 'none',
                };
                return {
                    assertTeachManage: async () => doc,
                    assertTeachCapability: async () => doc,
                    assertTeachView: async () => ({ doc, access: { canView: true, canViewRoster: true } }),
                };
            }
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30,
                    TYPE_TRAINING: 40,
                    getMultiStatus() {
                        const cursor = {
                            project(fields: Record<string, unknown>) {
                                capturedProjection = fields;
                                return cursor;
                            },
                            limit(count: number) {
                                capturedLimit = count;
                                return cursor;
                            },
                            toArray: async () => rowsToReturn.slice(0, capturedLimit ?? rowsToReturn.length),
                        };
                        return cursor;
                    },
                };
            }
            if (request === '../model/user') {
                const userStub = {
                    defaultUser: { _id: 0, uname: 'Unknown User' },
                    async getList() {
                        userGetListCalls += 1;
                        return {};
                    },
                    getMulti(params: { _id: { $in: number[] } }, projection: unknown) {
                        userGetMultiCalls += 1;
                        userGetMultiProjection = projection;
                        return {
                            toArray: async () => params._id.$in.map((uid) => ({ _id: uid, uname: `u-${uid}` })),
                        };
                    },
                };
                return { __esModule: true, default: userStub, collV: { find: () => ({ project: () => ({ toArray: async () => [] }) }) } };
            }
            return undefined;
        });

        const actor = {
            _id: 1,
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
            hasPerm: () => true,
            own: () => true,
        };
        const emptyDirectory: StudentDirectory = {
            listSchools: async () => [],
            getSchool: async () => null,
            listUserGroups: async () => [],
            findStudentByUserId: async () => null,
            findStudentsByUserIds: async () => ({}),
            searchBoundStudents: async () => [],
            findBoundStudentsByGroupIds: async () => [],
            findStudentsByGroupIds: async () => [],
            loadExamRosterUserbindSnapshot: async () => { throw new Error('unused'); },
            lookupStudent: async () => ({ found: false, eligibleContestIds: [] }),
        };

        // Case A: 5,000 rows -> limited to 2001 and fast-rejected without calling user model.
        rowsToReturn = Array.from({ length: 5000 }, (_, i) => ({
            uid: i + 2,
            attend: 1,
            detail: { huge: 'x'.repeat(1000) },
        }));
        let overLimitErr: unknown;
        try {
            await withStudentDirectory(emptyDirectory, () => mod.loadTeachParticipants('test', actor, 'homework', contestId));
        } catch (err) {
            overLimitErr = err;
        }
        expect(overLimitErr).to.be.instanceOf(ValidationError);
        expect(capturedProjection).to.deep.equal({
            uid: 1, attend: 1, enroll: 1, startAt: 1, paperFinalizedAt: 1, journal: 1,
        });
        expect(capturedLimit).to.equal(2001);
        expect(userGetListCalls).to.equal(0);
        expect(userGetMultiCalls).to.equal(0);

        // Case B: 2,000 rows -> single batched user.getMulti(['_id', 'uname']) query, zero user.getList calls.
        rowsToReturn = Array.from({ length: 2000 }, (_, i) => ({ uid: i + 2, attend: 1 }));
        const payload = await withStudentDirectory(emptyDirectory, () => mod.loadTeachParticipants('test', actor, 'homework', contestId));
        expect(payload.participants.length).to.equal(2000);
        expect(userGetListCalls).to.equal(0);
        expect(userGetMultiCalls).to.equal(1);
        expect(userGetMultiProjection).to.deep.equal(['_id', 'uname']);
        expect(payload.participants[0].uname).to.equal('u-2');
    });
});

describe('PERF-129: teach-workbench compose split, practice countStatus, countBoundStudentsByGroupIds, batched listSchools', () => {
    it('avoids journal/detail scans on practice & compose, counts bound students via countDocuments, and batches listSchools', async () => {
        const domainId = 'teach-domain';
        const ownerUid = 7;
        const groupId = new ObjectId();
        const schoolIds = Array.from({ length: 5 }, () => new ObjectId());
        const practiceId = new ObjectId();
        const examId = new ObjectId();
        const homeworkId = new ObjectId();

        let contestMultiStatusCalls = 0;
        let contestCountStatusCalls = 0;
        let docCountStatusCalls = 0;
        let trainingMultiStatusCalls = 0;
        let recordCountCalls = 0;
        let listSchoolsCalls = 0;
        let getSchoolCalls = 0;
        let countBoundCalls = 0;
        let findBoundCalls = 0;
        let lastContestStatusProjection: Record<string, unknown> | null = null;
        let streamedCursorUsed = false;

        const mod = loadIsolated<typeof import('../src/lib/teach-workbench')>('../src/lib/teach-workbench.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/lib/teach-workbench.ts')) return undefined;
            if (request === './teach-access') {
                return {
                    canManageTeachContainer: () => true,
                    resolveTeachCapabilities: async () => ({
                        role: 'owner',
                        preset: null,
                        capabilities: new Set([
                            'view_set',
                            'view_grades',
                            'view_roster',
                            'view_code',
                            'export_answers',
                            'verify_set',
                            'grade_manual',
                            'rejudge_records',
                            'operate_runtime',
                            'edit_content',
                            'manage_collaborators',
                        ]),
                        canView: true,
                        canViewGrades: true,
                        canViewRoster: true,
                        canViewCode: true,
                        canExportAnswers: true,
                        canVerify: true,
                        canGrade: true,
                        canRejudgeRecords: true,
                        canOperateRuntime: true,
                        canEditContent: true,
                        canManageCollaborators: true,
                        canDelete: true,
                        canShareSchool: true,
                        canTransferOwner: true,
                        canGenerateCopyShareCode: true,
                        canGenerateCollabShareCode: true,
                        isCollaborator: false,
                        collaborator: null,
                    }),
                };
            }
            if (request === '../model/contest') {
                return {
                    getParticipationMode: () => 'individual',
                    countStatus: async () => {
                        contestCountStatusCalls += 1;
                        return 12;
                    },
                    getMultiStatus: () => {
                        contestMultiStatusCalls += 1;
                        return {
                            project(fields: Record<string, unknown>) {
                                lastContestStatusProjection = fields;
                                return {
                                    toArray: async () => {
                                        throw new Error('should stream via Symbol.asyncIterator when available');
                                    },
                                    async *[Symbol.asyncIterator]() {
                                        streamedCursorUsed = true;
                                        yield { uid: 11, attend: 1, startAt: new Date(), journal: [{ pid: 5, status: STATUS.STATUS_ACCEPTED }] };
                                    },
                                };
                            },
                        };
                    },
                };
            }
            if (request === '../model/training') {
                return {
                    getMultiStatus: () => {
                        trainingMultiStatusCalls += 1;
                        return { project: () => ({ toArray: async () => [] }) };
                    },
                };
            }
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30,
                    TYPE_TRAINING: 40,
                    countStatus: async (_domainId: string, docType: number, query: Record<string, unknown>) => {
                        docCountStatusCalls += 1;
                        expect(docType).to.equal(40);
                        expect(query).to.deep.equal({ docId: practiceId, uid: { $gt: 0 }, enroll: 1 });
                        return 321;
                    },
                };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        coll: {
                            countDocuments: async () => {
                                recordCountCalls += 1;
                                return 9;
                            },
                        },
                    },
                };
            }
            if (request === '../model/contest-team-status') {
                return { coll: { find: () => ({ project: () => ({ toArray: async () => [] }) }) } };
            }
            if (request === '../model/contest-team-batch') {
                return { canManageTeamBatches: () => false };
            }
            if (request === '../model/managed-problem-authoring') {
                return { listKnowledgeMindmapOptions: async () => [] };
            }
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title', 'config'],
                        canCreateAllProblemKinds: () => true,
                        getList: async () => ({
                            5: { docId: 5, pid: 'P5', title: 'T5', problemKind: 'programming', hidden: false, owner: ownerUid, difficulty: 1 },
                        }),
                    },
                };
            }
            if (request === '../model/user') {
                return {
                    __esModule: true,
                    default: {
                        getList: async () => ({ [ownerUid]: { _id: ownerUid, uname: '林老师' } }),
                    },
                };
            }
            return undefined;
        });

        const actor = {
            _id: ownerUid,
            uname: '林老师',
            own: () => true,
            hasPerm: () => true,
            hasPriv: () => false,
        } as unknown as Parameters<typeof mod.buildTeachWorkbenchPayload>[1];

        const directory: StudentDirectory = {
            listSchools: async (): Promise<StudentDirectorySchool[]> => {
                listSchoolsCalls += 1;
                return schoolIds.slice(0, 4).map((id, i) => ({ _id: id, domainId, name: `学校${i}` }));
            },
            getSchool: async () => {
                getSchoolCalls += 1;
                return null;
            },
            listUserGroups: async (): Promise<StudentDirectoryGroup[]> => [{ _id: groupId, domainId, schoolId: schoolIds[0], name: '一班' }],
            findStudentByUserId: async () => null,
            findStudentsByUserIds: async () => ({}),
            searchBoundStudents: async () => [],
            countBoundStudentsByGroupIds: async () => {
                countBoundCalls += 1;
                return 2500;
            },
            findBoundStudentsByGroupIds: async (): Promise<StudentDirectoryStudent[]> => {
                findBoundCalls += 1;
                return [];
            },
            findStudentsByGroupIds: async () => [],
            loadExamRosterUserbindSnapshot: async () => { throw new Error('unused'); },
            lookupStudent: async () => ({ found: false, eligibleContestIds: [] }),
        };

        await withStudentDirectory(directory, async () => {
            // 1) Practice workbench uses document.countStatus and countBoundStudentsByGroupIds; zero training.getMultiStatus.
            const practiceDoc = {
                _id: practiceId,
                docId: practiceId,
                domainId,
                owner: ownerUid,
                title: '大练习',
                kind: 'problem_set',
                dag: [{ _id: 1, title: 'S1', requireNids: [], pids: [5] }],
                problemSetAudience: { public: false, groupIds: [groupId.toHexString()] },
            };
            const practiceWb = await mod.buildTeachWorkbenchPayload(domainId, actor, 'practice', practiceDoc as never);
            expect(practiceWb.stats.participantCount).to.equal(321);
            expect(practiceWb.stats.audienceCount).to.equal(2500);
            expect(docCountStatusCalls).to.equal(1);
            expect(trainingMultiStatusCalls).to.equal(0);
            expect(countBoundCalls).to.equal(1);
            expect(findBoundCalls).to.equal(0);

            // 2) Practice compose skips ALL status & record queries.
            docCountStatusCalls = 0;
            const practiceCompose = await mod.buildTeachComposePayload(domainId, actor, 'practice', practiceDoc as never);
            expect(practiceCompose.examStartedCount).to.equal(0);
            expect(docCountStatusCalls).to.equal(0);
            expect(trainingMultiStatusCalls).to.equal(0);
            expect(recordCountCalls).to.equal(0);

            // 3) Legacy homework compose with 5 schools: 1 listSchools, 0 getSchool, 0 status/record scans.
            const hwDoc = {
                _id: homeworkId,
                docId: homeworkId,
                domainId,
                owner: ownerUid,
                title: '作业',
                rule: 'homework',
                pids: [5],
                beginAt: new Date('2026-01-01T00:00:00Z'),
                endAt: new Date('2099-01-01T00:00:00Z'),
                participantScopeMode: 'schools',
                participantSchoolIds: schoolIds,
            };
            const hwCompose = await mod.buildTeachComposePayload(domainId, actor, 'homework', hwDoc as never);
            expect(hwCompose.examStartedCount).to.equal(0);
            expect(hwCompose.container.audience.schoolNames).to.deep.equal(['学校0', '学校1', '学校2', '学校3', '已删除的学校']);
            expect(listSchoolsCalls).to.equal(1);
            expect(getSchoolCalls).to.equal(0);
            expect(contestMultiStatusCalls).to.equal(0);
            expect(contestCountStatusCalls).to.equal(0);
            expect(recordCountCalls).to.equal(0);

            // 4) Exam compose uses contest.countStatus once and never scans journal/detail.
            const examDoc = {
                _id: examId,
                docId: examId,
                domainId,
                owner: ownerUid,
                title: '考试',
                rule: 'exam',
                pids: [5],
                beginAt: new Date('2026-01-01T00:00:00Z'),
                endAt: new Date('2099-01-01T00:00:00Z'),
            };
            const examCompose = await mod.buildTeachComposePayload(domainId, actor, 'exam', examDoc as never);
            expect(examCompose.examStartedCount).to.equal(12);
            expect(contestCountStatusCalls).to.equal(1);
            expect(contestMultiStatusCalls).to.equal(0);
            expect(recordCountCalls).to.equal(0);

            // 5) Legacy exam workbench streams cursor without toArray() and omits unused detail/enroll fields.
            const examWb = await mod.buildTeachWorkbenchPayload(domainId, actor, 'exam', examDoc as never);
            expect(streamedCursorUsed).to.equal(true);
            expect(examWb.stats.participantCount).to.equal(1);
            expect(examWb.stats.startedCount).to.equal(1);
            expect(examWb.stats.problemStats).to.deep.equal([{ docId: 5, accepted: 1, attempted: 1 }]);
            expect(lastContestStatusProjection).to.not.have.property('detail');
            expect(lastContestStatusProjection).to.not.have.property('enroll');
        });
    });

    it('implements countBoundStudentsByGroupIds in krypton-userbind via studentsColl.countDocuments', async () => {
        const countQueries: unknown[] = [];
        interface UserbindModelSubset {
            countBoundStudentsByGroupIds: (domainId: string, groupIds: ObjectId[]) => Promise<number>;
            userBindModel: { countBoundStudentsByGroupIds?: unknown };
        }
        const model = loadIsolated<UserbindModelSubset>(
            '../../krypton-userbind/src/model.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/krypton-userbind/src/model.ts')) return undefined;
                if (request === 'hydrooj') {
                    return {
                        localizedErrorText: (strings: TemplateStringsArray) => strings.join(''),
                        db: { collection: () => ({}) },
                        ObjectId,
                        UserModel: { coll: {} },
                        ValidationError,
                    };
                }
                if (request === './db') {
                    return {
                        schoolsColl: {},
                        userGroupsColl: {},
                        bindTokensColl: {},
                        ensureIndexes: async () => undefined,
                        studentsColl: {
                            countDocuments: async (query: unknown) => {
                                countQueries.push(query);
                                return 42;
                            },
                        },
                    };
                }
                if (request === './classsignin/scheduler') return { enqueueGroupPush: () => undefined };
                if (request === './classsignin/store') {
                    return {
                        getClassSigninConfig: () => ({ mode: 'disabled', pushEnabled: false }),
                        isSchoolSynced: async () => false,
                        recordGroupDeletionTombstone: async () => undefined,
                    };
                }
                if (request === './group-export') return { createGroupFromBoundUsersWithDependencies: async () => ({}) };
                if (request === './student-filter') {
                    return {
                        buildStudentsMongoFilter: () => ({}),
                        escapeRegexLiteral: (s: string) => s,
                        listStudentsFromCollection: async () => [],
                    };
                }
                if (request === './student-writes') return { withStudentWrites: async (_ids: unknown, fn: () => Promise<unknown>) => fn() };
                if (request === './exam-roster-source') return { loadExamRosterUserbindSnapshotWithDependencies: async () => ({}) };
                return undefined;
            },
        );
        expect(await model.countBoundStudentsByGroupIds('system', [])).to.equal(0);
        expect(countQueries).to.have.length(0);

        const gid = new ObjectId();
        expect(await model.countBoundStudentsByGroupIds('system', [gid])).to.equal(42);
        expect(countQueries).to.deep.equal([{ domainId: 'system', groupIds: { $in: [gid] }, boundUserId: { $gt: 1 } }]);
        expect(model.userBindModel.countBoundStudentsByGroupIds).to.equal(model.countBoundStudentsByGroupIds);
    });
});

describe('PERF-107: ManualGradingHandler.get batched problem query & projected MongoDB deduplication', () => {
    it('batches 50 contest problems in 1 query (preserving gradingInstructions) and transfers <=500 projected records without code in configured mode', async () => {
        const tid = new ObjectId();
        const pids = Array.from({ length: 50 }, (_, i) => i + 1);
        const subjectivePids = [7, 42];
        const studentCount = 500;
        const revisionsPerStudent = 10;

        let problemGetCalls = 0;
        let problemGetMultiCalls = 0;
        let recordAggCalls = 0;
        let recordFindCalls = 0;
        let recordFindProjection: Record<string, unknown> | null = null;
        let recordFindReturned = 0;

        const rounds: Array<Record<string, unknown>> = [];
        const answers: Array<Record<string, unknown>> = [];
        const allRecords: Array<Record<string, unknown>> = [];

        for (let s = 1; s <= studentCount; s += 1) {
            const roundId = new ObjectId();
            rounds.push({ _id: roundId, domainId: 'system', tid, roundNo: 1, closedAt: null, detail: { huge: 'drop-me' } });
            let officialRid!: ObjectId;
            for (let rev = 1; rev <= revisionsPerStudent; rev += 1) {
                const rid = new ObjectId();
                allRecords.push({
                    _id: rid,
                    domainId: 'system',
                    contest: tid,
                    pid: 7,
                    uid: s + 100,
                    setRoundId: roundId,
                    setAnswerVersion: rev,
                    setAcceptedAt: new Date('2026-11-10T01:00:00Z'),
                    code: 'X'.repeat(20_000),
                    testCases: [{ id: 1 }],
                    status: 0,
                    manualPending: true,
                });
                // Make revision 9 official and revision 10 an uncommitted pending-operation record!
                if (rev === revisionsPerStudent - 1) officialRid = rid;
            }
            answers.push({
                domainId: 'system',
                roundId,
                pid: 7,
                version: revisionsPerStudent - 1,
                rid: officialRid.toHexString(),
                body: { main: `student-${s}-v9` },
            });
        }

        const tdoc = {
            domainId: 'system',
            docId: tid,
            rule: 'exam',
            owner: 1,
            pids,
            title: '主观题大考',
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        };

        class FakeHandler {
            domain = { _id: 'system' };
            user = { _id: 1, hasPriv: () => true };
            response: { body?: any; template?: string } = {};
        }

        const mod = loadIsolated<typeof import('../src/handler/manual-grading')>('../src/handler/manual-grading.ts', (request, parent) => {
            if (!parent?.filename?.endsWith('/handler/manual-grading.ts')) return undefined;
            if (request === '../service/server') return { Handler: FakeHandler, param: () => () => undefined, Types: {} };
            if (request === '../model/contest') return { get: async () => tdoc };
            if (request === '../lib/teach-access') return { canManageTeachContainer: () => true };
            if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
            if (request === './contest') return { hideAssignRestrictedContest: async () => undefined };
            if (request === '../model/builtin') return { PRIV: { PRIV_EDIT_SYSTEM: 1 } };
            if (request === '../model/manual-grade') return { MANUAL_GRADE_RULES: ['exam', 'homework', 'oi'] };
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        async get() {
                            problemGetCalls += 1;
                            return null;
                        },
                        getMulti(_domainId: string, query: { docId: { $in: number[] }; problemKind?: string }) {
                            problemGetMultiCalls += 1;
                            const matched = subjectivePids
                                .filter((id) => query.docId.$in.includes(id))
                                .map((id) => ({
                                    docId: id,
                                    title: `主观题 ${id}`,
                                    problemKind: 'subjective',
                                    config: { type: 'objective', main: { gradingInstructions: `评分标准 ${id}` } },
                                }));
                            return { toArray: async () => matched };
                        },
                    },
                };
            }
            if (request === '../model/record') {
                return {
                    __esModule: true,
                    default: {
                        coll: {
                            aggregate(pipeline: Array<Record<string, any>>) {
                                recordAggCalls += 1;
                                const groupStage = pipeline.find((stage) => '$group' in stage);
                                if (groupStage?.$group?._id === '$setRoundId') {
                                    const uniqueRounds = new Map<string, ObjectId>();
                                    for (const row of allRecords) uniqueRounds.set((row.setRoundId as ObjectId).toHexString(), row.setRoundId as ObjectId);
                                    return { toArray: async () => [...uniqueRounds.values()].map((_id) => ({ _id })) };
                                }
                                // Legacy mode dedup by $uid
                                const sorted = [...allRecords].sort((a, b) => String(b._id).localeCompare(String(a._id)));
                                const byUid = new Map<number, Record<string, unknown>>();
                                for (const row of sorted) {
                                    if (!byUid.has(row.uid as number)) {
                                        byUid.set(row.uid as number, {
                                            _id: row._id, uid: row.uid, code: row.code, status: row.status, manualGrade: row.manualGrade,
                                        });
                                    }
                                }
                                return { toArray: async () => [...byUid.values()] };
                            },
                            find(filter: { _id?: { $in: ObjectId[] } }) {
                                recordFindCalls += 1;
                                const idSet = new Set((filter._id?.$in ?? []).map((id) => id.toHexString()));
                                const matched = allRecords.filter((row) => idSet.has((row._id as ObjectId).toHexString()));
                                const cursor = {
                                    project(fields: Record<string, unknown>) {
                                        recordFindProjection = fields;
                                        return cursor;
                                    },
                                    sort() {
                                        return cursor;
                                    },
                                    toArray: async () => {
                                        recordFindReturned = matched.length;
                                        return matched.map((row) => {
                                            const out: Record<string, unknown> = {};
                                            for (const key of Object.keys(recordFindProjection || {})) {
                                                if (key in row) out[key] = row[key];
                                            }
                                            return out;
                                        });
                                    },
                                };
                                return cursor;
                            },
                        },
                    },
                };
            }
            if (request === '../model/user') {
                return {
                    __esModule: true,
                    default: {
                        getListForRender: async (_d: string, uids: number[]) => Object.fromEntries(uids.map((u) => [u, { uname: `s${u}` }])),
                    },
                };
            }
            if (request === '../service/db') {
                return {
                    collection(name: string) {
                        return {
                            find(query: Record<string, any>) {
                                const cursor = {
                                    project() { return cursor; },
                                    toArray: async () => {
                                        const ids = new Set<string>(
                                            (query._id?.$in ?? query.roundId?.$in ?? []).map((id: ObjectId) => id.toHexString()),
                                        );
                                        if (name === 'contest.rounds') return rounds.filter((r) => ids.has((r._id as ObjectId).toHexString()));
                                        return answers.filter((a) => ids.has((a.roundId as ObjectId).toHexString()));
                                    },
                                };
                                return cursor;
                            },
                        };
                    },
                };
            }
            return undefined;
        });

        const handler = new mod.ManualGradingHandler(null as never, null as never) as unknown as FakeHandler & InstanceType<typeof mod.ManualGradingHandler>;
        await handler._prepare('system', tid);
        await handler.get('system', 7);

        expect(problemGetCalls).to.equal(0);
        expect(problemGetMultiCalls).to.equal(1);
        expect(handler.response.body.problems).to.deep.equal([
            { pid: 7, title: '主观题 7', gradingInstructions: '评分标准 7' },
            { pid: 42, title: '主观题 42', gradingInstructions: '评分标准 42' },
        ]);
        expect(recordAggCalls).to.equal(1);
        expect(recordFindCalls).to.equal(1);
        expect(recordFindReturned).to.equal(studentCount);
        expect(recordFindProjection).to.not.have.property('code');
        expect(recordFindProjection).to.not.have.property('testCases');
        expect(recordFindProjection).to.not.have.property('judgeTexts');
        expect(recordFindProjection).to.not.have.property('subtasks');
        // Uncommitted rev 10 must NOT drop official rev 9!
        expect(handler.response.body.rows).to.have.length(studentCount);
        expect(handler.response.body.rows[0].answerVersion).to.equal(revisionsPerStudent - 1);

        // Also verify legacy mode deduplicates 5,000 records to 500 via MongoDB aggregation.
        Reflect.deleteProperty(tdoc, 'setConfig');
        recordAggCalls = 0;
        recordFindCalls = 0;
        await handler._prepare('system', tid);
        await handler.get('system', 7);
        expect(recordAggCalls).to.equal(1);
        expect(recordFindCalls).to.equal(0);
        expect(handler.response.body.rows).to.have.length(studentCount);
    });
});

describe('PERF-T06-C-03: batched problem and reference loads across homework, paper, contest, and set-practice', () => {
    it('loads 20 problems (including cross-domain references) via batched getMulti queries with 0 per-pid problem.get calls', async () => {
        hydroGlobal.Hydro ||= {};
        hydroGlobal.Hydro.model ||= {};
        hydroGlobal.Hydro.module ||= { hash: {} };
        hydroGlobal.Hydro.ui ||= {};
        (hydroGlobal.Hydro as Record<string, unknown>).error ||= {};
        (hydroGlobal.Hydro as Record<string, unknown>).locales ||= {};
        const domainId = 'perf-domain';
        const refDomain = 'shared-bank';
        const pids = Array.from({ length: 20 }, (_, i) => i + 1);
        const docsByDomain = new Map<string, Map<number, Record<string, unknown>>>([
            [domainId, new Map()],
            [refDomain, new Map()],
        ]);
        for (const pid of pids) {
            const hasRef = pid <= 5;
            const refPid = 500 + pid;
            docsByDomain.get(domainId)!.set(pid, {
                domainId,
                docId: pid,
                pid: `P${pid}`,
                title: `Title ${pid}`,
                content: `Body ${pid}`,
                problemKind: 'single',
                additional_file: [{ name: `a${pid}.png` }],
                ...(hasRef ? { reference: { domainId: refDomain, pid: refPid } } : {}),
                config: { type: 'objective', maxScore: 5, answers: { q1: ['A', 5, { kind: 'single', choices: ['1', '2'] }] } },
            });
            if (hasRef) {
                docsByDomain.get(refDomain)!.set(refPid, {
                    domainId: refDomain,
                    docId: refPid,
                    pid: `R${refPid}`,
                    title: `Ref ${pid}`,
                    additional_file: [{ name: `ref${pid}.png` }],
                    config: { type: 'objective', maxScore: 5, answers: { q1: ['B', 5, { kind: 'single', choices: ['3', '4'] }] } },
                });
            }
        }

        let problemGetCalls = 0;
        let problemGetMultiCalls = 0;
        let problemGetListCalls = 0;

        const problemModelStub = {
            __esModule: true,
            PROJECTION_PUBLIC: ['docId', 'pid', 'title', 'content', 'config', 'additional_file', 'reference', 'problemKind'],
            PROJECTION_CONTEST_DETAIL: ['docId', 'pid', 'title', 'content', 'config', 'additional_file', 'reference'],
            PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title', 'config'],
            assertProblemAclDomain() {},
            async get() {
                problemGetCalls += 1;
                throw new Error('Per-pid ProblemModel.get must not be called on batched workspace hot path');
            },
            getMulti(d: string, query: { docId?: { $in?: number[] } }) {
                problemGetMultiCalls += 1;
                const map = docsByDomain.get(d) ?? new Map();
                const reqIds = query?.docId?.$in ?? [];
                const found = reqIds.map((id) => map.get(id)).filter(Boolean).map((doc) => ({ ...doc }));
                return {
                    sort() { return this; },
                    toArray: async () => found,
                };
            },
            async getList(d: string, reqPids: number[]) {
                problemGetListCalls += 1;
                const map = docsByDomain.get(d) ?? new Map();
                return Object.fromEntries(reqPids.map((id) => [id, map.get(id)]).filter(([, v]) => Boolean(v)));
            },
            async getListViewableAuthorized(d: string, reqPids: number[]) {
                const map = docsByDomain.get(d) ?? new Map();
                return Object.fromEntries(reqPids.map((id) => [id, map.get(id)]).filter(([, v]) => Boolean(v)));
            },
        };
        (problemModelStub as Record<string, unknown>).default = problemModelStub;

        const hwTid = new ObjectId();
        const examTid = new ObjectId();
        const contestTid = new ObjectId();
        const practiceTid = new ObjectId();

        const hwCfg = createDraftConfig('homework');
        hwCfg.publication = 'published';
        const examCfg = createDraftConfig('exam');
        examCfg.publication = 'published';

        const baseDates = {
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 3_600_000),
            owner: 1,
            content: 'desc',
            pids,
        };
        const hwTdoc = { ...baseDates, _id: hwTid, domainId, docId: hwTid, docType: 30, title: 'HW', rule: 'homework', setConfig: hwCfg, setPoints: Object.fromEntries(pids.map((p) => [p, { rawMax: 5, points: 5 }])) };
        const examTdoc = { ...baseDates, _id: examTid, domainId, docId: examTid, docType: 30, title: 'EX', rule: 'exam', examPaperQuotas: { single: 5 }, setPoints: Object.fromEntries(pids.map((p) => [p, { rawMax: 5, points: 5 }])) };
        const contestTdoc = { ...baseDates, _id: contestTid, domainId, docId: contestTid, docType: 30, title: 'CT', rule: 'ioi', setPoints: Object.fromEntries(pids.map((p) => [p, { rawMax: 5, points: 5 }])) };
        const practiceTdoc = { ...baseDates, _id: practiceTid, domainId, docId: practiceTid, docType: 30, title: 'PR', rule: 'homework', score: Object.fromEntries(pids.map((p) => [p, 5])) };

        let activeTdoc: Record<string, unknown> = hwTdoc;
        let activeTsdoc: Record<string, unknown> | null = { attend: 1, startAt: baseDates.beginAt };

        const makeFakeHandlerBase = () => class {
            domain = { _id: domainId };
            user = {
                _id: 7,
                uname: 's7',
                group: [],
                hasPerm: (p: bigint) => p === 1n || p === 2n || p === 4n || p === 8n,
                hasPriv: () => false,
                own: () => false,
            };

            session = {};
            request = { method: 'get', json: false, ip: '127.0.0.1', body: {}, query: {} };
            response: { body?: any; template?: string; redirect?: string; headers: Record<string, string>; addHeader(k: string, v: string): void } = {
                headers: {},
                addHeader(k: string, v: string) { this.headers[k] = v; },
            };

            url(name: string, params?: Record<string, unknown>) {
                if (name === 'set_practice_file') return `/d/${domainId}/sets/${String(params?.tid)}/practice/${String(params?.pid)}/file/${String(params?.filename)}`;
                if (name === 'problem_file_download') return `/p/${String(params?.pid)}/file/${String(params?.filename)}`;
                return `/${name}`;
            }

            translate(s: string) { return s; }
            checkPerm() {}
            checkPriv() {}
            paginate() { return [[], 0, 0]; }
        };
        const ServerStub = {
            Handler: makeFakeHandlerBase(),
            ConnectionHandler: class {},
            param: () => () => undefined,
            query: () => () => undefined,
            route: () => () => undefined,
            post: () => () => undefined,
            subscribe: () => () => undefined,
            Type: class {},
            Types: new Proxy({}, { get: () => () => ({}) }),
        };

        const contestModelStub = {
            RULES: { ioi: { hidden: false, features: [] }, exam: { hidden: false }, homework: { hidden: false } },
            get: async () => activeTdoc,
            getStatus: async () => activeTsdoc,
            getMultiClarification: async () => [],
            isDone: () => false,
            isNotStarted: () => false,
            isOngoing: () => true,
            isClientRequired: () => false,
            isClientFinished: () => false,
            getParticipationMode: () => 'individual',
            canShowScoreboardForUser: async () => false,
            canShowSelfRecordForUser: async () => false,
            requirePublishedForStudent() {},
            setStatus: async () => undefined,
            studentRecordHitsContestScope: async () => true,
            usesAcmScoring: () => false,
        };

        const commonStubs = (request: string): unknown => {
            if (request === '../context') return { Context: class {}, Service: class {} };
            if (request === '../service/server') return ServerStub;
            if (request === '../service/bus' || request === '../service/db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}), ranked: async (d: unknown[]) => d.map((x, i) => [i + 1, x]) } };
            }
            if (request === '../model/problem' || request === './problem') return problemModelStub;
            if (request === '../model/contest') return contestModelStub;
            if (request === '../model/builtin') {
                return {
                    PERM: { PERM_ATTEND_CONTEST: 1n, PERM_ATTEND_HOMEWORK: 2n, PERM_VIEW_CONTEST: 4n, PERM_VIEW_HOMEWORK: 8n, PERM_EDIT_CONTEST: 16n, PERM_EDIT_HOMEWORK: 32n, PERM_VIEW_USER_PRIVATE_INFO: 64n },
                    PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
                    STATUS: { STATUS_ACCEPTED: 1, STATUS_CANCELED: 9, STATUS_IGNORED: 30 },
                };
            }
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
            if (request === '../model/document') return { TYPE_CONTEST: 30, setStatusIfCondition: async (_d: string, _dt: number, _tid: ObjectId, _uid: number, _cond: unknown, $set: Record<string, unknown>) => ({ ...activeTsdoc, ...$set }) };
            if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cc: 'C++' } } }, langs: { cc: { display: 'C++' } } };
            if (request === '../model/system') return { __esModule: true, default: { get: () => 20 } };
            if (request === '../model/oplog') return { log: async () => undefined };
            if (request === '../model/exam-readiness') return { requireReady: async () => undefined };
            if (request === '../model/paper-draft') return { getDraftsForUser: async () => [] };
            if (request === '../model/contest-team') return { countActiveTeams: async () => 0, getTeamByMember: async () => null };
            if (request === '../model/contest-team-gate') {
                return {
                    withContestTeamBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn(),
                    withContestTeamReadBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn(),
                };
            }
            if (request === '../model/exam-control') {
                return {
                    getParticipantControl: async () => null,
                    computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false }),
                    resolveContestAfterDeadlineState: async () => ({ open: false, bufferEndAt: baseDates.endAt, blockingCount: 0, latestBlockingDeadline: null }),
                    hasActiveExtendedRoundForUser: async () => false,
                    recordExamParticipantEntry: async () => undefined,
                    assertParticipantCanOpenRound: async () => undefined,
                };
            }
            if (request === '../model/set-round') {
                return {
                    participantKey: (uid: number) => `u:${uid}`,
                    settleParticipantRounds: async () => [{ _id: new ObjectId(), domainId, tid: hwTid, participantKey: 'u:7', roundNo: 1, state: 'open', startedAt: baseDates.beginAt, closedAt: null, paperPids: pids, total: 0, passed: false, detail: {} }],
                    getOfficialAnswers: async () => [],
                };
            }
            if (request === '../lib/set-student-state') {
                return {
                    loadSetStudentState: async () => ({
                        pids,
                        round: { _id: new ObjectId(), roundNo: 1, startedAt: baseDates.beginAt, closedAt: null, paperPids: pids },
                        drafts: new Map(),
                        journal: new Map(),
                        examControl: { obscurePaper: false, paused: false, networkWait: { waiting: false, reason: 'none', obscurePaper: false }, canStart: false, canWrite: true },
                    }),
                    loadStudentExamControlProjection: async () => null,
                    attachExamControlToWorkspace: (ws: unknown) => ws,
                    setWorkspaceState: () => ({}),
                    parseOptionalExpectedControlVersion: () => undefined,
                };
            }
            if (request === '../lib/set-participation-access') return { assertSetParticipation: async () => ({ status: activeTsdoc, clientOnlyView: false }), assertSetPreviewWindow: () => undefined };
            if (request === '../lib/teach-permissions' || request === '../lib/teach-access') {
                return {
                    resolveTeachCapabilitiesForContestDoc: async () => ({ role: 'none', canView: false, canViewGrades: false, canViewRoster: false, canOperateRuntime: false, canEditContent: false, canVerify: false, isCollaborator: false }),
                    isActiveTeachCollaboratorForContestDoc: async () => false,
                    canManageTeachContainer: () => false,
                };
            }
            if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => 'allow' };
            if (request === '../lib/course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
            if (request === '../lib/issued-workspace') return { workspaceEdition: async (_t: unknown, _u: unknown, _s: unknown, _r: unknown, visible: number[]) => ({ pids: visible, views: undefined }) };
            if (request === '../lib/legacy-paper-start') return { captureLegacyPaper: async () => ({}), openLegacyPaperOnEntry: async () => false, startLegacyClock: async () => ({ startAt: new Date() }) };
            if (request === '../lib/set-practice') return { requirePracticePaper: async () => ({ key: 'fixed', pids }), setPracticeLink: async () => null };
            if (request === '../lib/set-practice-submission') return {};
            if (request === '../lib/problem-access') {
                return {
                    readContextViewableProblems: async (_d: string, _u: unknown, ids: number[], _ctx: unknown, adapters: { readContainer: (ids: number[]) => Promise<unknown[]> }) => adapters.readContainer(ids),
                    problemViewReadFace: () => 'container',
                };
            }
            return undefined;
        };

        const { InMemoryStudentDirectory } = require('../src/lib/testing/in-memory-student-directory') as typeof import('../src/lib/testing/in-memory-student-directory');
        const directory = new InMemoryStudentDirectory({});
        const origRuntimeLoad = Module._load;
        Module._load = function runtimePatch(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (request === '../service/bus' || request === '../service/db' || request === './bus' || request === './db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}), ranked: async (d: unknown[]) => d.map((x, i) => [i + 1, x]) } };
            }
            const rep = commonStubs(request);
            if (rep !== undefined) return rep;
            return origRuntimeLoad.call(this, request, parent, isMain);
        };
        try {
            await withStudentDirectory(directory, async () => {
            // Ensure real contest handler + paper handler load cleanly with shared bridge
            const contestMod = loadIsolated<typeof import('../src/handler/contest')>('../src/handler/contest.ts', (req) => commonStubs(req));
            const paperMod = loadIsolated<typeof import('../src/handler/paper')>('../src/handler/paper.ts', (req) => {
                if (req === './contest') return contestMod;
                if (req === './problem') return { ProblemDetailHandler: class {}, ProblemSubmitHandler: class {} };
                if (req === './discussion') return { DiscussionDetailHandler: class {} };
                if (req === './record') return { RecordDetailHandler: class {}, RecordListHandler: class {} };
                if (req === 'hydrooj') {
                    return {
                        Context: class {},
                        Handler: ServerStub.Handler,
                        ProblemModel: problemModelStub,
                        UserModel: { getList: async () => ({}), getListForRender: async () => ({}) },
                        OplogModel: { log: async () => undefined },
                        PaperDraftModel: { getDraftsForUser: async () => [] },
                        PERM: commonStubs('../model/builtin') && (commonStubs('../model/builtin') as { PERM: unknown }).PERM,
                        PRIV: (commonStubs('../model/builtin') as { PRIV: unknown }).PRIV,
                        ValidationError,
                        NotFoundError,
                        localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) => strings.join('') + vals.join(''),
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
                        Types: ServerStub.Types,
                    };
                }
                return commonStubs(req);
            });
            const homeworkMod = loadIsolated<typeof import('../src/handler/homework')>('../src/handler/homework.ts', (req) => {
                if (req === './contest') return contestMod;
                if (req === './paper') return paperMod;
                if (req === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
                if (req === '../lib/course-access') return { canManageCourse: () => false };
                if (requestModelIsTraining(req)) return { getMulti: () => ({ toArray: async () => [] }), get: async () => null };
                return commonStubs(req);
            });
            function requestModelIsTraining(r: string) { return r === '../model/training'; }
            const practiceMod = loadIsolated<typeof import('../src/handler/set-practice')>('../src/handler/set-practice.ts', (req) => {
                if (req === './paper') return paperMod;
                return commonStubs(req);
            });

            // 1) Configured HomeworkDetailHandler.get (20 problems, 5 with references)
            activeTdoc = hwTdoc;
            const hwRoutes: Record<string, new () => any> = {};
            await homeworkMod.apply({ Route: (n: string, _p: string, c: new () => any) => { hwRoutes[n] = c; }, inject: async () => undefined } as never);
            const HomeworkDetailHandlerCtor = hwRoutes.homework_detail;
            const hwHandler = new HomeworkDetailHandlerCtor();
            hwHandler.tdoc = hwTdoc;
            await hwHandler.prepare(domainId, hwTid);
            await hwHandler.get(domainId, hwTid);
            expect(problemGetCalls, 'homework problem.get').to.equal(0);
            expect(problemGetMultiCalls, 'homework getMulti <= 2').to.be.at.most(2);

            // 2) Draw-on PaperStartHandler.post + PaperLayoutHandler.get (20 problems)
            problemGetCalls = 0;
            problemGetMultiCalls = 0;
            activeTdoc = examTdoc;
            activeTsdoc = { attend: 1 };
            const paperRoutes: Record<string, new () => any> = {};
            await paperMod.apply({ Route: (n: string, _p: string, c: new () => any) => { paperRoutes[n] = c; }, Connection: () => undefined, inject: async () => undefined } as never);
            const PaperStartCtor = paperRoutes.paper_start;
            const paperStart = new PaperStartCtor();
            await paperStart._prepare(domainId, examTid);
            await paperStart.post(domainId, examTid);
            expect(problemGetCalls, 'paper_start problem.get').to.equal(0);
            expect(problemGetMultiCalls, 'paper_start getMulti <= 2').to.be.at.most(2);

            problemGetCalls = 0;
            problemGetMultiCalls = 0;
            activeTsdoc = { attend: 1, startAt: baseDates.beginAt, examPaperPids: [1, 2, 3, 4, 5] };
            const PaperLayoutCtor = paperRoutes.paper_layout;
            const paperLayout = new PaperLayoutCtor();
            await paperLayout._prepare(domainId, examTid);
            await paperLayout.get(domainId, examTid);
            expect(problemGetCalls, 'paper_layout problem.get').to.equal(0);
            expect(problemGetMultiCalls, 'paper_layout getMulti <= 2').to.be.at.most(2);

            // 3) ContestDetailHandler.get (20 problems)
            problemGetCalls = 0;
            problemGetMultiCalls = 0;
            activeTdoc = contestTdoc;
            activeTsdoc = { attend: 1, startAt: baseDates.beginAt };
            const contestHandler = new (contestMod.ContestDetailHandler as unknown as new () => any)();
            await contestHandler.__prepare(domainId, contestTid);
            await contestHandler.prepare(domainId, contestTid);
            await contestHandler.get(domainId, contestTid);
            expect(problemGetCalls, 'contest_detail problem.get').to.equal(0);
            expect(problemGetMultiCalls, 'contest_detail getMulti <= 2').to.be.at.most(2);

            // 4) SetPracticeHandler.get (20 problems, 5 with references)
            problemGetCalls = 0;
            problemGetMultiCalls = 0;
            activeTdoc = practiceTdoc;
            const practiceHandler = new (practiceMod.SetPracticeHandler as unknown as new () => any)();
            await practiceHandler.get({}, practiceTid);
            expect(problemGetCalls, 'set_practice problem.get').to.equal(0);
            expect(problemGetMultiCalls, 'set_practice getMulti <= 2').to.be.at.most(2);
            void problemGetListCalls;
            });
        } finally {
            Module._load = origRuntimeLoad;
        }
    });
});
