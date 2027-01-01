import {
    asExamPaperDate,
    contestSupportsExamAnswerControl,
    effectiveRoundDeadline,
    examAttemptsUsed,
    examPaperBasePersonalEnd,
    examPaperCloseReason,
    examPaperPersonalEnd,
    findLatestOpenedRound,
    formalSetEnd,
    isExamPaperFinalized,
    isExamPaperStarted,
    isRecord,
    lateCoefficient,
    NO_NETWORK_WAIT,
    resolveRoundCloseReason,
    roundPersonalEnd,
    STATUS,
    storedSetConfigOrNull,
    teachDocKind,
    type NetworkWaitReason,
    type RoundCloseReason,
    type SetLatePolicy,
    type StudentEntryStage,
    type TeachType,
} from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    localizeError,
    localizedErrorText,
    PermissionError,
    ValidationError,
} from '../error';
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
    const acceptedAt = entry.setAcceptedAt;
    const time = acceptedAt instanceof Date && !Number.isNaN(acceptedAt.getTime())
        ? acceptedAt.getTime()
        : entry.rid.getTimestamp().getTime();
    if (Number.isNaN(time)) invalidSubmission();
    return { time, row: entry };
}

function problemPid(row: Record<string, unknown>): string {
    if (typeof row.pid !== 'number' || !Number.isSafeInteger(row.pid)) invalidSubmission();
    return String(row.pid);
}

