import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { studentDirectory } from '../service/student-directory';
import { sumBy } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { activePaperPids, buildDraftFields, formalSetEnd, lateCoefficient, readStoredSetConfig, roundEffectiveEnd, type SetProblemFact, type SetPurpose, type SetSettings } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { Counter, formatSeconds, getAlphabeticId, sleep, Time } from '@hydrooj/utils/lib/utils';
import { Context } from '../context';
import {
    ContestAlreadyAttendedError,
    ContestNotFoundError,
    ContestScoreboardHiddenError,
    ContestTeamConflictError,
    PermissionError,
    ProblemNotFoundError,
    localizedErrorText,
    ValidationError,
} from '../error';
import {
    BaseUserDict,
    ContestPrintDoc,
    ContestRule,
    ContestRules,
    ProblemDict,
    RecordDoc,
    ScoreboardConfig,
    ScoreboardNode,
    ScoreboardRow,
    SubtaskResult,
    Tdoc,
} from '../interface';
import avatar from '../lib/avatar';
import { getPostContestPracticeState } from '../lib/contest-correction';
import { postContestPracticeCells } from '../lib/contest-problem-status';
import { contestScoreboardRankValue, isContestUnofficial } from '../lib/contest-unrank';
import { scoreLegacyAcm } from '../lib/legacy-acm';
import { replayFrozenScores, usesLegacyPaperLock } from '../lib/legacy-frozen-scores';
import {
    hasIndividualPaper, hasLegacyAnswer, legacyOfficialRecordFilter, legacyPersonalRecordScope, legacyStatusAnswerEvidence, resolveLegacyIssuedPids,
} from '../lib/legacy-paper-start';
import { practicePurpose, requirePublishedForStudent, storedSetConfigOrNull } from '../lib/set-publication';
import { projectCurrentSetTdoc } from '../lib/set-problem-access';
import { parseProblemConfigObject } from '../lib/problem-config';
import { judgedProblemIds, loadSetProblemFacts } from '../lib/set-paper-facts';
import { setProblemFact } from '../lib/set-problem-fact';
import { getSetResultVisibility } from '../lib/set-result-visibility';
import { canUseSetCapability, isSetManager } from '../lib/set-permissions';
import type { TeachActor } from '../lib/teach-access';
import { participantKey as setParticipantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { readUnrankRoster, unrankUpdatesForRoster } from '../lib/contest-unrank-roster';
import { effectiveLockoutWindow } from '../lib/contest-lockout';
import {
    contestVisibleByStaffSchoolScope,
    isListVisibleToUser,
    listAccessQuery,
    loadContestListParticipantScope,
    parentSchoolIdsFromUser,
    resolveContestListParticipantScope,
    studentRecordHitsContestScope,
} from '../lib/contest-list-access';
import {
    examJournalEntryFromRecord,
    examJournalFloorFilter,
    examPaperPersonalEnd,
    examStatusAcceptsJournalRid,
    isExamJournalPendingStatus,
    mergeExamJournalEntry,
    rebuildExamJournalFromRecords,
    readExamPaperQuotas,
    resolveExamPaperPids,
    type ExamJournalEntry,
    type ExamJournalRecordFact,
} from '../lib/exam-paper';
import { compareByStatusSort, markStudentDivergence, projectContestStatus, sortContestJournal, supportsLockedRealtime } from '../lib/contest-scoreboard-live';
import { hideSetScoreboardTotals, setScoreboardWithCounts, type SetBoardParticipant, type SetScoreboardInputRow } from '../lib/set-scoreboard';
import { countSetSubmission, type ParticipantProblemCounts, type ProblemCounts } from '../lib/set-scoreboard-stats';
import { compareIoiRankKey, formatIoiBoardTime, ioiBoardRankKey, ioiBoardStanding, ioiProblemCellValue, ioiRankKeysTied } from '../lib/contest-ioi-standing';
import { annotateScoreboardPercentages } from '../lib/scoreboard-score-percentage';
import bus, { parallelAllSettled } from '../service/bus';
import db from '../service/db';
import type { Handler } from '../service/server';
import { Optional } from '../typeutils';
import { PERM, PRIV, STATUS, STATUS_SHORT_TEXTS } from './builtin';
import {
    getParticipationMode,
    isTeamBatchFinalizationPending,
    normalizeParticipationConfig,
    planParticipationModeTransition,
    teamModeClearConfirmation,
    teamScoringFilter,
    usesAcmScoring,
} from './contest-participation';
import type { ContestTeamDoc } from './contest-team';
import { assertVigilMediaChange } from './exam-readiness-store';
import { withContestTeamBoundary, withContestTeamReadBoundary } from './contest-team-gate';
import * as contestTeamStatus from './contest-team-status';
import * as document from './document';
import MessageModel from './message';
import * as oplog from './oplog';
import problem, { ProblemModel } from './problem';
import RecordModel from './record';
import UserModel, { User } from './user';

const logger = new Logger('model/contest');

export enum PrintTaskStatus {
    pending = 'pending',
    printing = 'printing',
    printed = 'printed',
    failed = 'failed',
}

interface AcmJournal {
    rid: ObjectId;
    pid: number;
    score: number;
    status: number;
    time: number;
}
interface AcmDetail extends AcmJournal {
    naccept?: number;
    npending?: number;
    penalty: number;
    real: number;
}

export function isNew(tdoc: Tdoc, days = 1) {
    const readyAt = tdoc.beginAt.getTime();
    return Date.now() < readyAt - days * Time.day;
}

export function isUpcoming(tdoc: Tdoc, days = 7) {
    const now = Date.now();
    const readyAt = tdoc.beginAt.getTime();
    return now > readyAt - days * Time.day && now < readyAt;
}

export function isNotStarted(tdoc: Tdoc) {
    return new Date() < tdoc.beginAt;
}

/** Homework personal limit: the student must start before the clock and the problems open. */
export function homeworkStartRequired(tdoc: Tdoc, tsdoc?: { startAt?: Date | null } | null): boolean {
    const config = storedSetConfigOrNull(tdoc);
    if (config) return false;
    return tdoc.rule === 'homework' && typeof tdoc.duration === 'number' && tdoc.duration > 0 && !tsdoc?.startAt;
}

export function isOngoing(tdoc: Tdoc, tsdoc?: any) {
    const now = new Date();
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (config.publication !== 'published') return false;
        // Personal timing is checked against the canonical round at each write boundary.
        return tdoc.beginAt <= now && now < tdoc.endAt;
    }
    if (tsdoc && homeworkStartRequired(tdoc, tsdoc)) return false;
    if (tdoc.rule === 'exam' && tsdoc) {
        const formalDoc = tdoc.legacyDeadline ? { ...tdoc, endAt: formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt) } : tdoc;
        return tdoc.beginAt <= now && now < examPaperPersonalEnd(formalDoc, tsdoc);
    }
    if (tsdoc && tdoc.duration && tsdoc.startAt <= new Date(Date.now() - Math.floor(tdoc.duration * Time.hour))) return false;
    return tdoc.beginAt <= now && now < tdoc.endAt;
}

export function isDone(tdoc: Tdoc, tsdoc?: any) {
    const now = new Date();
    const config = storedSetConfigOrNull(tdoc);
    if (config) return tdoc.endAt <= now;
    if (tdoc.rule === 'exam' && tsdoc) {
        const formalDoc = tdoc.legacyDeadline ? { ...tdoc, endAt: formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt) } : tdoc;
        return examPaperPersonalEnd(formalDoc, tsdoc) <= now;
    }
    if (tdoc.endAt <= now) return true;
    if (tsdoc && tdoc.duration && tsdoc.startAt <= new Date(Date.now() - Math.floor(tdoc.duration * Time.hour))) return true;
    return false;
}

export function isLocked(tdoc: Tdoc, time = new Date()) {
    if (!tdoc.lockAt) return false;
    return tdoc.lockAt < time && !tdoc.unlocked;
}

export function isExtended(tdoc: Tdoc) {
    const now = Date.now();
    const config = storedSetConfigOrNull(tdoc);
    const onTimeAt = config ? (config.settings.late.enabled ? config.settings.late.onTimeAt : null) : tdoc.penaltySince;
    return !!onTimeAt && onTimeAt.getTime() <= now && now < tdoc.endAt.getTime();
}

// ── Krypton: client-required & Vigil anti-cheat helpers ───────────────────
//
// These are pure-tdoc predicates with no DB I/O — they're safe to call from
// any handler hot path. The scope-hit check (which needs the userbind
// StudentRecord) lives in krypton-vigilguard, not here, because that's the
// plugin boundary.

export function isVigilEnabled(tdoc: Tdoc): boolean {
    return tdoc.vigilEnabled === true;
}

export function isClientRequired(tdoc: Tdoc): boolean {
    return tdoc.entryMode === 'client_required';
}

export function isClientFinished(tsdoc: any): boolean {
    return !!tsdoc?.clientFinishedAt;
}

export async function markClientFinished(
    domainId: string,
    tid: ObjectId,
    uid: number,
    payload: {
        reason?: string;
        sessionId?: string;
        machineId?: string;
        studentIdInput?: string;
        realNameInput?: string;
        finishedAt?: Date;
        operationId?: string;
    } = {},
) {
    const finishedAt = payload.finishedAt || new Date();
    return await setStatus(domainId, tid, uid, {
        clientFinishedAt: finishedAt,
        clientFinishedOperationId: payload.operationId ?? '',
        clientFinishedReason: payload.reason || 'student_exit',
        clientFinishedSessionId: payload.sessionId || '',
        clientFinishedMachineId: payload.machineId || '',
        clientFinishedStudentIdInput: payload.studentIdInput || '',
        clientFinishedRealNameInput: payload.realNameInput || '',
    });
}

export async function clearClientFinished(domainId: string, tid: ObjectId, uid: number) {
    return await document.collStatus.findOneAndUpdate(
        { domainId, docType: document.TYPE_CONTEST, docId: tid, uid },
        {
            $unset: {
                clientFinishedAt: '',
                clientFinishedOperationId: '',
                clientFinishedReason: '',
                clientFinishedSessionId: '',
                clientFinishedMachineId: '',
                clientFinishedStudentIdInput: '',
                clientFinishedRealNameInput: '',
            },
        },
        { returnDocument: 'after' },
    );
}

/**
 * The lockout window for a `client_required` contest, expressed as a pair
 * of wall-clock Dates: `[blockStart, blockEnd]`.
 *
 * - `blockStart` = `tdoc.beginAt - clientLoginBlockBeforeMinutes`
 * - `blockEnd`   = `tdoc.endAt   + clientLoginBlockAfterMinutes`
 *
 * Per DESIGN §7.2 the defaults are 60/30 minutes when the fields are
 * unset. Elastic-duration (per-user lockAt) is *not* considered here — we
 * use the global `endAt` so the window is conservative (Q6).
 *
 * Returns `null` when the contest is not client_required (no window).
 */
export { effectiveLockoutWindow } from '../lib/contest-lockout';

/**
 * Is `now` inside the lockout window? Defaults `now` to `new Date()`.
 */
export function isInLockoutWindow(tdoc: Tdoc, now: Date = new Date()): boolean {
    const w = effectiveLockoutWindow(tdoc);
    if (!w) return false;
    return w.blockStart <= now && now < w.blockEnd;
}

/**
 * Does this contest restrict participants by Krypton school / group scope?
 * Returns true iff `participantScopeMode` is set and not `'none'`.
 *
 * The actual scope-hit check (lookup the user's StudentRecord, compare
 * schoolId/groupIds against the contest's lists) lives in
 * `krypton-vigilguard` to avoid a hydrooj→plugin reverse dependency.
 */
export function hasParticipantScope(tdoc: Tdoc): boolean {
    return tdoc.participantScopeMode === 'schools' || tdoc.participantScopeMode === 'groups';
}

export interface ContestEditOptions {
    actor?: User;
    confirmedPaperCorrection?: boolean;
    confirmedMidExamAppend?: boolean;
    expectedParticipationRevision?: number;
    teamModeClearConfirmation?: string;
    now?: Date;
    unset?: {
        exclusive?: true | '' | 1;
        legacyDeadline?: true | '' | 1;
        setPoints?: true;
        setTargetScore?: true;
        examPaperQuotas?: true | '' | 1;
        examPassScore?: true | '' | 1;
        examAttemptLimit?: true | '' | 1;
        examShowVerdict?: true | '' | 1;
        homeworkShowObjectiveVerdict?: true | '' | 1;
        unrankRosterEnabled?: true | '' | 1;
        unrankRosterUids?: true | '' | 1;
    };
}

export {
    getParticipationMode,
    isTeamBatchFinalizationPending,
    normalizeParticipationConfig,
    planParticipationModeTransition,
    teamModeClearConfirmation,
    usesAcmScoring,
} from './contest-participation';

export interface TeamSubmissionCapability {
    mode: 'individual' | 'team';
    contestId: ObjectId;
    teamId?: ObjectId;
    captainUid?: number;
    memberUids?: number[];
    vigilSessionCheck: 'not_applicable' | 'verified';
}

export async function resolveTeamSubmissionCapability(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: { vigilSessionKey?: string } = {},
): Promise<TeamSubmissionCapability> {
    if (!(tid instanceof ObjectId) || !Number.isSafeInteger(uid) || uid <= 0) throw new ValidationError('contestTeamId');
    const tdoc = await get(domainId, tid);
    if (getParticipationMode(tdoc) !== 'team') {
        return { mode: 'individual', contestId: tid, vigilSessionCheck: 'not_applicable' };
    }
    if (tdoc.plannedTeamBatchId && !tdoc.teamBatchId) throw new ContestTeamConflictError('team_batch_not_finalized');
    let team: ContestTeamDoc | null = null;
    try {
        if (!usesAcmScoring(tdoc)) throw new ValidationError('participationMode');
        const [tsdoc, currentTeam] = await Promise.all([
            getStatus(domainId, tid, uid),
            withContestTeamReadBoundary(domainId, tid, () => collTeam.findOne({ domainId, contestId: tid, memberUids: uid, active: true })),
        ]);
        team = currentTeam;
        if (!tsdoc?.attend) throw new ContestTeamConflictError('not_attended');
        if (!team) throw new ContestTeamConflictError('active_team_required');
        if (team.captainUid !== uid) throw new ContestTeamConflictError('captain_required');
        const eligibility = global.Hydro?.model?.contestTeam?.assertContestTeamEligibility;
        if (typeof eligibility !== 'function') throw new Error('Contest team eligibility service is unavailable.');
        await eligibility(domainId, tdoc, uid);
        const assertVigilSession = (global as any).Hydro?.model?.vigilguard?.assertActiveTeamSubmissionSession;
        if (typeof assertVigilSession !== 'function') throw new Error('Vigil team-session authorization service is unavailable.');
        if (!options.vigilSessionKey) throw new ContestTeamConflictError('active_vigil_captain_session_required');
        await assertVigilSession(options.vigilSessionKey, domainId, tid, uid, team.teamId);
        return {
            mode: 'team',
            contestId: tid,
            teamId: team.teamId,
            captainUid: team.captainUid,
            memberUids: [...team.memberUids],
            vigilSessionCheck: 'verified',
        };
    } catch (error: any) {
        logger.warn(
            'Team submission authorization denied domain=%s contest=%s team=%s actor=%d operation=record.create result=rejected reason=%s',
            domainId,
            tid,
            team?.teamId || '-',
            uid,
            error?.message || error?.name || 'unknown',
        );
        throw error;
    }
}

export function buildContestRule<T>(def: Optional<ContestRule<T>, 'applyProjection'>): ContestRule<T>;
export function buildContestRule<T>(def: Partial<ContestRule<T>>, baseRule: ContestRule<T>): ContestRule<T>;
export function buildContestRule<T>(def: Partial<ContestRule<T>>, baseRule: ContestRule<T> = {} as any) {
    const base = baseRule._originalRule || { applyProjection: (_, rdoc) => rdoc };
    const funcs = ['scoreboard', 'scoreboardRow', 'scoreboardHeader', 'stat', 'applyProjection'];
    const f = {};
    const rule = { ...baseRule, ...def };
    for (const key of funcs) {
        f[key] = def[key] || base[key];
        rule[key] = f[key].bind(rule);
    }
    rule._originalRule = f;
    return rule;
}

