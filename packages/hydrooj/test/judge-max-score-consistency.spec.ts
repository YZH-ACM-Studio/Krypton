import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, STATUS, SubtaskType, type OfficialAnswer } from '@hydrooj/common';
import type { RecordDoc, Tdoc } from '../src/interface';
import { buildExamModeRecordCodePayload } from '../src/lib/exam-mode-record';
import { projectLiveExamRecord } from '../src/lib/exam-live-record';
import { concealObjectiveRecord } from '../src/lib/homework-objective-verdict';
import { answersWithManualGrades, judgedSetAttempts } from '../src/lib/set-judged-attempts';
import { setPracticeAward } from '../src/lib/set-problem-fact';
import { liveRawMaxFromPublishFacts, refreshSetPointsRawMax, sanitizeCopiedSetPoints } from '../src/lib/set-publication';
import { virtualSetStats, virtualSetTotal } from '../src/lib/virtual-set-score';
import type { VirtualContestAttemptDoc } from '../src/model/virtual-contest';

const hydroGlobal = globalThis as unknown as {
    Hydro?: { model?: Record<string, unknown>; module?: Record<string, unknown>; ui?: Record<string, unknown> };
    app?: {
        get: (name: string) => unknown;
        on: (...args: unknown[]) => void;
        parallel: (...args: unknown[]) => Promise<void>;
        broadcast: (...args: unknown[]) => void;
    };
};
const modulesProxy = new Proxy({} as Record<string, Record<string, unknown>>, {
    get: (registry, key: string) => (registry[key] ??= {}),
});
hydroGlobal.Hydro ||= { model: {}, module: modulesProxy, ui: {} };
hydroGlobal.Hydro.model ||= {};
hydroGlobal.Hydro.module ||= modulesProxy;
hydroGlobal.Hydro.ui ||= {};
hydroGlobal.app ||= {
    get: (name: string) => (name === 'db' ? { collection: () => ({}) } : undefined),
    on() {},
    parallel: async () => undefined,
    broadcast() {},
};

const { practiceResult } = require('../src/lib/set-practice-submission') as typeof import('../src/lib/set-practice-submission');
const { extractContestAttemptFacts, extractTeamAttemptFacts } = require('../src/lib/teach-workbench') as typeof import('../src/lib/teach-workbench');

const at = (seconds: number) => new Date(seconds * 1000);
const ridAt = (seconds: number) => ObjectId.createFromTime(seconds);