function readJournal(
    journal: unknown,
    penaltySince: Date | null,
    countLate: boolean,
    latePolicy: SetLatePolicy | null = null,
): { lastSubmitAt: string | null; late: boolean; problems: Record<string, TeachProblemFact> } {
    if (journal == null) return { lastSubmitAt: null, late: false, problems: {} };
    if (!Array.isArray(journal)) invalidSubmission();
    let latest: number | null = null;
    let late = false;
    const problems: Record<string, TeachProblemFact> = {};
    const penaltyAt = penaltySince ? penaltySince.getTime() : null;
    for (const entry of journal) {
        const { time, row } = readJournalEntry(entry);
        if (latest === null || time > latest) latest = time;
        const afterPenalty = latePolicy
            ? lateCoefficient({ late: latePolicy }, new Date(time)) < 1
            : countLate && penaltyAt !== null && time > penaltyAt;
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

function readStatusFact(
    row: Record<string, unknown>,
    input: { isExam: boolean; penaltySince: Date | null; countLate: boolean; latePolicy: SetLatePolicy | null },
): ParticipantFact {
    const started = readOptionalDate(row.startAt, 'startAt');
    const finalized = input.isExam ? readOptionalDate(row.paperFinalizedAt, 'paperFinalizedAt') : null;
    const journal = readJournal(row.journal, input.penaltySince, input.countLate, input.latePolicy);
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
    project?: (fields: Record<string, unknown>) => StatusCursorLike;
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
    if (practicePurpose(tdoc)) {
        const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
        const afterDeadline = await examControl.resolveContestAfterDeadlineState(domainId, id, new Date(), tdoc, { latch: false });
        if (afterDeadline.open) {
            const { attachPracticeScores } = require('./set-practice-board') as typeof import('./set-practice-board');
            const { default: problem } = require('../model/problem') as typeof import('../model/problem');
            const problems = await problem.getList(domainId, tdoc.pids, true, true, ['docId', 'problemKind', 'config'], true);
            const visible = new Map(result.participants.map((person) => [person.uid, person.uname]));
            await attachPracticeScores(tdoc, rows, { accounts: visible }, problems, practiceRounds, { afterDeadline });
        }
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
    const setConfig = !practice && 'setConfig' in doc ? storedSetConfigOrNull(doc as Tdoc) : null;
    const latePolicy = setConfig ? setConfig.settings.late : null;
    const countLate = latePolicy ? latePolicy.enabled : rule === 'homework';
    const penaltySince = latePolicy
        ? (latePolicy.enabled ? readOptionalDate(latePolicy.onTimeAt, 'onTimeAt') : null)
        : countLate ? readOptionalDate(doc.penaltySince, 'penaltySince') : null;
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
        rememberFact(facts, readUid(row), readStatusFact(row, { isExam, penaltySince, countLate, latePolicy }));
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

export type TeachExamRosterSource = 'seat_plan' | 'groups' | 'entered_only' | 'ambiguous_seat_plan';

export type TeachExamRosterStage =
    | 'not_entered'
    | 'entered_not_started'
    | 'answering'
    | 'supplement_answering'
    | 'handed_in'
    | 'timed_out'
    | 'force_handed_in'
    | 'finished';

export interface TeachExamRosterSeat {
    classroomId: string;
    classroomName: string;
    sourceSeatId: string;
    seatLabel: string;
}

export interface TeachExamRosterItem {
    uid: number;
    uname: string;
    studentId: string;
    realName: string;
    groupIds: string[];
    inExpectedRoster: boolean;
    seat: TeachExamRosterSeat | null;
    entered: boolean;
    firstEnteredAt: string | null;
    entryStage: StudentEntryStage;
    stage: TeachExamRosterStage;
    paused: boolean;
    pausedAt: string | null;
    controlVersion: number;
    networkWait: {
        waiting: boolean;
        reason: NetworkWaitReason;
        obscurePaper: boolean;
        oldEndpointReleasePending: boolean;
    };
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    closeReason: RoundCloseReason | null;
    startedAt: string | null;
    baseDeadlineAt: string | null;
    effectiveDeadlineAt: string | null;
    /** Present when the student is actively supplementing newly appended fixed problems. */
    supplementCount?: number;
    /** Present ONLY on problem-filtered roster queries (requires canViewGrades && canViewRoster). */
    problemOutcome?: 'accepted' | 'attempted';
}

export interface TeachExamRosterTeamMember {
    uid: number;
    uname: string;
    studentId: string;
    realName: string;
    isCaptain: boolean;
}

export interface TeachExamRosterTeamItem {
    teamId: string;
    name: string;
    active: boolean;
    inExpectedRoster: boolean;
    memberCount: number;
    members: TeachExamRosterTeamMember[];
    groupIds: string[];
    problemOutcome: 'accepted' | 'attempted';
}

export interface TeachExamRosterDetailUnavailable {
    code: 'invalid_status' | 'incomplete_legacy_history' | 'legacy_unattributed_submissions';
    message: string;
}

export interface TeachExamRosterProblemSummary {
    pid: number;
    outcome: 'accepted' | 'attempted';
    acceptedCount: number;
    attemptedCount: number;
    totalAcceptedCount: number;
    totalAttemptedCount: number;
    matchedCount: number;
    detailUnavailable: TeachExamRosterDetailUnavailable | null;
}

export interface TeachExamRosterPayload {
    participationMode: ContestParticipationMode;
    rosterSource: TeachExamRosterSource;
    seatPlanMeta: {
        eventId: string;
        eventTitle: string;
        assignmentRevision: number;
        publicationRevision: number;
    } | null;
    warning: string | null;
    warningMessage: string | null;
    serverNow: string;
    contestEndAt: string | null;
    totalCount: number;
    enteredCount: number;
    pausedCount: number;
    filteredCount: number;
    page: number;
    pageSize: number;
    totalPages: number;
    groups: Array<{ id: string; name: string }>;
    canManageExamAnswers: boolean;
    canEditContent: boolean;
    problemSummary: TeachExamRosterProblemSummary | null;
    items: TeachExamRosterItem[];
    teamItems: TeachExamRosterTeamItem[];
}

export interface TeachExamRosterQuery {
    q?: string;
    groupId?: string;
    stage?: string;
    paused?: string;
    page?: number | string;
    pageSize?: number | string;
    pid?: number | string;
    problemStatus?: string;
}

export interface TeachExamRosterDeps {
    now?: Date;
    resolvePublishedSeatRoster?: (
        domainId: string,
        contestId: ObjectId,
    ) => Promise<import('../model/exam-roster-resolver').PublishedContestSeatRosterResult>;
    listParticipantControls?: (
        domainId: string,
        tid: ObjectId,
        uids?: readonly number[],
    ) => Promise<Map<number, import('../model/exam-control').ParticipantControlView>>;
    listRounds?: (domainId: string, tid: ObjectId) => Promise<import('../model/set-round').RoundDoc[]>;
    listContestStatusRows?: (domainId: string, tid: ObjectId, configured: boolean) => Promise<Record<string, unknown>[]>;
    listTeamStatusRows?: (domainId: string, tid: ObjectId, configured: boolean) => Promise<Record<string, unknown>[]>;
    listContestTeams?: (
        domainId: string,
        tid: ObjectId,
    ) => Promise<Array<Pick<import('../model/contest-team').ContestTeamDoc, 'teamId' | 'name' | 'captainUid' | 'memberUids' | 'active'>>>;
}

const EXAM_ROSTER_STATUS_PROJECTION_NO_JOURNAL = {
    uid: 1,
    attend: 1,
    startAt: 1,
    paperFinalizedAt: 1,
    examAttemptsUsed: 1,
    closeReason: 1,
    effectiveDeadlineAt: 1,
} as const;

const EXAM_ROSTER_STATUS_PROJECTION_PROGRESS = {
    ...EXAM_ROSTER_STATUS_PROJECTION_NO_JOURNAL,
    journal: { $slice: 1 },
} as const;

const EXAM_ROSTER_STATUS_PROJECTION = {
    ...EXAM_ROSTER_STATUS_PROJECTION_NO_JOURNAL,
    journal: 1,
} as const;

const EXAM_ROSTER_ROUND_PROJECTION = {
    _id: 1,
    participantKey: 1,
    roundNo: 1,
    state: 1,
    startedAt: 1,
    closedAt: 1,
    baseDeadlineAt: 1,
    effectiveDeadlineAt: 1,
    closeReason: 1,
    supplementPids: 1,
    legacy: 1,
} as const;

const PROBLEM_FILTER_STATUS_PROJECTION = {
    ...EXAM_ROSTER_STATUS_PROJECTION,
    setRoundId: 1,
    setRoundClosedAt: 1,
    detail: 1,
} as const;

const INCOMPLETE_LEGACY_MESSAGE = '该题集包含历史迁移缺失或已锁定的作答记录，无法按单题完整实证匹配全部名单，已保留可核实的统计数字。';
const UNATTRIBUTED_LEGACY_MESSAGE = '该旧版考试存在未记录题号的历史提交，按单题筛选无法归属这些记录，已保留可核实的统计数字。';

function hasNonEmptyQueryValue(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    return String(value).trim().length > 0;
}

function parseProblemFilterQuery(
    query: TeachExamRosterQuery,
    tdoc: Tdoc,
): { pid: number; outcome: 'accepted' | 'attempted'; targetPids: Set<number> } {
    const rawPid = query.pid;
    const pidText = typeof rawPid === 'number' ? String(rawPid) : typeof rawPid === 'string' ? rawPid.trim() : '';
    const pid = /^\d+$/.test(pidText) ? Number(pidText) : Number.NaN;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new ValidationError('pid', null, localizedErrorText`题目编号参数无效。`);
    }
    const statusText = typeof query.problemStatus === 'string' ? query.problemStatus.trim() : '';
    if (statusText !== 'accepted' && statusText !== 'attempted') {
        throw new ValidationError('problemStatus', null, localizedErrorText`题目状态筛选参数无效。`);
    }
    const containerPids = Array.isArray(tdoc.pids)
        ? tdoc.pids.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        : [];
    const targetPids = new Set(containerPids);
    if (!targetPids.has(pid)) {
        throw new ValidationError('pid', null, localizedErrorText`该题目不属于当前题目集，无法按此题筛选名单。`);
    }
    return { pid, outcome: statusText, targetPids };
}

async function loadProblemFilterStatusRowsDefault(
    domainId: string,
    tid: ObjectId,
    configured: boolean,
): Promise<Record<string, unknown>[]> {
    let cursor = document.getMultiStatus(domainId, document.TYPE_CONTEST, { docId: tid, uid: { $gt: 0 } }) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') {
        cursor = cursor.project(configured ? { ...PROBLEM_FILTER_STATUS_PROJECTION } : { ...EXAM_ROSTER_STATUS_PROJECTION });
    }
    const rows: unknown = await cursor.toArray();
    if (!Array.isArray(rows)) invalidParticipants();
    return rows.map((row) => {
        if (!isRecord(row)) invalidParticipants();
        return row;
    });
}

async function loadTeamStatusRowsDefault(
    domainId: string,
    tid: ObjectId,
    configured: boolean,
): Promise<Record<string, unknown>[]> {
    const { coll: teamStatusColl } = require('../model/contest-team-status') as typeof import('../model/contest-team-status');
    let cursor = teamStatusColl.find({ domainId, contestId: tid }) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') {
        cursor = cursor.project(configured ? { teamId: 1, journal: 1, detail: 1 } : { teamId: 1, journal: 1 });
    }
    const rows: unknown = await cursor.toArray();
    if (!Array.isArray(rows)) invalidParticipants();
    return rows.map((row) => {
        if (!isRecord(row)) invalidParticipants();
        return row;
    });
}

async function loadContestTeamsDefault(
    domainId: string,
    tid: ObjectId,
): Promise<Array<Pick<import('../model/contest-team').ContestTeamDoc, 'teamId' | 'name' | 'captainUid' | 'memberUids' | 'active'>>> {
    const { coll: contestTeamColl } = require('../model/contest-team') as typeof import('../model/contest-team');
    let cursor = contestTeamColl.find({ domainId, contestId: tid }) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') {
        cursor = cursor.project({ teamId: 1, name: 1, captainUid: 1, memberUids: 1, active: 1 });
    }
    const rows: unknown = await cursor.toArray();
    if (!Array.isArray(rows)) invalidParticipants();
    return rows as Array<Pick<import('../model/contest-team').ContestTeamDoc, 'teamId' | 'name' | 'captainUid' | 'memberUids' | 'active'>>;
}