const acm = buildContestRule({
    TEXT: 'XCPC',
    check: () => {},
    statusSort: { accept: -1, time: 1 },
    submitAfterAccept: false,
    showScoreboard: (tdoc, now) => now > tdoc.beginAt && (!tdoc.keepScoreboardHidden || now <= tdoc.endAt),
    showSelfRecord: () => true,
    showRecord: (tdoc, now) => now > tdoc.endAt && !isLocked(tdoc) && !tdoc.keepScoreboardHidden,
    stat(tdoc, journal: AcmJournal[]) {
        return scoreLegacyAcm(tdoc, journal, isLocked(tdoc) ? tdoc.lockAt : null, this.submitAfterAccept);
    },
    async scoreboardHeader(config, _, tdoc, pdict) {
        const columns: ScoreboardRow = [
            { type: 'rank', value: '#' },
            { type: 'user', value: _('User') },
        ];
        if (config.isExport && config.showDisplayName) {
            columns.push({ type: 'email', value: _('Email') });
            columns.push({ type: 'string', value: _('School') });
            columns.push({ type: 'string', value: _('Name') });
            columns.push({ type: 'string', value: _('Student ID') });
        }
        columns.push({ type: 'solved', value: `${_('Solved')}\n${_('Total Time')}` });
        for (let i = 1; i <= tdoc.pids.length; i++) {
            const pid = tdoc.pids[i - 1];
            pdict[pid].nAccept = pdict[pid].nSubmit = 0;
            if (config.isExport) {
                columns.push(
                    {
                        type: 'string',
                        value: '#{0} {1}'.format(i, pdict[pid].title),
                    },
                    {
                        type: 'time',
                        value: '#{0} {1}'.format(i, _('Penalty (Minutes)')),
                    },
                );
            } else {
                columns.push({
                    type: 'problem',
                    value: getAlphabeticId(i - 1),
                    raw: pid,
                });
            }
        }
        return columns;
    },
    async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta) {
        const row: ScoreboardRow = [
            { type: 'rank', value: contestScoreboardRankValue(rank) },
            { type: 'user', value: udoc.uname, raw: tsdoc.uid },
        ];
        if (config.isExport && config.showDisplayName) {
            row.push({ type: 'email', value: udoc.mail });
            row.push({ type: 'string', value: udoc.school || '' });
            row.push({ type: 'string', value: udoc.displayName || '' });
            row.push({ type: 'string', value: udoc.studentId || '' });
        }
        row.push({
            type: 'time',
            value: `${tsdoc.accept || 0}\n${formatSeconds(tsdoc.time || 0.0, false)}`,
            hover: formatSeconds(tsdoc.time || 0.0),
        });
        const { problemStats } = legacyAcmHistory(tdoc, tsdoc, udoc.uname, { lockAt: config.lockAt });
        const tsddict = (config.lockAt ? tsdoc.display : tsdoc.detail) || {};
        for (const pid of tdoc.pids) {
            const total: Partial<ProblemCounts> = pdict[pid];
            const counts = problemStats.get(pid);
            if (counts === 'incomplete') {
                delete total.nAccept;
                delete total.nSubmit;
            } else if (typeof counts === 'object' && total.nAccept !== undefined && total.nSubmit !== undefined) {
                total.nAccept += counts.nAccept;
                total.nSubmit += counts.nSubmit;
            }
            const doc = tsddict[pid] || ({} as Partial<AcmDetail>);
            const accept = doc.status === STATUS.STATUS_ACCEPTED;
            const colTime = accept ? formatSeconds(doc.real, false).toString() : '';
            const colPenalty = doc.rid ? Math.ceil(doc.penalty / 60).toString() : '';
            if (config.isExport) {
                row.push({ type: 'string', value: colTime }, { type: 'string', value: colPenalty });
            } else {
                let value = '';
                if (doc.rid) value = `-${doc.naccept}`;
                if (accept) value = `${doc.naccept ? `+${doc.naccept}` : '<span class="icon icon-check"></span>'}\n${colTime}`;
                else if (doc.npending) value += `${value ? ' ' : ''}<span style="color:orange">+${doc.npending}</span>`;
                row.push({
                    type: 'record',
                    score: accept ? 100 : 0,
                    value,
                    hover: accept ? formatSeconds(doc.time) : '',
                    raw: doc.rid,
                    style:
                        accept && contestTeamStatus.matchesFirstAcceptedRid(doc.rid, meta?.first?.[pid])
                            ? 'background-color: rgb(217, 240, 199);'
                            : undefined,
                });
            }
        }
        return row;
    },
    async scoreboard(config, _, tdoc, pdict, cursor) {
        const rankedTsdocs = await db.ranked(cursor, (a, b) => (a.accept || 0) === (b.accept || 0) && (a.time || 0) === (b.time || 0));
        const uids = rankedTsdocs.map(([, tsdoc]) => tsdoc.uid);
        const udict = await UserModel.getListForRender(tdoc.domainId, uids, config.showDisplayName ? ['displayName'] : []);
        // Find first accept
        const first = {};
        const data = (await document.collStatus
            .aggregate([
                {
                    $match: {
                        domainId: tdoc.domainId,
                        docType: document.TYPE_CONTEST,
                        docId: tdoc.docId,
                        accept: { $gte: 1 },
                    },
                },
                { $project: { r: { $objectToArray: '$detail' } } },
                { $unwind: '$r' },
                { $match: { 'r.v.status': STATUS.STATUS_ACCEPTED } },
                { $group: { _id: '$r.v.pid', first: { $min: '$r.v.rid' } } },
            ])
            .toArray()) as any[];
        for (const t of data) first[t._id] = t.first.getTimestamp().getTime();

        const columns = await this.scoreboardHeader(config, _, tdoc, pdict);
        const rows: ScoreboardRow[] = [
            columns,
            ...(await Promise.all(
                rankedTsdocs.map(([rank, tsdoc]) => this.scoreboardRow(config, _, tdoc, pdict, udict[tsdoc.uid], rank, tsdoc, { first })),
            )),
        ];
        return [rows, udict];
    },
    async ranked(tdoc, cursor) {
        return await db.ranked(cursor, (a, b) => a.accept === b.accept && a.time === b.time);
    },
    applyProjection(tdoc, rdoc) {
        if (isDone(tdoc)) return rdoc;
        delete rdoc.time;
        delete rdoc.memory;
        rdoc.testCases = [];
        rdoc.judgeTexts = [];
        delete rdoc.progress;
        delete rdoc.subtasks;
        delete rdoc.score;
        delete rdoc.judgeMaxScore;
        return rdoc;
    },
});

const oi = buildContestRule({
    TEXT: 'OI',
    check: () => {},
    submitAfterAccept: true,
    statusSort: { score: -1 },
    stat(tdoc, journal) {
        const npending = Counter();
        const detail = {};
        const display = {};
        let score = 0;

        const lockAt = isLocked(tdoc) ? tdoc.lockAt : null;
        for (const j of journal.filter((i) => tdoc.pids.includes(i.pid))) {
            if (j.status === STATUS.STATUS_CANCELED) continue;
            if (lockAt && j.rid.getTimestamp() > lockAt) {
                npending[j.pid]++;
                display[j.pid] ||= {};
                display[j.pid].npending = npending[j.pid];
                continue;
            }
            if (!detail[j.pid] || detail[j.pid].score < j.score || this.submitAfterAccept) {
                const adjustedScore = tdoc.rule === 'exam' && tdoc.legacyDeadline
                    ? j.score * lateCoefficient(tdoc.legacyDeadline, j.setAcceptedAt ?? j.rid.getTimestamp()) : j.score;
                detail[j.pid] = { ...j, score: adjustedScore };
                display[j.pid] = { ...j, score: adjustedScore };
            }
        }
        for (const i in display) {
            score += ((tdoc.score?.[i] || 100) * (display[i].score || 0)) / 100;
        }
        return { score, detail, display };
    },
    showScoreboard: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
    showSelfRecord: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
    showRecord: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
    async scoreboardHeader(config, _, tdoc, pdict) {
        const columns: ScoreboardNode[] = [
            { type: 'rank', value: '#' },
            { type: 'user', value: _('User') },
        ];
        if (config.isExport && config.showDisplayName) {
            columns.push({ type: 'email', value: _('Email') });
            columns.push({ type: 'string', value: _('School') });
            columns.push({ type: 'string', value: _('Name') });
            columns.push({ type: 'string', value: _('Student ID') });
        }
        columns.push({ type: 'total_score', value: _('Total Score') });
        // OI and strict IOI inherit this header. Only the IOI rule adds the tie-break columns.
        if (this.TEXT === 'IOI') {
            columns.push({ type: 'solved', value: _('IOI Passed') });
            columns.push({ type: 'time', value: _('IOI Total Time') });
        }
        for (let i = 1; i <= tdoc.pids.length; i++) {
            const pid = tdoc.pids[i - 1];
            pdict[pid].nAccept = pdict[pid].nSubmit = 0;
            if (config.isExport) {
                columns.push({
                    type: 'string',
                    value: '#{0} {1}'.format(i, pdict[tdoc.pids[i - 1]].title),
                });
            } else {
                columns.push({
                    type: 'problem',
                    value: getAlphabeticId(i - 1),
                    raw: tdoc.pids[i - 1],
                });
            }
        }
        return columns;
    },
    async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta) {
        const row: ScoreboardNode[] = [
            { type: 'rank', value: contestScoreboardRankValue(rank) },
            { type: 'user', value: udoc.uname, raw: tsdoc.uid },
        ];
        const displayScore = (pid: number, score?: number) => {
            if (typeof score !== 'number') return '-';
            return score * ((tdoc.score?.[pid] || 100) / 100);
        };
        if (config.isExport && config.showDisplayName) {
            row.push({ type: 'email', value: udoc.mail });
            row.push({ type: 'string', value: udoc.school || '' });
            row.push({ type: 'string', value: udoc.displayName || '' });
            row.push({ type: 'string', value: udoc.studentId || '' });
        }
        row.push({ type: 'total_score', value: tsdoc.score || 0 });
        const ioiStanding = this.TEXT === 'IOI' ? ioiBoardStanding(tdoc, tsdoc, config) : null;
        if (ioiStanding) {
            row.push({ type: 'solved', value: String(ioiStanding.passed) });
            row.push({ type: 'time', value: formatIoiBoardTime(ioiStanding.seconds), raw: ioiStanding.seconds });
        }
        const accepted = {};
        for (const s of tsdoc.journal || []) {
            if (!pdict[s.pid]) continue;
            if (config.lockAt && s.rid.getTimestamp() > config.lockAt) continue;
            pdict[s.pid].nSubmit++;
            if (s.status === STATUS.STATUS_ACCEPTED && !accepted[s.pid]) {
                pdict[s.pid].nAccept++;
                accepted[s.pid] = true;
            }
        }
        const tsddict = (config.lockAt && isLocked(tdoc, new Date()) ? tsdoc.display : tsdoc.detail) || {};
        const useRelativeTime = !!tdoc.duration;
        for (const pid of tdoc.pids) {
            const practice = meta?.practice?.[pid];
            const node: ScoreboardNode =
                practice
                    ? {
                          type: 'records',
                          value: '',
                          raw: [
                              {
                                  value: displayScore(pid, tsddict[pid]?.score),
                                  raw: tsddict[pid]?.rid || null,
                                  score: tsddict[pid]?.score,
                              },
                              {
                                  value: displayScore(pid, practice.score),
                                  raw: practice.rid,
                                  score: practice.score,
                              },
                          ],
                      }
                    : {
                          type: 'record',
                          value: `${displayScore(pid, tsddict[pid]?.score)}${
                              tsddict[pid]?.npending ? `<span style="color:orange">+${tsddict[pid]?.npending}</span>` : ''
                          }`,
                          raw: tsddict[pid]?.rid || null,
                          score: tsddict[pid]?.score,
                      };
            if (tsddict[pid]?.status === STATUS.STATUS_ACCEPTED) {
                const startAt = (useRelativeTime ? tsdoc.startAt || tdoc.beginAt : tdoc.beginAt).getTime();
                if (tsddict[pid].rid.getTimestamp().getTime() - startAt === meta?.first?.[pid]) {
                    node.style = 'background-color: rgb(217, 240, 199);';
                }
            }
            const problemSeconds = ioiStanding?.problemSeconds.get(pid);
            if (problemSeconds !== undefined) {
                if (node.type === 'records' && Array.isArray(node.raw) && node.raw[0]) {
                    node.raw[0].value = ioiProblemCellValue(node.raw[0].value ?? '', problemSeconds);
                } else {
                    node.value = ioiProblemCellValue(node.value ?? '', problemSeconds);
                }
            }
            row.push(node);
        }
        return row;
    },
    async scoreboard(config, _, tdoc, pdict, cursor) {
        const docs: any[] = Array.isArray(cursor) ? [...cursor] : await cursor.toArray();
        const ioiKeys = this.TEXT === 'IOI' ? new Map(docs.map((tsdoc) => [tsdoc, ioiBoardRankKey(tdoc, tsdoc, config)])) : null;
        const ioiKey = (tsdoc) => {
            const key = ioiKeys?.get(tsdoc);
            if (!key) throw new TypeError('IOI standing key is missing.');
            return key;
        };
        if (ioiKeys) docs.sort((left, right) => compareIoiRankKey(ioiKey(left), ioiKey(right)));
        const rankedTsdocs: Array<[number, any]> = await db.ranked(docs, (left: any, right: any) =>
            ioiKeys ? ioiRankKeysTied(ioiKey(left), ioiKey(right)) : (left.score || 0) === (right.score || 0),
        );
        const uids = rankedTsdocs.map(([, tsdoc]) => tsdoc.uid);
        const udict = await UserModel.getListForRender(tdoc.domainId, uids, config.showDisplayName ? ['displayName'] : []);
        const practiceByUid: Record<number, Record<number, { rid: ObjectId; score: number }>> = {};
        const first = {};
        const useRelativeTime = !!tdoc.duration;
        for (const [, tsdoc] of rankedTsdocs) {
            for (const [pid, detail] of Object.entries(tsdoc.detail || {}) as [string, any][]) {
                if (detail.status !== STATUS.STATUS_ACCEPTED) continue;
                const time = detail.rid.getTimestamp().getTime() - (useRelativeTime ? tsdoc.startAt || tdoc.beginAt : tdoc.beginAt).getTime();
                if (!first[pid] || first[pid] > time) first[pid] = time;
            }
        }

        if (!config.setPracticeColumns && !config.isExport && !config.lockAt && uids.length && tdoc.pids.length
            && getPostContestPracticeState(tdoc, null, new Date(), { afterDeadlineOpen: (config as ScoreboardConfig & { afterDeadlineOpen?: boolean }).afterDeadlineOpen }).open) {
            const cells = await postContestPracticeCells(RecordModel.coll, tdoc.domainId, uids, tdoc.pids, tdoc.endAt);
            for (const { _id: { uid, pid }, rid, score } of cells) {
                practiceByUid[uid] ||= {};
                practiceByUid[uid][pid] = { rid, score };
            }
        }
        const columns = await this.scoreboardHeader(config, _, tdoc, pdict);
        const rows: ScoreboardRow[] = [
            columns,
            ...(await Promise.all(
                rankedTsdocs.map(([rank, tsdoc]) => this.scoreboardRow(config, _, tdoc, pdict, udict[tsdoc.uid], rank, tsdoc, { practice: practiceByUid[tsdoc.uid], first })),
            )),
        ];
        return [rows, udict];
    },
    async ranked(tdoc, cursor) {
        return await db.ranked(cursor, (a, b) => a.score === b.score);
    },
    applyProjection(tdoc, rdoc) {
        if (isDone(tdoc)) return rdoc;
        delete rdoc.status;
        rdoc.compilerTexts = [];
        rdoc.judgeTexts = [];
        delete rdoc.memory;
        delete rdoc.time;
        delete rdoc.score;
        delete rdoc.judgeMaxScore;
        rdoc.testCases = [];
        delete rdoc.subtasks;
        return rdoc;
    },
});

const ioi = buildContestRule(
    {
        TEXT: 'IOI',
        submitAfterAccept: false,

        // IOI keeps its live board during the contest. 「赛后保持榜单隐藏」 hides the board and other
        // people's records once the contest ends; owners and hidden-scoreboard viewers still see them.
        showRecord: (tdoc, now) => now > tdoc.endAt && !isLocked(tdoc) && !tdoc.keepScoreboardHidden,
        showSelfRecord: () => true,
        showScoreboard: (tdoc, now) => now > tdoc.beginAt && (!tdoc.keepScoreboardHidden || now <= tdoc.endAt),
        applyProjection(_, rdoc) {
            return rdoc;
        },
    },
    oi,
);

const strictioi = buildContestRule(
    {
        TEXT: 'IOI(Strict)',
        submitAfterAccept: false,
        showRecord: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
        showSelfRecord: (tdoc) => !tdoc.keepScoreboardHidden || !isDone(tdoc),
        showScoreboard: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
        stat(tdoc, journal) {
            const detail = {};
            let score = 0;
            const subtasks: Record<number, Record<number, SubtaskResult>> = {};
            for (const j of journal.filter((i) => tdoc.pids.includes(i.pid))) {
                if (j.status === STATUS.STATUS_CANCELED) continue;
                subtasks[j.pid] ||= {};
                for (const i in j.subtasks) {
                    if (!subtasks[j.pid][i] || subtasks[j.pid][i].score < j.subtasks[i].score) subtasks[j.pid][i] = j.subtasks[i];
                }
                j.score = sumBy(Object.values(subtasks[j.pid]), 'score');
                j.status = Math.max(...Object.values(subtasks[j.pid]).map((i) => i.status));
                if (!detail[j.pid] || detail[j.pid].score < j.score) detail[j.pid] = { ...j, subtasks: subtasks[j.pid] };
            }
            for (const i in detail) score += ((tdoc.score?.[i] || 100) * (detail[i].score || 0)) / 100;
            return { score, detail };
        },
        async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta) {
            const tsddict = tsdoc.detail || {};
            const row: ScoreboardNode[] = [
                { type: 'rank', value: contestScoreboardRankValue(rank) },
                { type: 'user', value: udoc.uname, raw: tsdoc.uid },
            ];
            if (config.isExport && config.showDisplayName) {
                row.push({ type: 'email', value: udoc.mail });
                row.push({ type: 'string', value: udoc.school || '' });
                row.push({ type: 'string', value: udoc.displayName || '' });
                row.push({ type: 'string', value: udoc.studentId || '' });
            }
            row.push({ type: 'total_score', value: tsdoc.score || 0 });
            const accepted = {};
            for (const s of tsdoc.journal || []) {
                if (!pdict[s.pid]) continue;
                pdict[s.pid].nSubmit++;
                if (s.status === STATUS.STATUS_ACCEPTED && !accepted[s.pid]) {
                    pdict[s.pid].nAccept++;
                    accepted[s.pid] = true;
                }
            }
            for (const pid of tdoc.pids) {
                const practice = meta?.practice?.[pid];
                const n: ScoreboardNode =
                    practice
                        ? {
                              type: 'records',
                              value: '',
                              raw: [
                                  {
                                      value: ((tsddict[pid]?.score || 0) * ((tdoc.score?.[pid] || 100) / 100)).toString() || '',
                                      raw: tsddict[pid]?.rid || null,
                                      score: tsddict[pid]?.score,
                                  },
                                  {
                                      value: (practice.score * ((tdoc.score?.[pid] || 100) / 100)).toString(),
                                      raw: practice.rid,
                                      score: practice.score,
                                  },
                              ],
                          }
                        : {
                              type: 'record',
                              value: ((tsddict[pid]?.score || 0) * ((tdoc.score?.[pid] || 100) / 100)).toString() || '',
                              raw: tsddict[pid]?.rid,
                              score: tsddict[pid]?.score,
                          };
                n.hover = Object.values(tsddict[pid]?.subtasks || {})
                    .map((i: SubtaskResult) => `${STATUS_SHORT_TEXTS[i.status]} ${i.score}`)
                    .join(',');
                if (
                    tsddict[pid]?.status === STATUS.STATUS_ACCEPTED &&
                    tsddict[pid].rid.getTimestamp().getTime() - (tsdoc.startAt || tdoc.beginAt).getTime() === meta?.first?.[pid]
                ) {
                    n.style = 'background-color: rgb(217, 240, 199);';
                }
                row.push(n);
            }
            return row;
        },
    },
    ioi,
);