describe('Record.judgeMaxScore & cross-view consistency regressions', () => {
    it('extracts judgeMaxScore and subtask maxScore in judgedSetAttempts and carries manual judgeMaxScore', () => {
        const rid = ridAt(1000);
        const attempts = judgedSetAttempts([
            {
                _id: rid,
                pid: 1,
                score: 25,
                judgeMaxScore: 25,
                status: STATUS.STATUS_ACCEPTED,
                judgeAt: at(1010),
                subtasks: {
                    1: { score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED },
                    2: { score: 15, maxScore: 15, status: STATUS.STATUS_ACCEPTED },
                },
            },
            {
                _id: ridAt(1020),
                pid: 2,
                score: 50,
                judgeMaxScore: 0,
                status: STATUS.STATUS_WRONG_ANSWER,
                judgeAt: at(1030),
            },
        ]);
        assert.equal(attempts[0].judgeMaxScore, 25);
        assert.deepEqual(attempts[0].subtasks, {
            1: { score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED },
            2: { score: 15, maxScore: 15, status: STATUS.STATUS_ACCEPTED },
        });
        assert.equal('judgeMaxScore' in attempts[1], false);

        const manualRid = ridAt(1050);
        const savedAnswers: Pick<OfficialAnswer, 'pid' | 'version' | 'rid' | 'rawScore' | 'judgeMaxScore' | 'status'>[] = [
            { pid: 3, version: 1, rid: manualRid.toHexString(), rawScore: 0, status: STATUS.STATUS_WAITING },
        ];
        const graded = answersWithManualGrades(
            savedAnswers,
            [{
                _id: manualRid,
                pid: 3,
                setAnswerVersion: 1,
                status: STATUS.STATUS_MANUAL_GRADED,
                score: 85,
                judgeMaxScore: 100,
                judgeAt: at(1060),
                manualGrade: { score: 85, maxScore: 100 },
            }],
        );
        assert.equal(graded[0].rawScore, 85);
        assert.equal(graded[0].judgeMaxScore, 100);
    });

    it('hides judgeMaxScore whenever score is concealed and exposes it only when score is visible', () => {
        const concealed = concealObjectiveRecord({ status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 });
        assert.equal('score' in concealed, false);
        assert.equal('judgeMaxScore' in concealed, false);

        const liveExam = { rule: 'exam', endAt: new Date(Date.now() + 60_000), examShowVerdict: false };
        const projectedObjective = projectLiveExamRecord(liveExam, { status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 }, 'single');
        assert.equal('score' in projectedObjective, false);
        assert.equal('judgeMaxScore' in projectedObjective, false);
        const projectedCode = projectLiveExamRecord(liveExam, { status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 }, 'programming');
        assert.equal(projectedCode.score, 20);
        assert.equal(projectedCode.judgeMaxScore, 20);

        const examPayloadVisible = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: true },
            pdoc: { docId: 1, title: 'P1', problemKind: 'programming' },
            rdoc: { _id: ridAt(1000), uid: 7, pid: 1, lang: 'cc', code: 'x', status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 },
        });
        assert.equal(examPayloadVisible.rdoc.score, 20);
        assert.equal(examPayloadVisible.rdoc.judgeMaxScore, 20);

        const examPayloadHidden = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: false },
            pdoc: { docId: 1, title: 'P1', problemKind: 'single' },
            rdoc: { _id: ridAt(1000), uid: 7, pid: 1, lang: '_', code: '', status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 },
        });
        assert.equal('score' in examPayloadHidden.rdoc, false);
        assert.equal('judgeMaxScore' in examPayloadHidden.rdoc, false);

        // Even for configured sets, if score was stripped by applyProjection, judgeMaxScore must not leak
        const configuredHidden = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', setConfig: { ...createDraftConfig('exam'), publication: 'published' } },
            pdoc: { docId: 1, title: 'P1', problemKind: 'programming' },
            rdoc: { _id: ridAt(1000), uid: 7, pid: 1, lang: 'cc', code: 'x', judgeMaxScore: 20 },
        });
        assert.equal('judgeMaxScore' in configuredHidden.rdoc, false);

        // practiceResult exposes judgeMaxScore only once judged
        const tid = new ObjectId();
        const practiceDoc = {
            domainId: 'test',
            docId: tid,
            rule: 'homework',
            endAt: new Date(0),
            setConfig: { ...createDraftConfig('homework'), publication: 'published' },
        } as Tdoc;
        const judgedPractice = practiceResult(practiceDoc, {
            _id: ridAt(1100),
            domainId: 'test',
            pid: 1,
            uid: 7,
            status: STATUS.STATUS_ACCEPTED,
            score: 25,
            judgeMaxScore: 25,
            judgeAt: at(1105),
            setPractice: { tid, paperKey: 'fixed', operationId: 'op1', kind: 'programming', judged: true },
        } as RecordDoc);
        assert.equal(judgedPractice.score, 25);
        assert.equal(judgedPractice.judgeMaxScore, 25);
        const pendingPractice = practiceResult(practiceDoc, {
            _id: ridAt(1101),
            domainId: 'test',
            pid: 1,
            uid: 7,
            status: STATUS.STATUS_WAITING,
            score: 0,
            judgeMaxScore: 25,
            judgeAt: null as unknown as Date,
            setPractice: { tid, paperKey: 'fixed', operationId: 'op2', kind: 'programming', judged: true },
        } as RecordDoc);
        assert.equal(pendingPractice.score, null);
        assert.equal('judgeMaxScore' in pendingPractice, false);
        // Zero judgeMaxScore must not be exposed on practiceResult or examMode payload
        const zeroMaxPractice = practiceResult(practiceDoc, {
            _id: ridAt(1102),
            domainId: 'test',
            pid: 1,
            uid: 7,
            status: STATUS.STATUS_ACCEPTED,
            score: 0,
            judgeMaxScore: 0,
            judgeAt: at(1106),
            setPractice: { tid, paperKey: 'fixed', operationId: 'op3', kind: 'programming', judged: true },
        } as RecordDoc);
        assert.equal('judgeMaxScore' in zeroMaxPractice, false);
        const zeroMaxExam = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: true },
            pdoc: { docId: 1, title: 'P1', problemKind: 'programming' },
            rdoc: { _id: ridAt(1000), uid: 7, pid: 1, lang: 'cc', code: 'x', status: STATUS.STATUS_ACCEPTED, score: 0, judgeMaxScore: 0 },
        });
        assert.equal('judgeMaxScore' in zeroMaxExam.rdoc, false);
    });

    it('scales setPracticeAward using judgeMaxScore and falls back to entry.rawMax when absent', () => {
        const points = { 1: { rawMax: 100, points: 25 } };
        assert.equal(setPracticeAward({}, points, 1, 25, 25), 25);
        assert.equal(setPracticeAward({}, points, 1, 80, 100), 20);
        assert.equal(setPracticeAward({}, points, 1, 50), 12.5);
    });

    it('replays virtual contest subtask_best and mixed judgeMaxScore accurately even with stale snapshot rawMax=100', async () => {
        const startAt = at(10_000);
        const endAt = at(13_600);
        const snapshot = {
            rule: 'ioi' as const,
            title: 'VP Set',
            langs: ['cc'],
            pids: [1, 2, 3, 4],
            score: { 1: 100, 2: 100, 3: 100, 4: 100 },
            setPoints: {
                1: { rawMax: 100, points: 20 },
                2: { rawMax: 100, points: 25 },
                3: { rawMax: 100, points: 25 },
                4: { rawMax: 100, points: 30 },
            },
            judgedPids: [1, 2, 3, 4],
            setCodePolicy: 'subtask_best' as const,
            setLate: { enabled: false as const },
            sourceBeginAt: at(1000),
            sourceEndAt: at(4600),
            durationMs: 3_600_000,
            lockOffsetMs: null,
        };
        const journal = [
            // Problem 1: subtask_best across two attempts (10/20 + 10/20 = 20/20 -> 20 paper pts)
            {
                rid: ridAt(10_100),
                pid: 1,
                status: STATUS.STATUS_WRONG_ANSWER,
                score: 10,
                judgeMaxScore: 20,
                subtasks: {
                    1: { type: SubtaskType.sum, score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED },
                    2: { type: SubtaskType.sum, score: 0, maxScore: 10, status: STATUS.STATUS_WRONG_ANSWER },
                },
            },
            {
                rid: ridAt(10_200),
                pid: 1,
                status: STATUS.STATUS_WRONG_ANSWER,
                score: 10,
                judgeMaxScore: 20,
                subtasks: {
                    1: { type: SubtaskType.sum, score: 0, maxScore: 10, status: STATUS.STATUS_WRONG_ANSWER },
                    2: { type: SubtaskType.sum, score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED },
                },
            },
            { rid: ridAt(10_300), pid: 2, status: STATUS.STATUS_ACCEPTED, score: 25, judgeMaxScore: 25 },
            { rid: ridAt(10_400), pid: 3, status: STATUS.STATUS_ACCEPTED, score: 25, judgeMaxScore: 25 },
            { rid: ridAt(10_500), pid: 4, status: STATUS.STATUS_ACCEPTED, score: 30, judgeMaxScore: 30 },
        ];
        const scored = virtualSetTotal(snapshot, startAt, journal, +endAt);
        assert.equal(scored.total, 100);
        assert.deepEqual(scored.problems.map((p) => p.score), [20, 25, 25, 30]);
        const stats = virtualSetStats(snapshot, startAt, journal, endAt);
        assert.equal(stats.score, 100);

        // Verify VirtualContestService.updateStatus writes judgeMaxScore & listReplayOpponents projects journal.subtasks + journal.judgeMaxScore
        const stored: VirtualContestAttemptDoc[] = [];
        const recordedProjections: Record<string, unknown>[] = [];
        const attemptDoc: VirtualContestAttemptDoc = {
            _id: new ObjectId(),
            domainId: 'test',
            sourceContestId: new ObjectId(),
            uid: 7,
            status: 'active',
            startAt,
            endAt,
            endedAt: null,
            cancelledAt: null,
            voidedAt: null,
            firstRecordAt: null,
            snapshot,
            journal: [],
            rev: 1,
            createdAt: startAt,
        };
        const opponentDoc: VirtualContestAttemptDoc = {
            ...attemptDoc,
            _id: new ObjectId(),
            uid: 8,
            status: 'ended',
            startAt: at(1000),
            endAt: at(4600),
            endedAt: at(4000),
            journal,
        };
        stored.push(attemptDoc, opponentDoc);
        const attemptsColl = {
            async createIndex() { return ''; },
            find(filter: Record<string, unknown>) {
                return {
                    project(proj: Record<string, unknown>) {
                        recordedProjections.push(proj);
                        return this;
                    },
                    async toArray() {
                        if (filter._id && typeof filter._id === 'object' && '$in' in filter._id) {
                            const ids = (filter._id as { $in: ObjectId[] }).$in;
                            return stored.filter((item) => ids.some((id) => id.equals(item._id)));
                        }
                        return stored.filter((item) => !item._id.equals(attemptDoc._id));
                    },
                };
            },
            async findOne(filter: { _id: ObjectId }) {
                return stored.find((item) => item._id.equals(filter._id)) ?? null;
            },
            async insertOne(doc: VirtualContestAttemptDoc) {
                stored.push(doc);
                return { acknowledged: true, insertedId: doc._id };
            },
            async updateOne() { return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null }; },
            async findOneAndUpdate(filter: { _id: ObjectId }, update: { $set: Partial<VirtualContestAttemptDoc> }) {
                const found = stored.find((item) => item._id.equals(filter._id));
                if (!found) return null;
                Object.assign(found, update.$set);
                return { ...found };
            },
            async deleteMany() { return { acknowledged: true, deletedCount: 0 }; },
        };
        const { VirtualContestService } = require('../src/model/virtual-contest') as typeof import('../src/model/virtual-contest');
        const service = new VirtualContestService({ attempts: attemptsColl as never, now: () => at(10_500) });
        const updated = await service.updateStatus({
            domainId: 'test',
            attemptId: attemptDoc._id,
            uid: 7,
            rid: ridAt(10_300),
            pid: 2,
            result: {
                status: STATUS.STATUS_ACCEPTED,
                score: 25,
                judgeMaxScore: 25,
                subtasks: { 1: { type: SubtaskType.sum, score: 25, maxScore: 25, status: STATUS.STATUS_ACCEPTED } },
                lang: 'cc',
            },
        });
        assert.equal(updated.journal[0].judgeMaxScore, 25);
        assert.equal(updated.score, 25);

        const opponents = await service.listReplayOpponents(attemptDoc);
        assert.equal(opponents.length, 1);
        const detailProjection = recordedProjections.find((proj) => 'journal.rid' in proj);
        assert.equal(detailProjection?.['journal.subtasks'], 1);
        assert.equal(detailProjection?.['journal.judgeMaxScore'], 1);
    });

    it('refreshes copied and published setPoints rawMax without touching excluded entries or zero-rawMax positive points', () => {
        const copied = sanitizeCopiedSetPoints(
            {
                1: { points: 20, rawMax: 100 },
                2: { points: 25, rawMax: 100 },
            },
            [1, 2],
            new Map([[1, 20], [2, 0]]),
        );
        assert.deepEqual(copied, {
            1: { points: 20, rawMax: 20 },
            2: { points: 25, rawMax: 100 },
        });

        const live = liveRawMaxFromPublishFacts(
            { pids: [1, 2, 3], setPoints: { 1: { points: 20, rawMax: 100 }, 2: { points: 25, rawMax: 100, excluded: true }, 3: { points: 30, rawMax: 100 } } },
            { problems: [{ rawMax: 20 }, { rawMax: 30 }] },
        );
        const refreshed = refreshSetPointsRawMax(
            { 1: { points: 20, rawMax: 100 }, 2: { points: 25, rawMax: 100, excluded: true }, 3: { points: 30, rawMax: 100 } },
            live,
        );
        assert.deepEqual(refreshed, {
            1: { points: 20, rawMax: 20 },
            2: { points: 25, rawMax: 100, excluded: true },
            3: { points: 30, rawMax: 30 },
        });
    });

    it('prevents stale journal AC entries from polluting configured problemStats when detail reflects WA (last/retake)', () => {
        const targetPids = new Set([101, 102]);
        const raw = {
            journal: [
                { pid: 101, status: STATUS.STATUS_ACCEPTED },
                { pid: 101, status: STATUS.STATUS_WRONG_ANSWER },
                { pid: 102, status: STATUS.STATUS_ACCEPTED },
            ],
            detail: {
                101: { pid: 101, status: STATUS.STATUS_WRONG_ANSWER, acceptedAt: at(2000) },
                102: { pid: 102, status: STATUS.STATUS_WAITING, acceptedAt: null },
            },
        };
        const configured = extractContestAttemptFacts(raw, { configured: true, examJournal: false, targetPids });
        assert.deepEqual([...configured.accepted], []);
        assert.deepEqual([...configured.attempted], [101]);

        const configuredTeam = extractTeamAttemptFacts(raw, { configured: true, targetPids });
        assert.deepEqual([...configuredTeam.accepted], []);
        assert.deepEqual([...configuredTeam.attempted], [101]);

        // Legacy contests still derive accepted/attempted from journal
        const legacy = extractContestAttemptFacts(raw, { configured: false, examJournal: false, targetPids });
        assert.deepEqual([...legacy.accepted].sort(), [101, 102]);
    });

    it('preserves and unsets judgeMaxScore across RecordModel.reset, resetCanceledScore, finalizeCanceledScoreRecovery, and rollbackCanceledScoreRecovery', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const recordPath = require.resolve('../src/model/record.ts');
        const prevCache = require.cache[recordPath];
        const records = new Map<string, Record<string, unknown>>();
        const history: Record<string, unknown>[] = [];
        const updateCalls: Array<{ $set?: Record<string, unknown>; $unset?: Record<string, unknown> }> = [];
        const applyDoc = (doc: Record<string, unknown>, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) => {
            Object.assign(doc, update.$set ?? {});
            for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
        };
        const mockColl = {
            find(filter: Record<string, unknown>) {
                const ids = (filter._id as { $in?: ObjectId[] })?.$in ?? [];
                return {
                    project() { return this; },
                    async toArray() {
                        return ids.map((id) => records.get(id.toHexString())).filter(Boolean).map((d) => ({ ...d }));
                    },
                };
            },
            async findOne(filter: Record<string, unknown>) {
                if (filter.$or) return null;
                const id = filter._id as ObjectId;
                const found = id instanceof ObjectId ? records.get(id.toHexString()) : null;
                return found ? { ...found } : null;
            },
            async bulkWrite(ops: Array<{ updateOne: { filter: { _id: ObjectId }; update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> } } }>) {
                for (const op of ops) {
                    updateCalls.push(op.updateOne.update);
                    const found = records.get(op.updateOne.filter._id.toHexString());
                    if (found) applyDoc(found, op.updateOne.update);
                }
            },
            async updateOne(filter: { _id: ObjectId }, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
                updateCalls.push(update);
                const found = records.get(filter._id.toHexString());
                if (found) applyDoc(found, update);
                return { matchedCount: found ? 1 : 0 };
            },
            async findOneAndUpdate(filter: { _id: ObjectId }, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
                updateCalls.push(update);
                const found = records.get(filter._id.toHexString());
                if (!found) return null;
                applyDoc(found, update);
                return { ...found };
            },
            async deleteMany() { return { deletedCount: 0 }; },
        };
        const mockHistory = {
            async insertMany(docs: Record<string, unknown>[]) { history.push(...docs); },
            async updateOne(_filter: unknown, update: { $setOnInsert?: Record<string, unknown> }) {
                if (update.$setOnInsert) history.push(update.$setOnInsert);
            },
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordPath) {
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection(name: string) {
                                if (name === 'record') return mockColl;
                                if (name === 'record.history') return mockHistory;
                                return { deleteMany: async () => ({ deletedCount: 0 }) };
                            },
                        },
                    };
                }
                if (request === './task') return { __esModule: true, default: { deleteMany: async () => ({ deletedCount: 0 }) } };
                if (request === './problem' || request === './domain' || request === './message' || request === './system') {
                    return { __esModule: true, default: {} };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let RecordModel: typeof import('../src/model/record').default;
        try {
            global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
            delete require.cache[recordPath];
            RecordModel = require(recordPath).default;
        } finally {
            Module._load = originalLoad;
        }
        try {
            assert.equal(RecordModel.PROJECTION_LIST.includes('judgeMaxScore'), true);
            (RecordModel as unknown as { preflightJudgeRecords: () => Promise<void> }).preflightJudgeRecords = async () => undefined;

            // 1. reset(isRejudge=false) unsets judgeMaxScore and archives it in history
            const r1 = new ObjectId();
            records.set(r1.toHexString(), {
                _id: r1, domainId: 'd', pid: 1, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 25, judgeMaxScore: 25,
                judgeAt: at(100), judger: 1, time: 10, memory: 10, testCases: [], subtasks: {}, judgeTexts: [], compilerTexts: [],
            });
            await RecordModel.reset('d', r1, false);
            assert.equal(history[0].judgeMaxScore, 25);
            assert.equal('judgeMaxScore' in records.get(r1.toHexString())!, false);

            // 2. reset(isRejudge=true) unsets both judgeMaxScore and scoreCancellation
            const r2 = new ObjectId();
            records.set(r2.toHexString(), {
                _id: r2, domainId: 'd', pid: 1, uid: 7, status: STATUS.STATUS_ACCEPTED, score: 30, judgeMaxScore: 30,
                scoreCancellation: { actor: 1, at: at(200), before: { status: 1, score: 30, judgeMaxScore: 30, time: 1, memory: 1, judgeAt: at(190) } },
                judgeAt: at(190), judger: 1, time: 10, memory: 10, testCases: [], subtasks: {}, judgeTexts: [], compilerTexts: [],
            });
            await RecordModel.reset('d', r2, true);
            assert.equal(history[1].judgeMaxScore, 30);
            assert.equal('judgeMaxScore' in records.get(r2.toHexString())!, false);
            assert.equal('scoreCancellation' in records.get(r2.toHexString())!, false);

            // 3. resetCanceledScore -> rollbackCanceledScoreRecovery (with & without judgeMaxScore) -> finalizeCanceledScoreRecovery
            const cancelAt = at(300);
            const r3 = new ObjectId();
            const canceledWithMax = {
                _id: r3, domainId: 'd', pid: 1, uid: 7, status: STATUS.STATUS_CANCELED, score: 0, judgeMaxScore: 25,
                time: 0, memory: 0, testCases: [], subtasks: {}, judgeTexts: [], compilerTexts: [], judgeAt: at(290), judger: 1,
                scoreCancellation: { actor: 1, at: cancelAt, before: { status: 1, score: 25, judgeMaxScore: 25, time: 1, memory: 1, judgeAt: at(290) } },
            } as unknown as RecordDoc;
            records.set(r3.toHexString(), { ...canceledWithMax });
            const waiting = await RecordModel.resetCanceledScore('d', r3, cancelAt);
            assert.equal('judgeMaxScore' in waiting, false);
            const rolledBackWithMax = await RecordModel.rollbackCanceledScoreRecovery('d', waiting, canceledWithMax);
            assert.equal(rolledBackWithMax.judgeMaxScore, 25);

            const canceledWithoutMax = { ...canceledWithMax };
            delete (canceledWithoutMax as Partial<RecordDoc>).judgeMaxScore;
            records.set(r3.toHexString(), { ...waiting, judgeMaxScore: 99 });
            const rolledBackWithoutMax = await RecordModel.rollbackCanceledScoreRecovery('d', waiting, canceledWithoutMax);
            assert.equal('judgeMaxScore' in rolledBackWithoutMax, false);

            await RecordModel.finalizeCanceledScoreRecovery('d', r3, cancelAt, new ObjectId(), canceledWithMax);
            assert.equal(history.at(-1)?.judgeMaxScore, 25);

            // 4. interruptedPracticeRun reset path also unsets judgeMaxScore
            const r4 = new ObjectId();
            records.set(r4.toHexString(), {
                _id: r4, domainId: 'd', pid: 1, uid: 7, status: STATUS.STATUS_JUDGING, score: 25, judgeMaxScore: 25,
                judgeAt: null, setPractice: { tid: new ObjectId(), paperKey: 'fixed', run: 'run-1', operationId: 'op', kind: 'programming', judged: true },
            });
            await RecordModel.reset('d', r4, false, 'run-1');
            assert.equal('judgeMaxScore' in records.get(r4.toHexString())!, false);
        } finally {
            if (prevCache) require.cache[recordPath] = prevCache;
            else delete require.cache[recordPath];
        }
    });

    it('strips judgeMaxScore in legacy ACM and OI applyProjection while contest is ongoing', () => {
        const contestModel = require('../src/model/contest') as typeof import('../src/model/contest');
        const ongoingTdoc = {
            domainId: 'test',
            docId: new ObjectId(),
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 60_000),
            duration: 0,
        } as unknown as Tdoc;
        const acmProjected = contestModel.RULES.acm.applyProjection(
            ongoingTdoc,
            { score: 25, judgeMaxScore: 25, subtasks: {}, testCases: [], judgeTexts: [] } as unknown as RecordDoc,
            {} as never,
        );
        assert.equal('score' in acmProjected, false);
        assert.equal('judgeMaxScore' in acmProjected, false);
        const oiProjected = contestModel.RULES.oi.applyProjection(
            ongoingTdoc,
            { score: 25, judgeMaxScore: 25, subtasks: {}, testCases: [], judgeTexts: [], compilerTexts: [] } as unknown as RecordDoc,
            {} as never,
        );
        assert.equal('score' in oiProjected, false);
        assert.equal('judgeMaxScore' in oiProjected, false);
    });

    it('writes penaltyScore in virtualSetStats for retry_decay/ledo and annotates problem scorePercentage on configured VP scoreboard (#857 P1-3)', async () => {
        const contestModel = require('../src/model/contest') as typeof import('../src/model/contest');
        const { annotateScoreboardPercentages } = require('../src/lib/scoreboard-score-percentage') as typeof import('../src/lib/scoreboard-score-percentage');
        const { syntheticVirtualContestDoc } = require('../src/lib/virtual-contest') as typeof import('../src/lib/virtual-contest');

        const startAt = at(20_000);
        const endAt = at(23_600);
        const ledoSnapshot = {
            rule: 'ledo' as const,
            title: 'Retry Decay VP',
            langs: ['cc'],
            pids: [101],
            score: { 101: 100 }, // rawMax=20, points=20 => weight=100
            setPoints: { 101: { rawMax: 20, points: 20 } },
            judgedPids: [101],
            setCodePolicy: 'retry_decay' as const,
            setLate: { enabled: false as const },
            sourceBeginAt: at(1000),
            sourceEndAt: at(4600),
            durationMs: 3_600_000,
            lockOffsetMs: null,
        };
        const journal = [{ rid: ridAt(20_100), pid: 101, status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 }];
        const stats = virtualSetStats(ledoSnapshot, startAt, journal, endAt);
        assert.equal(stats.score, 20);
        assert.equal((stats.detail[101] as { penaltyScore?: number }).penaltyScore, 20);

        const boardDoc = syntheticVirtualContestDoc({
            domainId: 'test',
            sourceContestId: new ObjectId(),
            snapshot: ledoSnapshot,
            startAt,
            endAt,
            unlocked: true,
        });
        const pdict = { 101: { docId: 101, title: 'P101', nSubmit: 0, nAccept: 0, config: { maxScore: 20 } } };
        const header = await contestModel.RULES.ledo.scoreboardHeader(
            { isExport: false, showDisplayName: false },
            (text: string) => text,
            boardDoc,
            pdict as never,
        );
        const row = await contestModel.RULES.ledo.scoreboardRow(
            { isExport: false, showDisplayName: false },
            (text: string) => text,
            boardDoc,
            pdict as never,
            { _id: 7, uname: 'u7', mail: '', avatar: '' } as never,
            1,
            { uid: 7, score: stats.score, accept: stats.accept, time: stats.time, detail: stats.detail, journal } as never,
        );
        const total = row.find((cell) => cell.type === 'total_score')!;
        total.score = 20;
        total.value = '20/20';
        total.scorePercentage = 100;
        const rows = [header, row];
        annotateScoreboardPercentages(boardDoc, rows, pdict);
        const problemCell = rows[1].find((cell) => cell.type === 'record')!;
        assert.equal(problemCell.value, '20');
        assert.equal(problemCell.scorePercentage, 100);
        assert.equal(total.scorePercentage, 100);
    });

    it('VirtualContestScoreboardHandler annotates scorePercentage for configured non-100 rawMax sets without clobbering total_score (#857 P1-3)', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const handlerPath = require.resolve('../src/handler/virtual-contest.ts');
        const prevCache = require.cache[handlerPath];
        const tid = new ObjectId();
        const startAt = at(20_000);
        const endAt = at(23_600);
        const snapshot = {
            rule: 'ioi' as const,
            title: 'Configured VP',
            langs: ['cc'],
            pids: [101],
            score: { 101: 100 },
            setPoints: { 101: { rawMax: 20, points: 20 } },
            judgedPids: [101],
            setCodePolicy: 'highest' as const,
            setLate: { enabled: false as const },
            sourceBeginAt: at(1000),
            sourceEndAt: at(4600),
            durationMs: 3_600_000,
            lockOffsetMs: null,
        };
        const attempt = {
            _id: new ObjectId(),
            domainId: 'test',
            sourceContestId: tid,
            uid: 7,
            status: 'ended' as const,
            startAt,
            endAt,
            endedAt: at(21_000),
            cancelledAt: null,
            voidedAt: null,
            firstRecordAt: at(20_100),
            snapshot,
            journal: [{ rid: ridAt(20_100), pid: 101, status: STATUS.STATUS_ACCEPTED, score: 20, judgeMaxScore: 20 }],
            score: 20,
            maxPoints: 20,
            accept: 1,
            time: 100,
            detail: { 101: { pid: 101, score: 20, rid: ridAt(20_100), status: STATUS.STATUS_ACCEPTED } },
            rev: 1,
            createdAt: startAt,
        };
        const contestModel = require('../src/model/contest') as typeof import('../src/model/contest');
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === handlerPath) {
                if (request === '../service/server') {
                    return { param: () => () => {}, Types: {} };
                }
                if (request === './contest') {
                    return { ContestDetailBaseHandler: class {}, requireContestViewUnlessEditor: () => {} };
                }
                if (request === '../model/contest') return contestModel;
                if (request === '../model/virtual-contest') {
                    return {
                        canManageVirtualContest: () => true,
                        virtualContestService: {
                            getOfficialAttempt: async () => attempt,
                            listByContest: async () => [attempt],
                            boardAttempts: (rows: unknown[]) => rows,
                        },
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            PROJECTION_CONTEST_LIST: [],
                            getList: async () => ({ 101: { docId: 101, title: 'P101', nSubmit: 0, nAccept: 0, config: { maxScore: 20 } } }),
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: { getListForRender: async () => ({ 7: { _id: 7, uname: 'u7', mail: '', avatar: '' } }) },
                    };
                }
                if (request === '../lib/set-problem-access') {
                    return { projectCurrentSetTdoc: async (doc: unknown) => doc };
                }
                if (request === '../model/virtual-contest-replay') return { readContestReplay: async () => ({}) };
                if (request === '../model/record') return { __esModule: true, default: {} };
                if (request === '../model/oplog') return { log: async () => {} };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[handlerPath];
            const { VirtualContestScoreboardHandler } = require(handlerPath) as typeof import('../src/handler/virtual-contest');
            const cfg = createDraftConfig('contest');
            cfg.publication = 'published';
            const handler = Object.assign(Object.create(VirtualContestScoreboardHandler.prototype), {
                domain: { _id: 'test' },
                user: { _id: 7, hasPerm: () => true, hasPriv: () => true, own: () => true },
                tdoc: {
                    domainId: 'test',
                    docId: tid,
                    rule: 'ioi',
                    pids: [101],
                    score: { 101: 100 },
                    beginAt: at(1000),
                    endAt: at(4600),
                    setConfig: cfg,
                    setPoints: { 101: { rawMax: 20, points: 20 } },
                },
                response: { addHeader() {}, body: null as Record<string, unknown> | null, template: '' },
                checkPriv() {},
                authoritativeDomainId: () => 'test',
                translate: (text: string) => text,
            });
            await handler.get('test', tid);
            const rows = (handler.response.body as { rows: Array<Array<{ type: string; value?: unknown; scorePercentage?: number }>> }).rows;
            const totalCell = rows[1].find((cell) => cell.type === 'total_score')!;
            const problemCell = rows[1].find((cell) => cell.type === 'record')!;
            assert.equal(totalCell.value, '20/20');
            assert.equal(totalCell.scorePercentage, 100);
            assert.equal(problemCell.value, '20');
            assert.equal(problemCell.scorePercentage, 100);
        } finally {
            Module._load = originalLoad;
            if (prevCache) require.cache[handlerPath] = prevCache;
            else delete require.cache[handlerPath];
        }
    });

    it('filters virtual-contest-replay loadSource to { uid: { $gt: 1 }, attend: 1 } for configured sets while keeping legacy query unchanged (#857 P2-5)', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const replayPath = require.resolve('../src/model/virtual-contest-replay.ts');
        const prevCache = require.cache[replayPath];
        const statusQueries: Record<string, unknown>[] = [];
        const tid = new ObjectId();
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === replayPath) {
                if (request === './contest') {
                    return {
                        RULES: {
                            ioi: {
                                stat: () => ({ score: 0, accept: 0, time: 0, detail: {} }),
                                scoreboardHeader: () => [],
                                scoreboardRow: () => [],
                            },
                        },
                        isLocked: () => false,
                        getScoreboardStudentNames: async () => ({}),
                        getMultiStatus: (_domainId: string, query: Record<string, unknown>) => {
                            statusQueries.push(query);
                            return { project: () => ({ toArray: async () => [] }) };
                        },
                    };
                }
                if (request === './set-round') return { loadReplayRounds: async () => new Map() };
                if (request === '../lib/set-paper-facts') return { judgedProblemIds: () => new Set([1]), loadPaperProblemFacts: async () => new Map([[1, { kind: 'programming', judged: true, rawMax: 100 }]]) };
                if (request === '../lib/set-permissions') return { canUseSetCapability: async () => true };
                if (request === './problem') return { __esModule: true, default: { getMulti: () => ({ toArray: async () => [{ docId: 1, problemKind: 'programming' }] }) } };
                if (request === './user') return { __esModule: true, default: { getListForRender: async () => ({}) } };
                if (request === './virtual-contest') return { virtualContestService: { listReplayOpponents: async () => [] } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[replayPath];
            const { readContestReplay } = require(replayPath) as typeof import('../src/model/virtual-contest-replay');
            const { buildVirtualContestSnapshot } = require('../src/lib/virtual-contest') as typeof import('../src/lib/virtual-contest');
            const cfg = createDraftConfig('contest');
            cfg.publication = 'published';
            const configuredTdoc = {
                domainId: 'test', docId: tid, rule: 'ioi', title: 'S', pids: [1], score: { 1: 100 },
                beginAt: at(1000), endAt: at(4600), setConfig: cfg, setPoints: { 1: { rawMax: 100, points: 100 } },
            } as unknown as Tdoc;
            const cfgSnap = buildVirtualContestSnapshot(configuredTdoc);
            const makeMine = (snapshot: typeof cfgSnap) => ({
                _id: new ObjectId(), domainId: 'test', sourceContestId: tid, uid: 7, status: 'ended' as const,
                startAt: at(10_000), endAt: at(13_600), endedAt: at(12_000), cancelledAt: null, voidedAt: null,
                firstRecordAt: null, snapshot, journal: [], rev: 1, createdAt: at(10_000),
            });
            await readContestReplay(configuredTdoc, makeMine(cfgSnap), { _id: 7 } as never, 1000, at(15_000));
            assert.deepEqual(statusQueries[0], { docId: tid, uid: { $gt: 1 }, attend: 1 });

            const legacyTid = new ObjectId();
            const legacyTdoc = {
                domainId: 'test', docId: legacyTid, rule: 'ioi', title: 'L', pids: [1], score: { 1: 100 },
                beginAt: at(1000), endAt: at(4600),
            } as unknown as Tdoc;
            const legacySnap = buildVirtualContestSnapshot(legacyTdoc);
            await readContestReplay(legacyTdoc, makeMine(legacySnap), { _id: 7 } as never, 1000, at(15_000));
            assert.deepEqual(statusQueries[1], { docId: legacyTid });
        } finally {
            Module._load = originalLoad;
            if (prevCache) require.cache[replayPath] = prevCache;
            else delete require.cache[replayPath];
        }
    });

    it('settles expired open rounds and honors live.maxPoints/setRoundId in course-portrait-data (#857 P1-1 & P1-2)', async () => {
        const Module = require('node:module');
        const originalLoad = Module._load;
        const portraitDataPath = require.resolve('../src/model/course-portrait-data.ts');
        const prevCache = require.cache[portraitDataPath];
        const tid1 = new ObjectId();
        const tid2 = new ObjectId();
        const tidAcm = new ObjectId();
        const r1Id = new ObjectId();
        const r2Id = new ObjectId();
        const lockedId = new ObjectId();
        const dirtyId = new ObjectId();
        const acmR1Id = new ObjectId();
        const acmR2Id = new ObjectId();
        const now = Date.now();
        const pastBegin = new Date(now - 7_200_000);
        const pastEnd = new Date(now - 3_600_000);
        const mkCfg = (pick: 'last_round' | 'highest_total', codePolicy: 'highest' | 'acm' = 'highest') => {
            const cfg = createDraftConfig('homework');
            cfg.publication = 'published';
            cfg.settings.codePolicy = codePolicy;
            cfg.settings.retake = { ...cfg.settings.retake, extra: 1, pick };
            return cfg;
        };
        const cdocExpiredOpen = {
            domainId: 'test', docId: tid1, docType: 30, rule: 'homework', title: 'Expired Open',
            pids: [1], setPoints: { 1: { rawMax: 100, points: 100 } },
            beginAt: pastBegin, endAt: pastEnd, setConfig: mkCfg('last_round'),
        };
        const cdocUnboundedLive = {
            domainId: 'test', docId: tid2, docType: 30, rule: 'homework', title: 'Unbounded Locked',
            pids: [1], setPoints: { 1: { rawMax: 20, points: 20 } },
            beginAt: pastBegin, endAt: pastEnd, setConfig: mkCfg('highest_total'),
        };
        const cdocAcm = {
            domainId: 'test', docId: tidAcm, docType: 30, rule: 'contest', title: 'ACM Live Round',
            pids: [1, 2, 3, 4], beginAt: pastBegin, endAt: pastEnd, setConfig: mkCfg('highest_total', 'acm'),
        };
        const allRounds = [
            // P1-1: R1 closed (40) vs R2 open-but-expired (100) -> last_round must pick R2 = 100/100 = 1.0
            { _id: r1Id, domainId: 'test', tid: tid1, participantKey: 'u:10', roundNo: 1, state: 'closed', startedAt: pastBegin, closedAt: pastEnd, paperPids: [1], total: 40, accept: 0, scoreRevision: 1 },
            { _id: r2Id, domainId: 'test', tid: tid1, participantKey: 'u:10', roundNo: 2, state: 'open', startedAt: pastBegin, closedAt: null, paperPids: [1], total: 100, accept: 1, scoreRevision: 1 },
            // P1-2A: R1 locked (total 80, unbounded) vs R2 dirty (stale total 90, maxPoints 20) -> live selects R1 with maxPoints=undefined -> must yield null, NOT 80/20=1.0
            { _id: lockedId, domainId: 'test', tid: tid2, participantKey: 'u:10', roundNo: 1, state: 'closed', startedAt: pastBegin, closedAt: pastEnd, paperPids: [1], total: 80, accept: 0, legacy: { scoreLocked: true } },
            { _id: dirtyId, domainId: 'test', tid: tid2, participantKey: 'u:10', roundNo: 2, state: 'closed', startedAt: pastBegin, closedAt: pastEnd, paperPids: [1], total: 90, accept: 0, scoreDirty: true, scoreRevision: 1 },
            // P1-2B: ACM R1 (2 pids, stale accept 1) vs R2 (4 pids, dirty) -> live selects R2 (accept 2 of 4 -> 0.5, NOT 2/2 = 1.0!)
            { _id: acmR1Id, domainId: 'test', tid: tidAcm, participantKey: 'u:10', roundNo: 1, state: 'closed', startedAt: pastBegin, closedAt: pastEnd, paperPids: [1, 2], total: 0, accept: 1, scoreRevision: 1 },
            { _id: acmR2Id, domainId: 'test', tid: tidAcm, participantKey: 'u:10', roundNo: 2, state: 'closed', startedAt: pastBegin, closedAt: pastEnd, paperPids: [1, 2, 3, 4], total: 0, accept: 0, scoreDirty: true, scoreRevision: 1 },
        ];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === portraitDataPath) {
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => ({
                                find: () => ({
                                    sort: () => ({ toArray: async () => (name === 'contest.rounds' ? allRounds : []) }),
                                    toArray: async () => [],
                                }),
                                aggregate: () => ({ toArray: async () => [] }),
                            }),
                        },
                    };
                }
                if (request === './set-round') {
                    return {
                        readSetScoreboardParticipants: async (cdoc: { docId: ObjectId }) => {
                            if (cdoc.docId.equals(tid2)) {
                                return new Map([['u:10', { score: 80, accept: 0, maxPoints: undefined, setRoundId: lockedId }]]);
                            }
                            if (cdoc.docId.equals(tidAcm)) {
                                return new Map([['u:10', { score: 0, accept: 2, setRoundId: acmR2Id }]]);
                            }
                            return new Map();
                        },
                    };
                }
                if (request === './contest') {
                    return {
                        getMulti: () => ({ toArray: async () => [cdocExpiredOpen, cdocUnboundedLive, cdocAcm] }),
                    };
                }
                if (request === './document') return { TYPE_CONTEST: 30, getMultiStatus: () => ({ project: () => ({ toArray: async () => [] }) }) };
                if (request === './record') {
                    return {
                        __esModule: true,
                        default: {
                            coll: {
                                aggregate: () => ({ toArray: async () => [] }),
                                find: () => ({ project: () => ({ toArray: async () => [] }), toArray: async () => [] }),
                            },
                        },
                    };
                }
                if (request === './problem') return { __esModule: true, default: {} };
                if (request === './user') return { __esModule: true, default: { getListForRender: async () => ({ 10: { uname: 's10' } }) } };
                if (request === '../service/student-directory') {
                    return {
                        StudentDirectoryUnavailableError: class extends Error {},
                        studentDirectory: () => ({
                            findBoundStudentsByGroupIds: async () => [{ boundUserId: 10, studentId: 'S10', realName: 'Student10' }],
                            findStudentsByUserIds: async () => ({ 10: { studentId: 'S10', realName: 'Student10' } }),
                        }),
                    };
                }
                if (request === '../lib/container-visibility') {
                    return { loadTeacherContainerScope: async () => ({}), teacherSeesContest: () => true };
                }
                if (request === '../lib/set-paper-facts') {
                    return { loadPaperProblemFacts: async () => new Map([[1, { kind: 'programming', judged: true, rawMax: 100 }]]) };
                }
                if (request === '../lib/teach-permissions') return { canManageTeachContainer: async () => true };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[portraitDataPath];
            const { collectCoursePortraitData } = require(portraitDataPath) as typeof import('../src/model/course-portrait-data');
            const data = await collectCoursePortraitData({
                domainId: 'test',
                course: { domainId: 'test', docId: new ObjectId(), owner: 1, maintainer: [], courseGroupIds: [new ObjectId()] } as never,
                sources: [
                    { tid: tid1.toHexString(), optional: false },
                    { tid: tid2.toHexString(), optional: false },
                    { tid: tidAcm.toHexString(), optional: false },
                ],
                now: new Date(now),
            });
            const byTid = new Map(data.engineSources.map((src) => [src.tid, src]));
            // P1-1: expired open R2 (100) wins over R1 (40)
            assert.equal(byTid.get(tid1.toHexString())?.scoresByUid.get(10), 1);
            // P1-2A: live.maxPoints === undefined -> score ratio MUST be null (never fallback to stale R2 maxPoints=20)
            assert.equal(byTid.get(tid2.toHexString())?.scoresByUid.get(10), null);
            // P1-2B: ACM uses live.setRoundId (R2 with 4 pids) -> 2/4 = 0.5 (NOT R1 2/2 = 1.0)
            assert.equal(byTid.get(tidAcm.toHexString())?.scoresByUid.get(10), 0.5);
        } finally {
            Module._load = originalLoad;
            if (prevCache) require.cache[portraitDataPath] = prevCache;
            else delete require.cache[portraitDataPath];
        }
    });

    it('RecordDetailHandler?rev=<historyId> omits current rdoc.judgeMaxScore when merging historical revision (#854 P1-3)', async () => {
        const fs = require('node:fs') as typeof import('node:fs');
        const path = require('node:path') as typeof import('node:path');
        const { omit } = require('lodash') as typeof import('lodash');
        // Verify exact source expression in handler/record.ts AND verify merge semantics directly
        const source = fs.readFileSync(path.resolve(__dirname, '../src/handler/record.ts'), 'utf8');
        assert.match(source, /omit\(rdoc,\s*\['judgeMaxScore'\]\),\s*\.\.\.omit\(await record\.collHistory\.findOne\(\{\s*_id:\s*rev\s*\}\),\s*\['_id'\]\)/);

        const currentDoc = { _id: new ObjectId(), score: 20, judgeMaxScore: 20, status: STATUS.STATUS_ACCEPTED };
        const legacyHistoryDoc = { _id: new ObjectId(), score: 80, status: STATUS.STATUS_WRONG_ANSWER };
        const mergedLegacy = { ...omit(currentDoc, ['judgeMaxScore']), ...omit(legacyHistoryDoc, ['_id']), progress: null };
        assert.equal(mergedLegacy.score, 80);
        assert.equal('judgeMaxScore' in mergedLegacy, false);

        const newHistoryDoc = { _id: new ObjectId(), score: 25, judgeMaxScore: 25, status: STATUS.STATUS_ACCEPTED };
        const mergedNew = { ...omit(currentDoc, ['judgeMaxScore']), ...omit(newHistoryDoc, ['_id']), progress: null };
        assert.equal(mergedNew.score, 25);
        assert.equal(mergedNew.judgeMaxScore, 25);
    });
});
