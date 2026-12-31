import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { contestBufferEndAt, createDraftConfig, parseLang, SET_EXPERIENCE_DEFAULTS, STATUS, type OfficialAnswer, type SetConfig } from '@hydrooj/common';
import { requirePublishedForStudent, storedSetConfigOrNull } from '../src/lib/set-publication';
import { participantKey, withSetParticipantBoundary } from '../src/lib/set-participant-boundary';
import type { RoundDoc } from '../src/model/set-round';

const hydroHost = globalThis as unknown as {
    Hydro?: { model?: Record<string, unknown> };
};
if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
if (!hydroHost.Hydro.model) hydroHost.Hydro.model = {};

const requireFromTest = createRequire(__filename);
const { PERM, PRIV } = requireFromTest('../src/model/builtin') as typeof import('../src/model/builtin');
const setting = requireFromTest('../src/model/setting') as typeof import('../src/model/setting');
const { parseProblemConfigObject, questionKindMap } = requireFromTest('../src/lib/problem-config') as typeof import('../src/lib/problem-config');
const Module = requireFromTest('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

const DOMAIN = 'system';
const CLIENT_UID = 62;
const PROBLEM_PID = 11;
const CLIENT_TID_HEX = '64b00000000000000000a5c1';
const HOUR = 60 * 60 * 1000;
const SECRET_ANSWER = 'secret-answer';

interface Actor {
    _id: number;
    uname: string;
    group: string[];
    hasPerm: (...perm: bigint[]) => boolean;
    hasPriv: (...priv: number[]) => boolean;
    own: (doc: { owner: number; maintainer?: number[] }) => boolean;
}

interface ResponseBag {
    body: Record<string, unknown>;
    redirect?: string;
    template?: string;
}

interface HandlerRequest {
    json: boolean;
    ip: string;
    method: string;
    body?: Record<string, unknown>;
    params?: Record<string, string>;
    query?: Record<string, string>;
    querystring?: string;
}

interface StatusDoc {
    issuedStatements?: Record<number, string>;
    issuedPaperPids?: number[];
    attend?: number;
    startAt?: Date | null;
    clientFinishedAt?: Date;
    paperFinalizedAt?: Date;
    examJournalAfter?: ObjectId;
    examAttemptsUsed?: number;
    examDraftsClearing?: true;
    examPaperPids?: number[];
    journal?: Array<{ pid: number; status: number; score: number }>;
}

interface ContestDoc {
    _id: ObjectId;
    docId: ObjectId;
    domainId: string;
    owner: number;
    maintainer: number[];
    title: string;
    content: string;
    rule: string;
    pids: number[];
    score?: Record<number, number>;
    beginAt: Date;
    endAt: Date;
    duration: number;
    assign: string[];
    allowPrint: boolean;
    allowSubmitByKind: boolean;
    privateFiles: unknown[];
    entryMode?: string;
    postExamBufferMinutes?: number;
    participationMode?: string;
    keepScoreboardHidden?: boolean;
    examShowVerdict?: boolean;
    allowPostContestView?: boolean;
    allowPostContestPractice?: boolean;
    allowPostContestSubmit?: boolean;
    setConfig?: SetConfig;
    legacyDeadline?: { revision: number; late: unknown };
    _code?: string;
}

interface ProblemDoc {
    domainId: string;
    docId: number;
    pid: number;
    owner: number;
    title: string;
    content: string;
    config: { type: string; answers?: Record<string, unknown>; subtasks?: Array<{ score: number; cases: Array<{ input: string; output: string }> }> };
    additional_file: Array<{ name: string }>;
    hidden?: boolean;
    problemKind?: string;
    reactions?: { up: number };
    difficulty?: number;
}

interface UrlArgs {
    query?: Record<string, unknown>;
    [key: string]: unknown;
}

type UrlFn = (name: string, ...kwargsList: UrlArgs[]) => string;

interface WorkspaceView {
    mode?: string;
    phase?: string;
    numbering?: string;
    description?: string;
    locked?: { reason: string } | null;
    paper?: { submitByKind?: boolean } | null;
    action?: { canAttend?: boolean; canStart?: boolean; canSubmit?: boolean; canFinalize?: boolean; invitationRequired?: boolean };
    student?: { name: string; studentId: string | null };
    announcements?: Array<{ content: string }>;
    urls?: Record<string, string | null>;
    groups?: Array<{ scoreEach?: number | null; items?: Array<{ pid?: number; title?: string; label?: string; score?: number; lastScore?: number | null }> }>;
    kind?: string;
    window?: { endAt?: string | null };
    clarifications?: Array<{ subject?: string }>;
    officialRound?: { id: string; roundNo: number } | null;
    totals?: { score?: number | null; maxScore?: number | null };
}

interface DetailHandler {
    domain: { _id: string };
    user: Actor;
    response: ResponseBag;
    request: HandlerRequest;
    session?: { sessionId?: string };
    tdoc: ContestDoc;
    tsdoc: StatusDoc | null;
    url: UrlFn;
    __prepare: (domainId: string, tid: ObjectId) => Promise<void>;
    get: (domainId: string, tid: ObjectId) => Promise<void>;
    after?: (domainId: string, tid: ObjectId) => Promise<void>;
}

interface PaperHandler {
    domain: { _id: string };
    user: Actor;
    response: ResponseBag;
    request: HandlerRequest;
    session?: { sessionId?: string };
    tdoc: ContestDoc;
    tsdoc: StatusDoc | null;
    tid: ObjectId;
    examPaperAdminPreview: boolean;
    url: UrlFn;
    _prepare: (domainId: string, tid: ObjectId) => Promise<void>;
    get(args: { domainId: string }): Promise<void>;
    get(domainId: string, tid: ObjectId): Promise<void>;
    post(args: { domainId: string }, pidOrKind?: number | string, answers?: string): Promise<void>;
    post(domainId: string, tid: ObjectId): Promise<void>;
}

interface ExamModeHandler {
    domain: { _id: string };
    user: Actor;
    response: ResponseBag;
    request: HandlerRequest;
    session?: { sessionId?: string; examContestId?: string };
    args?: Record<string, unknown>;
    examLoad?: { trace: string; page: number };
    after: () => void;
    post: (domainId: string, tid: ObjectId) => Promise<void>;
    url: UrlFn;
    get: (domainId: string, tid: ObjectId) => Promise<void>;
}

interface ContestModule {
    ContestDetailHandler: new () => DetailHandler;
    ContestProblemListHandler: new () => DetailHandler;
}

interface RouteCtx {
    Route: (name: string, path: string, HandlerClass: new () => object, perm?: bigint) => void;
    Connection: (name: string, path: string, HandlerClass: new () => object, priv?: number) => void;
    inject: (deps: string[], callback: (ctx: { Route: RouteCtx['Route'] }) => void) => void;
}

interface PaperModule {
    apply: (ctx: RouteCtx) => Promise<void>;
    finalizePaperForUser: typeof import('../src/handler/paper').finalizePaperForUser;
    projectAndAbsolutizeStudentPdict?: unknown;
}

interface ClientSession {
    contestId: ObjectId | null;
    domainId: string;
    uid: number;
}

interface Cursor {
    sort: () => Cursor;
    limit: () => Cursor;
    project: () => Cursor;
    toArray: () => Promise<unknown[]>;
}

const problemDocs = new Map<number, ProblemDoc>();
let currentDoc: ContestDoc | null = null;
let currentStatus: StatusDoc | null = null;
let clientSession: ClientSession | null = null;
let clarificationDocs: unknown[] = [];
let clarificationViewer: number | undefined;
let rankingReads = 0;
let identityListReads = 0;
let viewerIdentity: { realName: string; studentId: string } | Error | null = null;
let paperDrafts: unknown[] = [];
let attendCalls = 0;
let problemGets = 0;
const draftOwners = new Set<number>();
let storedRounds: RoundDoc[] = [];
let storedAnswers: OfficialAnswer[] = [];
let storedRecords: Array<{ pid: number; status: number }> = [];
interface CodeReceipt { id: string; hash: string }
let savedCode: { _id: ObjectId; status: STATUS; setAutoSaveId?: string; setAutoSaveHash?: string; setCodeOperation?: CodeReceipt } | null = null;
let codeInserts = 0;

const contestPath = requireFromTest.resolve('../src/handler/contest.ts');
const paperPath = requireFromTest.resolve('../src/handler/paper.ts');
const visibilityPath = requireFromTest.resolve('../src/lib/container-visibility.ts');
const setProblemAccessPath = requireFromTest.resolve('../src/lib/set-problem-access.ts');
const isolatedHelpers = new Set([
    '../src/lib/contest-correction.ts',
    '../src/lib/set-permissions.ts',
    '../src/lib/set-round-score-visible.ts',
    '../src/lib/set-student-state.ts',
    '../src/lib/set-publish-facts.ts',
    '../src/lib/set-participation-access.ts',
    '../src/lib/teach-access.ts',
].map((request) => requireFromTest.resolve(request)));

function at(offset: number): Date {
    return new Date(Date.now() + offset);
}

function bitsOf(perms: readonly bigint[]): bigint {
    let bits = 0n;
    for (const perm of perms) bits |= perm;
    return bits;
}

function makeUser(uid: number, perms: readonly bigint[] = []): Actor {
    const permBits = bitsOf(perms);
    return {
        _id: uid,
        uname: `user-${uid}`,
        group: [],
        hasPerm(...wanted) {
            return wanted.some((item) => (permBits & item) === item);
        },
        hasPriv() {
            return false;
        },
        own(doc) {
            return doc.owner === uid || (doc.maintainer ?? []).includes(uid);
        },
    };
}

function makeContest(partial: Pick<ContestDoc, 'docId' | 'rule' | 'beginAt' | 'endAt'> & Partial<ContestDoc>): ContestDoc {
    return {
        _id: partial.docId,
        domainId: DOMAIN,
        owner: 9,
        maintainer: [],
        title: 'Workspace contest',
        content: 'See the contest.',
        pids: [],
        duration: 0,
        assign: [],
        allowPrint: false,
        allowSubmitByKind: false,
        privateFiles: [],
        ...partial,
    };
}

function statementProblem(): ProblemDoc {
    return {
        domainId: DOMAIN,
        docId: PROBLEM_PID,
        pid: PROBLEM_PID,
        owner: 4,
        title: 'Sum',
        content: 'look (file://statement.png)',
        config: { type: 'default', answers: { main: [SECRET_ANSWER, 100] } },
        additional_file: [{ name: 'statement.png' }],
    };
}

function emptyCursor(rows: unknown[] = []): Cursor {
    const cursor: Cursor = {
        sort() {
            return cursor;
        },
        limit() {
            return cursor;
        },
        project() {
            return cursor;
        },
        toArray() {
            return Promise.resolve(rows);
        },
    };
    return cursor;
}

function handlerUrl(name: string, ...kwargsList: UrlArgs[]): string {
    const args: Record<string, string> = {};
    const query: Record<string, string> = {};
    for (const kwargs of kwargsList) {
        for (const key of Object.keys(kwargs)) {
            if (key === 'query') continue;
            const value = kwargs[key];
            if (value == null) continue;
            args[key] = String(value).replace(/\//g, '%2F');
        }
        const rawQuery = kwargs.query;
        if (!rawQuery || typeof rawQuery !== 'object') continue;
        for (const key of Object.keys(rawQuery)) {
            const value = rawQuery[key];
            if (value == null) continue;
            query[key] = String(value);
        }
    }
    const routes: Record<string, (routeArgs: Record<string, string>) => string> = {
        training_main: () => '/problem-sets',
        exam_mode_home: () => '/exam-mode',
        paper_layout: (routeArgs) => `/paper/${routeArgs.tid}`,
        contest_detail: (routeArgs) => `/contest/${routeArgs.tid}`,
        exam_mode_entry: (routeArgs) => `/exam-mode/${routeArgs.tid}`,
        exam_mode_start: (routeArgs) => `/exam-mode/${routeArgs.tid}/start`,
        homework_detail: (routeArgs) => `/homework/${routeArgs.tid}`,
        problem_submit: (routeArgs) => `/p/${routeArgs.pid}/submit`,
        record_detail: (routeArgs) => `/record/${routeArgs.rid}`,
        record_main: () => '/record',
        contest_scoreboard: (routeArgs) => `/contest/${routeArgs.tid}/scoreboard`,
        exam_mode_ranking: (routeArgs) => `/exam-mode/${routeArgs.tid}/ranking`,
        contest_problemlist: (routeArgs) => `/contest/${routeArgs.tid}/problems`,
        exam_mode_announcements: (routeArgs) => `/exam-mode/${routeArgs.tid}/announcements`,
        exam_mode_print: (routeArgs) => `/exam-mode/${routeArgs.tid}/print`,
        paper_start: (routeArgs) => `/paper/${routeArgs.tid}/start`,
        paper_draft_list: (routeArgs) => `/paper/${routeArgs.tid}/draft`,
        paper_draft_upsert: (routeArgs) => `/paper/${routeArgs.tid}/draft/${routeArgs.pid}`,
        paper_lock_kind: (routeArgs) => `/paper/${routeArgs.tid}/lock-kind`,
        paper_finalize: (routeArgs) => `/paper/${routeArgs.tid}/finalize`,
        paper_submit_code: (routeArgs) => `/paper/${routeArgs.tid}/submit-code/${routeArgs.pid}`,
        set_round_start_contest: (routeArgs) => `/contest/${routeArgs.tid}/round/start`,
        set_round_answers_contest: (routeArgs) => `/contest/${routeArgs.tid}/round/answers`,
        set_round_save_contest: (routeArgs) => `/contest/${routeArgs.tid}/round/save`,
        set_round_hand_in_contest: (routeArgs) => `/contest/${routeArgs.tid}/round/hand-in`,
        set_round_start_paper: (routeArgs) => `/paper/${routeArgs.tid}/round/start`,
        set_round_answers_paper: (routeArgs) => `/paper/${routeArgs.tid}/round/answers`,
        set_round_save_paper: (routeArgs) => `/paper/${routeArgs.tid}/round/save`,
        set_round_hand_in_paper: (routeArgs) => `/paper/${routeArgs.tid}/round/hand-in`,
        contest_virtual: (routeArgs) => `/contest/${routeArgs.tid}/virtual`,
        exam_mode_problem_detail: (routeArgs) => `/exam-mode/${routeArgs.tid}/problem/${routeArgs.pid}`,
        exam_mode_problem_submit: (routeArgs) => `/exam-mode/${routeArgs.tid}/problem/${routeArgs.pid}/submit`,
        exam_mode_discussion_detail: (routeArgs) => `/exam-mode/${routeArgs.tid}/discussion/${routeArgs.did}`,
        exam_mode_record_list: (routeArgs) => `/exam-mode/${routeArgs.tid}/record`,
        exam_mode_record_detail: (routeArgs) => `/exam-mode/${routeArgs.tid}/record/${routeArgs.rid}`,
        problem_file_download: (routeArgs) => `/p/${routeArgs.pid}/file/${routeArgs.filename}`,
    };
    const build = routes[name];
    let path = build ? build(args) : `/missing/${name}`;
    const keys = Object.keys(query);
    if (keys.length) path += `?${keys.map((key) => `${key}=${query[key]}`).join('&')}`;
    return path;
}

function acmClientUrls(tid: string): Record<string, string | null> {
    return {
        back: '/exam-mode',
        manage: null,
        overview: `/exam-mode/${tid}`,
        problem: null,
        submit: `/p/__PID__/submit?tid=${tid}`,
        submitCode: null,
        recordDetail: `/exam-mode/${tid}/record/__RID__`,
        records: `/exam-mode/${tid}/record`,
        ranking: `/exam-mode/${tid}/ranking`,
        clarify: `/exam-mode/${tid}/announcements`,
        print: `/exam-mode/${tid}/print`,
        start: `/exam-mode/${tid}/start`,
        attend: null,
        draftList: null,
        saveAnswers: null,
        draftUpsert: null,
        submitKind: null,
        lockKind: null,
        finalize: null,
        virtual: null,
        practice: null,
        teamProblem: null,
        verifyObjective: null,
        verifySubmit: null,
        pretest: `/p/__PID__/submit?tid=${tid}`,
    };
}

function paperClientUrls(tid: string, lockKind: boolean, startAt: Date): Record<string, string | null> {
    const attempt = `?examAttempt=${startAt.getTime()}.0`;
    return {
        back: '/exam-mode',
        manage: null,
        overview: `/paper/${tid}`,
        problem: null,
        submit: null,
        submitCode: `/paper/${tid}/submit-code/__PID__${attempt}`,
        recordDetail: `/exam-mode/${tid}/record/__RID__`,
        records: `/exam-mode/${tid}/record`,
        // A running exam inherits OI: the scoreboard stays hidden until endAt.
        ranking: null,
        clarify: `/exam-mode/${tid}/announcements`,
        print: `/exam-mode/${tid}/print`,
        start: `/paper/${tid}/start${attempt}`,
        attend: null,
        draftList: `/paper/${tid}/draft${attempt}`,
        saveAnswers: null,
        draftUpsert: `/paper/${tid}/draft/__PID__${attempt}`,
        submitKind: null,
        lockKind: lockKind ? `/paper/${tid}/lock-kind${attempt}` : null,
        finalize: `/paper/${tid}/finalize${attempt}`,
        virtual: null,
        practice: null,
        teamProblem: null,
        verifyObjective: null,
        verifySubmit: null,
        pretest: `/p/__PID__/submit?tid=${tid}`,
    };
}

function isNotStarted(tdoc: ContestDoc): boolean {
    return new Date() < tdoc.beginAt;
}

function isDone(tdoc: ContestDoc, tsdoc?: StatusDoc | null): boolean {
    if (tdoc.endAt <= new Date()) return true;
    if (tsdoc?.startAt && tdoc.duration) {
        return tsdoc.startAt.getTime() <= Date.now() - tdoc.duration * HOUR;
    }
    return false;
}

function canShowScoreboard(tdoc: ContestDoc): boolean {
    const now = new Date();
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        const mode = config.settings.scoreboard;
        return mode === 'live' ? now >= tdoc.beginAt : mode === 'during_only' ? now >= tdoc.beginAt && now < tdoc.endAt
            : mode === 'after_end' && now >= tdoc.endAt;
    }
    if (tdoc.rule === 'exam' || tdoc.rule === 'oi' || tdoc.rule === 'ioi' || tdoc.rule === 'strictioi' || tdoc.rule === 'ledo') {
        return now > tdoc.endAt && tdoc.keepScoreboardHidden !== true;
    }
    return now > tdoc.beginAt;
}

const contestStub = {
    __esModule: true as const,
    RULES: {
        acm: { hidden: false, TEXT: 'ACM/ICPC' },
        oi: { hidden: false, TEXT: 'OI' },
        ioi: { hidden: false, TEXT: 'IOI' },
        strictioi: { hidden: false, TEXT: 'Strict IOI' },
        ledo: { hidden: false, TEXT: 'Ledo' },
        exam: { hidden: false, TEXT: 'Exam' },
        homework: { hidden: false, TEXT: 'Homework' },
    },
    isNotStarted,
    isDone,
    requirePublishedForStudent,
    usesAcmScoring(tdoc: ContestDoc) {
        return storedSetConfigOrNull(tdoc)?.settings.codePolicy === 'acm' || (!tdoc.setConfig && tdoc.rule === 'acm');
    },
    async studentRecordHitsContestScope() {
        return true;
    },
    isOngoing(tdoc: ContestDoc, tsdoc?: StatusDoc | null) {
        return !isNotStarted(tdoc) && !isDone(tdoc, tsdoc);
    },
    isClientRequired(tdoc: ContestDoc) {
        return tdoc.entryMode === 'client_required';
    },
    isClientFinished(tsdoc: StatusDoc | null | undefined) {
        return !!tsdoc?.clientFinishedAt;
    },
    async markClientFinished() {
        currentStatus = { ...currentStatus, clientFinishedAt: new Date() };
    },
    getParticipationMode(tdoc: { participationMode?: unknown } | null | undefined) {
        return tdoc?.participationMode === 'team' ? 'team' : 'individual';
    },
    canShowScoreboard,
    async canShowScoreboardForUser(tdoc: ContestDoc) {
        return canShowScoreboard(tdoc);
    },
    canShowSelfRecord(tdoc: ContestDoc) {
        return tdoc.rule === 'acm' || canShowScoreboard(tdoc);
    },
    async canShowSelfRecordForUser(tdoc: ContestDoc) {
        return tdoc.rule === 'acm' || canShowScoreboard(tdoc);
    },
    async get() {
        return currentDoc;
    },
    async getStatus() {
        return currentStatus;
    },
    async attend() {
        attendCalls += 1;
        currentStatus = { ...(currentStatus ?? {}), attend: 1 };
    },
    async setStatus(_domainId: string, _tid: ObjectId, _uid: number, patch: StatusDoc) {
        currentStatus = { ...(currentStatus ?? {}), ...patch };
    },
    getMulti() {
        return emptyCursor();
    },
    getMultiStatus() {
        rankingReads++;
        return emptyCursor([{ uid: 333, score: 85 }]);
    },
    async getMultiClarification(_domainId: string, _tid: ObjectId, viewer?: number) {
        clarificationViewer = viewer;
        return clarificationDocs;
    },
    default: undefined as unknown,
};
contestStub.default = contestStub;

const roundStub = {
    participantKey(uid: number, teamId?: ObjectId | null) {
        return teamId ? `t:${teamId.toHexString()}` : `u:${uid}`;
    },
    async settleParticipantRounds(domainId: string, tid: ObjectId, uid: number, teamId?: ObjectId | null) {
        return storedRounds.filter((round) => round.domainId === domainId && round.tid.equals(tid)
            && round.participantKey === roundStub.participantKey(uid, teamId));
    },
    async readParticipantRound(domainId: string, tid: ObjectId, uid: number, teamId?: ObjectId | null, roundId?: ObjectId) {
        const rows = await roundStub.settleParticipantRounds(domainId, tid, uid, teamId);
        return roundId ? rows.find((round) => round._id.equals(roundId)) ?? null
            : rows.find((round) => round.state === 'open') ?? rows[rows.length - 1] ?? null;
    },
    async readParticipantPaper(domainId: string, tid: ObjectId, uid: number, teamId?: ObjectId | null) {
        return (await roundStub.readParticipantRound(domainId, tid, uid, teamId))?.paperPids ?? [];
    },
    async getOfficialAnswers(domainId: string, round: RoundDoc) {
        if (round.domainId !== domainId) throw new Error('fixture round domain mismatch');
        return storedAnswers;
    },
};

const taskStub = {
    coll: {
        async findOne(query: { domainId: string; rid: ObjectId }) {
            return query.domainId === DOMAIN && savedCode?._id.equals(query.rid) ? { _id: savedCode._id } : null;
        },
    },
};

const recordStub = {
    getMulti(domainId: string, query: { contest: ObjectId; uid: number; setRoundId: ObjectId; $or: Record<string, string>[] }) {
        if (!savedCode) return emptyCursor();
        expect(domainId).to.equal(DOMAIN);
        expect(query.contest).to.deep.equal(currentDoc?.docId);
        expect(query.uid).to.equal(CLIENT_UID);
        if (storedRounds.length) expect(query.setRoundId).to.deep.equal(storedRounds[0]._id);
        const match = query.$or.some((condition) => savedCode?.setCodeOperation
            ? condition['setCodeOperation.id'] === savedCode.setCodeOperation.id
            : condition.setAutoSaveId === savedCode?.setAutoSaveId);
        return emptyCursor(match ? [savedCode] : []);
    },
    async add(_domainId: string, _pid: number, _uid: number, _lang: string, _code: string, _task: boolean,
        { setCodeOperation, setAutoSave }: { setCodeOperation?: CodeReceipt; setAutoSave?: CodeReceipt }) {
        codeInserts++;
        savedCode = { _id: new ObjectId(), status: STATUS.STATUS_WAITING, setCodeOperation, setAutoSaveId: setAutoSave?.id, setAutoSaveHash: setAutoSave?.hash };
        return savedCode._id;
    },
    coll: {
        find(query: { setRoundId?: ObjectId }) {
            return emptyCursor(query.setRoundId ? storedRecords : []);
        },
        aggregate() {
            return emptyCursor();
        },
    },
    async getList() { return {}; },
};

const problemStub = {
    __esModule: true as const,
    PROJECTION_CONTEST_LIST: ['docId', 'pid', 'title'],
    PROJECTION_CONTEST_DETAIL: ['docId', 'pid', 'title', 'content', 'config'],
    PROJECTION_PUBLIC: ['docId'],
    async get(_domainId: string, pid: number) {
        problemGets += 1;
        return problemDocs.get(pid) ?? null;
    },
    async getList(_domainId: string, pids: number[], _hidden?: boolean, _doThrow?: boolean, projection?: string[]) {
        const out: Record<number, object> = {};
        for (const pid of pids) {
            const doc = problemDocs.get(pid);
            if (!doc) continue;
            if (projection?.includes('config')) {
                const { parseConfig } = requireFromTest('../src/lib/testdataConfig');
                out[pid] = { ...doc, config: await parseConfig(structuredClone(doc.config), []) };
            } else out[pid] = doc;
        }
        return out;
    },
    async getListViewableAuthorized(_domainId: string, pids: number[]) {
        const out: Record<number, ProblemDoc> = {};
        for (const pid of pids) {
            const doc = problemDocs.get(pid);
            if (doc && doc.hidden !== true) out[pid] = doc;
        }
        return out;
    },
    canPublishProblem() {
        return true;
    },
    default: undefined as unknown,
};
problemStub.default = problemStub;

const userStub = {
    __esModule: true as const,
    async getList() {
        return {};
    },
    async listGroup() {
        return [];
    },
    async getById() {
        return null;
    },
    default: undefined as unknown,
};
userStub.default = userStub;

const documentStub = {
    __esModule: true as const,
    TYPE_PROBLEM: 10,
    TYPE_CONTEST: 30,
    async setStatusIfCondition(_domainId: string, _type: number, _tid: ObjectId, _uid: number, _filter: unknown, update: StatusDoc) {
        return { ...currentStatus, ...update };
    },
    collStatus: {
        async findOneAndUpdate(_filter: unknown, update: { $set: StatusDoc; $unset?: Record<string, 1> }): Promise<StatusDoc | null> {
            currentStatus = { ...currentStatus, ...update.$set };
            for (const field of Object.keys(update.$unset ?? {})) Reflect.deleteProperty(currentStatus, field);
            return currentStatus;
        },
        async updateOne(filter: StatusDoc & { domainId: string; uid: number; docId: ObjectId }, update: { $unset: Record<string, 1> }) {
            expect(filter).to.deep.include({ domainId: DOMAIN, uid: CLIENT_UID, docId: currentDoc?.docId, examDraftsClearing: true });
            if (!currentStatus?.examDraftsClearing || !currentStatus.examJournalAfter?.equals(filter.examJournalAfter)
                || currentStatus.startAt?.getTime() !== filter.startAt?.getTime()) return { matchedCount: 0 };
            currentStatus = { ...currentStatus };
            for (const field of Object.keys(update.$unset)) Reflect.deleteProperty(currentStatus, field);
            return { matchedCount: 1 };
        },
    },
    async set() {
        return undefined;
    },
    getMulti() {
        return emptyCursor();
    },
    default: undefined as unknown,
};
documentStub.default = documentStub;

const problemAccessStub = {
    async assertProblemBankSelection() {
        return undefined;
    },
    problemViewReadFace() {
        return 'direct-stable';
    },
};

function studentDirectory() {
    return {
        async findStudentByUserId() {
            if (viewerIdentity instanceof Error) throw viewerIdentity;
            return viewerIdentity;
        },
        async findStudentsByUserIds() {
            identityListReads++;
            return { 333: { realName: 'Other student', studentId: 'private-id' } };
        },
        async listUserGroups() {
            return [];
        },
    };
}

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

class HandlerStub {}

const serverStub = {
    Handler: HandlerStub,
    param: noopDecorator,
    post: noopDecorator,
    Type: class TypeStub {},
    Types: new Proxy({}, { get: () => () => ({}) }),
};

const genericModel = new Proxy({}, { get: () => async () => undefined });

function localizedErrorText(strings: TemplateStringsArray, ...values: unknown[]): string {
    return String.raw({ raw: strings }, ...values.map((value) => String(value)));
}

class StubNotFoundError extends Error {
    constructor(message?: unknown) {
        super(typeof message === 'string' ? message : 'NotFoundError');
        this.name = 'NotFoundError';
    }
}

class StubPermissionError extends Error {
    constructor(message?: unknown) {
        super(String(message));
        this.name = 'PermissionError';
    }
}

class StubValidationError extends Error {
    constructor(...args: unknown[]) {
        super(String(args[2] ?? args[0] ?? 'ValidationError'));
        this.name = 'ValidationError';
    }
}

const paperHydroojStub = {
    __esModule: true as const,
    Handler: class PaperHandlerStub {},
    Context: class PaperContextStub {},
    param: noopDecorator,
    route: noopDecorator,
    Types: new Proxy({}, { get: () => () => ({}) }),
    PERM,
    PRIV,
    localizedErrorText,
    NotFoundError: StubNotFoundError,
    PermissionError: StubPermissionError,
    ValidationError: StubValidationError,
    parseProblemConfigObject,
    questionKindMap,
    ProblemModel: problemStub,
    UserModel: {
        async getById() {
            return null;
        },
        async getListForRender() {
            return {};
        },
    },
    PaperDraftModel: {
        async upsertDraft(_domainId: string, _tid: ObjectId, pid: number, uid: number,
            payload: { problemFingerprint: string; answers?: Record<string, string> }, contentAcceptedAt: Date) {
            const draft = { pid, uid, ...payload, contentAcceptedAt };
            paperDrafts.push(draft);
            return draft;
        },
        async clearDrafts() {
            paperDrafts = [];
        },
        async lockKindForUser() { return undefined; },
        async getDraftsForUser(_domainId: string, _tid: ObjectId, uid: number) {
            draftOwners.add(uid);
            return paperDrafts;
        },
        async getDraft() {
            return null;
        },
    },
    OplogModel: {
        async log() {
            return undefined;
        },
    },
    problemFingerprint() {
        return '';
    },
    getProblemConfigErrorText() {
        return null;
    },
    parseStructuredRegionSubmission() {
        return {};
    },
    validateCompiledStructuredConfig() {
        return undefined;
    },
    validateStructuredCodeJudgeConfig() {
        return undefined;
    },
    default: undefined as unknown,
};
paperHydroojStub.default = paperHydroojStub;

const paperServerStub = {
    __esModule: true as const,
    ConnectionHandler: class ConnectionHandlerStub {},
    Handler: HandlerStub,
    param: noopDecorator,
    subscribe: noopDecorator,
    default: undefined as unknown,
};
paperServerStub.default = paperServerStub;

const contestTeamStub = {
    async getTeamByMember() {
        return null;
    },
    buildExamModeTeamContext() {
        return null;
    },
    async countActiveTeams() {
        return 0;
    },
};

class EmptyHandler {}

const paperPassthrough = new Set([
    '../error',
    '../lib/contest-correction',
    '../lib/container-visibility',
    '../lib/contest-problem-status',
    '../lib/student-pdict',
    '../lib/exam-mode-record',
    '../lib/exam-load',
    '../lib/exam-paper',
    'js-yaml',
    'mongodb',
    '@hydrooj/common',
    '@hydrooj/utils',
]);

const examEntryCalls: Array<{ domainId: string; tid: ObjectId; uid: number }> = [];
const afterDeadlineLatches: Array<boolean | undefined> = [];
let collaboratorDoc: { uid: number; role: string; preset?: string; capabilities: string[]; active: boolean } | null = null;
let participantControlOverride: Record<string, unknown> | null = null;
const examControlStub = {
    async assertParticipantCanOpenRound() { return undefined; },
    async assertParticipantCanWrite() { return undefined; },
    async hasActiveExtendedRoundForUser() { return false; },
    async resolveContestAfterDeadlineState(_domainId: string, _tid: ObjectId, now = new Date(), preloadedTdoc?: ContestDoc, options?: { latch?: boolean }) {
        afterDeadlineLatches.push(options?.latch);
        const endAt = preloadedTdoc?.endAt instanceof Date ? preloadedTdoc.endAt : now;
        const bufferEndAt = contestBufferEndAt(endAt, {
            entryMode: preloadedTdoc?.entryMode === 'client_required' ? 'client_required' : 'open',
            postExamBufferMinutes: preloadedTdoc?.postExamBufferMinutes,
        });
        return {
            open: now.getTime() >= bufferEndAt.getTime(),
            bufferEndAt,
            blockingCount: 0,
            latestBlockingDeadline: null,
        };
    },
    async latchContestFeedbackBeforeSettingsChange() { return undefined; },
    async latchContestFeedbackAfterSettingsChange() { return undefined; },
    computeEffectiveNetworkWait(control: any) {
        return control?.networkWait ?? { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null };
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
            ...participantControlOverride,
        };
    },
    async recordExamParticipantEntry(domainId: string, tid: ObjectId, uid: number) {
        examEntryCalls.push({ domainId, tid, uid });
    },
};