const ledo = buildContestRule(
    {
        TEXT: 'Ledo',
        check: () => {},
        submitAfterAccept: false,
        showScoreboard: (tdoc, now) => now > tdoc.beginAt && (!tdoc.keepScoreboardHidden || now <= tdoc.endAt),
        showSelfRecord: () => true,
        showRecord: (tdoc, now) => now > tdoc.endAt && !tdoc.keepScoreboardHidden,
        stat(tdoc, journal) {
            const ntry = Counter<number>();
            const detail = {};
            for (const j of journal.filter((i) => tdoc.pids.includes(i.pid))) {
                if (j.status === STATUS.STATUS_CANCELED) continue;
                const vaild = ![STATUS.STATUS_COMPILE_ERROR, STATUS.STATUS_FORMAT_ERROR].includes(j.status);
                if (vaild) ntry[j.pid]++;
                const penaltyScore = vaild ? Math.round(Math.max(0.7, 0.95 ** (ntry[j.pid] - 1)) * j.score) : 0;
                if (!detail[j.pid] || detail[j.pid].penaltyScore < penaltyScore) {
                    detail[j.pid] = {
                        ...j,
                        penaltyScore,
                        ntry: Math.max(0, ntry[j.pid] - 1),
                    };
                }
            }
            let score = 0;
            let originalScore = 0;
            for (const pid of tdoc.pids) {
                if (!detail[pid]) continue;
                const rate = (tdoc.score?.[pid] || 100) / 100;
                score += detail[pid].penaltyScore * rate;
                originalScore += detail[pid].score * rate;
            }
            return {
                score,
                originalScore,
                detail,
            };
        },
        async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta) {
            const tsddict = tsdoc.detail || {};
            const row: ScoreboardRow = [
                { type: 'rank', value: contestScoreboardRankValue(rank) },
                { type: 'user', value: udoc.uname, raw: tsdoc.uid },
            ];
            if (config.isExport && config.showDisplayName) {
                row.push({ type: 'email', value: udoc.mail });
                row.push({ type: 'string', value: udoc.school || '' });
                row.push({ type: 'string', value: udoc.displayName || '' });
                row.push({ type: 'string', value: udoc.studentId || '' });
            }
            row.push({
                type: 'total_score',
                value: tsdoc.score || 0,
                hover: tsdoc.score !== tsdoc.originalScore ? _('Original score: {0}').format(tsdoc.originalScore) : '',
            });
            const accepted = {};
            for (const s of tsdoc.journal || []) {
                if (!pdict[s.pid]) continue;
                pdict[s.pid].nSubmit++;
                if (s.status === STATUS.STATUS_ACCEPTED && !accepted[s.pid]) {
                    pdict[s.pid].nAccept++;
                    accepted[s.pid] = true;
                }
            }
            for (const pid of tdoc.pids) {
                row.push({
                    type: 'record',
                    value: ((tsddict[pid]?.penaltyScore || 0) * ((tdoc.score?.[pid] || 100) / 100)).toString(),
                    hover: tsddict[pid]?.ntry ? `-${tsddict[pid].ntry} (${Math.round(Math.max(0.7, 0.95 ** tsddict[pid].ntry) * 100)}%)` : '',
                    raw: tsddict[pid]?.rid,
                    score: tsddict[pid]?.score,
                    style:
                        tsddict[pid]?.status === STATUS.STATUS_ACCEPTED &&
                        tsddict[pid].rid.getTimestamp().getTime() - (tsdoc.startAt || tdoc.beginAt).getTime() === meta?.first?.[pid]
                            ? 'background-color: rgb(217, 240, 199);'
                            : undefined,
                });
            }
            return row;
        },
        applyProjection(_, rdoc) {
            return rdoc;
        },
    },
    oi,
);

const homework = buildContestRule({
    TEXT: 'Assignment',
    hidden: true,
    features: ['scoreboard', 'download'],
    check: () => {},
    submitAfterAccept: false,
    statusSort: { penaltyScore: -1, time: 1 },
    stat: (tdoc, journal) => {
        const effective = {};
        for (const j of journal) {
            if (j.status === STATUS.STATUS_CANCELED) continue;
            if (tdoc.pids.includes(j.pid)) effective[j.pid] = j;
        }
        function time(jdoc) {
            const real = (jdoc.rid.getTimestamp().getTime() - tdoc.beginAt.getTime()) / 1000;
            return Math.floor(real);
        }

        function penaltyScore(jdoc) {
            const rate = (tdoc.score?.[jdoc.pid] || 100) / 100;
            if (tdoc.legacyDeadline) return rate * jdoc.score * lateCoefficient(tdoc.legacyDeadline, jdoc.setAcceptedAt ?? jdoc.rid.getTimestamp());
            const exceedSeconds = Math.floor((jdoc.rid.getTimestamp().getTime() - tdoc.penaltySince.getTime()) / 1000);
            if (exceedSeconds < 0) return rate * jdoc.score;
            let coefficient = 1;
            const keys = Object.keys(tdoc.penaltyRules)
                .map(Number.parseFloat)
                .sort((a, b) => a - b);
            for (const i of keys) {
                if (i * 3600 <= exceedSeconds) coefficient = tdoc.penaltyRules[i];
                else break;
            }
            return rate * jdoc.score * coefficient;
        }
        const detail = [];
        for (const j in effective) {
            effective[j].penaltyScore = penaltyScore(effective[j]);
            effective[j].time = time(effective[j]);
            detail.push(effective[j]);
        }
        return {
            score: sumBy(detail, 'score'),
            penaltyScore: sumBy(detail, 'penaltyScore'),
            time: Math.sum(detail.map((d) => d.time)),
            detail: effective,
        };
    },
    showScoreboard: () => true,
    showSelfRecord: () => true,
    showRecord: (tdoc, now) => now > tdoc.endAt,
    async scoreboardHeader(config, _, tdoc, pdict) {
        const columns: ScoreboardNode[] = [
            { type: 'rank', value: _('Rank') },
            { type: 'user', value: _('User') },
        ];
        if (config.isExport && config.showDisplayName) {
            columns.push({ type: 'email', value: _('Email') });
            columns.push({ type: 'string', value: _('School') });
            columns.push({ type: 'string', value: _('Name') });
            columns.push({ type: 'string', value: _('Student ID') });
        }
        columns.push({ type: 'total_score', value: _('Score') });
        if (config.isExport) {
            columns.push({ type: 'string', value: _('Original Score') });
        }
        columns.push({ type: 'time', value: _('Total Time') });
        for (let i = 1; i <= tdoc.pids.length; i++) {
            const pid = tdoc.pids[i - 1];
            pdict[pid].nAccept = pdict[pid].nSubmit = 0;
            if (config.isExport) {
                columns.push(
                    {
                        type: 'string',
                        value: '#{0} {1}'.format(i, pdict[pid].title),
                    },
                    {
                        type: 'string',
                        value: '#{0} {1}'.format(i, _('Original Score')),
                    },
                    {
                        type: 'time',
                        value: '#{0} {1}'.format(i, _('Time (Seconds)')),
                    },
                );
            } else {
                columns.push({
                    type: 'problem',
                    value: getAlphabeticId(i - 1),
                    raw: pid,
                });
            }
        }
        return columns;
    },
    async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc) {
        const tsddict = tsdoc.detail || {};
        const row: ScoreboardRow = [
            { type: 'rank', value: contestScoreboardRankValue(rank) },
            {
                type: 'user',
                value: udoc.uname,
                raw: tsdoc.uid,
            },
        ];
        if (config.isExport && config.showDisplayName) {
            row.push({ type: 'email', value: udoc.mail });
            row.push({ type: 'string', value: udoc.school || '' });
            row.push({ type: 'string', value: udoc.displayName || '' });
            row.push({ type: 'string', value: udoc.studentId || '' });
        }
        row.push({ type: 'string', value: tsdoc.penaltyScore || 0 });
        if (config.isExport) {
            row.push({ type: 'string', value: tsdoc.score || 0 });
        }
        row.push({ type: 'time', value: formatSeconds(tsdoc.time || 0, false), raw: tsdoc.time });
        const accepted = {};
        for (const s of tsdoc.journal || []) {
            if (!pdict[s.pid]) continue;
            pdict[s.pid].nSubmit++;
            if (s.status === STATUS.STATUS_ACCEPTED && !accepted[s.pid]) {
                pdict[s.pid].nAccept++;
                accepted[s.pid] = true;
            }
        }
        for (const pid of tdoc.pids) {
            const rid = tsddict[pid]?.rid;
            const colScore = tsddict[pid]?.penaltyScore ?? '';
            const colOriginalScore = tsddict[pid]?.score ?? '';
            const colTime = tsddict[pid]?.time || '';
            const colTimeStr = colTime ? formatSeconds(colTime, false) : '';
            if (config.isExport) {
                row.push({ type: 'string', value: colScore }, { type: 'string', value: colOriginalScore }, { type: 'time', value: colTime });
            } else {
                row.push({
                    type: 'record',
                    score: tsddict[pid]?.score,
                    value:
                        colScore === colOriginalScore
                            ? '{0}\n{1}'.format(colScore, colTimeStr)
                            : '{0} / {1}\n{2}'.format(colScore, colOriginalScore, colTimeStr),
                    raw: rid,
                });
            }
        }
        return row;
    },
    async scoreboard(config, _, tdoc, pdict, cursor) {
        const rankedTsdocs = await db.ranked(cursor, (a, b) => (a.penaltyScore ?? a.score ?? 0) === (b.penaltyScore ?? b.score ?? 0));
        const uids = rankedTsdocs.map(([, tsdoc]) => tsdoc.uid);
        const udict = await UserModel.getListForRender(tdoc.domainId, uids, config.showDisplayName ? ['displayName'] : []);
        const columns = await this.scoreboardHeader(config, _, tdoc, pdict);
        const rows: ScoreboardRow[] = [
            columns,
            ...(await Promise.all(rankedTsdocs.map(([rank, tsdoc]) => this.scoreboardRow(config, _, tdoc, pdict, udict[tsdoc.uid], rank, tsdoc)))),
        ];
        return [rows, udict];
    },
    async ranked(tdoc, cursor) {
        return await db.ranked(cursor, (a, b) => (a.penaltyScore ?? a.score ?? 0) === (b.penaltyScore ?? b.score ?? 0));
    },
});

/**
 * exam — Krypton's paper-style answer sheet (PRD §1).
 *
 * Behaves like OI for scoring (sum of per-problem scores, no time component),
 * but is wired with Vigil anti-cheat hooks and a different submission UI
 * (the answer sheet at `/exam-mode/:tid` instead of per-problem submit pages).
 *
 * Additional tdoc fields used by exam rule (set on contest create):
 *   - approvalMode       : 'strict' | 'auto'  — Vigil proctor flow
 *   - lockdownMode       : boolean             — Qt Client locks system hotkeys
 *   - pauseOnDisconnect  : boolean             — retired field, always false on save
 *   - screenshotIntervalMs : number            — Vigil periodic capture cadence
 *   - participantGroupIds: ObjectId[]          — userbind UserGroup ids
 */
const exam = buildContestRule(
    {
        TEXT: 'Exam',
        features: ['scoreboard'],
        check: () => {},
        // Students can open their own submissions during the exam. Objective
        // detail is masked later; function and programming stay visible.
        showSelfRecord: () => true,
        applyProjection(_tdoc, rdoc) {
            return rdoc;
        },
        async scoreboardHeader(config, _, tdoc, pdict) {
            if (config.setPracticeColumns || readExamPaperQuotas(tdoc.examPaperQuotas) === null) {
                return oi.scoreboardHeader(config, _, tdoc, pdict);
            }
            const columns: ScoreboardNode[] = [
                { type: 'rank', value: '#' },
                { type: 'user', value: _('User') },
            ];
            if (config.isExport && config.showDisplayName) {
                columns.push({ type: 'email', value: _('Email') });
                columns.push({ type: 'string', value: _('School') });
                columns.push({ type: 'string', value: _('Name') });
                columns.push({ type: 'string', value: _('Student ID') });
            }
            columns.push({ type: 'total_score', value: _('Total Score') });
            return columns;
        },
        async scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta) {
            if (config.setPracticeColumns || readExamPaperQuotas(tdoc.examPaperQuotas) === null) {
                return oi.scoreboardRow(config, _, tdoc, pdict, udoc, rank, tsdoc, meta);
            }
            const row: ScoreboardNode[] = [
                { type: 'rank', value: contestScoreboardRankValue(rank) },
                { type: 'user', value: udoc.uname, raw: tsdoc.uid },
            ];
            if (config.isExport && config.showDisplayName) {
                row.push({ type: 'email', value: udoc.mail });
                row.push({ type: 'string', value: udoc.school || '' });
                row.push({ type: 'string', value: udoc.displayName || '' });
                row.push({ type: 'string', value: udoc.studentId || '' });
            }
            row.push({ type: 'total_score', value: tsdoc.score || 0 });
            return row;
        },
    },
    oi,
);

export const RULES: ContestRules = {
    acm,
    oi,
    homework,
    ioi,
    ledo,
    strictioi,
    exam,
};

const collBalloon = db.collection('contest.balloon');
const collTeam = db.collection<ContestTeamDoc>('contest.teams');
const collTeamInvite = db.collection('contest.teamInvites');

async function auditParticipationModeChange(
    domainId: string,
    tid: ObjectId,
    actorUid: number,
    previousMode: 'individual' | 'team',
    nextMode: 'individual' | 'team',
    fromRevision: number,
    result: 'success' | 'rejected',
    reason?: string,
) {
    await oplog.add({
        type: 'contest.team.mode-change',
        domainId,
        operator: actorUid,
        contestId: tid,
        operation: 'mode-change',
        previousMode,
        nextMode,
        fromRevision,
        toRevision: result === 'success' ? fromRevision + 1 : fromRevision,
        result,
        reason,
        time: new Date(),
    });
}

async function auditRejectedParticipationModeChange(
    domainId: string,
    tid: ObjectId,
    actorUid: number,
    previousMode: 'individual' | 'team',
    nextMode: 'individual' | 'team',
    fromRevision: number,
    error: any,
) {
    try {
        await auditParticipationModeChange(
            domainId,
            tid,
            actorUid,
            previousMode,
            nextMode,
            fromRevision,
            'rejected',
            String(error?.params?.[0] || error?.code || error?.name || 'Error'),
        );
    } catch (auditError) {
        console.error('[contest-team] failed to audit rejected mode change', { domainId, tid, actorUid }, auditError);
    }
}

function _getStatusJournal(tsdoc) {
    return tsdoc.journal.sort((a, b) => a.rid.getTimestamp() - b.rid.getTimestamp());
}

function rejectAndStripExclusiveField(payload: Record<string, unknown> | null | undefined): void {
    if (!payload || !Object.hasOwn(payload, 'exclusive')) return;
    const raw = payload.exclusive;
    if (
        raw === true
        || raw === 1
        || (typeof raw === 'string' && !['', 'false', 'off', 'no', '0'].includes(raw.trim().toLowerCase()))
    ) {
        throw new ValidationError('exclusive', null, localizedErrorText`已移除「锁定考试」设置，不再支持开启锁定考试。`);
    }
    if (raw !== false && raw !== undefined && raw !== null && raw !== 0 && typeof raw !== 'string') {
        throw new ValidationError('exclusive', null, localizedErrorText`已移除「锁定考试」设置，不再支持开启锁定考试。`);
    }
    delete payload.exclusive;
}

export async function add(
    domainId: string,
    title: string,
    content: string,
    owner: number,
    rule: string,
    beginAt = new Date(),
    endAt = new Date(),
    pids: number[] = [],
    rated = false,
    data: Partial<Tdoc> = {},
) {
    if (!RULES[rule]) throw new ValidationError('rule');
    if (beginAt >= endAt) throw new ValidationError('beginAt', 'endAt');
    const sanitizedData: Record<string, unknown> = { ...(data as Record<string, unknown>) };
    rejectAndStripExclusiveField(sanitizedData);
    const prepared = normalizeParticipationConfig({
        ...(sanitizedData as Partial<Tdoc>),
        domainId,
        content,
        owner,
        title,
        rule,
        beginAt,
        endAt,
        pids,
        attend: 0,
        rated,
    });
    if (prepared.participationMode) prepared.participationRevision = 1;
    delete (data as Record<string, unknown>).exclusive;
    Object.assign(data, prepared);
    RULES[rule].check(prepared);
    await bus.parallel('contest/before-add', prepared);
    rejectAndStripExclusiveField(prepared as Record<string, unknown>);
    const docId = await document.add(domainId, content, owner, document.TYPE_CONTEST, null, null, null, {
        assign: [],
        ...prepared,
        title,
        rule,
        beginAt,
        endAt,
        pids,
        attend: 0,
        rated: prepared.rated,
    });
    await bus.parallel('contest/add', prepared, docId);
    return docId;
}

export { requirePublishedForStudent };

/** Title and purpose only. Times, problems, and audience stay empty until publish. */
export async function addDraft(domainId: string, owner: number, purpose: SetPurpose, title: unknown) {
    const fields = buildDraftFields(purpose, title);
    const prepared = {
        domainId,
        content: fields.content,
        owner,
        title: fields.title,
        rule: fields.rule,
        pids: fields.pids,
        attend: fields.attend,
        rated: fields.rated,
        assign: [] as string[],
        setConfig: fields.setConfig,
    };
    await bus.parallel('contest/before-add', prepared);
    const docId = await document.add(domainId, fields.content, owner, document.TYPE_CONTEST, null, null, null, prepared);
    logger.info('problem set draft created domain=%s tid=%s purpose=%s owner=%s', domainId, String(docId), purpose, owner);
    await bus.parallel('contest/add', prepared, docId);
    return docId;
}

/** Preserve personal starts on reschedule and the original questions on fixed-paper edits. */
async function checkLegacyPaperEdit(current: Tdoc, patch: Partial<Tdoc>) {
    if (!hasIndividualPaper(current)) return;
    const { domainId, docId } = current;
    const scope = { domainId, docType: document.TYPE_CONTEST, docId };
    const editions = [{ issuedPaperPids: { $exists: true } }, { issuedStatements: { $exists: true } }];
    // An old untimed visit becomes a running clock as soon as a limit is enabled.
    const enablingTimer = !(current.duration > 0) && (patch.duration ?? 0) > 0;
    const personalClock = current.rule === 'exam' || current.duration > 0 || enablingTimer;
    const started = personalClock ? scope : { ...scope, $or: editions };
    const projection = { _id: 1 };
    const beginAt = patch.beginAt ?? current.beginAt;
    const endAt = patch.endAt ?? current.endAt;
    if (enablingTimer && current.rule === 'homework' && await document.collStatus.findOne({
        ...scope, startAt: { $type: 'date' }, $nor: [...editions, ...legacyStatusAnswerEvidence],
    }, { projection })) {
        throw new ValidationError('duration', null, localizedErrorText`无法确认部分学生的开卷时间，不能从旧访问时间开始个人计时。`);
    }
    if ((enablingTimer || beginAt > current.beginAt) && await document.collStatus.findOne({
        ...started, startAt: { $lt: beginAt },
    }, { projection })) {
        throw new ValidationError('beginAt', null, localizedErrorText`已有学生开卷，开始时间不能晚于学生的开卷时间。`);
    }
    if ((enablingTimer || endAt < current.endAt) && await document.collStatus.findOne({
        ...started, startAt: { $gte: endAt },
    }, { projection })) {
        throw new ValidationError('endAt', null, localizedErrorText`已有学生开卷，截止时间必须晚于学生的开卷时间。`);
    }
    const { pids } = patch;
    if (!pids || (current.rule === 'exam' && current.examPaperQuotas != null) || current.pids.join(',') === pids.join(',')) return;
    const issued = await document.collStatus.find({
        ...scope,
        $or: [
            ...editions, ...legacyStatusAnswerEvidence,
            ...(personalClock ? [{ startAt: { $type: 'date' as const } }] : []),
        ],
    }, { projection: { uid: 1, issuedPaperPids: 1, issuedStatements: 1 } }).toArray();
    const missingOrder = () => new ValidationError('pids', null, localizedErrorText`已有学生开卷，旧试卷未保存原始题单，不能修改题目或顺序。`);
    for (const status of issued) {
        if (status.issuedPaperPids === undefined && status.issuedStatements === undefined) throw missingOrder();
        try {
            resolveLegacyIssuedPids(pids, status, false);
        } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            logger.warn('legacy paper edit rejected domain=%s tid=%s reason=%s', domainId, docId, error.message);
            throw new ValidationError('pids', null, localizedErrorText`已有学生开卷，请保留原卷的全部题目，不能增删或替换。`);
        }
    }
    if (await hasLegacyAnswer(current, { $nin: issued.map((status) => status.uid) })) throw missingOrder();
}

