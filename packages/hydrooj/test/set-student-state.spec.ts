import { after, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig, NO_NETWORK_WAIT, roundEffectiveEnd, SET_DEFAULT_PERMISSIONS, type OfficialAnswer, type SetSettings } from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import type { RoundDoc } from '../src/model/set-round';
import type { SetWorkspace } from '../src/lib/set-workspace';
import { setWorkspaceResponse } from '../src/lib/set-workspace-response';

const Module = require('module');
const originalLoad = Module._load;
let rows: RoundDoc[];
let answers: OfficialAnswer[];
let tdoc: Tdoc;
let afterDeadlineOpen = false;
let studentGroupIds: ObjectId[] = [];
const problems = new Map<number, object>();
const records = [{ pid: 2, status: 1 }];
const examControlId = require.resolve('../src/model/exam-control.ts');
const prevExamControl = require.cache[examControlId];
const realComputeEffectiveNetworkWait = (require('../src/model/exam-control.ts') as typeof import('../src/model/exam-control')).computeEffectiveNetworkWait;
const defaultParticipantControl = () => ({
    firstEnteredAt: null,
    paused: false,
    pausedAt: null,
    pausedBy: null,
    controlVersion: 0,
    networkWait: { ...NO_NETWORK_WAIT },
    vigilSync: null,
    roundFeedbackFacts: {},
});
require.cache[examControlId] = {
    id: examControlId,
    filename: examControlId,
    loaded: true,
    exports: {
        getParticipantControl: async () => defaultParticipantControl(),
        computeEffectiveNetworkWait: realComputeEffectiveNetworkWait,
        resolveContestAfterDeadlineState: async (_d: string, _tid: ObjectId, _now: Date, doc: Tdoc) => ({
            open: afterDeadlineOpen,
            bufferEndAt: doc.endAt,
            blockingCount: afterDeadlineOpen ? 0 : 1,
            latestBlockingDeadline: null,
        }),
        isRoundActiveAt: (settings: SetSettings, formalEnd: Date, round: RoundDoc | null, now: Date) =>
            Boolean(round && round.state === 'open' && now < roundEffectiveEnd(settings, formalEnd, round)),
    },
} as NodeModule;
after(() => {
    if (prevExamControl) require.cache[examControlId] = prevExamControl;
    else delete require.cache[examControlId];
});
Module._load = function load(request: string, parent: NodeModule, main: boolean) {
    if (parent.filename.endsWith('/set-permissions.ts') && request === '../service/student-directory') {
        return { studentDirectory: () => ({ findStudentByUserId: async () => ({ groupIds: studentGroupIds }) }) };
    }
    if (parent.filename.endsWith('/set-student-state.ts')) {
        if (request === '../model/set-round') {
            return { participantKey: (uid: number) => `u:${uid}`, settleParticipantRounds: async () => rows, getOfficialAnswers: async () => answers };
        }
        if (request === '../model/problem') return { __esModule: true, default: { getList: async (_d: string, pids: number[]) => Object.fromEntries(pids.map((pid) => [pid, problems.get(pid)])) } };
        if (request === '../model/record') {
            return { __esModule: true, default: { coll: { find: (filter: { domainId: string; setRoundId: ObjectId }) => {
                expect(filter.domainId).to.equal('test');
                expect(filter.setRoundId.equals(rows[rows.length - 1]._id)).to.equal(true);
                return { project() { return this; }, toArray: async () => records };
            } } } };
        }
    }
    return originalLoad.call(this, request, parent, main);
};
let loadState: typeof import('../src/lib/set-student-state').loadSetStudentState;
let response: typeof import('../src/lib/set-student-state').setAnswerResponse;
try {
    ({ loadSetStudentState: loadState, setAnswerResponse: response } = require('../src/lib/set-student-state.ts'));
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    const config = createDraftConfig('exam');
    config.publication = 'published';
    config.settings.feedback.objective.when = 'after_release';
    tdoc = { _id: new ObjectId(), domainId: 'test', docId: new ObjectId(), docType: 30, owner: 1,
        title: 'Set', content: '', rule: 'exam', pids: [1, 2], duration: 0, attend: 1,
        beginAt: new Date(Date.now() - 60000), endAt: new Date(Date.now() + 3600000), setConfig: config };
    rows = [{ _id: new ObjectId(), domainId: 'test', tid: tdoc.docId, participantKey: 'u:7', roundNo: 1,
        state: 'open', startedAt: tdoc.beginAt, closedAt: null, paperPids: [1, 2], total: 150, passed: false,
        detail: { 1: { pid: 1, score: 100, status: 1 }, 2: { pid: 2, score: 50, status: 2 } } }];
    answers = [{ pid: 1, body: { q1: 'A' }, acceptedAt: new Date(), version: 6, operationId: 'save-0001', rawScore: 100,
        status: 1, judgeResult: { q1: 'correct' } }];
    problems.set(1, { problemKind: 'single', config: { maxScore: 100, type: 'objective', answers: { q1: ['PRIVATE-ANSWER', 100] } } });
    problems.set(2, { problemKind: 'programming', config: { maxScore: 100, type: 'default' } });
    afterDeadlineOpen = false;
    studentGroupIds = [];
});

