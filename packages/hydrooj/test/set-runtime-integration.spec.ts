import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import { after as afterAll, beforeEach, describe, it, type TestContext } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, parseSetConfig, SET_EXPERIENCE_DEFAULTS, STATUS, type SetSettings } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import type { RecordDoc, Tdoc } from '../src/interface';
import { normalizeParticipationConfig, usesAcmScoring } from '../src/model/contest-participation';
import { setTeachCollaboratorCollectionForTest } from '../src/model/teach-collaborator';
import { InMemoryStudentDirectory, studentRecord } from '../src/lib/testing/in-memory-student-directory';
import { withStudentDirectory } from '../src/service/student-directory';
import { withContestTeamBoundary } from '../src/model/contest-team-gate';
import { finishLegacyPaperRecalc } from '../src/lib/legacy-paper-edit';
import { examJournalEntryFromRecord } from '../src/lib/exam-paper';
import { planMigration, SET_MIGRATE_COLLECTIONS, type MigrationSnapshot } from '../src/lib/set-migrate-tool';
import { buildVirtualContestSnapshot, evaluateVirtualContestEligibility, issueVirtualContestSnapshot } from '../src/lib/virtual-contest';
import { withSetParticipantBoundary } from '../src/lib/set-participant-boundary';
import { currentSetProblemPids, projectCurrentSetTdoc } from '../src/lib/set-problem-access';

const Module = require('module');
const originalLoad = Module._load;
const contestPath = require.resolve('../src/model/contest.ts');
const roundPath = require.resolve('../src/model/set-round.ts');
const recordPath = require.resolve('../src/model/record.ts');
const examControlPath = require.resolve('../src/model/exam-control.ts');
const data = new Map<string, any[]>();
const problems = new Map<number, any>();
let storedContest: Tdoc;

function same(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId) return right instanceof ObjectId && left.equals(right);
    if (left instanceof Date) return right instanceof Date && left.getTime() === right.getTime();
    return left === right;
}

function matches(row: any, query: any): boolean {
    return Object.entries(query).every(([key, value]: [string, any]) => {
        if (key === '$or') return value.some((clause: any) => matches(row, clause));
        if (value && typeof value === 'object' && !(value instanceof ObjectId) && !(value instanceof Date)) {
            if ('$lte' in value) return row[key] <= value.$lte;
            if ('$exists' in value) return (key in row) === value.$exists;
            if ('$nin' in value) return !value.$nin.some((i: unknown) => same(row[key], i));
            if ('$in' in value) return (Array.isArray(row[key]) ? row[key] : [row[key]]).some((v: unknown) => value.$in.some((i: unknown) => same(v, i)));
        }
        return same(row[key], value);
    });
}

function collection(name: string) {
    const rows = () => data.get(name) ?? [];
    return {
        async createIndex() { return name; },
        find(query: any) {
            return {
                sort() { return this; },
                project() { return this; },
                toArray: async () => rows().filter((row) => matches(row, query)),
            };
        },
        findOne: async (query: any) => rows().find((row) => matches(row, query)) ?? null,
        async insertOne(row: any) {
            if (!data.has(name)) data.set(name, []);
            data.get(name)!.push(row);
            return { insertedId: row._id };
        },
        async bulkWrite(writes: { updateOne: { filter: { _id: string }; update: { $setOnInsert: object } } }[]) {
            expect(name).to.equal('contest.issuedStatements');
            let matchedCount = 0;
            for (const { updateOne: { filter, update } } of writes) {
                if (await this.findOne(filter)) matchedCount++;
                else await this.insertOne({ ...filter, ...update.$setOnInsert });
            }
            return { matchedCount, upsertedCount: writes.length - matchedCount };
        },
        async findOneAndUpdate(query: any, update: any, options?: { upsert?: boolean }) {
            let row = rows().find((item) => matches(item, query));
            if (!row && options?.upsert) {
                row = { ...query, ...update.$setOnInsert };
                if (!data.has(name)) data.set(name, []);
                data.get(name)!.push(row);
            }
            if (!row) return null;
            Object.assign(row, update.$set);
            for (const [key, value] of Object.entries(update.$inc ?? {})) row[key] = (row[key] ?? 0) + Number(value);
            for (const key of Object.keys(update.$unset ?? {})) delete row[key];
            return { ...row };
        },
        async updateOne(query: any, update: any) {
            const row = await this.findOneAndUpdate(query, update);
            return { matchedCount: row ? 1 : 0 };
        },
        countDocuments: async (query: any) => rows().filter((row) => matches(row, query)).length,
    };
}

const problemModel = {
    PROJECTION_CONTEST_DETAIL: ['docId', 'title', 'config'],
    assertProblemReadyForUse() {},
    get: async (_domain: string, pid: number) => problems.get(pid) ?? null,
    getMulti: (_domain: string, query: { docId: { $in: number[] } }) => ({ toArray: async () => [...problems.values()].filter((doc) => matches(doc, query)) }),
    getList: async (_domain: string, pids: number[]) => Object.fromEntries([...problems].filter(([pid]) => pids.includes(pid))),
    claimStructureLockForSubmission: async (_domain: string, pid: number) => problems.get(pid),
};
const taskModel = {
    async deleteMany() { return { deletedCount: 0 }; },
    async addMany(tasks: RecordDoc[]) { return { 0: tasks[0]._id }; },
};
const docModel = {
    TYPE_CONTEST: 30,
    get: async () => storedContest,
    getMultiStatus: () => collection('document.status').find({ docId: storedContest.docId }),
    getStatus: (domainId: string, docType: number, docId: ObjectId, uid: number) =>
        collection('document.status').findOne({ domainId, docType, docId, uid }),
    revSetStatus: (domainId: string, docType: number, docId: ObjectId, uid: number, rev: number, set: object) =>
        collection('document.status').findOneAndUpdate({ domainId, docType, docId, uid, rev }, { $set: set, $inc: { rev: 1 } }),
    setStatus: async (_domain: string, _type: number, _tid: ObjectId, uid: number, set: object) => {
        const row = data.get('document.status')!.find((item) => item.uid === uid);
        Object.assign(row, set);
        return row;
    },
    revPushStatus: async (_domain: string, _type: number, _tid: ObjectId, uid: number, _field: string, entry: object) => {
        const row = data.get('document.status')!.find((item) => item.uid === uid);
        row.journal = [entry];
        return row;
    },
    coll: collection('document'), collStatus: collection('document.status'),
};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../model/document' && parent?.filename.endsWith('/teach-student-export-legacy.ts')) return docModel;
    if (request === '../model/problem' && /\/(?:teach-student-export-content|issued-paper-files)\.ts$/.test(parent?.filename)) {
        return { __esModule: true, default: problemModel };
    }
    if (request === '../service/db' || request === './db') return { __esModule: true, default: { collection } };
    if (request === '../service/bus' || request === './bus') return { __esModule: true, default: { parallel: async () => {} } };
    if ([contestPath, roundPath, recordPath, examControlPath].includes(parent?.filename)) {
        if (request === '../service/db') return { __esModule: true, default: { collection } };
        if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => {} } };
        if (request === './document') return docModel;
        if (request === './problem') return { __esModule: true, default: problemModel, ProblemModel: problemModel };
        if (request === './user') {
            return { __esModule: true, default: {
                getListForRender: async (_domain: string, uids: number[]) => Object.fromEntries(uids.map((uid) => [uid, { uname: `u${uid}` }])),
            } };
        }
        if (request === './record' && parent.filename !== recordPath) {
            return { __esModule: true, default: {
                coll: collection('record'), get: async (_domain: string, rid: ObjectId) => collection('record').findOne({ _id: rid }),
                getMulti: (domainId: string, query: object) => collection('record').find({ domainId, ...query }),
            } };
        }
        if (request === './domain') return { __esModule: true, default: { get: async () => ({ isTrusted: true }) } };
        if (request === './task') return { __esModule: true, default: taskModel };
        if (['./message', './oplog', './system'].includes(request)) return { __esModule: true, default: {} };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let contest: typeof import('../src/model/contest');
let examControl: typeof import('../src/model/exam-control');
let record: typeof import('../src/model/record').default;
let drafts: typeof import('../src/model/paper-draft');
let legacyStudentExports: typeof import('../src/lib/teach-student-export-legacy').legacyStudentExports;
try {
    global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
    contest = require(contestPath);
    require(roundPath);
    examControl = require(examControlPath) as typeof import('../src/model/exam-control');
    examControl.setExamControlDbForTest({ collection } as any);
    record = require(recordPath).default;
    drafts = require('../src/model/paper-draft');
    ({ legacyStudentExports } = require('../src/lib/teach-student-export-legacy'));
} finally {
    Module._load = originalLoad;
}
afterAll(() => {
    examControl.setExamControlDbForTest(null);
});