function editsPaperStructure(patch: Partial<Tdoc>) {
    return !!(patch.pids || patch.beginAt || patch.endAt || patch.duration !== undefined);
}

async function rejectStartedStructureChange(
    domainId: string,
    tid: ObjectId,
    current: Tdoc,
    $set: Partial<Tdoc>,
    confirmedCorrection: boolean,
    confirmedMidExamAppend = false,
) {
    if (editsPaperStructure($set)) await checkLegacyPaperEdit(current, $set);
    const started = await db.collection('contest.rounds').countDocuments({ domainId, tid });
    if (started === 0) return;
    if ($set.beginAt && $set.beginAt.getTime() !== current.beginAt.getTime()) {
        throw new ValidationError('beginAt', null, localizedErrorText`已经有人开始作答，不能再改开始时间。`);
    }
    const deadlinePeriod = $set.setConfig?.settings.late.history?.at(-1);
    const previousLate = current.setConfig?.settings.late;
    const closedLateWindow = previousLate?.enabled && $set.setConfig?.settings.late.enabled === false
        && deadlinePeriod?.revision === current.setConfig.revision
        && deadlinePeriod.endAt.getTime() === current.endAt.getTime()
        && $set.endAt?.getTime() === Math.min(current.endAt.getTime(), Math.max(previousLate.onTimeAt.getTime(), deadlinePeriod.until.getTime()));
    if ($set.endAt && $set.endAt < current.endAt && !closedLateWindow) {
        throw new ValidationError('endAt', null, localizedErrorText`已经有人开始作答，不能缩短截止时间。`);
    }
    const withdrawal = confirmedCorrection && current.pids.some((pid) => $set.setPoints?.[pid]?.excluded && !current.setPoints?.[pid]?.excluded);
    const validMidExamAppend = Boolean(
        confirmedMidExamAppend
        && Array.isArray($set.pids)
        && $set.pids.length > (current.pids?.length ?? 0)
        && new Set($set.pids).size === $set.pids.length
        && (current.pids ?? []).every((pid, idx) => $set.pids![idx] === pid)
        && (!current.setPoints || !$set.setPoints || current.pids.every((pid) => {
            const prev = current.setPoints?.[pid];
            const next = $set.setPoints?.[pid];
            if (!prev) return true;
            return Boolean(next)
                && next.points === prev.points
                && next.rawMax === prev.rawMax
                && Boolean(next.excluded) === Boolean(prev.excluded);
        })),
    );
    if ($set.pids && JSON.stringify(current.pids ?? []) !== JSON.stringify($set.pids) && !withdrawal && !validMidExamAppend) {
        throw new ValidationError('pids', null, localizedErrorText`已经有人开始作答，不能再改题目。`);
    }
    if (!$set.setConfig) return;
    const previous = storedSetConfigOrNull(current);
    const next = readStoredSetConfig({ setConfig: $set.setConfig });
    if (!previous) return;
    const samePolicy = previous.settings.codePolicy === next.settings.codePolicy;
    const sameDraw = JSON.stringify(previous.settings.draw) === JSON.stringify(next.settings.draw);
    const quotaCorrection = withdrawal && previous.settings.draw.enabled && next.settings.draw.enabled
        && previous.settings.draw.redrawEachRound === next.settings.draw.redrawEachRound
        && previous.settings.draw.allowRepeatAcrossRounds === next.settings.draw.allowRepeatAcrossRounds;
    if (!samePolicy || (!sameDraw && !quotaCorrection)) {
        throw new ValidationError('setConfig', null, localizedErrorText`已经有人开始作答，不能再改计分方式或抽题。`);
    }
}

export async function edit(domainId: string, tid: ObjectId, $set: Partial<Tdoc>, options: ContestEditOptions = {}) {
    const write = () => applyContestEdit(domainId, tid, $set, options);
    // A retake holds the shared side from eligibility checks through issue and draft cleanup.
    const changesRetake = $set.score !== undefined || $set.statusRecalcToken !== undefined
        || $set.examPassScore !== undefined || $set.examAttemptLimit !== undefined || $set.examPaperQuotas !== undefined
        || options.unset?.examPassScore !== undefined || options.unset?.examAttemptLimit !== undefined || options.unset?.examPaperQuotas !== undefined;
    const changesMedia = $set.vigilEnabled !== undefined || $set.liveEnabled !== undefined || $set.recordEnabled !== undefined;
    return editsPaperStructure($set) || changesRetake || changesMedia ? withContestTeamBoundary(domainId, tid, write) : write();
}

async function applyContestEdit(domainId: string, tid: ObjectId, $set: Partial<Tdoc>, options: ContestEditOptions) {
    rejectAndStripExclusiveField($set as Record<string, unknown>);
    if ($set.rule && $set.rule !== 'contest' && !RULES[$set.rule]) throw new ValidationError('rule');
    const current = await document.get(domainId, document.TYPE_CONTEST, tid);
    if (!current) throw new ContestNotFoundError(domainId, tid);
    await rejectStartedStructureChange(
        domainId,
        tid,
        current,
        $set,
        options.confirmedPaperCorrection === true,
        options.confirmedMidExamAppend === true,
    );
    const previousMode = getParticipationMode(current);
    const next = normalizeParticipationConfig({ ...current, ...$set });
    const nextMode = getParticipationMode(next);
    if (current.recordEnabled && (!next.vigilEnabled || !next.recordEnabled || !next.liveEnabled)) {
        await assertVigilMediaChange(db, domainId, tid, next);
    }
    if (current.vigilEnabled && !next.vigilEnabled) $set.vigilDeletePending = true;
    if (previousMode === 'individual' && nextMode === 'individual' && current.participationMode === undefined) {
        delete $set.participationMode;
    }
    if (nextMode === 'team') {
        Object.assign($set, {
            participationMode: 'team',
            vigilEnabled: true,
            entryMode: 'client_required',
            rated: false,
        } satisfies Partial<Tdoc>);
    }

    const modeChanged = previousMode !== nextMode;
    let activeTeamCount = 0;
    let expectedRevision = current.participationRevision ?? 0;
    let clearActiveTeams = false;
    if (modeChanged) {
        const authorized =
            options.actor &&
            (options.actor.own(current, PERM.PERM_EDIT_CONTEST_SELF) ||
                options.actor.hasPerm(PERM.PERM_EDIT_CONTEST) ||
                options.actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM));
        if (!authorized) {
            const error = new PermissionError(PERM.PERM_EDIT_CONTEST);
            if (options.actor) {
                await auditRejectedParticipationModeChange(domainId, tid, options.actor._id, previousMode, nextMode, expectedRevision, error);
            }
            throw error;
        }
        const recordCount = await RecordModel.coll.countDocuments({ domainId, contest: tid });
        activeTeamCount = await withContestTeamReadBoundary(domainId, tid, () => collTeam.countDocuments({ domainId, contestId: tid, active: true }));
        let transition;
        try {
            transition = planParticipationModeTransition({
                tid,
                current,
                next,
                now: options.now || new Date(),
                recordCount,
                activeTeamCount,
                expectedRevision: options.expectedParticipationRevision,
                clearConfirmation: options.teamModeClearConfirmation,
            });
        } catch (error) {
            await auditRejectedParticipationModeChange(domainId, tid, options.actor._id, previousMode, nextMode, expectedRevision, error);
            throw error;
        }
        expectedRevision = transition.currentRevision;
        clearActiveTeams = transition.clearActiveTeams;
        $set.participationRevision = transition.nextRevision;
    }

    await bus.parallel('contest/before-edit', current, $set);
    rejectAndStripExclusiveField($set as Record<string, unknown>);
    if (next.rule === 'contest') {
        if (readStoredSetConfig(next).purpose !== 'contest') throw new ValidationError('rule');
    } else if (!RULES[next.rule]) {
        throw new ValidationError('rule');
    } else {
        RULES[next.rule].check(next);
    }
    const $unset = {
        ...(options.unset || {}),
        exclusive: '' as const,
    } as Parameters<typeof document.set<typeof document.TYPE_CONTEST>>[4];
    let res: Tdoc;
    if (modeChanged) {
        await bus.parallel('document/set', domainId, document.TYPE_CONTEST, tid, $set, $unset);
        await withContestTeamBoundary(domainId, tid, async () => {
            const revisionFilter: any =
                expectedRevision === 0
                    ? { $or: [{ participationRevision: 0 }, { participationRevision: { $exists: false } }] }
                    : { participationRevision: expectedRevision };
            const storedModeFilter =
                current.participationMode === undefined
                    ? { participationMode: { $exists: false } }
                    : { participationMode: current.participationMode };
            // Production Mongo is a standalone node, so multi-document transactions are unavailable.
            // The shared contest-team boundary keeps readers and team writers out while the
            // contest CAS and any multi-team cleanup establish one application-visible state.
            try {
                const finalNow = options.now || new Date();
                const finalBeginAt = $set.beginAt || current.beginAt;
                if (finalNow >= current.beginAt || finalNow >= finalBeginAt) throw new ContestTeamConflictError('contest_started');
                const finalRecordCount = await RecordModel.coll.countDocuments({ domainId, contest: tid });
                if (finalRecordCount > 0) throw new ContestTeamConflictError('contest_has_records');
                res = await document.coll.findOneAndUpdate(
                    {
                        domainId,
                        docType: document.TYPE_CONTEST,
                        docId: tid,
                        ...teamScoringFilter(current),
                        beginAt: current.beginAt,
                        ...storedModeFilter,
                        ...revisionFilter,
                    },
                    { $set, ...($unset ? { $unset } : {}) },
                    { returnDocument: 'after' },
                );
                if (!res) throw new ContestTeamConflictError('participation_revision_mismatch');
                if (clearActiveTeams) {
                    const changedAt = options.now || new Date();
                    let cleanupCount = 0;
                    const cleanup = await collTeam.updateMany(
                        { domainId, contestId: tid, active: true },
                        {
                            $set: {
                                active: false,
                                updatedAt: changedAt,
                                deactivatedAt: changedAt,
                                deactivatedBy: options.actor._id,
                                deactivationReason: 'participation_mode_changed',
                            },
                            $inc: { revision: 1 },
                        },
                    );
                    cleanupCount = cleanup.modifiedCount;
                    const remaining = await collTeam.countDocuments({ domainId, contestId: tid, active: true });
                    if (remaining > 0) throw new ContestTeamConflictError('team_cleanup_incomplete');
                    await collTeamInvite.updateMany(
                        { domainId, contestId: tid, status: { $in: ['pending', 'accepting'] } },
                        {
                            $set: {
                                status: 'cancelled',
                                resolvedAt: changedAt,
                                resolvedBy: options.actor._id,
                                updatedAt: changedAt,
                            },
                        },
                    );
                    const remainingInvites = await collTeamInvite.countDocuments({
                        domainId,
                        contestId: tid,
                        status: { $in: ['pending', 'accepting'] },
                    });
                    if (remainingInvites > 0) throw new ContestTeamConflictError('invite_cleanup_incomplete');
                    await oplog.add({
                        type: 'contest.team.mode-clear',
                        operation: 'mode-clear',
                        domainId,
                        operator: options.actor._id,
                        contestId: tid,
                        fromRevision: expectedRevision,
                        toRevision: expectedRevision + 1,
                        deactivatedTeams: cleanupCount,
                        result: 'success',
                        time: changedAt,
                    });
                }
            } catch (error) {
                await auditRejectedParticipationModeChange(domainId, tid, options.actor._id, previousMode, nextMode, expectedRevision, error);
                throw error;
            }
        });
        await auditParticipationModeChange(domainId, tid, options.actor._id, previousMode, nextMode, expectedRevision, 'success');
    } else {
        res = await document.set(domainId, document.TYPE_CONTEST, tid, $set, $unset);
    }
    // `contest/edit` payload enriched (Krypton): now includes domainId,
    // tid, the *post*-mutation tdoc, and the pre-mutation snapshot so listeners
    // can distinguish transitions such as Vigil enabled → disabled. Legacy
    // listeners that only read the first arg get the same matched/modified
    // result they used to (`res` remains the fourth arg).
    const updatedTdoc = await document.get(domainId, document.TYPE_CONTEST, tid);
    await parallelAllSettled('contest/edit', updatedTdoc, domainId, tid, res, current);
    return res;
}

export async function del(domainId: string, tid: ObjectId) {
    const current = await document.get(domainId, document.TYPE_CONTEST, tid);
    await Promise.all([
        bus.parallel('contest/del', domainId, tid, current),
        document.deleteOne(domainId, document.TYPE_CONTEST, tid),
        document.deleteMultiStatus(domainId, document.TYPE_CONTEST, { docId: tid }),
    ]);
}

export async function get(domainId: string, tid: ObjectId): Promise<Tdoc> {
    const tdoc = await document.get(domainId, document.TYPE_CONTEST, tid);
    if (!tdoc) throw new ContestNotFoundError(domainId, tid);
    return tdoc;
}

function legacyGradeInputs(doc: Tdoc) {
    const { rule, participationMode, pids, score, examPaperQuotas, beginAt, endAt, duration,
        penaltySince, penaltyRules, lockAt, unlocked, legacyDeadline } = doc;
    return { rule, participationMode, pids, score, examPaperQuotas, beginAt, endAt, duration,
        penaltySince, penaltyRules, lockAt, unlocked, legacyDeadline };
}

/** Roster and problem lookups can outlive a complete edit and recalculation, including removal of its token. */
export async function withLegacyGradeRead<T>(doc: Tdoc, read: () => Promise<T>): Promise<T> {
    const { domainId, docId } = doc;
    return withContestTeamReadBoundary(domainId, docId, async () => {
        const current = await get(domainId, docId);
        if (doc.statusRecalcToken !== undefined || current.statusRecalcToken !== undefined) {
            logger.warn('Legacy grades pending recalculation domain=%s contest=%s', domainId, docId);
            throw new ValidationError('score', null, localizedErrorText`这份题目集的成绩尚未重算完成，请在重算完成后重新导出。`);
        }
        if (current.setConfig || !isDeepStrictEqual(legacyGradeInputs(doc), legacyGradeInputs(current))) {
            logger.warn('Legacy scoring rules changed during read domain=%s contest=%s', domainId, docId);
            throw new ValidationError('score', null, localizedErrorText`读取期间试卷或计分规则已变更，请刷新后重试。`);
        }
        return await read();
    });
}

export async function getRelated(domainId: string, pid: number, rule?: string) {
    const rules = Object.keys(RULES).filter((i) => !RULES[i].hidden);
    return await document.getMulti(domainId, document.TYPE_CONTEST, { pids: pid, rule: rule || { $in: rules } }).toArray();
}

export interface PendingBalloonTask {
    domainId: string;
    tid: ObjectId;
    uid: number;
    rid: ObjectId;
    pid: number;
    contestTeamId?: ObjectId;
}

export interface BalloonWaitOptions {
    pollIntervalMs?: number;
    maxWaitMs?: number;
    maxAttempts?: number;
}

const DEFAULT_BALLOON_WAIT_OPTIONS: Required<BalloonWaitOptions> = {
    pollIntervalMs: 500,
    maxWaitMs: 30_000,
    maxAttempts: 60,
};

let activeBalloonWaitOptions: Required<BalloonWaitOptions> = { ...DEFAULT_BALLOON_WAIT_OPTIONS };

export function configureBalloonWait(options: BalloonWaitOptions | null) {
    activeBalloonWaitOptions = options
        ? {
              pollIntervalMs: options.pollIntervalMs ?? DEFAULT_BALLOON_WAIT_OPTIONS.pollIntervalMs,
              maxWaitMs: options.maxWaitMs ?? DEFAULT_BALLOON_WAIT_OPTIONS.maxWaitMs,
              maxAttempts: options.maxAttempts ?? DEFAULT_BALLOON_WAIT_OPTIONS.maxAttempts,
          }
        : { ...DEFAULT_BALLOON_WAIT_OPTIONS };
}

type BalloonScheduler = (job: PendingBalloonTask) => void;
const deferredBalloonScheduler = new AsyncLocalStorage<BalloonScheduler>();
const pendingBackgroundBalloons = new Set<Promise<void>>();

export function runWithBalloonScheduler<T>(scheduler: BalloonScheduler, work: () => Promise<T>): Promise<T> {
    return deferredBalloonScheduler.run(scheduler, work);
}

export function enqueueBalloonTask(job: PendingBalloonTask, options?: BalloonWaitOptions): Promise<void> {
    const task = new Promise<void>((resolve) => {
        setImmediate(() => {
            Promise.resolve()
                .then(() => addBalloon(job.domainId, job.tid, job.uid, job.rid, job.pid, job.contestTeamId, options))
                .catch((error) => {
                    logger.error(
                        'Background addBalloon failed domain=%s tid=%s pid=%d rid=%s error=%o',
                        job.domainId,
                        job.tid.toHexString(),
                        job.pid,
                        job.rid.toHexString(),
                        error,
                    );
                })
                .finally(() => {
                    pendingBackgroundBalloons.delete(task);
                    resolve();
                });
        });
    });
    pendingBackgroundBalloons.add(task);
    return task;
}

export async function drainPendingBalloons(): Promise<void> {
    while (pendingBackgroundBalloons.size) {
        await Promise.all([...pendingBackgroundBalloons]);
    }
}

function scheduleBalloon(job: PendingBalloonTask) {
    const scheduler = deferredBalloonScheduler.getStore();
    if (scheduler) {
        scheduler(job);
        return;
    }
    enqueueBalloonTask(job);
}

