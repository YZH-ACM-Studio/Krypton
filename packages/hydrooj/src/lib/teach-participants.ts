import { isRecord, STATUS, teachDocKind, type TeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    localizedErrorText,
    ValidationError,
} from '../error';
import { effectiveLockoutWindow } from './contest-lockout';
import { practicePurpose } from './set-publication';
import type { ProblemCounts } from './set-scoreboard-stats';
import { assertTeachCapability, assertTeachView, type TeachActor, type TeachDoc } from './teach-access';
import { gradeRosterRequested, teachMissing, teachRouteType } from './teach-route';
import { logger } from '../logger';
import type { ScoreboardRow, Tdoc } from '../interface';
import { getParticipationMode, usesAcmScoring, type ContestParticipationMode } from '../model/contest-participation';
import * as document from '../model/document';
import user, { collV } from '../model/user';
import {
    studentDirectory,
    type StudentDirectoryGroup,
    type StudentDirectoryStudent,
} from '../service/student-directory';

const PARTICIPANT_LIMIT = 2000;
type ParticipantFields = 'identity' | 'activity';
const ATTENDANCE_PROJECTION = {
    uid: 1,
    attend: 1,
    enroll: 1,
} as const;
const STATUS_PROJECTION = {
    ...ATTENDANCE_PROJECTION,
    startAt: 1,
    paperFinalizedAt: 1,
    journal: 1,
} as const;

export interface TeachProblemFact {
    submits: number;
    late: boolean;
}

export interface TeachParticipant {
    uid: number;
    uname: string;
    studentId: string;
    realName: string;
    groupIds: string[];
    attended: boolean;
    startAt: string | null;
    finalizedAt: string | null;
    lastSubmitAt: string | null;
    late: boolean;
    problems: Record<string, TeachProblemFact>;
}

export interface TeachParticipantsPayload {
    participants: TeachParticipant[];
    groups: Array<{ id: string; name: string }>;
}

interface TeachGradeBoardPayload extends TeachParticipantsPayload {
    participationMode: ContestParticipationMode;
    rows: ScoreboardRow[];
    pdict: Record<number, Partial<ProblemCounts>>;
}

interface ParticipantFact {
    attended: boolean;
    startAt: string | null;
    finalizedAt: string | null;
    lastSubmitAt: string | null;
    late: boolean;
    problems: Record<string, TeachProblemFact>;
}

function tooManyParticipants(): never {
    throw new ValidationError('participants', null, localizedErrorText`参与人数超过 2000，请到排行榜导出`);
}

function invalidParticipants(): never {
    throw new ValidationError('participants', null, localizedErrorText`参与记录无效`);
}

function invalidSubmission(): never {
    throw new ValidationError('participants', null, localizedErrorText`参与记录的提交无效`);
}

function invalidGroup(): never {
    throw new ValidationError('participants', null, localizedErrorText`用户组参数无效`);
}

function invalidStudent(): never {
    throw new ValidationError('participants', null, localizedErrorText`学生记录无效`);
}

function readUid(row: Record<string, unknown>): number {
    if (typeof row.uid !== 'number' || !Number.isSafeInteger(row.uid)) invalidParticipants();
    return row.uid;
}

function readOptionalDate(value: unknown, field: string): Date | null {
    if (value == null) return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
    throw new ValidationError(field, null, localizedErrorText`参与记录的时间无效`);
}

function readJournalEntry(entry: unknown): { time: number; row: Record<string, unknown> } {
    if (!isRecord(entry) || !(entry.rid instanceof ObjectId)) invalidSubmission();
    const time = entry.rid.getTimestamp().getTime();
    if (Number.isNaN(time)) invalidSubmission();
    return { time, row: entry };
}

function problemPid(row: Record<string, unknown>): string {
    if (typeof row.pid !== 'number' || !Number.isSafeInteger(row.pid)) invalidSubmission();
    return String(row.pid);
}