describe('formal workspace and reload projection', () => {
    it('reloads official answers and versions while concealing unreleased results and aggregate totals', async () => {
        const state = await loadState(tdoc, 7);
        expect(response(state)).to.deep.equal({ roundId: rows[0]._id.toHexString(), roundNo: 1, closedAt: null,
            drafts: [{ pid: 1, answers: { q1: 'A' }, submittedAnswers: { q1: 'A' }, version: 6 }] });
        expect(state.officialResult).to.deep.equal({ score: null, accepted: null, showScore: false });
        expect(state.journal.get(2)?.lastScore).to.equal(50);
        expect(JSON.stringify(response(state))).not.to.contain('PRIVATE-ANSWER');
    });
    it('uses accepted judgment snapshots when grades are released', async () => {
        tdoc.setConfig.settings.feedback.gradesReleased = true;
        const state = await loadState(tdoc, 7);
        expect(state.answers[0].judgeResult).to.deep.equal({ q1: 'correct' });
        expect(state.answers[0].score).to.equal(100);
        expect(state.officialResult.score).to.equal(150);
    });
    it('exposes an unknown maximum when a locked score exceeds its current scale', async () => {
        tdoc.setConfig.settings.feedback.gradesReleased = true;
        tdoc.setPoints = { 1: { rawMax: 20, points: 20 }, 2: { rawMax: 20, points: 20 } };
        rows[0].legacy = { sourceRule: 'exam', sourceStatusId: new ObjectId(), missingRounds: 0, incompleteHistory: true, scoreLocked: true };
        const { officialResult } = await loadState(tdoc, 7);
        expect(officialResult).to.include({ score: 150, maxPoints: null });
        rows[0].maxPoints = 200;
        expect((await loadState(tdoc, 7)).officialResult.maxPoints).to.equal(200);
    });
    it('does not report an empty manual judgment as correct', async () => {
        tdoc.setConfig.settings.feedback.gradesReleased = true;
        answers[0].judgeResult = {};
        answers[0].status = 0;
        const state = await loadState(tdoc, 7);
        expect(state.answers[0]).not.to.have.property('judgeResult');
        expect(state.drafts.get(1)?.judgeResult).to.equal(null);
    });
    it('rejects answers outside the actual round and malformed stored answer bodies', async () => {
        answers[0].pid = 3;
        let error: unknown;
        try {
            await loadState(tdoc, 7);
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        answers[0].pid = 1;
        answers[0].body = { q1: { score: 100 } };
        error = undefined;
        try {
            await loadState(tdoc, 7);
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
    });
    it('keeps after_deadline feedback concealed past endAt until afterDeadlineOpen turns true and preserves extended active round under afterEnd=false', async () => {
        const pastEnd = new Date(Date.now() - 60_000);
        tdoc.endAt = pastEnd;
        tdoc.setConfig.settings.feedback.objective = { when: 'after_deadline', reveal: 'full' };
        tdoc.setConfig.settings.feedback.code = { when: 'immediate', reveal: 'verdict', afterDeadline: 'full' };
        rows[0].state = 'closed';
        rows[0].closedAt = pastEnd;
        afterDeadlineOpen = false;

        const concealed = await loadState(tdoc, 7);
        expect(concealed.afterDeadlineOpen).to.equal(false);
        expect(concealed.officialResult).to.deep.equal({ score: null, accepted: null, showScore: false });
        expect(concealed.answers[0]).not.to.have.property('judgeResult');

        afterDeadlineOpen = true;
        const revealed = await loadState(tdoc, 7);
        expect(revealed.afterDeadlineOpen).to.equal(true);
        expect(revealed.officialResult.showScore).to.equal(true);
        expect(revealed.answers[0].judgeResult).to.deep.equal({ q1: 'correct' });

        // Extended active round stays accessible even when authorization.afterEnd === false
        const extDeadline = new Date(Date.now() + 600_000);
        rows[0].state = 'open';
        rows[0].closedAt = null;
        rows[0].effectiveDeadlineAt = extDeadline;
        tdoc.setConfig.settings.authorization = {
            defaults: { ...SET_DEFAULT_PERMISSIONS, afterEnd: false },
            groups: [],
        };
        afterDeadlineOpen = false;
        const extended = await loadState(tdoc, 7);
        expect(extended.pids).to.deep.equal([1, 2]);
        expect(extended.officialRound?.effectiveDeadlineAt).to.deep.equal(extDeadline);
    });
    it('replaces legacy bootstrap objects with the explicit workspace projection', () => {
        const workspace = { groups: [{ items: [{ pid: 2 }] }], totals: { score: null } } as unknown as SetWorkspace;
        const original = { workspace, workspaceProblems: {}, langRange: {}, tsdoc: { score: 999 },
            psdict: { private: 100 }, rdict: { secret: 'answer' }, teamStatus: { score: 100 } };
        const safe = setWorkspaceResponse(tdoc, original);
        expect(Object.keys(safe)).to.have.members(['tdoc', 'workspace', 'workspaceProblems', 'langRange']);
        expect(safe.tdoc.pids).to.deep.equal([2]);
        expect(JSON.stringify(safe)).not.to.contain('secret');
    });

    it('withholds pids, answers and drafts when examControl obscurePaper is active (Q10/Q12/Q28)', async () => {
        let paused = true;
        let networkWait = { waiting: false, reason: 'none', obscurePaper: false };
        (require.cache[examControlId]!.exports as Record<string, unknown>).getParticipantControl = async () => ({
            firstEnteredAt: new Date(Date.now() - 30_000),
            paused,
            pausedAt: paused ? new Date() : null,
            pausedBy: paused ? 1 : null,
            controlVersion: 3,
            networkWait,
            vigilSync: null,
            roundFeedbackFacts: {},
        });
        // Q28: unstarted + paused -> obscurePaper = true
        rows = [];
        const preStartPaused = await loadState(tdoc, 7);
        expect(preStartPaused.pids).to.deep.equal([]);
        expect(preStartPaused.answers).to.deep.equal([]);
        expect(preStartPaused.examControl.obscurePaper).to.equal(true);
        expect(preStartPaused.examControl.canStart).to.equal(false);

        // Q1: started + ordinary pause -> obscurePaper = false, statements stay readable
        rows = [{ _id: new ObjectId(), domainId: 'test', tid: tdoc.docId, participantKey: 'u:7', roundNo: 1,
            state: 'open', startedAt: tdoc.beginAt, closedAt: null, paperPids: [1, 2], total: 150, passed: false,
            detail: { 1: { pid: 1, score: 100, status: 1 }, 2: { pid: 2, score: 50, status: 2 } } }];
        const answeringPaused = await loadState(tdoc, 7);
        expect(answeringPaused.pids).to.deep.equal([1, 2]);
        expect(answeringPaused.answers).to.have.length(1);
        expect(answeringPaused.examControl.obscurePaper).to.equal(false);
        expect(answeringPaused.examControl.canWrite).to.equal(false);

        // Q10: started + networkWait obscurePaper -> withhold statements & answers
        paused = false;
        networkWait = { waiting: true, reason: 'switch_machine_lock_pending', obscurePaper: true };
        const obscured = await loadState(tdoc, 7);
        expect(obscured.pids).to.deep.equal([]);
        expect(obscured.answers).to.deep.equal([]);
        expect(obscured.drafts.size).to.equal(0);
        expect(obscured.examControl.obscurePaper).to.equal(true);
        (require.cache[examControlId]!.exports as Record<string, unknown>).getParticipantControl = async () => defaultParticipantControl();
    });

    it('excludes STATUS_CANCELED and STATUS_IGNORED from round journal submits', async () => {
        records.splice(0, records.length,
            { pid: 2, status: 9 },
            { pid: 2, status: 30 },
            { pid: 2, status: 1 },
        );
        try {
            const state = await loadState(tdoc, 7);
            expect(state.journal.get(2)?.submits).to.equal(1);
            expect(state.journal.get(2)?.lastScore).to.equal(50);
        } finally {
            records.splice(0, records.length, { pid: 2, status: 1 });
        }
    });
});