function contestLoadStub(request: string): unknown {
    if (request === '../model/builtin') return undefined;
    if (request === '../lib/set-basic-edit') return {};
    if (request === '../context') return { Context: class ContextStub {}, Service: class ServiceStub {} };
    if (request === '../lib/course-exam-gate' || request === './course-exam-gate') return { async assertCourseExamWatchGate() { return undefined; } };
    if (request === '../model/contest') return contestStub;
    if (request === '../model/exam-control') return examControlStub;
    if (request === '../model/set-round') return roundStub;
    if (request === '../model/record') return recordStub;
    if (request === '../model/system') return { get: () => 128 * 1024 };
    if (request === '../model/problem') return problemStub;
    if (request === '../model/problem-access') return problemAccessStub;
    if (request === '../model/user') return userStub;
    if (request === '../model/document') return documentStub;
    if (request === '../service/server') return serverStub;
    if (request === '../service/student-directory') return { studentDirectory };
    if (request === 'hydrooj') return paperHydroojStub;
    if (request.startsWith('../model/')) return genericModel;
    return undefined;
}

function paperLoadStub(request: string): unknown {
    if (paperPassthrough.has(request)) return undefined;
    if (request === '../model/contest') return contestStub;
    if (request === '../model/exam-control') return examControlStub;
    if (request === '../model/set-round') return roundStub;
    if (request === '../model/system') return { get: () => 128 * 1024 };
    if (request === '../model/contest-team') return contestTeamStub;
    if (request === '../model/contest-team-status') return { async get() { return null; } };
    if (request === '../model/contest-team-code') return { async markNotified() { return true; } };
    if (request === '../model/discussion') return {};
    if (request === '../model/document') return documentStub;
    if (request === '../model/manual-grade') return { async markManualPending() { return undefined; } };
    if (request === '../model/record') return recordStub;
    if (request === '../model/task') return taskStub;
    if (request === '../service/server') return paperServerStub;
    if (request === '../service/vigil-bridge') return { async closeSessionOnVigil() { return undefined; } };
    if (request === '../service/student-directory') return { studentDirectory };
    if (request === '../lib/course-exam-gate') return { async assertCourseExamWatchGate() { return undefined; } };
    if (request === 'hydrooj') return paperHydroojStub;
    if (request === './discussion') return { DiscussionDetailHandler: EmptyHandler };
    if (request === './problem') {
        return { ProblemDetailHandler: EmptyHandler, ProblemSubmitHandler: EmptyHandler };
    }
    if (request === './record') return { RecordDetailHandler: EmptyHandler, RecordListHandler: EmptyHandler };
    return undefined;
}

const trainingStub = {
    getMulti() {
        return emptyCursor();
    },
};

const statementArchive = {
    async captureIssuedStatements(doc: ContestDoc, pids: number[]) {
        expect(doc.domainId).to.equal(DOMAIN);
        return Object.fromEntries(pids.map((pid) => [pid, `version-${pid}`]));
    },
};

// Exercise the draft model against the single (tid, uid, pid) row shared by successive attempts.
const draftCollection = {
    createIndex: async () => undefined,
    find() { return emptyCursor(paperDrafts); },
    async findOne() { return paperDrafts[0] ?? null; },
    async findOneAndUpdate(_filter: unknown, update: { $set: object; $setOnInsert?: object; $unset?: Record<string, unknown> }) {
        const row = Object.assign({}, paperDrafts[0] ?? update.$setOnInsert, update.$set);
        for (const key of Object.keys(update.$unset ?? {})) Reflect.deleteProperty(row, key);
        paperDrafts = [row];
        return row;
    },
    async findOneAndReplace(filter: { _id: ObjectId }, replacement: object) {
        const row = { ...replacement, _id: filter._id };
        paperDrafts = [row];
        return row;
    },
    async updateMany(filter: { _id?: { $in: ObjectId[] } }, update: { $addToSet: { lockedKinds: string }; $set: object }) {
        for (const row of paperDrafts) {
            if (!row || typeof row !== 'object' || !('_id' in row) || !('lockedKinds' in row) || !Array.isArray(row.lockedKinds)) throw new Error('Invalid draft');
            const draftId = row._id;
            if (!(draftId instanceof ObjectId)) throw new Error('Invalid draft id');
            if (filter._id && !filter._id.$in.some((id) => id.equals(draftId))) continue;
            row.lockedKinds.push(update.$addToSet.lockedKinds);
            Object.assign(row, update.$set);
        }
    },
};

function useStoredPaperDrafts(t: TestContext) {
    const model = requireFromTest('../src/model/paper-draft') as typeof import('../src/model/paper-draft');
    const store = paperHydroojStub.PaperDraftModel;
    t.mock.method(store, 'getDraftsForUser', model.getDraftsForUser);
    t.mock.method(store, 'getDraft', model.getDraft);
    t.mock.method(store, 'lockKindForUser', model.lockKindForUser);
    t.mock.method(store, 'upsertDraft', model.upsertDraft);
}

const originalLoad = Module._load;
const cacheBefore = new Set(Object.keys(requireFromTest.cache));
const vigilSessions = { async deleteClientSessionByVigilSessionId() { return 1; } };
Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
    if (request === '../model/exam-readiness') return originalLoad.call(this, request, parent, isMain);
    if (parent?.filename.endsWith('/lib/teach-permissions.ts') && request === '../model/teach-collaborator') {
        return {
            __esModule: true,
            TEACH_COLLAB_DOC_TYPE_CONTEST: 'contest',
            TEACH_COLLAB_DOC_TYPE_TRAINING: 'training',
            teachCollaboratorDocTypeFor: (type: string) => (type === 'training' ? 'training' : 'contest'),
            getForUser: async (_domainId: string, _docType: string, _docId: ObjectId, uid: number) =>
                collaboratorDoc && collaboratorDoc.uid === uid ? collaboratorDoc : null,
            isActiveCollaborator: async (_domainId: string, _docType: string, _docId: ObjectId, uid: number) =>
                Boolean(collaboratorDoc && collaboratorDoc.uid === uid),
        };
    }
    if (parent?.filename.endsWith('/lib/teach-paper-statement.ts')) {
        if (request === '../model/system') return { default: { get: () => 'https://school.example' } };
        if (request === '../model/domain') return { default: { get: async () => ({ host: ['course.example'] }) } };
    }
    if (parent?.filename.endsWith('/model/paper-draft.ts') && request === '../service/db') {
        return { __esModule: true, default: { collection: () => draftCollection } };
    }
    if (parent?.filename.endsWith('/lib/course-exam-gate.ts')) {
        if (request === '../model/contest') return contestStub;
        if (request === './course-exam' || request === './course-video') return {};
    }
    if (parent?.filename.endsWith('/handler/vigil-integration.ts')) {
        if (request === 'hydrooj') return { ...paperHydroojStub, post: noopDecorator };
        if (request === '../model/contest') return contestStub;
        if (request === '../model/exam-control') return examControlStub;
        if (request === '../service/db') {
            return { collection: (name: string) => ({
                findOne: async () => name === 'vigil.client_sessions' ? { domainId: DOMAIN, uid: CLIENT_UID } : null,
            }) };
        }
        if (request === '@hydrooj/krypton-vigilguard/src/helpers') return vigilSessions;
        if (request === '../lib/vigil-integration-attendance' || request.startsWith('../model/') || request.startsWith('../service/')) return {};
    }
    if (parent?.filename.endsWith('/lib/issued-workspace.ts') && request === './issued-paper') {
        return { loadIssuedViews: async (doc: ContestDoc, versions: Record<number, string>, pids: number[]) => {
            expect(doc.domainId).to.equal(DOMAIN);
            return new Map(pids.map((pid) => {
                expect(versions[pid]).to.equal(`version-${pid}`);
                return [pid, { title: 'Original sum', kind: 'programming', view: { content: 'Original (file://statement.png)' } }];
            }));
        } };
    }
    if (parent?.filename.endsWith('/lib/legacy-paper-start.ts') && request === './issued-paper') {
        return statementArchive;
    }
    if (parent?.filename.endsWith('/lib/legacy-paper-start.ts')) {
        if (request === '../model/record') return { default: { coll: { findOne: async () => null } } };
        if (request === '../model/paper-draft') return { coll: { findOne: async () => null } };
    }
    if (parent?.filename.endsWith('/lib/legacy-paper-start.ts') && request === '../model/document') {
        return {
            TYPE_CONTEST: 30,
            get: async () => currentDoc,
            collStatus: {
                async updateOne(filter: { docId: ObjectId; uid: number; startAt: Date | null }, { $set }: { $set: StatusDoc }) {
                    expect(filter.docId.equals(currentDoc!.docId)).to.equal(true);
                    expect(filter.uid).to.equal(CLIENT_UID);
                    if (!currentStatus?.attend || (currentStatus.startAt ?? null) !== filter.startAt || currentStatus.issuedPaperPids
                        || currentStatus.issuedStatements || Boolean(currentStatus.journal?.length) === !!$set.issuedStatements) {
                        return { matchedCount: 0 };
                    }
                    currentStatus = { ...currentStatus, ...$set };
                    return { matchedCount: 1 };
                },
                async findOne() { return currentStatus; },
            },
        };
    }
    if (parent?.filename === visibilityPath && request === '../model/training') return trainingStub;
    if (parent?.filename === setProblemAccessPath && request === '../model/set-round') return roundStub;
    if (parent?.filename === setProblemAccessPath && request === '../model/contest-team') return contestTeamStub;
    if (parent?.filename && isolatedHelpers.has(parent.filename)) {
        const stub = contestLoadStub(request);
        if (stub !== undefined) return stub;
    }
    if (parent?.filename === contestPath) {
        const stub = contestLoadStub(request);
        if (stub !== undefined) return stub;
    }
    if (parent?.filename === paperPath) {
        const stub = paperLoadStub(request);
        if (stub !== undefined) return stub;
    }
    return originalLoad.call(this, request, parent, isMain);
};

let contestModule: ContestModule;
let paperModule: PaperModule;
const paperRoutes: Record<string, new () => object> = {};
const paperRoutePaths: Record<string, string> = {};
let paperReady: Promise<void> = Promise.resolve();
try {
    for (const helperPath of isolatedHelpers) delete requireFromTest.cache[helperPath];
    delete requireFromTest.cache[contestPath];
    delete requireFromTest.cache[paperPath];
    contestModule = requireFromTest(contestPath) as ContestModule;
    paperModule = requireFromTest(paperPath) as PaperModule;
    paperReady = paperModule.apply({
        Route(name, path, HandlerClass) {
            paperRoutes[name] = HandlerClass;
            paperRoutePaths[name] = path;
        },
        Connection() {
            return undefined;
        },
        inject(_deps, callback) {
            callback({
                Route(name, path, HandlerClass) {
                    paperRoutes[name] = HandlerClass;
                    paperRoutePaths[name] = path;
                },
            });
        },
    });
} catch (error) {
    Module._load = originalLoad;
    for (const key of Object.keys(requireFromTest.cache)) {
        if (!cacheBefore.has(key)) delete requireFromTest.cache[key];
    }
    throw error;
}

function bindVigil(): void {
    if (!hydroHost.Hydro) hydroHost.Hydro = { model: {} };
    if (!hydroHost.Hydro.model) hydroHost.Hydro.model = {};
    hydroHost.Hydro.model.vigilguard = {
        clientSessionKeyFromSession(session: { sessionId?: string } | null | undefined) {
            return session?.sessionId || '';
        },
        async currentClientSession() {
            return clientSession;
        },
        async effectiveContestAccess(_domainId: string, tdoc: ContestDoc) {
            const bound = clientSession?.contestId?.equals(tdoc.docId) === true;
            if (tdoc.entryMode === 'client_required' && !bound) return { ok: false, reason: 'client_only' };
            return { ok: true };
        },
        async isValidClientSessionForContest(key: string, domainId: string, tid: ObjectId, uid: number) {
            return key === 'bound-session' && clientSession?.domainId === domainId
                && clientSession?.contestId?.equals(tid) === true && clientSession?.uid === uid;
        },
    };
}

function readWorkspace(body: Record<string, unknown>): WorkspaceView | undefined {
    const workspace = body.workspace;
    if (!workspace || typeof workspace !== 'object') return undefined;
    return workspace as WorkspaceView;
}

function codeLangRange(): Record<string, string> {
    const codeLang = setting.SETTINGS_BY_KEY.codeLang as { range?: Record<string, string> } | undefined;
    const range = codeLang?.range;
    if (!range || typeof range !== 'object') throw new Error('codeLang.range is missing from settings');
    return range;
}

function expectLangRange(body: Record<string, unknown>): void {
    expect(body.langRange, 'langRange').to.deep.equal(codeLangRange());
}

function errorName(error: unknown): string {
    return error instanceof Error ? error.name : String(error);
}

async function settle(work: Promise<unknown>): Promise<unknown> {
    try {
        await work;
        return undefined;
    } catch (error) {
        return error;
    }
}