function hasIncompleteLegacyRounds(rounds: readonly import('../model/set-round').RoundDoc[]): boolean {
    return rounds.some((round) => Boolean(round.legacy && (round.legacy.incompleteHistory || round.legacy.missingRounds > 0)));
}

function formatStatusValidationReason(error: { params: unknown[] }): string {
    const [field, , reason]: unknown[] = error.params;
    if (typeof field !== 'string' || typeof reason !== 'string') return '参与记录或提交明细无效，无法按题还原名单。';
    if (field === 'startAt') return '学生的开卷时间无效。';
    if (field === 'paperFinalizedAt' || field === 'setRoundClosedAt') return '学生的交卷时间无效。';
    return reason;
}

function compareTeamItems(left: TeachExamRosterTeamItem, right: TeachExamRosterTeamItem): number {
    const byName = left.name.localeCompare(right.name, 'zh-CN');
    if (byName !== 0) return byName;
    return left.teamId < right.teamId ? -1 : left.teamId > right.teamId ? 1 : 0;
}

const VALID_STAGE_FILTERS = new Set([
    'all',
    'not_entered',
    'entered_not_started',
    'answering',
    'supplement_answering',
    'handed_in',
    'timed_out',
    'force_handed_in',
    'finished',
]);

const VALID_PAUSED_FILTERS = new Set(['all', 'paused', 'active']);

function deriveRosterStage(entryStage: StudentEntryStage, closeReason: RoundCloseReason | null): TeachExamRosterStage {
    if (entryStage !== 'finished') return entryStage;
    if (closeReason === 'student_hand_in') return 'handed_in';
    if (closeReason === 'timeout') return 'timed_out';
    if (closeReason === 'admin_force_hand_in') return 'force_handed_in';
    return 'finished';
}