function readJournal(journal: unknown, penaltySince: Date | null, countLate: boolean): { lastSubmitAt: string | null; late: boolean; problems: Record<string, TeachProblemFact> } {
    if (journal == null) return { lastSubmitAt: null, late: false, problems: {} };
    if (!Array.isArray(journal)) invalidSubmission();
    let latest: number | null = null;
    let late = false;
    const problems: Record<string, TeachProblemFact> = {};
    const penaltyAt = penaltySince ? penaltySince.getTime() : null;
    for (const entry of journal) {
        const { time, row } = readJournalEntry(entry);
        if (latest === null || time > latest) latest = time;
        const afterPenalty = countLate && penaltyAt !== null && time > penaltyAt;
        if (afterPenalty) late = true;
        if (row.status === STATUS.STATUS_CANCELED) continue;
        const pid = problemPid(row);
        const current = problems[pid];
        if (current) {
            current.submits += 1;
            if (afterPenalty) current.late = true;
        } else {
            problems[pid] = { submits: 1, late: afterPenalty };
        }
    }
    return {
        lastSubmitAt: latest === null ? null : new Date(latest).toISOString(),
        late,
        problems,
    };
}

function absentFact(): ParticipantFact {
    return {
        attended: false,
        startAt: null,
        finalizedAt: null,
        lastSubmitAt: null,
        late: false,
        problems: {},
    };
}

function readStatusFact(row: Record<string, unknown>, input: { isExam: boolean; penaltySince: Date | null; countLate: boolean }): ParticipantFact {
    const started = readOptionalDate(row.startAt, 'startAt');
    const finalized = input.isExam ? readOptionalDate(row.paperFinalizedAt, 'paperFinalizedAt') : null;
    const journal = readJournal(row.journal, input.penaltySince, input.countLate);
    return {
        attended: row.attend === 1,
        startAt: started ? started.toISOString() : null,
        finalizedAt: finalized ? finalized.toISOString() : null,
        lastSubmitAt: journal.lastSubmitAt,
        late: journal.late,
        problems: journal.problems,
    };
}

function audienceGroupIds(doc: TeachDoc, type: TeachType): ObjectId[] {
    if (teachDocKind(type) !== 'contest' || doc.participantScopeMode !== 'groups') return [];
    const raw = doc.participantGroupIds;
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
    const ids: ObjectId[] = [];
    for (const item of raw) {
        if (!(item instanceof ObjectId)) throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
        ids.push(item);
    }
    return ids;
}

function isArchivedGroup(group: StudentDirectoryGroup): boolean {
    if (group.archivedAt == null) return false;
    if (group.archivedAt instanceof Date && !Number.isNaN(group.archivedAt.getTime())) return true;
    invalidGroup();
}

function activeGroupNames(groups: readonly StudentDirectoryGroup[]): Map<string, string> {
    const active = new Map<string, string>();
    for (const group of groups) {
        if (isArchivedGroup(group)) continue;
        if (!(group._id instanceof ObjectId) || typeof group.name !== 'string') invalidGroup();
        active.set(group._id.toHexString(), group.name);
    }
    return active;
}

function projectGroupIds(raw: unknown, active: ReadonlyMap<string, string>): string[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) invalidGroup();
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!(item instanceof ObjectId)) invalidGroup();
        const hex = item.toHexString();
        if (!active.has(hex) || seen.has(hex)) continue;
        seen.add(hex);
        ids.push(hex);
    }
    return ids;
}

function readStudent(student: StudentDirectoryStudent | undefined, active: ReadonlyMap<string, string>): { studentId: string; realName: string; groupIds: string[] } {
    if (!student) return { studentId: '', realName: '', groupIds: [] };
    if (typeof student.studentId !== 'string' || typeof student.realName !== 'string') invalidStudent();
    return {
        studentId: student.studentId,
        realName: student.realName,
        groupIds: projectGroupIds(student.groupIds, active),
    };
}