export async function addBalloon(
    domainId: string,
    tid: ObjectId,
    uid: number,
    rid: ObjectId,
    pid: number,
    contestTeamId?: ObjectId,
    options?: BalloonWaitOptions,
) {
    if (contestTeamId !== undefined && !(contestTeamId instanceof ObjectId)) throw new ValidationError('contestTeamId');
    const identityKey = contestTeamId ? `t:${contestTeamId.toHexString()}` : `u:${uid}`;
    const balloon = await collBalloon.find({ domainId, tid, pid }).project({ uid: 1, contestTeamId: 1, first: 1 }).toArray();
    if (
        contestTeamId
            ? balloon.some((item) => item.contestTeamId?.equals(contestTeamId))
            : balloon.some((item) => !item.contestTeamId && item.uid === uid)
    ) {
        return null;
    }
    let isFirst = !balloon.some((item) => item.first === true);
    if (isFirst) {
        const pollIntervalMs = Math.max(0, options?.pollIntervalMs ?? activeBalloonWaitOptions.pollIntervalMs);
        const maxWaitMs = Math.max(0, options?.maxWaitMs ?? activeBalloonWaitOptions.maxWaitMs);
        const maxAttempts = Math.max(0, options?.maxAttempts ?? activeBalloonWaitOptions.maxAttempts);
        const startedAt = Date.now();
        let attempts = 0;

        const findEarliestAcceptedRid = async (): Promise<ObjectId | null> => {
            const rows = await RecordModel.getMulti(domainId, {
                pid,
                contest: tid,
                status: STATUS.STATUS_ACCEPTED,
            })
                .sort({ _id: 1 })
                .project({ _id: 1 })
                .limit(1)
                .toArray();
            return rows[0]?._id ?? null;
        };

        const hasEarlierPending = async (): Promise<boolean> => {
            const rows = await RecordModel.getMulti(domainId, {
                pid,
                contest: tid,
                _id: { $lt: rid },
                status: {
                    $in: [STATUS.STATUS_WAITING, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING, STATUS.STATUS_FETCHED],
                },
            })
                .project({ _id: 1 })
                .limit(1)
                .toArray();
            return rows.length > 0;
        };

        const hasFirstBalloon = async (): Promise<boolean> => {
            const existingFirst = await collBalloon.findOne(
                { domainId, tid, pid, first: true },
                { projection: { _id: 1 } },
            );
            return Boolean(existingFirst);
        };

        while (true) {
            const earliestAc = await findEarliestAcceptedRid();
            if (earliestAc && earliestAc.toHexString() < rid.toHexString()) {
                isFirst = false;
                break;
            }
            if (attempts > 0 && (await hasFirstBalloon())) {
                isFirst = false;
                break;
            }
            const pending = await hasEarlierPending();
            if (!pending) {
                const confirmedAc = await findEarliestAcceptedRid();
                if ((confirmedAc && confirmedAc.toHexString() < rid.toHexString()) || (await hasFirstBalloon())) {
                    isFirst = false;
                }
                break;
            }
            const elapsedMs = Date.now() - startedAt;
            if (attempts >= maxAttempts || elapsedMs >= maxWaitMs) {
                logger.warn(
                    'First-blood balloon wait timed out domain=%s tid=%s pid=%d rid=%s attempts=%d elapsedMs=%d',
                    domainId,
                    tid.toHexString(),
                    pid,
                    rid.toHexString(),
                    attempts,
                    elapsedMs,
                );
                const confirmedAc = await findEarliestAcceptedRid();
                if ((confirmedAc && confirmedAc.toHexString() < rid.toHexString()) || (await hasFirstBalloon())) {
                    isFirst = false;
                }
                break;
            }
            attempts += 1;
            const remainingMs = maxWaitMs - elapsedMs;
            await sleep(Math.min(pollIntervalMs, Math.max(0, remainingMs)));
        }
    }
    const newBdoc = {
        _id: rid,
        domainId,
        tid,
        pid,
        uid,
        identityKey,
        identityIndexed: true as const,
        ...(contestTeamId ? { contestTeamId } : {}),
        ...(isFirst ? { first: true } : {}),
    };
    try {
        await collBalloon.insertOne(newBdoc);
    } catch (error: any) {
        if (error?.code !== 11000) throw error;
        const existing = await collBalloon.findOne({
            domainId,
            tid,
            pid,
            $or: [{ identityKey }, ...(contestTeamId ? [{ contestTeamId }] : [{ uid, contestTeamId: { $exists: false } }])],
        });
        if (existing) return null;
        if (!newBdoc.first) throw error;
        delete newBdoc.first;
        await collBalloon.insertOne(newBdoc);
    }
    bus.emit('contest/balloon', domainId, tid, newBdoc);
    return rid;
}

export async function getBalloon(domainId: string, tid: ObjectId, _id: ObjectId) {
    return await collBalloon.findOne({ domainId, tid, _id });
}

export function getMultiBalloon(domainId: string, tid: ObjectId, query: any = {}) {
    return collBalloon.find({ domainId, tid, ...query });
}

export async function updateBalloon(domainId: string, tid: ObjectId, _id: ObjectId, $set: any) {
    return await collBalloon.findOneAndUpdate({ domainId, tid, _id }, { $set });
}

/** Only the authorized export query selects the statement references for a participant. */
function participantStatus<T extends { issuedStatements?: Record<number, string>; issuedPaperPids?: number[] }>(status: T): T {
    if (!status || (status.issuedStatements === undefined && status.issuedPaperPids === undefined)) return status;
    const visible = { ...status };
    delete visible.issuedStatements;
    delete visible.issuedPaperPids;
    return visible;
}

export async function getStatus(domainId: string, tid: ObjectId, uid: number) {
    return participantStatus(await document.getStatus(domainId, document.TYPE_CONTEST, tid, uid));
}

function legacyContestStats(tdoc: Tdoc, journal: unknown[]) {
    const rule = RULES[tdoc.rule];
    if (!rule) throw new ValidationError('rule');
    return rule.stat(tdoc, journal);
}

interface LegacyGradeStatus {
    uid: number;
    rev: number;
    journal?: ExamJournalEntry[];
    examJournalAfter?: ObjectId;
    examPaperPids?: number[];
    startAt?: Date;
    detail?: Record<number, { rid?: ObjectId }>;
    display?: Record<number, unknown>;
    score?: number;
    penaltyScore?: number;
    originalScore?: number;
    accept?: number;
    time?: number;
}

function hasLegacyGrade(status: LegacyGradeStatus) {
    return [status.score, status.penaltyScore, status.originalScore, status.accept, status.time].some((value) => value != null && value !== 0)
        || Object.keys(status.detail ?? {}).length > 0 || Object.keys(status.display ?? {}).length > 0;
}

async function legacyGradeJournal(tdoc: Tdoc, status: LegacyGradeStatus, recalculate: boolean) {
    const { uid } = status;
    const { domainId, docId: tid } = tdoc;
    const missing = () => new ValidationError('journal', null, localizedErrorText`用户 ${uid} 的历史计分记录不完整，无法重算成绩。`);
    if (status.journal != null && !Array.isArray(status.journal)) throw missing();
    if (status.examJournalAfter !== undefined && !(status.examJournalAfter instanceof ObjectId)) throw missing();
    const recover = !status.journal?.length && hasLegacyGrade(status);
    if (!recover && (!recalculate || tdoc.rule !== 'exam')) return (status.journal ?? []).map((entry) => ({ ...entry }));
    if (recover && tdoc.rule !== 'exam' && tdoc.rule !== 'homework') throw missing();
    const scope = recover ? {
        ...legacyOfficialRecordFilter(tid), pid: { $in: tdoc.rule === 'exam' ? resolveExamPaperPids(tdoc, status) : tdoc.pids },
    } : legacyPersonalRecordScope(tid);
    const records = await RecordModel.getMulti(domainId, { ...scope, uid }).project<ExamJournalRecordFact>({
        _id: 1, uid: 1, pid: 1, contest: 1, status: 1, score: 1, subtasks: 1, lang: 1, setAcceptedAt: 1, manualPending: 1, 'manualGrade.score': 1,
    }).toArray();
    const journal = rebuildExamJournalFromRecords(status, records, { uid, contestId: tid });
    if (recover) {
        if (!journal.length || journal.some((entry) => isExamJournalPendingStatus(entry.status) && !entry.manual)) throw missing();
        const details = Object.entries(status.detail ?? {});
        for (const [pid, detail] of details) {
            if (!journal.some((entry) => entry.pid === Number(pid) && (!detail?.rid || entry.rid.equals(detail.rid)))) throw missing();
        }
        // A matching submission can legitimately be regraded to zero. An unrelated zero cannot explain a positive total.
        if ((status.score || status.penaltyScore) && !journal.some((entry) => entry.score > 0)
            && !details.some(([, detail]) => detail?.rid instanceof ObjectId)) throw missing();
        logger.info('Reconstructed legacy journal domain=%s contest=%s rule=%s uid=%d records=%d', domainId, tid, tdoc.rule, uid, journal.length);
    }
    return journal;
}

export async function updateStatus(domainId: string, tid: ObjectId, uid: number, rid: ObjectId, pid: number, result: Partial<RecordDoc> & { manual?: boolean } = {}) {
    let pendingBalloon: PendingBalloonTask | null = null;
    const updatedStatus = await withContestTeamReadBoundary(domainId, tid, async () => {
        const { manual } = result;
        const tdoc = await get(domainId, tid);
        if (storedSetConfigOrNull(tdoc)) {
            const { acknowledgeParticipantStatus, participantKey, projectParticipantStatus } = require('./set-round') as typeof import('./set-round');
            if (getParticipationMode(tdoc) === 'team') {
                const incoming = await RecordModel.get(domainId, rid);
                if (!incoming || incoming.uid !== uid || incoming.pid !== pid || !incoming.contest?.equals(tid) || !incoming.setRoundId) {
                    throw new ValidationError('record');
                }
                return withSetParticipantBoundary(domainId, tid, participantKey(uid, incoming.contestTeamId), async () => {
                    const current = await RecordModel.get(domainId, rid);
                    if (!current || current.uid !== uid || current.pid !== pid || !current.contest?.equals(tid)
                        || !current.contestTeamId || !current.setRoundId) throw new ValidationError('record');
                    const projected = await projectParticipantStatus(domainId, tid, uid, current.contestTeamId, current.setRoundId);
                    const updated = await contestTeamStatus.updateFromRecord(tdoc, current, () => projected);
                    await acknowledgeParticipantStatus(domainId, tid, uid, current.contestTeamId);
                    if (tdoc.balloon && current.status === STATUS.STATUS_ACCEPTED && !isLocked(tdoc)) {
                        pendingBalloon = { domainId, tid, uid, rid, pid, contestTeamId: current.contestTeamId };
                    }
                    return updated;
                });
            }
            return withSetParticipantBoundary(domainId, tid, participantKey(uid), async () => {
                const currentRecord = await RecordModel.get(domainId, rid);
                if (!currentRecord || currentRecord.uid !== uid || currentRecord.pid !== pid || !currentRecord.contest?.equals(tid)
                    || !currentRecord.setRoundId) {
                    throw new ValidationError('record');
                }
                if (currentRecord.contestTeamId) throw new ValidationError('contestTeamId');
                const tsdoc = await document.revPushStatus(domainId, document.TYPE_CONTEST, tid, uid, 'journal', {
                    rid, pid, status: currentRecord.status, score: currentRecord.score,
                    subtasks: currentRecord.subtasks, lang: currentRecord.lang,
                    ...(currentRecord.setAcceptedAt ? { setAcceptedAt: currentRecord.setAcceptedAt } : {}),
                    ...(manual === true ? { manual: true as const } : {}),
                }, 'rid');
                const projected = await projectParticipantStatus(domainId, tid, uid, undefined, currentRecord.setRoundId);
                // Score selection and its persistent projection share the same boundary as hand-in and recalculation.
                const updated = await document.setStatus(domainId, document.TYPE_CONTEST, tid, uid, {
                    journal: _getStatusJournal(tsdoc), ...projected,
                });
                await acknowledgeParticipantStatus(domainId, tid, uid);
                if (tdoc.balloon && currentRecord.status === STATUS.STATUS_ACCEPTED && !isLocked(tdoc)) {
                    pendingBalloon = { domainId, tid, uid, rid, pid };
                }
                return updated;
            });
        }
        if (getParticipationMode(tdoc) === 'team') {
            const synced = await contestTeamStatus.synchronizeFromRecord(
                tdoc,
                rid,
                (recordId) => RecordModel.get(domainId, recordId),
                legacyContestStats,
            );
            if (!synced.record._id.equals(rid) || synced.record.uid !== uid || synced.record.pid !== pid) throw new ValidationError('record');
            if (tdoc.balloon && synced.record.status === STATUS.STATUS_ACCEPTED && !isLocked(tdoc)) {
                pendingBalloon = { domainId, tid, uid, rid, pid, contestTeamId: synced.record.contestTeamId };
            }
            return synced.status;
        }
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new ValidationError('pid');
        return withSetParticipantBoundary(domainId, tid, setParticipantKey(uid), async () => {
            const isExam = tdoc.rule === 'exam';
            for (;;) {
                const prior = await getStatus(domainId, tid, uid);
                if (isExam && (!prior || !examStatusAcceptsJournalRid(prior, rid))) return prior;
                // A delayed callback may describe a verdict already superseded by a rejudge or manual grade.
                const record = await RecordModel.get(domainId, rid);
                if (!record || !record._id.equals(rid) || record.domainId !== domainId || record.uid !== uid || record.pid !== pid
                    || !record.contest?.equals(tid) || record.contestTeamId || record.setRoundId || record.virtualAttemptId
                    || record.setPractice || record.setPracticePretest || record.input || record.hackTarget) throw new ValidationError('record');
                const current: LegacyGradeStatus = prior ?? await document.revInitStatus(domainId, document.TYPE_CONTEST, tid, uid);
                const entries = await legacyGradeJournal(tdoc, current, false);
                const index = entries.findIndex((item) => item.rid.equals(rid));
                const incoming = examJournalEntryFromRecord(record, manual);
                if (index < 0) entries.push(incoming);
                else entries[index] = isExam ? mergeExamJournalEntry(entries[index], incoming) : incoming;
                const journal = sortContestJournal(entries, 'individual');
                const patch = { journal, ...legacyContestStats(tdoc, journal) };
                const updated = isExam ? await document.collStatus.findOneAndUpdate(
                    { domainId, docType: document.TYPE_CONTEST, docId: tid, uid, rev: current.rev ?? { $exists: false }, ...examJournalFloorFilter(current) },
                    { $set: patch, $inc: { rev: 1 } }, { returnDocument: 'after' },
                ) : await document.revSetStatus(domainId, document.TYPE_CONTEST, tid, uid, current.rev, patch);
                if (!updated) {
                    logger.info('Retrying legacy grade write domain=%s contest=%s uid=%d rid=%s rev=%s', domainId, tid, uid, rid, current.rev);
                    continue;
                }
                if (tdoc.balloon && record.status === STATUS.STATUS_ACCEPTED && !isLocked(tdoc)) pendingBalloon = { domainId, tid, uid, rid, pid };
                return updated;
            }
        });
    });
    if (pendingBalloon) {
        scheduleBalloon(pendingBalloon);
    }
    return updatedStatus;
}

export async function getListStatus(domainId: string, uid: number, tids: ObjectId[]) {
    if (!tids.length) return {};
    const uniqueTids = Array.from(new Map(tids.map((tid) => [tid.toHexString(), tid])).values());
    const tsdocs = await getMultiStatus(domainId, { uid, docId: { $in: uniqueTids } }).toArray();
    const r: Record<string, any> = {};
    for (const tsdoc of tsdocs) {
        const key = tsdoc.docId?.toHexString ? tsdoc.docId.toHexString() : String(tsdoc.docId);
        r[key] = participantStatus(tsdoc);
    }
    return r;
}

export async function attend(domainId: string, tid: ObjectId, uid: number, payload: any = {}) {
    const tdoc = await get(domainId, tid);
    const roster = readUnrankRoster(tdoc);
    const attendPayload = roster.kind === 'locked'
        ? { ...payload, unrank: roster.uids.includes(uid) }
        : payload;
    try {
        await document.cappedIncStatus(domainId, document.TYPE_CONTEST, tid, uid, 'attend', 1, 0, 1, attendPayload);
    } catch (e) {
        throw new ContestAlreadyAttendedError(tid, uid);
    }
    await document.inc(domainId, document.TYPE_CONTEST, tid, 'attend', 1);
    return {};
}

export function getMultiStatus(domainId: string, query: any) {
    return document.getMultiStatus(domainId, document.TYPE_CONTEST, query);
}

export function setStatus(domainId: string, tid: ObjectId, uid: number, $set: any) {
    return document.setStatus(domainId, document.TYPE_CONTEST, tid, uid, $set);
}

export async function persistSetParticipantStatus(
    domainId: string, tid: ObjectId, uid: number, teamId: ObjectId | null | undefined,
    projection: import('../lib/set-score-projection').SetParticipantProjection,
) {
    const { acknowledgeParticipantStatus } = require('./set-round') as typeof import('./set-round');
    if (!teamId) {
        const result = await setStatus(domainId, tid, uid, projection);
        await acknowledgeParticipantStatus(domainId, tid, uid);
        return result;
    }
    const now = new Date();
    const result = await contestTeamStatus.coll.findOneAndUpdate({ domainId, contestId: tid, teamId }, {
        $set: { ...projection, updatedAt: now },
        $inc: { revision: 1 },
        $setOnInsert: { _id: new ObjectId(), createdAt: now, journal: [] },
    }, { upsert: true, returnDocument: 'after' });
    await acknowledgeParticipantStatus(domainId, tid, uid, teamId);
    return result;
}

export async function rewriteUnrankFromRoster(domainId: string, tid: ObjectId, uids: readonly number[]) {
    const rows = await getMultiStatus(domainId, { docId: tid }).project({ uid: 1, unrank: 1 }).toArray();
    const updates = unrankUpdatesForRoster(rows.map((row) => ({
        uid: Number(row.uid),
        unrank: row.unrank,
    })), new Set(uids));
    for (const update of updates) {
        await setStatus(domainId, tid, update.uid, { unrank: update.unrank });
    }
    return { scanned: rows.length, updated: updates.length };
}

export function count(domainId: string, query: any) {
    return document.count(domainId, document.TYPE_CONTEST, query);
}

export function countStatus(domainId: string, query: any) {
    return document.countStatus(domainId, document.TYPE_CONTEST, query);
}

export function getMulti(domainId: string, query: Filter<document.DocType['30']> = {}) {
    return document.getMulti(domainId, document.TYPE_CONTEST, query).sort({ beginAt: -1 });
}

export {
    contestVisibleByStaffSchoolScope,
    isListVisibleToUser,
    listAccessQuery,
    loadContestListParticipantScope,
    parentSchoolIdsFromUser,
    resolveContestListParticipantScope,
    studentRecordHitsContestScope,
};

