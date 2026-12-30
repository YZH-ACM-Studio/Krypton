import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS } from '@hydrooj/common';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

const Module = require('module');
const originalLoad = Module._load;
let container: any;
let status: any;
let scope = true;
let homeworkAllowed = true;
let watched = true;
let visible = true;
let client = false;
let saveError: Error | null = null;
let accepted = false;
let acceptanceError: Error | null = null;
const calls: string[] = [];
const round = { _id: new ObjectId(), roundNo: 1, state: 'open', startedAt: new Date(), paperPids: [1], closedAt: null };
const contest = {
    get: async (domain: string, tid: ObjectId) => {
        expect(domain).to.equal('test');
        expect(tid.equals(container.docId)).to.equal(true);
        return container;
    },
    getStatus: async () => status,
    requirePublishedForStudent: () => {},
    isClientRequired: () => container.clientRequired === true,
    isClientFinished: (s: any) => s?.clientFinished === true,
    studentRecordHitsContestScope: async () => scope,
    attend: async () => { calls.push('attend'); status = { attend: 1 }; },
    persistSetParticipantStatus: async () => { calls.push('status'); },
};
const roundModel = {
    participantKey: (uid: number) => `u:${uid}`,
    openOrResumeRound: async (_req?: unknown) => { calls.push('open'); return round; },
    readParticipantRound: async (_d: string, _t: ObjectId, _u: number, _team: unknown, id?: ObjectId) => !id || id.equals(round._id) ? round : null,
    saveOfficialKind: async (_req?: unknown) => {
        calls.push('save');
        if (saveError) throw saveError;
        return { changed: [1], unchanged: [], versions: { 1: 1 } };
    },
    wasOfficialSaveAccepted: async (request: { domainId: string; tid: ObjectId; uid: number; roundId: ObjectId; operationId: string }) => {
        expect(request.domainId).to.equal('test');
        expect(request.tid.equals(container.docId)).to.equal(true);
        expect(request.uid).to.equal(7);
        expect(request.roundId.equals(round._id)).to.equal(true);
        expect(request.operationId).to.equal('save-0001');
        if (acceptanceError) throw acceptanceError;
        return accepted;
    },
    projectParticipantStatus: async () => ({}),
    handInRound: async () => { calls.push('close'); },
};
class FakeHandler {
    checkPriv(priv: number) { expect(priv).to.equal(PRIV.PRIV_USER_PROFILE); }
    resolveErrorTransport(error: Error) { return { error: { message: error.message } }; }
}
const routes = new Map<string, any>();
Module._load = function load(request: string, parent: NodeModule, main: boolean) {
    if (request === '../model/contest') return contest;
    if (request === '../model/set-round') return roundModel;
    if (request === '../model/contest-team') return { getTeamByMember: async () => null };
    if (request === '../model/contest-participation') return { getParticipationMode: () => 'individual', isTeamBatchFinalizationPending: () => false };
    if (request === '../model/problem') {
        const mockProblem = { problemKind: 'single', config: { type: 'objective', answers: { q1: ['A', 100] } } };
        return {
            __esModule: true,
            default: {
                getMulti: (_domain: string, query: { docId: { $in: number[] } }) => ({
                    toArray: async () => query.docId.$in.map((docId) => ({ docId, problemKind: 'programming' })),
                }),
                get: async () => mockProblem,
                getList: async (_domainId: string, pids: number[]) => Object.fromEntries(pids.map((pid) => [pid, { docId: pid, ...mockProblem }])),
            },
        };
    }
    if (request === '../model/homework-access') return { assertHomeworkAccess: async () => { if (!homeworkAllowed) throw new Error('homework denied'); } };
    if (request === './container-visibility') return { decideContainerVisibility: async () => { if (!visible) throw new Error('hidden'); } };
    if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => { if (!watched) throw new Error('video incomplete'); } };
    if (request === '../model/exam-control') {
        return {
            resolveContestAfterDeadlineState: async (_d: string, _t: ObjectId, _now: Date, doc: { endAt: Date }) => ({
                open: false,
                bufferEndAt: doc.endAt,
                blockingCount: 1,
                latestBlockingDeadline: null,
            }),
            hasActiveExtendedRoundForUser: async () => false,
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
        };
    }
    if (request === '../lib/set-student-state') {
        const parseOne = (source: unknown): number | undefined => {
            if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
            const raw = (source as Record<string, unknown>).expectedControlVersion;
            if (raw === undefined || raw === null || raw === '') return undefined;
            const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
            if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('expectedControlVersion invalid');
            return parsed;
        };
        return {
            loadSetStudentState: async () => ({ round, answers: [] }),
            setAnswerResponse: () => ({ drafts: [] }),
            parseOptionalExpectedControlVersion: (body: unknown, query?: unknown) => {
                const a = parseOne(body);
                const b = parseOne(query);
                if (a !== undefined && b !== undefined && a !== b) throw new Error('expectedControlVersion mismatch');
                return a ?? b;
            },
        };
    }
    if (request === '../lib/vigil-integration-attendance') {
        return { confirmVigilContestAttendance: async () => { calls.push('client-attend'); } };
    }
    if (request === '../service/server') return { Handler: FakeHandler };
    return originalLoad.call(this, request, parent, main);
};
let register: (ctx: any) => Promise<void>;
try {
    register = require('../src/handler/set-answer.ts').apply;
} finally {
    Module._load = originalLoad;
}