function bindContestHandler(
    HandlerClass: new () => DetailHandler,
    user: Actor,
    doc: ContestDoc,
    status: StatusDoc | null,
): DetailHandler {
    currentDoc = doc;
    currentStatus = status;
    const handler = new HandlerClass();
    handler.domain = { _id: DOMAIN };
    handler.user = user;
    handler.response = { body: {} };
    handler.request = { json: false, ip: '127.0.0.1', method: 'get' };
    handler.tdoc = doc;
    handler.tsdoc = status;
    handler.url = handlerUrl;
    return handler;
}

function bindDetail(user: Actor, doc: ContestDoc, status: StatusDoc | null): DetailHandler {
    return bindContestHandler(contestModule.ContestDetailHandler, user, doc, status);
}

function bindPaperRoute(
    routeName: string,
    user: Actor,
    doc: ContestDoc,
    status: StatusDoc | null,
    sessionId?: string,
): PaperHandler {
    currentDoc = doc;
    currentStatus = status;
    const HandlerClass = paperRoutes[routeName] as new () => PaperHandler;
    const handler = new HandlerClass();
    handler.domain = { _id: DOMAIN };
    handler.user = user;
    handler.response = { body: {} };
    handler.request = { json: false, ip: '127.0.0.1', method: 'get' };
    handler.tdoc = doc;
    handler.tsdoc = status;
    handler.tid = doc.docId;
    handler.examPaperAdminPreview = false;
    handler.url = handlerUrl;
    if (sessionId) handler.session = { sessionId };
    return handler;
}

function bindPaper(user: Actor, doc: ContestDoc, status: StatusDoc | null, sessionId?: string): PaperHandler {
    return bindPaperRoute('paper_layout', user, doc, status, sessionId);
}

function bindExamMode(user: Actor, doc: ContestDoc, status: StatusDoc | null): ExamModeHandler {
    currentDoc = doc;
    currentStatus = status;
    const ExamModeEntryHandler = paperRoutes.exam_mode_entry as new () => ExamModeHandler;
    const handler = new ExamModeEntryHandler();
    handler.domain = { _id: DOMAIN };
    handler.user = user;
    handler.response = { body: {} };
    handler.request = { json: false, ip: '127.0.0.1', method: 'get' };
    handler.url = handlerUrl;
    return handler;
}

function runningWindow(): { beginAt: Date; endAt: Date } {
    return { beginAt: at(-HOUR), endAt: at(2 * HOUR) };
}

function attendedStatus(): StatusDoc {
    return { attend: 1, startAt: at(-30 * 60 * 1000) };
}

function bindAttemptChange(t: TestContext) {
    const exam = {
        ...makeContest({ docId: new ObjectId(), rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID], allowSubmitByKind: true }),
        examPassScore: 60, examAttemptLimit: 2,
    };
    const user = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
    const first = { attend: 1, startAt: at(-HOUR / 2), examJournalAfter: new ObjectId() };
    const failed = { ...first, paperFinalizedAt: at(-1000), examAttemptsUsed: 1, score: 40 };
    const retake = bindPaperRoute('paper_start', user, exam, failed);
    const issued = t.mock.method(documentStub.collStatus, 'findOneAndUpdate');
    return { exam, user, first, failed, retake, issued };
}

async function pauseRetakeClear(t: TestContext) {
    const { exam, user, retake } = bindAttemptChange(t);
    const clearing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts', async () => {
        clearing.resolve();
        await resume.promise;
        paperDrafts = [];
    });
    const starting = retake.post({ domainId: DOMAIN });
    await clearing.promise;
    return { exam, user, starting, resume };
}

function bindRetake(t: TestContext, liveLimit: number) {
    const exam = {
        ...makeContest({ docId: new ObjectId(), rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID] }),
        examPaperQuotas: { programming: 1 }, examPassScore: 60, examAttemptLimit: 2,
    };
    const failed = {
        ...attendedStatus(), paperFinalizedAt: at(-1000), examPaperPids: [PROBLEM_PID], examAttemptsUsed: 1, score: 40,
    };
    const handler = bindPaperRoute('paper_start', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), exam, failed);
    t.mock.method(contestStub, 'get', async () => ({ ...exam, examAttemptLimit: liveLimit }))
        .mock.mockImplementationOnce(async () => exam);
    const write = t.mock.method(documentStub.collStatus, 'findOneAndUpdate');
    const clear = t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts');
    const log = t.mock.method(paperHydroojStub.OplogModel, 'log');
    return { handler, failed, write, clear, log };
}

async function checkConfiguredClientPaper(entryMode: string, ended: boolean) {
    const tid = new ObjectId();
    const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), entryMode,
        ...(ended ? { endAt: at(-1000) } : {}), allowPostContestView: true, pids: [PROBLEM_PID],
        setConfig: { ...createDraftConfig('exam'), publication: 'published' } });
    clientSession = { domainId: DOMAIN, contestId: tid, uid: CLIENT_UID };
    const page = bindPaper(makeUser(CLIENT_UID), doc, attendedStatus(), 'bound-session');
    await page._prepare(DOMAIN, tid);
    await page.get({ domainId: DOMAIN });
    expect(readWorkspace(page.response.body)?.mode).to.equal('client');
    expect(readWorkspace(page.response.body)?.urls?.draftList).to.equal(`/paper/${tid}/round/answers`);
    expect(readWorkspace(page.response.body)?.urls?.saveAnswers).to.equal(`/paper/${tid}/round/save`);
    clientSession = { domainId: DOMAIN, contestId: new ObjectId(), uid: CLIENT_UID };
    const wrong = bindPaper(makeUser(CLIENT_UID), doc, attendedStatus(), 'bound-session');
    expect(errorName(await settle(wrong._prepare(DOMAIN, tid)))).to.equal('PermissionError');
}

async function checkWeightedClientPaper(configured: boolean) {
    const issuedStatements = { [PROBLEM_PID]: `version-${PROBLEM_PID}` };
    const tid = new ObjectId();
    const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
    const weight = configured ? 100 : 50;
    const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID],
        score: { [PROBLEM_PID]: weight }, ...(configured ? { setConfig: config } : {}) });
    problemDocs.set(PROBLEM_PID, { ...statementProblem(), reactions: { up: 2 }, difficulty: 5, config: { type: 'default', subtasks: [
        { score: 4, cases: [{ input: '1.in', output: '1.out' }] },
        { score: 6, cases: [{ input: '2.in', output: '2.out' }] },
    ] } });
    const startedAt = at(-30 * 60 * 1000);
    if (configured) {
        storedRounds = [{
            _id: new ObjectId(), domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            issuedStatements, state: 'open', startedAt, closedAt: null, paperPids: [PROBLEM_PID], total: 10, passed: false,
            detail: { [PROBLEM_PID]: { pid: PROBLEM_PID, status: 1, score: 10 } }, scoreRevision: config.revision,
        }];
    }
    clientSession = { domainId: DOMAIN, contestId: tid, uid: CLIENT_UID };
    const page = bindPaper(makeUser(CLIENT_UID), doc, {
        attend: 1, startAt: startedAt, issuedPaperPids: [PROBLEM_PID], issuedStatements, journal: [{ pid: PROBLEM_PID, status: 1, score: 10 }],
    }, 'bound-session');
    await page._prepare(DOMAIN, tid);
    await page.get({ domainId: DOMAIN });
    const workspace = readWorkspace(page.response.body);
    const maximum = configured ? 10 : 5;
    expect(workspace?.mode).to.equal('client');
    expect(workspace?.totals?.maxScore).to.equal(maximum);
    expect(workspace?.groups?.[0]?.scoreEach).to.equal(maximum);
    expect(workspace?.groups?.[0]?.items?.[0]?.score).to.equal(maximum);
    if (!configured) expect(workspace?.groups?.[0]?.items?.[0]?.lastScore).to.equal(maximum);
    const bodyKeys = Object.keys(page.response.body).filter((key) => key !== 'examMode').sort();
    expect(bodyKeys).to.deep.equal(['langRange', 'tdoc', 'workspace', 'workspaceProblems']);
    if ('examMode' in page.response.body) {
        const examMode = page.response.body.examMode as { urls?: { selector?: string } } | undefined;
        expect(examMode?.urls?.selector).to.equal('/exam-mode');
    }
    const problems = page.response.body.workspaceProblems as Record<string, unknown>;
    expect(problems).to.have.property(String(PROBLEM_PID));
    expect(problems[PROBLEM_PID]).not.to.have.property('reactions');
    expect(problems[PROBLEM_PID]).not.to.have.property('difficulty');
    expect(problems[PROBLEM_PID]).to.have.property('title', 'Original sum');
    expect(problems[PROBLEM_PID]).to.have.property('content').that.includes('Original (').and.includes('tid=');
    expect(workspace?.groups?.[0]?.items?.[0]?.title).to.equal('Original sum');
    expect(JSON.stringify(page.response.body)).not.to.include('issuedStatements');
}

describe('legacy exam issue deadline', () => {
    for (const path of ['fixed', 'drawn', 'retake', 'personal limit']) {
        it(`checks the remaining window after capturing the ${path} paper`, async (t) => {
            t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
            const doc = {
                ...makeContest({ docId: new ObjectId(), rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID] }),
                ...(path === 'drawn' || path === 'retake' ? { examPaperQuotas: { programming: 1 } } : {}),
                ...(path === 'personal limit' ? { duration: 1 } : {}),
                examPassScore: 60, examAttemptLimit: 2,
            };
            const status = path === 'retake'
                ? { ...attendedStatus(), paperFinalizedAt: at(-1000), examPaperPids: [PROBLEM_PID], examAttemptsUsed: 1, score: 40 }
                : { attend: 1 };
            const handler = bindPaperRoute('paper_start', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, status);
            const start = t.mock.method(documentStub, 'setStatusIfCondition');
            const retake = t.mock.method(documentStub.collStatus, 'findOneAndUpdate');
            const clear = t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts');
            const capture = t.mock.method(statementArchive, 'captureIssuedStatements', async () => {
                t.mock.timers.tick(path === 'personal limit' ? HOUR + 1 : 2 * HOUR);
                return { [PROBLEM_PID]: 'version' };
            });
            const error = await settle(handler.post({ domainId: DOMAIN }));
            expect(capture.mock.callCount()).to.equal(1);
            expect(error).to.be.instanceOf(StubValidationError);
            expect(start.mock.callCount()).to.equal(0);
            expect(retake.mock.callCount()).to.equal(0);
            expect(clear.mock.callCount()).to.equal(0);
        });
    }
});

before(async () => {
    await paperReady;
});

beforeEach(() => {
    problemDocs.clear();
    problemDocs.set(PROBLEM_PID, statementProblem());
    currentDoc = null;
    currentStatus = null;
    clientSession = null;
    clarificationDocs = [];
    clarificationViewer = undefined;
    rankingReads = 0;
    identityListReads = 0;
    viewerIdentity = null;
    paperDrafts = [];
    attendCalls = 0;
    problemGets = 0;
    draftOwners.clear();
    storedRounds = [];
    storedAnswers = [];
    storedRecords = [];
    savedCode = null;
    codeInserts = 0;
    examEntryCalls.length = 0;
    afterDeadlineLatches.length = 0;
    collaboratorDoc = null;
    participantControlOverride = null;
    bindVigil();
});

after(() => {
    Module._load = originalLoad;
    for (const key of Object.keys(requireFromTest.cache)) {
        if (!cacheBefore.has(key)) delete requireFromTest.cache[key];
    }
    if (hydroHost.Hydro?.model && Object.hasOwn(hydroHost.Hydro.model, 'vigilguard')) {
        delete hydroHost.Hydro.model.vigilguard;
    }
});

async function finishFromVigil(tid: ObjectId) {
    const vigil = requireFromTest('../src/handler/vigil-integration') as Pick<PaperModule, 'apply'>;
    const routes: Record<string, new () => object> = {};
    await vigil.apply({
        Route(name, _path, HandlerClass) { routes[name] = HandlerClass; },
        Connection() {},
        inject() {},
    });
    const FinishHandler = routes.vigil_student_finish;
    const handler = new FinishHandler() as {
        response: ResponseBag;
        post: (args: object, sid: string, uid: number, tid: string, reason: string, machine: string, student: string, name: string) => Promise<void>;
    };
    handler.response = { body: {} };
    await handler.post({}, 'session', CLIENT_UID, tid.toHexString(), 'student_exit', 'machine', '0001', 'student');
    return handler.response.body;
}

function readCourseExam(tid: ObjectId) {
    const gate = requireFromTest('../src/lib/course-exam-gate') as typeof import('../src/lib/course-exam-gate');
    return gate.resolveCourseExamCompletion({ domainId: DOMAIN, contestId: tid, uid: CLIENT_UID });
}

/** Queue a real read or finish request behind a participant write that is already in progress. */
async function duringParticipantWrite<T>(tid: ObjectId, request: () => Promise<T>, change: () => void) {
    const write = withSetParticipantBoundary(DOMAIN, tid, participantKey(CLIENT_UID), async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        change();
    });
    const [, result] = await Promise.all([write, request()]);
    return result;
}

describe('queued exam finalization', { concurrency: false }, () => {
    it('keeps the new attempt open when an expired course exam waits for the participant', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        exam.duration = 0.25;
        currentStatus = first;
        const next = { attend: 1, startAt: at(-500), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
        const result = await duringParticipantWrite(exam.docId, () => readCourseExam(exam.docId), () => { currentStatus = next; });
        expect(issued.mock.callCount()).to.equal(0);
        expect(draftOwners.size).to.equal(0);
        expect(currentStatus).to.equal(next);
        expect(result).to.include({ complete: false, windowClosed: false, lockKind: 'open', examHref: `/exam-mode/${exam.docId}` });
    });

    it('rechecks the personal time limit before settling an expired course exam', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        exam.duration = 0.25;
        currentStatus = first;
        const result = await duringParticipantWrite(exam.docId, () => readCourseExam(exam.docId), () => {
            currentDoc = { ...exam, duration: 1 };
        });
        expect(issued.mock.callCount()).to.equal(0);
        expect(draftOwners.size).to.equal(0);
        expect(result).to.include({ complete: false, windowClosed: false, lockKind: 'open' });
    });

    it('never acts on a different expired attempt even when both clocks match', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        exam.duration = 0.25;
        currentStatus = first;
        const next = { ...first, examJournalAfter: new ObjectId() };
        const result = await duringParticipantWrite(exam.docId, () => readCourseExam(exam.docId), () => { currentStatus = next; });
        expect(result.windowClosed).to.equal(true);
        expect(issued.mock.callCount()).to.equal(0);
        expect(draftOwners.size).to.equal(0);
        expect(currentStatus).to.equal(next);
    });

    it('settles a still expired course exam once without requiring newer attempt fields', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        exam.duration = 0.25;
        currentStatus = { attend: 1, startAt: first.startAt };
        await readCourseExam(exam.docId);
        await readCourseExam(exam.docId);
        expect(issued.mock.callCount()).to.equal(1);
        expect(issued.mock.calls[0].arguments[0]).to.deep.include({
            startAt: first.startAt, examAttemptsUsed: { $exists: false }, examJournalAfter: { $exists: false },
            examDraftsClearing: { $exists: false }, paperFinalizedAt: { $exists: false },
        });
        expect(currentStatus).to.have.property('examAttemptsUsed', 1);
        expect(currentStatus?.paperFinalizedAt).to.be.instanceOf(Date);
    });

    it('never turns code buffers into submissions when the client confirms a close', async (t) => {
        const { exam, first } = bindAttemptChange(t);
        currentStatus = first;
        paperDrafts = [{ pid: PROBLEM_PID, code: 'not submitted', createdAt: first.startAt, updatedAt: new Date() }];
        const added = t.mock.method(recordStub, 'add');
        await paperModule.finalizePaperForUser(DOMAIN, exam.docId, CLIENT_UID, { finishOperationId: 'confirmed.1' });
        expect(added.mock.callCount()).to.equal(0);
        expect(currentStatus).to.have.property('finishOperationId', 'confirmed.1');
    });

    it('acknowledges an unstarted Vigil exit without creating an exam attempt', async (t) => {
        const { exam, issued } = bindAttemptChange(t);
        currentStatus = { attend: 1 };
        const marked = t.mock.method(contestStub, 'markClientFinished');
        const deleted = t.mock.method(vigilSessions, 'deleteClientSessionByVigilSessionId');
        expect(await finishFromVigil(exam.docId)).to.include({ ok: true, count: 0, alreadyFinished: false });
        expect(await finishFromVigil(exam.docId)).to.include({ ok: true, count: 0, alreadyFinished: true });
        expect(issued.mock.callCount()).to.equal(0);
        expect(marked.mock.callCount()).to.equal(1);
        expect(deleted.mock.callCount()).to.equal(2);
        expect(draftOwners.size).to.equal(0);
        expect(currentStatus).to.have.keys('attend', 'clientFinishedAt');
    });

    it('settles a legacy retake without submitting drafts left before its start', async (t) => {
        useStoredPaperDrafts(t);
        const { exam, first, issued } = bindAttemptChange(t);
        exam.duration = 0.25;
        currentStatus = { ...first, examAttemptsUsed: 1 };
        paperDrafts = [{ pid: PROBLEM_PID, code: 'previous attempt', createdAt: at(-HOUR), updatedAt: new Date() }];
        await readCourseExam(exam.docId);
        expect(codeInserts).to.equal(0);
        expect(issued.mock.callCount()).to.equal(1);
        expect(currentStatus).to.have.property('examAttemptsUsed', 2);
    });

    it('rejects a Vigil exit when its first status read returns an attempt opened after the request', async (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = first;
        t.mock.method(contestStub, 'getStatus').mock.mockImplementationOnce(async () => {
            t.mock.timers.tick(100);
            currentStatus = { attend: 1, startAt: new Date(), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
            return currentStatus;
        });
        const error = await settle(finishFromVigil(exam.docId));
        expect(issued.mock.callCount()).to.equal(0);
        expect(currentStatus).not.to.have.property('clientFinishedAt');
        expect(error).to.be.instanceOf(StubValidationError);
    });

    it('does not acknowledge a Vigil exit if the final attempt write conflicts', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = first;
        issued.mock.mockImplementationOnce(async () => null);
        const deleted = t.mock.method(vigilSessions, 'deleteClientSessionByVigilSessionId');
        expect(await settle(finishFromVigil(exam.docId))).to.be.instanceOf(StubValidationError);
        expect(currentStatus).to.equal(first);
        expect(deleted.mock.callCount()).to.equal(0);
    });

    it('cannot finish the first attempt if it opened while an unstarted exit waited', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = { attend: 1 };
        const error = await settle(duringParticipantWrite(exam.docId, () => finishFromVigil(exam.docId), () => {
            currentStatus = first;
        }));
        expect(error).to.be.instanceOf(StubValidationError);
        expect(issued.mock.callCount()).to.equal(0);
        expect(currentStatus).to.equal(first);
    });

    it('rejects a queued Vigil finish without submitting or blocking the retake', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = first;
        const next = { attend: 1, startAt: at(-500), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
        const deleted = t.mock.method(vigilSessions, 'deleteClientSessionByVigilSessionId');
        const error = await settle(duringParticipantWrite(exam.docId, () => finishFromVigil(exam.docId), () => {
            currentStatus = next;
        }));
        expect(issued.mock.callCount()).to.equal(0);
        expect(draftOwners.size).to.equal(0);
        expect(currentStatus).to.equal(next);
        expect(deleted.mock.callCount()).to.equal(0);
        expect(error).to.be.instanceOf(StubValidationError);
    });

    it('rejects a force submit queued before the retake was issued', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = first;
        const next = { attend: 1, startAt: at(-500), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
        const error = await settle(duringParticipantWrite(exam.docId, () => paperModule.finalizePaperForUser(
            DOMAIN, exam.docId, CLIENT_UID, { meta: { proctorForced: true } },
        ), () => { currentStatus = next; }));
        expect(issued.mock.callCount()).to.equal(0);
        expect(draftOwners.size).to.equal(0);
        expect(currentStatus).to.equal(next);
        expect(error).to.be.instanceOf(StubValidationError);
    });

    it('records the Vigil finish before another participant write can start', async (t) => {
        const { exam, first, issued } = bindAttemptChange(t);
        currentStatus = first;
        const writing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        t.mock.method(contestStub, 'markClientFinished', async () => {
            writing.resolve();
            await release.promise;
            currentStatus = { ...currentStatus, clientFinishedAt: new Date() };
        });
        const finish = finishFromVigil(exam.docId);
        await Promise.race([writing.promise, finish]);
        const next = withSetParticipantBoundary(DOMAIN, exam.docId, participantKey(CLIENT_UID), async () => currentStatus?.clientFinishedAt);
        await new Promise<void>((resolve) => setImmediate(resolve));
        release.resolve();
        expect(await finish).to.include({ ok: true, alreadyFinished: false });
        expect(await next).to.be.instanceOf(Date);
        expect(issued.mock.callCount()).to.equal(1);
    });
});