function readUname(names: ReadonlyMap<number, string>, uid: number): string {
    const uname = names.get(uid);
    if (typeof uname !== 'string') throw new ValidationError('participants', null, localizedErrorText`找不到这位用户的用户名`);
    return uname;
}

async function loadUnames(domainId: string, uids: readonly number[]): Promise<Map<number, string>> {
    const names = new Map<number, string>();
    if (!uids.length) return names;
    if (typeof user.getMulti === 'function') {
        const regularUids = uids.filter((uid) => uid > -1000);
        const virtualUids = uids.filter((uid) => uid <= -1000);
        const [udocs, vudocs] = await Promise.all([
            regularUids.length ? user.getMulti({ _id: { $in: regularUids } }, ['_id', 'uname']).toArray() : Promise.resolve([]),
            virtualUids.length && collV && typeof collV.find === 'function'
                ? collV.find({ _id: { $in: virtualUids } }).project({ _id: 1, uname: 1 }).toArray()
                : Promise.resolve([]),
        ]);
        const seen = new Set<number>();
        for (const udoc of udocs) {
            if (typeof udoc?._id !== 'number') continue;
            seen.add(udoc._id);
            if (typeof udoc.uname === 'string') names.set(udoc._id, udoc.uname);
        }
        for (const vdoc of vudocs) {
            if (typeof vdoc?._id !== 'number') continue;
            seen.add(vdoc._id);
            if (typeof vdoc.uname === 'string') names.set(vdoc._id, vdoc.uname);
        }
        const fallback = typeof user.defaultUser?.uname === 'string' ? user.defaultUser.uname : undefined;
        if (fallback !== undefined) {
            for (const uid of uids) {
                if (!seen.has(uid)) names.set(uid, fallback);
            }
        }
        return names;
    }
    const udict = await user.getList(domainId, [...uids]);
    for (const uid of uids) {
        const uname = udict[uid]?.uname;
        if (typeof uname === 'string') names.set(uid, uname);
    }
    return names;
}

function readBoundUserId(student: StudentDirectoryStudent): number {
    const uid = student.boundUserId;
    if (typeof uid !== 'number' || !Number.isSafeInteger(uid)) invalidStudent();
    return uid;
}

function compareParticipants(left: TeachParticipant, right: TeachParticipant): number {
    if (left.studentId !== right.studentId) {
        if (left.studentId === '') return 1;
        if (right.studentId === '') return -1;
        return left.studentId < right.studentId ? -1 : 1;
    }
    return left.uid - right.uid;
}