function statusListSort(tdoc: Tdoc): Record<string, 1 | -1> {
    return storedSetConfigOrNull(tdoc) ? { score: -1, uid: 1 } : RULES[tdoc.rule].statusSort;
}

export async function getAndListStatus(domainId: string, tid: ObjectId): Promise<[Tdoc, any[]]> {
    // TODO(iceboy): projection, pagination.
    const tdoc = await get(domainId, tid);
    const tsdocs = await document.getMultiStatus(domainId, document.TYPE_CONTEST, { docId: tid }).sort(statusListSort(tdoc)).toArray();
    return [tdoc, tsdocs];
}

export async function recalcStatus(domainId: string, tid: ObjectId) {
    return await withContestTeamBoundary(domainId, tid, async () => {
        const [tdoc, tsdocs] = await Promise.all([
            document.get(domainId, document.TYPE_CONTEST, tid),
            document.getMultiStatus(domainId, document.TYPE_CONTEST, { docId: tid }).toArray(),
        ]);
        if (storedSetConfigOrNull(tdoc)) {
            await recalcConfiguredSet(tdoc, tdoc.pids);
            return [];
        }
        if (getParticipationMode(tdoc) === 'team') {
            await contestTeamStatus.recalculateAll(tdoc, (contestDoc, journal) => RULES[contestDoc.rule].stat(contestDoc, journal));
            return [];
        }
        const isExam = tdoc.rule === 'exam';
        const statuses = tsdocs.filter((row) => row.journal || hasLegacyGrade(row) || (isExam && (row.paperFinalizedAt || row.startAt)));
        // Keep the write lock through every revision retry, including when another participant's write fails.
        const results = await Promise.allSettled(statuses.map((row) => recalculateIndividualStatus(tdoc, row)));
        const updated = [];
        const failures: unknown[] = [];
        for (const [index, result] of results.entries()) {
            if (result.status === 'fulfilled') {
                updated.push(result.value);
            } else {
                failures.push(result.reason);
                logger.error('Legacy status recalculation failed domain=%s contest=%s rule=%s uid=%d error=%o',
                    domainId, tid, tdoc.rule, statuses[index].uid, result.reason);
            }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, `Failed to recalculate ${failures.length} statuses for ${domainId}/${tid}`);
        return updated;
    });

    async function recalculateIndividualStatus(contestDoc: Tdoc, initialStatus: LegacyGradeStatus) {
        let current = initialStatus;
        for (;;) {
            // A failed revision check invalidates both the status and any record facts used to build it.
            const journal = sortContestJournal(await legacyGradeJournal(contestDoc, current, true), 'individual');
            const stats = legacyContestStats(contestDoc, journal);
            const updated = await document.revSetStatus(domainId, document.TYPE_CONTEST, tid, current.uid, current.rev, { journal, ...stats });
            if (updated) {
                if (contestDoc.rule === 'exam') {
                    logger.info('exam journal rebuilt domain=%s contest=%s uid=%d journal=%d score=%s previousScore=%s',
                        domainId, tid, current.uid, journal.length, stats.score, current.score);
                }
                return updated;
            }
            logger.info('Retrying legacy grade recalculation domain=%s contest=%s uid=%d rev=%s', domainId, tid, current.uid, current.rev);
            current = await document.getStatus(domainId, document.TYPE_CONTEST, tid, current.uid);
            if (!current) return null;
        }
    }
}

export async function recalcConfiguredSet(tdoc: Tdoc, changedPids: readonly number[] = tdoc.pids): Promise<void> {
    const config = readStoredSetConfig(tdoc);
    const { recalcSetScores } = require('../lib/set-recalc') as typeof import('../lib/set-recalc');
    await recalcSetScores({
        domainId: tdoc.domainId, tid: tdoc.docId, changedPids, score: tdoc.score ?? {}, points: tdoc.setPoints, expectedRevision: config.revision,
        codePids: async () => judgedProblemIds(await loadSetProblemFacts(problem, tdoc.domainId, tdoc.pids)),
        collections: {
            contests: document.coll, statuses: document.collStatus,
            rounds: db.collection('contest.rounds'), answers: db.collection('contest.answers'),
            records: RecordModel.coll, teamStatuses: contestTeamStatus.coll,
        },
        logger,
    });
}

export async function unlockScoreboard(domainId: string, tid: ObjectId) {
    const tdoc = await document.get(domainId, document.TYPE_CONTEST, tid);
    if (!tdoc.lockAt || tdoc.unlocked) return;
    await edit(domainId, tid, { unlocked: true });
    await recalcStatus(domainId, tid);
}

interface ScoreboardViewer { user: Pick<TeachActor, 'own' | 'hasPerm'> }

export function canViewHiddenScoreboard(this: ScoreboardViewer, tdoc: Tdoc) {
    if (this.user.own(tdoc)) return true;
    if ((storedSetConfigOrNull(tdoc)?.purpose ?? tdoc.rule) === 'homework') return this.user.hasPerm(PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
    return this.user.hasPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
}

export function canShowRecord(this: ScoreboardViewer, tdoc: Tdoc, allowPermOverride = true) {
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        const now = new Date();
        if (
            config.publication === 'published'
            && (config.settings.scoreboard === 'live' || config.settings.scoreboard === 'after_end')
            && formalSetEnd(config.settings.late, tdoc.endAt) <= now
            && !isLocked(tdoc)
        ) return true;
    } else {
        if (!RULES[tdoc.rule]) throw new ValidationError('rule');
        if (RULES[tdoc.rule].showRecord(tdoc, new Date())) return true;
    }
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return true;
    return false;
}

export function canShowSelfRecord(this: ScoreboardViewer, tdoc: Tdoc, allowPermOverride = true) {
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (config.publication === 'published') return true;
    } else {
        if (!RULES[tdoc.rule]) throw new ValidationError('rule');
        if (RULES[tdoc.rule].showSelfRecord(tdoc, new Date())) return true;
    }
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return true;
    return false;
}

function feedbackUsesAfterDeadline(settings: SetSettings): boolean {
    const { objective, code } = settings.feedback;
    return objective.when === 'after_deadline' || code.when === 'after_deadline' || code.afterDeadline === 'full';
}

function resolveAfterDeadlineOpen(tdoc: Tdoc, now = new Date(), latch = true) {
    const { resolveContestAfterDeadlineState } = require('./exam-control') as typeof import('./exam-control');
    return resolveContestAfterDeadlineState(tdoc.domainId, tdoc.docId, now, tdoc, { latch });
}

function legacyRuleRequiresAfterDeadline(
    tdoc: Tdoc,
    check: (doc: Tdoc, at: Date) => boolean,
    now: Date,
): boolean {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime()) || now.getTime() < tdoc.endAt.getTime()) {
        return false;
    }
    const beforeEnd = new Date(tdoc.endAt.getTime() - 1);
    return !check(tdoc, beforeEnd);
}

/** Request handlers use these checks; legacy synchronous helpers remain available to templates. */
export async function canShowRecordForUser(this: { user: TeachActor }, tdoc: Tdoc, allowPermOverride = true, scope: 'list' | 'details' = 'details') {
    const { resolveTeachCapabilitiesForContestDoc } = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc);
    if (access.role === 'owner' || access.role === 'admin') return true;
    if (access.isCollaborator) {
        if (scope === 'list') {
            if (access.canViewGrades || access.canViewCode || access.canGrade || access.canRejudgeRecords) return true;
        } else if (access.canViewCode || access.canGrade || access.canRejudgeRecords) {
            return true;
        }
    }
    const config = storedSetConfigOrNull(tdoc);
    if (config?.settings.authorization && !isSetManager(tdoc, this.user)) {
        return config.publication === 'published' && canUseSetCapability(tdoc, this.user, scope === 'list' ? 'recordsList' : 'recordDetails');
    }
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return true;
    const now = new Date();
    if (config) {
        if (
            config.publication === 'published'
            && (config.settings.scoreboard === 'live' || config.settings.scoreboard === 'after_end')
            && formalSetEnd(config.settings.late, tdoc.endAt) <= now
            && !isLocked(tdoc)
        ) {
            return (await resolveAfterDeadlineOpen(tdoc, now)).open;
        }
        return false;
    }
    if (!RULES[tdoc.rule]) throw new ValidationError('rule');
    if (!RULES[tdoc.rule].showRecord(tdoc, now)) return false;
    if (legacyRuleRequiresAfterDeadline(tdoc, RULES[tdoc.rule].showRecord, now)) {
        return (await resolveAfterDeadlineOpen(tdoc, now)).open;
    }
    return true;
}

export async function canShowSelfRecordForUser(this: { user: TeachActor }, tdoc: Tdoc, allowPermOverride = true) {
    const { resolveTeachCapabilitiesForContestDoc } = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc);
    if (access.canView) return true;
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return canUseSetCapability(tdoc, this.user, 'selfRecords');
    const config = storedSetConfigOrNull(tdoc);
    if (!config) {
        if (!RULES[tdoc.rule]) throw new ValidationError('rule');
        const now = new Date();
        if (!RULES[tdoc.rule].showSelfRecord(tdoc, now)) return false;
        if (legacyRuleRequiresAfterDeadline(tdoc, RULES[tdoc.rule].showSelfRecord, now)) {
            if (!(await resolveAfterDeadlineOpen(tdoc, now)).open) return false;
        }
        return canUseSetCapability(tdoc, this.user, 'selfRecords');
    }
    return canShowSelfRecord.call(this, tdoc, allowPermOverride) && canUseSetCapability(tdoc, this.user, 'selfRecords');
}

export async function canShowScoreboardForUser(this: { user: TeachActor }, tdoc: Tdoc, allowPermOverride = true) {
    const { resolveTeachCapabilitiesForContestDoc } = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc);
    if (access.canViewGrades) return true;
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return canUseSetCapability(tdoc, this.user, 'scoreboard');
    const stored = storedSetConfigOrNull(tdoc);
    const now = new Date();
    if (stored) {
        const { scoreboard } = stored.settings;
        const formalEnd = formalSetEnd(stored.settings.late, tdoc.endAt);
        let open = false;
        if (scoreboard === 'live') open = now >= tdoc.beginAt;
        else if (scoreboard === 'after_end') open = now >= formalEnd && (await resolveAfterDeadlineOpen(tdoc, now)).open;
        else if (scoreboard === 'during_only') open = now >= tdoc.beginAt && now < formalEnd;
        if (!stored.publication || stored.publication !== 'published' || !open) return false;
        return canUseSetCapability(tdoc, this.user, 'scoreboard');
    }
    if (!RULES[tdoc.rule]) throw new ValidationError('rule');
    if (!RULES[tdoc.rule].showScoreboard(tdoc, now)) return false;
    if (legacyRuleRequiresAfterDeadline(tdoc, RULES[tdoc.rule].showScoreboard, now)) {
        if (!(await resolveAfterDeadlineOpen(tdoc, now)).open) return false;
    }
    return canUseSetCapability(tdoc, this.user, 'scoreboard');
}

export function canShowScoreboard(this: ScoreboardViewer, tdoc: Tdoc, allowPermOverride = true) {
    // `rule: 'contest'` is not a RULES key. A stored setConfig is the visibility source.
    const stored = storedSetConfigOrNull(tdoc);
    if (stored) {
        const now = new Date();
        const { scoreboard } = stored.settings;
        const formalEnd = formalSetEnd(stored.settings.late, tdoc.endAt);
        const open =
            scoreboard === 'live'
                ? now >= tdoc.beginAt
                : scoreboard === 'after_end'
                  ? now >= formalEnd
                  : scoreboard === 'during_only'
                    ? now >= tdoc.beginAt && now < formalEnd
                    : false;
        if (stored.publication === 'published' && open) return true;
    } else if (!RULES[tdoc.rule]) {
        throw new ValidationError('rule');
    } else if (RULES[tdoc.rule].showScoreboard(tdoc, new Date())) {
        return true;
    }
    if (allowPermOverride && canViewHiddenScoreboard.call(this, tdoc)) return true;
    return false;
}

export type TeamScoreboardEntry = contestTeamStatus.TeamScoreboardEntry;

export async function getTeamScoreboardEntries(tdoc: Tdoc): Promise<TeamScoreboardEntry[]> {
    if (getParticipationMode(tdoc) !== 'team' || !usesAcmScoring(tdoc)) throw new ValidationError('participationMode');
    const [teams, statuses] = await Promise.all([
        withContestTeamReadBoundary(tdoc.domainId, tdoc.docId, () => collTeam.find({ domainId: tdoc.domainId, contestId: tdoc.docId }).toArray()),
        contestTeamStatus.getMulti(tdoc.domainId, tdoc.docId).toArray(),
    ]);
    return contestTeamStatus.mergeScoreboardEntries(tdoc, teams, statuses);
}

type AcmGradeStatus = Partial<Pick<contestTeamStatus.TeamContestStatusDoc, 'journal' | 'detail' | 'display' | 'accept' | 'time'>>;
type GradeParticipant = Pick<SetScoreboardInputRow, 'uid' | 'uname' | 'team' | 'unrank'> & {
    status: AcmGradeStatus;
    teamId?: ObjectId;
};

function legacyAcmHistory(
    tdoc: Tdoc, status: AcmGradeStatus, participant: string, { lockAt, requireJournal }: { lockAt?: Date; requireJournal?: boolean },
) {
    const journal = status.journal === undefined ? [] : status.journal;
    const detail: AcmGradeStatus['detail'] = lockAt ? status.display : status.detail;
    const hasResult = Object.keys(detail ?? {}).length > 0 || (requireJournal && Object.keys(status.display ?? {}).length > 0)
        || (status.accept !== undefined && status.accept !== 0) || (status.time !== undefined && status.time !== 0);
    const invalidJournal = () => new ValidationError('scores', null, localizedErrorText`${participant} 的旧赛提交日志缺失或无效，无法核对 ACM 成绩。`);
    if (!Array.isArray(journal) || (requireJournal && hasResult && !journal.length)) throw invalidJournal();
    const problemStats: ParticipantProblemCounts = new Map();
    for (const pid of tdoc.pids) {
        problemStats.set(pid, hasResult && !journal.length ? 'incomplete' : { nAccept: 0, nSubmit: 0 });
    }
    const submissions = new Map<string, contestTeamStatus.TeamContestJournalEntry>();
    for (const entry of journal) {
        if (!(entry?.rid instanceof ObjectId) || !Number.isSafeInteger(entry.pid) || !Number.isSafeInteger(entry.status)) throw invalidJournal();
        if (lockAt && entry.rid.getTimestamp() > lockAt) continue;
        const rid = entry.rid.toHexString();
        if (submissions.has(rid)) throw invalidJournal();
        submissions.set(rid, entry);
        countSetSubmission(problemStats, entry.pid, entry.status);
    }
    for (const [pid, item] of Object.entries(detail ?? {})) {
        if (lockAt && !item.rid && item.npending) continue;
        const entry = item.rid instanceof ObjectId && submissions.get(item.rid.toHexString());
        if (entry && entry.pid === Number(pid) && entry.status === item.status) continue;
        if (requireJournal) throw invalidJournal();
        problemStats.set(Number(pid), 'incomplete');
    }
    if (typeof status.accept === 'number' && status.accept > 0 && journal.length) {
        // A solved total can outlive both the submission and its detail. Other problems may still have complete counts.
        const unattributed = tdoc.pids.filter((pid) => {
            const counts = problemStats.get(pid);
            return detail?.[pid]?.status !== STATUS.STATUS_ACCEPTED && (typeof counts !== 'object' || !counts.nAccept);
        });
        if (status.accept > tdoc.pids.length - unattributed.length) {
            if (requireJournal) throw invalidJournal();
            for (const pid of unattributed) problemStats.set(pid, 'incomplete');
        }
    }
    return { problemStats, journal, empty: !hasResult && !journal.length };
}

function legacyAcmGrade(tdoc: Tdoc, { uid, uname, team, unrank, status }: GradeParticipant, locked: boolean): SetBoardParticipant {
    const participant = team?.memberUids.length === 0 ? '参赛队伍' : uname;
    const { problemStats, journal, empty } = legacyAcmHistory(tdoc, status, participant, { requireJournal: locked });
    const result: AcmGradeStatus = locked ? RULES.acm.stat({ ...tdoc, unlocked: true },
        sortContestJournal(journal, getParticipationMode(tdoc))) : status;
    const accept = empty ? 0 : result.accept;
    const time = empty ? 0 : result.time;
    if (typeof accept !== 'number' || !Number.isSafeInteger(accept) || accept < 0
        || typeof time !== 'number' || !Number.isFinite(time) || time < 0) {
        throw new ValidationError('scores', null, localizedErrorText`${participant} 的旧赛通过数或罚时缺失或无效，无法核对 ACM 成绩。`);
    }
    const detail = Object.fromEntries(Object.entries(result.detail ?? {}).map(([pid, item]) =>
        [pid, { ...item, score: item.status === STATUS.STATUS_ACCEPTED ? 1 : 0 }]));
    return { uid, uname, team, unrank, detail, score: accept, accept, time, problemStats };
}