function contestFormalEndOrNull(tdoc: Tdoc): Date | null {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return null;
    const config = storedSetConfigOrNull(tdoc);
    if (config) return formalSetEnd(config.settings.late, tdoc.endAt);
    const legacy = (tdoc as { legacyDeadline?: { late: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline;
    if (legacy) return formalSetEnd(legacy.late, tdoc.endAt);
    return new Date(tdoc.endAt.getTime());
}

function defaultRosterControl(): import('../model/exam-control').ParticipantControlView {
    return {
        firstEnteredAt: null,
        paused: false,
        pausedAt: null,
        pausedBy: null,
        controlVersion: 0,
        networkWait: { ...NO_NETWORK_WAIT },
        roundFeedbackFacts: {},
    };
}

function hasLegacyFormalProgress(tdoc: Tdoc, status: Record<string, unknown> | null): boolean {
    if (!status) return false;
    if (tdoc.rule === 'exam') {
        return isExamPaperStarted(status) || isExamPaperFinalized(status) || examAttemptsUsed(status) > 0;
    }
    const startedAt = asExamPaperDate(status.startAt);
    if (startedAt !== null) return true;
    return Array.isArray(status.journal) && status.journal.length > 0;
}

function parseRosterPage(value: unknown, fallback: number, max: number, field: string): number {
    if (value === undefined || value === null || value === '') return fallback;
    const parsed = typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value.trim())
            ? Number(value.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
        throw new ValidationError(field, null, localizedErrorText`分页参数无效。`);
    }
    return parsed;
}

function compareExamRosterItems(left: TeachExamRosterItem, right: TeachExamRosterItem): number {
    if (left.studentId !== right.studentId) {
        if (left.studentId === '') return 1;
        if (right.studentId === '') return -1;
        return left.studentId < right.studentId ? -1 : 1;
    }
    return left.uid - right.uid;
}

async function loadContestRoundsDefault(domainId: string, tid: ObjectId): Promise<import('../model/set-round').RoundDoc[]> {
    const db = (require('../service/db') as { default: import('../service/db').MongoService }).default;
    let cursor = db.collection<import('../model/set-round').RoundDoc>('contest.rounds').find({ domainId, tid }) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') cursor = cursor.project({ ...EXAM_ROSTER_ROUND_PROJECTION });
    return cursor.toArray() as Promise<import('../model/set-round').RoundDoc[]>;
}

async function loadLegacyRosterStatusRows(domainId: string, tid: ObjectId, isExam: boolean): Promise<Map<number, Record<string, unknown>>> {
    let cursor = document.getMultiStatus(domainId, document.TYPE_CONTEST, { docId: tid, uid: { $gt: 1 } }) as unknown as StatusCursorLike;
    if (typeof cursor.project === 'function') {
        cursor = cursor.project(
            isExam ? { ...EXAM_ROSTER_STATUS_PROJECTION_NO_JOURNAL } : { ...EXAM_ROSTER_STATUS_PROJECTION_PROGRESS },
        );
    }
    const rows: unknown = await cursor.toArray();
    if (!Array.isArray(rows)) invalidParticipants();
    const map = new Map<number, Record<string, unknown>>();
    for (const row of rows) {
        if (!isRecord(row)) invalidParticipants();
        const uid = readUid(row);
        if (uid <= 1) continue;
        map.set(uid, row);
    }
    return map;
}

/**
 * Q24 / Q26 / Q27 / Q28: Read-only minimal exam roster for 「学生与权限 -> 考生名单」.
 * Strictly trimmed to Q24 fields (never leaks scores, per-problem stats, code, rapid-pass, or editable config).
 * Never mutates or backfills historical seat plans or missing entry timestamps on read.
 */
export async function loadTeachExamRoster(
    domainId: string,
    actor: TeachActor,
    type: unknown,
    id: ObjectId,
    query: TeachExamRosterQuery = {},
    deps: TeachExamRosterDeps = {},
): Promise<TeachExamRosterPayload> {
    if (!(id instanceof ObjectId)) teachMissing();
    const parsed = teachRouteType(type);
    if (parsed === 'practice') {
        throw new ValidationError('type', null, localizedErrorText`练习不包含本场考生名单。`);
    }
    const { doc, access } = await assertTeachView(domainId, actor, parsed, id);
    const hasProblemQuery = hasNonEmptyQueryValue(query.pid) || hasNonEmptyQueryValue(query.problemStatus);
    if (hasProblemQuery) {
        if (!access.canViewGrades || !access.canViewRoster) {
            throw localizeError(
                new PermissionError(),
                '按题查看学生名单需要同时具备本场成绩和花名册查看权限。',
            );
        }
    } else if (!access.canManageExamAnswers && !access.canViewRoster) {
        throw localizeError(new PermissionError(), '你没有查看本场考生名单的权限。');
    }

    const stageFilter = typeof query.stage === 'string' && query.stage.trim() ? query.stage.trim() : 'all';
    if (!VALID_STAGE_FILTERS.has(stageFilter)) {
        throw new ValidationError('stage', null, localizedErrorText`作答状态筛选参数无效。`);
    }
    const pausedFilter = typeof query.paused === 'string' && query.paused.trim() ? query.paused.trim() : 'all';
    if (!VALID_PAUSED_FILTERS.has(pausedFilter)) {
        throw new ValidationError('paused', null, localizedErrorText`暂停状态筛选参数无效。`);
    }
    const groupFilter = typeof query.groupId === 'string' ? query.groupId.trim() : '';
    const keyword = typeof query.q === 'string' ? query.q.trim().toLowerCase() : '';
    const page = parseRosterPage(query.page, 1, 10_000, 'page');
    const pageSize = parseRosterPage(query.pageSize, 50, 200, 'pageSize');

    const tdoc = doc as Tdoc;
    const participationMode = getParticipationMode(tdoc);
    const problemFilter = hasProblemQuery ? parseProblemFilterQuery(query, tdoc) : null;
    const now = deps.now ?? new Date();
    const config = storedSetConfigOrNull(tdoc);
    const contestEndAt = contestFormalEndOrNull(tdoc);

    const resolveSeatRoster = deps.resolvePublishedSeatRoster
        ?? ((d, cid) => {
            const resolver = require('../model/exam-roster-resolver') as typeof import('../model/exam-roster-resolver');
            return resolver.resolvePublishedExamSeatRosterForContest(d, cid);
        });
    const listControls = deps.listParticipantControls
        ?? ((d, tid) => {
            const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
            return examControl.listParticipantControls(d, tid);
        });
    const listRounds = deps.listRounds ?? loadContestRoundsDefault;

    if (problemFilter && participationMode === 'team') {
        const workbench = require('./teach-workbench') as typeof import('./teach-workbench');
        const listTeamStatuses = deps.listTeamStatusRows ?? loadTeamStatusRowsDefault;
        const listTeams = deps.listContestTeams ?? loadContestTeamsDefault;
        const [teamStatusRows, teamDocs, roundDocs] = await Promise.all([
            listTeamStatuses(domainId, id, config !== null),
            listTeams(domainId, id),
            config ? listRounds(domainId, id) : Promise.resolve([]),
        ]);

        let detailUnavailable: TeachExamRosterDetailUnavailable | null = null;
        const factsByTeamId = new Map<string, import('./teach-workbench').AttemptFacts>();
        for (const row of teamStatusRows) {
            try {
                const rawTeamId = row.teamId;
                const teamIdHex = rawTeamId instanceof ObjectId
                    ? rawTeamId.toHexString()
                    : typeof rawTeamId === 'string' && rawTeamId.trim()
                        ? rawTeamId.trim()
                        : null;
                if (!teamIdHex) {
                    throw new ValidationError('teamId', null, localizedErrorText`队伍记录缺少队伍标识。`);
                }
                const attempt = workbench.extractTeamAttemptFacts(row, {
                    configured: config !== null,
                    targetPids: problemFilter.targetPids,
                });
                const existing = factsByTeamId.get(teamIdHex);
                if (existing) {
                    if (attempt.submitted) existing.submitted = true;
                    for (const pid of attempt.attempted) existing.attempted.add(pid);
                    for (const pid of attempt.accepted) existing.accepted.add(pid);
                } else {
                    factsByTeamId.set(teamIdHex, attempt);
                }
            } catch (error) {
                if (!(error instanceof ValidationError)) throw error;
                detailUnavailable ??= { code: 'invalid_status', message: formatStatusValidationReason(error) };
            }
        }
        if (!detailUnavailable && config && hasIncompleteLegacyRounds(roundDocs)) {
            detailUnavailable = { code: 'incomplete_legacy_history', message: INCOMPLETE_LEGACY_MESSAGE };
        }

        const teamUnits: import('./teach-workbench').ProblemParticipantUnit[] = [];
        for (const [teamIdHex, facts] of factsByTeamId.entries()) {
            teamUnits.push({ kind: 'team', teamId: teamIdHex, facts });
        }
        const bucket = workbench.problemParticipantsFor([problemFilter.pid], teamUnits).get(problemFilter.pid);
        const acceptedTeamIds = new Set(
            (bucket?.accepted ?? []).map((unit) => (unit.kind === 'team' ? unit.teamId : '')).filter(Boolean),
        );
        const attemptedTeamIds = new Set(
            (bucket?.attempted ?? []).map((unit) => (unit.kind === 'team' ? unit.teamId : '')).filter(Boolean),
        );

        const teamById = new Map<string, (typeof teamDocs)[number]>();
        for (const team of teamDocs) {
            const hex = team.teamId instanceof ObjectId ? team.teamId.toHexString() : String(team.teamId);
            teamById.set(hex, team);
        }

        const memberUidSet = new Set<number>();
        for (const teamIdHex of attemptedTeamIds) {
            const team = teamById.get(teamIdHex);
            if (!team) continue;
            for (const uid of team.memberUids) {
                if (Number.isSafeInteger(uid) && uid > 0) memberUidSet.add(uid);
            }
        }
        const memberUids = [...memberUidSet];
        const directory = studentDirectory();
        const [unames, students, listedGroups] = await Promise.all([
            memberUids.length ? loadUnames(domainId, memberUids) : Promise.resolve(new Map<number, string>()),
            memberUids.length ? directory.findStudentsByUserIds(domainId, memberUids) : Promise.resolve({} as Record<string, StudentDirectoryStudent>),
            memberUids.length ? directory.listUserGroups(domainId) : Promise.resolve([] as StudentDirectoryGroup[]),
        ]);
        const activeGroups = activeGroupNames(listedGroups);

        const allAttemptedTeams: TeachExamRosterTeamItem[] = [...attemptedTeamIds].map((teamIdHex) => {
            const docRow = teamById.get(teamIdHex);
            const rawMemberUids = docRow ? docRow.memberUids.filter((uid) => Number.isSafeInteger(uid) && uid > 0) : [];
            const teamGroupIds = new Set<string>();
            const members: TeachExamRosterTeamMember[] = rawMemberUids.map((uid) => {
                const identity = readStudent(students[String(uid)], activeGroups);
                for (const gid of identity.groupIds) teamGroupIds.add(gid);
                return {
                    uid,
                    uname: unames.get(uid) ?? `uid:${uid}`,
                    studentId: identity.studentId,
                    realName: identity.realName,
                    isCaptain: docRow ? docRow.captainUid === uid : false,
                };
            });
            return {
                teamId: teamIdHex,
                name: docRow?.name || `未找到队伍（${teamIdHex.slice(-6)}）`,
                active: docRow?.active === true,
                inExpectedRoster: docRow?.active === true,
                memberCount: members.length,
                members,
                groupIds: [...teamGroupIds],
                problemOutcome: acceptedTeamIds.has(teamIdHex) ? 'accepted' : 'attempted',
            };
        });
        allAttemptedTeams.sort(compareTeamItems);

        const referencedGroups = new Map<string, string>();
        for (const team of allAttemptedTeams) {
            for (const gid of team.groupIds) {
                const name = activeGroups.get(gid);
                if (name !== undefined) referencedGroups.set(gid, name);
            }
        }
        const groups = [...referencedGroups.entries()].map(([gid, name]) => ({ id: gid, name })).sort(compareGroups);

        const scopedAttempted = groupFilter
            ? allAttemptedTeams.filter((team) => team.groupIds.includes(groupFilter))
            : allAttemptedTeams;
        const scopedAccepted = scopedAttempted.filter((team) => team.problemOutcome === 'accepted');
        const scopedByOutcome = problemFilter.outcome === 'accepted' ? scopedAccepted : scopedAttempted;

        const invalidData = detailUnavailable?.code === 'invalid_status';
        const filteredTeams = invalidData ? [] : scopedByOutcome.filter((team) => {
            if (!keyword) return true;
            const fields = [
                team.name,
                team.teamId,
                ...team.members.flatMap((member) => [String(member.uid), member.uname, member.realName, member.studentId]),
            ];
            return fields.some((field) => field.toLowerCase().includes(keyword));
        });

        const filteredCount = filteredTeams.length;
        const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
        const safePage = Math.min(page, totalPages);
        const start = (safePage - 1) * pageSize;
        const pagedTeams = filteredTeams.slice(start, start + pageSize);

        logger.info(
            'teach exam problem roster domain=%s container=%s actor=%d mode=team pid=%d outcome=%s matched=%d filtered=%d page=%d',
            domainId,
            id.toHexString(),
            actor._id,
            problemFilter.pid,
            problemFilter.outcome,
            scopedByOutcome.length,
            filteredCount,
            safePage,
        );

        return {
            participationMode: 'team',
            rosterSource: 'entered_only',
            seatPlanMeta: null,
            warning: null,
            warningMessage: null,
            serverNow: now.toISOString(),
            contestEndAt: contestEndAt ? contestEndAt.toISOString() : null,
            totalCount: scopedByOutcome.length,
            enteredCount: scopedByOutcome.length,
            pausedCount: 0,
            filteredCount,
            page: safePage,
            pageSize,
            totalPages,
            groups,
            canManageExamAnswers: access.canManageExamAnswers && contestSupportsExamAnswerControl({ ...tdoc, participationMode }),
            canEditContent: access.canEditContent,
            problemSummary: {
                pid: problemFilter.pid,
                outcome: problemFilter.outcome,
                acceptedCount: invalidData ? 0 : scopedAccepted.length,
                attemptedCount: invalidData ? 0 : scopedAttempted.length,
                totalAcceptedCount: invalidData ? 0 : acceptedTeamIds.size,
                totalAttemptedCount: invalidData ? 0 : attemptedTeamIds.size,
                matchedCount: invalidData ? 0 : scopedByOutcome.length,
                detailUnavailable,
            },
            items: [],
            teamItems: pagedTeams,
        };
    }

    const listProblemStatuses = deps.listContestStatusRows ?? loadProblemFilterStatusRowsDefault;
    const reuseProblemStatusForLegacy = !config && Boolean(problemFilter) && !deps.listContestStatusRows;
    const [seatRoster, controls, roundDocs, loadedLegacyStatuses, problemStatusRows] = await Promise.all([
        resolveSeatRoster(domainId, id),
        listControls(domainId, id),
        config ? listRounds(domainId, id) : Promise.resolve([]),
        config || reuseProblemStatusForLegacy
            ? Promise.resolve(new Map<number, Record<string, unknown>>())
            : loadLegacyRosterStatusRows(domainId, id, tdoc.rule === 'exam'),
        problemFilter ? listProblemStatuses(domainId, id, config !== null) : Promise.resolve([] as Record<string, unknown>[]),
    ]);
    const legacyStatuses = loadedLegacyStatuses;
    if (reuseProblemStatusForLegacy) {
        for (const row of problemStatusRows) {
            if (!isRecord(row)) continue;
            if (typeof row.uid !== 'number' || !Number.isSafeInteger(row.uid) || row.uid <= 1) continue;
            legacyStatuses.set(row.uid, row);
        }
    }

    let problemDetailUnavailable: TeachExamRosterDetailUnavailable | null = null;
    const matchedAcceptedUids = new Set<number>();
    const matchedAttemptedUids = new Set<number>();

    if (problemFilter) {
        const workbench = require('./teach-workbench') as typeof import('./teach-workbench');
        const factsByUid = new Map<number, import('./teach-workbench').AttemptFacts>();
        let hasUnattributedLegacy = false;
        const examJournal = tdoc.rule === 'exam';
        for (const row of problemStatusRows) {
            try {
                if (row.uid === 0) continue;
                const uid = readUid(row);
                if (uid <= 0) continue;
                const attempt = workbench.extractContestAttemptFacts(row, {
                    configured: config !== null,
                    examJournal,
                    targetPids: problemFilter.targetPids,
                });
                if (attempt.hasUnattributedLegacy) hasUnattributedLegacy = true;
                const existing = factsByUid.get(uid);
                if (existing) {
                    if (attempt.submitted) existing.submitted = true;
                    for (const pid of attempt.attempted) existing.attempted.add(pid);
                    for (const pid of attempt.accepted) existing.accepted.add(pid);
                } else {
                    factsByUid.set(uid, attempt);
                }
            } catch (error) {
                if (!(error instanceof ValidationError)) throw error;
                problemDetailUnavailable ??= { code: 'invalid_status', message: formatStatusValidationReason(error) };
            }
        }
        if (!problemDetailUnavailable && config && hasIncompleteLegacyRounds(roundDocs)) {
            problemDetailUnavailable = { code: 'incomplete_legacy_history', message: INCOMPLETE_LEGACY_MESSAGE };
        } else if (!problemDetailUnavailable && hasUnattributedLegacy) {
            problemDetailUnavailable = { code: 'legacy_unattributed_submissions', message: UNATTRIBUTED_LEGACY_MESSAGE };
        }

        const userUnits: import('./teach-workbench').ProblemParticipantUnit[] = [];
        for (const [uid, facts] of factsByUid.entries()) {
            userUnits.push({ kind: 'user', uid, facts });
        }
        const bucket = workbench.problemParticipantsFor([problemFilter.pid], userUnits).get(problemFilter.pid);
        for (const unit of bucket?.accepted ?? []) {
            if (unit.kind === 'user') matchedAcceptedUids.add(unit.uid);
        }
        for (const unit of bucket?.attempted ?? []) {
            if (unit.kind === 'user') matchedAttemptedUids.add(unit.uid);
        }
    }

    const groupIds = audienceGroupIds(doc, parsed);
    const expectedUids = new Set<number>();
    const seatByUid = new Map<number, import('../model/exam-roster-resolver').PublishedExamSeatEntry>();
    let rosterSource: TeachExamRosterSource;
    let seatPlanMeta: TeachExamRosterPayload['seatPlanMeta'] = null;
    let warning: string | null = null;
    let warningMessage: string | null = null;

    if (seatRoster.status === 'ambiguous_events') {
        rosterSource = 'ambiguous_seat_plan';
        warning = seatRoster.warning;
        warningMessage = '本场关联了多个未归档的机房考试活动，无法唯一确定已发布排座名单，当前仅展示实际入场考生。';
    } else if (seatRoster.status === 'published') {
        rosterSource = 'seat_plan';
        seatPlanMeta = {
            eventId: seatRoster.eventId,
            eventTitle: seatRoster.eventTitle,
            assignmentRevision: seatRoster.assignmentRevision,
            publicationRevision: seatRoster.publicationRevision,
        };
        if (seatRoster.warnings.length) {
            warning = seatRoster.warnings[0] ?? null;
            warningMessage = '部分机房教室信息暂时不可用，座位将保留原始编号显示。';
        }
        for (const entry of seatRoster.entries) {
            if (!Number.isSafeInteger(entry.uid) || entry.uid <= 1) continue;
            expectedUids.add(entry.uid);
            seatByUid.set(entry.uid, entry);
        }
    } else if (groupIds.length > 0) {
        rosterSource = 'groups';
        const bound = await studentDirectory().findBoundStudentsByGroupIds(domainId, groupIds);
        for (const student of bound) {
            const uid = readBoundUserId(student);
            if (uid <= 1) continue;
            expectedUids.add(uid);
        }
    } else {
        rosterSource = 'entered_only';
    }

    const roundsByUid = new Map<number, import('../model/set-round').RoundDoc[]>();
    for (const round of roundDocs) {
        if (typeof round.participantKey !== 'string' || !round.participantKey.startsWith('u:')) continue;
        const uid = Number(round.participantKey.slice(2));
        if (!Number.isSafeInteger(uid) || uid <= 1) continue;
        const bucket = roundsByUid.get(uid);
        if (bucket) bucket.push(round);
        else roundsByUid.set(uid, [round]);
    }

    const actualEnteredUids = new Set<number>();
    for (const [uid, ctrl] of controls.entries()) {
        if (uid > 1 && ctrl.firstEnteredAt instanceof Date && !Number.isNaN(ctrl.firstEnteredAt.getTime())) {
            actualEnteredUids.add(uid);
        }
    }
    for (const uid of roundsByUid.keys()) {
        actualEnteredUids.add(uid);
    }
    for (const [uid, status] of legacyStatuses.entries()) {
        if (hasLegacyFormalProgress(tdoc, status)) actualEnteredUids.add(uid);
    }

    const allUids = [...new Set<number>([...expectedUids, ...actualEnteredUids, ...matchedAttemptedUids])];
    const directory = studentDirectory();
    const fullGroupVisibility = access.canViewRoster;
    const shouldLoadGroups = fullGroupVisibility ? (allUids.length > 0 || groupIds.length > 0) : groupIds.length > 0;
    const [unames, students, listedGroups] = await Promise.all([
        allUids.length ? loadUnames(domainId, allUids) : Promise.resolve(new Map<number, string>()),
        allUids.length ? directory.findStudentsByUserIds(domainId, allUids) : Promise.resolve({} as Record<string, StudentDirectoryStudent>),
        shouldLoadGroups ? directory.listUserGroups(domainId) : Promise.resolve([] as StudentDirectoryGroup[]),
    ]);
    const activeGroups = activeGroupNames(listedGroups);
    if (!fullGroupVisibility) {
        const allowedAudience = new Set(groupIds.map((gid) => gid.toHexString()));
        for (const gid of [...activeGroups.keys()]) {
            if (!allowedAudience.has(gid)) activeGroups.delete(gid);
        }
    }

    const { computeEffectiveNetworkWait } = require('../model/exam-control') as typeof import('../model/exam-control');
    const allItems: TeachExamRosterItem[] = allUids.map((uid) => {
        const ctrl = controls.get(uid) ?? defaultRosterControl();
        const seatEntry = seatByUid.get(uid) ?? null;
        const identity = readStudent(students[String(uid)], activeGroups);
        const studentId = identity.studentId || seatEntry?.studentId || '';
        const realName = identity.realName || seatEntry?.realName || '';
        const uname = unames.get(uid) ?? `uid:${uid}`;

        let roundNo: number | null = null;
        let roundState: 'open' | 'closed' | null = null;
        let closeReason: RoundCloseReason | null = null;
        let startedAt: Date | null = null;
        let baseDeadline: Date | null = null;
        let effectiveDeadline: Date | null = null;
        let supplementCount = 0;
        let entryStage: StudentEntryStage;
        let entered: boolean;

        if (config) {
            const rounds = roundsByUid.get(uid) ?? [];
            const latest = findLatestOpenedRound(rounds);
            if (latest) {
                roundNo = latest.roundNo;
                startedAt = latest.startedAt instanceof Date ? latest.startedAt : null;
                baseDeadline = latest.baseDeadlineAt instanceof Date
                    ? new Date(latest.baseDeadlineAt.getTime())
                    : (contestEndAt && startedAt ? roundPersonalEnd(config.settings, contestEndAt, startedAt) : null);
                effectiveDeadline = baseDeadline
                    ? effectiveRoundDeadline(baseDeadline, latest.effectiveDeadlineAt)
                    : (latest.effectiveDeadlineAt instanceof Date ? new Date(latest.effectiveDeadlineAt.getTime()) : null);
                roundState = latest.state === 'open' && effectiveDeadline && now.getTime() >= effectiveDeadline.getTime()
                    ? 'closed'
                    : latest.state;
                closeReason = roundState === 'closed'
                    ? (latest.state === 'open' ? 'timeout' : resolveRoundCloseReason(latest.closeReason))
                    : null;
                const hasSupplement = roundState === 'closed'
                    && !latest.legacy?.scoreLocked
                    && Boolean(latest.supplementPids?.length)
                    && closeReason === 'student_hand_in'
                    && effectiveDeadline !== null
                    && now.getTime() < effectiveDeadline.getTime();
                if (roundState === 'open' && (!effectiveDeadline || now.getTime() < effectiveDeadline.getTime())) {
                    entryStage = 'answering';
                } else if (hasSupplement) {
                    entryStage = 'supplement_answering';
                    supplementCount = latest.supplementPids!.length;
                } else {
                    entryStage = 'finished';
                }
            } else {
                entryStage = ctrl.firstEnteredAt ? 'entered_not_started' : 'not_entered';
            }
            entered = ctrl.firstEnteredAt !== null || latest !== null;
        } else {
            const status = legacyStatuses.get(uid) ?? null;
            if (tdoc.rule === 'exam') {
                const started = isExamPaperStarted(status);
                const finalized = isExamPaperFinalized(status);
                const formalDoc = contestEndAt ? { ...tdoc, endAt: contestEndAt } : tdoc;
                if (started && status) {
                    startedAt = asExamPaperDate(status.startAt);
                    baseDeadline = contestEndAt ? examPaperBasePersonalEnd(formalDoc, status) : null;
                    effectiveDeadline = contestEndAt ? examPaperPersonalEnd(formalDoc, status) : null;
                    const used = examAttemptsUsed(status);
                    roundNo = finalized ? Math.max(1, used) : used + 1;
                    if (finalized) {
                        roundState = 'closed';
                        closeReason = examPaperCloseReason(status);
                    } else if (effectiveDeadline && now.getTime() >= effectiveDeadline.getTime()) {
                        roundState = 'closed';
                        closeReason = 'timeout';
                    } else {
                        roundState = 'open';
                        closeReason = null;
                    }
                    entryStage = roundState === 'open' ? 'answering' : 'finished';
                } else {
                    entryStage = ctrl.firstEnteredAt ? 'entered_not_started' : 'not_entered';
                }
                entered = ctrl.firstEnteredAt !== null || hasLegacyFormalProgress(tdoc, status);
            } else {
                const statusStart = asExamPaperDate(status?.startAt);
                const progressed = hasLegacyFormalProgress(tdoc, status);
                if (progressed) {
                    roundNo = 1;
                    startedAt = statusStart;
                    const durationHours = typeof tdoc.duration === 'number' && Number.isFinite(tdoc.duration) && tdoc.duration > 0
                        ? tdoc.duration
                        : null;
                    if (statusStart && durationHours && contestEndAt) {
                        const personal = new Date(statusStart.getTime() + durationHours * 3_600_000);
                        baseDeadline = personal.getTime() < contestEndAt.getTime() ? personal : contestEndAt;
                    } else {
                        baseDeadline = contestEndAt;
                    }
                    effectiveDeadline = baseDeadline;
                    if (effectiveDeadline && now.getTime() >= effectiveDeadline.getTime()) {
                        roundState = 'closed';
                        closeReason = 'timeout';
                        entryStage = 'finished';
                    } else {
                        roundState = 'open';
                        closeReason = null;
                        entryStage = 'answering';
                    }
                } else {
                    entryStage = ctrl.firstEnteredAt ? 'entered_not_started' : 'not_entered';
                }
                entered = ctrl.firstEnteredAt !== null || progressed;
            }
        }

        const stage = deriveRosterStage(entryStage, closeReason);
        const effectiveWait = computeEffectiveNetworkWait(ctrl, effectiveDeadline, now);
        return {
            uid,
            uname,
            studentId,
            realName,
            groupIds: identity.groupIds,
            inExpectedRoster: expectedUids.has(uid),
            seat: seatEntry
                ? {
                    classroomId: seatEntry.classroomId,
                    classroomName: seatEntry.classroomName,
                    sourceSeatId: seatEntry.sourceSeatId,
                    seatLabel: seatEntry.seatLabel,
                }
                : null,
            entered,
            firstEnteredAt: ctrl.firstEnteredAt ? ctrl.firstEnteredAt.toISOString() : null,
            entryStage,
            stage,
            paused: ctrl.paused,
            pausedAt: ctrl.pausedAt ? ctrl.pausedAt.toISOString() : null,
            controlVersion: ctrl.controlVersion,
            networkWait: {
                waiting: effectiveWait.waiting === true,
                reason: effectiveWait.reason ?? 'none',
                obscurePaper: effectiveWait.obscurePaper === true,
                oldEndpointReleasePending: effectiveWait.oldEndpointReleasePending === true,
            },
            roundNo,
            roundState,
            closeReason,
            startedAt: startedAt ? startedAt.toISOString() : null,
            baseDeadlineAt: baseDeadline ? baseDeadline.toISOString() : null,
            effectiveDeadlineAt: effectiveDeadline ? effectiveDeadline.toISOString() : null,
            ...(supplementCount > 0 ? { supplementCount } : {}),
            ...(problemFilter && matchedAttemptedUids.has(uid)
                ? { problemOutcome: matchedAcceptedUids.has(uid) ? 'accepted' as const : 'attempted' as const }
                : {}),
        };
    });

    allItems.sort(compareExamRosterItems);

    const totalCount = allItems.length;
    const enteredCount = allItems.filter((item) => item.entered).length;
    const pausedCount = allItems.filter((item) => item.paused).length;

    const referencedGroups = new Map<string, string>();
    for (const gid of groupIds) {
        const hex = gid.toHexString();
        const name = activeGroups.get(hex);
        if (name !== undefined) referencedGroups.set(hex, name);
    }
    for (const item of allItems) {
        for (const gid of item.groupIds) {
            const name = activeGroups.get(gid);
            if (name !== undefined) referencedGroups.set(gid, name);
        }
    }
    const groups = [...referencedGroups.entries()].map(([gid, name]) => ({ id: gid, name })).sort(compareGroups);

    const invalidProblemData = problemDetailUnavailable?.code === 'invalid_status';
    let problemSummary: TeachExamRosterProblemSummary | null = null;
    if (problemFilter) {
        const attemptedInScope = invalidProblemData
            ? []
            : allItems.filter((item) => matchedAttemptedUids.has(item.uid) && (!groupFilter || item.groupIds.includes(groupFilter)));
        const acceptedInScope = attemptedInScope.filter((item) => matchedAcceptedUids.has(item.uid));
        problemSummary = {
            pid: problemFilter.pid,
            outcome: problemFilter.outcome,
            acceptedCount: acceptedInScope.length,
            attemptedCount: attemptedInScope.length,
            totalAcceptedCount: invalidProblemData ? 0 : matchedAcceptedUids.size,
            totalAttemptedCount: invalidProblemData ? 0 : matchedAttemptedUids.size,
            matchedCount: problemFilter.outcome === 'accepted' ? acceptedInScope.length : attemptedInScope.length,
            detailUnavailable: problemDetailUnavailable,
        };
    }

    const filtered = invalidProblemData ? [] : allItems.filter((item) => {
        if (problemFilter) {
            if (problemFilter.outcome === 'accepted') {
                if (!matchedAcceptedUids.has(item.uid)) return false;
            } else if (!matchedAttemptedUids.has(item.uid)) {
                return false;
            }
        }
        if (groupFilter && !item.groupIds.includes(groupFilter)) return false;
        if (stageFilter !== 'all') {
            if (stageFilter === 'finished') {
                if (item.entryStage !== 'finished') return false;
            } else if (item.stage !== stageFilter) {
                return false;
            }
        }
        if (pausedFilter === 'paused' && !item.paused) return false;
        if (pausedFilter === 'active' && item.paused) return false;
        if (keyword) {
            const haystacks = [
                String(item.uid),
                item.uname,
                item.realName,
                item.studentId,
                item.seat?.classroomName ?? '',
                item.seat?.seatLabel ?? '',
                item.seat?.sourceSeatId ?? '',
            ];
            if (!haystacks.some((field) => field.toLowerCase().includes(keyword))) return false;
        }
        return true;
    });

    const filteredCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    const items = filtered.slice(start, start + pageSize);

    logger.info(
        'teach exam roster domain=%s container=%s actor=%d source=%s pid=%s outcome=%s total=%d entered=%d paused=%d filtered=%d page=%d',
        domainId,
        id.toHexString(),
        actor._id,
        rosterSource,
        problemFilter ? String(problemFilter.pid) : 'none',
        problemFilter ? problemFilter.outcome : 'none',
        totalCount,
        enteredCount,
        pausedCount,
        filteredCount,
        safePage,
    );

    return {
        participationMode,
        rosterSource,
        seatPlanMeta,
        warning,
        warningMessage,
        serverNow: now.toISOString(),
        contestEndAt: contestEndAt ? contestEndAt.toISOString() : null,
        totalCount,
        enteredCount,
        pausedCount,
        filteredCount,
        page: safePage,
        pageSize,
        totalPages,
        groups,
        canManageExamAnswers: access.canManageExamAnswers && contestSupportsExamAnswerControl({ ...tdoc, participationMode }),
        canEditContent: access.canEditContent,
        problemSummary,
        items,
        teamItems: [],
    };
}