function handler(name: string, body: object = {}) {
    const Class = routes.get(name);
    const instance = new Class();
    instance.domain = { _id: 'test' };
    instance.request = { params: { tid: container.docId.toHexString() }, body, method: 'post' };
    instance.args = { domainId: 'forged', tid: new ObjectId().toHexString() };
    instance.response = {};
    instance.session = {};
    instance.user = { _id: 7, group: [], own: () => false, hasPriv: () => false,
        hasPerm: (permission: bigint) => permission === PERM.PERM_ATTEND_CONTEST || permission === PERM.PERM_ATTEND_HOMEWORK };
    return instance;
}
async function denied(work: () => Promise<unknown>) {
    let failed = false;
    try {
        await work();
    } catch {
        failed = true;
    }
    expect(failed).to.equal(true);
    expect(calls).to.deep.equal([]);
}
beforeEach(async () => {
    await register({ Route: (name: string, _path: string, Class: unknown) => routes.set(name, Class) });
    const cfg = createDraftConfig('exam');
    container = { domainId: 'test', docId: new ObjectId(), rule: 'exam', pids: [1],
        beginAt: new Date(Date.now() - 1000), endAt: new Date(Date.now() + 60000),
        setConfig: { ...cfg, publication: 'published' } };
    status = null;
    scope = true;
    homeworkAllowed = true;
    watched = true;
    visible = true;
    client = false;
    saveError = null;
    accepted = false;
    acceptanceError = null;
    calls.length = 0;
    global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
    (global.Hydro.model as unknown as Record<string, unknown>).vigilguard = {
        clientSessionKeyFromSession: () => 'session', isValidClientSessionForContest: async () => client,
    };
});