/** The teaching route supplies the authorized accounts. Public board filters never determine a teacher's grades. */
export async function getTeachGradeBoard(tdoc: Tdoc, accounts: ReadonlyMap<number, string>, withRoster: boolean) {
    const configured = storedSetConfigOrNull(tdoc);
    if (!configured && tdoc.rule !== 'acm') throw new ValidationError('scores');
    const locked = !configured && isLocked(tdoc);
    const practiceRounds = new Map<number, ObjectId | null>();
    const roundTimes = new Map<number, { startedAt: Date | null; closedAt: Date | null }>();
    const partialTeams = new Map<string, { teamId: string; name: string; memberUids: number[]; revision: number }>();
    let participants: GradeParticipant[];
    if (getParticipationMode(tdoc) === 'team') {
        const entries = await getTeamScoreboardEntries(tdoc);
        participants = [];
        for (const { team, status, unrank } of entries) {
            if (!team.active) continue;
            const teamId = team.teamId.toHexString();
            const memberUids = withRoster ? team.memberUids : team.memberUids.filter((uid) => accounts.has(uid));
            if (memberUids.length && memberUids.length !== team.memberUids.length) {
                // A changed lineup must invalidate the preview even when the changed member has not attended.
                if (!Number.isSafeInteger(team.revision)) throw new ValidationError('teamRevision');
                partialTeams.set(teamId, { teamId, name: team.name, memberUids, revision: team.revision });
            }
            participants.push({
                uid: team.captainUid, uname: team.name, teamId: team.teamId, unrank, status,
                team: { teamId, name: team.name, captainUid: team.captainUid, memberUids },
            });
        }
    } else {
        const fields = configured ? { uid: 1, unrank: 1 }
            : { uid: 1, unrank: 1, journal: 1, detail: 1, accept: 1, time: 1, ...(locked && { display: 1 }) };
        const statuses = await getMultiStatus(tdoc.domainId, { docId: tdoc.docId, uid: { $in: [...accounts.keys()] }, attend: 1 })
            .project<AcmGradeStatus & { uid: number; unrank?: boolean }>(fields).toArray();
        const byUid = new Map(statuses.map((status) => [status.uid, status]));
        participants = [...accounts].map(([uid, uname]) => {
            const status = byUid.get(uid);
            if (!status) throw new ValidationError('participants', null, localizedErrorText`成绩名单已变化，请重新打开成绩页。`);
            return { uid, uname, unrank: isContestUnofficial(status.unrank), status };
        });
    }
    let scores: SetBoardParticipant[];
    if (configured) {
        const { participantKey, readSetScoreboardParticipants } = require('./set-round') as typeof import('./set-round');
        const keys = participants.map(({ uid, teamId }) => participantKey(uid, teamId));
        const results = await readSetScoreboardParticipants(tdoc, keys);
        scores = participants.map(({ uid, uname, team, unrank }, index) => {
            const score = results.get(keys[index]);
            if (!score) throw new Error(`set_scoreboard_participant_missing:${keys[index]}`);
            if (!team) {
                practiceRounds.set(uid, score.setRoundId);
                roundTimes.set(uid, { startedAt: score.setRoundStartedAt, closedAt: score.setRoundClosedAt });
            }
            return { ...score, uid, uname, team, unrank, formalSubmitted: score.setRoundId !== null };
        });
    } else {
        scores = participants.map((participant) => legacyAcmGrade(tdoc, participant, locked));
    }
    // Absent teams affect the official rank, but not the visible rows or their aggregate counts.
    for (const score of scores) {
        if (score.team?.memberUids.length === 0) score.problemStats = new Map();
    }
    const pdict: Record<number, Partial<ProblemCounts>> = Object.fromEntries(tdoc.pids.map((pid) => [pid, {}]));
    const ranked = setScoreboardWithCounts(tdoc.pids, scores, pdict, configured?.settings.codePolicy ?? 'acm', true);
    const rows = ranked.filter((row) => row[1].team?.memberUids.length !== 0);
    for (const row of rows) {
        for (const cell of row) {
            if (cell.type === 'record') delete cell.raw;
            const team = cell.team?.teamId && partialTeams.get(cell.team.teamId);
            if (team) {
                cell.raw = team.memberUids[0];
                cell.team = team;
            }
        }
    }
    return { rows, pdict, practiceRounds, roundTimes };
}

export async function getAcmGradeRows(tdoc: Tdoc, accounts: ReadonlyMap<number, string>, withRoster: boolean) {
    if (!usesAcmScoring(tdoc)) throw new ValidationError('scores');
    return (await getTeachGradeBoard(tdoc, accounts, withRoster)).rows;
}

function teamScoreboardName(team: ContestTeamDoc, udict: BaseUserDict, showDisplayName: boolean): string {
    const display = (uid: number) => {
        const udoc = udict[uid];
        if (!udoc) return `UID ${uid}`;
        const displayName = udoc.displayName?.trim();
        return showDisplayName && displayName && displayName !== udoc.uname ? `${displayName} (${udoc.uname})` : udoc.uname;
    };
    return `${team.name}\nCaptain: ${display(team.captainUid)}\nMembers: ${team.memberUids.map(display).join(' / ')}`;
}

async function setScoreboardReadOptions(tdoc: Tdoc, settings: SetSettings, config: ScoreboardConfig, privileged: boolean): Promise<import('./set-round').SetScoreReadOptions> {
    const now = new Date();
    const cutoff = isLocked(tdoc, now) && !config.revealLocked ? tdoc.lockAt : undefined;
    if (privileged) return { cutoff };
    const [facts, afterDeadline] = await Promise.all([
        loadSetProblemFacts(problem, tdoc.domainId, tdoc.pids),
        feedbackUsesAfterDeadline(settings) ? resolveAfterDeadlineOpen(tdoc, now) : Promise.resolve(null),
    ]);
    const formalEnd = formalSetEnd(settings.late, tdoc.endAt);
    return { cutoff, visibility: (round, pid) => {
        const fact = facts.get(pid);
        if (!fact) throw new ValidationError('pid');
        const deadline = roundEffectiveEnd(settings, formalEnd, round);
        const closedAt = round.closedAt ?? (deadline <= now ? deadline : null);
        return getSetResultVisibility(settings, fact, {
            now,
            endAt: formalEnd,
            roundClosedAt: closedAt,
            ...(afterDeadline ? { afterDeadlineOpen: afterDeadline.open } : {}),
        });
    } };
}

async function getTeamScoreboard(
    this: Handler,
    tdoc: Tdoc,
    config: ScoreboardConfig,
    pdict: ProblemDict,
    columnPids = tdoc.pids,
): Promise<[ScoreboardRow[], BaseUserDict]> {
    const setConfig = storedSetConfigOrNull(tdoc);
    if (setConfig) {
        const { resolveTeachCapabilitiesForContestDoc } = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
        const teachAccess = (this as { teachAccess?: import('../lib/teach-permissions').ResolvedTeachAccess }).teachAccess
            ?? (await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc));
        const canViewGrades = isSetManager(tdoc, this.user) || teachAccess.canViewGrades;
        const canViewHidden = canViewGrades || canViewHiddenScoreboard.call(this, tdoc);
        const { participantKey, readSetScoreboardParticipants } = require('./set-round') as typeof import('./set-round');
        const options = await setScoreboardReadOptions(tdoc, setConfig.settings, config, canViewHidden);
        const [teams, statuses] = await Promise.all([
            withContestTeamReadBoundary(tdoc.domainId, tdoc.docId, () => collTeam.find({ domainId: tdoc.domainId, contestId: tdoc.docId }).toArray()),
            contestTeamStatus.getMulti(tdoc.domainId, tdoc.docId).toArray(),
        ]);
        const statusByTeam = new Map(statuses.map((status) => [status.teamId.toHexString(), status]));
        const scoreboardTeams = teams.filter((team) => team.active || statusByTeam.has(team.teamId.toHexString()));
        const memberUids = Array.from(new Set(scoreboardTeams.flatMap((team) => team.memberUids)));
        const teamKeys = scoreboardTeams.map((team) => participantKey(team.captainUid, team.teamId));
        const [udict, scoresByKey] = await Promise.all([
            UserModel.getListForRender(tdoc.domainId, memberUids, config.showDisplayName ? ['displayName'] : []),
            readSetScoreboardParticipants(tdoc, teamKeys, options),
        ]);
        const scores: SetBoardParticipant[] = scoreboardTeams.map((team, index) => {
            const score = scoresByKey.get(teamKeys[index]);
            if (!score) throw new Error(`set_scoreboard_participant_missing:${teamKeys[index]}`);
            return {
                ...score,
                uid: team.captainUid,
                uname: team.name,
                unrank: team.unrank === true,
                team: {
                    teamId: team.teamId.toHexString(),
                    name: team.name,
                    captainUid: team.captainUid,
                    memberUids: team.memberUids,
                },
            };
        });
        const rows = setScoreboardWithCounts(columnPids, scores, pdict, setConfig.settings.codePolicy, canViewGrades);
        return [rows, udict];
    }
    const entries = await getTeamScoreboardEntries(tdoc);
    const memberUids = Array.from(new Set(entries.flatMap(({ team }) => team.memberUids)));
    const udict = await UserModel.getListForRender(tdoc.domainId, memberUids, config.showDisplayName ? ['displayName'] : []);
    const ranked = await db.ranked(entries, (left, right) => left.status.accept === right.status.accept && left.status.time === right.status.time);
    const first = contestTeamStatus.firstAcceptedRidByProblem(
        entries.map((entry) => entry.status),
        STATUS.STATUS_ACCEPTED,
    );
    const ruleConfig = { ...config, showDisplayName: false };
    const columns = await RULES.acm.scoreboardHeader(ruleConfig, this.translate.bind(this), tdoc, pdict);
    columns[1] = { type: 'string', value: this.translate('Team') };
    const rows: ScoreboardRow[] = [columns];
    for (const [rank, entry] of ranked) {
        const captain = udict[entry.team.captainUid] || ({ uname: `UID ${entry.team.captainUid}` } as any);
        const row = await RULES.acm.scoreboardRow(
            ruleConfig,
            this.translate.bind(this),
            tdoc,
            pdict,
            captain,
            rank,
            { ...entry.status, uid: entry.team.captainUid },
            { first },
        );
        row[1] = {
            type: 'string',
            value: teamScoreboardName(entry.team, udict, config.showDisplayName),
            raw: entry.team.teamId,
            team: {
                name: entry.team.name,
                captainUid: entry.team.captainUid,
                memberUids: entry.team.memberUids,
            },
        };
        row.raw = {
            teamId: entry.team.teamId,
            captainUid: entry.team.captainUid,
            memberUids: entry.team.memberUids,
        };
        rows.push(row);
    }
    return [rows, udict];
}

async function individualScoreboard(
    translate: (text: string) => string,
    domainId: string,
    tid: ObjectId,
    tdoc: Tdoc,
    pdict: ProblemDict,
    config: ScoreboardConfig,
    viewerUid?: number,
    privileged = false,
    columnPids = tdoc.pids,
    showRowCounts = false,
    practiceRounds?: Map<number, ObjectId | null>,
): Promise<[ScoreboardRow[], BaseUserDict]> {
    const setConfig = storedSetConfigOrNull(tdoc);
    if (setConfig) {
        const { participantKey, readSetScoreboardParticipants } = require('./set-round') as typeof import('./set-round');
        const options = await setScoreboardReadOptions(tdoc, setConfig.settings, config, privileged);
        const statuses = await getMultiStatus(domainId, { docId: tid, uid: { $gt: 1 }, attend: 1 }).project({ _id: 0, uid: 1, unrank: 1 }).toArray();
        const participantKeys = statuses.map((tsdoc) => participantKey(tsdoc.uid));
        const [udict, scoresByKey] = await Promise.all([
            UserModel.getListForRender(
                domainId,
                statuses.map((tsdoc) => tsdoc.uid),
                config.showDisplayName ? ['displayName'] : [],
            ),
            readSetScoreboardParticipants(tdoc, participantKeys, options),
        ]);
        const scores: SetBoardParticipant[] = statuses.map((tsdoc, index) => {
            const score = scoresByKey.get(participantKeys[index]);
            if (!score) throw new Error(`set_scoreboard_participant_missing:${participantKeys[index]}`);
            practiceRounds?.set(tsdoc.uid, score.setRoundId);
            const udoc = udict[tsdoc.uid];
            const baseName = udoc?.uname || `UID ${tsdoc.uid}`;
            const displayName = udoc?.displayName?.trim();
            const participantName = config.isExport && config.showDisplayName && displayName && displayName !== udoc?.uname
                ? `${displayName} (${baseName})`
                : baseName;
            return { ...score, uid: tsdoc.uid, uname: participantName, unrank: tsdoc.unrank === true };
        });
        const rows = setScoreboardWithCounts(columnPids, scores, pdict, setConfig.settings.codePolicy, showRowCounts);
        return [rows, udict];
    }
    if (config.setPracticeColumns && tdoc.rule === 'exam') tdoc = { ...tdoc, pids: columnPids };
    const rule = RULES[tdoc.rule];
    if (!config.revealLocked || !isLocked(tdoc) || !supportsLockedRealtime(tdoc.rule)) {
        const cursor = getMultiStatus(domainId, { docId: tid }).sort(rule.statusSort);
        if (!config.showSelfResults || config.isExport || tdoc.rule !== 'ioi' || !isLocked(tdoc) || !viewerUid) {
            return rule.scoreboard(config, translate, tdoc, pdict, cursor);
        }
        // Rank the frozen snapshot first. Personal results never enter the public
        // comparator, problem counters, or first-blood calculation.
        const stored = await cursor.toArray();
        const [rows, udict] = await rule.scoreboard(config, translate, tdoc, pdict, stored as any);
        const ownStatus = stored.find((status) => status.uid === viewerUid && status.attend);
        if (!ownStatus) return [rows, udict];
        const ownRow = rows.slice(1).find((row) => row.some((cell) => cell.type === 'user' && cell.raw === viewerUid));
        if (!ownRow || !udict[viewerUid]) throw new Error('Frozen scoreboard is missing the current participant.');
        const liveConfig = { ...config };
        delete liveConfig.lockAt;
        const ownProblems = Object.fromEntries(Object.entries(pdict).map(([pid, problemDoc]) => [pid, { ...problemDoc }]));
        const liveRow = await rule.scoreboardRow(
            liveConfig,
            translate,
            tdoc,
            ownProblems,
            udict[viewerUid],
            0,
            projectContestStatus(rule, tdoc, ownStatus, 'live'),
        );
        for (let column = 0; column < ownRow.length; column++) {
            if (!['record', 'records', 'total_score', 'solved', 'time'].includes(ownRow[column].type)) continue;
            if (liveRow[column]?.type !== ownRow[column].type) throw new Error('Personal scoreboard columns do not match the frozen board.');
            ownRow[column] = { ...liveRow[column], style: ownRow[column].style, selfVisible: true };
        }
        return [rows, udict];
    }
    const stored = await getMultiStatus(domainId, { docId: tid }).toArray();
    const paper = usesLegacyPaperLock(tdoc);
    const liveDocs = stored.map((tsdoc) => paper
        ? { ...tsdoc, ...replayFrozenScores(tdoc, rule, tsdoc) }
        : projectContestStatus(rule, tdoc, tsdoc, 'live')).sort(compareByStatusSort(rule.statusSort));
    const frozenDocs = stored.map((tsdoc) => projectContestStatus(rule, tdoc, tsdoc, 'frozen')).sort(compareByStatusSort(rule.statusSort));
    const liveConfig: ScoreboardConfig = { ...config, revealLocked: false };
    delete liveConfig.lockAt;
    const [frozenRows] = await rule.scoreboard(
        { ...config, revealLocked: false, lockAt: tdoc.lockAt },
        translate,
        tdoc,
        pdict,
        frozenDocs as any,
    );
    const [liveRows, udict] = await rule.scoreboard(liveConfig, translate, tdoc, pdict, liveDocs as any);
    markStudentDivergence(liveRows, frozenRows);
    return [liveRows, udict];
}

export async function getScoreboardStudentNames(tdoc: Tdoc, uids: number[]): Promise<Record<string, string>> {
    if (!storedSetConfigOrNull(tdoc)?.settings.experience?.showDisplayName || !uids.length) return {};
    const students = await studentDirectory().findStudentsByUserIds(tdoc.domainId, uids);
    return Object.fromEntries(Object.entries(students).map(([uid, student]) => [uid, student.realName]));
}

export async function listUnlockedSetRoundIds(domainId: string, tid: ObjectId): Promise<ObjectId[]> {
    const rows = await db.collection('contest.rounds')
        .find({ domainId, tid, 'legacy.scoreLocked': { $ne: true } }, { projection: { _id: 1 } })
        .toArray();
    return rows.map((row) => row._id).filter((id): id is ObjectId => id instanceof ObjectId);
}

export async function getScoreboard(
    this: Handler,
    domainId: string,
    tid: ObjectId,
    config: ScoreboardConfig,
): Promise<[Tdoc, ScoreboardRow[], BaseUserDict, ProblemDict]> {
    const startedAt = Date.now();
    const tdoc = await get(domainId, tid);
    if (!await canShowScoreboardForUser.call(this, tdoc)) throw new ContestScoreboardHiddenError(tid);
    const setConfig = storedSetConfigOrNull(tdoc);
    const manager = setConfig
        ? isSetManager(tdoc, this.user)
        : this.user.own(tdoc) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(tdoc.rule === 'homework' ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST);
    const { resolveTeachCapabilitiesForContestDoc } = require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
    const teachAccess = (this as { teachAccess?: import('../lib/teach-permissions').ResolvedTeachAccess }).teachAccess
        ?? (await resolveTeachCapabilitiesForContestDoc(domainId, this.user, tdoc));
    const canViewGrades = manager || teachAccess.canViewGrades;
    const canViewHidden = canViewGrades || canViewHiddenScoreboard.call(this, tdoc);
    const canViewRoster = manager || teachAccess.canViewRoster || (typeof this.user.hasPerm === 'function' && this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO));
    const now = new Date();
    const needsAfterDeadline = (practicePurpose(tdoc) && getParticipationMode(tdoc) !== 'team')
        || (!setConfig && getPostContestPracticeState(tdoc, null, now).supported);
    const afterDeadline = needsAfterDeadline ? await resolveAfterDeadlineOpen(tdoc, now, !canViewGrades) : null;
    const practiceBoard = practicePurpose(tdoc) && getParticipationMode(tdoc) !== 'team'
        && Boolean(afterDeadline?.open) && (!isLocked(tdoc) || config.revealLocked);
    if (afterDeadline) config = { ...config, afterDeadlineOpen: afterDeadline.open } as ScoreboardConfig;
    const practiceAccess = practiceBoard && !canViewGrades ? require('../lib/set-practice') as typeof import('../lib/set-practice') : null;
    const practicePaper = practiceAccess ? await practiceAccess.practicePaperFor(this, tdoc, now, undefined, { afterDeadline: afterDeadline ?? undefined }) : null;
    let visiblePracticePids = practicePaper?.pids;
    if (setConfig?.settings.draw.enabled && practicePaper && !canViewHidden) {
        const { createParticipantScoreReader, scoringRoundPapers } = require('./set-round') as typeof import('./set-round');
        const maskedOptions = await setScoreboardReadOptions(tdoc, setConfig.settings, config, false);
        const maskedRoundId = (await createParticipantScoreReader(tdoc, maskedOptions)(this.user._id)).setRoundId;
        if (!maskedRoundId) visiblePracticePids = [];
        else if (maskedRoundId.toHexString() !== practicePaper.key) {
            const [maskedRound] = await scoringRoundPapers(domainId, tid, [maskedRoundId]);
            visiblePracticePids = maskedRound ? activePaperPids(maskedRound.paperPids, tdoc.setPoints) : [];
        }
    }
    const legacyDraw = !setConfig && tdoc.rule === 'exam' && readExamPaperQuotas(tdoc.examPaperQuotas) !== null;
    const legacyStatus = legacyDraw && !canViewGrades ? await getStatus(domainId, tid, this.user._id) : null;
    const visibleTdoc = await projectCurrentSetTdoc(tdoc, this.user._id, canViewGrades, legacyStatus, visiblePracticePids);
    const pdict = await problem.getList(domainId, visibleTdoc.pids, true, true, [...problem.PROJECTION_CONTEST_DETAIL, 'problemKind']);
    if (setConfig && !canViewRoster) config = { ...config, showDisplayName: false };
    if (practiceBoard && (!legacyDraw || canViewGrades || practicePaper)) config = { ...config, setPracticeColumns: true };
    const practiceRounds = practiceBoard ? new Map<number, ObjectId | null>() : undefined;
    const scoreStartedAt = Date.now();
    const readBoard = () =>
        getParticipationMode(tdoc) === 'team'
            ? getTeamScoreboard.call(this, tdoc, config, pdict, visibleTdoc.pids)
            : individualScoreboard(this.translate.bind(this), domainId, tid, tdoc, pdict, config, this.user._id, canViewHidden, visibleTdoc.pids, canViewGrades, practiceRounds);
    const [rows, udict] = setConfig ? await readBoard() : await withLegacyGradeRead(tdoc, readBoard);
    const scoreMs = Date.now() - scoreStartedAt;
    await bus.parallel('contest/scoreboard', visibleTdoc, rows, udict, pdict);
    if (setConfig ? setConfig.settings.codePolicy !== 'acm' : readExamPaperQuotas(tdoc.examPaperQuotas) === null) {
        annotateScoreboardPercentages(tdoc, rows, pdict);
    }
    if (practiceRounds) {
        const { attachPracticeScores } = require('../lib/set-practice-board') as typeof import('../lib/set-practice-board');
        await attachPracticeScores(tdoc, rows, udict, pdict, practiceRounds, { afterDeadline: afterDeadline ?? undefined });
    }
    if (setConfig && !canViewRoster) {
        for (const entry of Object.values(udict)) entry.displayName = entry.uname;
    }
    if (setConfig && !canViewRoster && setConfig.settings.experience?.showDisplayName) {
        const names = await getScoreboardStudentNames(tdoc, Object.keys(udict).map(Number));
        for (const [uid, name] of Object.entries(names)) {
            if (udict[uid]) udict[uid] = { ...udict[uid], displayName: name };
        }
        for (const row of rows.slice(1)) {
            const cell = row.find((item) => item.type === 'user');
            const name = cell && names[String(cell.raw)];
            if (cell && name && !cell.team) cell.value = name;
        }
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= 500) {
        logger.warn('Slow scoreboard domain=%s tid=%s rows=%d problems=%d scoreMs=%d elapsedMs=%d',
            domainId, tid, rows.length - 1, visibleTdoc.pids.length, scoreMs, elapsed);
    }
    return [visibleTdoc, setConfig && !canViewGrades && setConfig.settings.experience?.hideTotalScore ? hideSetScoreboardTotals(rows) : rows, udict, pdict];
}