const student = { _id: 7, own: () => false, hasPerm: () => false, hasPriv: () => false };
function setup(settings: Partial<SetSettings> = {}) {
    const draft = createDraftConfig('contest');
    storedContest = {
        domainId: 'test', _id: new ObjectId(), docId: new ObjectId(), docType: 30, owner: 1, attend: 1, duration: 0,
        title: 'Set', content: '', rule: 'contest', pids: [1], score: { 1: 100 },
        beginAt: new Date(Date.now() - 3600000), endAt: new Date(Date.now() + 3600000),
        setConfig: parseSetConfig({ ...draft, publication: 'published', settings: { ...draft.settings, ...settings } }),
    } as Tdoc;
    problems.set(1, { docId: 1, title: '原题', content: '原题面', problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
    data.set('document', [storedContest]);
    data.set('document.status', [{ uid: 7, domainId: 'test', docType: 30, docId: storedContest.docId, attend: 1, score: 9999 }]);
}
function addRound(roundNo: number, closed = false) {
    const round = { _id: new ObjectId(), domainId: 'test', tid: storedContest.docId, participantKey: 'u:7',
        roundNo, state: closed ? 'closed' : 'open', paperPids: [1], startedAt: storedContest.beginAt,
        closedAt: closed ? new Date(Date.now() - 1000) : null, total: 0 };
    data.set('contest.rounds', [...data.get('contest.rounds') ?? [], round]);
    return round;
}
function addRecord(roundId: ObjectId, score = 100, acceptedAt = new Date()) {
    const rdoc = { _id: new ObjectId(), domainId: 'test', contest: storedContest.docId, uid: 7, pid: 1,
        setRoundId: roundId, setAcceptedAt: acceptedAt, status: score === 100 ? 1 : 2, score,
        judgeAt: new Date(), time: 42, memory: 64, compilerTexts: ['private'], judgeTexts: ['private'],
        testCases: [{ score: 100 }], subtasks: { 1: { score: 100, status: 1 } }, manualGrade: { score: 100 } } as unknown as RecordDoc;
    data.set('record', [...data.get('record') ?? [], rdoc]);
    return rdoc;
}

async function readCollaboratorGrades(type: 'homework' | 'exam', scores: 'acm' | 'paper', scope: 'accounts' | 'roster' = 'accounts') {
    const actor = { ...student, _id: 29 };
    data.set('teach.collaborators', [{ domainId: 'test', docType: 30, docId: storedContest._id, uid: actor._id, active: true,
        capabilities: ['view_set', 'view_grades', ...(scope === 'roster' ? ['view_roster'] : [])] }]);
    type CollaboratorCollection = ReturnType<typeof import('../src/model/teach-collaborator').requireColl>;
    const collaborators: Pick<CollaboratorCollection, 'findOne'> = { findOne: (query = {}) => collection('teach.collaborators').findOne(query) };
    setTeachCollaboratorCollectionForTest(collaborators as CollaboratorCollection);
    Module._load = function loadGrades(request: string, parent: NodeModule, isMain: boolean) {
        if (request === '../model/document') return docModel;
        if (request === '../model/training') return {};
        if (request === '../model/problem') return { __esModule: true, default: problemModel };
        if (request === '../model/user') {
            return { __esModule: true, default: {
                getMulti: (query: object) => collection('user').find(query),
            } };
        }
        if (request === '../model/record') {
            return { __esModule: true, default: { coll: {
                distinct: async () => (data.get('practiceBests') ?? []).filter((row) => row._id.paper === 'fixed').map((row) => row._id.uid),
                aggregate: () => ({ toArray: async () => data.get('practiceBests') ?? [] }),
            } } };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        data.set('user', [7, 9].map((_id) => ({ _id, uname: `account-${_id}` })));
        const { loadTeachGradeParticipants } = require('../src/lib/teach-participants') as typeof import('../src/lib/teach-participants');
        return await loadTeachGradeParticipants('test', actor, type, storedContest.docId, scope, scores);
    } finally {
        Module._load = originalLoad;
        setTeachCollaboratorCollectionForTest(null);
    }
}

beforeEach(() => {
    data.clear();
    problems.clear();
    setup();
});

describe('configured sets runtime integrations', () => {
    (['homework', 'exam'] as const).forEach((type) => {
        it(`keeps teacher grade practice and official ACM facts separate for ${type}`, async () => {
            storedContest.rule = type;
            storedContest.setConfig.purpose = type;
            storedContest.setConfig.settings.codePolicy = 'acm';
            storedContest.setConfig.settings.late = { enabled: false, practice: true };
            storedContest.endAt = new Date(Date.now() - 500);
            const round = addRound(1, true);
            const rdoc = addRecord(round._id, 100, new Date(+round.startedAt + 60_000));
            data.set('practiceBests', [
                { _id: { uid: 7, paper: round._id.toHexString(), pid: 1 }, best: 45, accepted: 0, pending: 1 },
                { _id: { uid: 7, paper: new ObjectId().toHexString(), pid: 1 }, best: 100, accepted: 1, pending: 0 },
                { _id: { uid: 9, paper: 'fixed', pid: 1 }, best: 100, accepted: 1, pending: 0 },
            ]);
            const result = await readCollaboratorGrades(type, 'acm');
            if (!('rows' in result)) throw new Error('missing grade rows');
            expect(result.rows[0].at(-1)).to.include({ practiceColumn: 'code' });
            expect(result.rows).to.have.length(2);
            expect(result.rows[1][1]).to.include({ raw: 7, value: 'account-7', formalSubmitted: true });
            expect(result.rows[1][2].value).to.equal('1');
            expect(result.rows[1].at(-1)?.practice).to.deep.equal({ formal: 1, best: 0, pending: true });
            expect(result).to.have.deep.property('pdict', { 1: { nAccept: 1, nSubmit: 1 } });
            expect(result).to.have.property('participationMode', 'individual');
            for (const secret of ['原题面', 'private', 'practiceRounds', rdoc._id.toHexString(), round._id.toHexString()]) {
                expect(JSON.stringify(result)).not.to.include(secret);
            }
        });
    });

    it('reads fixed paper grades and column totals for a grades-only collaborator before public feedback', async () => {
        storedContest.rule = 'exam';
        storedContest.setConfig.purpose = 'exam';
        const settings = storedContest.setConfig.settings;
        settings.codePolicy = 'highest';
        settings.feedback.code.when = 'after_deadline';
        settings.experience = { ...SET_EXPERIENCE_DEFAULTS, hideTotalScore: true, showDisplayName: true };
        const round = addRound(1);
        storedContest.lockAt = new Date(+round.startedAt + 30_000);
        addRecord(round._id, 77, new Date(+round.startedAt + 60_000));
        const result = await readCollaboratorGrades('exam', 'paper');
        if (!('rows' in result)) throw new Error('missing grade rows');
        expect(result.rows[0].map(({ type }) => type)).to.deep.equal(['rank', 'user', 'total_score', 'problem']);
        expect(result.rows[1][2].score).to.equal(77);
        expect(result.rows[1][3].value).to.equal('77');
        expect(result).to.have.deep.property('pdict', { 1: { nAccept: 0, nSubmit: 1 } });
        expect(result.participants[0]).to.include({ uid: 7, uname: 'account-7', studentId: '', realName: '' });
        expect(result.groups).to.deep.equal([]);
        expect(JSON.stringify(result)).not.to.include('原题面');
    });

    it('returns the scoring round times with closed fixed and drawn exam grades for a grades-only collaborator', async () => {
        storedContest.rule = 'exam';
        storedContest.setConfig.purpose = 'exam';
        const settings = storedContest.setConfig.settings;
        settings.codePolicy = 'highest';
        const first = addRound(1, true);
        first.closedAt = new Date(+first.startedAt + 62_000);
        addRecord(first._id, 77, new Date(+first.startedAt + 60_000));
        const status = data.get('document.status')![0];
        Object.assign(status, { setRoundId: first._id, setRoundClosedAt: first.closedAt });

        const check = async (selected: typeof first, score: number) => {
            const result = await readCollaboratorGrades('exam', 'paper');
            if (!('rows' in result)) throw new Error('missing grade rows');
            expect(result.rows[1][2].score).to.equal(score);
            expect(result.participants[0]).to.include({
                uid: 7, startAt: selected.startedAt.toISOString(), finalizedAt: selected.closedAt!.toISOString(),
                studentId: '', realName: '',
            });
            expect(JSON.stringify(result)).not.to.include(selected._id.toHexString());
        };
        await check(first, 77);
        settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: true, allowRepeatAcrossRounds: true };
        settings.retake = { ...settings.retake, extra: 1, onlyAfterFail: false, pick: 'highest_total' };
        const second = addRound(2, true);
        second.startedAt = new Date(+first.closedAt + 1000);
        addRecord(second._id, 0, new Date(+second.startedAt + 60_000));
        Object.assign(status, { startAt: second.startedAt, paperFinalizedAt: second.closedAt });
        await check(first, 77);
        settings.retake.pick = 'last_round';
        await check(second, 0);
    });

    it('uses the open drawn homework round times and leaves an unissued paper unstarted', async () => {
        storedContest.rule = 'homework';
        storedContest.setConfig.purpose = 'homework';
        storedContest.setConfig.settings.codePolicy = 'highest';
        storedContest.setConfig.settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: true, allowRepeatAcrossRounds: true };
        const first = addRound(1);
        data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 9, startAt: first.startedAt });
        const result = await readCollaboratorGrades('homework', 'paper');
        expect(result.participants[0]).to.include({ uid: 7, startAt: first.startedAt.toISOString(), finalizedAt: null });
        expect(result.participants[1]).to.include({ uid: 9, startAt: null, finalizedAt: null });
    });

    it('distinguishes zero solved from an unissued ACM exam before practice opens', async () => {
        storedContest.rule = 'exam';
        storedContest.setConfig.purpose = 'exam';
        storedContest.setConfig.settings.codePolicy = 'acm';
        data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 9 });
        addRecord(addRound(1, true)._id, 0, new Date(+storedContest.beginAt + 60_000));
        const result = await readCollaboratorGrades('exam', 'acm');
        if (!('rows' in result)) throw new Error('missing grade rows');
        expect(result.rows[1][1].raw).to.equal(7);
        expect(result.rows[1][1].formalSubmitted).not.to.equal(false);
        expect(result.rows[1][2].value).to.equal('0');
        expect(result.rows[2][1]).to.include({ raw: 9, formalSubmitted: false });
    });

    it('marks an unissued ACM team separately from a team with a zero solved round', async () => {
        storedContest.participationMode = 'team';
        storedContest.setConfig.settings.codePolicy = 'acm';
        const team = { teamId: new ObjectId(), domainId: 'test', contestId: storedContest.docId, revision: 1,
            active: true, captainUid: 7, memberUids: [7], name: 'Here', nameKey: 'here' };
        const absent = { ...team, teamId: new ObjectId(), name: 'Absent', nameKey: 'absent', captainUid: 9, memberUids: [9] };
        data.set('contest.teams', [team, absent]);
        addRound(1, true).participantKey = `t:${team.teamId}`;
        const { rows } = await contest.getTeachGradeBoard(storedContest, new Map([[7, 'student']]), true);
        expect(rows[1][1].formalSubmitted).not.to.equal(false);
        expect(rows[1][2].value).to.equal('0');
        expect(rows[2][1]).to.include({ value: 'Absent', formalSubmitted: false });
    });

    it('limits practice-only homework rows to the authorized grade roster and keeps their formal grade blank', async () => {
        storedContest.rule = 'homework';
        storedContest.setConfig.purpose = 'homework';
        storedContest.setConfig.settings.codePolicy = 'acm';
        storedContest.setConfig.settings.late = { enabled: false, practice: true };
        storedContest.endAt = new Date(Date.now() - 500);
        data.set('practiceBests', [{ _id: { uid: 9, paper: 'fixed', pid: 1 }, best: 100, accepted: 1, pending: 0 }]);
        const directory = new InMemoryStudentDirectory({ students: [studentRecord({
            domainId: 'test', boundUserId: 9, studentId: '0009', realName: '仅补题',
        })] });
        const result = await withStudentDirectory(directory, () => readCollaboratorGrades('homework', 'acm', 'roster'));
        if (!('rows' in result)) throw new Error('missing grade rows');
        expect(result.participants.find((row) => row.uid === 9)).to.include({ attended: false, realName: '仅补题' });
        expect(result.rows[1][1]).to.include({ raw: 7, formalSubmitted: false });
        expect(result.rows[2][1]).to.include({ raw: 9, value: 'account-9', practiceOnly: true, formalSubmitted: false });
        expect(result.rows[2][2].value).to.equal('');
        expect(result.rows[2].at(-1)?.practice).to.deep.equal({ formal: null, best: 1, pending: false });
        expect(result).to.have.deep.property('pdict', { 1: { nAccept: 0, nSubmit: 0 } });
    });

    it('reports the current grade participation mode on an empty team board', async () => {
        storedContest.setConfig.settings.codePolicy = 'acm';
        storedContest.participationMode = 'team';
        const result = await readCollaboratorGrades('exam', 'acm');
        expect(result).to.have.property('participationMode', 'team');
        expect(result).to.have.property('rows').with.length(1);
    });

    it('distinguishes a zero fixed paper grade from an account with no issued round', async () => {
        storedContest.setConfig.settings.codePolicy = 'highest';
        data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 9 });
        addRecord(addRound(1, true)._id, 0, new Date(+storedContest.beginAt + 60_000));
        const result = await readCollaboratorGrades('exam', 'paper');
        if (!('rows' in result)) throw new Error('missing grade rows');
        expect(result.rows[1][1].raw).to.equal(7);
        expect(result.rows[1][1].formalSubmitted).not.to.equal(false);
        expect(result.rows[1][2].score).to.equal(0);
        expect(result.rows[2][1]).to.include({ raw: 9, formalSubmitted: false });
    });

    [0, 1799_999, 1800_000].forEach((remaining) => {
        it(`rechecks opening after statement capture with ${remaining} ms left`, async () => {
            const { openOrResumeRound } = require(roundPath) as typeof import('../src/model/set-round');
            const settings = storedContest.setConfig.settings;
            settings.codePolicy = 'highest';
            settings.personalLimit = { hours: 0.5, requireFullWindow: true };
            const issuedAt = new Date(+storedContest.endAt - remaining);
            const input = {
                domainId: 'test', tid: storedContest.docId, uid: 7, settings,
                clock: () => data.get('contest.issuedStatements')?.length ? issuedAt : new Date(),
                beginAt: storedContest.beginAt, endAt: storedContest.endAt, poolPids: storedContest.pids,
                poolKinds: new Map([[1, 'programming' as const]]), randomInt: () => 0,
            };
            if (remaining < 1800_000) {
                await rejects(openOrResumeRound(input), (e: unknown) => e instanceof ValidationError);
                expect(data.get('contest.rounds') ?? []).to.have.length(0);
            } else {
                const issued = await openOrResumeRound(input);
                expect(+issued.startedAt).to.equal(+issuedAt);
                expect(+issued.baseDeadlineAt).to.equal(+storedContest.endAt);
            }
            expect(data.get('contest.issuedStatements')).to.have.length(1);
        });
    });

    it('issues a new draw after hand-in, resumes it unchanged, and hides the pool from participants', async () => {
        const { openOrResumeRound } = require(roundPath) as typeof import('../src/model/set-round');
        const settings = storedContest.setConfig.settings;
        settings.draw = { enabled: true, quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: false,
            pools: [{ id: 'a', name: '内部题组', kind: 'programming', pids: [2, 3], count: 1 }] };
        settings.retake.extra = 1;
        storedContest.pids = [1, 2, 3];
        storedContest.score = { 1: 10, 2: 20, 3: 20 };
        for (const pid of [2, 3]) problems.set(pid, { ...problems.get(1), docId: pid });
        addRound(1, true).paperPids = [1, 2];
        const input = {
            domainId: 'test', tid: storedContest.docId, uid: 7, settings,
            beginAt: storedContest.beginAt, endAt: storedContest.endAt, poolPids: storedContest.pids,
            poolKinds: new Map(storedContest.pids.map((pid) => [pid, 'programming' as const])), randomInt: () => 0,
        };
        const issued = await openOrResumeRound(input);
        expect(issued.roundNo).to.equal(2);
        expect(issued.paperPids).to.deep.equal([1, 3]);
        expect(Object.keys(issued.issuedStatements!)).to.deep.equal(['1', '3']);
        expect(data.get('contest.issuedStatements')).to.have.length(2);
        problems.get(1).content = '改后题面';
        const resumed = await openOrResumeRound({ ...input, randomInt: () => { throw new Error('a resumed paper was redrawn'); } });
        expect(resumed._id.equals(issued._id)).to.equal(true);
        expect(resumed.issuedStatements).to.deep.equal(issued.issuedStatements);
        expect(data.get('contest.issuedStatements')!.map((row) => row.statement)).to.deep.equal(['原题面', '原题面']);
        const projected = await projectCurrentSetTdoc(storedContest, 7, false);
        expect(projected.pids).to.deep.equal([1, 3]);
        expect(projected.setConfig.settings.draw.pools).to.equal(undefined);
        expect(projected.score).to.deep.equal({ 1: 10, 3: 20 });
        expect(storedContest.setConfig.settings.draw.pools?.[0].pids).to.deep.equal([2, 3]);
    });

    it('reports a legacy strict redraw shortage without issuing a duplicate paper', async () => {
        const { openOrResumeRound } = require(roundPath) as typeof import('../src/model/set-round');
        const settings = storedContest.setConfig.settings;
        settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: true, allowRepeatAcrossRounds: false };
        settings.retake.extra = 1;
        addRound(1, true);
        await rejects(openOrResumeRound({
            domainId: 'test', tid: storedContest.docId, uid: 7, settings,
            beginAt: storedContest.beginAt, endAt: storedContest.endAt, poolPids: storedContest.pids,
            poolKinds: new Map([[1, 'programming']]), randomInt: () => 0,
        }), (e: unknown) => e instanceof ValidationError && /还缺 1 道题/.test(e.params[2]));
        expect(data.get('contest.rounds')).to.have.length(1);
    });

    it('uses one virtual draw signature per distribution and filters the virtual score map to issued ids', () => {
        storedContest.pids = [1, 2, 3, 4, 5];
        storedContest.score = { 1: 10, 2: 20, 3: 20, 4: 20, 5: 20 };
        const rows = storedContest.pids.map((docId) => ({ ...problems.get(1), docId }));
        const pools = [{ id: 'a', name: '数组', kind: 'programming' as const, pids: [2, 3], count: 1 },
            { id: 'b', name: '循环', kind: 'programming' as const, pids: [4, 5], count: 1 }];
        storedContest.setConfig.settings.draw = { enabled: true, quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: true, pools };
        const issued = issueVirtualContestSnapshot(storedContest, rows);
        expect(issued.pids).to.have.length(3);
        expect(issued.pids).to.include(1);
        for (const pool of pools) expect(issued.pids.filter((pid) => pool.pids.includes(pid))).to.have.length(1);
        expect(Object.keys(issued.score).map(Number)).to.deep.equal(issued.pids);
        expect(issued.drawSignature).to.be.a('string');
        pools[0].name = '改名';
        expect(buildVirtualContestSnapshot(storedContest).drawSignature).to.equal(issued.drawSignature);
        pools[0].pids = [2, 4];
        pools[1].pids = [3, 5];
        expect(buildVirtualContestSnapshot(storedContest).drawSignature).not.to.equal(issued.drawSignature);
    });
    it('opens own record routes for a published contest preset without looking up a missing RULES key', () => {
        expect(contest.canShowSelfRecord.call({ user: student } as never, storedContest)).to.equal(true);
        expect(contest.canShowRecord.call({ user: student } as never, storedContest)).to.equal(false);
    });

    it('uses the record round for after-round feedback and does not mutate the original record', async () => {
        storedContest.setConfig.settings.feedback.code = { when: 'after_round', reveal: 'full', afterDeadline: 'same' };
        const closed = addRound(1, true);
        const open = addRound(2);
        const first = addRecord(closed._id);
        const second = addRecord(open._id);
        second.scoreCancellation = { before: { score: 100, status: 1 } } as RecordDoc['scoreCancellation'];
        expect((await contest.applyProjection(storedContest, first, student as never)).score).to.equal(100);
        const hidden = await contest.applyProjection(storedContest, second, student as never);
        expect(hidden.score).to.equal(undefined);
        expect(hidden.status).to.equal(undefined);
        expect(hidden.testCases).to.deep.equal([]);
        expect(hidden.manualGrade).to.equal(undefined);
        expect(hidden.scoreCancellation).to.equal(undefined);
        expect(second.score).to.equal(100);
    });

    it('keeps verdict-only feedback free of scores, cases and grading comments', async () => {
        storedContest.setConfig.settings.feedback.code = { when: 'immediate', reveal: 'verdict', afterDeadline: 'same' };
        const rdoc = addRecord(addRound(1)._id);
        const visible = await contest.applyProjection(storedContest, rdoc, student as never);
        expect(visible.status).to.equal(1);
        expect(visible.score).to.equal(undefined);
        expect(visible.testCases).to.deep.equal([]);
        expect(visible.manualGrade).to.equal(undefined);
        expect(visible.compilerTexts).to.deep.equal([]);
    });

    it('uses configured end/deadline policy instead of an old startAt or duration flag', async () => {
        storedContest.duration = 0.01;
        storedContest.setConfig.settings.personalLimit.hours = 1;
        expect(contest.isOngoing(storedContest, { startAt: new Date(0) })).to.equal(true);
        expect(contest.isDone(storedContest, { startAt: new Date(0) })).to.equal(false);
        expect(contest.homeworkStartRequired(storedContest, {})).to.equal(false);
        storedContest.setConfig.settings.feedback.code = { when: 'after_release', reveal: 'none', afterDeadline: 'full' };
        const rdoc = addRecord(addRound(1)._id);
        storedContest.endAt = new Date(Date.now() - 1);
        expect((await contest.applyProjection(storedContest, rdoc, student as never)).score).to.equal(100);
    });

    it('ranks the frozen submission facts instead of the live persistent score', async () => {
        storedContest.lockAt = new Date(Date.now() - 30000);
        const round = addRound(1);
        addRecord(round._id, 40, new Date(storedContest.lockAt.getTime() - 1000));
        addRecord(round._id, 100, new Date(storedContest.lockAt.getTime() + 1000));
        const [, rows, , dict] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        expect(dict[1]).to.include({ nAccept: 0, nSubmit: 1 });
        expect(rows[1].find((cell) => cell.type === 'total_score')?.value).to.equal('40/100');
        expect(data.get('document.status')![0].score).to.equal(9999);
    });

    it('counts formal submissions across rounds but counts each solver only once per question', async () => {
        storedContest.pids = [1, 2];
        problems.set(2, { docId: 2, problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
        const first = addRound(1, true);
        first.paperPids.push(2);
        addRecord(first._id, 40);
        addRecord(first._id);
        const redo = addRound(2);
        redo.paperPids.push(2);
        addRecord(redo._id);
        const other = addRound(1);
        other.paperPids.push(2);
        other.participantKey = 'u:8';
        data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 8 });
        addRecord(other._id, 0).uid = 8;
        Object.assign(addRecord(other._id, 0), { uid: 8, status: STATUS.STATUS_WAITING, judgeAt: null });
        addRecord(other._id).status = STATUS.STATUS_CANCELED;
        addRecord(other._id).status = STATUS.STATUS_IGNORED;
        addRecord(new ObjectId()); // Not a round of this set.
        const [, , , dict] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        expect(dict[1]).to.include({ nAccept: 1, nSubmit: 5 });
        expect(dict[2]).to.include({ nAccept: 0, nSubmit: 0 });
    });

    it('counts a team once when two of its members pass the same question', async () => {
        storedContest.participationMode = 'team';
        storedContest.setConfig.settings.codePolicy = 'acm';
        const teamId = new ObjectId();
        data.set('contest.teams', [{ teamId, domainId: 'test', contestId: storedContest.docId,
            active: true, captainUid: 7, memberUids: [7, 8], name: 'Team' }]);
        const round = addRound(1);
        round.participantKey = `t:${teamId.toHexString()}`;
        for (const uid of [7, 8]) Object.assign(addRecord(round._id), { uid, contestTeamId: teamId });
        const [, rows, , dict] = await contest.getScoreboard.call({ user: { ...student, hasPriv: () => true, own: () => true }, translate: String } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        expect(rows).to.have.length(2);
        expect(dict[1]).to.include({ nAccept: 1, nSubmit: 2 });
    });

    it('uses the original journal for a locked grade and withholds counts when only the grade survives', async () => {
        const round = addRound(1, true);
        const rid = ObjectId.createFromTime(Math.floor(+round.startedAt / 1000) + 60);
        const status = data.get('document.status')![0];
        Object.assign(status, { _id: new ObjectId(), journal: [{ rid, pid: 1, status: STATUS.STATUS_ACCEPTED }] });
        Object.assign(round, { detail: { 1: { pid: 1, rid, status: STATUS.STATUS_ACCEPTED, score: 100, acceptedAt: rid.getTimestamp() } },
            legacy: { sourceRule: 'ioi', sourceStatusId: status._id, missingRounds: 0, incompleteHistory: true, scoreLocked: true } });
        const board = () => contest.getScoreboard.call({ user: student, translate: String } as never, 'test', storedContest.docId,
            { isExport: false, showDisplayName: false });
        expect((await board())[3][1]).to.include({ nSubmit: 1, nAccept: 1 });
        status.journal = [];
        const [, rows, , dict] = await board();
        expect(rows[1].at(-1)?.score).to.equal(100);
        expect(dict[1]).not.to.have.property('nSubmit');
        expect(dict[1]).not.to.have.property('nAccept');
    });

    it('does not disclose scores or ranking order before code feedback opens', async () => {
        storedContest.setConfig.settings.feedback.code.when = 'after_release';
        addRecord(addRound(1)._id);
        const [, rows, , dict] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        expect(dict[1]).not.to.have.property('nAccept');
        expect(dict[1]).not.to.have.property('nSubmit');
        expect(rows[1].find((cell) => cell.type === 'total_score')?.value).to.equal('0/100');
        expect(rows[1].at(-1)?.value).to.equal('-');
        expect(await contest.canFilterRecordStatus(storedContest, false)).to.equal(false);
        expect(await contest.canFilterRecordStatus(storedContest, true)).to.equal(true);
    });

    it('shows ACM accepted count and penalty for the configured contest rule', async () => {
        storedContest.setConfig.settings.codePolicy = 'acm';
        storedContest.setConfig.settings.feedback.code.reveal = 'verdict';
        const round = addRound(1);
        addRecord(round._id, 0, new Date(round.startedAt.getTime() + 1000));
        addRecord(round._id, 100, new Date(round.startedAt.getTime() + 60000));
        const [, rows, , dict] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        expect(dict[1]).to.include({ nAccept: 1, nSubmit: 2 });
        expect(rows[1].at(-1)).not.to.have.property('problemCounts');
        expect(rows[1].find((cell) => cell.type === 'solved')?.value).to.equal('1');
        expect(rows[1].find((cell) => cell.type === 'time')?.raw).to.equal(1260);
        expect(rows[1].at(-1)?.scorePercentage).to.equal(undefined);
    });

    (['individual', 'team'] as const).forEach((mode) => {
        it(`reads teacher ACM grades for ${mode} contestants before feedback, without private record or roster fields`, async () => {
            storedContest.participationMode = mode;
            const settings = storedContest.setConfig.settings;
            settings.codePolicy = 'acm';
            settings.feedback.code.when = 'after_deadline';
            settings.experience = { ...SET_EXPERIENCE_DEFAULTS, hideTotalScore: true, showDisplayName: true };
            const round = addRound(1);
            storedContest.lockAt = new Date(+round.startedAt + 30000);
            const rdoc = addRecord(round._id, 100, new Date(+round.startedAt + 60000));
            const teamId = new ObjectId();
            if (mode === 'team') {
                data.set('contest.teams', [{ teamId, domainId: 'test', contestId: storedContest.docId,
                    active: true, captainUid: 7, memberUids: [7, 8], name: 'Team' }]);
                round.participantKey = `t:${teamId.toHexString()}`;
                rdoc.contestTeamId = teamId;
            }
            data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 9, attend: 0 });
            const accounts = new Map([[7, 'student']]);
            if (mode === 'team') accounts.set(8, 'mate');
            const rows = await contest.getAcmGradeRows(storedContest, accounts, false);
            expect(rows).to.have.length(2);
            expect(rows[0].map((cell) => cell.type)).to.deep.equal(['rank', 'user', 'solved', 'time', 'problem']);
            expect(rows[1][2].value).to.equal('1');
            expect(rows[1][3].raw).to.equal(60);
            expect(rows[1][4].value).to.match(/^\+/);
            if (mode === 'team') expect(rows[1][1].team).to.deep.equal({ teamId: teamId.toHexString(), name: 'Team', captainUid: 7, memberUids: [7, 8] });
            expect(JSON.stringify(rows)).not.to.include(rdoc._id.toHexString());
            expect(data.get('document.status')![0].score).to.equal(9999);
            expect(storedContest.unlocked).not.to.equal(true);
        });
    });

    it('reads teacher ACM grades from the locked legacy journal without changing its frozen results', async () => {
        storedContest.rule = 'acm';
        delete storedContest.setConfig;
        storedContest.beginAt = new Date(Math.floor(+storedContest.beginAt / 1000) * 1000);
        storedContest.lockAt = new Date(+storedContest.beginAt + 30000);
        const status = data.get('document.status')![0];
        const rid = ObjectId.createFromTime(+storedContest.beginAt / 1000 + 60);
        Object.assign(status, { accept: 0, time: 0, journal: [{ rid, pid: 1, status: STATUS.STATUS_ACCEPTED, score: 100 }] });
        const rows = await contest.getAcmGradeRows(storedContest, new Map([[7, 'student']]), false);
        expect(rows[1][2].value).to.equal('1');
        expect(rows[1][3].raw).to.equal(60);
        expect(rows[1][4].value).to.match(/^\+/);
        expect(status.accept).to.equal(0);
    });

    function legacyAcmFixture() {
        storedContest.rule = 'acm';
        delete storedContest.setConfig;
        storedContest.beginAt = new Date(Math.floor(+storedContest.beginAt / 1000) * 1000);
        const rid = ObjectId.createFromTime(+storedContest.beginAt / 1000 + 60);
        const accepted = { rid: new ObjectId(`${rid.toHexString().slice(0, -1)}1`), pid: 1, status: STATUS.STATUS_ACCEPTED, score: 100 };
        const wrong = { rid, pid: 1, status: STATUS.STATUS_WRONG_ANSWER, score: 0 };
        const status = data.get('document.status')![0];
        return { accepted, wrong, status, accounts: new Map([[7, 'student']]) };
    }

    it('excludes canceled and ignored submissions from legacy ACM teacher counts', async () => {
        const { accepted, status, accounts } = legacyAcmFixture();
        for (const verdict of [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED]) {
            const journal = [{ ...accepted, status: verdict, score: 0 }];
            Object.assign(status, { journal }, contest.RULES.acm.stat(storedContest, journal));
            const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
            expect(pdict[1]).to.deep.equal({ nSubmit: 0, nAccept: 0 });
            expect(rows[1][4].problemCounts).to.deep.equal({ nSubmit: 0, nAccept: 0 });
        }
    });

    it('keeps legacy ACM totals but omits teacher counts when only totals survive', async () => {
        const { status, accounts } = legacyAcmFixture();
        Object.assign(status, { accept: 1, time: 60 });
        const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
        expect(rows[1][2].value).to.equal('1');
        expect(rows[1][3].raw).to.equal(60);
        expect(pdict[1]).to.deep.equal({});
        expect(rows[1][4]).not.to.have.property('problemCounts');
    });

    it('keeps verified legacy ACM counts when part of the solved history is missing', async () => {
        const { accepted, status, accounts } = legacyAcmFixture();
        storedContest.pids = [1, 2];
        Object.assign(status, { journal: [accepted], accept: 2, time: 120 });
        const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
        expect(rows[1][2].value).to.equal('2');
        expect(pdict[1]).to.deep.equal({ nSubmit: 1, nAccept: 1 });
        expect(pdict[2]).to.deep.equal({});
        expect(rows[1][5]).not.to.have.property('problemCounts');
    });

    it('matches official unlock order on teacher ACM grades when a smaller RID follows a same-second AC', async () => {
        const { accepted, wrong, status, accounts } = legacyAcmFixture();
        storedContest.lockAt = new Date(+storedContest.beginAt + 30000);
        const journal = [accepted, wrong];
        Object.assign(status, { journal }, contest.RULES.acm.stat(storedContest, journal));
        const official = contest.RULES.acm.stat({ ...storedContest, unlocked: true }, journal);
        expect(official.time).to.equal(60);
        const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
        expect(rows[1][3].raw).to.equal(official.time);
        expect(rows[1][4].value).to.match(/^\+\n/);
        expect(rows[1][4].problemCounts).to.deep.equal({ nSubmit: 2, nAccept: 1 });
        expect(pdict[1]).to.deep.equal({ nSubmit: 2, nAccept: 1 });
        expect(status.journal).to.deep.equal([accepted, wrong]);
        expect(status.accept).to.equal(0);
    });

    it('keeps team RID tie-breaking on locked legacy teacher ACM grades', async () => {
        const { accepted, wrong, accounts } = legacyAcmFixture();
        storedContest.participationMode = 'team';
        storedContest.lockAt = new Date(+storedContest.beginAt + 30000);
        const teamId = new ObjectId();
        const journal = [accepted, wrong];
        data.set('contest.teams', [{ teamId, domainId: 'test', contestId: storedContest.docId,
            active: true, captainUid: 7, memberUids: [7], name: 'Team' }]);
        data.set('contest.teamStatuses', [{ domainId: 'test', contestId: storedContest.docId, teamId, journal,
            ...contest.RULES.acm.stat(storedContest, journal) }]);
        const rows = await contest.getAcmGradeRows(storedContest, accounts, false);
        expect(rows[1][3].raw).to.equal(1260);
        expect(rows[1][4].value).to.match(/^\+1\n/);
        expect(journal).to.deep.equal([accepted, wrong]);
    });

    it('refuses teacher ACM grades when legacy results lack totals or a frozen submission journal', async () => {
        const { accepted, wrong, status, accounts } = legacyAcmFixture();
        const grade = () => contest.getAcmGradeRows(storedContest, accounts, false);
        const result = contest.RULES.acm.stat(storedContest, [accepted]);
        for (const key of ['accept', 'time']) {
            Object.assign(status, result);
            delete status[key];
            await rejects(grade(), (error: unknown) => error instanceof ValidationError && /通过数|罚时/.test(error.params[2]));
        }
        storedContest.lockAt = new Date(+storedContest.beginAt + 30000);
        Object.assign(status, contest.RULES.acm.stat(storedContest, [accepted]));
        await rejects(grade(), (error: unknown) => error instanceof ValidationError && /提交日志/.test(error.params[2]));
        status.journal = [wrong];
        await rejects(grade(), (error: unknown) => error instanceof ValidationError && /提交日志/.test(error.params[2]));
        status.journal = [];
        await rejects(grade(), (error: unknown) => error instanceof ValidationError && /提交日志/.test(error.params[2]));
        delete status.detail;
        expect(status.display[1].npending).to.equal(1);
        await rejects(grade(), (error: unknown) => error instanceof ValidationError && /提交日志/.test(error.params[2]));
        delete status.display;
        expect((await grade())[1][2].value).to.equal('0');
    });

    [
        { scenario: 'migrating a frozen journal without Records', historical: false, withRecords: false },
        { scenario: 'an earlier frozen migration without Records', historical: true, withRecords: false },
        { scenario: 'migrating opposite same-second Record and journal orders', historical: false, withRecords: true },
    ].forEach(({ scenario, historical, withRecords }) => {
        it(`reads the official ACM result after ${scenario}`, async () => {
            const { accepted, wrong, status, accounts } = legacyAcmFixture();
            storedContest.lockAt = new Date(+storedContest.beginAt + 30_000);
            storedContest.endAt = new Date(+storedContest.beginAt + 600_000);
            const journal = [accepted, historical || withRecords ? wrong : { ...wrong, rid: ObjectId.createFromTime(+storedContest.beginAt / 1000 + 61) }];
            const frozen = contest.RULES.acm.stat(storedContest, journal);
            const official = contest.RULES.acm.stat({ ...storedContest, unlocked: true }, journal);
            expect(frozen.accept).to.equal(0);
            expect(official.time).to.equal(60);
            Object.assign(status, { _id: new ObjectId(), journal }, frozen);
            const snapshot = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((name) => [name, []])) as MigrationSnapshot;
            snapshot.document.push(storedContest, { ...problems.get(1), _id: new ObjectId(), domainId: 'test', docType: 10 });
            snapshot['document.status'].push(status);
            if (withRecords) {
                for (const { rid, ...submission } of [wrong, accepted]) {
                    snapshot.record.push({ ...submission, _id: rid, uid: 7, domainId: 'test', contest: storedContest.docId, judgeAt: new Date() });
                }
            }
            const plan = planMigration(snapshot, { domainId: 'test', tids: [storedContest.docId] },
                { databaseName: 'test', connectionFingerprint: 'fixture' }, new Date());
            expect(plan.diagnostics).to.deep.equal([]);
            const round = plan.mutations.find((change) => change.collection === 'contest.rounds')!.after;
            const migrated = plan.mutations.find((change) => change.collection === 'document.status')!.after;
            storedContest.setConfig = plan.mutations.find((change) => change.collection === 'document')!.after.setConfig;
            expect(round.legacy.scoreLocked).to.equal(!withRecords);
            if (historical) {
                // Previous migrations copied the frozen total and final wrong attempt into both documents.
                const detail = { 1: { ...frozen.detail[1], score: 0, acceptedAt: wrong.rid.getTimestamp() } };
                Object.assign(round, { total: 0, accept: 0, penaltySeconds: 0, detail });
                Object.assign(migrated, { score: 0, accept: 0, time: 0, detail, display: detail });
            }
            data.set('contest.rounds', [round]);
            data.set('document.status', [migrated]);
            data.set('record', plan.mutations.filter((change) => change.collection === 'record').map((change) => change.after));
            const rounds: typeof import('../src/model/set-round') = require(roundPath);
            const beforeReveal = await rounds.createParticipantScoreReader(storedContest, { cutoff: storedContest.lockAt })(7);
            expect(beforeReveal.accept).to.equal(0);
            expect(beforeReveal.detail[1]?.rid).to.equal(undefined);
            const individual = await rounds.createParticipantScoreReader(storedContest)(7);
            expect(individual.accept).to.equal(1);
            expect(individual.detail[1].naccept).to.equal(0);
            expect(individual.detail[1].rid).to.deep.equal(accepted.rid);
            if (withRecords) {
                const refreshed = await rounds.projectParticipantStatus('test', storedContest.docId, 7, null, round._id);
                expect(refreshed.time).to.equal(60);
                expect(refreshed.detail[1].naccept).to.equal(0);
            }
            const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
            expect(rows[1][2].value).to.equal(String(official.accept));
            expect(rows[1][3].raw).to.equal(official.time);
            expect(rows[1][4].value).to.match(/^\+\n/);
            expect(rows[1][4].problemCounts).to.deep.equal({ nSubmit: 2, nAccept: 1 });
            expect(pdict[1]).to.deep.equal({ nSubmit: 2, nAccept: 1 });
            expect(migrated.journal).to.deep.equal(journal);
            if (historical) {
                expect(round.total).to.equal(0);
                expect(migrated.accept).to.equal(0);
                expect(round.detail[1].rid).to.deep.equal(wrong.rid);
                delete migrated.journal;
                await rejects(contest.getTeachGradeBoard(storedContest, accounts, false),
                    (error: unknown) => error instanceof ValidationError && /提交日志/.test(error.params[2]));
            }
        });
    });

    it('keeps teacher ACM grades on locked migrated rounds with or without the historical wrong-attempt count', async () => {
        const { accepted, wrong, status, accounts } = legacyAcmFixture();
        storedContest.endAt = new Date(+storedContest.beginAt + 600000);
        const journal = [wrong, accepted];
        Object.assign(status, { _id: new ObjectId(), journal }, contest.RULES.acm.stat(storedContest, journal));
        const snapshot = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((name) => [name, []])) as import('../src/lib/set-migrate-tool').MigrationSnapshot;
        snapshot.document.push(storedContest, { ...problems.get(1), _id: new ObjectId(), domainId: 'test', docType: 10 });
        snapshot['document.status'].push(status);
        const migrate = () => planMigration(snapshot, { domainId: 'test', tids: [storedContest.docId] },
            { databaseName: 'test', connectionFingerprint: 'fixture' }, new Date());
        status.detail[1].naccept = 0;
        expect(migrate().diagnostics.map(({ code }) => code)).to.deep.equal(['set_migrate_stored_penalty_conflict']);
        status.detail[1].naccept = 1;
        const plan = migrate();
        expect(plan.diagnostics).to.deep.equal([]);
        expect(plan.participants[0].scoreLocked).to.equal(true);
        const round = plan.mutations.find((change) => change.collection === 'contest.rounds')!.after;
        data.set('contest.rounds', [round]);
        data.set('document.status', [plan.mutations.find((change) => change.collection === 'document.status')!.after]);
        storedContest.setConfig = plan.mutations.find((change) => change.collection === 'document')!.after.setConfig;
        const checkGrade = async () => {
            const rows = await contest.getAcmGradeRows(storedContest, accounts, false);
            expect(rows[1][2].value).to.equal('1');
            expect(rows[1][3].raw).to.equal(1260);
            expect(rows[1][4].value).to.match(/^\+1\n/);
            expect(rows[1][4].problemCounts).to.deep.equal({ nSubmit: 2, nAccept: 1 });
        };
        await checkGrade();
        expect(round.detail[1].naccept).to.equal(1);
        delete round.detail[1].naccept;
        await checkGrade();
        expect(round.detail[1]).not.to.have.property('naccept');
        for (const field of ['accept', 'penaltySeconds']) {
            const value = round[field];
            delete round[field];
            await rejects(contest.getAcmGradeRows(storedContest, accounts, false),
                (error: unknown) => error instanceof ValidationError && /通过数|罚时/.test(error.params[2]));
            round[field] = value;
        }
        for (const penalty of [1199, 0]) {
            round.detail[1].penalty = penalty;
            await rejects(contest.getAcmGradeRows(storedContest, accounts, false),
                (error: unknown) => error instanceof ValidationError && /罚时/.test(error.params[2]));
        }
    });

    it('keeps official places when account-only teacher ACM grades hide an entire absent team', async () => {
        storedContest.participationMode = 'team';
        storedContest.setConfig.settings.codePolicy = 'acm';
        const team = { teamId: new ObjectId(), domainId: 'test', contestId: storedContest.docId, revision: 1,
            active: true, captainUid: 7, memberUids: [7], name: 'Here', nameKey: 'here' };
        const absent = { ...team, teamId: new ObjectId(), name: 'Absent', nameKey: 'absent', captainUid: 8, memberUids: [8] };
        data.set('contest.teams', [team, absent]);
        const round = addRound(1);
        round.participantKey = `t:${absent.teamId}`;
        Object.assign(addRecord(round._id), { uid: 8, contestTeamId: absent.teamId });
        const accounts = new Map([[7, 'student']]);
        const { rows, pdict } = await contest.getTeachGradeBoard(storedContest, accounts, false);
        expect(rows).to.have.length(2);
        expect(rows[1][0].value).to.equal('2');
        expect(pdict[1]).to.deep.equal({ nSubmit: 0, nAccept: 0 });
        expect(JSON.stringify(rows)).not.to.include(absent.teamId.toHexString());
        const { rows: roster, pdict: full } = await contest.getTeachGradeBoard(storedContest, accounts, true);
        expect(full[1]).to.deep.equal({ nSubmit: 1, nAccept: 1 });
        expect(roster[1][1].value).to.equal('Absent');
        expect(roster[2]).to.deep.equal(rows[1]);
    });

    it('reads teacher ACM grades from legacy team results, ignoring individual totals and unofficial places', async () => {
        storedContest.rule = 'acm';
        delete storedContest.setConfig;
        storedContest.participationMode = 'team';
        const teamId = new ObjectId();
        data.set('contest.teams', [{ teamId, domainId: 'test', contestId: storedContest.docId,
            active: true, captainUid: 7, memberUids: [7, 8], name: 'Team', unrank: true }]);
        data.set('contest.teamStatuses', [{ domainId: 'test', contestId: storedContest.docId, teamId, accept: 1, time: 1260,
            detail: { 1: { rid: new ObjectId(), status: STATUS.STATUS_ACCEPTED, score: 100, naccept: 1, real: 60, penalty: 1200 } } }]);
        const rows = await contest.getAcmGradeRows(storedContest, new Map([[7, 'student']]), true);
        expect(rows[1][0].value).to.equal('*');
        expect(rows[1][1].value).to.equal('Team');
        expect(rows[1][2].value).to.equal('1');
        expect(rows[1][3].raw).to.equal(1260);
        expect(rows[1][4].value).to.match(/^\+1/);
        expect(rows[1][4]).not.to.have.property('raw');
    });

    it('omits inactive teams and protects unregistered team members on account-only teacher ACM grades', async () => {
        storedContest.participationMode = 'team';
        storedContest.setConfig.settings.codePolicy = 'acm';
        const team = { teamId: new ObjectId(), domainId: 'test', contestId: storedContest.docId, revision: 3,
            active: true, captainUid: 938, memberUids: [938, 7], name: 'Team', nameKey: 'team' };
        const inactive = { ...team, teamId: new ObjectId(), active: false, name: 'Removed' };
        data.set('contest.teams', [team, inactive, { ...team, teamId: new ObjectId(), name: 'Absent', memberUids: [938] }]);
        data.set('contest.teamStatuses', [{ domainId: 'test', contestId: storedContest.docId, teamId: inactive.teamId, accept: 0, time: 0 }]);
        const accounts = new Map([[7, 'student']]);
        const rows = await contest.getAcmGradeRows(storedContest, accounts, false);
        expect(rows).to.have.length(2);
        expect(rows[1][1].raw).to.equal(7);
        expect(rows[1][1].team).to.deep.equal({ teamId: team.teamId.toHexString(), name: 'Team', memberUids: [7], revision: 3 });
        const roster = await contest.getAcmGradeRows(storedContest, accounts, true);
        expect(roster).to.have.length(3);
        expect(roster.find((row) => row[1].value === 'Team')?.[1].team?.memberUids).to.deep.equal([938, 7]);
    });

    it('limits drawn scoreboard columns and titles to the viewer paper while preserving total ranking', async () => {
        storedContest.pids = [1, 2];
        storedContest.score = { 1: 100, 2: 100 };
        storedContest.setConfig.settings.codePolicy = 'highest';
        storedContest.setConfig.settings.draw = { enabled: true, quotas: { programming: 1 }, redrawEachRound: true, allowRepeatAcrossRounds: true };
        problems.get(1).title = 'Own question';
        problems.set(2, { docId: 2, title: 'Other drawn question', problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
        addRecord(addRound(1, true)._id, 70);
        const otherRound = addRound(1, true);
        otherRound.participantKey = 'u:8';
        otherRound.paperPids = [2];
        const otherRecord = addRecord(otherRound._id, 90);
        otherRecord.uid = 8;
        otherRecord.pid = 2;
        data.get('document.status')!.push({ ...data.get('document.status')![0], uid: 8 });
        const readBoard = (actor: typeof student) => contest.getScoreboard.call({ user: actor, translate: (text: string) => text } as never,
            'test', storedContest.docId, { isExport: false, showDisplayName: false });
        const totals = (rows: Awaited<ReturnType<typeof readBoard>>[1]) => rows.slice(1).map((row) => row.find((cell) => cell.type === 'total_score')?.value);
        const [unstartedDoc, unstartedRows, , unstartedProblems] = await readBoard({ ...student, _id: 9 });
        expect(unstartedDoc.pids).to.deep.equal([]);
        expect(unstartedProblems).to.deep.equal({});
        expect(unstartedRows[0].filter((cell) => cell.type === 'problem')).to.deep.equal([]);
        expect(totals(unstartedRows)).to.deep.equal(['90/100', '70/100']);
        const [studentDoc, studentRows, , studentProblems] = await readBoard(student);
        expect(studentDoc.pids).to.deep.equal([1]);
        expect(Object.keys(studentProblems)).to.deep.equal(['1']);
        expect(JSON.stringify([studentDoc, studentRows, studentProblems])).not.to.include('Other drawn question');
        expect(studentRows[0].filter((cell) => cell.type === 'problem').map((cell) => cell.raw)).to.deep.equal([1]);
        expect(totals(studentRows)).to.deep.equal(['90/100', '70/100']);
        const [managerDoc, managerRows, , managerProblems] = await readBoard({ ...student, own: () => true, hasPerm: () => true });
        expect(managerProblems[2]).to.include({ nSubmit: 1, nAccept: 0 });
        expect(managerRows[1].at(-1)?.problemCounts).to.deep.equal({ nSubmit: 1, nAccept: 0 });
        expect(managerDoc.pids).to.deep.equal([1, 2]);
        expect(Object.keys(managerProblems)).to.deep.equal(['1', '2']);
        expect(managerRows[0].filter((cell) => cell.type === 'problem').map((cell) => cell.raw)).to.deep.equal([1, 2]);
        expect(totals(managerRows)).to.deep.equal(['90/100', '70/100']);
    });

    it('keeps projection and status persistence inside the participant boundary and passes the changed round', async () => {
        const round = addRound(1);
        const rdoc = addRecord(round._id);
        const realRoundModule = require(roundPath) as typeof import('../src/model/set-round');
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => { release = resolve; });
        let entered!: () => void;
        const started = new Promise<void>((resolve) => { entered = resolve; });
        let changed: ObjectId | undefined;
        const loadBefore = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent.filename === contestPath && request === './set-round') {
                return { ...realRoundModule, projectParticipantStatus: async (_domain: string, _tid: ObjectId, _uid: number,
                    _team: ObjectId | undefined, changedRoundId: ObjectId) => {
                    changed = changedRoundId;
                    entered();
                    await blocked;
                    return { score: 75, accept: 0, time: 0, detail: {}, display: {}, setRoundId: round._id,
                        setRoundNo: 1, setRoundClosedAt: null, setScoreRevision: 1, setJudgePending: false };
                } };
            }
            return loadBefore.call(this, request, parent, isMain);
        };
        try {
            const updating = contest.updateStatus('test', storedContest.docId, 7, rdoc._id, 1);
            await started;
            let observed: number | undefined;
            const reader = withSetParticipantBoundary('test', storedContest.docId, 'u:7', async () => {
                observed = data.get('document.status')![0].score;
            });
            await Promise.resolve();
            expect(observed).to.equal(undefined);
            release();
            await Promise.all([updating, reader]);
            expect(observed).to.equal(75);
            expect(changed?.equals(round._id)).to.equal(true);
            expect(data.get('document.status')![0].setRoundId.equals(round._id)).to.equal(true);
        } finally {
            release();
            Module._load = loadBefore;
        }
    });

    it('selects team eligibility and VP scoring from codePolicy', () => {
        storedContest.setConfig.settings.codePolicy = 'acm';
        const team = normalizeParticipationConfig({ ...storedContest, participationMode: 'team' as const });
        expect(usesAcmScoring(team)).to.equal(true);
        expect(team.entryMode).to.equal('client_required');
        expect(team.rated).to.equal(false);
        storedContest.setConfig.settings.codePolicy = 'last';
        storedContest.setConfig.settings.personalLimit.hours = 0.5;
        storedContest.duration = 10;
        expect(buildVirtualContestSnapshot(storedContest).rule).to.equal('oi');
        expect(buildVirtualContestSnapshot(storedContest).durationMs).to.equal(1800000);
        expect(evaluateVirtualContestEligibility(storedContest, { now: new Date(storedContest.endAt.getTime() + 1) }).allowed).to.equal(true);
        expect(() => normalizeParticipationConfig({ ...storedContest, participationMode: 'team' as const })).to.throw();
    });

    it('resumes an accepted manual answer without resetting its later grade', async () => {
        const round = addRound(1, true);
        const input = { domainId: 'test', tid: storedContest.docId, roundId: round._id, uid: 7, pid: 1,
            answerVersion: 1, operationId: 'operation1', rid: new ObjectId(), acceptedAt: new Date(), body: { main: 'answer' } };
        const ensured = await record.ensureManualSetAnswerRecord(input);
        expect(ensured.setRoundId.equals(round._id)).to.equal(true);
        const stored = data.get('record')![0];
        stored.score = 75;
        stored.manualGrade = { score: 75 };
        const retried = await record.ensureManualSetAnswerRecord(input);
        expect(retried.score).to.equal(75);
        expect(data.get('record')).to.have.length(1);
        let rejected = false;
        try {
            await record.ensureManualSetAnswerRecord({ ...input, answerVersion: 2 });
        } catch {
            rejected = true;
        }
        expect(rejected).to.equal(true);
    });

    it('rejects legacy formal submissions for non-code answers', async () => {
        addRound(1);
        problems.set(1, { docId: 1, problemKind: 'single', config: { type: 'objective' } });
        let failure: unknown;
        try {
            await record.add('test', 1, 7, '_', '{"main":"A"}', false, { type: 'judge', contest: storedContest.docId });
        } catch (error) {
            failure = error;
        }
        expect(failure).to.have.property('params').that.includes('type');
        expect(data.get('record') ?? []).to.have.length(0);
    });

    function finishLegacyRecalculation() {
        return finishLegacyPaperRecalc(contest, docModel as never, storedContest, 1, storedContest.statusRecalcToken);
    }

    describe('legacy grade reconciliation', () => {
        beforeEach(() => {
            delete storedContest.setConfig;
            storedContest.rule = 'homework';
            storedContest.penaltySince = storedContest.endAt;
            storedContest.statusRecalcToken = 'pending';
            const status = data.get('document.status')![0];
            delete status.score;
            Object.assign(status, { journal: [], rev: 1 });
        });
        const finish = finishLegacyRecalculation;

        (['homework', 'exam'] as const).forEach((rule) => {
            it(`keeps the previous ${rule} grade and pending token when only a total survives`, async () => {
                storedContest.rule = rule;
                const status = data.get('document.status')![0];
                const field = rule === 'homework' ? 'penaltyScore' : 'score';
                status[field] = 5;
                await rejects(finish(), ValidationError);
                expect(status).to.include({ [field]: 5, rev: 1 });
                expect(storedContest.statusRecalcToken).to.equal('pending');
            });
        });

        it('rejects missing homework history even for a zero-valued answer', async () => {
            const status = data.get('document.status')![0];
            delete status.journal;
            Object.assign(status, { score: 0, detail: { 1: { pid: 1, score: 0 } } });
            await rejects(finish(), ValidationError);
            expect(status.detail[1].score).to.equal(0);
            expect(storedContest.statusRecalcToken).to.equal('pending');
        });

        it('rebuilds a missing homework journal from the matching formal grade only', async () => {
            const status = data.get('document.status')![0];
            const answer = {
                domainId: 'test', contest: storedContest.docId, uid: 7, pid: 1, _id: new ObjectId(),
                status: STATUS.STATUS_MANUAL_GRADED, score: 75, manualGrade: { score: 75 },
            };
            data.set('record', [answer, { ...answer, _id: new ObjectId(), virtualAttemptId: new ObjectId(), score: 100 }]);
            Object.assign(status, { penaltyScore: 75, detail: { 1: examJournalEntryFromRecord(answer, true) } });
            storedContest.score = { 1: 20 };
            await finish();
            expect(status.penaltyScore).to.equal(15);
            expect(status.journal).to.have.length(1);
            expect(status.journal[0]).to.include({ rid: answer._id, manual: true, score: 75 });
        });

        it('requires the current exam attempt to explain the saved detail', async () => {
            storedContest.rule = 'exam';
            const status = data.get('document.status')![0];
            const old = {
                domainId: 'test', contest: storedContest.docId, uid: 7, pid: 1, _id: new ObjectId(),
                status: STATUS.STATUS_ACCEPTED, score: 100,
            };
            const floor = new ObjectId();
            Object.assign(status, { examJournalAfter: floor, score: 5, detail: { 1: { rid: new ObjectId(), pid: 1, score: 5 } } });
            data.set('record', [old, { ...old, _id: new ObjectId(), virtualAttemptId: new ObjectId() }]);
            await rejects(finish(), ValidationError);
            expect(status).to.include({ score: 5, rev: 1 });
            expect(storedContest.statusRecalcToken).to.equal('pending');
        });

        it('does not erase a historical total with a pending submission alone', async () => {
            const status = data.get('document.status')![0];
            status.penaltyScore = 5;
            data.set('record', [{ domainId: 'test', contest: storedContest.docId, uid: 7, pid: 1, _id: new ObjectId(),
                status: STATUS.STATUS_WAITING, score: 0 }]);
            await rejects(finish(), ValidationError);
            expect(status).to.include({ penaltyScore: 5, rev: 1 });
            expect(storedContest.statusRecalcToken).to.equal('pending');
        });

        it('keeps a current manual exam grade when its waiting placeholder arrives late', async () => {
            storedContest.rule = 'exam';
            const { domainId, docId: tid } = storedContest;
            const status = data.get('document.status')![0];
            delete status.rev;
            const rid = new ObjectId();
            data.set('record', [{ domainId, contest: tid, uid: 7, pid: 1, _id: rid,
                status: STATUS.STATUS_MANUAL_GRADED, score: 75, manualGrade: { score: 75, revision: 2 } }]);
            await contest.updateStatus(domainId, tid, 7, rid, 1, { manual: true, status: STATUS.STATUS_WAITING, score: 0 });
            await contest.updateStatus(domainId, tid, 7, rid, 1, { status: STATUS.STATUS_MANUAL_GRADED, score: 35 });
            expect(status.score).to.equal(75);
            expect(status.journal).to.have.length(1);
            expect(status.journal[0]).to.include({ rid, manual: true, status: STATUS.STATUS_MANUAL_GRADED, score: 75 });
        });

        it('accepts a manual correction to zero when the original detail identifies the record', async () => {
            const { domainId, docId: tid } = storedContest;
            const status = data.get('document.status')![0];
            const rid = new ObjectId();
            Object.assign(status, { penaltyScore: 5, detail: { 1: { rid, pid: 1, score: 5 } } });
            data.set('record', [{ domainId, contest: tid, uid: 7, pid: 1, _id: rid,
                status: STATUS.STATUS_MANUAL_GRADED, score: 0, manualGrade: { score: 0, revision: 2 } }]);
            await finish();
            expect(status.penaltyScore).to.equal(0);
            expect(status.journal[0]).to.include({ rid, manual: true, score: 0 });
        });

        it('discards a live callback if a new exam floor wins during its grade write', async (t) => {
            storedContest.rule = 'exam';
            const { domainId, docId: tid } = storedContest;
            const status = data.get('document.status')![0];
            const rid = new ObjectId();
            data.set('record', [{ domainId, contest: tid, uid: 7, pid: 1, _id: rid, status: STATUS.STATUS_ACCEPTED, score: 100 }]);
            const opened = { ...status, examJournalAfter: new ObjectId() };
            const persist = docModel.collStatus.findOneAndUpdate;
            const write = t.mock.method(docModel.collStatus, 'findOneAndUpdate');
            write.mock.mockImplementationOnce(async (...args: Parameters<typeof persist>) => {
                data.set('document.status', [opened]);
                return persist(...args);
            });
            await contest.updateStatus(domainId, tid, 7, rid, 1, { status: STATUS.STATUS_ACCEPTED, score: 100 });
            expect(write.mock.callCount()).to.equal(1);
            expect(opened.journal).to.deep.equal([]);
            expect(opened).not.to.have.property('score');
        });

        it('accepts an empty paper and preserves a manual grade on a different paper', async () => {
            const statuses = data.get('document.status')!;
            Object.assign(statuses[0], { score: 0, detail: {}, penaltyScore: 0 });
            const answer = { rid: new ObjectId(), pid: 1, manual: true, status: STATUS.STATUS_MANUAL_GRADED, score: 75 };
            statuses.push({ ...statuses[0], uid: 8, journal: [answer] });
            storedContest.score = { 1: 20 };
            await finish();
            expect(statuses[0].penaltyScore).to.equal(0);
            expect(statuses[1].penaltyScore).to.equal(15);
            expect(statuses[1].detail[1]).to.include({ manual: true, score: 75 });
            expect(storedContest).not.to.have.property('statusRecalcToken');
        });

        it('reloads the exam verdict on a status revision retry', async (t) => {
            storedContest.rule = 'exam';
            const { domainId, docId: tid } = storedContest;
            const status = data.get('document.status')![0];
            const old = { _id: new ObjectId(), domainId, contest: tid, uid: 7, pid: 1, score: 0, status: STATUS.STATUS_WRONG_ANSWER };
            data.set('record', [old]);
            status.journal = [examJournalEntryFromRecord(old)];
            const persist = docModel.revSetStatus;
            t.mock.method(docModel, 'revSetStatus', async (...args: Parameters<typeof persist>) => {
                if (args[4] === 1) {
                    const latest = { ...old, score: 100, status: STATUS.STATUS_ACCEPTED };
                    data.set('record', [latest]);
                    data.set('document.status', [{ ...status, score: 100, rev: 2, journal: [examJournalEntryFromRecord(latest)] }]);
                }
                return persist(...args);
            });
            await finish();
            const current = data.get('document.status')![0];
            expect(current.score).to.equal(100);
            expect(current.journal[0]).to.include({ status: STATUS.STATUS_ACCEPTED, score: 100 });
            expect(storedContest).not.to.have.property('statusRecalcToken');
        });

        it('retains a finished homework rejudge when the first judge callback resumes late', async (t) => {
            const { domainId, docId: tid } = storedContest;
            const rid = new ObjectId();
            data.set('record', [{ domainId, contest: tid, _id: rid, pid: 1, uid: 7, status: STATUS.STATUS_WAITING, score: 0 }]);
            const judgePath = require.resolve('../src/handler/judge');
            const previousApp = global.app;
            const previousJudge = require.cache[judgePath];
            const decorator = () => () => undefined;
            let judge: typeof import('../src/handler/judge').JudgeResultCallbackContext;
            const problem = {
                async updateStatus(_domain: string, _pid: number, _uid: number, _rid: ObjectId, status: number) {
                    if (status === STATUS.STATUS_ACCEPTED) {
                        await judge.end(domainId, rid, { status: STATUS.STATUS_WRONG_ANSWER, score: 30 });
                        await finish();
                    }
                    return { updated: true, firstAccepted: false };
                },
                incMany: async () => undefined,
            };
            Object.assign(global, { app: { broadcast() {}, parallel: async () => undefined } });
            t.after(() => {
                global.app = previousApp;
                if (previousJudge) require.cache[judgePath] = previousJudge;
                else delete require.cache[judgePath];
            });
            try {
                Module._load = function loadJudge(request: string, parent: NodeModule, isMain: boolean) {
                    if (parent?.filename === judgePath) {
                        if (request === '../model/contest') return contest;
                        if (request === '../model/problem') return { __esModule: true, default: problem };
                        if (request === '../model/record') return { __esModule: true, default: record };
                        if (request === '../model/builtin') return { STATUS, STATUS_SHORT_TEXTS: {} };
                        if (request === '../service/server') return { Handler: class {}, ConnectionHandler: class {}, post: decorator, subscribe: decorator, Types: {} };
                        if (request === '../logger') return { Logger: class {} };
                        if (request.startsWith('../')) return {};
                    }
                    return originalLoad.call(this, request, parent, isMain);
                };
                delete require.cache[judgePath];
                judge = require(judgePath).JudgeResultCallbackContext;
            } finally {
                Module._load = originalLoad;
            }
            await judge.end(domainId, rid, { status: STATUS.STATUS_ACCEPTED, score: 100 });
            const current = data.get('document.status')![0];
            expect(data.get('record')![0].score).to.equal(30);
            expect(current.penaltyScore).to.equal(30);
            expect(current.journal).to.have.length(1);
            expect(current.journal[0]).to.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 30 });
            expect(storedContest).not.to.have.property('statusRecalcToken');
        });
    });

    it('reports every failed legacy OI status write in a single recalculation', async (t) => {
        delete storedContest.setConfig;
        storedContest.rule = 'oi';
        const statuses = data.get('document.status')!;
        Object.assign(statuses[0], { score: 0, journal: [] });
        statuses.push({ ...statuses[0], uid: 8 });
        const errors = [new Error('first write failed'), new Error('second write failed')];
        t.mock.method(docModel, 'revSetStatus', async (_domain, _type, _tid, uid) => { throw errors[uid - 7]; });
        await rejects(contest.recalcStatus('test', storedContest.docId), (error) =>
            error instanceof AggregateError && error.errors.length === 2 && error.errors.every((cause, i) => cause === errors[i]));
    });

    ([['exam', false], ['exam', true], ['homework', false]] as const).forEach(([rule, pending]) => {
        it(`drains failed legacy ${rule} recalculation before retry with ${pending ? 'a final verdict' : 'new points'}`, async (t) => {
            delete storedContest.setConfig;
            storedContest.rule = rule;
            storedContest.penaltySince = storedContest.endAt;
            storedContest.statusRecalcToken = 'original';
            const original = storedContest;
            const { domainId, docId } = original;
            const records = [7, 8].map((uid) => ({
                domainId, contest: docId, uid, pid: 1, _id: new ObjectId(),
                score: pending ? 0 : 100, status: pending ? STATUS.STATUS_WAITING : STATUS.STATUS_ACCEPTED,
            }));
            data.set('record', records);
            data.set('document.status', records.map(({ uid, _id, pid, score, status }) => ({
                domainId, docType: 30, docId, uid, rev: 1, journal: [{ rid: _id, pid, score, status }],
            })));
            const field = rule === 'homework' ? 'penaltyScore' : 'score';
            const slow = data.get('document.status')![1];
            const failure = new Error('status write failed');
            const persist = docModel.revSetStatus;
            t.mock.method(docModel, 'revSetStatus', async (...args: Parameters<typeof persist>) => {
                if (storedContest === original) {
                    if (args[3] === 7) throw failure;
                    await new Promise<void>((resolve) => setImmediate(resolve));
                }
                return persist(...args);
            });
            const finish = finishLegacyRecalculation;
            const first = withContestTeamBoundary(domainId, docId, finish);
            let scoreAtRetry: number;
            const retry = withContestTeamBoundary(domainId, docId, async () => {
                expect(storedContest.statusRecalcToken).to.equal('original');
                scoreAtRetry = slow[field];
                storedContest = pending ? { ...original } : { ...original, score: { 1: 20 }, statusRecalcToken: 'retry' };
                data.set('document', [storedContest]);
                if (pending) data.set('record', records.map((row) => ({ ...row, score: 100, status: STATUS.STATUS_ACCEPTED })));
                await finish();
            });
            await Promise.all([rejects(first, (error) => error === failure), retry]);
            // Give a detached write time to lose its revision check and retry against the acknowledged status.
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(storedContest).not.to.have.property('statusRecalcToken');
            expect(slow[field]).to.equal(pending ? 100 : 20);
            expect(scoreAtRetry).to.equal(pending ? 0 : 100);
            expect(slow.journal[0].status).to.equal(STATUS.STATUS_ACCEPTED);
        });
    });

    describe('legacy paper receipts', () => {
        const owner = { uid: 7, uname: 'u7', studentId: '7', realName: '甲', groupIds: [], attended: true,
            startAt: null, finalizedAt: null, lastSubmitAt: null, late: false, problems: {} };
        const latest = async () => (await legacyStudentExports(storedContest, [owner], { kind: 'papers', round: 'latest' }, new Date()))[0]
            .problems[0].paper;

        function preparePaper(t: TestContext) {
            const previousBus = global.bus;
            global.bus = { broadcast() {} } as unknown as typeof global.bus;
            t.after(() => { global.bus = previousBus; });
            t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T08:00:00.100Z') });
            delete storedContest.setConfig;
            storedContest.rule = 'exam';
            storedContest.beginAt = new Date(Date.now() - 60000);
            storedContest.endAt = new Date(Date.now() + 60000);
            Object.assign(data.get('document.status')![0], { _id: new ObjectId(), startAt: new Date(Date.now() - 10000), score: 0 });
            Object.assign(problems.get(1), { _id: new ObjectId(), docType: 10, domainId: 'test' });
            data.get('document')!.push(problems.get(1));
        }

        async function submit(code: string, legacyDraftAcceptedAt?: Date) {
            const lang = problems.get(1).problemKind === 'programming' ? 'cpp' : '_';
            const rid = await record.add('test', 1, 7, lang, code, false, { type: 'judge', contest: storedContest.docId, legacyDraftAcceptedAt });
            const row = data.get('record')!.find((item) => item._id.equals(rid));
            Object.assign(row, { status: STATUS.STATUS_ACCEPTED, score: 100, judgeAt: new Date() });
            const status = data.get('document.status')![0];
            status.journal = data.get('record')!.map((entry) => examJournalEntryFromRecord(entry));
            Object.assign(status, contest.RULES[storedContest.rule].stat(storedContest, status.journal));
            return row;
        }

        function plan() {
            const snapshot = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((name) => [name, data.get(name) ?? []])) as MigrationSnapshot;
            return planMigration(snapshot, { domainId: 'test', tids: [storedContest.docId] },
                { databaseName: 'test', connectionFingerprint: 'test' }, new Date());
        }

        it('exports an immediate exam submit and its same-second hand-in by the two actual acceptance times', async (t) => {
            preparePaper(t);
            const saved = await drafts.upsertDraft('test', storedContest.docId, 1, 7, { code: 'saved code', lang: 'cpp', problemFingerprint: 'v1' });
            t.mock.timers.tick(100);
            const submittedAt = new Date();
            const immediate = await submit(saved.code!);
            t.mock.timers.tick(100);
            const final = await submit(saved.code!, saved.contentAcceptedAt);
            data.get('document.status')![0].paperFinalizedAt = new Date();
            expect((await latest())!.submissions.map(({ rid }) => rid)).to.deep.equal([String(immediate._id)]);
            expect(immediate.setAcceptedAt).to.deep.equal(submittedAt);
            expect(immediate.setRoundId).to.equal(undefined);
            expect(final.setAcceptedAt).to.deep.equal(saved.contentAcceptedAt);
            expect(plan().diagnostics).to.deep.equal([]);

            delete immediate.setAcceptedAt;
            delete data.get('document.status')![0].journal[0].setAcceptedAt;
            await rejects(latest(), (e: unknown) => e instanceof ValidationError && /同秒提交顺序/.test(e.params[2]));
            const migrated = plan();
            expect(migrated.diagnostics).to.deep.equal([]);
            expect(migrated.mutations.find((m) => m.collection === 'record' && m.id.equals(immediate._id))!.after)
                .not.to.have.property('setAcceptedAt');
        });

        it('exports the direct homework resubmission of A after saving B in the same second and migrates the precise receipts', async (t) => {
            preparePaper(t);
            const tid = storedContest.docId;
            storedContest.rule = 'homework';
            storedContest.penaltySince = storedContest.endAt;
            Object.assign(problems.get(1), { problemKind: 'single', config: { type: 'objective', maxScore: 100 } });
            const save = (main: string) => drafts.upsertDraft('test', tid, 1, 7, { answers: { main }, problemFingerprint: 'v1' });
            const initial = await save('A');
            const first = await submit('main: A');
            await drafts.markDraftSubmitted('test', tid, 7, 1, initial.answers, first._id);
            t.mock.timers.tick(100);
            await save('B');
            expect((await latest())!.answer).to.equal('B');
            t.mock.timers.tick(100);
            const resubmittedAt = new Date();
            const second = await submit('main: A');
            expect((await latest())!.answer).to.equal('A');
            expect(second.setAcceptedAt).to.deep.equal(resubmittedAt);
            expect(second.setRoundId).to.equal(undefined);
            const { diagnostics, mutations } = plan();
            expect(diagnostics).to.deep.equal([]);
            const after = (name: string) => mutations.filter((m) => m.collection === name).map((m) => m.after);
            expect(after('record').map((row) => row.setAcceptedAt)).to.deep.equal([initial.contentAcceptedAt, resubmittedAt]);
            expect(after('contest.answerOperations').map((row) => row.acceptedAt)).to.deep.equal([initial.contentAcceptedAt, resubmittedAt]);
            expect(after('contest.answers')[0].acceptedAt).to.deep.equal(resubmittedAt);
            expect(after('contest.rounds')[0].detail[1].acceptedAt).to.deep.equal(resubmittedAt);
            delete second.setAcceptedAt;
            delete first.setAcceptedAt;
            await rejects(latest(), (e: unknown) => e instanceof ValidationError && /无法确定最后一次作答/.test(e.params[2]));
        });

        it('migrates a previously timed exam receipt after the deadline while rejecting invalid times and configured record bindings', async (t) => {
            preparePaper(t);
            const savedAt = new Date();
            t.mock.timers.tick(70000);
            const row = await submit('code', savedAt);
            const status = data.get('document.status')![0];
            delete status.detail[1].setAcceptedAt;
            const result = plan();
            expect(result.diagnostics).to.deep.equal([]);
            expect(result.mutations.find((m) => m.collection === 'record')!.after.setAcceptedAt).to.deep.equal(savedAt);
            expect(result.mutations.find((m) => m.collection === 'contest.rounds')!.after.detail[1].acceptedAt).to.deep.equal(savedAt);
            for (const entry of [status.detail[1], status.journal[0]]) {
                entry.setAcceptedAt = new Date(+savedAt + 1);
                expect(plan().diagnostics.map((d) => d.code)).to.deep.equal(['set_migrate_record_time_conflict']);
                delete entry.setAcceptedAt;
            }
            for (const [key, value] of Object.entries({ setRoundId: new ObjectId(), setAnswerVersion: 1, setAnswerOperationId: 'bound',
                setCodeOperation: { id: 'bound', hash: 'hash' }, setAutoSaveId: 'bound', setAutoSaveHash: 'hash' })) {
                row[key] = value;
                expect(plan().diagnostics.map((d) => d.code), key).to.deep.equal(['set_migrate_record_already_bound']);
                delete row[key];
            }
            row.setAcceptedAt = new Date(+storedContest.endAt + 1);
            expect(plan().diagnostics.map((d) => d.code)).to.deep.equal(['set_migrate_record_time_conflict']);
            status.startAt = new Date(+savedAt + 1);
            row.setAcceptedAt = savedAt;
            expect(plan().diagnostics.map((d) => d.code)).to.deep.equal(['set_migrate_record_time_conflict']);
            row.setAcceptedAt = 'bad time';
            expect(plan().diagnostics.map((d) => d.code)).to.deep.equal(['set_record_accepted_at_invalid']);
        });

        it('retains ObjectId timing for old OI contests and refuses a foreign precise receipt', async (t) => {
            preparePaper(t);
            storedContest.rule = 'oi';
            const row = await submit('code');
            expect(row).not.to.have.property('setAcceptedAt');
            expect(plan().diagnostics).to.deep.equal([]);
            row.setAcceptedAt = new Date();
            expect(plan().diagnostics.map((d) => d.code)).to.deep.equal(['set_migrate_record_already_bound']);
        });
    });

    it('materializes saved legacy exam answers after expiry with their original acceptance time', async () => {
        const endAt = new Date(Date.now() - 60000);
        const savedAt = new Date(+endAt - 1000);
        delete storedContest.setConfig;
        storedContest.rule = 'exam';
        storedContest.endAt = endAt;
        const previousBus = global.bus;
        global.bus = { broadcast() {} } as unknown as typeof global.bus;
        try {
            for (const configured of [false, true]) {
                if (configured) storedContest.legacyDeadline = { revision: 2, late: { enabled: false, practice: true } };
                const rid = await record.add('test', 1, 7, 'cpp', 'int main() {}', false,
                    { type: 'judge', contest: storedContest.docId, legacyDraftAcceptedAt: savedAt });
                const row = data.get('record')!.find((item) => item._id.equals(rid));
                expect(row.setAcceptedAt).to.deep.equal(savedAt);
                expect(row.setRoundId).to.equal(undefined);
            }
            await rejects(record.add('test', 1, 7, 'cpp', 'int main() {}', false, { type: 'judge', contest: storedContest.docId }));
        } finally { global.bus = previousBus; }
    });

    it('stores the final acceptance timestamp and marks the bound round before a code insert', async () => {
        const round = addRound(1);
        const previousBus = global.bus;
        global.bus = { broadcast() {} } as unknown as typeof global.bus;
        try {
            const before = Date.now();
            const autoSave = { id: '81cb59d2-b927-4ea9-8512-c707a266f71c', hash: 'deduplicated-content-hash' };
            const rid = await record.add('test', 1, 7, 'cpp', 'int main() {}', false,
                { type: 'judge', contest: storedContest.docId, setAutoSave: autoSave });
            const stored = data.get('record')![0];
            expect(stored._id.equals(rid)).to.equal(true);
            expect(stored.setRoundId.equals(round._id)).to.equal(true);
            expect(stored.setAutoSaveId).to.equal(autoSave.id);
            expect(stored.setAutoSaveHash).to.equal(autoSave.hash);
            expect(stored.setAcceptedAt.getTime()).to.be.at.least(before).and.at.most(Date.now());
            expect(data.get('contest.rounds')![0].scoreDirty).to.equal(true);
        } finally {
            global.bus = previousBus;
        }
    });

    it('looks up priority before inserting a retry key and surfaces enqueue failures', async (t) => {
        addRound(1);
        const previousBus = global.bus;
        global.bus = { broadcast() {} } as unknown as typeof global.bus;
        t.after(() => { global.bus = previousBus; });
        const operation = { id: '46562ee0-5cea-48d1-851d-271d4778ab91', hash: 'content-hash' };
        const submit = () => record.add('test', 1, 7, 'cpp', 'int main() {}', true,
            { type: 'judge', contest: storedContest.docId, setCodeOperation: operation });
        const priority = t.mock.method(record, 'submissionPriority');
        priority.mock.mockImplementationOnce(async () => { throw new Error('priority unavailable'); });
        await rejects(submit(), /priority unavailable/);
        expect(data.has('record')).to.equal(false);
        const add = t.mock.method(taskModel, 'addMany');
        add.mock.mockImplementationOnce(async () => { throw new Error('queue unavailable'); });
        await rejects(submit(), /queue unavailable/);
        expect(data.get('record')).to.have.length(1);
        expect(data.get('record')![0].status).to.equal(STATUS.STATUS_WAITING);
        expect(add.mock.calls[0].arguments[0][0]).to.include({ priority: 50 - 1001 });
    });

    it('keeps a manual retry receipt private without marking it as a deadline save', async () => {
        const round = addRound(1);
        const previousBus = global.bus;
        global.bus = { broadcast() {} } as unknown as typeof global.bus;
        try {
            const operation = { id: '46562ee0-5cea-48d1-851d-271d4778ab91', hash: 'content-hash' };
            const rid = await record.add('test', 1, 7, 'cpp', 'int main() {}', false,
                { type: 'judge', contest: storedContest.docId, setCodeOperation: operation });
            const stored = data.get('record')![0];
            expect(stored._id.equals(rid)).to.equal(true);
            expect(stored.setRoundId.equals(round._id)).to.equal(true);
            expect(stored.setCodeOperation).to.deep.equal(operation);
            expect(stored).not.to.have.property('setAutoSaveId');
            expect(await contest.applyProjection(storedContest, stored, student as never)).not.to.have.property('setCodeOperation');
            expect(stored.setCodeOperation).to.deep.equal(operation);
        } finally {
            global.bus = previousBus;
        }
    });

    it('marks a changed verdict dirty before its new result becomes visible', async () => {
        const round = addRound(1);
        const rdoc = addRecord(round._id, 40);
        await record.update('test', rdoc._id, { score: 90 });
        expect(data.get('contest.rounds')![0].scoreDirty).to.equal(true);
        expect(data.get('record')![0].score).to.equal(90);
    });

    it('retains the dirty marker when an explicit score mutation fails after changing the record', async () => {
        const round = addRound(1);
        const rdoc = addRecord(round._id);
        let failed = false;
        try {
            await record.withSetScoreMutation(rdoc, async () => {
                expect(data.get('contest.rounds')![0].scoreDirty).to.equal(true);
                data.get('record')![0].status = 9;
                throw new Error('projection interrupted');
            });
        } catch (error) {
            failed = error instanceof Error && error.message === 'projection interrupted';
        }
        expect(failed).to.equal(true);
        expect(data.get('contest.rounds')![0].scoreDirty).to.equal(true);
        expect(data.get('record')![0].status).to.equal(9);
    });

    it('restricts configured problem access to the latest round paper, including closed rounds', async () => {
        storedContest.pids = [1, 2, 3];
        expect(await currentSetProblemPids(storedContest, 7, false)).to.deep.equal([]);
        const oldRound = addRound(1, true);
        oldRound.paperPids = [1, 2];
        const current = addRound(2, true);
        current.paperPids = [2, 3];
        problems.set(2, { docId: 2, problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
        problems.set(3, { docId: 3, problemKind: 'programming', config: { type: 'default', maxScore: 100 } });
        expect(await currentSetProblemPids(storedContest, 7, false)).to.deep.equal([2, 3]);
        expect(await currentSetProblemPids(storedContest, 7, true)).to.deep.equal([1, 2, 3]);
        storedContest.score = { 1: 10, 2: 20, 3: 30 };
        storedContest.balloon = { 1: 'red', 2: 'blue' };
        storedContest.autoHideProblemPids = [1, 2, 3];
        const safe = await projectCurrentSetTdoc(storedContest, 7, false);
        expect(safe.pids).to.deep.equal([2, 3]);
        expect(safe.score).to.deep.equal({ 2: 20, 3: 30 });
        expect(safe.balloon).to.deep.equal({ 2: 'blue' });
        expect(safe.autoHideProblemPids).to.deep.equal([2, 3]);
    });

    it('is immune to stale setPoints rawMax=100 (20/25/25/30 -> 100), supports draw scorePercentage, and filters non-attending/system rows on individualScoreboard', async () => {
        storedContest.rule = 'exam';
        storedContest.pids = [1, 2, 3, 4];
        storedContest.setConfig.purpose = 'exam';
        storedContest.setConfig.settings.draw = { enabled: true, quotas: { programming: 4 }, redrawEachRound: false, allowRepeatAcrossRounds: true };
        storedContest.setPoints = {
            1: { rawMax: 100, points: 20 },
            2: { rawMax: 100, points: 25 },
            3: { rawMax: 100, points: 25 },
            4: { rawMax: 100, points: 30 },
        };
        for (const [pid, maxScore] of [[1, 20], [2, 25], [3, 25], [4, 30]] as const) {
            problems.set(pid, { docId: pid, title: `P${pid}`, content: '题面', problemKind: 'programming', config: { type: 'default', maxScore } });
        }
        const round = addRound(1, true) as ReturnType<typeof addRound> & { issuedWithPaperPoints?: boolean };
        round.paperPids = [1, 2, 3, 4];
        round.issuedWithPaperPoints = true;
        // Replace document.status with system uid=1, non-attending uid=8, and attending uid=7
        data.set('document.status', [
            { uid: 1, domainId: 'test', docType: 30, docId: storedContest.docId, attend: 1, score: 0 },
            { uid: 8, domainId: 'test', docType: 30, docId: storedContest.docId, attend: 0, score: 0 },
            { uid: 7, domainId: 'test', docType: 30, docId: storedContest.docId, attend: 1, score: 0 },
        ]);
        const now = new Date();
        for (const [pid, score] of [[1, 20], [2, 25], [3, 25], [4, 30]] as const) {
            const rdoc = addRecord(round._id, score, now);
            rdoc.pid = pid;
            rdoc.status = STATUS.STATUS_ACCEPTED;
            rdoc.judgeMaxScore = score;
        }
        // Enable query filtering on getMultiStatus for this test
        const origGetMultiStatus = docModel.getMultiStatus;
        docModel.getMultiStatus = (_domainId?: string, _docType?: number, query: Record<string, unknown> = {}) => {
            const rows = (data.get('document.status') ?? []).filter((row) => {
                if (query.docId && !same(row.docId, query.docId)) return false;
                if (query.attend !== undefined && row.attend !== query.attend) return false;
                if (query.uid && typeof query.uid === 'object' && '$gt' in (query.uid as Record<string, unknown>)) {
                    if (!(row.uid > Number((query.uid as { $gt: number }).$gt))) return false;
                }
                return true;
            });
            return {
                sort() { return this; },
                project() { return this; },
                toArray: async () => rows,
            };
        };
        try {
            const [, rows] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
                'test', storedContest.docId, { isExport: false, showDisplayName: false });
            // Only uid=7 (attend=1, uid>1) appears on scoreboard
            expect(rows).to.have.length(2);
            expect(rows[1].find((cell) => cell.type === 'user')?.raw).to.equal(7);
            const totalCell = rows[1].find((cell) => cell.type === 'total_score');
            expect(totalCell?.value).to.equal('100/100');
            expect(totalCell?.scorePercentage).to.equal(100);
            const problemCells = rows[1].filter((cell) => cell.type === 'problem');
            expect(problemCells.map((cell) => cell.score)).to.deep.equal([20, 25, 25, 30]);
            expect(problemCells.map((cell) => cell.scorePercentage)).to.deep.equal([100, 100, 100, 100]);

            // Legacy record without judgeMaxScore falls back 100% to entry.rawMax (100)
            delete data.get('record')![0].judgeMaxScore;
            data.get('record')![0].score = 50; // 50/100 * 20 = 10
            const [, legacyRows] = await contest.getScoreboard.call({ user: student, translate: (text: string) => text } as never,
                'test', storedContest.docId, { isExport: false, showDisplayName: false });
            expect(legacyRows[1].find((cell) => cell.type === 'total_score')?.value).to.equal('90/100');
            expect(legacyRows[1].filter((cell) => cell.type === 'problem')[0].score).to.equal(10);
            expect(legacyRows[1].filter((cell) => cell.type === 'problem')[0].scorePercentage).to.equal(50);
        } finally {
            docModel.getMultiStatus = origGetMultiStatus;
        }
    });

    it('strips judgeMaxScore whenever contest.applyProjectionBatch conceals score', async () => {
        storedContest.setConfig.settings.feedback.code = { when: 'after_release', reveal: 'full', afterDeadline: 'full' };
        const round = addRound(1);
        const rdoc = addRecord(round._id, 20);
        rdoc.judgeMaxScore = 20;
        const hidden = await contest.applyProjection(storedContest, rdoc, student as never);
        expect(hidden).not.to.have.property('score');
        expect(hidden).not.to.have.property('judgeMaxScore');

        storedContest.setConfig.settings.feedback.gradesReleased = true;
        const shown = await contest.applyProjection(storedContest, rdoc, student as never);
        expect(shown.score).to.equal(20);
        expect(shown.judgeMaxScore).to.equal(20);
    });

    it('writes setAcceptedAt into configured contest journal during contest.updateStatus (#857 P2-4)', async () => {
        const round = addRound(1);
        const exactAcceptedAt = new Date('2026-10-16T08:00:00.500Z');
        const rdoc = addRecord(round._id, 100, exactAcceptedAt);
        await contest.updateStatus('test', storedContest.docId, 7, rdoc._id, 1, rdoc);
        const statusRow = (data.get('document.status') ?? []).find((row) => row.uid === 7);
        const journalEntry = statusRow?.journal?.find((entry: { rid: ObjectId }) => entry.rid.equals(rdoc._id));
        expect(journalEntry?.setAcceptedAt).to.deep.equal(exactAcceptedAt);
    });
});