function compareGroups(left: { id: string; name: string }, right: { id: string; name: string }): number {
    const byName = left.name.localeCompare(right.name, 'zh-CN');
    if (byName !== 0) return byName;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

interface StatusCursorLike {
    project?: (fields: Record<string, 0 | 1>) => StatusCursorLike;
    limit?: (count: number) => StatusCursorLike;
    toArray: () => Promise<unknown[]>;
}

async function loadStatusRows(
    domainId: string, docType: number, query: Record<string, unknown>, fields: ParticipantFields,
): Promise<Record<string, unknown>[]> {
    let cursor = document.getMultiStatus(domainId, docType, query) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') cursor = cursor.project(fields === 'identity' ? ATTENDANCE_PROJECTION : STATUS_PROJECTION);
    if (typeof cursor.limit === 'function') cursor = cursor.limit(PARTICIPANT_LIMIT + 1);
    const rows: unknown = await cursor.toArray();
    if (!Array.isArray(rows)) invalidParticipants();
    return rows.map((row) => {
        if (!isRecord(row)) invalidParticipants();
        return row;
    });
}

function rememberFact(facts: Map<number, ParticipantFact>, uid: number, fact: ParticipantFact): void {
    if (uid <= 1) return;
    if (facts.has(uid)) throw new ValidationError('participants', null, localizedErrorText`同一位用户有多条参与记录，不能列出名单`);
    facts.set(uid, fact);
}

export async function loadTeachParticipants(
    domainId: string, actor: TeachActor, type: unknown, id: ObjectId, fields: ParticipantFields = 'activity',
): Promise<TeachParticipantsPayload> {
    if (!(id instanceof ObjectId)) teachMissing();
    const parsed = teachRouteType(type);
    const doc = await assertTeachCapability(domainId, actor, parsed, id, 'view_roster', '你没有查看本场花名册的权限。');
    return participantsForContainer(domainId, actor, parsed, id, doc, 'roster', fields);
}

/** A grade-only collaborator may see attending accounts but not names, groups or the assigned roster. */
export async function loadTeachGradeParticipants(
    domainId: string, actor: TeachActor, type: TeachType, id: ObjectId, mode = 'accounts', scores?: string,
    fields: ParticipantFields = 'activity',
): Promise<TeachParticipantsPayload | TeachGradeBoardPayload> {
    const { doc, access } = await assertTeachView(domainId, actor, type, id);
    const scope = gradeRosterRequested(mode, access) ? 'gradeRoster' : 'accounts';
    if (scores === undefined) return participantsForContainer(domainId, actor, type, id, doc, scope, fields);
    const tdoc = doc as Tdoc;
    const scoring = type === 'practice' ? null : usesAcmScoring(tdoc) ? 'acm' : tdoc.setConfig ? 'paper' : null;
    if (scores !== scoring) throw new ValidationError('scores', null, localizedErrorText`计分方式已变化，请重新打开成绩页。`);
    const result = await participantsForContainer(domainId, actor, type, id, tdoc, scope, fields);
    const { getTeachGradeBoard } = require('../model/contest') as typeof import('../model/contest');
    const accounts = new Map(result.participants.filter((person) => person.attended).map((person) => [person.uid, person.uname]));
    const { rows, pdict, practiceRounds, roundTimes } = await getTeachGradeBoard(tdoc, accounts, scope === 'gradeRoster');
    const participationMode = getParticipationMode(tdoc);
    if (fields === 'activity' && tdoc.setConfig && participationMode === 'individual') {
        for (const person of result.participants) {
            if (!person.attended) continue;
            const times = roundTimes.get(person.uid);
            if (!times) invalidParticipants();
            const started = readOptionalDate(times.startedAt, 'startedAt');
            const closed = readOptionalDate(times.closedAt, 'closedAt');
            if (practiceRounds.get(person.uid) && !started) invalidParticipants();
            person.startAt = started?.toISOString() ?? null;
            person.finalizedAt = closed?.toISOString() ?? null;
        }
    }
    if (practicePurpose(tdoc) && new Date() >= (effectiveLockoutWindow(tdoc)?.blockEnd ?? tdoc.endAt)) {
        const { attachPracticeScores } = require('./set-practice-board') as typeof import('./set-practice-board');
        const { default: problem } = require('../model/problem') as typeof import('../model/problem');
        const problems = await problem.getList(domainId, tdoc.pids, true, true, ['docId', 'problemKind', 'config'], true);
        const visible = new Map(result.participants.map((person) => [person.uid, person.uname]));
        await attachPracticeScores(tdoc, rows, { accounts: visible }, problems, practiceRounds);
    }
    logger.info('teach grades domain=%s container=%s actor=%d scope=%s scoring=%s mode=%s rows=%d',
        domainId, id.toHexString(), actor._id, scope, scoring, participationMode, rows.length - 1);
    return { ...result, participationMode, rows, pdict };
}

async function participantsForContainer(
    domainId: string, actor: TeachActor, parsed: TeachType, id: ObjectId, doc: TeachDoc, scope: 'roster' | 'gradeRoster' | 'accounts',
    fields: ParticipantFields,
): Promise<TeachParticipantsPayload> {
    const withRoster = scope !== 'accounts';
    const practice = teachDocKind(parsed) === 'training';
    const rule = typeof doc.rule === 'string' ? doc.rule : '';
    const countLate = rule === 'homework';
    const penaltySince = countLate ? readOptionalDate(doc.penaltySince, 'penaltySince') : null;
    const isExam = rule === 'exam';
    const rows = await loadStatusRows(
        domainId,
        practice ? document.TYPE_TRAINING : document.TYPE_CONTEST,
        practice ? { docId: id, uid: { $gt: 1 }, enroll: 1 } : { docId: id, uid: { $gt: 1 }, attend: 1 },
        fields,
    );
    const facts = new Map<number, ParticipantFact>();
    for (const row of rows) {
        const enrolled = practice ? row.enroll === 1 : row.attend === 1;
        if (!enrolled) continue;
        rememberFact(facts, readUid(row), readStatusFact(row, { isExam, penaltySince, countLate }));
        if (facts.size > PARTICIPANT_LIMIT) tooManyParticipants();
    }
    if (withRoster && !practice && ('setConfig' in doc || 'legacyDeadline' in doc)) {
        if (practicePurpose(doc as import('../interface').Tdoc) === 'homework') {
            const { default: record } = require('../model/record') as typeof import('../model/record');
            const missed = await record.coll.distinct('uid', { domainId, 'setPractice.tid': id, 'setPractice.paperKey': 'fixed', scoreCancellation: { $exists: false } });
            for (const uid of missed) {
                if (uid > 1 && !facts.has(uid)) {
                    facts.set(uid, absentFact());
                    if (facts.size > PARTICIPANT_LIMIT) tooManyParticipants();
                }
            }
        }
    }
    const groupIds = withRoster ? audienceGroupIds(doc, parsed) : [];
    if (groupIds.length > 0) {
        const bound = await studentDirectory().findBoundStudentsByGroupIds(domainId, groupIds);
        for (const student of bound) {
            const uid = readBoundUserId(student);
            if (uid <= 1 || facts.has(uid)) continue;
            facts.set(uid, absentFact());
            if (facts.size > PARTICIPANT_LIMIT) tooManyParticipants();
        }
    }
    const uids = [...facts.keys()];
    const directory = withRoster ? studentDirectory() : null;
    const [unames, students, listedGroups] = await Promise.all([
        uids.length ? loadUnames(domainId, uids) : Promise.resolve(new Map<number, string>()),
        directory && uids.length ? directory.findStudentsByUserIds(domainId, uids) : {},
        directory && uids.length ? directory.listUserGroups(domainId) : [],
    ]);
    const active = activeGroupNames(listedGroups);
    if (scope === 'gradeRoster' && !practice && doc.participantScopeMode === 'groups') {
        const audience = new Set(groupIds.map((group) => group.toHexString()));
        for (const groupId of active.keys()) if (!audience.has(groupId)) active.delete(groupId);
    }
    const participants = uids.map((uid) => {
        const fact = facts.get(uid) || absentFact();
        const identity = readStudent(students[String(uid)], active);
        return {
            uid,
            uname: readUname(unames, uid),
            studentId: identity.studentId,
            realName: identity.realName,
            groupIds: identity.groupIds,
            attended: fact.attended,
            startAt: fact.startAt,
            finalizedAt: fact.finalizedAt,
            lastSubmitAt: fact.lastSubmitAt,
            late: fact.late,
            problems: fact.problems,
        };
    });
    participants.sort(compareParticipants);
    const referenced = new Map<string, string>();
    for (const person of participants) {
        for (const groupId of person.groupIds) {
            const name = active.get(groupId);
            if (name === undefined) invalidGroup();
            referenced.set(groupId, name);
        }
    }
    const groups = [...referenced.entries()].map(([groupId, name]) => ({ id: groupId, name })).sort(compareGroups);
    logger.info('teach participants domain=%s container=%s actor=%d count=%d scope=%s',
        domainId, id.toHexString(), actor._id, participants.length, scope);
    return { participants, groups };
}