export function addClarification(domainId: string, tid: ObjectId, owner: number, content: string, ip: string, subject = 0) {
    return document.add(domainId, content, owner, document.TYPE_CONTEST_CLARIFICATION, null, document.TYPE_CONTEST, tid, { ip, subject });
}

export function addClarificationReply(domainId: string, did: ObjectId, owner: number, content: string, ip: string) {
    return document.push(domainId, document.TYPE_CONTEST_CLARIFICATION, did, 'reply', { content, owner, ip });
}

export function getClarification(domainId: string, did: ObjectId) {
    return document.get(domainId, document.TYPE_CONTEST_CLARIFICATION, did);
}

export function getMultiClarification(domainId: string, tid: ObjectId, owner?: number) {
    return document
        .getMulti(domainId, document.TYPE_CONTEST_CLARIFICATION, {
            parentType: document.TYPE_CONTEST,
            parentId: tid,
            ...(typeof owner === 'number' ? { owner: { $in: [owner, 0] } } : {}),
        })
        .sort('_id', -1)
        .toArray();
}

export interface ApplyProjectionPreloaded {
    records?: ReadonlyMap<string, Partial<RecordDoc> | null>;
    problemFacts?: ReadonlyMap<number, SetProblemFact>;
    rounds?: ReadonlyMap<string, import('./set-round').RoundDoc | null>;
    now?: Date;
    afterDeadlineOpen?: boolean;
}

export async function applyProjectionBatch<T extends RecordDoc = RecordDoc>(
    tdoc: Tdoc,
    items: readonly T[],
    udoc: User,
    preloaded?: ApplyProjectionPreloaded,
): Promise<T[]> {
    const config = storedSetConfigOrNull(tdoc);
    if (!config) {
        if (!RULES[tdoc.rule]) throw new ValidationError('rule');
        const privileged = udoc.own(tdoc) || udoc.hasPerm(PERM.PERM_EDIT_CONTEST);
        let projectionTdoc = tdoc;
        if (!privileged && isDone(tdoc) && ['acm', 'oi', 'ledo', 'strictioi'].includes(tdoc.rule)) {
            const now = preloaded?.now ?? new Date();
            const afterDeadlineOpen = preloaded?.afterDeadlineOpen !== undefined
                ? preloaded.afterDeadlineOpen
                : (await resolveAfterDeadlineOpen(tdoc, now)).open;
            if (!afterDeadlineOpen) {
                projectionTdoc = { ...tdoc, endAt: new Date(Math.max(Date.now(), now.getTime()) + 60_000) };
            }
        }
        return items.map((item) => RULES[tdoc.rule].applyProjection(projectionTdoc, item, udoc) as T);
    }
    if (udoc.own(tdoc) || udoc.hasPerm(PERM.PERM_EDIT_CONTEST)) return [...items];
    if (!items.length) return [];

    const recordsById = new Map<string, Partial<RecordDoc> | null>(preloaded?.records ?? []);
    const missingRidsByHex = new Map<string, ObjectId>();
    for (const item of items) {
        if (item?.setRoundId) continue;
        const rid = (item as RecordDoc & { rid?: ObjectId })?.rid;
        if (rid instanceof ObjectId) {
            const hex = rid.toHexString();
            if (!recordsById.has(hex) && !missingRidsByHex.has(hex)) {
                missingRidsByHex.set(hex, rid);
            }
        }
    }
    if (missingRidsByHex.size) {
        const missingRids = [...missingRidsByHex.values()];
        if (typeof RecordModel.getList === 'function') {
            const fetched = await RecordModel.getList(
                tdoc.domainId,
                missingRids,
                ['_id', 'pid', 'contest', 'setRoundId', 'contestTeamId', 'uid'],
            );
            for (const hex of missingRidsByHex.keys()) {
                recordsById.set(hex, fetched[hex] ?? null);
            }
        } else {
            const fetched = await Promise.all(
                missingRids.map(async (rid) => [rid.toHexString(), await RecordModel.get(tdoc.domainId, rid)] as const),
            );
            for (const [hex, doc] of fetched) recordsById.set(hex, doc ?? null);
        }
    }

    const canonicals: Array<Partial<RecordDoc> | null> = [];
    const problemFacts = new Map<number, SetProblemFact>(preloaded?.problemFacts ?? []);
    const roundsById = new Map<string, import('./set-round').RoundDoc | null>(preloaded?.rounds ?? []);
    const missingPids = new Set<number>();
    const missingRoundIdsByHex = new Map<string, ObjectId>();

    for (const item of items) {
        const rid = (item as RecordDoc & { rid?: ObjectId })?.rid;
        const canonical: Partial<RecordDoc> | null = item?.setRoundId
            ? item
            : rid instanceof ObjectId
              ? (recordsById.get(rid.toHexString()) ?? null)
              : item;
        canonicals.push(canonical);
        if (!canonical?.pid) continue;
        if (canonical.contest && !canonical.contest.equals(tdoc.docId)) {
            throw new ValidationError('contest');
        }
        if (!problemFacts.has(canonical.pid)) missingPids.add(canonical.pid);
        if (canonical.setRoundId) {
            const roundHex = canonical.setRoundId.toHexString();
            if (!roundsById.has(roundHex) && !missingRoundIdsByHex.has(roundHex)) {
                missingRoundIdsByHex.set(roundHex, canonical.setRoundId);
            }
        }
    }

    const [loadedFacts, loadedRounds] = await Promise.all([
        missingPids.size ? loadSetProblemFacts(problem, tdoc.domainId, [...missingPids]) : Promise.resolve(null),
        missingRoundIdsByHex.size
            ? db
                  .collection<import('./set-round').RoundDoc>('contest.rounds')
                  .find({
                      _id: { $in: [...missingRoundIdsByHex.values()] },
                      domainId: tdoc.domainId,
                      tid: tdoc.docId,
                  })
                  .toArray()
            : Promise.resolve([]),
    ]);
    if (loadedFacts) {
        for (const [pid, fact] of loadedFacts) problemFacts.set(pid, fact);
    }
    if (missingRoundIdsByHex.size) {
        for (const round of loadedRounds) {
            roundsById.set(round._id.toHexString(), round);
        }
        for (const hex of missingRoundIdsByHex.keys()) {
            if (!roundsById.has(hex)) roundsById.set(hex, null);
        }
    }

    const now = preloaded?.now ?? new Date();
    const afterDeadlineOpen = preloaded?.afterDeadlineOpen !== undefined
        ? preloaded.afterDeadlineOpen
        : feedbackUsesAfterDeadline(config.settings)
            ? (await resolveAfterDeadlineOpen(tdoc, now)).open
            : undefined;
    const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
    return items.map((rdoc, index) => {
        const output = { ...rdoc };
        delete output.scoreCancellation;
        delete output.setCodeOperation;
        delete output.setAutoSaveId;
        delete output.setAutoSaveHash;
        const canonical = canonicals[index];
        let visible = { score: false, verdict: false, details: false };
        if (canonical?.pid) {
            const fact = problemFacts.get(canonical.pid);
            if (!fact) throw new ValidationError('pid');
            let round: import('./set-round').RoundDoc | null = null;
            if (canonical.setRoundId) {
                const expectedParticipantKey = canonical.contestTeamId
                    ? `t:${canonical.contestTeamId.toHexString()}`
                    : `u:${canonical.uid}`;
                const candidate = roundsById.get(canonical.setRoundId.toHexString()) ?? null;
                if (
                    !candidate
                    || candidate.domainId !== tdoc.domainId
                    || !candidate.tid.equals(tdoc.docId)
                    || candidate.participantKey !== expectedParticipantKey
                ) {
                    throw new ValidationError('round');
                }
                round = candidate;
            }
            const deadline = round ? roundEffectiveEnd(config.settings, formalEnd, round) : null;
            const closedAt = round?.closedAt ?? (deadline && deadline <= now ? deadline : null);
            visible = getSetResultVisibility(config.settings, fact, {
                now,
                endAt: formalEnd,
                roundClosedAt: closedAt,
                ...(afterDeadlineOpen !== undefined ? { afterDeadlineOpen } : {}),
            });
        }
        if (!visible.score) {
            delete output.score;
            delete output.judgeMaxScore;
        }
        if (!visible.verdict) {
            delete output.status;
            if (visible.score) {
                output.judging = [
                    STATUS.STATUS_WAITING,
                    STATUS.STATUS_FETCHED,
                    STATUS.STATUS_COMPILING,
                    STATUS.STATUS_JUDGING,
                ].includes(rdoc.status);
            }
        }
        if (!visible.details) {
            for (const field of [
                'time',
                'memory',
                'progress',
                'subtasks',
                'judgeAt',
                'judger',
                'accept',
                'penalty',
                'real',
                'penaltyScore',
                'naccept',
                'npending',
                'manualGrade',
            ]) {
                delete output[field];
            }
            output.testCases = [];
            output.judgeTexts = [];
            output.compilerTexts = [];
        }
        return output;
    });
}

export async function applyProjection(
    tdoc: Tdoc,
    rdoc: RecordDoc,
    udoc: User,
    preloaded?: ApplyProjectionPreloaded,
): Promise<RecordDoc> {
    const [projected] = await applyProjectionBatch(tdoc, [rdoc], udoc, preloaded);
    return projected;
}

/** Database status filters must not become an oracle for a concealed verdict. */
export async function canFilterRecordStatus(tdoc: Tdoc, privileged: boolean, pid?: number): Promise<boolean> {
    const config = storedSetConfigOrNull(tdoc);
    if (!config || privileged) return true;
    const now = new Date();
    const pids = pid === undefined ? tdoc.pids : [pid];
    if (!pids.length) return true;
    const uniquePids = Array.from(new Set(pids));
    let pdict: ProblemDict;
    try {
        pdict = await problem.getList(tdoc.domainId, uniquePids, true, true, ['docId', 'problemKind', 'config'], true);
    } catch (error) {
        if (error instanceof ProblemNotFoundError) throw new ValidationError('pid');
        throw error;
    }
    const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
    const afterDeadlineOpen = now >= formalEnd ? (await resolveAfterDeadlineOpen(tdoc, now)).open : false;
    for (const problemId of uniquePids) {
        const pdoc = pdict[problemId];
        if (!pdoc) throw new ValidationError('pid');
        const visibility = getSetResultVisibility(config.settings,
            setProblemFact({ ...pdoc, config: parseProblemConfigObject(pdoc) }),
            { now, endAt: formalEnd, roundClosedAt: afterDeadlineOpen ? formalEnd : null, afterDeadlineOpen });
        if (!visibility.verdict) return false;
    }
    return true;
}

export const statusText = (tdoc: Tdoc, tsdoc?: any) =>
    isNew(tdoc) ? 'New' : isUpcoming(tdoc) ? 'Ready (☆▽☆)' : isOngoing(tdoc, tsdoc) ? 'Live...' : 'Done';

export function addPrintTask(domainId: string, tid: ObjectId, uid: number, name: string, content: string) {
    return document.add(domainId, content, uid, document.TYPE_CONTEST_PRINT, null, document.TYPE_CONTEST, tid, {
        title: name,
        status: PrintTaskStatus.pending,
    });
}

export async function updatePrintTask(domainId: string, tid: ObjectId, taskId: ObjectId, $set: Partial<ContestPrintDoc>) {
    const res = await document.coll.updateOne(
        {
            domainId,
            docType: document.TYPE_CONTEST_PRINT,
            docId: taskId,
            parentType: document.TYPE_CONTEST,
            parentId: tid,
        },
        { $set },
    );
    return !!res.modifiedCount;
}

export function allocatePrintTask(domainId: string, tid: ObjectId) {
    return document.coll.findOneAndUpdate(
        {
            domainId,
            docType: document.TYPE_CONTEST_PRINT,
            parentType: document.TYPE_CONTEST,
            parentId: tid,
            status: PrintTaskStatus.pending,
        },
        {
            $set: {
                status: PrintTaskStatus.printing,
            },
        },
        { returnDocument: 'after' },
    );
}

export function getMultiPrintTask(domainId: string, tid: ObjectId, query = {}) {
    return document.getMulti(domainId, document.TYPE_CONTEST_PRINT, { parentType: document.TYPE_CONTEST, parentId: tid, ...query }).sort({ _id: 1 });
}

export async function apply(ctx: Context) {
    ctx.on('contest/balloon', async (domainId, tid, bdoc) => {
        if (!bdoc.first) return;
        const tsdocs = await getMultiStatus(domainId, { docId: tid, subscribe: 1 }).toArray();
        const uids = Array.from<number>(new Set(tsdocs.map((tsdoc) => tsdoc.uid)));
        const [actor, team, tdoc, pdoc] = await Promise.all([
            UserModel.getById(domainId, bdoc.uid),
            bdoc.contestTeamId
                ? withContestTeamReadBoundary(domainId, tid, () => collTeam.findOne({ domainId, contestId: tid, teamId: bdoc.contestTeamId }))
                : Promise.resolve(null),
            get(domainId, tid),
            ProblemModel.get(domainId, bdoc.pid),
        ]);
        if (bdoc.contestTeamId && !team) throw new Error(`First-blood balloon references missing team ${domainId}/${tid}/${bdoc.contestTeamId}.`);
        await MessageModel.send(
            1,
            uids,
            JSON.stringify({
                message: 'First Blood Notice\n{0} solved problem {1} ({2})',
                avatar: avatar(actor.avatar),
                params: [team?.name || actor.uname, getAlphabeticId(tdoc.pids.indexOf(bdoc.pid)), pdoc.title],
            }),
            MessageModel.FLAG_I18N,
        );
    });
    await ctx.db.clearIndexes(collBalloon, ['basic', 'contestBalloonIndividual', 'contestBalloonTeam', 'contestBalloonIdentity']);
    await ctx.db.ensureIndexes(
        collBalloon,
        {
            key: { domainId: 1, tid: 1, pid: 1, identityKey: 1 },
            unique: true,
            name: 'contestBalloonIdentityV2',
            partialFilterExpression: { identityIndexed: true },
        },
        { key: { domainId: 1, tid: 1, pid: 1 }, unique: true, name: 'first', partialFilterExpression: { first: true } },
    );
}

global.Hydro.model.contest = {
    apply,

    RULES,
    PrintTaskStatus,
    buildContestRule,
    getParticipationMode,
    usesAcmScoring,
    isTeamBatchFinalizationPending,
    resolveTeamSubmissionCapability,
    normalizeParticipationConfig,
    planParticipationModeTransition,
    teamModeClearConfirmation,
    add,
    addDraft,
    requirePublishedForStudent,
    getListStatus,
    withLegacyGradeRead,
    getMultiStatus,
    attend,
    edit,
    del,
    get,
    getRelated,
    updateStatus,
    getStatus,
    count,
    countStatus,
    getMulti,
    listAccessQuery,
    isListVisibleToUser,
    loadContestListParticipantScope,
    resolveContestListParticipantScope,
    parentSchoolIdsFromUser,
    contestVisibleByStaffSchoolScope,
    studentRecordHitsContestScope,
    setStatus,
    persistSetParticipantStatus,
    rewriteUnrankFromRoster,
    getAndListStatus,
    recalcStatus,
    recalcConfiguredSet,
    unlockScoreboard,
    getBalloon,
    addBalloon,
    getMultiBalloon,
    updateBalloon,
    configureBalloonWait,
    runWithBalloonScheduler,
    enqueueBalloonTask,
    drainPendingBalloons,
    canShowRecord,
    canShowSelfRecord,
    canShowScoreboard,
    canShowRecordForUser,
    canShowSelfRecordForUser,
    canShowScoreboardForUser,
    canViewHiddenScoreboard,
    getAcmGradeRows,
    getTeachGradeBoard,
    getScoreboard,
    listUnlockedSetRoundIds,
    getScoreboardStudentNames,
    getTeamScoreboardEntries,
    addClarification,
    addClarificationReply,
    getClarification,
    getMultiClarification,
    isNew,
    isUpcoming,
    isNotStarted,
    homeworkStartRequired,
    isOngoing,
    isDone,
    isLocked,
    isExtended,
    // ── Krypton: client-required & Vigil anti-cheat helpers ──────────
    isVigilEnabled,
    isClientRequired,
    isClientFinished,
    markClientFinished,
    clearClientFinished,
    effectiveLockoutWindow,
    isInLockoutWindow,
    hasParticipantScope,
    applyProjection,
    applyProjectionBatch,
    canFilterRecordStatus,
    statusText,
    addPrintTask,
    updatePrintTask,
    allocatePrintTask,
    getMultiPrintTask,
};