describe('registered formal-round route boundaries', () => {
    it('uses the route/domain target and checks gates before opening or attending', async () => {
        await handler('set_round_start_paper').post();
        expect(calls).to.deep.equal(['open', 'attend', 'status']);
    });
    it('blocks missing attend permission before any write', async () => {
        const h = handler('set_round_start_paper');
        h.user.hasPerm = () => false;
        await denied(() => h.post());
    });
    it('blocks audience, visibility and course gate failures before any write', async () => {
        scope = false;
        await denied(() => handler('set_round_start_paper').post());
        scope = true; visible = false;
        await denied(() => handler('set_round_start_paper').post());
        visible = true; watched = false;
        await denied(() => handler('set_round_start_paper').post());
    });
    it('requires invitation attendance and a live bound Client session', async () => {
        container._code = 'secret';
        await denied(() => handler('set_round_start_paper').post());
        status = { attend: 1 }; container.clientRequired = true;
        await denied(() => handler('set_round_start_paper').post());
        client = true;
        await handler('set_round_start_paper').post();
        expect(calls).to.deep.equal(['open', 'client-attend', 'status']);
    });
    it('does not let save, hand-in or answer reads bypass the same gate', async () => {
        scope = false;
        await denied(() => handler('set_round_save_paper', { roundId: round._id.toHexString(), kind: 'single',
            operationId: 'save-0001', items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }] }).post());
        await denied(() => handler('set_round_hand_in_paper', { roundId: round._id.toHexString() }).post());
        await denied(() => handler('set_round_answers_paper').get());
    });
    it('refreshes feedback only for the participant’s current paper and honors the latest release and detail policy', async () => {
        const settings = container.setConfig.settings;
        settings.feedback.code = { when: 'after_release', reveal: 'full', afterDeadline: 'same' };
        const read = async (feedbackPid: string) => {
            const h = handler('set_round_answers_paper');
            h.args.feedbackPid = feedbackPid;
            await h.get();
            return h.response.body;
        };
        await denied(() => read('2'));
        await denied(() => read('1.5'));
        expect(await read('1')).to.deep.equal({
            roundId: round._id.toHexString(), pid: 1, feedback: { score: false, verdict: false, details: false },
        });
        settings.feedback.gradesReleased = true;
        expect((await read('1')).feedback).to.deep.equal({ score: true, verdict: true, details: true });
        settings.experience = { ...SET_EXPERIENCE_DEFAULTS, hideTestCases: true };
        expect((await read('1')).feedback).to.deep.equal({ score: true, verdict: true, details: false });
        scope = false;
        await denied(() => read('1'));
    });
    it('supports a homework preset on the Client paper alias and retains homework scope', async () => {
        container.setConfig = { ...createDraftConfig('homework'), publication: 'published' };
        container.rule = 'homework';
        homeworkAllowed = false;
        await denied(() => handler('set_round_start_paper').post());
        homeworkAllowed = true;
        await handler('set_round_start_paper').post();
        expect(calls).to.deep.equal(['open', 'attend', 'status']);
    });
    it('requires an explicit confirmed operation for a Vigil hand-in', async () => {
        const endpoint = handler('set_round_hand_in_paper', { roundId: round._id.toHexString() });
        endpoint.session.examSessionId = 'vigil.3';
        await denied(() => endpoint.post());
    });

    it('rejects a stale tab hand-in and does not return hidden scores on success', async () => {
        await denied(() => handler('set_round_hand_in_paper', { roundId: new ObjectId().toHexString() }).post());
        const handInArgs: unknown[] = [];
        const prevHandIn = roundModel.handInRound;
        roundModel.handInRound = async (...args: unknown[]) => {
            handInArgs.push(args);
            return prevHandIn();
        };
        try {
            const h = handler('set_round_hand_in_paper', { roundId: round._id.toHexString(), expectedControlVersion: 2 });
            await h.post();
            expect(h.response.body).to.deep.equal({ closed: true, roundId: round._id.toHexString() });
            expect(handInArgs).to.have.length(1);
            expect((handInArgs[0] as unknown[])[4]).to.deep.equal({ closeReason: 'student_hand_in', expectedControlVersion: 2 });
        } finally {
            roundModel.handInRound = prevHandIn;
        }
    });
    it('forwards optional expectedControlVersion on save and start without rejecting unknown-field guard', async () => {
        const seenSave: unknown[] = [];
        const seenStart: unknown[] = [];
        const prevSave = roundModel.saveOfficialKind;
        const prevOpen = roundModel.openOrResumeRound;
        roundModel.saveOfficialKind = async (req: unknown) => {
            seenSave.push(req);
            return prevSave();
        };
        roundModel.openOrResumeRound = async (req: unknown) => {
            seenStart.push(req);
            return prevOpen();
        };
        try {
            await handler('set_round_start_paper', { expectedControlVersion: 3 }).post();
            expect((seenStart[0] as { expectedControlVersion?: number }).expectedControlVersion).to.equal(3);
            await handler('set_round_save_paper', {
                roundId: round._id.toHexString(),
                kind: 'single',
                operationId: 'save-0001',
                expectedControlVersion: 4,
                items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }],
            }).post();
            expect((seenSave[0] as { expectedControlVersion?: number }).expectedControlVersion).to.equal(4);
        } finally {
            roundModel.saveOfficialKind = prevSave;
            roundModel.openOrResumeRound = prevOpen;
        }
    });
    it('confirms an unaccepted save rejection so local edits can be discarded or corrected', async () => {
        saveError = new Error('answer version conflict');
        const h = handler('set_round_save_paper', { roundId: round._id.toHexString(), kind: 'single',
            operationId: 'save-0001', items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }] });
        await h.post();
        expect(h.response.body).to.deep.equal({ accepted: false, error: { message: 'answer version conflict' } });
        expect(calls).to.deep.equal(['save']);
    });
    it('accepts another student while the first student is still waiting for the updated grade', async () => {
        const body = { roundId: round._id.toHexString(), kind: 'single', operationId: 'save-0101',
            items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }] };
        let ready!: () => void;
        let release!: () => void;
        const projecting = new Promise<void>((resolve) => { ready = resolve; });
        const delay = new Promise<void>((resolve) => { release = resolve; });
        const original = roundModel.projectParticipantStatus;
        roundModel.projectParticipantStatus = async () => {
            roundModel.projectParticipantStatus = original;
            ready();
            await delay;
            return {};
        };
        const first = handler('set_round_save_paper', body).post();
        let timeout: ReturnType<typeof setTimeout>;
        try {
            await projecting;
            const second = handler('set_round_save_paper', { ...body, operationId: 'save-0102' });
            second.user._id = 8;
            await Promise.race([second.post(), new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('another student is waiting for the first projection')), 1000);
            })]);
            expect(calls.filter((call) => call === 'save')).to.have.length(2);
        } finally {
            clearTimeout(timeout);
            release();
            roundModel.projectParticipantStatus = original;
            await first;
        }
    });
    it('keeps accepted operations and failed acceptance lookups uncertain for exact-request retry', async () => {
        const body = { roundId: round._id.toHexString(), kind: 'single',
            operationId: 'save-0001', items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }] };
        saveError = new Error('projection interrupted');
        accepted = true;
        let failure: unknown;
        try {
            await handler('set_round_save_paper', body).post();
        } catch (error) {
            failure = error;
        }
        expect(failure).to.equal(saveError);
        accepted = false;
        acceptanceError = new Error('acceptance query failed');
        try {
            await handler('set_round_save_paper', body).post();
        } catch (error) {
            failure = error;
        }
        expect(failure).to.equal(acceptanceError);
        expect(calls).to.deep.equal(['save', 'save']);
    });
});

it('allows view-only students to start but rejects answer writes', async () => {
    container.setConfig.settings.authorization = { defaults: { ...SET_DEFAULT_PERMISSIONS, problems: 'view' }, groups: [] };
    const start = handler('set_round_start_paper');
    await start.post();
    expect(calls).to.include('open');
    calls.length = 0;
    await denied(() => handler('set_round_save_paper', { roundId: round._id.toHexString(), kind: 'single', operationId: 'save-0001', items: [{ pid: 1, body: { q1: 'A' }, baseVersion: 0 }] }).post());
});