describe('contest and paper workspace routes', { concurrency: false }, () => {
    it('correlates the first client workspace and rejects unbound, mixed-session or non-timing reports', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'acm', ...runningWindow() });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, attendedStatus());
        const started = Date.now() - 12;
        handler.args = { __start: started, __prepare: started + 1, __prepareDone: started + 5, __method: started + 6, __methodDone: started + 12 };
        handler.request.params = { tid: tid.toHexString() };
        handler.response.body = { workspace: { mode: 'client' } };
        handler.after();
        expect(handler.examLoad).to.equal(undefined);
        handler.session = { sessionId: 'bound-session', examContestId: tid.toHexString() };
        handler.request.querystring = 'section=records';
        handler.after();
        expect(handler.examLoad).to.equal(undefined);
        handler.request.querystring = '';
        handler.after();
        expect(handler.examLoad?.trace).to.match(/^[0-9a-f]{16}$/);
        expect(handler.examLoad?.page).to.equal(started);
        expect(handler.response.body).to.deep.equal({ workspace: { mode: 'client' } });
        const body = {
            ...handler.examLoad, release: 'f'.repeat(40), phase: 'visible', navigation: 'reload', assetErrors: 0,
            redirect: 0, request: 1, response: 2, received: 3, probe: 3, entry: 10, load: 20,
            contentPaint: null, assetMax: 4, assetEnd: 15, workspace: 30, elapsed: 50,
        };
        handler.request = { ...handler.request, method: 'post', json: true, body };
        expect(errorName(await settle(handler.post(DOMAIN, tid)))).to.equal('ContestNotFoundError');
        clientSession = { domainId: DOMAIN, contestId: tid, uid: CLIENT_UID };
        for (const change of [{ trace: '0123456789abcdef' }, { request: -1 }, { phase: 'custom' }, { workspace: null },
            { elapsed: '50' }, { assetErrors: 1.2 }, { token: 'private' }, { release: 'arbitrary' }]) {
            handler.request.body = { ...body, ...change };
            expect(errorName(await settle(handler.post(DOMAIN, tid)))).to.equal('ValidationError');
        }
        for (const phase of ['entry_error', 'module_error', 'render_error', 'runtime_error', 'rejection']) {
            handler.request.body = { ...body, phase, workspace: null };
            await handler.post(DOMAIN, tid);
            expect(handler.response.body).to.deep.equal({ ok: true });
        }
        handler.request.body = body;
        clientSession = { domainId: 'other', contestId: tid, uid: CLIENT_UID };
        expect(errorName(await settle(handler.post(DOMAIN, tid)))).to.equal('ContestNotFoundError');
        clientSession = { domainId: DOMAIN, contestId: tid, uid: CLIENT_UID + 1 };
        expect(errorName(await settle(handler.post(DOMAIN, tid)))).to.equal('ContestNotFoundError');
        clientSession = { domainId: DOMAIN, contestId: tid, uid: CLIENT_UID };
        await handler.post(DOMAIN, tid);
        expect(handler.response.body).to.deep.equal({ ok: true });
        expect([attendCalls, codeInserts, problemGets, storedRounds.length]).to.deep.equal([0, 0, 0, 0]);
    });

    it('reuses the accepted code record on retry and rejects reuse of its key for changed code', async () => {
        const tid = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        config.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, autoSaveBeforeEnd: true };
        const doc = makeContest({ docId: tid, rule: 'exam', beginAt: at(-HOUR), endAt: at(HOUR), pids: [PROBLEM_PID], setConfig: config });
        const body = { roundId: new ObjectId().toHexString(), code: 'int main() {}', lang: 'cpp', autoSaveId: '81cb59d2-b927-4ea9-8512-c707a266f71c' };
        savedCode = { _id: new ObjectId(), status: STATUS.STATUS_ACCEPTED, setAutoSaveId: body.autoSaveId,
            setAutoSaveHash: createHash('sha256').update(JSON.stringify([body.roundId, PROBLEM_PID, body.lang, body.code])).digest('hex') };
        const handler = bindPaperRoute('paper_submit_code', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1 });
        handler.request = { ...handler.request, method: 'post', params: { pid: String(PROBLEM_PID) }, body };
        await handler.post({ domainId: DOMAIN }, PROBLEM_PID);
        expect(handler.response.body.rid).to.deep.equal(savedCode._id);
        expect(codeInserts).to.equal(0);
        handler.request.body = { ...body, code: 'changed' };
        expect(await settle(handler.post({ domainId: DOMAIN }, PROBLEM_PID))).to.be.instanceOf(Error);
        expect(codeInserts).to.equal(0);
    });
    ['manual', 'manual-first', 'deadline-first'].forEach((mode) => {
        it(`creates one code record across concurrent requests and retries (${mode})`, async (t) => {
            Object.assign(setting.langs, parseLang('testcpp: { display: C++ }'));
            t.after(() => { delete setting.langs.testcpp; });
            const tid = new ObjectId();
            const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
            if (mode !== 'manual') config.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, autoSaveBeforeEnd: true };
            const doc = makeContest({ docId: tid, rule: 'exam', beginAt: at(-HOUR), endAt: at(HOUR), pids: [PROBLEM_PID], setConfig: config });
            const roundId = new ObjectId();
            storedRounds = [{ _id: roundId, domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
                state: 'open', startedAt: at(-HOUR / 2), closedAt: null, paperPids: [PROBLEM_PID], total: 0, passed: false,
                detail: {}, scoreRevision: config.revision }];
            const submit = async (request: Record<string, unknown>) => {
                const handler = bindPaperRoute('paper_submit_code', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1 });
                const body = { roundId: roundId.toHexString(), code: 'int main() {}', lang: 'testcpp', ...request };
                handler.request = { ...handler.request, method: 'post', params: { pid: String(PROBLEM_PID) }, body };
                await handler.post({ domainId: DOMAIN }, PROBLEM_PID);
                return handler.response.body.rid;
            };
            const operationId = '81cb59d2-b927-4ea9-8512-c707a266f71c';
            const manual = { operationId };
            const deadline = { autoSaveId: operationId };
            const [first, second] = await Promise.all([
                submit(mode === 'deadline-first' ? deadline : manual),
                submit(mode === 'manual-first' ? deadline : manual),
            ]);
            expect(second).to.deep.equal(first);
            expect(await submit(manual)).to.deep.equal(first);
            expect(savedCode?.setAutoSaveId).to.equal(mode === 'deadline-first' ? operationId : undefined);
            expect(savedCode?.setCodeOperation?.id).to.equal(mode === 'deadline-first' ? undefined : operationId);
            const task = t.mock.method(taskStub.coll, 'findOne', async () => null);
            const retry = mode === 'manual' ? manual : deadline;
            const unconfirmed = await submit(retry).then(() => null, (error: unknown) => error);
            expect(unconfirmed).to.be.instanceOf(StubValidationError).and.have.property('message').that.includes('评测队列');
            expect(codeInserts).to.equal(1);
            savedCode!.status = STATUS.STATUS_FETCHED;
            expect(await submit(retry)).to.deep.equal(first);
            expect(task.mock.callCount()).to.equal(1);
            const invalid: Record<string, unknown>[] = [{ ...manual, code: 'changed' }, { ...manual, lang: 'other' }, { ...manual, ...deadline }, { operationId: 'bad' }];
            if (mode === 'manual') invalid.push(deadline);
            for (const request of invalid) {
                const result = await submit(request).then(() => null, (error: unknown) => error);
                expect(result).to.be.instanceOf(StubValidationError);
            }
            expect(codeInserts).to.equal(1);
            expect(await submit({ operationId: '667e6b9c-1111-4dfa-9557-aa477c71e8d8' })).not.to.deep.equal(first);
            expect(codeInserts).to.equal(2);
        });
    });
    it('replaces configured contest legacy payloads before returning unreleased results', async () => {
        const tid = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('contest'), publication: 'published' };
        config.settings.feedback.code.when = 'after_release';
        config.settings.feedback.code.afterDeadline = 'same';
        const doc = makeContest({ docId: tid, rule: 'contest', ...runningWindow(), pids: [PROBLEM_PID], setConfig: config });
        const startedAt = at(-HOUR / 2);
        storedRounds = [{ _id: new ObjectId(), domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            issuedStatements: { [PROBLEM_PID]: `version-${PROBLEM_PID}` },
            state: 'open', startedAt, closedAt: null, paperPids: [PROBLEM_PID], total: 93, passed: false,
            detail: { [PROBLEM_PID]: { pid: PROBLEM_PID, score: 93, status: 1 } }, scoreRevision: config.revision }];
        storedRecords = [{ pid: PROBLEM_PID, status: 1 }];
        const legacyStatus = { attend: 1, startAt: startedAt, detail: { [PROBLEM_PID]: { score: 987654, privateLegacy: 'legacy-result' } } };
        const handler = bindDetail(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, legacyStatus);
        await handler.__prepare(DOMAIN, tid);
        await handler.get(DOMAIN, tid);
        expect(Object.keys(handler.response.body).sort()).to.deep.equal(['langRange', 'tdoc', 'workspace', 'workspaceProblems']);
        expect(readWorkspace(handler.response.body)?.totals?.score).to.equal(null);
        expect(JSON.stringify(handler.response.body)).not.to.include('legacy-result');
        expect(readWorkspace(handler.response.body)?.groups?.[0]?.items?.[0]?.title).to.equal('Original sum');
        expect(handler.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.title`, 'Original sum');
        expect(JSON.stringify(handler.response.body)).not.to.include(SECRET_ANSWER);
    });

    it('rejects a retake before drawing or writing when the teacher lowers the limit', async (t) => {
        const { handler, failed, write, clear, log } = bindRetake(t, 1);
        const error = await settle(handler.post({ domainId: DOMAIN }));
        expect(error).to.be.instanceOf(StubValidationError).with.property('message', '补考次数已用完');
        expect(handler.tsdoc).to.equal(failed);
        expect(problemGets, 'draw pool reads').to.equal(0);
        expect(write.mock.callCount(), 'paper status writes').to.equal(0);
        expect(clear.mock.callCount(), 'draft clears').to.equal(0);
        expect(log.mock.callCount(), 'paper start log entries').to.equal(0);
    });

    it('draws a retake when the second attempt remains available', async (t) => {
        const { handler, failed, write, clear, log } = bindRetake(t, 2);
        await handler.post({ domainId: DOMAIN });
        expect(handler.response.body.started).to.equal(true);
        expect(handler.tsdoc?.examPaperPids).to.deep.equal([PROBLEM_PID]);
        expect(write.mock.calls[0].arguments[1].$set.issuedStatements).to.deep.equal({ [PROBLEM_PID]: `version-${PROBLEM_PID}` });
        expect(write.mock.calls[0].arguments[1].$set.issuedPaperPids).to.deep.equal([PROBLEM_PID]);
        expect(handler.tsdoc).to.have.property('examAttemptsUsed', failed.examAttemptsUsed);
        expect(problemGets).to.equal(1);
        expect(write.mock.callCount()).to.equal(1);
        expect(clear.mock.callCount()).to.equal(1);
        expect(log.mock.callCount()).to.equal(1);
    });

    it('rejects a slow legacy draft after a retake clears the previous attempt', async (t) => {
        const { exam, user, first, failed, retake } = bindAttemptChange(t);
        const save = bindPaperRoute('paper_draft_upsert', user, exam, first);
        const resume = Promise.withResolvers<void>();
        const reading = Promise.withResolvers<void>();
        t.mock.method(problemStub, 'get', async () => {
            reading.resolve();
            await resume.promise;
            return statementProblem();
        });
        paperDrafts = [{ pid: PROBLEM_PID, answers: { main: 'saved' } }];
        const pending = settle(save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"late"}'));
        await reading.promise;
        currentStatus = failed;
        await retake.post({ domainId: DOMAIN });
        expect(paperDrafts).to.deep.equal([]);
        resume.resolve();
        const error = await pending;
        expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
        const list = bindPaperRoute('paper_draft_list', user, exam, currentStatus);
        await list.get({ domainId: DOMAIN });
        expect(list.response.body.drafts).to.deep.equal([]);
    });

    ([
        ['draftUpsert', 'paper_draft_upsert', PROBLEM_PID], ['submitCode', 'paper_submit_code', PROBLEM_PID],
        ['lockKind', 'paper_lock_kind', 'single'], ['finalize', 'paper_finalize', undefined],
    ] as const).forEach(([field, route, arg]) => {
        it(`discards a legacy ${field} first sent by an old tab after the retake has opened`, async (t) => {
            const { exam, user, first, failed, retake, issued } = bindAttemptChange(t);
            const prior = bindPaper(user, exam, first);
            await prior.get({ domainId: DOMAIN });
            const url = readWorkspace(prior.response.body)?.urls?.[field];
            if (!url) throw new Error(`Missing paper URL for ${field}`);
            expect(url).not.to.include(first.examJournalAfter.toHexString());
            currentStatus = failed;
            await retake.post({ domainId: DOMAIN });
            const writes = t.mock.method(paperHydroojStub.PaperDraftModel, 'upsertDraft');
            const lock = t.mock.method(paperHydroojStub.PaperDraftModel, 'lockKindForUser');
            const read = t.mock.method(paperHydroojStub.PaperDraftModel, 'getDraft');
            const list = t.mock.method(paperHydroojStub.PaperDraftModel, 'getDraftsForUser');
            const stale = bindPaperRoute(route, user, exam, currentStatus);
            stale.request.method = 'post';
            stale.request.query = Object.fromEntries(new URL(url, 'https://school.test').searchParams);
            await stale._prepare(DOMAIN, exam.docId);
            const error = await settle(stale.post({ domainId: DOMAIN }, arg, '{"main":"old tab"}'));
            expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
            expect([writes, lock, read, list].map((method) => method.mock.callCount())).to.deep.equal([0, 0, 0, 0]);
            expect(issued.mock.callCount()).to.equal(1);
            expect(currentStatus).not.to.have.property('paperFinalizedAt');
        });
    });

    it('accepts the current retake URL and older untagged clients but checks both start time and count when supplied', async (t) => {
        const { exam, user, retake } = bindAttemptChange(t);
        await retake.post({ domainId: DOMAIN });
        const page = bindPaper(user, exam, currentStatus);
        await page.get({ domainId: DOMAIN });
        const urls = readWorkspace(page.response.body)?.urls;
        if (!urls?.draftUpsert || !currentStatus?.startAt) throw new Error('Missing retake workspace');
        const stamp = new URL(urls.draftUpsert, 'https://school.test').searchParams.get('examAttempt');
        const start = currentStatus.startAt.getTime();
        expect(stamp).to.equal(`${start}.1`);
        expect(urls.start).to.equal(`/paper/${exam.docId}/start?examAttempt=${stamp}`);
        expect(urls.draftList).to.equal(`/paper/${exam.docId}/draft?examAttempt=${stamp}`);
        for (const examAttempt of [`${start + 1}.1`, `${start}.0`, '']) {
            const stale = bindPaperRoute('paper_draft_upsert', user, exam, currentStatus);
            stale.request.query = { examAttempt };
            expect(await settle(stale.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"late"}'))).to.be.instanceOf(StubValidationError);
        }
        expect(paperDrafts).to.deep.equal([]);
        for (const query of [{ examAttempt: `${start}.1` }, undefined]) {
            const save = bindPaperRoute('paper_draft_upsert', user, exam, currentStatus);
            save.request.query = query;
            await save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"new"}');
            expect(save.response.body).to.have.nested.property('draft.answers.main', 'new');
        }
    });

    it('keeps a new legacy draft submitted while the retake is clearing the old drafts', async (t) => {
        const { exam, user, starting, resume } = await pauseRetakeClear(t);
        const lock = t.mock.method(paperHydroojStub.PaperDraftModel, 'lockKindForUser');
        const otherStatus = attendedStatus();
        t.mock.method(contestStub, 'getStatus', async (_domainId: string, _tid: ObjectId, uid: number) =>
            uid === CLIENT_UID + 1 ? otherStatus : currentStatus);
        const save = bindPaperRoute('paper_draft_upsert', user, exam, currentStatus);
        const pending = save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"new"}');
        const other = bindPaperRoute('paper_lock_kind', makeUser(CLIENT_UID + 1, [PERM.PERM_ATTEND_CONTEST]), exam, currentStatus);
        other.tsdoc = otherStatus;
        const independent = other.post({ domainId: DOMAIN }, 'single');
        await new Promise<void>((resolve) => setImmediate(resolve));
        const otherWrites = lock.mock.callCount();
        resume.resolve();
        await Promise.all([starting, pending, independent]);
        expect(otherWrites, 'another student can submit while the retake clears drafts').to.equal(1);
        expect(paperDrafts).to.have.length(1);
        expect(paperDrafts[0]).to.have.nested.property('answers.main', 'new');
    });

    it('waits for the retake clear before showing legacy draft answers and workspace progress', async (t) => {
        paperDrafts = [{ pid: PROBLEM_PID, answers: { main: 'old' } }];
        const { exam, user, starting, resume } = await pauseRetakeClear(t);
        const page = bindPaper(user, exam, currentStatus);
        const list = bindPaperRoute('paper_draft_list', user, exam, currentStatus);
        const reads = Promise.all([page.get({ domainId: DOMAIN }), list.get({ domainId: DOMAIN })]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const earlyReads = draftOwners.size;
        resume.resolve();
        await Promise.all([starting, reads]);
        expect(earlyReads).to.equal(0);
        expect(list.response.body.drafts).to.deep.equal([]);
        expect(readWorkspace(page.response.body)).to.have.nested.property('groups[0].items[0].state', 'empty');
    });

    it('rejects a legacy draft read that would mix the previous paper with a new answer', async (t) => {
        const { exam, user, first } = bindAttemptChange(t);
        const list = bindPaperRoute('paper_draft_list', user, exam, first);
        currentStatus = { ...first, startAt: at(-500), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
        paperDrafts = [{ pid: PROBLEM_PID, answers: { main: 'new' } }];
        const error = await settle(list.get({ domainId: DOMAIN }));
        expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
        expect(draftOwners.size).to.equal(0);
    });

    it('prevents a delayed legacy retake recovery from opening a third attempt', async (t) => {
        const { exam, user, retake, issued } = bindAttemptChange(t);
        exam.examAttemptLimit = 3;
        const clear = t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts');
        const failure = new Error('draft storage failed');
        clear.mock.mockImplementationOnce(async () => { throw failure; });
        expect(await settle(retake.post({ domainId: DOMAIN }))).to.equal(failure);
        const waiting = currentStatus;
        expect(waiting?.examDraftsClearing).to.equal(true);
        const page = bindPaper(user, exam, waiting);
        await page.get({ domainId: DOMAIN });
        const url = readWorkspace(page.response.body)?.urls?.start;
        if (!url) throw new Error('Missing retake recovery URL');
        const query = Object.fromEntries(new URL(url, 'https://school.test').searchParams);
        const first = bindPaperRoute('paper_start', user, exam, waiting);
        first.request.query = query;
        first.request.body = { startIntent: 'resume' };
        const queued = bindPaperRoute('paper_start', user, exam, waiting);
        await first.post({ domainId: DOMAIN });
        expect(currentStatus).not.to.have.property('examDraftsClearing');
        const second = { ...currentStatus, examAttemptsUsed: 2, paperFinalizedAt: new Date(), score: 40 };
        const saved = { pid: PROBLEM_PID, answers: { main: 'second' } };
        paperDrafts = [saved];
        const delayed = bindPaperRoute('paper_start', user, exam, second);
        delayed.request.query = query;
        delayed.request.body = { startIntent: 'resume' };
        const wrongAction = bindPaperRoute('paper_start', user, exam, second);
        wrongAction.request.query = { examAttempt: `${second.startAt?.getTime()}.2` };
        wrongAction.request.body = { startIntent: 'resume' };
        for (const stale of [delayed, queued, wrongAction]) {
            const error = await settle(stale.post({ domainId: DOMAIN }));
            expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
            expect(currentStatus).to.equal(second);
            expect(paperDrafts).to.deep.equal([saved]);
        }
        expect(issued.mock.callCount()).to.equal(1);
        expect(clear.mock.callCount()).to.equal(2);
    });

    it('binds a legacy retake confirmation to the failed paper shown on the page', async (t) => {
        const { exam, user, failed, issued } = bindAttemptChange(t);
        exam.examAttemptLimit = 3;
        const page = bindPaper(user, exam, failed);
        await page.get({ domainId: DOMAIN });
        const url = readWorkspace(page.response.body)?.urls?.start;
        if (!url) throw new Error('Missing retake confirmation URL');
        const query = Object.fromEntries(new URL(url, 'https://school.test').searchParams);
        const start = bindPaperRoute('paper_start', user, exam, failed);
        start.request.query = query;
        start.request.body = { startIntent: 'retake' };
        await start.post({ domainId: DOMAIN });
        const second = { ...currentStatus, examAttemptsUsed: 2, paperFinalizedAt: new Date(), score: 40 };
        const stale = bindPaperRoute('paper_start', user, exam, second);
        stale.request.query = query;
        stale.request.body = { startIntent: 'retake' };
        expect(await settle(stale.post({ domainId: DOMAIN }))).to.be.instanceOf(StubValidationError);
        expect(currentStatus).to.equal(second);
        expect(issued.mock.callCount()).to.equal(1);
    });

    it('keeps a delayed first start from confirming a legacy retake', async (t) => {
        const { exam, user, failed, issued } = bindAttemptChange(t);
        const page = bindPaper(user, exam, { attend: 1 });
        await page.get({ domainId: DOMAIN });
        const url = readWorkspace(page.response.body)?.urls?.start;
        if (!url) throw new Error('Missing first start URL');
        const start = bindPaperRoute('paper_start', user, exam, failed);
        start.request.query = Object.fromEntries(new URL(url, 'https://school.test').searchParams);
        for (const body of [{ startIntent: 'start' }, undefined]) {
            start.request.body = body;
            expect(await settle(start.post({ domainId: DOMAIN }))).to.be.instanceOf(StubValidationError);
        }
        expect(issued.mock.callCount()).to.equal(0);
        expect(currentStatus).to.equal(failed);
    });

    it('blocks a legacy retake until the persisted score recalculation finishes', async (t) => {
        const { exam, user, failed, retake, issued } = bindAttemptChange(t);
        const pending = { ...exam, statusRecalcToken: 'pending-after-grading-failure' };
        const clear = t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts');
        const capture = t.mock.method(statementArchive, 'captureIssuedStatements');
        currentDoc = pending;
        const error = await settle(retake.post({ domainId: DOMAIN }));
        expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('重算');
        expect(currentStatus).to.equal(failed);
        expect([capture, issued, clear].map((method) => method.mock.callCount())).to.deep.equal([0, 0, 0]);
        const page = bindPaper(user, pending, failed);
        await page.get({ domainId: DOMAIN });
        expect(readWorkspace(page.response.body)).to.have.nested.property('action.canRetake', false);
        expect(readWorkspace(page.response.body)).to.have.nested.property('paper.score', null);
        expect(readWorkspace(page.response.body)).to.have.nested.property('paper.passed', null);
        const passed = { ...failed, score: 70 };
        const retry = bindPaperRoute('paper_start', user, exam, passed);
        expect(await settle(retry.post({ domainId: DOMAIN }))).to.be.instanceOf(StubValidationError).with.property('message').that.includes('及格');
        expect(currentStatus).to.equal(passed);
    });

    it('rejects a legacy draft URL first fetched after another attempt begins', async (t) => {
        const { exam, user, first, failed, retake } = bindAttemptChange(t);
        const page = bindPaper(user, exam, first);
        await page.get({ domainId: DOMAIN });
        const url = readWorkspace(page.response.body)?.urls?.draftList;
        if (!url) throw new Error('Missing legacy draft URL');
        currentStatus = failed;
        await retake.post({ domainId: DOMAIN });
        const saved = { pid: PROBLEM_PID, answers: { main: 'second' }, contentAcceptedAt: new Date() };
        paperDrafts = [saved];
        const list = bindPaperRoute('paper_draft_list', user, exam, currentStatus);
        list.request.query = Object.fromEntries(new URL(url, 'https://school.test').searchParams);
        const read = t.mock.method(paperHydroojStub.PaperDraftModel, 'getDraftsForUser');
        const error = await settle(list.get({ domainId: DOMAIN }));
        expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
        expect(read.mock.callCount()).to.equal(0);
        list.request.query = undefined;
        await list.get({ domainId: DOMAIN });
        expect(list.response.body.drafts).to.deep.equal([saved]);
    });

    it('isolates legacy retake drafts left behind without a clearing flag', async (t) => {
        useStoredPaperDrafts(t);
        const { exam, user, first } = bindAttemptChange(t);
        const second = { ...first, startAt: at(-1000), examAttemptsUsed: 1, examJournalAfter: new ObjectId() };
        const old = {
            pid: PROBLEM_PID, answers: { main: 'first' }, code: 'first', lockedKinds: ['single'],
            createdAt: first.startAt, contentAcceptedAt: at(-2000), updatedAt: new Date(),
        };
        paperDrafts = [old];
        const list = bindPaperRoute('paper_draft_list', user, exam, second);
        await list.get({ domainId: DOMAIN });
        expect(list.response.body.drafts).to.deep.equal([]);
        const page = bindPaper(user, exam, second);
        await page.get({ domainId: DOMAIN });
        expect(readWorkspace(page.response.body)).to.have.nested.property('groups[0].items[0].state', 'empty');
        expect(readWorkspace(page.response.body)).to.have.nested.property('paper.lockedKinds').that.deep.equals([]);
        const submit = bindPaperRoute('paper_submit_code', user, exam, second);
        expect(await settle(submit.post({ domainId: DOMAIN }, PROBLEM_PID))).to.be.instanceOf(StubValidationError);
        const finalize = bindPaperRoute('paper_finalize', user, exam, second);
        await finalize.post({ domainId: DOMAIN });
        expect(finalize.response.body.count).to.equal(0);
        expect(currentStatus?.examAttemptsUsed).to.equal(2);
        expect(codeInserts).to.equal(0);
        const saved = { pid: PROBLEM_PID, answers: { main: 'second' }, contentAcceptedAt: second.startAt };
        paperDrafts = [saved];
        const review = bindPaperRoute('paper_draft_list', user, exam, { ...second, examAttemptsUsed: 2, paperFinalizedAt: new Date() });
        await review.get({ domainId: DOMAIN });
        expect(review.response.body.drafts).to.deep.equal([saved]);
    });

    it('ignores update-only draft timestamps as proof of a legacy retake answer', async (t) => {
        useStoredPaperDrafts(t);
        const { exam, user, first } = bindAttemptChange(t);
        const second = { ...first, startAt: at(-1000), examAttemptsUsed: 1, examJournalAfter: new ObjectId() };
        const draft = { pid: PROBLEM_PID, answers: { main: 'old' }, updatedAt: new Date() };
        paperDrafts = [draft];
        for (const status of [first, second, { ...second, paperFinalizedAt: new Date(), examAttemptsUsed: 2 }]) {
            const list = bindPaperRoute('paper_draft_list', user, exam, status);
            await list.get({ domainId: DOMAIN });
            expect(list.response.body.drafts).to.deep.equal(status === first ? [draft] : []);
        }
    });

    it('keeps old legacy retake locks and code out of the first new save', async (t) => {
        useStoredPaperDrafts(t);
        const { exam, user, first } = bindAttemptChange(t);
        const second = { ...first, startAt: at(-1000), examAttemptsUsed: 1, examJournalAfter: new ObjectId() };
        const old = {
            _id: new ObjectId(), domainId: DOMAIN, tid: exam.docId, uid: user._id,
            pid: PROBLEM_PID, answers: { main: 'old' }, code: 'old', lang: 'cpp', lockedKinds: ['blank'],
            problemFingerprint: 'previous', judgeResult: { main: 'correct' }, updatedAt: at(-2000), createdAt: first.startAt,
        };
        paperDrafts = [old];
        const lock = bindPaperRoute('paper_lock_kind', user, exam, second);
        await lock.post({ domainId: DOMAIN }, 'single');
        expect(old.lockedKinds).to.deep.equal(['blank']);
        const save = bindPaperRoute('paper_draft_upsert', user, exam, second);
        await save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"new"}');
        const draft = save.response.body.draft;
        expect(draft).to.have.nested.property('answers.main', 'new');
        expect(draft).to.have.property('lockedKinds').that.deep.equals([]);
        expect(draft).to.have.property('problemFingerprint', '');
        for (const field of ['code', 'lang', 'judgeResult']) expect(draft).not.to.have.property(field);
        expect(paperDrafts).to.deep.equal([draft]);
        await lock.post({ domainId: DOMAIN }, 'single');
        expect(paperDrafts[0]).to.have.property('lockedKinds').that.deep.equals(['single']);
    });

    ['clear', 'acknowledge'].forEach((stage) => {
        it(`resumes the same legacy retake after a failed draft ${stage} and blocks mixed answers`, async (t) => {
            const { exam, user, retake, issued } = bindAttemptChange(t);
            paperDrafts = [{ pid: PROBLEM_PID, answers: { main: 'old' } }];
            const clear = t.mock.method(paperHydroojStub.PaperDraftModel, 'clearDrafts');
            if (stage === 'clear') clear.mock.mockImplementationOnce(async () => { throw new Error('draft storage failed'); });
            else t.mock.method(documentStub.collStatus, 'updateOne').mock.mockImplementationOnce(async () => ({ matchedCount: 0 }));
            const failure = await settle(retake.post({ domainId: DOMAIN }));
            expect(failure).to.be.instanceOf(Error);
            const waiting = currentStatus;
            expect(waiting).to.have.property('examDraftsClearing', true);
            expect(waiting?.examAttemptsUsed).to.equal(1);
            const page = bindPaper(user, exam, waiting);
            await page.get({ domainId: DOMAIN });
            const workspace = readWorkspace(page.response.body);
            expect(workspace).to.have.nested.property('locked.reason', 'retry_retake');
            expect(workspace).to.have.nested.property('window.startAt', waiting?.startAt?.toISOString());
            expect(workspace).to.have.nested.property('action.canStart', true);
            expect(workspace).to.have.nested.property('action.canFinalize', false);
            expect(workspace).to.have.nested.property('action.canSubmit', false);
            expect(workspace).to.have.nested.property('action.canRetake', false);
            expect(page.response.body.workspaceProblems).to.deep.equal({});
            expect(clear.mock.callCount()).to.equal(1);
            const list = bindPaperRoute('paper_draft_list', user, exam, waiting);
            expect(await settle(list.get({ domainId: DOMAIN }))).to.be.instanceOf(StubValidationError);
            for (const [route, arg] of [['paper_draft_upsert', PROBLEM_PID], ['paper_submit_code', PROBLEM_PID],
                ['paper_lock_kind', 'single'], ['paper_finalize', undefined]] as const) {
                const stale = bindPaperRoute(route, user, exam, waiting);
                const error = await settle(stale.post({ domainId: DOMAIN }, arg, '{"main":"unsafe"}'));
                expect(error, route).to.be.instanceOf(StubValidationError).with.property('message').that.includes('补考');
            }
            expect(draftOwners.size).to.equal(0);
            const retry = bindPaperRoute('paper_start', user, exam, waiting);
            await retry.post({ domainId: DOMAIN });
            expect(issued.mock.callCount()).to.equal(1);
            expect(clear.mock.callCount()).to.equal(2);
            expect(currentStatus).not.to.have.property('examDraftsClearing');
            expect(currentStatus?.examJournalAfter).to.deep.equal(waiting?.examJournalAfter);
            expect(currentStatus?.startAt).to.deep.equal(waiting?.startAt);
            expect(paperDrafts).to.deep.equal([]);
            const fresh = bindPaperRoute('paper_draft_upsert', user, exam, currentStatus);
            await fresh.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"new"}');
            await retry.post({ domainId: DOMAIN });
            expect(paperDrafts[0]).to.have.nested.property('answers.main', 'new');
            expect(clear.mock.callCount()).to.equal(2);
        });
    });

    it('checks the legacy draft start, journal floor, attempt count and finalization independently', async (t) => {
        const { exam, user, first } = bindAttemptChange(t);
        for (const patch of [
            { startAt: new Date(+first.startAt + 1) }, { examJournalAfter: new ObjectId() },
            { examJournalAfter: undefined }, { examAttemptsUsed: 1 }, { paperFinalizedAt: new Date() },
        ]) {
            const save = bindPaperRoute('paper_draft_upsert', user, exam, first);
            currentStatus = { ...first, ...patch };
            const error = await settle(save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"expired"}'));
            expect(error, Object.keys(patch)[0]).to.be.instanceOf(StubValidationError);
        }
        const save = bindPaperRoute('paper_draft_upsert', user, exam, first);
        currentStatus = {
            ...first, startAt: new Date(+first.startAt), examJournalAfter: new ObjectId(first.examJournalAfter.toHexString()),
            journal: [{ pid: PROBLEM_PID, status: STATUS.STATUS_ACCEPTED, score: 100 }],
        };
        await save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"same"}');
        expect(paperDrafts).to.have.length(1);
        expect(paperDrafts[0]).to.have.nested.property('answers.main', 'same');
    });

    it('allows a legacy draft on an original attempt predating the journal floor', async () => {
        const exam = makeContest({ docId: new ObjectId(), rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID] });
        const save = bindPaperRoute('paper_draft_upsert', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), exam, attendedStatus());
        await save.post({ domainId: DOMAIN }, PROBLEM_PID, '{"main":"original"}');
        expect(save.response.body).to.have.nested.property('draft.answers.main', 'original');
    });

    ([['paper_submit_code', PROBLEM_PID], ['paper_lock_kind', 'single'], ['paper_finalize', undefined]] as const).forEach(([route, arg]) => {
        it(`rejects a legacy ${route} from an earlier attempt before touching a new draft`, async (t) => {
            const { exam, user, first } = bindAttemptChange(t);
            const stale = bindPaperRoute(route, user, exam, first);
            currentStatus = { ...first, startAt: at(-500), examJournalAfter: new ObjectId(), examAttemptsUsed: 1 };
            const lock = t.mock.method(paperHydroojStub.PaperDraftModel, 'lockKindForUser');
            const read = t.mock.method(paperHydroojStub.PaperDraftModel, 'getDraft');
            const error = await settle(stale.post({ domainId: DOMAIN }, arg));
            expect(error).to.be.instanceOf(StubValidationError).with.property('message').that.includes('作答轮次');
            expect(lock.mock.callCount()).to.equal(0);
            expect(read.mock.callCount()).to.equal(0);
            expect(draftOwners.size).to.equal(0);
        });
    });

    it('rejects the registered legacy draft GET before reading any configured paper drafts', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID],
            setConfig: { ...createDraftConfig('exam'), publication: 'published' } });
        const handler = bindPaperRoute('paper_draft_list', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, attendedStatus());
        expect(paperRoutePaths.paper_draft_list).to.equal('/paper/:tid/draft');
        await handler._prepare(DOMAIN, tid);
        expect(errorName(await settle(handler.get({ domainId: DOMAIN })))).to.equal('ValidationError');
        expect(draftOwners.size).to.equal(0);
        expect(handler.response.body).to.deep.equal({});
    });

    it('previews an unpublished configured paper for its teacher while hiding it from students', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID],
            setConfig: createDraftConfig('exam') });
        const teacher = bindPaper(makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, null);
        await teacher._prepare(DOMAIN, tid);
        await teacher.get({ domainId: DOMAIN });
        expect(readWorkspace(teacher.response.body)?.mode).to.equal('preview');
        expect(readWorkspace(teacher.response.body)?.groups?.[0]?.items?.[0]?.pid).to.equal(PROBLEM_PID);
        expect(readWorkspace(teacher.response.body)?.action?.canSubmit).to.equal(false);
        expect(storedRounds).to.deep.equal([]);
        expect(attendCalls).to.equal(0);
        const student = bindPaper(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, null);
        expect(errorName(await settle(student._prepare(DOMAIN, tid)))).to.equal('ContestNotFoundError');
    });

    it('previews a configured team contest for a teacher without a team or a formal round', async () => {
        const tid = new ObjectId();
        const config = createDraftConfig('contest');
        config.settings.codePolicy = 'acm';
        const doc = makeContest({ docId: tid, rule: 'acm', ...runningWindow(), pids: [PROBLEM_PID],
            setConfig: config, participationMode: 'team' });
        const teacher = bindPaper(makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, null);
        await teacher._prepare(DOMAIN, tid);
        await teacher.get({ domainId: DOMAIN });
        const ws = readWorkspace(teacher.response.body);
        expect(ws?.mode).to.equal('preview');
        expect(ws?.officialRound).to.equal(null);
        expect(ws?.action?.canSubmit).to.equal(false);
        expect(ws?.urls?.draftList).to.equal(`/contest/${tid}/round/answers`);
        expect(teacher.response.body.workspaceProblems).to.have.keys(String(PROBLEM_PID));
        expect(attendCalls).to.equal(0);
    });

    it('reports unconfigured times when a teacher opens a title-only paper draft', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), setConfig: createDraftConfig('exam') });
        Object.assign(doc, { beginAt: undefined, endAt: undefined });
        const handler = bindPaper(makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, null);
        const error = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(errorName(error)).to.equal('ValidationError');
        expect(error).to.have.nested.property('params[2]', '请先设置开放时间，再预览学生作答页面。');
        expect(doc.beginAt).to.equal(undefined);
        expect(doc.endAt).to.equal(undefined);
        expect(storedRounds).to.deep.equal([]);
    });

    it('reports unconfigured times before legacy contest clock readers run for a draft preview', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'acm', ...runningWindow(), setConfig: createDraftConfig('contest') });
        Object.assign(doc, { beginAt: undefined, endAt: undefined });
        const handler = bindDetail(makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, null);
        const error = await settle(handler.__prepare(DOMAIN, tid).then(() => handler.get(DOMAIN, tid)));
        expect(errorName(error)).to.equal('ValidationError');
        expect(error).to.have.nested.property('params[2]', '请先设置开放时间，再预览学生作答页面。');
        expect(doc.beginAt).to.equal(undefined);
        expect(doc.endAt).to.equal(undefined);
    });

    it('keeps malformed published paper times as a data error', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(),
            setConfig: { ...createDraftConfig('exam'), publication: 'published' } });
        Object.assign(doc, { beginAt: undefined, endAt: undefined });
        const handler = bindPaper(makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, null);
        const error = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(errorName(error)).to.equal('TypeError');
    });

    it('offers invitation redemption before starting a configured exam and validates the submitted code', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID], _code: 'entry-code',
            setConfig: { ...createDraftConfig('exam'), publication: 'published' } });
        const actor = makeUser(CLIENT_UID, [PERM.PERM_VIEW_CONTEST, PERM.PERM_ATTEND_CONTEST]);
        const page = bindPaper(actor, doc, null);
        await page._prepare(DOMAIN, tid);
        await page.get({ domainId: DOMAIN });
        const workspace = readWorkspace(page.response.body);
        expect(workspace?.action?.invitationRequired).to.equal(true);
        expect(workspace?.action?.canAttend).to.equal(true);
        expect(workspace?.action?.canStart).to.equal(false);
        expect(workspace?.urls?.attend).to.equal(`/contest/${tid}`);
        expect(attendCalls).to.equal(0);
        const entry = bindDetail(actor, doc, null) as DetailHandler & {
            checkPerm: (permission: bigint) => void; back: () => void;
            prepare: (domainId: string, id: ObjectId) => Promise<void>;
            postAttend: (domainId: string, id: ObjectId, code: string) => Promise<void>;
        };
        entry.request.method = 'post';
        entry.checkPerm = (permission) => { expect(actor.hasPerm(permission)).to.equal(true); };
        entry.back = () => {};
        await entry.__prepare(DOMAIN, tid);
        await entry.prepare(DOMAIN, tid);
        expect(errorName(await settle(entry.postAttend(DOMAIN, tid, 'wrong-code')))).to.equal('InvalidTokenError');
        expect(attendCalls).to.equal(0);
        await entry.postAttend(DOMAIN, tid, 'entry-code');
        expect(attendCalls).to.equal(1);
        expect(storedRounds).to.deep.equal([]);
    });

    it('redeems a configured homework invitation with homework permissions alone', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'homework', ...runningWindow(), pids: [PROBLEM_PID], _code: 'homework-code',
            setConfig: { ...createDraftConfig('homework'), publication: 'published' } });
        const actor = makeUser(CLIENT_UID, [PERM.PERM_VIEW_HOMEWORK, PERM.PERM_ATTEND_HOMEWORK]);
        const entry = bindDetail(actor, doc, null) as DetailHandler & {
            checkPerm: (permission: bigint) => void; back: () => void;
            prepare: (domainId: string, id: ObjectId) => Promise<void>;
            postAttend: (domainId: string, id: ObjectId, code: string) => Promise<void>;
        };
        entry.request.method = 'post';
        entry.checkPerm = (permission) => { expect(actor.hasPerm(permission)).to.equal(true); };
        entry.back = () => {};
        await entry.__prepare(DOMAIN, tid);
        await entry.prepare(DOMAIN, tid);
        expect(errorName(await settle(entry.postAttend(DOMAIN, tid, 'wrong-code')))).to.equal('InvalidTokenError');
        expect(attendCalls).to.equal(0);
        await entry.postAttend(DOMAIN, tid, 'homework-code');
        expect(attendCalls).to.equal(1);
        expect(storedRounds).to.deep.equal([]);
    });

    for (const entryMode of ['open', 'client_required']) {
        for (const ended of [false, true]) {
            it(`accepts the exact bound Client session for configured ${entryMode} paper ${ended ? 'after' : 'before'} the deadline`,
                () => checkConfiguredClientPaper(entryMode, ended));
        }
    }

    it('renders a configured contest from its formal round and exposes the canonical save routes', async () => {
        const tid = new ObjectId('64b00000000000000000a601');
        const config: SetConfig = { ...createDraftConfig('contest'), publication: 'published' };
        const doc = makeContest({ docId: tid, rule: 'contest', ...runningWindow(), pids: [PROBLEM_PID], setConfig: config });
        const roundId = new ObjectId('64b00000000000000000a602');
        const startedAt = at(-30 * 60 * 1000);
        storedRounds = [{
            _id: roundId, domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            state: 'open', startedAt, closedAt: null, paperPids: [PROBLEM_PID], total: 100, passed: false,
            detail: { [PROBLEM_PID]: { pid: PROBLEM_PID, score: 100, status: 1 } }, scoreRevision: config.revision,
        }];
        storedRecords = [{ pid: PROBLEM_PID, status: 1 }];
        const handler = bindDetail(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1, startAt: startedAt });
        await handler.__prepare(DOMAIN, tid);
        await handler.get(DOMAIN, tid);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.officialRound?.id).to.equal(roundId.toHexString());
        expect(workspace?.officialRound?.roundNo).to.equal(1);
        expect(workspace?.urls?.saveAnswers).to.equal(`/contest/${tid}/round/save`);
        expect(workspace?.urls?.draftList).to.equal(`/contest/${tid}/round/answers`);
        expect(workspace?.urls?.draftUpsert).to.equal(null);
        expect(workspace?.totals?.score).to.equal(100);
        expect(handler.response.body).not.to.have.property('tsdoc');
        expect(handler.response.body.tdoc).not.to.have.property('setConfig');
    });

    it('loads a configured paper formal answer while keeping unreleased grades out of the page', async () => {
        const tid = new ObjectId('64b00000000000000000a603');
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID], setConfig: config });
        problemDocs.set(PROBLEM_PID, { ...statementProblem(), problemKind: 'subjective',
            config: { type: 'objective', answers: { main: [SECRET_ANSWER, 7, { kind: 'subjective' }] } } });
        const roundId = new ObjectId('64b00000000000000000a604');
        const startedAt = at(-30 * 60 * 1000);
        storedRounds = [{
            _id: roundId, domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            state: 'open', startedAt, closedAt: null, paperPids: [PROBLEM_PID], total: 75, passed: false,
            detail: { [PROBLEM_PID]: { pid: PROBLEM_PID, score: 75, status: 12 } }, scoreRevision: config.revision,
        }];
        storedAnswers = [{ pid: PROBLEM_PID, version: 2, operationId: 'fixture-operation', acceptedAt: startedAt,
            body: { main: '我的答案' }, rawScore: 75, status: 12 }];
        const handler = bindPaper(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1, startAt: startedAt });
        await handler._prepare(DOMAIN, tid);
        await handler.get({ domainId: DOMAIN });
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.officialRound?.id).to.equal(roundId.toHexString());
        expect(workspace?.urls?.saveAnswers).to.equal(`/paper/${tid}/round/save`);
        expect(workspace?.urls?.draftList).to.equal(`/paper/${tid}/round/answers`);
        expect(workspace?.totals?.score).to.equal(null);
        expect(workspace?.totals?.maxScore).to.equal(100);
        expect(JSON.stringify(handler.response.body)).not.to.include(SECRET_ANSWER);
        expect(handler.response.body).not.to.have.property('tsdoc');
        expect(handler.response.body.tdoc).not.to.have.property('setConfig');
    });

    it('loads only the problems issued to the current round when the paper changes during a request', async () => {
        const tid = new ObjectId();
        const priorPid = PROBLEM_PID + 1;
        problemDocs.set(priorPid, { ...statementProblem(), docId: priorPid, pid: priorPid, title: 'Prior round only' });
        const config: SetConfig = { ...createDraftConfig('exam'), publication: 'published' };
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID, priorPid], setConfig: config });
        const previous: RoundDoc = {
            _id: new ObjectId(), domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            state: 'open', startedAt: at(-30 * 60 * 1000), closedAt: null, paperPids: [priorPid], total: 0, passed: false,
            detail: {}, scoreRevision: config.revision,
        };
        storedRounds = [previous];
        const handler = bindPaper(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1 });
        await handler._prepare(DOMAIN, tid);
        const next = { ...previous, _id: new ObjectId(), roundNo: 2, paperPids: [PROBLEM_PID] };
        storedRounds = [{ ...previous, state: 'closed', closedAt: at(-60_000) }, next];
        await handler.get({ domainId: DOMAIN });
        expect(readWorkspace(handler.response.body)?.officialRound?.id).to.equal(next._id.toHexString());
        expect(handler.response.body.workspaceProblems).to.have.keys(String(PROBLEM_PID));
        expect(JSON.stringify(handler.response.body)).not.to.include('Prior round only');
    });

    for (const configured of [false, true]) {
        it(`uses the weighted judge maximum for a legacy problem on the ${configured ? 'configured' : 'legacy'} client paper`,
            () => checkWeightedClientPaper(configured));
    }

    it('redirects /contest/:tid for an exam to paper_layout', async () => {
        const tid = new ObjectId('64b00000000000000000a5c5');
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID] });
        const handler = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        expect(handler.response.redirect, 'exam detail redirect').to.equal(handler.url('paper_layout', { tid }));
    });

    ['oi', 'ioi', 'strictioi', 'ledo'].forEach((rule) => {
        it(`issues a legacy ${rule} paper when the student opens the contest workspace directly`, async () => {
            const tid = new ObjectId();
            const doc = makeContest({ docId: tid, rule, ...runningWindow(), pids: [PROBLEM_PID], duration: 1 });
            const handler = bindDetail(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1 });
            await handler.__prepare(DOMAIN, tid);
            await handler.get(DOMAIN, tid);
            expect(readWorkspace(handler.response.body)?.phase).to.equal('answering');
            expect(currentStatus?.issuedPaperPids).to.deep.equal(doc.pids);
            expect(readWorkspace(handler.response.body)?.groups?.[0]?.items?.[0]?.title).to.equal('Original sum');
            expect(handler.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.title`, 'Original sum');
            expect(currentStatus?.issuedStatements).to.deep.equal({ [PROBLEM_PID]: `version-${PROBLEM_PID}` });
            const startAt = currentStatus!.startAt!;
            expect(handler.response.body.tsdoc).to.include({ startAt });
            expect(handler.response.body.workspace).to.have.deep.property('window').that.includes({
                startAt: startAt.toISOString(), personalEndAt: new Date(+startAt + HOUR).toISOString(),
            });
            expect(JSON.stringify(handler.response.body)).not.to.include('issuedStatements');
            expect(JSON.stringify(handler.response.body)).not.to.include(`version-${PROBLEM_PID}`);
        });
    });

    it('leaves legacy contest clocks untouched outside the actual student workspace', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'oi', ...runningWindow(), pids: [PROBLEM_PID] });
        const student = makeUser(CLIENT_UID);
        const scenarios: [Actor, ContestDoc, StatusDoc][] = [
            [student, doc, { attend: 0 }],
            [student, { ...doc, beginAt: at(HOUR) }, { attend: 1 }],
            [student, { ...doc, endAt: at(-1000) }, { attend: 1 }],
            [student, { ...doc, entryMode: 'client_required' }, { attend: 1 }],
            [student, { ...doc, rule: 'acm' }, { attend: 1 }],
            [makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]), doc, { attend: 1 }],
            [student, doc, attendedStatus()],
        ];
        for (const [actor, contest, status] of scenarios) {
            const originalStatus = { ...status };
            const handler = bindDetail(actor, contest, status);
            await handler.get(DOMAIN, tid);
            expect(currentStatus).to.deep.equal(originalStatus);
        }
    });

    it('renders an acm contest detail with letter numbering', async () => {
        const tid = new ObjectId('64b00000000000000000a5c6');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            ...runningWindow(),
            pids: [PROBLEM_PID],
            allowPrint: true,
        });
        const handler = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        expect(handler.response.template, 'acm detail template').to.equal('set_workspace.html');
        expect(readWorkspace(handler.response.body)?.numbering, 'acm numbering').to.equal('letter');
    });

    it('matches client exam-mode urls for a non-admin on the system domain', async () => {
        const tid = new ObjectId(CLIENT_TID_HEX);
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            ...runningWindow(),
            allowPrint: true,
        });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.mode, 'exam-mode client').to.equal('client');
        expect(workspace?.urls, 'exam-mode client urls').to.deep.equal(acmClientUrls(tid.toHexString()));
    });

    it('redirects a homework exam-mode entry to homework detail without attending', async () => {
        const tid = new ObjectId('64b00000000000000000a5d2');
        const doc = makeContest({ docId: tid, rule: 'homework', ...runningWindow(), pids: [PROBLEM_PID] });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 0 });
        const thrown = await settle(handler.get(DOMAIN, tid));
        expect(attendCalls, 'homework exam-mode attend').to.equal(0);
        expect(handler.response.redirect, 'homework exam-mode redirect').to.equal(handler.url('homework_detail', { tid }));
        expect(thrown, 'homework exam-mode error').to.equal(undefined);
    });

    it('issues the untimed homework once on explicit start after an early bound client enters', async () => {
        const tid = new ObjectId();
        const doc = makeContest({
            docId: tid, rule: 'homework', entryMode: 'client_required', beginAt: at(HOUR), endAt: at(2 * HOUR), pids: [PROBLEM_PID],
        });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const student = makeUser(CLIENT_UID);
        const early = bindExamMode(student, doc, { attend: 1 });
        early.session = { sessionId: 'bound-session' };
        await early.get(DOMAIN, tid);
        expect(early.response.body.workspaceProblems).to.deep.equal({});
        expect(currentStatus).to.deep.equal({ attend: 1 });
        const live = { ...doc, beginAt: at(-HOUR) };
        const waiting = bindExamMode(student, live, currentStatus);
        waiting.session = { sessionId: 'bound-session' };
        await waiting.get(DOMAIN, tid);
        expect(waiting.response.body.workspaceProblems).to.deep.equal({});
        expect(currentStatus).to.deep.equal({ attend: 1 });
        const unbound = bindPaperRoute('exam_mode_start', student, live, currentStatus);
        unbound.request.method = 'post';
        expect(errorName(await settle(unbound.post(DOMAIN, tid)))).to.equal('PermissionError');
        expect(currentStatus).to.deep.equal({ attend: 1 });
        const open = bindPaperRoute('exam_mode_start', student, live, currentStatus, 'bound-session');
        open.request.method = 'post';
        await open.post(DOMAIN, tid);
        expect(open.response.body).to.have.property('started', true);
        const issued = currentStatus;
        const first = bindExamMode(student, live, issued);
        first.session = { sessionId: 'bound-session' };
        await first.get(DOMAIN, tid);
        expect(issued?.issuedPaperPids).to.deep.equal([PROBLEM_PID]);
        expect(issued?.issuedStatements).to.deep.equal({ [PROBLEM_PID]: `version-${PROBLEM_PID}` });
        expect(issued?.startAt).to.be.instanceOf(Date);
        expect(first.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.title`, 'Original sum');
        expect(JSON.stringify(first.response.body)).not.to.include('issuedStatements');
        const resumed = bindExamMode(student, live, issued);
        resumed.session = { sessionId: 'bound-session' };
        await resumed.get(DOMAIN, tid);
        expect(currentStatus).to.equal(issued);
        expect(resumed.response.body.workspaceProblems).to.deep.equal(first.response.body.workspaceProblems);
        expect(attendCalls).to.equal(0);
    });

    it('issues the bound client homework when only a previous untimed visit was recorded', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'homework', entryMode: 'client_required', ...runningWindow(), pids: [PROBLEM_PID] });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const page = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 1, startAt: at(-2 * HOUR) });
        await page.get(DOMAIN, tid);
        expect(currentStatus?.issuedPaperPids).to.deep.equal([PROBLEM_PID]);
        expect(currentStatus?.issuedStatements).to.deep.equal({ [PROBLEM_PID]: `version-${PROBLEM_PID}` });
        expect(currentStatus?.startAt!.getTime()).to.be.at.least(doc.beginAt.getTime());
        expect(page.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.title`, 'Original sum');
        expect(JSON.stringify(page.response.body)).not.to.include('issuedStatements');
    });

    it('keeps an unstarted timed homework and a teacher preview out of bound client issuance', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'homework', entryMode: 'client_required', ...runningWindow(), pids: [PROBLEM_PID] });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const timed = bindExamMode(makeUser(CLIENT_UID), { ...doc, duration: 1 }, { attend: 1 });
        await timed.get(DOMAIN, tid);
        expect(timed.response.body.workspaceProblems).to.deep.equal({});
        expect(currentStatus).to.deep.equal({ attend: 1 });
        const preview = bindExamMode(makeUser(CLIENT_UID, [PERM.PERM_EDIT_HOMEWORK]), doc, { attend: 1 });
        await preview.get(DOMAIN, tid);
        expect(currentStatus).to.deep.equal({ attend: 1 });
    });

    it('leaves the legacy problem list clock untouched for an attending teacher', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'ioi', ...runningWindow(), pids: [PROBLEM_PID] });
        const teacher = makeUser(CLIENT_UID, [PERM.PERM_EDIT_CONTEST]);
        const list = bindContestHandler(contestModule.ContestProblemListHandler, teacher, doc, { attend: 1 });
        await list.__prepare(DOMAIN, tid);
        await list.get(DOMAIN, tid);
        expect(list.response.body.visiblePids).to.deep.equal(doc.pids);
        expect(currentStatus).to.deep.equal({ attend: 1 });
    });

    it('renders a bound client homework exam-mode entry without leaving the whitelist', async () => {
        const tid = new ObjectId('64b00000000000000000a5f1');
        const doc = makeContest({
            docId: tid,
            rule: 'homework',
            entryMode: 'client_required',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, attendedStatus());
        const thrown = await settle(handler.get(DOMAIN, tid));
        expect(thrown, `bound homework exam-mode (${errorName(thrown)})`).to.equal(undefined);
        expect(attendCalls, 'bound homework attend').to.equal(0);
        expect(handler.response.redirect, 'bound homework stays').to.equal(undefined);
        expect(handler.response.template, 'bound homework template').to.equal('set_workspace.html');
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.kind, 'bound homework kind').to.equal('homework');
        expect(workspace?.mode, 'bound homework mode').to.equal('client');
        expect(workspace?.urls?.overview, 'bound homework overview').to.equal(`/exam-mode/${tid.toHexString()}`);
    });

    it('schedules compiled fill hints in the bound legacy homework client with the existing record route', async () => {
        const { templateSourceHash } = requireFromTest('../src/lib/problem-config') as typeof import('../src/lib/problem-config');
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'homework', entryMode: 'client_required', duration: 1,
            ...runningWindow(), pids: [PROBLEM_PID] });
        const source = 'int total = 0;\nreturn total;';
        const config = {
            type: 'program_fill', mode: 'compile', langs: ['cc.cc17'], cases: [{ input: '1.in', output: '1.out' }],
            template: { lang: 'cc.cc17', source, sourceHash: templateSourceHash(source), publicRanges: [{ startLine: 0, endLine: 1 }],
                regions: [{ id: 'r_abcdefghijkl', startLine: 1, endLine: 2, prompt: '填空' }] },
        };
        problemDocs.set(PROBLEM_PID, { ...statementProblem(), problemKind: 'program_fill', config });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const startAt = at(-HOUR / 2);
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 1, startAt });
        await handler.get(DOMAIN, tid);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.mode).to.equal('client');
        expect(workspace).not.to.have.property('officialRound');
        expect(workspace?.urls?.draftList).to.equal(null);
        expect(workspace?.urls?.recordDetail).to.equal(`/exam-mode/${tid}/record/__RID__`);
        expect(workspace?.groups?.[0]?.items?.[0]).to.have.property('feedbackRefreshAt', new Date(startAt.getTime() + HOUR).toISOString());
    });

    it('numbers a contest clarification from the visible problem order', async () => {
        const tid = new ObjectId('64b00000000000000000a5f2');
        const hiddenPid = 12;
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            ...runningWindow(),
            pids: [hiddenPid, PROBLEM_PID],
        });
        const messageId = new ObjectId();
        clarificationDocs = [{
            _id: messageId,
            owner: CLIENT_UID,
            subject: PROBLEM_PID,
            content: '第二题',
            createdAt: messageId.getTimestamp(),
            reply: [],
        }];
        const handler = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.groups?.[0]?.items?.map((item) => item.label), 'visible contest labels').to.deep.equal(['A']);
        expect(workspace?.clarifications?.[0]?.subject, 'visible contest subject').to.equal('A. Sum');
    });

    ['hidden', 'visible', 'preview'].forEach((view) => {
        it(`keeps the legacy paper free of ranking data for the ${view} view`, async () => {
            const tid = new ObjectId();
            const doc = makeContest({
                docId: tid, rule: 'exam', beginAt: at(-2 * HOUR), endAt: at(-HOUR),
                pids: [PROBLEM_PID], keepScoreboardHidden: view === 'hidden', _code: 'invite-secret',
            });
            const preview = view === 'preview';
            const user = preview ? makeUser(doc.owner, [PERM.PERM_EDIT_CONTEST_SELF]) : makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
            viewerIdentity = { realName: 'Viewer', studentId: 'viewer-id' };
            const page = bindPaper(user, doc, preview ? null : { attend: 1, startAt: at(-2 * HOUR) });
            await page._prepare(DOMAIN, tid);
            await page.get({ domainId: DOMAIN });
            const workspace = readWorkspace(page.response.body);
            expect(workspace?.mode).to.equal(preview ? 'preview' : 'browser');
            expect(workspace?.action?.canFinalize).to.equal(false);
            expect(workspace?.urls?.ranking).to.equal(view === 'hidden' ? null : `/contest/${tid}/scoreboard`);
            expect(workspace?.student).to.deep.equal({ name: 'Viewer', studentId: 'viewer-id' });
            expect(rankingReads).to.equal(0);
            expect(identityListReads).to.equal(0);
            const bodyKeys = Object.keys(page.response.body).filter((key) => key !== 'examMode').sort();
    expect(bodyKeys).to.deep.equal(['langRange', 'tdoc', 'workspace', 'workspaceProblems']);
    if ('examMode' in page.response.body) {
        const examMode = page.response.body.examMode as { urls?: { selector?: string } } | undefined;
        expect(examMode?.urls?.selector).to.equal('/exam-mode');
    }
            const payload = JSON.stringify(page.response.body);
            for (const secret of ['Other student', 'private-id', 'invite-secret', SECRET_ANSWER]) expect(payload).not.to.include(secret);
        });
    });

    it('propagates a failed viewer lookup separately from an unbound account', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID] });
        const page = bindPaper(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, attendedStatus());
        await page._prepare(DOMAIN, tid);
        viewerIdentity = new Error('directory unavailable');
        expect(await settle(page.get({ domainId: DOMAIN }))).to.equal(viewerIdentity);
    });

    [false, true].forEach((showVerdict) => {
        it(`returns legacy drafts with verdict visibility ${showVerdict} and no redundant record projection`, async () => {
            const tid = new ObjectId();
            const doc = makeContest({ docId: tid, rule: 'exam', ...runningWindow(), pids: [PROBLEM_PID], examShowVerdict: showVerdict });
            const saved = { pid: PROBLEM_PID, answers: { main: 'B' }, problemFingerprint: 'old' };
            paperDrafts = [{ ...saved, judgeResult: { main: true } }];
            const draft = bindPaperRoute('paper_draft_list', makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, attendedStatus());
            await draft._prepare(DOMAIN, tid);
            await draft.get({ domainId: DOMAIN });
            expect(draft.response.body).to.deep.equal({
                drafts: showVerdict ? paperDrafts : [saved],
                staleness: { [PROBLEM_PID]: true },
            });
        });
    });

    it('numbers a paper clarification with the delivered PTA label', async () => {
        const tid = new ObjectId('64b00000000000000000a5f3');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            ...runningWindow(),
            pids: [1, 2, 3, 4, PROBLEM_PID],
        });
        const messageId = new ObjectId();
        clarificationDocs = [{
            _id: messageId,
            owner: CLIENT_UID,
            subject: PROBLEM_PID,
            content: '卷面题',
            createdAt: messageId.getTimestamp(),
            reply: [],
        }, { _id: new ObjectId(), owner: 0, content: '本场公告' }];
        const handler = bindPaper(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get({ domainId: DOMAIN });
        const workspace = readWorkspace(handler.response.body);
        expect(clarificationViewer).to.equal(CLIENT_UID);
        expect(workspace?.announcements?.[0]?.content).to.equal('本场公告');
        expect(workspace?.groups?.[0]?.items?.[0]?.label, 'delivered paper label').to.equal('7-1');
        expect(workspace?.clarifications?.[0]?.subject, 'delivered paper subject').to.equal('7-1. Sum');
    });

    it('lists blank problem titles before an acm exam-mode starts', async () => {
        const tid = new ObjectId('64b00000000000000000a5d3');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            beginAt: at(HOUR),
            endAt: at(3 * HOUR),
            pids: [PROBLEM_PID],
        });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 0 });
        await handler.get(DOMAIN, tid);
        const workspace = readWorkspace(handler.response.body);
        const items = workspace?.groups?.[0]?.items ?? [];
        expect(items.map((item) => item.title), 'prestart titles').to.deep.equal(doc.pids.map(() => ''));
        expect(workspace?.locked?.reason, 'prestart lock').to.equal('not_started');
        expect(handler.response.body.workspaceProblems, 'prestart statements').to.deep.equal({});
    });

    it('rewrites exam-mode description file urls onto the contest public file path', async () => {
        const tid = new ObjectId('64b00000000000000000a5d4');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            ...runningWindow(),
            content: 'see (file://poster.png)',
            allowPrint: true,
        });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        const description = readWorkspace(handler.response.body)?.description ?? '';
        expect(description, 'relative public file path').to.include(`./${tid.toHexString()}/file/public/`);
        expect(description, 'contest path').to.not.include('/contest/');
        expect(description, 'raw file url').to.not.include('file://');
        const paths = Object.values(paperRoutePaths);
        expect(paths, 'exam-mode file route').to.include('/exam-mode/:tid/file/:type/:filename');
        expect(paths, 'paper file route').to.include('/paper/:tid/file/:type/:filename');
    });

    it('lists only the public problem when an ended acm was not attended', async () => {
        const tid = new ObjectId('64b00000000000000000a5eb');
        const hiddenPid = 12;
        problemDocs.set(hiddenPid, {
            ...statementProblem(),
            docId: hiddenPid,
            pid: hiddenPid,
            title: 'Hidden sum',
            hidden: true,
        });
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID, hiddenPid],
        });
        const handler = bindDetail(makeUser(CLIENT_UID), doc, { attend: 0 });
        await handler.get(DOMAIN, tid);
        const statements = handler.response.body.workspaceProblems as Record<string, unknown>;
        expect(Object.keys(statements).sort(), 'workspace statements').to.deep.equal([String(PROBLEM_PID)]);
        expect(handler.response.body.pids, 'problem list').to.deep.equal([PROBLEM_PID]);
        const listed = (readWorkspace(handler.response.body)?.groups ?? [])
            .flatMap((group) => group.items ?? [])
            .map((item) => item.pid);
        expect(listed, 'workspace problem list').to.deep.equal([PROBLEM_PID]);
    });

    it('previews exam-mode for an admin without a bound client session', async () => {
        const tid = new ObjectId('64b00000000000000000a5d1');
        const doc = makeContest({ docId: tid, rule: 'acm', ...runningWindow(), allowPrint: true });
        const handler = bindExamMode(makeUser(7, [PERM.PERM_EDIT_CONTEST]), doc, attendedStatus());
        await handler.get(DOMAIN, tid);
        expect(readWorkspace(handler.response.body)?.mode, 'unbound admin exam-mode').to.equal('preview');
    });

    it('uses client mode and the paper url column when a paper session is bound', async () => {
        const tid = new ObjectId('64b00000000000000000a5c4');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            ...runningWindow(),
            pids: [PROBLEM_PID],
            allowPrint: true,
            allowSubmitByKind: true,
        });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const startAt = at(-HOUR / 2);
        const handler = bindPaper(makeUser(CLIENT_UID), doc, { attend: 1, startAt }, 'bound-paper');
        await handler.get({ domainId: DOMAIN });
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.mode, 'bound paper mode').to.equal('client');
        expect(workspace?.urls, 'bound paper urls').to.deep.equal(paperClientUrls(tid.toHexString(), true, startAt));
        expect(handler.response.body).not.to.have.property('pdict');
        expect(handler.response.body.workspaceProblems, 'paper workspaceProblems').to.have.property(String(PROBLEM_PID));
        expect(handler.response.template, 'paper template').to.equal('exam_paper.html');
    });

    it('sets paper submitByKind from allowSubmitByKind and fills lockKind only then', async () => {
        const openTid = new ObjectId('64b00000000000000000a5c2');
        const openDoc = makeContest({
            docId: openTid,
            rule: 'exam',
            ...runningWindow(),
            allowSubmitByKind: true,
        });
        const startAt = at(-HOUR / 2);
        const openHandler = bindPaper(makeUser(CLIENT_UID), openDoc, { attend: 1, startAt });
        await openHandler.get({ domainId: DOMAIN });
        const openWorkspace = readWorkspace(openHandler.response.body);
        expect(openWorkspace?.paper?.submitByKind, 'submit by kind enabled').to.equal(true);
        expect(openWorkspace?.urls?.lockKind, 'lock kind url').to.equal(`/paper/${openTid}/lock-kind?examAttempt=${startAt.getTime()}.0`);
    });

    it('leaves lockKind empty when the paper does not submit by kind', async () => {
        const closedTid = new ObjectId('64b00000000000000000a5c3');
        const closedDoc = makeContest({
            docId: closedTid,
            rule: 'exam',
            ...runningWindow(),
            allowSubmitByKind: false,
        });
        const closedHandler = bindPaper(makeUser(CLIENT_UID), closedDoc, attendedStatus());
        await closedHandler.get({ domainId: DOMAIN });
        const closedWorkspace = readWorkspace(closedHandler.response.body);
        expect(closedWorkspace?.paper?.submitByKind, 'submit by kind disabled').to.equal(closedDoc.allowSubmitByKind === true);
        expect(closedWorkspace?.urls?.lockKind, 'lock kind hidden').to.equal(null);
    });

    it('ends practice urls with the problems section after acm practice opens', async () => {
        const tid = new ObjectId('64b00000000000000000a5c7');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID],
        });
        const handler = bindDetail(makeUser(CLIENT_UID), doc, { attend: 1, startAt: at(-2 * HOUR) });
        await handler.get(DOMAIN, tid);
        expect(readWorkspace(handler.response.body)?.urls?.practice ?? '', 'practice url').to.match(/\?section=problems$/);
    });

    it('scopes same-site links on a legacy contest without a statement archive', async () => {
        const tid = new ObjectId();
        const path = `/p/${PROBLEM_PID}/file/statement.png`;
        problemDocs.set(PROBLEM_PID, { ...statementProblem(),
            content: `![图](https://school.example${path}) ![图](https://course.example${path}) ![图](https://other.example${path})` });
        const doc = makeContest({ docId: tid, rule: 'acm', ...runningWindow(), pids: [PROBLEM_PID] });
        const page = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        await page.get(DOMAIN, tid);
        expect(page.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.content`,
            `![图](${path}?tid=${tid}) ![图](${path}?tid=${tid}) ![图](https://other.example${path})`);
    });

    it('absolutizes attended acm statements and leaves the problem url empty', async () => {
        const visibleTid = new ObjectId('64b00000000000000000a5ca');
        const visible = makeContest({
            docId: visibleTid,
            rule: 'acm',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        const visibleHandler = bindDetail(makeUser(CLIENT_UID), visible, attendedStatus());
        await visibleHandler.get(DOMAIN, visibleTid);
        const visibleProblems = visibleHandler.response.body.workspaceProblems as Record<string, {
            content?: string;
            config?: { answers?: unknown };
        }> | undefined;
        const visibleItem = visibleProblems?.[String(PROBLEM_PID)];
        expect(visibleItem?.content ?? '', 'absolutized statement').to.include(`/p/${PROBLEM_PID}/file/statement.png?tid=${visibleTid.toHexString()}`);
        expect(visibleItem?.content ?? '', 'raw file url').to.not.include('file://');
        expect(visibleItem?.config ?? {}, 'student config').to.not.have.property('answers');
        expect(JSON.stringify(visibleItem?.config ?? {}), 'answer text').to.not.include(SECRET_ANSWER);
        expect(readWorkspace(visibleHandler.response.body)?.urls?.problem, 'problem url').to.equal(null);
    });

    it('locks an unattended running acm and ships no statements', async () => {
        const absentTid = new ObjectId('64b00000000000000000a5c8');
        const absent = makeContest({
            docId: absentTid,
            rule: 'acm',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        const absentHandler = bindDetail(makeUser(CLIENT_UID), absent, { attend: 0 });
        await absentHandler.get(DOMAIN, absentTid);
        expect(readWorkspace(absentHandler.response.body)?.locked?.reason, 'need attend').to.equal('need_attend');
        expect(absentHandler.response.body.workspaceProblems, 'hidden before attend').to.deep.equal({});
        expect(readWorkspace(absentHandler.response.body)?.urls?.problem, 'problem url before attend').to.equal(null);
    });

    it('ships no statements before an acm starts', async () => {
        const earlyTid = new ObjectId('64b00000000000000000a5c9');
        const early = makeContest({
            docId: earlyTid,
            rule: 'acm',
            beginAt: at(HOUR),
            endAt: at(3 * HOUR),
            pids: [PROBLEM_PID],
        });
        const earlyHandler = bindDetail(makeUser(CLIENT_UID), early, { attend: 0 });
        await earlyHandler.get(DOMAIN, earlyTid);
        expect(earlyHandler.response.body.workspaceProblems, 'hidden before start').to.deep.equal({});
        expect(readWorkspace(earlyHandler.response.body)?.urls?.problem, 'problem url before start').to.equal(null);
    });

    it('publishes langRange from the code language setting on contest detail', async () => {
        const contestTid = new ObjectId('64b00000000000000000a5cb');
        const contestDoc = makeContest({ docId: contestTid, rule: 'acm', ...runningWindow() });
        const contestHandler = bindDetail(makeUser(CLIENT_UID), contestDoc, attendedStatus());
        await contestHandler.get(DOMAIN, contestTid);
        expectLangRange(contestHandler.response.body);
    });

    it('publishes langRange from the code language setting on paper layout', async () => {
        const paperTid = new ObjectId('64b00000000000000000a5cc');
        const paperDoc = makeContest({ docId: paperTid, rule: 'exam', ...runningWindow() });
        const paperHandler = bindPaper(makeUser(CLIENT_UID), paperDoc, attendedStatus());
        await paperHandler.get({ domainId: DOMAIN });
        expectLangRange(paperHandler.response.body);
    });

    it('publishes langRange from the code language setting on exam-mode entry', async () => {
        const examTid = new ObjectId('64b00000000000000000a5cd');
        const examDoc = makeContest({ docId: examTid, rule: 'acm', ...runningWindow() });
        const examHandler = bindExamMode(makeUser(CLIENT_UID), examDoc, attendedStatus());
        await examHandler.get(DOMAIN, examTid);
        expectLangRange(examHandler.response.body);
    });

    it('exports projectAndAbsolutizeStudentPdict for homework workspace reuse', () => {
        expect(typeof paperModule.projectAndAbsolutizeStudentPdict, 'paper export').to.equal('function');
    });

    it('routes issued reference images through the exam question and tid even when the shell has no attachments', async () => {
        const tid = new ObjectId();
        const client = bindPaper(makeUser(CLIENT_UID), makeContest({ docId: tid, rule: 'exam', ...runningWindow() }), attendedStatus());
        const project = paperModule.projectAndAbsolutizeStudentPdict as typeof import('../src/handler/paper').projectAndAbsolutizeStudentPdict;
        const pdoc = { ...statementProblem(), pid: 'P5020', additional_file: [], problemKind: 'single',
            config: { type: 'objective', answers: { main: [SECRET_ANSWER, 100] } } };
        const paperVersion = 'b'.repeat(64);
        const url = `/p/${PROBLEM_PID}/file/figure.png?tid=${tid}&issued=1&paperVersion=${paperVersion}`;
        const old = '![图](file://figure.png) ![图](/p/P5019/file/figure.png) ![图](/d/system/p/P5019/file/figure.png?tid=old#figure)';
        const views = new Map([[PROBLEM_PID, {
            displayPid: 'P5019', title: '原卷', kind: 'single' as const,
            view: { content: old, questions: [{ key: 'main', kind: 'single' as const, score: 100,
                prompt: '![图](./P5019/file/figure.png)', choices: ['![图](file://figure.png)', '无'] }] },
        }]]);
        const docs = await project(client, { [PROBLEM_PID]: pdoc }, tid, false, { views, paperVersion });
        expect(docs[PROBLEM_PID].content).to.equal(`![图](${url}) ![图](${url}) ![图](${url}#figure)`);
        expect(docs[PROBLEM_PID].config).to.have.nested.property('questions[0].prompt', `![图](${url})`);
        expect(docs[PROBLEM_PID].config).to.have.nested.property('options.main[0]', `![图](${url})`);
        expect(JSON.stringify(docs)).not.to.include(SECRET_ANSWER);
        expect(views.get(PROBLEM_PID)?.view.content).to.equal(old);
    });

    it('preserves quoted and encoded file names in a bilingual issued exam statement', async () => {
        const tid = new ObjectId();
        const client = bindPaper(makeUser(CLIENT_UID), makeContest({ docId: tid, rule: 'exam', ...runningWindow() }), attendedStatus());
        const project = paperModule.projectAndAbsolutizeStudentPdict as typeof import('../src/handler/paper').projectAndAbsolutizeStudentPdict;
        const file = '%E5%9B%BE%20%281%29%20%23%2520.png';
        const content = JSON.stringify({
            zh: `<img src="https://school.example/p/P5019/file/${file}?width=80&tid=old">`,
            en: `![chart](file://${file} "sample")\n![other](/d/other/p/P5019/file/${file})`,
        });
        const views = new Map([[PROBLEM_PID, {
            displayPid: 'P5019', title: '原卷', kind: 'programming' as const, origins: ['https://school.example'], view: { content },
        }]]);
        const paperVersion = 'f'.repeat(64);
        const docs = await project(client, { [PROBLEM_PID]: { ...statementProblem() } }, tid, false, { views, paperVersion });
        const path = `/p/${PROBLEM_PID}/file/${file}`;
        expect(JSON.parse(String(docs[PROBLEM_PID].content))).to.deep.equal({
            zh: `<img src="${path}?width=80&tid=${tid}&issued=1&paperVersion=${paperVersion}">`,
            en: `![chart](${path}?tid=${tid}&issued=1&paperVersion=${paperVersion} "sample")\n![other](/d/other/p/P5019/file/${file})`,
        });
    });

    it('renders a locked browser workspace for a client-required acm get', async () => {
        const tid = new ObjectId('64b00000000000000000a5e1');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'client_required',
            ...runningWindow(),
            pids: [PROBLEM_PID],
            privateFiles: [{ _id: 'secret.pdf', name: 'secret.pdf' }],
        });
        const handler = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        const thrown = await settle(handler.__prepare(DOMAIN, tid).then(() => handler.get(DOMAIN, tid)));
        expect(thrown, `client-only contest get (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(handler.response.template, 'client-only template').to.equal('set_workspace.html');
        expect(workspace?.locked?.reason, 'client-only lock').to.equal('client_only');
        expect(handler.response.body.pdict, 'client-only pdict').to.deep.equal({});
        expect(handler.response.body.workspaceProblems, 'client-only statements').to.deep.equal({});
        expect(handler.response.body.files, 'client-only files').to.deep.equal([]);
        expect(workspace?.action?.canAttend, 'client-only attend').to.equal(false);
        expect(workspace?.urls?.attend, 'client-only attend url').to.equal(null);
        expect(workspace?.urls?.clarify, 'client-only clarify').to.equal(null);
        expect(workspace?.urls?.ranking, 'client-only ranking').to.equal(null);
    });

    it('still rejects a client-required acm post and problem list', async () => {
        const tid = new ObjectId('64b00000000000000000a5e2');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'client_required',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        const postHandler = bindDetail(makeUser(CLIENT_UID), doc, attendedStatus());
        postHandler.request.method = 'post';
        const posted = await settle(postHandler.__prepare(DOMAIN, tid));
        expect(errorName(posted), 'client-required post').to.equal('ContestClientRequiredError');

        const listHandler = bindContestHandler(contestModule.ContestProblemListHandler, makeUser(CLIENT_UID), doc, attendedStatus());
        const listed = await settle(listHandler.__prepare(DOMAIN, tid));
        expect(errorName(listed), 'client-required problem list').to.equal('ContestClientRequiredError');
    });

    it('renders a locked browser paper without attending or loading problems', async () => {
        const tid = new ObjectId('64b00000000000000000a5e3');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        const user = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const started: StatusDoc = { attend: 0, startAt: at(-30 * 60 * 1000) };
        const handler = bindPaper(user, doc, started);
        const thrown = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(thrown, `client-only paper get (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.mode, 'client-only paper mode').to.equal('browser');
        expect(workspace?.locked?.reason, 'client-only paper lock').to.equal('client_only');
        expect(handler.response.body).not.to.have.property('pdict');
        expect(handler.response.body.workspaceProblems, 'client-only paper statements').to.deep.equal({});
        expect(handler.response.body).not.to.have.property('cells');
        expect(attendCalls, 'client-only paper attend').to.equal(0);
        expect(problemGets, 'client-only paper problem reads').to.equal(0);
        expect(draftOwners.size, 'client-only paper draft reads').to.equal(0);

        const draft = bindPaperRoute('paper_draft_list', user, doc, started);
        const draftThrown = await settle(draft._prepare(DOMAIN, tid));
        expect(errorName(draftThrown), 'client-only draft list').to.equal('PermissionError');
    });

    it('opens an ended client-required paper for review after the student started', async () => {
        const tid = new ObjectId('64b00000000000000000a5e4');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID],
        });
        const user = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const started: StatusDoc = { attend: 1, startAt: at(-2 * HOUR) };
        const handler = bindPaper(user, doc, started);
        const thrown = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(thrown, `ended client-required paper (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.phase, 'ended paper phase').to.equal('ended');
        expect(workspace?.locked, 'ended paper lock').to.equal(null);
        expect(handler.response.body.workspaceProblems, 'ended paper statements').to.have.property(String(PROBLEM_PID));

        const draft = bindPaperRoute('paper_draft_list', user, doc, started);
        const draftThrown = await settle(draft._prepare(DOMAIN, tid));
        expect(draftThrown, `ended draft list (${errorName(draftThrown)})`).to.equal(undefined);
    });

    it('still rejects a client-finished paper before the contest ends', async () => {
        const tid = new ObjectId('64b00000000000000000a5e5');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            ...runningWindow(),
            pids: [PROBLEM_PID],
        });
        const user = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const finished: StatusDoc = { attend: 1, startAt: at(-30 * 60 * 1000), clientFinishedAt: at(-10 * 60 * 1000) };
        const live = bindPaper(user, doc, finished);
        const liveThrown = await settle(live._prepare(DOMAIN, tid));
        expect(errorName(liveThrown), 'client finished before end').to.equal('ContestClientFinishedError');

        const ended = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'client_required',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID],
        });
        const review = bindPaper(user, ended, finished);
        const reviewThrown = await settle(review._prepare(DOMAIN, tid).then(() => review.get({ domainId: DOMAIN })));
        expect(errorName(reviewThrown), 'client finished after end').to.not.equal('ContestClientFinishedError');
        expect(reviewThrown, `client finished after end (${errorName(reviewThrown)})`).to.equal(undefined);
    });

    it('allows an administrator without domain edit permission to preview an upcoming legacy paper and read their own drafts', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'exam', beginAt: at(HOUR), endAt: at(3 * HOUR), pids: [PROBLEM_PID] });
        const admin = makeUser(CLIENT_UID);
        admin.hasPriv = (...wanted) => wanted.includes(PRIV.PRIV_EDIT_SYSTEM);
        const page = bindPaper(admin, doc, null);
        await page._prepare(DOMAIN, tid);
        await page.get({ domainId: DOMAIN });
        const ws = readWorkspace(page.response.body);
        expect(ws?.mode).to.equal('preview');
        expect(ws?.action?.canSubmit).to.equal(false);
        expect(ws?.action?.canFinalize).to.equal(false);
        expect(page.response.body.workspaceProblems).to.have.keys(String(PROBLEM_PID));
        const draft = bindPaperRoute('paper_draft_list', admin, doc, null);
        await draft._prepare(DOMAIN, tid);
        await draft.get({ domainId: DOMAIN });
        expect(draft.response.body).to.deep.equal({ drafts: [], staleness: {} });
        expect([...draftOwners]).to.deep.equal([admin._id]);
        expect(attendCalls).to.equal(0);
    });

    it('shows an upcoming paper and still blocks the draft list', async () => {
        const tid = new ObjectId('64b00000000000000000a5e6');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'open',
            beginAt: at(HOUR),
            endAt: at(3 * HOUR),
            pids: [PROBLEM_PID],
        });
        const user = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const handler = bindPaper(user, doc, { attend: 0 });
        const thrown = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(thrown, `upcoming paper (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.phase, 'upcoming phase').to.equal('upcoming');
        expect(workspace?.locked?.reason, 'upcoming lock').to.equal('not_started');
        expect(handler.response.body.workspaceProblems, 'upcoming statements').to.deep.equal({});
        expect(handler.response.body.tdoc).to.have.property('pids').that.deep.equals([]);

        const draft = bindPaperRoute('paper_draft_list', user, doc, { attend: 0 });
        const draftThrown = await settle(draft._prepare(DOMAIN, tid).then(() => draft.get({ domainId: DOMAIN })));
        expect(errorName(draftThrown), 'upcoming draft list').to.equal('ContestNotLiveError');
        expect(draftOwners.size).to.equal(0);
    });

    it('keeps a bound client on the ended acm workspace', async () => {
        const tid = new ObjectId('64b00000000000000000a5e7');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID],
        });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 1, startAt: at(-2 * HOUR) });
        const thrown = await settle(handler.get(DOMAIN, tid));
        expect(thrown, `bound ended exam mode (${errorName(thrown)})`).to.equal(undefined);
        expect(handler.response.redirect, 'bound ended redirect').to.equal(undefined);
        expect(handler.response.template, 'bound ended template').to.equal('set_workspace.html');
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.phase, 'bound ended phase').to.equal('ended');
        expect(workspace?.urls?.practice, 'bound ended practice').to.equal(null);
    });

    it('locks an ended bound client workspace when post-contest view is closed', async () => {
        const tid = new ObjectId('64b00000000000000000a5e8');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            allowPostContestView: false,
            pids: [PROBLEM_PID],
        });
        clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 1, startAt: at(-2 * HOUR) });
        const thrown = await settle(handler.get(DOMAIN, tid));
        expect(thrown, `view-closed exam mode (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.locked?.reason, 'view-closed lock').to.equal('view_closed');
        expect(handler.response.body.pdict, 'view-closed pdict').to.deep.equal({});
        expect(handler.response.body.workspaceProblems, 'view-closed statements').to.deep.equal({});
    });

    it('redirects an unbound ended acm exam-mode entry to the problem list', async () => {
        const tid = new ObjectId('64b00000000000000000a5e9');
        const doc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            pids: [PROBLEM_PID],
        });
        const handler = bindExamMode(makeUser(CLIENT_UID), doc, { attend: 1, startAt: at(-2 * HOUR) });
        const thrown = await settle(handler.get(DOMAIN, tid));
        expect(thrown, `unbound ended exam mode (${errorName(thrown)})`).to.equal(undefined);
        expect(handler.response.redirect, 'unbound ended redirect').to.equal(`/contest/${tid.toHexString()}/problems`);
    });

    it('hides a finished paper when post-contest view is closed', async () => {
        const tid = new ObjectId('64b00000000000000000a5ea');
        const doc = makeContest({
            docId: tid,
            rule: 'exam',
            entryMode: 'open',
            beginAt: at(-2 * HOUR),
            endAt: at(-HOUR),
            allowPostContestView: false,
            pids: [PROBLEM_PID],
        });
        const handler = bindPaper(makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]), doc, { attend: 1, startAt: at(-2 * HOUR) });
        const thrown = await settle(handler._prepare(DOMAIN, tid).then(() => handler.get({ domainId: DOMAIN })));
        expect(thrown, `closed paper view (${errorName(thrown)})`).to.equal(undefined);
        const workspace = readWorkspace(handler.response.body);
        expect(workspace?.locked?.reason, 'closed paper lock').to.equal('view_closed');
        expect(handler.response.body).not.to.have.property('pdict');
        expect(handler.response.body.workspaceProblems, 'closed paper statements').to.deep.equal({});
        expect(handler.response.body).not.to.have.property('cells');
    });

    it('uses public attachment URLs only for listed problems after a configured contest without a personal round', async () => {
        const tid = new ObjectId();
        const config: SetConfig = { ...createDraftConfig('contest'), publication: 'published' };
        config.settings.authorization = {
            defaults: { problems: 'view', scoreboard: true, records: 'self', afterEnd: true },
            groups: [],
        };
        const hidden = 22;
        problemDocs.set(hidden, { ...statementProblem(), docId: hidden, pid: hidden, hidden: true });
        problemDocs.set(PROBLEM_PID, { ...statementProblem(),
            content: '![图](file://statement.png?width=50&tid=stale&issued=1&paperVersion=stale#plot)' });
        const doc = makeContest({
            docId: tid, rule: 'oi', entryMode: 'open', beginAt: at(-3 * HOUR), endAt: at(-HOUR),
            allowPostContestView: true, pids: [PROBLEM_PID, hidden], setConfig: config,
        });
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const page = bindDetail(student, doc, null);
        await page.__prepare(DOMAIN, tid);
        await page.get(DOMAIN, tid);
        expect(page.response.body.workspaceProblems).to.have.keys(String(PROBLEM_PID));
        expect(readWorkspace(page.response.body)?.action?.canSubmit).to.equal(false);
        expect(page.response.body.workspaceProblems).to.have.nested.property(`${PROBLEM_PID}.content`,
            `![图](/p/${PROBLEM_PID}/file/statement.png?width=50#plot)`);

        config.settings.authorization.defaults.afterEnd = false;
        const closed = bindDetail(student, doc, null);
        await closed.__prepare(DOMAIN, tid);
        await closed.get(DOMAIN, tid);
        expect(closed.response.body.workspaceProblems).to.deep.equal({});
    });

    it('opens in-place post-contest practice for attended configured contest students and keeps non-attendees read-only', async () => {
        const HIDDEN_PID = 22;
        const tid = new ObjectId('64b00000000000000000a5eb');
        const config: SetConfig = { ...createDraftConfig('contest'), publication: 'published' };
        config.settings.authorization = {
            defaults: { problems: 'answer', scoreboard: true, records: 'self', afterEnd: true },
            groups: [],
        };
        problemDocs.set(HIDDEN_PID, { ...statementProblem(), docId: HIDDEN_PID, pid: HIDDEN_PID, title: 'Hidden', hidden: true });
        const doc = makeContest({
            docId: tid,
            rule: 'oi',
            entryMode: 'client_required',
            beginAt: at(-3 * HOUR),
            endAt: at(-HOUR),
            allowPostContestView: true,
            allowPostContestPractice: true,
            allowPostContestSubmit: true,
            pids: [PROBLEM_PID, HIDDEN_PID],
            setConfig: config,
        });
        const startedAt = at(-3 * HOUR);
        const closedAt = at(-HOUR);
        storedRounds = [{
            _id: new ObjectId(), domainId: DOMAIN, tid, participantKey: `u:${CLIENT_UID}`, roundNo: 1,
            state: 'closed', startedAt, closedAt, paperPids: [PROBLEM_PID, HIDDEN_PID], total: 0, passed: false,
            detail: {}, scoreRevision: config.revision,
        }];
        const attended: StatusDoc = { attend: 1, startAt: startedAt, examPaperPids: [PROBLEM_PID, HIDDEN_PID] };
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);

        // 1. Attended student after client lockout: both /contest/:tid and /paper/:tid open post-contest practice.
        const detail = bindDetail(student, doc, attended);
        await detail.__prepare(DOMAIN, tid);
        await detail.get(DOMAIN, tid);
        const detailWs = readWorkspace(detail.response.body);
        expect(detailWs?.phase, 'detail phase').to.equal('ended');
        expect(detailWs?.action?.canSubmit, 'detail canSubmit').to.equal(true);
        expect(detailWs?.urls?.practice, 'detail practice url').to.equal(`/contest/${tid.toHexString()}?section=problems`);

        const paper = bindPaper(student, doc, attended);
        await paper._prepare(DOMAIN, tid);
        await paper.get({ domainId: DOMAIN });
        const paperWs = readWorkspace(paper.response.body);
        expect(paperWs?.phase, 'paper phase').to.equal('ended');
        expect(paperWs?.action?.canSubmit, 'paper canSubmit').to.equal(true);
        expect(paperWs?.urls?.practice, 'paper practice url').to.equal(`/paper/${tid.toHexString()}?section=problems`);

        // 2. View-only authorization keeps submit and practice closed on both routes.
        const viewOnlyConfig: SetConfig = structuredClone(config);
        viewOnlyConfig.settings.authorization = {
            defaults: { problems: 'view', scoreboard: true, records: 'self', afterEnd: true },
            groups: [],
        };
        const viewOnlyDoc = makeContest({ ...doc, setConfig: viewOnlyConfig });
        const viewOnlyDetail = bindDetail(student, viewOnlyDoc, attended);
        await viewOnlyDetail.__prepare(DOMAIN, tid);
        await viewOnlyDetail.get(DOMAIN, tid);
        expect(readWorkspace(viewOnlyDetail.response.body)?.action?.canSubmit, 'view-only detail canSubmit').to.equal(false);
        expect(readWorkspace(viewOnlyDetail.response.body)?.urls?.practice, 'view-only detail practice').to.equal(null);

        const viewOnlyPaper = bindPaper(student, viewOnlyDoc, attended);
        await viewOnlyPaper._prepare(DOMAIN, tid);
        await viewOnlyPaper.get({ domainId: DOMAIN });
        expect(readWorkspace(viewOnlyPaper.response.body)?.action?.canSubmit, 'view-only paper canSubmit').to.equal(false);
        expect(readWorkspace(viewOnlyPaper.response.body)?.urls?.practice, 'view-only paper practice').to.equal(null);

        // 3. During the 30-minute client lockout window, practice stays closed.
        const lockoutDoc = makeContest({ ...doc, endAt: at(-10 * 60 * 1000) });
        const lockoutDetail = bindDetail(student, lockoutDoc, attended);
        await lockoutDetail.__prepare(DOMAIN, tid);
        await lockoutDetail.get(DOMAIN, tid);
        expect(readWorkspace(lockoutDetail.response.body)?.action?.canSubmit, 'lockout detail canSubmit').to.equal(false);
        expect(readWorkspace(lockoutDetail.response.body)?.urls?.practice, 'lockout detail practice').to.equal(null);

        const lockoutPaper = bindPaper(student, lockoutDoc, attended);
        await lockoutPaper._prepare(DOMAIN, tid);
        await lockoutPaper.get({ domainId: DOMAIN });
        expect(readWorkspace(lockoutPaper.response.body)?.action?.canSubmit, 'lockout paper canSubmit').to.equal(false);
        expect(readWorkspace(lockoutPaper.response.body)?.urls?.practice, 'lockout paper practice').to.equal(null);

        // 4. Non-attendee sees public contest problems read-only, never hidden problems, and gets no practice URL.
        storedRounds = [];
        const nonAttendeeDetail = bindDetail(student, doc, null);
        await nonAttendeeDetail.__prepare(DOMAIN, tid);
        await nonAttendeeDetail.get(DOMAIN, tid);
        const nonAttendeeWs = readWorkspace(nonAttendeeDetail.response.body);
        expect(nonAttendeeWs?.phase, 'non-attendee phase').to.equal('ended');
        expect(nonAttendeeWs?.action?.canSubmit, 'non-attendee canSubmit').to.equal(false);
        expect(nonAttendeeWs?.urls?.practice, 'non-attendee practice url').to.equal(null);
        const visiblePids = (nonAttendeeWs?.groups ?? []).flatMap((group) => (group.items ?? []).map((item) => item.pid));
        expect(visiblePids, 'non-attendee visible pids').to.deep.equal([PROBLEM_PID]);
    });

    it('records genuine browser exam entry on ContestDetailHandler.get only for eligible students on open contests', async () => {
        const tid = new ObjectId();
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const teacher = makeUser(1, [PERM.PERM_EDIT_CONTEST]);

        // 1. Open running ACM contest entered by ordinary student -> records entry once
        const openDoc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-HOUR),
            endAt: at(HOUR),
        });
        const openDetail = bindDetail(student, openDoc, { attend: 1 });
        await openDetail.__prepare(DOMAIN, tid);
        await openDetail.get(DOMAIN, tid);
        expect(examEntryCalls).to.have.length(1);
        expect(examEntryCalls[0].uid).to.equal(CLIENT_UID);

        // 2. Teacher preview on open contest -> does NOT record entry
        examEntryCalls.length = 0;
        const previewDetail = bindDetail(teacher, openDoc, null);
        await previewDetail.__prepare(DOMAIN, tid);
        await previewDetail.get(DOMAIN, tid);
        expect(examEntryCalls).to.have.length(0);

        // 3. Client-required contest opened in ordinary browser -> does NOT record entry
        examEntryCalls.length = 0;
        const clientReqDoc = makeContest({ ...openDoc, entryMode: 'client_required' });
        const clientOnlyDetail = bindDetail(student, clientReqDoc, { attend: 1 });
        await clientOnlyDetail.__prepare(DOMAIN, tid);
        await clientOnlyDetail.get(DOMAIN, tid);
        expect(examEntryCalls).to.have.length(0);

        // 4. Open contest requiring invitation code without attend -> does NOT record entry
        examEntryCalls.length = 0;
        const inviteDoc = makeContest({ ...openDoc, _code: 'SECRET' });
        const inviteDetail = bindDetail(student, inviteDoc, null);
        await inviteDetail.__prepare(DOMAIN, tid);
        await inviteDetail.get(DOMAIN, tid);
        expect(examEntryCalls).to.have.length(0);

        // 5. Ended contest browsed by non-started student -> does NOT record entry
        examEntryCalls.length = 0;
        const endedDoc = makeContest({ ...openDoc, beginAt: at(-3 * HOUR), endAt: at(-HOUR) });
        const endedDetail = bindDetail(student, endedDoc, null);
        await endedDetail.__prepare(DOMAIN, tid);
        await endedDetail.get(DOMAIN, tid);
        expect(examEntryCalls).to.have.length(0);
    });

    it('attaches examControl on ordinary web /contest/:tid and withholds problems + blocks auto-start on obscurePaper (TIME.3)', async () => {
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);

        // 1. Ordinary web configured contest: workspace.examControl is embedded with contest statusUrl
        const cfgTid = new ObjectId();
        const cfg = createDraftConfig('contest');
        const cfgDoc = makeContest({
            docId: cfgTid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-HOUR),
            endAt: at(HOUR),
            pids: [PROBLEM_PID],
            setConfig: { ...cfg, publication: 'published' },
        });
        storedRounds = [{
            _id: new ObjectId(),
            domainId: DOMAIN,
            tid: cfgTid,
            participantKey: `u:${CLIENT_UID}`,
            roundNo: 1,
            state: 'open',
            startedAt: at(-30 * 60 * 1000),
            closedAt: null,
            paperPids: [PROBLEM_PID],
            total: 0,
            passed: false,
            detail: {},
        }];
        participantControlOverride = { paused: true, controlVersion: 4 };
        const cfgDetail = bindDetail(student, cfgDoc, { attend: 1 });
        await cfgDetail.__prepare(DOMAIN, cfgTid);
        await cfgDetail.get(DOMAIN, cfgTid);
        const cfgWs = readWorkspace(cfgDetail.response.body) as (ReturnType<typeof readWorkspace> & {
            examControl?: { controlVersion: number; paused: boolean; obscurePaper: boolean; statusUrl: string; canWrite: boolean };
        }) | undefined;
        expect(cfgWs?.examControl, 'configured contest examControl').to.be.an('object');
        expect(cfgWs?.examControl?.controlVersion).to.equal(4);
        expect(cfgWs?.examControl?.paused).to.equal(true);
        expect(cfgWs?.examControl?.canWrite).to.equal(false);
        expect(cfgWs?.examControl?.statusUrl).to.include(`/contest/${cfgTid.toHexString()}/round/control-status`);
        expect(cfgWs?.action?.canSubmit, 'paused contest disables initial submit').to.equal(false);

        // 2. Legacy ACM contest under pre-start pause (obscurePaper=true): withholds workspaceProblems/pdict and does NOT auto-issue startAt
        storedRounds = [];
        const acmTid = new ObjectId();
        const acmDoc = makeContest({
            docId: acmTid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-HOUR),
            endAt: at(HOUR),
            pids: [PROBLEM_PID],
        });
        participantControlOverride = { paused: true, controlVersion: 7 };
        const acmStatus: StatusDoc = { attend: 1 };
        const acmDetail = bindDetail(student, acmDoc, acmStatus);
        await acmDetail.__prepare(DOMAIN, acmTid);
        await acmDetail.get(DOMAIN, acmTid);
        const acmWs = readWorkspace(acmDetail.response.body) as (ReturnType<typeof readWorkspace> & {
            examControl?: { controlVersion: number; paused: boolean; obscurePaper: boolean; statusUrl: string };
        }) | undefined;
        expect(acmWs?.examControl?.controlVersion).to.equal(7);
        expect(acmWs?.examControl?.obscurePaper).to.equal(true);
        expect(acmWs?.examControl?.statusUrl).to.include(`/contest/${acmTid.toHexString()}/round/control-status`);
        expect(acmDetail.response.body.workspaceProblems).to.deep.equal({});
        expect(acmDetail.response.body.pdict).to.deep.equal({});
        expect(acmStatus.startAt, 'pre-start pause must not open legacy paper clock').to.equal(undefined);
    });

    it('gates ExamModeAnnouncementsHandler on obscurePaper while keeping announcements visible when paused without obscuring (T10-D-03)', async () => {
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const tid = new ObjectId();
        const acmDoc = makeContest({
            docId: tid,
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(-HOUR),
            endAt: at(HOUR),
            pids: [PROBLEM_PID],
        });
        try {
            // 1. Pre-start pause -> obscurePaper=true: bounces to /exam-mode/:tid without pdict/pids or auto-starting clock
            participantControlOverride = { paused: true, controlVersion: 5 };
            const preStartStatus: StatusDoc = { attend: 1 };
            const preStartAnn = bindPaperRoute('exam_mode_announcements', student, acmDoc, preStartStatus);
            await preStartAnn.get(DOMAIN, tid);
            expect(preStartAnn.response.redirect).to.equal(`/exam-mode/${tid.toHexString()}`);
            expect(preStartAnn.response.body.pdict).to.equal(undefined);
            expect(preStartStatus.startAt, 'obscured announcements must not trigger startLegacyClock').to.equal(undefined);

            // 2. Active switch-lock wait after start -> obscurePaper=true: bounces cleanly without pdict
            participantControlOverride = {
                paused: false,
                controlVersion: 6,
                networkWait: {
                    waiting: true,
                    reason: 'switch_machine_lock_pending',
                    obscurePaper: true,
                    confirmedLockUntil: null,
                },
            };
            const switchWaitAnn = bindPaperRoute('exam_mode_announcements', student, acmDoc, attendedStatus());
            await switchWaitAnn.get(DOMAIN, tid);
            expect(switchWaitAnn.response.redirect).to.equal(`/exam-mode/${tid.toHexString()}`);
            expect(switchWaitAnn.response.body.pdict).to.equal(undefined);

            // 3. Paused AFTER starting (obscurePaper=false): announcements remain visible with examControl attached
            participantControlOverride = { paused: true, controlVersion: 7 };
            const startedPausedAnn = bindPaperRoute('exam_mode_announcements', student, acmDoc, attendedStatus());
            await startedPausedAnn.get(DOMAIN, tid);
            expect(startedPausedAnn.response.redirect).to.equal(undefined);
            const examMode = startedPausedAnn.response.body.examMode as { contentTemplate?: string; examControl?: { paused: boolean; obscurePaper: boolean } } | undefined;
            expect(examMode?.contentTemplate).to.equal('exam_announcements.html');
            expect(examMode?.examControl?.paused).to.equal(true);
            expect(examMode?.examControl?.obscurePaper).to.equal(false);
        } finally {
            participantControlOverride = null;
        }
    });

    it('preserves /d/:domainId/ prefix on ExamModeProblemDetailHandler and ExamModeProblemSubmitHandler pre-start redirects (T06-D-06 / T06-B-5)', async () => {
        const student = makeUser(CLIENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        const tid = new ObjectId();
        const futureContest = makeContest({
            docId: tid,
            domainId: 'cs101',
            rule: 'acm',
            entryMode: 'open',
            beginAt: at(HOUR),
            endAt: at(2 * HOUR),
            pids: [PROBLEM_PID],
        });
        const domainUrl: UrlFn = (name, ...kwargsList) => `/d/cs101${handlerUrl(name, ...kwargsList)}`;

        const detail = bindPaperRoute('exam_mode_problem_detail', student, futureContest, { attend: 1 });
        detail.domain = { _id: 'cs101' };
        detail.url = domainUrl;
        detail.request.params = { tid: tid.toHexString() };
        (detail as unknown as { authoritativeDomainId: () => string }).authoritativeDomainId = () => 'cs101';
        await (detail as unknown as { _prepare: (d: string, pid: number, tid: ObjectId) => Promise<void> })._prepare('cs101', PROBLEM_PID, tid);
        expect(detail.response.redirect).to.equal(`/d/cs101/exam-mode/${tid.toHexString()}`);

        const submit = bindPaperRoute('exam_mode_problem_submit', student, futureContest, { attend: 1 });
        submit.domain = { _id: 'cs101' };
        submit.url = domainUrl;
        submit.request.params = { tid: tid.toHexString() };
        (submit as unknown as { authoritativeDomainId: () => string }).authoritativeDomainId = () => 'cs101';
        await (submit as unknown as { _prepare: (d: string, pid: number, tid: ObjectId) => Promise<void> })._prepare('cs101', PROBLEM_PID, tid);
        expect(submit.response.redirect).to.equal(`/d/cs101/exam-mode/${tid.toHexString()}`);
    });

    it('lets active viewer/verifier collaborators open legacy ContestProblemListHandler without latching and loads hidden problems (#CR-O2-3)', async () => {
        const hiddenPid = PROBLEM_PID + 1;
        problemDocs.set(hiddenPid, { ...statementProblem(), docId: hiddenPid, pid: hiddenPid, title: 'Hidden contest prob', hidden: true });
        const collabUid = CLIENT_UID + 50;
        collaboratorDoc = { uid: collabUid, role: 'collaborator', preset: 'viewer', capabilities: ['view_set'], active: true };
        const collabUser = makeUser(collabUid, [PERM.PERM_VIEW_CONTEST]);

        for (const phase of [
            { beginAt: at(HOUR), endAt: at(2 * HOUR), allowPostContestView: true },
            { ...runningWindow(), allowPostContestView: true },
            { beginAt: at(-2 * HOUR), endAt: at(-HOUR), allowPostContestView: false },
        ]) {
            afterDeadlineLatches.length = 0;
            const tid = new ObjectId();
            const doc = makeContest({ docId: tid, rule: 'acm', pids: [PROBLEM_PID, hiddenPid], ...phase });
            const list = bindContestHandler(contestModule.ContestProblemListHandler, collabUser, doc, null);
            await list.__prepare(DOMAIN, tid);
            expect(afterDeadlineLatches, '__prepare never latches afterDeadline').to.deep.equal([false]);
            afterDeadlineLatches.length = 0;
            await list.get(DOMAIN, tid);
            expect(afterDeadlineLatches, 'collaborator never latches afterDeadline in ContestProblemListHandler.get').to.deep.equal([false]);
            expect(list.response.body.visiblePids).to.deep.equal([PROBLEM_PID, hiddenPid]);
            expect(list.response.body.pdict).to.have.property(String(hiddenPid));
            await list.after!(DOMAIN, tid);
            const nav = list.response.body.overrideNav as Array<{ name: string; checker: () => boolean }> | undefined;
            const listItem = nav?.find((item) => item.name === 'contest_problemlist');
            expect(listItem?.checker(), 'overrideNav contest_problemlist visible to collaborator').to.equal(true);
        }
    });

    it('lets active viewer collaborators and PRIV_EDIT_SYSTEM admins open ExamModeProblemListHandler and ExamModeAnnouncementsHandler without bouncing (#CR-O2-3)', async () => {
        const hiddenPid = PROBLEM_PID + 1;
        problemDocs.set(hiddenPid, { ...statementProblem(), docId: hiddenPid, pid: hiddenPid, title: 'Hidden exam prob', hidden: true });
        const collabUid = CLIENT_UID + 51;
        const sysAdminUid = CLIENT_UID + 52;
        collaboratorDoc = { uid: collabUid, role: 'collaborator', preset: 'viewer', capabilities: ['view_set'], active: true };
        const collabUser = makeUser(collabUid, [PERM.PERM_VIEW_CONTEST]);
        const sysAdminWithoutEditContest = {
            ...makeUser(sysAdminUid, [PERM.PERM_VIEW_CONTEST]),
            hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM,
        };

        for (const actor of [collabUser, sysAdminWithoutEditContest]) {
            for (const phase of [
                { beginAt: at(HOUR), endAt: at(2 * HOUR) },
                runningWindow(),
            ]) {
                const tid = new ObjectId();
                const doc = makeContest({ docId: tid, rule: 'acm', entryMode: 'open', pids: [PROBLEM_PID, hiddenPid], ...phase });
                for (const routeName of ['exam_mode_problems', 'exam_mode_announcements'] as const) {
                    const handler = bindPaperRoute(routeName, actor, doc, null);
                    await (handler as unknown as { __prepare: (d: string, id: ObjectId) => Promise<void> }).__prepare(DOMAIN, tid);
                    await handler.get(DOMAIN, tid);
                    expect(handler.response.redirect, `${routeName} must not bounce preview actor`).to.equal(undefined);
                    expect(handler.response.body.visiblePids).to.deep.equal([PROBLEM_PID, hiddenPid]);
                    expect(handler.response.body.pdict).to.have.property(String(hiddenPid));
                    expect(handler.response.body.examMode).to.be.an('object');
                }
            }
        }
    });

    it('closes bound legacy homework exam-mode, start, and genuine entry at legacyDeadline formalEnd while keeping active late window open (CR3-O2-03)', async () => {
        const scheduledEnd = at(4 * HOUR);
        const onTimeAt = at(-30 * 60 * 1000);
        const closedAt = at(-10 * 60 * 1000);
        const formalEnd = closedAt;
        const closedLate = {
            revision: 2,
            late: {
                enabled: false,
                history: [{
                    until: closedAt,
                    endAt: scheduledEnd,
                    revision: 1,
                    terms: { enabled: true, onTimeAt, rules: { 1: 0.9 } },
                }],
            },
        };

        // 1. renderBoundHomeworkExamMode during [formalEnd, scheduledEnd) with allowPostContestView: false
        const entryTid = new ObjectId();
        const entryDoc = makeContest({
            docId: entryTid,
            rule: 'homework',
            entryMode: 'client_required',
            beginAt: at(-2 * HOUR),
            endAt: scheduledEnd,
            allowPostContestView: false,
            pids: [PROBLEM_PID],
            legacyDeadline: closedLate,
        });
        clientSession = { contestId: entryTid, domainId: DOMAIN, uid: CLIENT_UID };
        const student = makeUser(CLIENT_UID);
        // Even when clientFinishedAt is set, formalEnd already passed so must NOT throw ContestClientFinishedError.
        const entry = bindExamMode(student, entryDoc, { attend: 1, startAt: at(-90 * 60 * 1000), clientFinishedAt: at(-5 * 60 * 1000) });
        await entry.get(DOMAIN, entryTid);
        const entryWorkspace = readWorkspace(entry.response.body);
        expect(entryWorkspace?.locked).to.deep.equal({ reason: 'view_closed' });
        expect(entryWorkspace?.phase).not.to.equal('answering');
        expect(entry.response.body.workspaceProblems).to.deep.equal({});
        expect(entry.response.body.pdict).to.deep.equal({});
        expect(new Date(String(entryWorkspace?.window?.endAt)).getTime()).to.equal(formalEnd.getTime());
        expect((entry.response.body.tdoc as ContestDoc).endAt.getTime()).to.equal(formalEnd.getTime());
        expect(examEntryCalls).to.deep.equal([]);

        // Also must not auto-attend an unattended bound client or open paper after formalEnd
        const unattended = bindExamMode(student, entryDoc, null);
        await unattended.get(DOMAIN, entryTid);
        expect(attendCalls).to.equal(0);
        expect(currentStatus).to.equal(null);
        expect(examEntryCalls).to.deep.equal([]);

        // 2. ExamModeStartHandler.post rejects during [formalEnd, scheduledEnd), while active late window allows start
        const startTid = new ObjectId();
        const closedStartDoc = makeContest({
            docId: startTid,
            rule: 'homework',
            entryMode: 'client_required',
            duration: 1,
            beginAt: at(-2 * HOUR),
            endAt: scheduledEnd,
            pids: [PROBLEM_PID],
            legacyDeadline: closedLate,
        });
        clientSession = { contestId: startTid, domainId: DOMAIN, uid: CLIENT_UID };
        const closedStart = bindPaperRoute('exam_mode_start', student, closedStartDoc, { attend: 1 }, 'bound-session');
        closedStart.request.method = 'post';
        expect(errorName(await settle(closedStart.post(DOMAIN, startTid)))).to.equal('ValidationError');
        expect(currentStatus).to.deep.equal({ attend: 1 });

        const activeLateDoc = makeContest({
            docId: startTid,
            rule: 'homework',
            entryMode: 'client_required',
            duration: 1,
            beginAt: at(-2 * HOUR),
            endAt: scheduledEnd,
            pids: [PROBLEM_PID],
            legacyDeadline: { revision: 3, late: { enabled: true, onTimeAt, rules: { 1: 0.9 } } },
        });
        const activeStart = bindPaperRoute('exam_mode_start', student, activeLateDoc, { attend: 1 }, 'bound-session');
        activeStart.request.method = 'post';
        await activeStart.post(DOMAIN, startTid);
        expect(activeStart.response.body).to.have.property('started', true);
    });

    it('rejects ContestDetailHandler.postAttend and hides canAttend after formalEnd while preserving active late windows (CR3-O2-04)', async () => {
        const scheduledEnd = at(4 * HOUR);
        const onTimeAt = at(-30 * 60 * 1000);
        const closedAt = at(-10 * 60 * 1000);
        const closedLatePolicy = {
            enabled: false as const,
            history: [{
                until: closedAt,
                endAt: scheduledEnd,
                revision: 1,
                terms: { enabled: true as const, onTimeAt, rules: { 1: 0.9 } },
            }],
        };

        for (const purpose of ['homework', 'exam'] as const) {
            attendCalls = 0;
            const tid = new ObjectId();
            const cfg = createDraftConfig(purpose);
            cfg.publication = 'published';
            cfg.settings.late = closedLatePolicy;
            const doc = makeContest({
                docId: tid,
                rule: purpose,
                entryMode: 'client_required',
                beginAt: at(-2 * HOUR),
                endAt: scheduledEnd,
                pids: [PROBLEM_PID],
                _code: 'invite-code',
                setConfig: cfg,
            });
            const actor = makeUser(CLIENT_UID, [
                PERM.PERM_VIEW_CONTEST, PERM.PERM_ATTEND_CONTEST,
                PERM.PERM_VIEW_HOMEWORK, PERM.PERM_ATTEND_HOMEWORK,
            ]);
            const page = bindPaper(actor, doc, null);
            await page._prepare(DOMAIN, tid);
            await page.get({ domainId: DOMAIN });
            expect(readWorkspace(page.response.body)?.urls?.attend, `${purpose} workspace urls.attend`).to.equal(null);

            const legacyDetail = bindDetail(actor, makeContest({
                docId: tid,
                rule: 'ioi',
                beginAt: at(-2 * HOUR),
                endAt: scheduledEnd,
                pids: [PROBLEM_PID],
                legacyDeadline: { revision: 2, late: closedLatePolicy },
            }), null);
            await legacyDetail.__prepare(DOMAIN, tid);
            await legacyDetail.get(DOMAIN, tid);
            expect(readWorkspace(legacyDetail.response.body)?.action?.canAttend, `${purpose} legacy canAttend`).to.equal(false);
            expect(readWorkspace(legacyDetail.response.body)?.urls?.attend, `${purpose} legacy urls.attend`).to.equal(null);

            const entry = bindDetail(actor, doc, null) as DetailHandler & {
                checkPerm: (permission: bigint) => void;
                back: () => void;
                prepare: (domainId: string, id: ObjectId) => Promise<void>;
                postAttend: (domainId: string, id: ObjectId, code: string) => Promise<void>;
            };
            entry.request.method = 'post';
            entry.checkPerm = () => undefined;
            entry.back = () => undefined;
            await entry.__prepare(DOMAIN, tid);
            await entry.prepare(DOMAIN, tid);
            expect(errorName(await settle(entry.postAttend(DOMAIN, tid, 'invite-code')))).to.equal('ContestNotLiveError');
            expect(attendCalls).to.equal(0);

            // Active late window enforces client_required until bound and keeps postAttend open.
            const openCfg = createDraftConfig(purpose);
            openCfg.publication = 'published';
            openCfg.settings.late = { enabled: true, onTimeAt, rules: { 1: 0.9 } };
            const openDoc = makeContest({ ...doc, setConfig: openCfg });
            clientSession = { contestId: tid, domainId: DOMAIN, uid: CLIENT_UID };
            try {
                const openEntry = bindDetail(actor, openDoc, null) as typeof entry;
                openEntry.request.method = 'post';
                openEntry.checkPerm = () => undefined;
                openEntry.back = () => undefined;
                await openEntry.__prepare(DOMAIN, tid);
                await openEntry.prepare(DOMAIN, tid);
                await openEntry.postAttend(DOMAIN, tid, 'invite-code');
                expect(attendCalls).to.equal(1);
            } finally {
                clientSession = null;
            }
        }
    });
});
