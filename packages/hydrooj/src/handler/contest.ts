import { Readable } from 'stream';
import { TextReader, ZipWriter } from '@zip.js/zip.js';
import { stringify as toCSV } from 'csv-stringify/sync';
import { readFile } from 'fs-extra';
import { pick } from 'lodash';
import moment from 'moment-timezone';
import { ObjectId } from 'mongodb';
import {
    assertSetCreateAllowed,
    contestBufferEndAt,
    deadlineMode,
    effectiveProblemKind,
    formalSetEnd,
    groupByPta,
    homeworkKindRevealsVerdict,
    legacyRuleCreateKind,
    letterLabel,
    ptaLabel,
    scaleByContestProblemScore,
    setConfigMessage,
    TEACH_SCORED_CONTEST_RULES,
    teachPath,
    teachTypeOfContestRule,
    type ContestAfterDeadlineEvaluation,
    type ProblemKind,
    type TeachType,
} from '@hydrooj/common';
import { Counter, getAlphabeticId, Logger, randomstring, sortFiles, Time, yaml } from '@hydrooj/utils/lib/utils';
import { Context, Service } from '../context';
import {
    localizeError,
    localizedErrorText,
    BadRequestError,
    ContestClientFinishedError,
    ContestClientRequiredError,
    ContestNotAttendedError,
    ContestNotEndedError,
    ContestNotFoundError,
    ContestNotLiveError,
    ContestScoreboardHiddenError,
    FileLimitExceededError,
    FileUploadError,
    InvalidTokenError,
    MethodNotAllowedError,
    NotAssignedError,
    NotFoundError,
    PermissionError,
    ValidationError,
} from '../error';
import { FileInfo, type ProblemDict, ScoreboardConfig, ScoreboardRow, Tdoc } from '../interface';
import { scoreboardLockView } from '../lib/contest-scoreboard-live';
import { openLegacyPaperOnEntry, startLegacyClock } from '../lib/legacy-paper-start';
import type { IssuedViews } from '../lib/issued-paper';
import { issuedProblemOrder, legacyWorkspacePaper, workspaceEdition, type WorkspaceEdition } from '../lib/issued-workspace';
import {
    concealHomeworkObjectiveFromStudent,
    loadHomeworkProblemKinds,
    maskHomeworkObjectiveScoreboard,
} from '../lib/homework-objective-verdict';
import { isPublicMindmapNodeRequiredError } from '../lib/teach-fields';
import {
    canDeleteTeachContainer,
    canManageTeachContainer,
    isActiveTeachCollaboratorForContestDoc,
    resolveTeachCapabilitiesForContestDoc,
    teachTypeForContestDoc,
    type ResolvedTeachAccess,
} from '../lib/teach-permissions';
import { storedSetConfigOrNull } from '../lib/set-publication';
import { canUseSetCapability } from '../lib/set-permissions';
import {
    assertSetPreviewWindow,
    resolveActiveClientSessionState,
    type ActiveClientSessionState,
} from '../lib/set-participation-access';
import { currentSetProblemPids, legacyProblemTitles, projectCurrentSetTdoc, projectIssuedTitles } from '../lib/set-problem-access';
import {
    attachExamControlToWorkspace,
    loadSetStudentState,
    loadStudentExamControlProjection,
    setWorkspaceState,
    type SetWorkspaceWithControl,
    type StudentExamControlProjection,
} from '../lib/set-student-state';
import { setWorkspaceResponse } from '../lib/set-workspace-response';
import { setProblemFact } from '../lib/set-problem-fact';
import { assertSetBasicEdit, planSetPaperEdit } from '../lib/set-basic-edit';
import { planFormHintOverrides } from '../lib/set-hint-overrides';
import {
    assertLegacySettingsPaper, competitionPaperRetryVersion, finishLegacyPaperRecalc, legacyPaperVersion, planLegacyPaperEdit, planLegacyScoreEdit,
} from '../lib/legacy-paper-edit';
import { rejectSetConfigError, setValidationError } from '../lib/set-config-error';
import { effectiveLockoutWindow } from '../lib/contest-lockout';
import { MAX_POST_EXAM_BUFFER_MINUTES } from '../lib/set-settings-edit';
import { assertVigilMediaChange } from '../model/exam-readiness-store';
import {
    allowsPostContestView,
    contestMembershipUsesContainerFace,
    getPostContestPracticeState,
    hasActiveExtendedRound,
    resolveCanUsePostContestPractice,
    resolveContestAfterDeadline,
    type PostContestOpenOptions,
} from '../lib/contest-correction';
import { decideContainerVisibility } from '../lib/container-visibility';
import { boundUserIdsForStats, parseStatsGroupIds, statsGroupOption } from '../lib/stats-group-scope';
import { assertCourseExamWatchGate } from '../lib/course-exam-gate';
import { assertIndividualContestUnrankAllowed } from '../lib/contest-unrank';
import {
    assertAddedRosterUids,
    assertUnrankRosterCanEnable,
    canonicalizeRosterUids,
    contestHasGroupScope,
    publicUnrankRoster,
    readUnrankRoster,
    resolveAttendUnrank,
    rosterUidChanges,
} from '../lib/contest-unrank-roster';
import {
    assertExamPaperPoolSatisfiesQuotas,
    assignContestProblemScores,
    contestProblemScoreWeight,
    examPaperQuotasEqual,
    examDefinitePaperMax,
    examScoresForPool,
    normalizeExamPaperPids,
    parseContestProblemScores,
    parseExamAttemptLimit,
    parseExamPaperQuotas,
    parseExamPassScore,
    assertExamPassScoreFitsPaper,
    readExamPaperQuotas,
    studentContestProblemPids,
    type ExamPaperQuotas,
} from '../lib/exam-paper';
import { parseProblemConfigObject } from '../lib/problem-config';
import {
    buildSetWorkspace,
    scoreWorkspaceProblems,
    type JournalFacts,
    type SetWorkspace,
    type WsAnnouncement,
    type WsClarification,
} from '../lib/set-workspace';
import { isContestGloballyEnded } from '../lib/virtual-contest';
import { virtualContestService } from '../model/virtual-contest';
import { withContestEditBoundary, withContestVisibilityBoundary } from '../lib/contest-edit-boundary';
import { withContestTeamBoundary } from '../model/contest-team-gate';
import {
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    parseGroupIdList,
    type AttachActor,
    type GroupRefView,
} from '../lib/user-group-attach';
import { resolveStaffSchoolScope } from '../lib/staff-school-scope';
import { getScoreboardExportCapabilities, getScoreboardSnapshotMode } from '../lib/contest-scoreboard-export';
import {
    buildLatestContestProblemStatusByPid,
    buildPersonalPracticeRecordQuery,
    buildPersonalPracticeStatusByPid,
    PersonalPracticeRecord,
} from '../lib/contest-problem-status';
import { getScoreColor, PERM, PRIV, STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import * as contestTeam from '../model/contest-team';
import * as contestTeamBatch from '../model/contest-team-batch';
import * as contestTeamStatus from '../model/contest-team-status';
import * as discussion from '../model/discussion';
import * as document from '../model/document';
import { assertHomeworkAccess } from '../model/homework-access';
import * as examEvent from '../model/exam-event';
import message from '../model/message';
import * as oplog from '../model/oplog';
import problem from '../model/problem';
import { assertProblemBankSelection } from '../model/problem-access';
import record from '../model/record';
import ScheduleModel from '../model/schedule';
import storage from '../model/storage';
import system from '../model/system';
import user from '../model/user';
import { Handler, param, post, Type, Types } from '../service/server';
import { studentDirectory } from '../service/student-directory';

const logger = new Logger('contest-handler');

function examControlModel() {
    return require('../model/exam-control') as typeof import('../model/exam-control');
}

function serviceDb() {
    return (require('../service/db') as typeof import('../service/db')).default;
}

async function loadControlProjection(
    input: Parameters<typeof loadStudentExamControlProjection>[0],
): Promise<StudentExamControlProjection | null> {
    return typeof loadStudentExamControlProjection === 'function' ? loadStudentExamControlProjection(input) : null;
}

function withExamControl(
    workspace: SetWorkspace,
    examControl: StudentExamControlProjection | null,
): SetWorkspaceWithControl {
    return typeof attachExamControlToWorkspace === 'function'
        ? attachExamControlToWorkspace(workspace, examControl)
        : (examControl ? { ...workspace, examControl } : workspace);
}

function contestControlStatusUrl(handler: Pick<Handler, 'url'>, tid: ObjectId): string {
    try {
        const resolved = handler.url('set_round_control_status_contest', { tid });
        if (typeof resolved === 'string' && resolved.includes('/round/control-status')) return resolved;
    } catch {
        // Test stubs may only map legacy route names.
    }
    return `/contest/${tid.toHexString()}/round/control-status`;
}

function storedRuleAllows(tdoc: Tdoc, feature?: 'download' | 'scoreboard'): boolean {
    if (storedSetConfigOrNull(tdoc)) return true;
    const rule = contest.RULES[tdoc.rule];
    return !!rule && (!rule.hidden || (!!feature && rule.features?.includes(feature)));
}

function unrankRosterRule(tdoc: Tdoc): string {
    const config = storedSetConfigOrNull(tdoc);
    if (!config) return tdoc.rule;
    if (config.purpose !== 'contest') return config.purpose;
    return config.settings.codePolicy === 'acm'
        ? 'acm'
        : config.settings.codePolicy === 'highest'
          ? 'ioi'
          : config.purpose;
}

function assertContestAuthorizationGroupsInScope(
    setConfig: ReturnType<typeof storedSetConfigOrNull>,
    participantScopeMode: 'none' | 'groups' | 'schools',
    participantGroupIds: readonly ObjectId[],
): void {
    const authGroups = setConfig?.settings.authorization?.groups;
    if (!setConfig || participantScopeMode !== 'groups' || !authGroups?.length) return;
    const allowed = new Set(participantGroupIds.map((gid) => gid.toHexString()));
    if (authGroups.some((entry) => !allowed.has(entry.groupId))) {
        throw new ValidationError(
            'authorization.groups',
            null,
            localizedErrorText`分组权限中包含不在参与范围内的用户组，请先清理后再保存。`,
        );
    }
}

type ProjectStudentPdict = typeof import('../lib/workspace-files').projectAndAbsolutizeStudentPdict;

let projectStudentPdictForWorkspace: ProjectStudentPdict | null = null;
let readWorkspaceCodeLangRange: (() => Record<string, string>) | null = null;

/** Paper owns the absolutizer and the language table. Contest detail calls them after paper has loaded. */
export function bindContestWorkspacePaperBridge(bridge: {
    projectAndAbsolutizeStudentPdict: ProjectStudentPdict;
    codeLangRange: () => Record<string, string>;
}): void {
    projectStudentPdictForWorkspace = bridge.projectAndAbsolutizeStudentPdict;
    readWorkspaceCodeLangRange = bridge.codeLangRange;
}

function registeredCodeLangRange(): Record<string, string> {
    if (!readWorkspaceCodeLangRange) throw new Error('workspace code language range is not registered');
    return readWorkspaceCodeLangRange();
}

function registeredProjectStudentPdict(): ProjectStudentPdict {
    if (!projectStudentPdictForWorkspace) throw new Error('projectAndAbsolutizeStudentPdict is not registered');
    return projectStudentPdictForWorkspace;
}

export interface WorkspaceUrlOptions {
    mode: SetWorkspace['mode'];
    kind: 'contest' | 'paper' | 'homework';
    tid: ObjectId;
    uid: number;
    overview: 'contest_detail' | 'exam_mode_entry' | 'paper_layout';
    canManage: boolean;
    teachType: TeachType;
    showScoreboard: boolean;
    canClarify: boolean;
    allowPrint: boolean;
    canAttend: boolean;
    practiceOpen: boolean;
    virtualAvailable: boolean;
    teamAcm: boolean;
    submitByKind: boolean;
    /** Published setConfig uses the round routes. Legacy contests keep the old start URL. */
    useRoundRoutes?: boolean;
}

export function buildWorkspaceUrls(
    url: (name: string, ...args: any[]) => string,
    options: WorkspaceUrlOptions,
): SetWorkspace['urls'] {
    const tid = options.tid;
    const tidHex = tid.toHexString();
    const client = options.mode === 'client';
    const paper = options.kind === 'paper';
    const roundPrefix = client || paper ? 'paper' : options.kind;
    const overview = url(options.overview, { tid });
    return {
        back: client ? url('exam_mode_home') : url('training_main'),
        manage: client || !options.canManage ? null : teachPath(options.teachType, tidHex),
        overview,
        problem: null,
        submit: paper ? null : url('problem_submit', { pid: '__PID__', query: { tid: tidHex } }),
        pretest: url('problem_submit', { pid: '__PID__', query: { tid: tidHex } }),
        submitCode: paper || options.useRoundRoutes ? url('paper_submit_code', { tid, pid: '__PID__' }) : null,
        recordDetail: client
            ? url('exam_mode_record_detail', { tid, rid: '__RID__' })
            : url('record_detail', { rid: '__RID__', query: { tid: tidHex } }),
        records: client
            ? url('exam_mode_record_list', { tid })
            : url('record_main', { query: { tid: tidHex, uidOrName: String(options.uid) } }),
        ranking: options.showScoreboard ? url(client ? 'exam_mode_ranking' : 'contest_scoreboard', { tid }) : null,
        clarify: options.canClarify ? url(client ? 'exam_mode_announcements' : 'contest_problemlist', { tid }) : null,
        print: client && options.allowPrint ? url('exam_mode_print', { tid }) : null,
        start: options.useRoundRoutes
            ? url(`set_round_start_${roundPrefix}`, { tid })
            : (paper ? url('paper_start', { tid }) : client ? url('exam_mode_start', { tid }) : null),
        attend: client || !options.canAttend ? null : url('contest_detail', { tid }),
        draftList: options.useRoundRoutes ? url(`set_round_answers_${roundPrefix}`, { tid }) : paper ? url('paper_draft_list', { tid }) : null,
        saveAnswers: options.useRoundRoutes ? url(`set_round_save_${roundPrefix}`, { tid }) : null,
        draftUpsert: !options.useRoundRoutes && paper ? url('paper_draft_upsert', { tid, pid: '__PID__' }) : null,
        submitKind: null,
        lockKind: paper && options.submitByKind ? url('paper_lock_kind', { tid }) : null,
        finalize: options.useRoundRoutes
            ? url(`set_round_hand_in_${roundPrefix}`, { tid })
            : (paper ? url('paper_finalize', { tid }) : null),
        virtual: client || !options.virtualAvailable ? null : url('contest_virtual', { tid }),
        practice: client || !options.practiceOpen ? null : `${overview}?section=problems`,
        teamProblem: client && options.teamAcm ? url('exam_mode_problem_detail', { tid, pid: '__PID__' }) : null,
    };
}

export function workspaceProblemInput(pid: number, pdoc: { title?: unknown; problemKind?: unknown; config?: unknown }, views?: IssuedViews) {
    return {
        pid,
        title: views?.get(pid)?.title ?? (typeof pdoc.title === 'string' ? pdoc.title : ''),
        kind: effectiveProblemKind(pdoc),
        judged: setProblemFact({ ...pdoc, config: parseProblemConfigObject(pdoc) }).judged,
    };
}

export function workspaceJournal(tdoc: { score?: unknown }, tsdoc: { journal?: unknown } | null | undefined): Map<number, JournalFacts> {
    const journal = tsdoc?.journal;
    if (journal == null) return new Map();
    if (!Array.isArray(journal)) throw new TypeError('contest journal must be an array');
    const out = new Map<number, JournalFacts>();
    for (const [index, entry] of journal.entries()) {
        if (!entry || typeof entry !== 'object') throw new TypeError(`contest journal entry ${index} is malformed`);
        const row = entry as { pid?: unknown; status?: unknown; score?: unknown };
        if (row.status === STATUS.STATUS_CANCELED) continue;
        if (!Number.isSafeInteger(row.pid) || Number(row.pid) <= 0) throw new TypeError(`contest journal entry ${index} is malformed`);
        if (typeof row.status !== 'number' || !Number.isInteger(row.status)) throw new TypeError(`contest journal entry ${index} is malformed`);
        if (typeof row.score === 'number' && !Number.isFinite(row.score)) throw new TypeError(`contest journal entry ${index} is malformed`);
        if (row.score !== undefined && row.score !== null && typeof row.score !== 'number') {
            throw new TypeError(`contest journal entry ${index} is malformed`);
        }
        const pid = Number(row.pid);
        const lastScore = typeof row.score === 'number' ? scaleByContestProblemScore(tdoc, pid, row.score) : null;
        const prev = out.get(pid);
        out.set(pid, {
            submits: (prev?.submits ?? 0) + 1,
            lastStatus: row.status,
            lastScore,
        });
    }
    return out;
}

function clarificationStamp(value: unknown, id: unknown): string {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    if (id && typeof (id as { getTimestamp?: () => Date }).getTimestamp === 'function') {
        const stamp = (id as { getTimestamp: () => Date }).getTimestamp();
        if (stamp instanceof Date && !Number.isNaN(stamp.getTime())) return stamp.toISOString();
    }
    throw new TypeError('clarification time is missing');
}

function clarificationText(value: unknown, field: string): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (value == null) return '';
    throw new TypeError(`clarification ${field} is invalid`);
}

interface ClarificationProblem {
    pid: number;
    kind: ProblemKind;
    title: string;
}

/** ContestClarificationDoc subject: 0 contest, -1 technique, otherwise a problem pid. */
function clarificationSubjectLabel(rule: unknown, problems: readonly ClarificationProblem[], subject: unknown): string {
    if (subject === undefined || subject === null || subject === '' || subject === 0 || subject === '0') return '比赛整体';
    if (subject === -1 || subject === '-1') return '技术问题';
    let key: string;
    if (typeof subject === 'number' && Number.isFinite(subject)) key = String(subject);
    else if (typeof subject === 'string') key = subject;
    else throw new TypeError('clarification subject is invalid');
    const index = problems.findIndex((row) => String(row.pid) === key);
    if (index < 0) return `P${key}`;
    const matched = problems[index];
    if (!matched) return `P${key}`;
    const title = matched.title || `P${key}`;
    if (rule === 'exam' || rule === 'homework') {
        for (const group of groupByPta(problems)) {
            const at = group.items.findIndex((item) => item.pid === matched.pid);
            if (at >= 0) return `${ptaLabel(group.kind, at)}. ${title}`;
        }
    }
    return `${letterLabel(index)}. ${title}`;
}

export function workspaceMessages(
    docs: unknown,
    uid: number,
    rule: unknown,
    problems: readonly ClarificationProblem[],
): { announcements: WsAnnouncement[]; clarifications: WsClarification[] } {
    if (!Array.isArray(docs)) throw new TypeError('clarifications must be an array');
    const announcements: WsAnnouncement[] = [];
    const clarifications: WsClarification[] = [];
    for (const [index, doc] of docs.entries()) {
        if (!doc || typeof doc !== 'object') throw new TypeError(`clarification ${index} is malformed`);
        const row = doc as {
            owner?: unknown;
            _id?: unknown;
            subject?: unknown;
            content?: unknown;
            createdAt?: unknown;
            reply?: unknown;
        };
        if (row._id == null) throw new TypeError(`clarification ${index} is missing an id`);
        const item = {
            id: String(row._id),
            subject: clarificationSubjectLabel(rule, problems, row.subject),
            content: clarificationText(row.content, 'content'),
            createdAt: clarificationStamp(row.createdAt, row._id),
        };
        if (row.owner === 0) {
            announcements.push(item);
            continue;
        }
        if (row.owner !== uid) continue;
        if (row.reply != null && !Array.isArray(row.reply)) throw new TypeError(`clarification ${index} replies are malformed`);
        const replies = (Array.isArray(row.reply) ? row.reply : []).map((reply, replyIndex) => {
            if (!reply || typeof reply !== 'object') throw new TypeError(`clarification ${index} reply ${replyIndex} is malformed`);
            const replyRow = reply as { content?: unknown; createdAt?: unknown; _id?: unknown };
            return {
                content: clarificationText(replyRow.content, 'reply'),
                createdAt: clarificationStamp(replyRow.createdAt, replyRow._id),
            };
        });
        clarifications.push({ ...item, replies });
    }
    return { announcements, clarifications };
}

/** Same predicate as canManageTeachContainer for contest rules. Inlined so handler tests can load this file without the teach model graph. */
export function canManageWorkspaceContainer(
    actor: { own(doc: { owner: number; maintainer?: number[] }): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean },
    tdoc: Tdoc,
): boolean {
    const type = teachTypeOfContestRule(tdoc.rule);
    if (type === 'homework') {
        return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
            || (actor.own(tdoc) ? actor.hasPerm(PERM.PERM_EDIT_HOMEWORK_SELF) : actor.hasPerm(PERM.PERM_EDIT_HOMEWORK));
    }
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || (actor.own(tdoc) ? actor.hasPerm(PERM.PERM_EDIT_CONTEST_SELF) : actor.hasPerm(PERM.PERM_EDIT_CONTEST));
}

export function workspaceTeamOf(
    team: { name?: unknown; captainUid?: unknown; memberUids?: unknown; active?: unknown } | null | undefined,
    uid: number,
): SetWorkspace['team'] {
    if (!team || team.active === false) return null;
    if (!Array.isArray(team.memberUids) || !team.memberUids.includes(uid)) return null;
    if (typeof team.name !== 'string' || !team.name) return null;
    return { teamName: team.name, role: team.captainUid === uid ? 'captain' : 'member' };
}

export function contestCanUnrank(tdoc: Tdoc, tsdoc: { attend?: number } | null | undefined, mode: SetWorkspace['mode']): boolean {
    if (mode !== 'browser') return false;
    if (tsdoc?.attend === 1 || contest.isDone(tdoc, tsdoc)) return false;
    if (contest.getParticipationMode(tdoc) === 'team') return false;
    const rule = unrankRosterRule(tdoc).toLowerCase();
    if (rule !== 'acm' && rule !== 'oi' && rule !== 'ioi' && rule !== 'strictioi') return false;
    return readUnrankRoster(tdoc).kind !== 'locked';
}

export function contestCanStar(tdoc: Tdoc): boolean {
    return contest.getParticipationMode(tdoc) !== 'team'
        && ['acm', 'oi', 'ioi', 'strictioi'].includes(unrankRosterRule(tdoc).toLowerCase());
}

function contestFormalEnd(tdoc: Tdoc): Date | null {
    if (!(tdoc.endAt instanceof Date) || Number.isNaN(tdoc.endAt.getTime())) return null;
    const cfg = storedSetConfigOrNull(tdoc);
    if (cfg) return formalSetEnd(cfg.settings.late, tdoc.endAt);
    const legacyLate = (tdoc as { legacyDeadline?: { late?: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline?.late;
    return legacyLate ? formalSetEnd(legacyLate, tdoc.endAt) : tdoc.endAt;
}

function isContestFormallyDone(
    tdoc: Tdoc,
    tsdoc?: { attend?: number; startAt?: Date | null; endAt?: Date | null } | null,
    now = new Date(),
): boolean {
    const formalEnd = contestFormalEnd(tdoc);
    if (formalEnd !== null && now.getTime() >= formalEnd.getTime()) return true;
    return contest.isDone(tdoc, tsdoc);
}

function contestCanAttend(
    actor: { hasPerm(perm: bigint): boolean },
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    mode: SetWorkspace['mode'],
): boolean {
    if (mode !== 'browser') return false;
    if (tsdoc?.attend === 1 || isContestFormallyDone(tdoc, tsdoc)) return false;
    return actor.hasPerm(PERM.PERM_ATTEND_CONTEST);
}

async function workspaceStudent(handler: { user: { _id: number; uname?: string } }, domainId: string): Promise<SetWorkspace['student']> {
    const rec = await studentDirectory().findStudentByUserId(domainId, handler.user._id);
    const realName = typeof rec?.realName === 'string' ? rec.realName.trim() : '';
    const rawId = rec?.studentId;
    const studentId = rawId == null || rawId === '' ? null : String(rawId);
    return { name: realName || handler.user.uname || '', studentId };
}

async function loadContestStatements(
    handler: Handler,
    authoritativeDomainId: string,
    fileTid: ObjectId | null,
    edition: WorkspaceEdition,
): Promise<{ problems: ReturnType<typeof workspaceProblemInput>[]; workspaceProblems: Record<string, Record<string, unknown>> }> {
    const { pids, views } = edition;
    const raw: Record<number, any> = {};
    const uniquePids = Array.from(new Set(pids));
    if (uniquePids.length && typeof problem.getMulti === 'function') {
        const proj = problem.PROJECTION_PUBLIC ?? problem.PROJECTION_CONTEST_DETAIL;
        const docs = await problem.getMulti(authoritativeDomainId, { docId: { $in: uniquePids } }, proj).toArray();
        const refsByDomain = new Map<string, Set<number>>();
        for (const pdoc of docs) {
            raw[pdoc.docId] = pdoc;
            const ref = pdoc.reference;
            if (ref && typeof ref === 'object' && typeof ref.domainId === 'string' && ref.domainId && Number.isSafeInteger(ref.pid) && ref.pid > 0) {
                let set = refsByDomain.get(ref.domainId);
                if (!set) {
                    set = new Set<number>();
                    refsByDomain.set(ref.domainId, set);
                }
                set.add(ref.pid);
            }
        }
        if (refsByDomain.size) {
            const refDocs = new Map<string, any>();
            await Promise.all(Array.from(refsByDomain.entries()).map(async ([refDomain, refPids]) => {
                const loaded = await problem.getMulti(refDomain, { docId: { $in: Array.from(refPids) } }, proj).toArray();
                for (const item of loaded) refDocs.set(`${refDomain}:${item.docId}`, item);
            }));
            for (const pid of uniquePids) {
                const pdoc = raw[pid];
                const ref = pdoc?.reference;
                const source = ref ? refDocs.get(`${ref.domainId}:${ref.pid}`) : null;
                if (source) {
                    raw[pid] = {
                        ...pdoc,
                        config: source.config,
                        additional_file: source.additional_file ?? pdoc.additional_file,
                    };
                }
            }
        }
        for (const pid of uniquePids) {
            if (raw[pid]) raw[pid].config = parseProblemConfigObject(raw[pid]);
        }
    } else {
        await Promise.all(uniquePids.map(async (pid) => {
            const pdoc = await problem.get(authoritativeDomainId, pid, undefined, true);
            if (!pdoc) return;
            pdoc.config = parseProblemConfigObject(pdoc);
            raw[pid] = pdoc;
        }));
    }
    const workspaceProblems = await registeredProjectStudentPdict()(handler, raw, fileTid, false, edition);
    const problems = pids.filter((pid) => raw[pid]).map((pid) => workspaceProblemInput(pid, raw[pid], views));
    return { problems, workspaceProblems };
}

export function shouldRecordGenuineContestEntry(input: {
    uid: number;
    isStaffOrCollaborator: boolean;
    clientOnlyView: boolean;
    invitationRequired: boolean;
    postContestViewClosed: boolean;
    published?: boolean;
    eligibleStudent: boolean;
    alreadyStartedOrHasRound: boolean;
    formalEndAt: Date | null;
    now: Date;
}): boolean {
    if (!Number.isSafeInteger(input.uid) || input.uid <= 1) return false;
    if (
        input.isStaffOrCollaborator
        || input.clientOnlyView
        || input.invitationRequired
        || input.postContestViewClosed
        || !input.eligibleStudent
    ) {
        return false;
    }
    if (input.published === false) return false;
    if (input.alreadyStartedOrHasRound) return true;
    return input.formalEndAt instanceof Date
        && !Number.isNaN(input.formalEndAt.getTime())
        && input.now.getTime() < input.formalEndAt.getTime();
}

async function contestWorkspaceFields(
    handler: ContestDetailHandler,
    authoritativeDomainId: string,
    tid: ObjectId,
    facts: {
        postContestViewClosed: boolean;
        postContestPracticeOpen: boolean;
        afterDeadline?: ContestAfterDeadlineEvaluation;
        team: { teamId?: ObjectId; name?: unknown; captainUid?: unknown; memberUids?: unknown; active?: unknown } | null;
        teamStatus: { journal?: unknown } | null;
        pdict: object;
        schoolPreview: boolean;
    },
) {
    const now = new Date();
    const teachType = teachTypeOfContestRule(handler.tdoc.rule);
    const canManage = canManageWorkspaceContainer(handler.user, handler.tdoc);
    const teachAccess = handler.teachAccess
        ?? (await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, handler.user, handler.tdoc));
    const canCollaborateView = Boolean(teachAccess?.canView);
    const canVerify = canManage || Boolean(teachAccess?.canVerify);
    // School-scope viewers and active collaborators may preview the workspace without attending.
    const mode: SetWorkspace['mode'] = (canManage || canCollaborateView || facts.schoolPreview) ? 'preview' : 'browser';
    const canManageContest = !!(handler.user.own(handler.tdoc) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST));
    const config = storedSetConfigOrNull(handler.tdoc);
    const configured = config !== null;
    const invitationRequired = !!handler.tdoc._code && !handler.tsdoc?.attend;
    const isTeamMember = Boolean(facts.team && facts.team.captainUid !== handler.user._id);
    const statusUrl = contestControlStatusUrl(handler, tid);
    const official = configured && mode !== 'preview' && !facts.postContestViewClosed && !handler.clientOnlyView
        ? await loadSetStudentState(handler.tdoc, handler.user._id, facts.team?.teamId, now, {
            afterDeadline: facts.afterDeadline,
            statusUrl,
            invitationRequired,
            isTeamMember,
        })
        : null;
    const isStaffViewer = mode === 'preview'
        || canManage
        || canManageContest
        || canCollaborateView
        || handler.staffSchoolContestView
        || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || handler.user.hasPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
    const activeCollaborator = canCollaborateView
        || (!isStaffViewer && await isActiveTeachCollaboratorForContestDoc(authoritativeDomainId, handler.user._id, handler.tdoc));
    const examControl = isStaffViewer || activeCollaborator || handler.clientOnlyView
        ? null
        : official?.examControl ?? await loadControlProjection({
            tdoc: handler.tdoc,
            uid: handler.user._id,
            now,
            teamId: facts.team?.teamId,
            tsdoc: handler.tsdoc ?? null,
            invitationRequired,
            isTeamMember,
            statusUrl,
        });
    const obscuredByControl = examControl?.obscurePaper === true;
    const contestFormalEndAt = contestFormalEnd(handler.tdoc);
    if (shouldRecordGenuineContestEntry({
        uid: handler.user._id,
        isStaffOrCollaborator: isStaffViewer || activeCollaborator,
        clientOnlyView: handler.clientOnlyView || contest.isClientRequired(handler.tdoc),
        invitationRequired: !!handler.tdoc._code && !handler.tsdoc?.attend,
        postContestViewClosed: facts.postContestViewClosed,
        published: config ? config.publication === 'published' : true,
        eligibleStudent: configured
            ? official?.permissions?.problems !== 'hidden'
            : handler.user.hasPerm(PERM.PERM_ATTEND_CONTEST),
        alreadyStartedOrHasRound: configured ? official?.round != null : handler.tsdoc?.startAt instanceof Date,
        formalEndAt: contestFormalEndAt,
        now,
    })) {
        await examControlModel().recordExamParticipantEntry(authoritativeDomainId, tid, handler.user._id, now);
    }
    const configuredEndedFallback = config?.purpose === 'contest' && mode !== 'preview'
        && !official?.round
        && (facts.afterDeadline ? facts.afterDeadline.open : contest.isDone(handler.tdoc))
        && !facts.postContestViewClosed
        && !handler.clientOnlyView
        && official?.permissions?.problems !== 'hidden'
        && official?.permissions?.afterEnd !== false;
    const visiblePids = obscuredByControl
        ? []
        : configured && mode !== 'preview'
            ? (configuredEndedFallback
                ? studentContestProblemPids(handler.tdoc, handler.tsdoc, canManageContest || canCollaborateView)
                : official?.pids ?? [])
            : studentContestProblemPids(handler.tdoc, handler.tsdoc, canManageContest || canCollaborateView);
    const postContestPracticeOpen = facts.postContestPracticeOpen && (!configured || (
        config.purpose === 'contest'
        && mode === 'browser'
        && official?.round != null
        && (!official.permissions || (official.permissions.afterEnd && official.permissions.problems === 'answer'))
    ));
    const clientOnly = handler.clientOnlyView;
    const showScoreboard = !clientOnly && (await contest.canShowScoreboardForUser.call(handler, handler.tdoc, true));
    const canClarify = !clientOnly && handler.tsdoc?.attend === 1 && contest.isOngoing(handler.tdoc);
    const canAttend = !clientOnly && (configured
        ? mode !== 'preview' && !!handler.tdoc._code && !handler.tsdoc?.attend && !isContestFormallyDone(handler.tdoc)
            && handler.user.hasPerm(PERM.PERM_ATTEND_CONTEST)
        : contestCanAttend(handler.user, handler.tdoc, handler.tsdoc, mode));
    const virtual = handler.response.body?.virtualContest;
    const virtualAvailable = !!(virtual && (virtual.eligibility?.allowed === true || virtual.attempt));
    const team = workspaceTeamOf(facts.team, handler.user._id);
    const urls = buildWorkspaceUrls(handler.url.bind(handler), {
        mode,
        kind: 'contest',
        tid,
        uid: handler.user._id,
        overview: 'contest_detail',
        canManage,
        teachType,
        showScoreboard,
        canClarify,
        allowPrint: !!handler.tdoc.allowPrint,
        canAttend,
        practiceOpen: postContestPracticeOpen,
        virtualAvailable,
        teamAcm: contest.getParticipationMode(handler.tdoc) === 'team' && team !== null,
        submitByKind: false,
        useRoundRoutes: configured,
    });
    const clarificationDocs = await contest.getMultiClarification(authoritativeDomainId, tid, handler.user._id);
    const teamMode = contest.getParticipationMode(handler.tdoc) === 'team';
    const input = {
        kind: 'contest' as const,
        tdoc: handler.tdoc,
        tsdoc: (handler.tsdoc ?? null) as Record<string, unknown> | null,
        now,
        mode,
        drafts: new Map(),
        journal: workspaceJournal(handler.tdoc, teamMode ? (facts.teamStatus ?? { journal: [] }) : handler.tsdoc),
        paperFacts: null,
        ...(configured ? setWorkspaceState(official) : {}),
        canAttend,
        canVerify,
        invitationRequired: configured && !!handler.tdoc._code && !handler.tsdoc?.attend,
        canUnrank: !clientOnly && contestCanUnrank(handler.tdoc, handler.tsdoc, mode),
        canShowScoreboard: showScoreboard,
        postContestPracticeOpen,
        postContestViewClosed: facts.postContestViewClosed,
        virtualAvailable,
        canClarify,
        team,
        announcements: [] as WsAnnouncement[],
        clarifications: [] as WsClarification[],
        student: await workspaceStudent(handler, authoritativeDomainId),
        urls,
    };
    let rows: Array<{ pid: number; title: string; kind: ProblemKind; judged?: boolean }> = visiblePids.map((pid) => ({
        pid,
        title: '',
        kind: 'programming',
    }));
    let workspaceProblems: Record<string, Record<string, unknown>> = {};
    if (obscuredByControl) {
        if (!configured) {
            handler.response.body.pdict = {};
            if (handler.response.body.tdoc) {
                handler.response.body.tdoc = { ...handler.response.body.tdoc, pids: [] };
            }
            if (Array.isArray(handler.response.body.pids)) {
                handler.response.body.pids = [];
            }
        }
    } else if (buildSetWorkspace({ ...input, problems: [] }).locked === null) {
        // The problem table already dropped hidden problems on the public face.
        // problem.get does not, so statements follow that table and nothing else.
        const listed = facts.pdict as Record<string, unknown>;
        const statementPids = visiblePids.filter((pid) => listed[String(pid)] != null);
        if (statementPids.length && mode === 'browser' && !clientOnly && !canManageContest && !handler.teachAccess?.canView
            && !examControl?.paused && !examControl?.networkWait.waiting
            && await openLegacyPaperOnEntry(authoritativeDomainId, handler.tdoc, handler.tsdoc, handler.user._id, contest)) {
            handler.response.body.tsdoc = handler.tsdocAsPublic();
        }
        const edition = mode === 'preview' ? { pids: statementPids, views: undefined }
            : await workspaceEdition(handler.tdoc, handler.user._id, handler.tsdoc, official?.round, statementPids);
        if (!configured && edition.views) {
            handler.response.body.tdoc = { ...handler.response.body.tdoc, pids: edition.pids };
            handler.response.body.pids = edition.pids;
            handler.response.body.pdict = projectIssuedTitles(handler.response.body.pdict, edition.views);
        }
        // Without a formal round the public list uses the ordinary problem attachment permission check.
        const fileTid = configuredEndedFallback ? null : handler.tdoc.docId;
        const loaded = await loadContestStatements(handler, authoritativeDomainId, fileTid, edition);
        rows = loaded.problems;
        workspaceProblems = loaded.workspaceProblems;
    }
    const problems = await scoreWorkspaceProblems(problem, authoritativeDomainId, handler.tdoc, rows);
    const messages = workspaceMessages(clarificationDocs, handler.user._id, handler.tdoc.rule, problems);
    const workspace = buildSetWorkspace({
        ...input,
        problems,
        announcements: messages.announcements,
        clarifications: messages.clarifications,
    });
    const workspaceWithControl = withExamControl(workspace, examControl);
    return { workspace: workspaceWithControl, workspaceProblems, langRange: registeredCodeLangRange() };
}

async function listContestScopeGroups(domainId: string, required: boolean): Promise<any[]> {
    try {
        return await studentDirectory().listUserGroups(domainId);
    } catch (error) {
        logger.error('Contest group catalog lookup failed domain=%s error=%o', domainId, error);
        if (required) throw error;
        return [];
    }
}

function contestGroupsUnrestricted(actor: { hasPriv(...priv: number[]): boolean; hasPerm(...perm: bigint[]): boolean }): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_EDIT_CONTEST);
}

/** 库存的 participantGroupIds 只能是 ObjectId。其它值直接报错，不能丢弃，也不能交给只收字符串的 parseGroupIdList。 */
function storedParticipantGroupIds(raw: unknown): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
    return raw.map((groupId) => {
        if (!(groupId instanceof ObjectId)) throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
        return groupId;
    });
}

function storedParticipantSchoolIds(raw: unknown): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
    return raw.map((schoolId) => {
        if (!(schoolId instanceof ObjectId)) throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
        return schoolId;
    });
}

function parseSchoolIdList(field: string, raw: readonly string[] | undefined): ObjectId[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
    const seen = new Set<string>();
    const ids: ObjectId[] = [];
    for (const value of raw) {
        if (typeof value !== 'string') throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
        const trimmed = value.trim();
        if (!trimmed) continue;
        if (!ObjectId.isValid(trimmed) || new ObjectId(trimmed).toHexString() !== trimmed.toLowerCase()) {
            throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
        }
        const id = new ObjectId(trimmed);
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        ids.push(id);
    }
    return ids;
}

async function contestEditScopeSchools(
    domainId: string,
    actor: AttachActor,
    savedIds: readonly ObjectId[],
    unrestricted: boolean,
) {
    const schools = await studentDirectory().listSchools(domainId);
    if (unrestricted) return schools;
    const scopeIds = await resolveStaffSchoolScope(domainId, actor, { schools });
    const allowed = new Set<string>([
        ...scopeIds.map((id) => id.toHexString()),
        ...savedIds.map((id) => id.toHexString()),
    ]);
    return schools.filter((school) => allowed.has(school._id.toHexString()));
}

async function assertContestSchoolsAttachable(
    domainId: string,
    actor: AttachActor,
    opts: { field: string; previous: readonly ObjectId[]; next: readonly ObjectId[]; unrestricted: boolean },
): Promise<void> {
    if (!opts.next.length) return;
    const schools = await studentDirectory().listSchools(domainId);
    const existing = new Map(schools.map((school) => [school._id.toHexString(), school]));
    const previousSet = new Set(opts.previous.map((id) => id.toHexString()));
    const scopeSet = opts.unrestricted
        ? null
        : new Set((await resolveStaffSchoolScope(domainId, actor, { schools })).map((id) => id.toHexString()));
    for (const id of opts.next) {
        const hex = id.toHexString();
        if (!existing.has(hex)) {
            throw new ValidationError(opts.field, null, localizedErrorText`所选学校不存在或已被删除，请先移除后再保存`);
        }
        if (previousSet.has(hex)) continue;
        if (scopeSet !== null && !scopeSet.has(hex)) {
            throw new ValidationError(opts.field, null, localizedErrorText`你只能选择自己所属的学校`);
        }
    }
}

type ContestScopeGroupView = GroupRefView & { schoolId?: string };

async function listScopeDirectoryGroups(domainId: string) {
    return studentDirectory().listUserGroups(domainId);
}

async function contestEditScopeGroups(
    domainId: string,
    actor: AttachActor,
    savedIds: readonly ObjectId[],
    unrestricted: boolean,
): Promise<ContestScopeGroupView[]> {
    const [attachable, described, groups] = await Promise.all([
        listAttachableGroups(domainId, actor, { unrestricted }),
        describeGroupRefs(domainId, actor, savedIds, { unrestricted }),
        listScopeDirectoryGroups(domainId),
    ]);
    const schoolByGroupHex = new Map(
        groups
            .filter((group) => group.schoolId instanceof ObjectId)
            .map((group) => [group._id.toHexString(), group.schoolId.toHexString()]),
    );
    const merged: ContestScopeGroupView[] = [];
    const seen = new Set<string>();
    for (const view of [...attachable, ...described]) {
        if (seen.has(view._id)) continue;
        seen.add(view._id);
        const schoolId = schoolByGroupHex.get(view._id);
        merged.push(schoolId ? { ...view, schoolId } : { ...view });
    }
    return merged;
}

export function requireContestViewUnlessEditor(
    handler: { user: any; teachAccess?: ResolvedTeachAccess; checkPerm(perm: bigint): void },
    tdoc?: Tdoc,
) {
    const homework = tdoc && storedSetConfigOrNull(tdoc)?.purpose === 'homework';
    if (
        handler.teachAccess?.canView ||
        handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ||
        handler.user.hasPerm(homework ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST) ||
        (tdoc && handler.user.own(tdoc))
    ) {
        return;
    }
    handler.checkPerm(homework ? PERM.PERM_VIEW_HOMEWORK : PERM.PERM_VIEW_CONTEST);
}

function canAutoHideContestProblems(actor: { hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean }) {
    return actor.hasPerm(PERM.PERM_EDIT_PROBLEM) || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

export function canBrowseAssignRestrictedContests(actor: { hasPerm(...perm: bigint[]): boolean }) {
    return actor.hasPerm(PERM.PERM_EDIT_CONTEST) || actor.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST);
}

export async function hideAssignRestrictedContest(domainId: string, tdoc: Tdoc, actor: any) {
    if (await decideContainerVisibility(domainId, tdoc, actor) === 'bypass') return;
    if (await isActiveTeachCollaboratorForContestDoc(domainId, actor._id, tdoc)) return;
    if (actor.own(tdoc) || actor.hasPerm(PERM.PERM_EDIT_CONTEST) || actor.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST)) return;
    if (!tdoc.assign?.length) return;
    const groups = await user.listGroup(domainId, actor._id);
    if (!new Set(tdoc.assign).intersection(new Set(groups.map((i: { name: string }) => i.name))).size) {
        throw new ContestNotFoundError(domainId, tdoc.docId);
    }
}

export async function assertHomeworkAccessOrHide(domainId: string, tdoc: Tdoc, actor: any) {
    if (await decideContainerVisibility(domainId, tdoc, actor) === 'bypass') return;
    if (await isActiveTeachCollaboratorForContestDoc(domainId, actor._id, tdoc)) return;
    try {
        await assertHomeworkAccess(domainId, tdoc, actor);
    } catch (error) {
        if (error instanceof NotAssignedError || (error instanceof Error && error.name === 'NotAssignedError')) {
            throw new ContestNotFoundError(domainId, tdoc.docId);
        }
        throw error;
    }
}

function serializedContestEdit(_target: unknown, _key: string, descriptor: PropertyDescriptor) {
    const original = descriptor.value;
    descriptor.value = async function contestEditBoundary(this: ContestEditHandler, ...args: any[]) {
        const tid = args[1] as ObjectId | null;
        if (!tid) return original.apply(this, args);
        const domainId = String(this.domain?._id);
        return await withContestEditBoundary(domainId, tid, () => withContestTeamBoundary(domainId, tid, async () => {
            // A save or worker can finish after prepare() and before this request even joins the queue.
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc) throw new ContestNotFoundError(domainId, tid);
            const editAccess = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc);
            if (!editAccess.canEditContent) {
                if (!this.user.own(this.tdoc)) this.checkPerm(PERM.PERM_EDIT_CONTEST);
                else this.checkPerm(PERM.PERM_EDIT_CONTEST_SELF);
            }
            return await original.apply(this, args);
        }));
    };
    return descriptor;
}

async function currentTeamContext(domainId: string, tdoc: Tdoc, uid: number) {
    if (contest.getParticipationMode(tdoc) !== 'team') return { team: null, status: null };
    const team = await contestTeam.getTeamByMember(domainId, tdoc.docId, uid);
    const status = team ? await contestTeamStatus.get(domainId, tdoc.docId, team.teamId) : null;
    return { team, status };
}

function publicTeamStatus(status: contestTeamStatus.TeamContestStatusDoc | null) {
    return status ? pick(status, ['teamId', 'score', 'accept', 'time', 'detail', 'display', 'updatedAt']) : null;
}

function parseProblemDocIds(input: string) {
    const tokens = input
        .replace(/，/g, ',')
        .split(',')
        .map((i) => i.trim())
        .filter(Boolean);
    const pids = tokens.map((i) => Number(i));
    if (!pids.every((i) => Number.isSafeInteger(i) && i > 0)) throw new ValidationError('pids');
    return pids;
}

// A static import pulls the real document bus into handler tests that only stub
// contest's own document module. Load B1 at the call, and only when that stub
// can actually read problems. Production document.getMulti is always present.
async function assertContainerProblemKinds(
    domainId: string,
    type: TeachType,
    nextPids: readonly number[],
    previousPids: readonly number[],
): Promise<void> {
    if (typeof (document as { getMulti?: unknown }).getMulti !== 'function') return;
    const guard = require('../lib/container-problem-kinds') as typeof import('../lib/container-problem-kinds');
    await guard.assertContainerProblemKinds(domainId, type, nextPids, previousPids);
}

async function assertCanPublishAutoHiddenProblems(domainId: string, pids: number[], actor: any) {
    problem.assertProblemAclDomain(actor, domainId);
    const uniquePids = Array.from(new Set(pids));
    const pdict = await problem.getList(domainId, uniquePids, true, false, [...problem.PROJECTION_PUBLIC, 'pidNamespaceId'], true);
    const pdocs = uniquePids.map((pid) => pdict[pid]).filter(Boolean);
    // Evaluate every existing target before deciding, so the sequential writes
    // never begin a partially authorized hide batch. Missing and unauthorized
    // references intentionally collapse to the same capability error.
    let allPublishable = pdocs.length === uniquePids.length;
    for (const pdoc of pdocs) {
        if (!problem.canPublishProblem(actor, pdoc)) allPublishable = false;
    }
    if (!allPublishable) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
}

export async function autoUnhideContestProblem(domainId: string, contestId: ObjectId | string, pid: number): Promise<void> {
    const pdoc = await problem.get(domainId, pid, ['authoringMode', 'lockHidden']);
    if (!pdoc) {
        logger.warn('Contest auto-publish skipped missing problem domain=%s contest=%s pid=%d stage=unhide result=skipped', domainId, contestId, pid);
        return;
    }
    if (pdoc.authoringMode === 'managed') {
        await problem.autoRevealConfirmedManagedProgrammingProblem({ domainId, docId: pid, contestId });
        return;
    }
    if (pdoc.lockHidden) {
        logger.info(
            'Contest auto-publish retained explicitly locked problem domain=%s contest=%s pid=%d stage=unhide result=locked',
            domainId,
            contestId,
            pid,
        );
        return;
    }
    try {
        await problem.edit(domainId, pid, { hidden: false }, { autoUnhide: true });
    } catch (error) {
        if (isPublicMindmapNodeRequiredError(error)) {
            logger.warn(
                'Contest auto-publish skipped missing published public mindmap node domain=%s contest=%s pid=%d stage=unhide result=missing-public-mindmap-node error=%o',
                domainId,
                contestId,
                pid,
                error,
            );
            return;
        }
        throw error;
    }
}

type VisibilityProgress = Required<Pick<Tdoc, 'autoHidePendingPids' | 'autoHideProblemPids'>>;

function trackedAutoHideProblems(tdoc?: Tdoc): number[] {
    return tdoc?.autoHideProblemPids ?? (tdoc?.autoHide ? tdoc.pids : []);
}

function visibilityProgress(domainId: string, tid: ObjectId, initial: VisibilityProgress, scheduled: number[]) {
    let progress = initial;
    const retained = new Set(scheduled);
    return {
        pending: () => progress.autoHidePendingPids,
        async acknowledge(pid: number) {
            const next = {
                autoHidePendingPids: progress.autoHidePendingPids.filter((id) => id !== pid),
                autoHideProblemPids: retained.has(pid) ? progress.autoHideProblemPids : progress.autoHideProblemPids.filter((id) => id !== pid),
            };
            const result = await document.coll.updateOne(
                { domainId, docType: document.TYPE_CONTEST, docId: tid, ...progress },
                { $set: next },
            );
            if (result.matchedCount !== 1) {
                throw new ValidationError('autoHide', null, localizedErrorText`题目 ${pid} 的隐藏或公开状态已变化，请刷新后核对。`);
            }
            progress = next;
        },
    };
}

async function startVisibilityRelease(domainId: string, tid: ObjectId, tdoc: Tdoc, pids: number[], deleting: boolean) {
    const patch = { autoHidePendingPids: pids, autoHideProblemPids: pids };
    const result = await document.coll.updateOne({
        domainId, docType: document.TYPE_CONTEST, docId: tid, endAt: tdoc.endAt, pids: tdoc.pids,
        autoHide: tdoc.autoHide ?? { $exists: false },
        autoHidePendingPids: tdoc.autoHidePendingPids ?? { $exists: false },
        autoHideProblemPids: tdoc.autoHideProblemPids ?? { $exists: false },
    }, { $set: { ...patch, ...(deleting ? { autoHide: false } : {}) } });
    if (result.matchedCount !== 1) {
        throw new ValidationError('autoHide', null, localizedErrorText`比赛排期或显隐进度已变化，请刷新后核对。`);
    }
    return visibilityProgress(domainId, tid, patch, []);
}

/** Persist ownership with the paper, then acknowledge every release and hide before starting the next one. */
export async function saveContestVisibility(
    handler: Handler, tdoc: Tdoc | undefined, pids: number[],
    persist: (patch: Partial<VisibilityProgress>) => Promise<ObjectId>,
    window?: { autoHide: boolean; endAt: Date },
): Promise<ObjectId> {
    const domainId = String(handler.domain._id);
    const autoHide = window?.autoHide ?? Boolean(tdoc?.autoHide);
    const tracked = trackedAutoHideProblems(tdoc);
    const pending = new Set(tdoc?.autoHidePendingPids ?? []);
    if (!autoHide && !tdoc?.autoHide && !tracked.length && !pending.size) {
        if (!window) return persist({});
        const tid = await persist({ autoHidePendingPids: [], autoHideProblemPids: [] });
        await ScheduleModel.deleteMany(contestUnhideTask(domainId, tid));
        return tid;
    }
    const endAt = window?.endAt ?? tdoc?.endAt;
    if (autoHide && (!(endAt instanceof Date) || !Number.isFinite(endAt.getTime()))) throw new ValidationError('endAt');
    const previous = new Set(tdoc?.pids ?? []);
    const selected = new Set(pids);
    const targets = [...tracked, ...selected];
    const save = async () => {
        const now = Date.now();
        const active = autoHide && now < endAt.getTime();
        const wasActive = Boolean(tdoc?.autoHide && tdoc.endAt && now < tdoc.endAt.getTime());
        const scheduleChanged = Boolean(autoHide && tdoc?.autoHide && tdoc.endAt?.getTime() !== endAt.getTime() && (active || wasActive));
        const poolChanged = previous.size !== selected.size || pids.some((pid) => !previous.has(pid));
        const hide = active ? [...selected].filter((pid) => !wasActive || !previous.has(pid) || pending.has(pid)) : [];
        const unhide = tracked.filter((pid) => !active || !selected.has(pid));
        if (!window && !hide.length && !unhide.length && !pending.size) return persist({});
        if ((Boolean(tdoc?.autoHide) !== autoHide || scheduleChanged || pending.size || hide.length || unhide.length || poolChanged)
            && !handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) handler.checkPerm(PERM.PERM_EDIT_PROBLEM);
        if (active && pending.size && !wasActive) {
            throw new ValidationError('autoHide', null, localizedErrorText`上一次自动公开尚未完成，请先保持当前结束状态并重试保存`);
        }
        const authorize = [...hide, ...unhide, ...(scheduleChanged ? tracked : [])];
        if (authorize.length) await assertCanPublishAutoHiddenProblems(domainId, authorize, handler.user);
        const owned = new Set([...tracked, ...hide]);
        const scheduled = active ? [...selected].filter((pid) => owned.has(pid)) : [];
        const patch = {
            autoHidePendingPids: [...unhide, ...hide],
            autoHideProblemPids: [...unhide, ...scheduled],
        };
        // New contests get their ID and initial team binding first. A rolled-back creation cannot keep a shared problem hidden.
        const creating = !tdoc && hide.length > 0;
        const initial = creating ? { ...patch, autoHideProblemPids: [] } : patch;
        const tid = await persist(initial);
        const finish = async () => {
            const progress = visibilityProgress(domainId, tid, patch, scheduled);
            let stage = 'claim';
            try {
                if (creating) {
                    const claimed = await document.coll.updateOne(
                        { domainId, docType: document.TYPE_CONTEST, docId: tid, autoHide, pids, endAt, ...initial },
                        { $set: patch },
                    );
                    if (claimed.matchedCount !== 1) {
                        throw new ValidationError('autoHide', null, localizedErrorText`新比赛的题目或排期已变化，请刷新后核对。`);
                    }
                }
                stage = 'schedule';
                if (active) await scheduleContestUnhide(domainId, tid, endAt, scheduled);
                stage = 'unhide';
                await unhideContestProblems(domainId, tid, unhide, stage, progress.acknowledge, handler.user._id);
                stage = 'hide';
                for (const pid of hide) {
                    await problem.editAuthorized(domainId, pid, { hidden: true }, handler.user);
                    await progress.acknowledge(pid);
                }
                stage = 'unschedule';
                if (!active) await ScheduleModel.deleteMany(contestUnhideTask(domainId, tid));
                return tid;
            } catch (error) {
                logger.error('Contest visibility update failed domain=%s contest=%s actor=%d stage=%s hide=%j unhide=%j pending=%j error=%o',
                    domainId, tid, handler.user._id, stage, hide, unhide, progress.pending(), error);
                throw error;
            }
        };
        return tdoc ? finish() : withContestEditBoundary(domainId, tid, () => withContestVisibilityBoundary(domainId, targets, finish));
    };
    return tdoc ? withContestVisibilityBoundary(domainId, targets, save) : save();
}

function contestUnhideTask(domainId: string, tid: ObjectId | string) {
    return {
        type: 'schedule',
        subType: 'contest',
        domainId,
        tid,
    };
}

export async function scheduleContestUnhide(domainId: string, tid: ObjectId | string, executeAfter: Date, pids?: number[]) {
    const task = contestUnhideTask(domainId, tid);
    const scheduleId = await ScheduleModel.add({
        ...task,
        operation: ['unhide'],
        ...(pids?.length ? { pids } : {}),
        executeAfter,
        // WorkerService atomically moves contest-unhide tasks into a short
        // retry window before invoking handlers. The handler deletes that
        // retained task only after the complete visibility transition
        // succeeds.
        interval: [1, 'minute'],
    });
    await ScheduleModel.deleteMany({ ...task, _id: { $ne: scheduleId } });
}

async function unhideContestProblems(
    domainId: string,
    tid: ObjectId | string,
    pids: number[],
    stage: string,
    onReleased: (pid: number) => Promise<void>,
    actor?: number,
): Promise<void> {
    const acknowledgedPids: number[] = [];
    try {
        for (const pid of pids) {
            const other = await document.coll.findOne({
                domainId, docType: document.TYPE_CONTEST, docId: { $ne: tid }, autoHide: true, pids: pid, endAt: { $gt: new Date() },
                $or: [{ autoHideProblemPids: { $exists: false } }, { autoHideProblemPids: pid }],
            }, { projection: { docId: 1 } });
            if (other) {
                logger.info('Contest auto-unhide retained shared problem domain=%s contest=%s pid=%d other=%s stage=%s',
                    domainId, tid, pid, other.docId, stage);
            } else {
                await autoUnhideContestProblem(domainId, tid, pid);
            }
            await onReleased(pid);
            acknowledgedPids.push(pid);
        }
    } catch (error) {
        logger.error(
            'Contest auto-unhide failed domain=%s contest=%s actor=%s acknowledged=%j failedPid=%s unattempted=%j stage=%s error=%o',
            domainId,
            tid,
            actor ?? 'worker',
            acknowledgedPids,
            pids[acknowledgedPids.length],
            pids.slice(acknowledgedPids.length + 1),
            stage,
            error,
        );
        throw error;
    }
}

export async function runContestScheduleTask(doc: any): Promise<void> {
    await withContestEditBoundary(doc.domainId, doc.tid, async () => {
        let tdoc: Tdoc;
        try {
            tdoc = await contest.get(doc.domainId, doc.tid);
        } catch (error) {
            if (error instanceof ContestNotFoundError || (error as Error)?.name === 'ContestNotFoundError') {
                await ScheduleModel.deleteMany(contestUnhideTask(doc.domainId, doc.tid));
                logger.info(
                    'Contest unhide schedule removed for deleted contest domain=%s contest=%s stage=load-contest result=deleted',
                    doc.domainId,
                    doc.tid,
                );
                return;
            }
            throw error;
        }
        if (!tdoc || !doc.operation?.includes('unhide')) return;
        const hasTrackedPids = Array.isArray(tdoc.autoHideProblemPids);
        const trackedPids = hasTrackedPids ? tdoc.autoHideProblemPids : undefined;
        if (hasTrackedPids && !trackedPids.length) {
            await ScheduleModel.deleteMany(contestUnhideTask(doc.domainId, doc.tid));
            return;
        }
        const endAt = tdoc.endAt instanceof Date ? tdoc.endAt : new Date(tdoc.endAt);
        if (tdoc.autoHide && Number.isFinite(endAt.getTime()) && Date.now() < endAt.getTime()) {
            await scheduleContestUnhide(doc.domainId, doc.tid, endAt, trackedPids);
            logger.warn(
                'Contest unhide schedule was stale and has been replaced domain=%s contest=%s staleExecuteAfter=%s authoritativeEndAt=%s stage=reschedule result=success',
                doc.domainId,
                doc.tid,
                doc.executeAfter instanceof Date ? doc.executeAfter.toISOString() : String(doc.executeAfter),
                endAt.toISOString(),
            );
            return;
        }
        const targetPids = trackedPids || (Array.isArray(doc.pids) && doc.pids.length ? doc.pids : tdoc.pids);
        await withContestVisibilityBoundary(doc.domainId, targetPids, async () => {
            const progress = await startVisibilityRelease(doc.domainId, doc.tid, tdoc, targetPids, false);
            try {
                await unhideContestProblems(doc.domainId, doc.tid, targetPids, 'worker-unhide', progress.acknowledge);
            } catch (error) {
                try {
                    await scheduleContestUnhide(doc.domainId, doc.tid, new Date(Date.now() + Time.minute), progress.pending());
                } catch (scheduleError) {
                    throw new AggregateError([error, scheduleError], `Contest ${doc.tid} auto-unhide retry could not be scheduled`);
                }
                throw error;
            }
        });
        await ScheduleModel.deleteMany(contestUnhideTask(doc.domainId, doc.tid));
    });
}

function parseStringList(value: any): string[] {
    const raw = Array.isArray(value) ? value.join('\n') : String(value || '');
    return raw
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function parsePortList(value: any): number[] {
    const ports = parseStringList(value)
        .map((item) => Number(item))
        .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
    return Array.from(new Set(ports));
}

export class ContestListHandler extends Handler {
    async get() {
        this.response.redirect = this.url('training_main');
    }
}

function parseStrictTidParam(raw: unknown): ObjectId {
    if (raw instanceof ObjectId) return raw;
    if (typeof raw === 'string' && ObjectId.isValid(raw)) {
        const oid = new ObjectId(raw);
        if (oid.toHexString() === raw.toLowerCase()) return oid;
    }
    throw new ValidationError('tid');
}

function resolveRouteTidIfPresent(handler: Pick<Handler, 'request' | 'args'>, tid?: ObjectId): ObjectId | undefined {
    const params = handler.request?.params;
    if (!params || typeof params !== 'object' || !Object.hasOwn(params, 'tid') || params.tid === undefined) {
        return tid;
    }
    const routeTid = parseStrictTidParam(params.tid);
    if (tid && !tid.equals(routeTid)) throw new ValidationError('tid');
    const query = handler.request?.query;
    if (query && typeof query === 'object' && Object.hasOwn(query, 'tid') && query.tid !== undefined) {
        if (!parseStrictTidParam(query.tid).equals(routeTid)) throw new ValidationError('tid');
    }
    const body = handler.request?.body;
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'tid') && (body as Record<string, unknown>).tid !== undefined) {
        if (!parseStrictTidParam((body as Record<string, unknown>).tid).equals(routeTid)) throw new ValidationError('tid');
    }
    if (handler.args && typeof handler.args === 'object') {
        handler.args.tid = routeTid;
    }
    return routeTid;
}

function isTruthyExclusiveInput(raw: unknown): boolean {
    if (raw === true || raw === 1) return true;
    if (raw === false || raw === undefined || raw === null || raw === 0) return false;
    if (typeof raw === 'string') {
        return !['', 'false', 'off', 'no', '0'].includes(raw.trim().toLowerCase());
    }
    return true;
}

export class ContestDetailBaseHandler extends Handler {
    tdoc?: Tdoc;
    tsdoc?: any;
    teachAccess?: ResolvedTeachAccess;
    /** School-scope viewer who is not a student of this contest. View only. */
    staffSchoolContestView = false;
    /** Browser GET of a running client-required contest: locked workspace, no problems. */
    clientOnlyView = false;
    /** Active Vigil shell session binding state for the loaded contest. */
    clientSessionState: ActiveClientSessionState = 'none';

    protected allowsClientOnlyView(): boolean {
        return false;
    }

    protected authoritativeDomainId(): string {
        return String(this.domain?._id);
    }

    @param('tid', Types.ObjectId, true)
    async __prepare(_domainId: string, tid: ObjectId) {
        this.staffSchoolContestView = false;
        this.clientOnlyView = false;
        this.clientSessionState = 'none';
        tid = resolveRouteTidIfPresent(this, tid) as ObjectId;
        if (!tid) return; // ProblemDetailHandler also extends from ContestDetailBaseHandler
        const authoritativeDomainId = String(this.domain?._id);
        [this.tdoc, this.tsdoc] = await Promise.all([
            contest.get(authoritativeDomainId, tid),
            contest.getStatus(authoritativeDomainId, tid, this.user._id),
        ]);
        if (!this.tdoc) throw new ContestNotFoundError(authoritativeDomainId, tid);
        const teachAccess = await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, this.tdoc);
        this.teachAccess = teachAccess;
        const contestManager =
            teachAccess.canView ||
            this.user.own(this.tdoc) ||
            this.user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
            this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        contest.requirePublishedForStudent(this.tdoc, contestManager);
        if (this instanceof ContestDetailHandler && this.request.method === 'get') assertSetPreviewWindow(this.tdoc, contestManager);
        await decideContainerVisibility(authoritativeDomainId, this.tdoc, this.user);
        const postContestPracticeEligible = await resolveCanUsePostContestPractice(this.tdoc, this.tsdoc, new Date(), { latch: false });
        const isAdminBypass =
            teachAccess.canView ||
            this.user.own(this.tdoc, true) ||
            this.user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
            this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        const vg = (global as any).Hydro?.model?.vigilguard;
        const sid = vg?.clientSessionKeyFromSession
            ? vg.clientSessionKeyFromSession((this as any).session)
            : (this as any).session?.sessionId || (this as any).session?._id || '';
        const rawClientSession = !isAdminBypass && sid && vg?.currentClientSession
            ? await vg.currentClientSession(sid)
            : null;
        this.clientSessionState = rawClientSession
            ? resolveActiveClientSessionState(rawClientSession, authoritativeDomainId, this.user._id, tid)
            : 'none';
        const unmatchedClientSession = !isAdminBypass
            && (this.clientSessionState === 'unselected' || this.clientSessionState === 'switched');
        const isWriteRequest = String(this.request?.method || 'get').toLowerCase() !== 'get';
        if (this.tdoc.rule === 'homework') {
            await assertHomeworkAccessOrHide(authoritativeDomainId, this.tdoc, this.user);
            if (unmatchedClientSession) {
                const reason = this.clientSessionState === 'unselected' ? 'client_session_unselected' : 'client_session_switched';
                if (this.allowsClientOnlyView() && !isWriteRequest) {
                    this.clientOnlyView = true;
                    logger.info(
                        'contest client-only view domain=%s contest=%s uid=%d reason=%s',
                        authoritativeDomainId,
                        tid,
                        this.user._id,
                        reason,
                    );
                } else {
                    logger.info(
                        'contest access denied domain=%s contest=%s uid=%d reason=%s',
                        authoritativeDomainId,
                        tid,
                        this.user._id,
                        reason,
                    );
                    throw new ContestClientRequiredError();
                }
            }
        } else {
            if (!postContestPracticeEligible) {
                await hideAssignRestrictedContest(authoritativeDomainId, this.tdoc, this.user);
            }
            // ── Krypton: client-required contest gate ────────────────────────
            //
            // Two-part overlay layered on top of the legacy `assign` check above:
            //   (a) Participant scope (school / group) — must match the user's
            //       StudentRecord. Off when participantScopeMode==='none'.
            //   (b) Client-required gate — when entryMode==='client_required',
            //       the request must carry an active vigil.client_sessions row
            //       bound to *this* contestId (single-contest binding).
            //
            // Admins / owner / maintainer bypass both for diagnostics and
            // preview mode (DESIGN §11.3). Preview mode is signaled to the UI
            // via `this.response.body.previewMode` so the frontend can show a
            // banner; that gets set by the concrete handler that needs it.
            if (!isAdminBypass) {
                // The client-required gate (must enter through the locked-down Vigil
                // client) protects exam integrity only WHILE the contest is running.
                // Once it has ended, lift it so participants can review the problems
                // and the scoreboard from an ordinary browser — otherwise the
                // post-contest "外部榜单" is visible to admins only. Uses the global
                // endAt (isDone(tdoc) without tsdoc) so a per-user duration expiring
                // early can't open the scoreboard while others are still competing.
                // Participant scope (scope_miss) is eligibility, not integrity, so it
                // stays enforced regardless.
                const gateNow = new Date();
                const formalEnd = contestFormalEnd(this.tdoc);
                const beforeFormalEnd = formalEnd !== null && gateNow.getTime() < formalEnd.getTime();
                let activeExtendedPromise: Promise<boolean> | undefined;
                const inActiveWindow = async () => {
                    if (beforeFormalEnd) return true;
                    if (activeExtendedPromise === undefined) {
                        activeExtendedPromise = hasActiveExtendedRound(this.tdoc, this.user._id, gateNow);
                    }
                    return activeExtendedPromise;
                };
                if (contest.isClientRequired(this.tdoc) && contest.isClientFinished(this.tsdoc) && await inActiveWindow()) {
                    throw new ContestClientFinishedError();
                }
                let clientOnlyRequired = false;
                if (vg?.effectiveContestAccess) {
                    const result = await vg.effectiveContestAccess(authoritativeDomainId, this.tdoc, this.user._id, sid);
                    if (!result.ok) {
                        if (result.reason === 'scope_miss' && !postContestPracticeEligible) {
                            const parentSchoolId = contest.parentSchoolIdsFromUser(this.user);
                            const schoolView = await contest.contestVisibleByStaffSchoolScope(
                                authoritativeDomainId,
                                { _id: this.user._id, parentSchoolId },
                                this.tdoc,
                            );
                            if (!schoolView) throw new ContestNotFoundError(authoritativeDomainId, tid);
                            if (!this.tsdoc?.attend) {
                                this.staffSchoolContestView = true;
                                logger.info(
                                    'contest school-scope view domain=%s contest=%s uid=%d stage=scope_miss result=view',
                                    authoritativeDomainId,
                                    tid,
                                    this.user._id,
                                );
                            }
                        }
                        if (result.reason === 'client_only' && await inActiveWindow()) {
                            clientOnlyRequired = true;
                        }
                    }
                }
                if (clientOnlyRequired || (unmatchedClientSession && !this.staffSchoolContestView)) {
                    const reason = unmatchedClientSession
                        ? (this.clientSessionState === 'unselected' ? 'client_session_unselected' : 'client_session_switched')
                        : 'client_only';
                    if (this.allowsClientOnlyView() && !isWriteRequest) {
                        this.clientOnlyView = true;
                        logger.info(
                            'contest client-only view domain=%s contest=%s uid=%d reason=%s',
                            authoritativeDomainId,
                            tid,
                            this.user._id,
                            reason,
                        );
                    } else {
                        logger.info(
                            'contest access denied domain=%s contest=%s uid=%d reason=%s',
                            authoritativeDomainId,
                            tid,
                            this.user._id,
                            reason,
                        );
                        throw new ContestClientRequiredError();
                    }
                }
            }
        }
        if (this.tdoc.duration && this.tsdoc?.startAt) {
            const endAt = moment(this.tsdoc.startAt).add(this.tdoc.duration, 'hours').toDate();
            this.tsdoc.endAt = endAt < this.tdoc.endAt ? endAt : this.tdoc.endAt;
        }
    }

    tsdocAsPublic() {
        if (!this.tsdoc) return null;
        return pick(this.tsdoc, ['attend', 'subscribe', 'startAt', ...(this.tdoc.duration ? ['endAt'] : [])]);
    }

    protected canManageLoadedContest() {
        if (!this.tdoc) return false;
        if (this.teachAccess) {
            return this.teachAccess.role === 'owner' || this.teachAccess.role === 'admin' || this.teachAccess.canEditContent || this.teachAccess.canOperateRuntime;
        }
        return !!(this.user.own(this.tdoc, true) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM));
    }

    protected async studentVisibleProblemPids() {
        const canPreview = this.canManageLoadedContest() || Boolean(this.teachAccess?.canView);
        const currentPaper = await currentSetProblemPids(this.tdoc, this.user._id, canPreview);
        if (currentPaper !== null) return currentPaper;
        return studentContestProblemPids(this.tdoc, this.tsdoc, canPreview);
    }

    protected async projectLoadedContestForStudent() {
        const projected = this.teachAccess?.canView
            ? await projectCurrentSetTdoc(this.tdoc, this.user._id, true, this.tsdoc)
            : await projectCurrentSetTdoc(this.tdoc, this.user._id, this.canManageLoadedContest(), this.tsdoc);
        const copy = { ...projected } as typeof projected & { unrankRosterUids?: number[] };
        delete copy.unrankRosterUids;
        return copy;
    }

    @param('tid', Types.ObjectId, true)
    async after(_domainId: string, tid: ObjectId) {
        if (!tid || !this.tdoc || this.tdoc.rule === 'homework') return;
        if (this.request.json || !this.response.template) return;
        const projected = this.response.body.raw ?? this.response.body;
        const pdoc = projected.pdoc ?? ('pdoc' in this ? (this as any).pdoc : {});
        const navPids = projected.tdoc?.pids ?? this.tdoc.pids;
        this.response.body.overrideNav = [
            {
                name: 'contest_main',
                args: {},
                displayName: 'Back to contest list',
                checker: () => true,
            },
            {
                name: 'contest_detail',
                displayName: this.tdoc.title,
                args: { tid, prefix: 'contest_detail' },
                checker: () => true,
            },
            {
                name: 'contest_problemlist',
                args: { tid, prefix: 'contest_problemlist' },
                checker: () => {
                    const canPreview = this.canManageLoadedContest() || Boolean(this.teachAccess?.canView);
                    if (contest.isDone(this.tdoc) && !allowsPostContestView(this.tdoc) && !canPreview) return false;
                    return !!(this.tsdoc?.attend || this.staffSchoolContestView || contest.isDone(this.tdoc) || canPreview);
                },
            },
            {
                name: 'contest_print',
                args: { tid, prefix: 'contest_print' },
                checker: () => this.tdoc.allowPrint && (this.tsdoc?.attend || this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST)),
            },
            {
                name: 'contest_scoreboard',
                args: { tid, prefix: 'contest_scoreboard' },
                checker: () => contest.canShowScoreboard.call(this, this.tdoc, true),
            },
            {
                name: 'problem_detail',
                displayName: `${getAlphabeticId(navPids.indexOf(pdoc.docId))}. ${pdoc.title}`,
                args: { query: { tid }, pid: pdoc.docId, prefix: 'contest_detail_problem' },
                checker: () => 'pdoc' in this,
            },
        ];
    }
}

function pdictForStudentPids(pdict: ProblemDict, pids: number[]): ProblemDict {
    const out: ProblemDict = {};
    for (const pid of pids) {
        if (pdict[pid] !== undefined) out[pid] = pdict[pid];
    }
    return out;
}

function contestProblemTableUsesContainerFace(
    tdoc: Tdoc,
    tsdoc: { attend?: number } | null | undefined,
    canManageContest: boolean,
    now = new Date(),
    options?: PostContestOpenOptions,
): boolean {
    return contestMembershipUsesContainerFace(tdoc, tsdoc, canManageContest, now, options);
}

function readContestProblemTable(
    domainId: string,
    actor: Parameters<typeof problem.getListViewableAuthorized>[2],
    pids: number[],
    projection: Parameters<typeof problem.getList>[4],
    useContainerFace: boolean,
) {
    return useContainerFace
        ? problem.getList(domainId, pids, true, true, projection, true)
        : problem.getListViewableAuthorized(domainId, pids, actor, projection, false, true);
}

export class ContestDetailHandler extends ContestDetailBaseHandler {
    protected allowsClientOnlyView(): boolean {
        return this.request.method === 'get';
    }

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        if (!storedRuleAllows(this.tdoc)) throw new ContestNotFoundError(this.authoritativeDomainId(), tid);
        requireContestViewUnlessEditor(this, this.tdoc);
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        if (this.tdoc.rule === 'exam') {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        if (this.tdoc.rule === 'homework') {
            this.response.redirect = this.url('homework_detail', { tid });
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        this.response.template = 'contest_detail.html';
        const canManageContest = this.canManageLoadedContest();
        const canPreview = canManageContest || Boolean(this.teachAccess?.canView);
        const now = new Date();
        const afterDeadline = await resolveContestAfterDeadline(authoritativeDomainId, this.tdoc.docId, now, this.tdoc, {
            latch: !canPreview,
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        const postContestPractice = getPostContestPracticeState(this.tdoc, this.tsdoc, now, {
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt,
        });
        // Load contest problem dict so the new UI can render the problem table
        // inline. Older Hydro split this across /contest/:tid (description) and
        // /contest/:tid/problems (table), but Krypton merges them.
        // attend alone is not enough — the contest must also have started.
        // Otherwise a user who clicked "参加比赛" can peek the problem set
        // ahead of time (same bug class the `files` field already guards
        // against below at line ~185, and that `ContestProblemListHandler`
        // already guards at line ~305).
        const contestEnded = contest.isDone(this.tdoc);
        const studentHasActiveRound = contestEnded && !canPreview
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        const postContestViewClosed = contestEnded && !allowsPostContestView(this.tdoc) && !canPreview && !studentHasActiveRound;
        const afterEndReadable = contestEnded && (
            afterDeadline.open
            || !(this.tdoc.endAt instanceof Date)
            || now < this.tdoc.endAt
        );
        const canPeekProblems = !this.clientOnlyView && !postContestViewClosed && (
            ((this.tsdoc?.attend || this.staffSchoolContestView) && !contest.isNotStarted(this.tdoc)) ||
            afterEndReadable ||
            canPreview
        );
        const visiblePids = await this.studentVisibleProblemPids();
        const endedPublicFallback = storedSetConfigOrNull(this.tdoc)?.purpose === 'contest'
            && afterDeadline.open
            && !postContestViewClosed
            && !this.clientOnlyView
            && !canPreview
            && visiblePids.length === 0
            && await canUseSetCapability(this.tdoc, this.user, 'view');
        const tablePids = endedPublicFallback
            ? studentContestProblemPids(this.tdoc, this.tsdoc, canPreview)
            : visiblePids;
        const studentTdoc = await this.projectLoadedContestForStudent();
        const skipTeamLookup = canManageWorkspaceContainer(this.user, this.tdoc) || Boolean(this.teachAccess?.canView);
        const [udict, pdict, teamContext, teamCount] = await Promise.all([
            user.getList(authoritativeDomainId, [this.tdoc.owner]),
            canPeekProblems
                ? readContestProblemTable(
                      authoritativeDomainId,
                      this.user,
                      tablePids,
                      // PROJECTION_CONTEST_LIST omits nSubmit/nAccept/difficulty/tag —
                      // include them so the detail page can show real pass/submit
                      // counts in its problem table.
                      [...problem.PROJECTION_CONTEST_LIST, 'nSubmit', 'nAccept', 'difficulty', 'tag'],
                      contestProblemTableUsesContainerFace(this.tdoc, this.tsdoc, canPreview, now, {
                          afterDeadlineOpen: afterDeadline.open,
                          afterDeadlineAt,
                          studentHasActiveRound,
                      }),
                  )
                : Promise.resolve({}),
            skipTeamLookup ? Promise.resolve({ team: null, status: null }) : currentTeamContext(authoritativeDomainId, this.tdoc, this.user._id),
            contest.getParticipationMode(this.tdoc) === 'team'
                ? contestTeam.countActiveTeams(authoritativeDomainId, this.tdoc.docId)
                : Promise.resolve(null),
        ]);
        const psdict = canPeekProblems
            ? contest.getParticipationMode(this.tdoc) === 'team'
                ? teamContext.status?.detail || {}
                : this.tsdoc?.detail || {}
            : {};
        const canViewRecord =
            (await contest.canShowSelfRecordForUser.call(this, this.tdoc)) && (contest.getParticipationMode(this.tdoc) !== 'team' || !!teamContext.team);
        this.response.body = {
            tdoc: studentTdoc,
            tsdoc: this.tsdocAsPublic(),
            udict,
            pdict,
            pids: tablePids.filter((pid) => pdict[pid]),
            psdict,
            team: teamContext.team,
            teamStatus: publicTeamStatus(teamContext.status),
            teamCount,
            canManageContest,
            canViewRecord,
            unrankRoster: publicUnrankRoster(this.tdoc, this.user._id),
            schoolScopeView: this.staffSchoolContestView,
            postContestViewClosed,
            postContestPractice,
            virtualContest: null,
            files: this.clientOnlyView || !this.tsdoc?.attend || contest.isNotStarted(this.tdoc)
                ? []
                : sortFiles(this.tdoc.privateFiles || []),
            urlForFile: (filename: string) => this.url('contest_file_download', { tid, filename, type: 'private' }),
        };
        if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE) && isContestGloballyEnded(this.tdoc) && afterDeadline.open) {
            const inspected = await virtualContestService.inspectEligibility(authoritativeDomainId, tid, undefined, this.tsdoc?.attend === 1);
            const attempt = await virtualContestService.getOfficialAttempt(authoritativeDomainId, tid, this.user._id);
            this.response.body.virtualContest = {
                eligibility: inspected.eligibility,
                attempt: attempt
                    ? {
                          _id: attempt._id,
                          status: attempt.status,
                          startAt: attempt.startAt,
                          endAt: attempt.endAt,
                      }
                    : null,
            };
        }
        // buildSetWorkspace requires an ObjectId id. Production contests always have one.
        if (this.tdoc.docId instanceof ObjectId) {
            const fields = await contestWorkspaceFields(this, authoritativeDomainId, tid, {
                postContestViewClosed,
                postContestPracticeOpen: postContestPractice.eligible,
                afterDeadline,
                team: teamContext.team,
                teamStatus: teamContext.status,
                pdict,
                schoolPreview: this.staffSchoolContestView && canPeekProblems,
            });
            if (storedSetConfigOrNull(this.tdoc)) this.response.body = setWorkspaceResponse(this.tdoc, fields);
            else Object.assign(this.response.body, fields);
            this.response.template = 'set_workspace.html';
        }
        if (this.request.json) return;
        this.response.body.tdoc.content = this.response.body.tdoc.content
            .replace(/\(file:\/\//g, `(./${this.tdoc.docId}/file/public/`)
            .replace(/="file:\/\//g, `="./${this.tdoc.docId}/file/public/`);
    }

    @param('tid', Types.ObjectId)
    @param('code', Types.String, true)
    @param('unrank', Types.Boolean, true)
    async postAttend(_domainId: string, tid: ObjectId, code = '', unrank = false) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const homework = storedSetConfigOrNull(this.tdoc)?.purpose === 'homework';
        if (await isActiveTeachCollaboratorForContestDoc(authoritativeDomainId, this.user._id, this.tdoc)) {
            throw new ValidationError('attend', null, localizedErrorText`你是本场题目集的协作者，不能以正式学生身份报名本场。`);
        }
        this.checkPerm(homework ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST);
        if (isContestFormallyDone(this.tdoc)) throw new ContestNotLiveError(tid);
        if (this.tdoc._code && code !== this.tdoc._code) throw new InvalidTokenError(localizedErrorText`Contest Invitation`, code);
        const roster = readUnrankRoster(this.tdoc);
        if (roster.kind !== 'locked' && unrank) assertIndividualContestUnrankAllowed(unrankRosterRule(this.tdoc), contest.getParticipationMode(this.tdoc));
        const decidedUnrank = resolveAttendUnrank(roster, this.user._id, unrank);
        const attendBypass = this.user.own(this.tdoc, true)
            || this.user.hasPerm(homework ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (homework) await assertHomeworkAccessOrHide(authoritativeDomainId, this.tdoc, this.user);
        else if (!attendBypass && !(await contest.studentRecordHitsContestScope(authoritativeDomainId, this.user._id, this.tdoc))) {
            logger.info(
                'contest attend refused domain=%s contest=%s uid=%d stage=attend reason=student_scope_miss',
                authoritativeDomainId,
                tid,
                this.user._id,
            );
            throw new ValidationError('attend', null, localizedErrorText`你不在这场比赛的参赛范围内，只能查看题目和排行榜。`);
        }
        const payload: { subscribe: number; unrank?: boolean } = { subscribe: 1 };
        if (decidedUnrank !== undefined) payload.unrank = decidedUnrank;
        await assertCourseExamWatchGate({ domainId: authoritativeDomainId, user: this.user, contest: this.tdoc });
        await contest.attend(authoritativeDomainId, tid, this.user._id, payload);
        logger.info('contest attend domain=%s contest=%s uid=%d unrank=%s stage=create', authoritativeDomainId, tid, this.user._id, unrank);
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('subscribe', Types.Boolean)
    async postSubscribe(_domainId: string, tid: ObjectId, subscribe = false) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.tsdoc?.attend) throw new ContestNotAttendedError(authoritativeDomainId, tid);
        await contest.setStatus(authoritativeDomainId, tid, this.user._id, { subscribe: subscribe ? 1 : 0 });
        this.back();
    }
}

export class ContestPrintHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId)
    async prepare(_args: { domainId?: string }, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.tdoc?.allowPrint) throw new NotFoundError();
        if (!this.teachAccess?.canOperateRuntime && !this.user.own(this.tdoc, true) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !this.tsdoc?.attend) {
            throw new ContestNotAttendedError(authoritativeDomainId, tid);
        }
    }

    async get() {
        this.response.body = {
            tdoc: await this.projectLoadedContestForStudent(),
            isAdmin: this.canManageLoadedContest(),
            canSubmitPrint: !!this.tsdoc?.attend && contest.isOngoing(this.tdoc, this.tsdoc),
        };
        this.response.template = 'contest_print.html';
    }

    async post() {
        if (this.args.operation) return;
        if (this.args.file_contents && this.args.original_name) {
            try {
                await (this.postPrint as any)({
                    ...this.args,
                    title: this.args.original_name,
                    content: Buffer.from(this.args.file_contents, 'base64').toString('utf-8'),
                });
                this.response.body = { success: true, output: '' };
            } catch (e) {
                this.response.body = { success: false, output: e.message };
            } finally {
                delete this.response.redirect;
            }
        } else throw new MethodNotAllowedError(localizedErrorText`POST`);
    }

    @param('tid', Types.ObjectId)
    @param('title', Types.Title, true)
    @param('content', Types.Content, true)
    async postPrint(_domainId: string, tid: ObjectId, title = '', content = '') {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.tsdoc?.attend) throw new ContestNotAttendedError(authoritativeDomainId, tid);
        if (!contest.isOngoing(this.tdoc, this.tsdoc)) throw new ContestNotLiveError(authoritativeDomainId, tid);
        await this.limitRate('add_print', 3600, 60);
        if (this.request.files?.file) {
            const file = this.request.files.file;
            if (file.size > 1024 * 1024) throw new ValidationError('file');
            content = await readFile(file.filepath, 'utf-8');
            title ||= file.originalFilename || 'file';
        }
        if (!content) throw new ValidationError('content');
        await contest.addPrintTask(authoritativeDomainId, tid, this.user._id, title, content);
        this.back();
    }

    @param('tid', Types.ObjectId)
    async postGetPrintTask(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const isContestAdmin = Boolean(this.teachAccess?.canOperateRuntime) || this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        const tasks = await contest
            .getMultiPrintTask(authoritativeDomainId, tid, isContestAdmin ? {} : { owner: this.user._id })
            .project({ _id: 1, title: 1, owner: 1, status: 1 })
            .sort({ _id: 1 })
            .toArray();
        const uids = Array.from(new Set(tasks.map((i) => i.owner)));
        const udict = await user.getListForRender(authoritativeDomainId, uids, this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO));
        this.response.body = { tasks, udict };
    }

    @param('tid', Types.ObjectId)
    async postAllocatePrintTask(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.teachAccess?.canOperateRuntime && !this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            throw new PermissionError(PERM.PERM_EDIT_CONTEST);
        }
        const task = await contest.allocatePrintTask(authoritativeDomainId, tid);
        const udoc = task ? await user.getById(authoritativeDomainId, task.owner) : null;
        this.response.body = { task, udoc };
    }

    @param('tid', Types.ObjectId)
    @param('taskId', Types.ObjectId)
    @param('status', Types.Range(['printed', 'pending']))
    async postUpdatePrintTask(_domainId: string, tid: ObjectId, taskId: ObjectId, status: 'printed' | 'pending') {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.teachAccess?.canOperateRuntime && !this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            throw new PermissionError(PERM.PERM_EDIT_CONTEST);
        }
        await contest.updatePrintTask(authoritativeDomainId, tid, taskId, {
            status: status === 'printed' ? contest.PrintTaskStatus.printed : contest.PrintTaskStatus.pending,
        });
        this.response.body = { success: true };
    }
}

/**
 * 本场每题实时通过统计（PLAN 2026-07 P1.4，仅 rule=acm）。
 * 双口径：按人（acUsers/triedUsers）主显 + 按提交（acSubmits/totalSubmits）tooltip。
 * 30s 内存缓存——生产 record 全量 8.7 万，单次聚合毫秒级，缓存只为挡住刷新风暴。
 */
interface ContestLiveStat {
    acUsers: number;
    triedUsers: number;
    acSubmits: number;
    totalSubmits: number;
}
const liveStatsCache = new Map<string, { at: number; data: Record<string, ContestLiveStat> }>();
const liveStatsPending = new Map<string, Promise<Record<string, ContestLiveStat>>>();

async function getContestLiveStats(
    domainId: string,
    tid: ObjectId,
    pids: number[],
    teamMode = false,
    lockCutoff: Date | null = null,
) {
    const lockState = lockCutoff ? `frozen:${Math.floor(lockCutoff.getTime() / 1000)}` : 'live';
    const key = `${domainId}/${tid.toHexString()}/${teamMode ? 'team' : 'individual'}/${lockState}`;
    const hit = liveStatsCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 1000) return hit.data;
    const inflight = liveStatsPending.get(key);
    if (inflight) return inflight;
    const excludedStatuses = [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED].filter(
        (statusCode): statusCode is number => typeof statusCode === 'number',
    );
    const loadPromise = (async () => {
        const rows = await record.coll
            .aggregate(
                [
                    {
                        $match: {
                            domainId,
                            contest: tid,
                            pid: { $in: pids },
                            ...(excludedStatuses.length ? { status: { $nin: excludedStatuses } } : {}),
                            ...(lockCutoff ? { _id: { $lt: ObjectId.createFromTime(Math.floor(lockCutoff.getTime() / 1000)) } } : {}),
                            ...(teamMode ? { contestTeamId: { $type: 'objectId' } } : {}),
                        },
                    },
                    {
                        $group: {
                            _id: { pid: '$pid', participant: teamMode ? '$contestTeamId' : '$uid' },
                            subs: { $sum: 1 },
                            acSubs: { $sum: { $cond: [{ $eq: ['$status', STATUS.STATUS_ACCEPTED] }, 1, 0] } },
                        },
                    },
                    {
                        $group: {
                            _id: '$_id.pid',
                            triedUsers: { $sum: 1 },
                            acUsers: { $sum: { $cond: [{ $gt: ['$acSubs', 0] }, 1, 0] } },
                            totalSubmits: { $sum: '$subs' },
                            acSubmits: { $sum: '$acSubs' },
                        },
                    },
                ],
                { maxTimeMS: 5000 },
            )
            .toArray();
        const data: Record<string, ContestLiveStat> = {};
        for (const r of rows as any[]) {
            data[String(r._id)] = {
                acUsers: r.acUsers,
                triedUsers: r.triedUsers,
                acSubmits: r.acSubmits,
                totalSubmits: r.totalSubmits,
            };
        }
        // 简单容量上限：缓存按需重建，别让长期在线进程无界增长。
        if (liveStatsCache.size > 200) liveStatsCache.clear();
        liveStatsCache.set(key, { at: Date.now(), data });
        return data;
    })().finally(() => {
        liveStatsPending.delete(key);
    });
    liveStatsPending.set(key, loadPromise);
    return loadPromise;
}

export class ContestProblemListHandler extends ContestDetailBaseHandler {
    /** 考试壳（exam-mode）子类置 false——本场热度数据不进考试客户端 payload。 */
    protected liveStatsEnabled = true;
    /** Exam Mode only: expose a minimal status snapshot before rule projection removes status fields. */
    protected latestProblemStatusesEnabled = false;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        if (!storedRuleAllows(this.tdoc)) throw new ContestNotFoundError(this.authoritativeDomainId(), tid);
        requireContestViewUnlessEditor(this, this.tdoc);
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        if (this.tdoc.setConfig) {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        const teachAccess = this.teachAccess
            ?? (await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, this.tdoc));
        this.teachAccess = teachAccess;
        const canManageContest = this.canManageLoadedContest();
        const canPreview = canManageContest || Boolean(teachAccess.canView);
        const now = new Date();
        const afterDeadline = await resolveContestAfterDeadline(authoritativeDomainId, this.tdoc.docId, now, this.tdoc, {
            latch: !canPreview,
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        if (contest.isNotStarted(this.tdoc) && !canPreview) throw new ContestNotLiveError(authoritativeDomainId, tid);
        if (!this.tsdoc?.attend && !this.staffSchoolContestView && !contest.isDone(this.tdoc) && !canPreview) {
            throw new ContestNotAttendedError(authoritativeDomainId, tid);
        }
        if (
            !this.tsdoc?.attend
            && !this.staffSchoolContestView
            && !afterDeadline.open
            && !canPreview
            && this.tdoc.endAt instanceof Date
            && now >= this.tdoc.endAt
        ) {
            throw new ContestNotAttendedError(authoritativeDomainId, tid);
        }
        const studentHasActiveRound = contest.isDone(this.tdoc) && !canPreview
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        if (contest.isDone(this.tdoc) && !allowsPostContestView(this.tdoc) && !canPreview && !studentHasActiveRound) {
            throw new ValidationError('contest', null, localizedErrorText`比赛结束后不能查看题目。`);
        }
        const postContestPractice = getPostContestPracticeState(this.tdoc, this.tsdoc, now, {
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt,
        });
        const visiblePids = await this.studentVisibleProblemPids();
        const studentTdoc = await this.projectLoadedContestForStudent();
        const [pdict, udict, tcdocs, teamContext] = await Promise.all([
            readContestProblemTable(
                authoritativeDomainId,
                this.user,
                visiblePids,
                problem.PROJECTION_CONTEST_LIST,
                contestProblemTableUsesContainerFace(this.tdoc, this.tsdoc, canPreview, now, {
                    afterDeadlineOpen: afterDeadline.open,
                    afterDeadlineAt,
                    studentHasActiveRound,
                }),
            ),
            user.getList(authoritativeDomainId, [this.tdoc.owner, this.user._id]),
            contest.getMultiClarification(authoritativeDomainId, tid, this.user._id),
            currentTeamContext(authoritativeDomainId, this.tdoc, this.user._id),
        ]);
        this.response.body = {
            pdict,
            visiblePids: visiblePids.filter((pid) => pdict[pid]),
            psdict: {},
            udict,
            rdict: {},
            tdoc: studentTdoc,
            tcdocs,
            team: teamContext.team,
            teamStatus: publicTeamStatus(teamContext.status),
            postContestPractice,
            canSubmitClarification: !!this.tsdoc?.attend && contest.isOngoing(this.tdoc),
        };
        // P1.4：仅 ACM 下发本场每题统计；上方两道 throw（未开赛/未报名且未结束）
        // 已保证可见性门槛（与题目可见同 gate）。
        if (this.liveStatsEnabled && contest.usesAcmScoring(this.tdoc)) {
            const teamMode = contest.getParticipationMode(this.tdoc) === 'team';
            const boardAccess = this.teachAccess
                ?? (await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, this.tdoc));
            this.teachAccess = boardAccess;
            const canSeeHiddenStats =
                canManageContest
                || Boolean(boardAccess?.canViewGrades)
                || this.user.own(this.tdoc, true)
                || this.user.hasPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            const canShowLiveStats = canSeeHiddenStats || (
                typeof contest.canShowScoreboardForUser === 'function'
                    ? await contest.canShowScoreboardForUser.call(this, this.tdoc, false)
                    : !this.tdoc.keepScoreboardHidden || !isContestFormallyDone(this.tdoc)
            );
            if (canShowLiveStats) {
                const isLockedContest = typeof contest.isLocked === 'function'
                    ? contest.isLocked(this.tdoc)
                    : Boolean(this.tdoc.lockAt && !this.tdoc.unlocked);
                const lockCutoff = isLockedContest && !canSeeHiddenStats && this.tdoc.lockAt instanceof Date
                    ? this.tdoc.lockAt
                    : null;
                this.response.body.liveStats = await getContestLiveStats(authoritativeDomainId, tid, this.tdoc.pids, teamMode, lockCutoff);
                this.response.body.liveStatsParticipantUnit = teamMode ? 'team' : 'user';
            }
        }
        this.response.template = 'contest_problemlist.html';
        this.response.body.showScore = Object.values(this.tdoc.score || {}).some((i) => i && i !== 100);
        if (!this.tsdoc) return;
        if (!canManageContest && !this.staffSchoolContestView && !this.teachAccess?.canView && this.tsdoc.attend) {
            if (!this.tdoc.setConfig && this.tdoc.rule !== 'exam' && !this.tsdoc.startAt && contest.isOngoing(this.tdoc)) {
                const { startAt } = await startLegacyClock(authoritativeDomainId, this.tdoc, this.user._id, contest.setStatus);
                this.tsdoc.startAt = startAt;
            }
            const paper = await legacyWorkspacePaper(this.tdoc, this.user._id, this.tsdoc);
            if (paper) {
                const pids = issuedProblemOrder(paper, this.response.body.visiblePids);
                this.response.body.visiblePids = pids;
                this.response.body.tdoc = { ...studentTdoc, pids };
                this.response.body.pdict = await legacyProblemTitles(this.tdoc, paper, pids, pdict);
            }
        }
        this.response.body.tsdoc = this.tsdocAsPublic();
        const teamMode = contest.getParticipationMode(this.tdoc) === 'team';
        this.response.body.psdict = teamMode ? teamContext.status?.detail || {} : this.tsdoc.detail || {};
        if (this.latestProblemStatusesEnabled) {
            const statusJournal = teamMode ? teamContext.status?.journal || [] : this.tsdoc.journal || [];
            this.response.body.problemStatusByPid = buildLatestContestProblemStatusByPid(statusJournal, visiblePids);
        }
        const psdocs: any[] = Object.values(this.response.body.psdict);
        const canViewContestRecord = (await contest.canShowSelfRecordForUser.call(this, this.tdoc)) && (!teamMode || !!teamContext.team);
        const canViewRecord = canViewContestRecord || postContestPractice.eligible;
        this.response.body.canViewContestRecord = canViewContestRecord;
        this.response.body.canViewRecord = canViewRecord;
        const contestRids = psdocs.map((i) => i.rid).filter(Boolean);
        const rids = canViewContestRecord ? [...contestRids] : [];
        if (postContestPractice.eligible) {
            const personalRecords = await record
                .getMulti(authoritativeDomainId, buildPersonalPracticeRecordQuery(this.user._id, visiblePids))
                .project<PersonalPracticeRecord>({ _id: 1, pid: 1, status: 1, contest: 1, contestTeamId: 1, hackTarget: 1, input: 1 })
                .toArray();
            const personalPracticeStatusByPid = buildPersonalPracticeStatusByPid(personalRecords, visiblePids, this.tdoc.beginAt, this.tdoc.endAt);
            rids.push(...Object.values(personalPracticeStatusByPid).map((i) => i.rid));
            this.response.body.personalPracticeStatusByPid = personalPracticeStatusByPid;
            // ui-default still renders this field as its correction column.
            this.response.body.correction = personalPracticeStatusByPid;
        } else if (!postContestPractice.supported && !teamMode && afterDeadline.open && canViewContestRecord) {
            // Preserve Hydro's existing post-contest correction display for
            // unsupported rules such as exam/homework. P1.24 must not reinterpret
            // or remove that legacy behavior.
            const correction = await problem.getListStatus(authoritativeDomainId, this.user._id, visiblePids);
            for (const pid in correction) {
                if (this.tsdoc.detail?.[pid]?.rid === correction[pid].rid) delete correction[pid];
            }
            rids.push(...Object.values(correction).map((i: any) => i.rid));
            this.response.body.correction = correction;
        }
        const hiddenContestRecords = canViewContestRecord ? {} : Object.fromEntries(contestRids.map((rid) => [rid, { _id: rid }]));
        [this.response.body.rdict, this.response.body.rdocs] = canViewRecord
            ? await Promise.all([
                  record.getList(authoritativeDomainId, rids).then((records) => ({ ...hiddenContestRecords, ...records })),
                  canViewContestRecord
                      ? record
                            .getMulti(
                                authoritativeDomainId,
                                teamMode ? { contest: tid, contestTeamId: teamContext.team.teamId } : { contest: tid, uid: this.user._id },
                            )
                            .sort({ _id: -1 })
                            .toArray()
                      : Promise.resolve([]),
              ])
            : [hiddenContestRecords, []];
        const correction = this.response.body.correction;
        if (correction) {
            for (const [pid, entry] of Object.entries(correction) as [string, { rid: ObjectId }][]) {
                if (this.response.body.rdict[String(entry.rid)]?.setPractice) delete correction[pid];
            }
            for (const rid of Object.keys(this.response.body.rdict)) {
                if (this.response.body.rdict[rid]?.setPractice) delete this.response.body.rdict[rid];
            }
        }
        if (teamMode && this.response.body.rdocs.length) {
            Object.assign(
                this.response.body.udict,
                await user.getList(authoritativeDomainId, Array.from(new Set(this.response.body.rdocs.map((rdoc: any) => rdoc.uid)))),
            );
        }
        if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            const rdocs: any[] = this.response.body.rdocs || [];
            const rdictKeys = Object.keys(this.response.body.rdict || {});
            const psdictKeys = Object.keys(this.response.body.psdict || {});
            const combined = [
                ...rdocs,
                ...rdictKeys.map((key) => this.response.body.rdict[key]),
                ...psdictKeys.map((key) => this.response.body.psdict[key]),
            ];
            if (combined.length) {
                const projectionPreload = { now, afterDeadlineOpen: afterDeadline.open };
                const projected = typeof contest.applyProjectionBatch === 'function'
                    ? await contest.applyProjectionBatch(this.tdoc, combined, this.user, projectionPreload)
                    : await Promise.all(combined.map((item) => contest.applyProjection(this.tdoc, item, this.user, projectionPreload)));
                let offset = 0;
                this.response.body.rdocs = projected.slice(offset, offset + rdocs.length);
                offset += rdocs.length;
                for (const key of rdictKeys) {
                    this.response.body.rdict[key] = projected[offset++];
                }
                for (const key of psdictKeys) {
                    this.response.body.psdict[key] = projected[offset++];
                }
            }
        }
    }

    @param('tid', Types.ObjectId)
    @param('content', Types.Content)
    @param('subject', Types.Int)
    async postClarification(_domainId: string, tid: ObjectId, content: string, subject: number) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!this.tsdoc?.attend) throw new ContestNotAttendedError(authoritativeDomainId, tid);
        if (!contest.isOngoing(this.tdoc)) throw new ContestNotLiveError(authoritativeDomainId, tid);
        await this.limitRate('add_discussion', 3600, 60);
        await contest.addClarification(authoritativeDomainId, tid, this.user._id, content, this.request.ip, subject);
        if (!this.user.own(this.tdoc)) {
            await message.send(
                1,
                (this.tdoc.maintainer || []).concat(this.tdoc.owner),
                JSON.stringify({
                    message: 'Contest {0} has a new clarification about {1}, please go to contest clarifications page to reply.',
                    params: [this.tdoc.title, subject > 0 ? `#${this.tdoc.pids.indexOf(subject) + 1}` : 'the contest'],
                    url: this.url('contest_clarification', { tid }),
                }),
                message.FLAG_I18N | message.FLAG_UNREAD,
            );
        }
        this.back();
    }
}

async function assertLegacyExamPaper(
    authoritativeDomainId: string, current: Tdoc | undefined, pids: number[], pidsChanged: boolean,
    nextExamScores: Tdoc['score'], nextExamPaperQuotas: ExamPaperQuotas | null, nextExamPassScore: number | null,
    settings?: Pick<Tdoc, 'rule' | 'hidden'>,
) {
    const poolPids = normalizeExamPaperPids(pids);
    let examPaperKinds: Map<number, ProblemKind> | undefined;
    if (nextExamPaperQuotas) {
        const pdict = await problem.getList(authoritativeDomainId, poolPids, true, true, ['docId', 'problemKind'], true);
        examPaperKinds = new Map<number, ProblemKind>();
        for (const pid of poolPids) {
            const pdoc = pdict[pid];
            if (!pdoc) throw new ValidationError('pids');
            examPaperKinds.set(pid, effectiveProblemKind(pdoc));
        }
        try {
            assertExamPaperPoolSatisfiesQuotas(poolPids, examPaperKinds, nextExamPaperQuotas);
        } catch (error) {
            if (error instanceof TypeError && error.message === 'exam_paper_pool_short') {
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`题型数量不足，不能保存抽题`);
            }
            throw error;
        }
    }
    const maximum = examDefinitePaperMax(
        { score: nextExamScores ?? current?.score, examPaperQuotas: nextExamPaperQuotas }, poolPids, examPaperKinds,
    );
    if (maximum === null) {
        // A historical draw without a pass line can keep its original weights on a settings-only edit.
        const unchangedDraw = current?.rule === 'exam' && settings?.rule === 'exam' && (!current.hidden || settings.hidden)
            && current.examPassScore == null && nextExamPassScore === null
            && legacyPaperVersion(current) === legacyPaperVersion({
                ...current, pids, score: nextExamScores ?? current.score, examPaperQuotas: nextExamPaperQuotas ?? undefined,
            });
        if (!unchangedDraw) {
            throw new ValidationError('problemScores', null, localizedErrorText`抽题时，同一题型的候选题分值必须一致。请选中该题型的全部候选题一起改分。`);
        }
    }
    if (nextExamPassScore !== null) {
        try {
            assertExamPassScoreFitsPaper(nextExamPassScore, maximum);
        } catch (error) {
            if (error instanceof TypeError && error.message === 'exam_pass_score_above_max') {
                throw new ValidationError('examPassScore', null, localizedErrorText`及格分高于卷面满分`);
            }
            throw error;
        }
    }
    if (current) {
        let previousExamPaperQuotas: ExamPaperQuotas | null = null;
        try {
            previousExamPaperQuotas = readExamPaperQuotas(current.examPaperQuotas);
        } catch {
            if (nextExamPaperQuotas !== null) {
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`抽题配额无效`);
            }
        }
        const examPaperDrawTouched = previousExamPaperQuotas !== null || nextExamPaperQuotas !== null;
        const examPaperQuotasChanged = !examPaperQuotasEqual(previousExamPaperQuotas, nextExamPaperQuotas);
        const examPaperPoolChanged = examPaperDrawTouched && pidsChanged;
        if (examPaperQuotasChanged || examPaperPoolChanged) {
            const started = await contest.countStatus(authoritativeDomainId, {
                docId: current.docId,
                $or: [{ startAt: { $exists: true } }, { examPaperPids: { $exists: true } }],
            });
            if (started) {
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`考试已有人开考，不能改抽题`);
            }
        }
    }
}

export class ContestEditHandler extends Handler {
    tdoc: Tdoc;

    @param('tid', Types.ObjectId, true)
    async prepare(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (tid) {
            this.tdoc = await contest.get(authoritativeDomainId, tid);
            if (!this.tdoc) throw new ContestNotFoundError(authoritativeDomainId, tid);
            if (this.tdoc.rule === 'contest') {
                if (storedSetConfigOrNull(this.tdoc)?.purpose !== 'contest') throw new ContestNotFoundError(authoritativeDomainId, tid);
            } else if (!contest.RULES[this.tdoc.rule] || contest.RULES[this.tdoc.rule].hidden) {
                throw new ContestNotFoundError(authoritativeDomainId, tid);
            }
            await hideAssignRestrictedContest(authoritativeDomainId, this.tdoc, this.user);
            const access = await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, this.tdoc);
            if (!access.canEditContent) {
                if (this.user.own(this.tdoc, true)) this.checkPerm(PERM.PERM_EDIT_CONTEST_SELF);
                else this.checkPerm(PERM.PERM_EDIT_CONTEST);
            }
        } else this.checkPerm(PERM.PERM_CREATE_CONTEST);
    }

    @param('tid', Types.ObjectId, true)
    async get(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        this.response.template = 'contest_edit.html';
        const rules = {};
        for (const i in contest.RULES) {
            if (!contest.RULES[i].hidden) {
                rules[i] = contest.RULES[i].TEXT;
            }
        }
        let ts = Date.now();
        ts = ts - (ts % (15 * Time.minute)) + 15 * Time.minute;
        const beginAt = moment(this.tdoc?.beginAt || new Date(ts)).tz(this.user.timeZone);
        const canManageTeamBatches = contestTeamBatch.canManageTeamBatches(this.user);
        const [activeTeamCount, recordCount, teamBatches, pdict, linkedActiveEvents] = await Promise.all([
            tid ? contestTeam.countActiveTeams(authoritativeDomainId, tid) : Promise.resolve(0),
            tid ? record.coll.countDocuments({ domainId: authoritativeDomainId, contest: tid }) : Promise.resolve(0),
            canManageTeamBatches ? contestTeamBatch.listBatches(authoritativeDomainId) : Promise.resolve([]),
            tid && this.tdoc.pids?.length
                ? problem.getList(authoritativeDomainId, this.tdoc.pids, true, true, ['docId', 'pid', 'title', 'problemKind'], true)
                : Promise.resolve({}),
            tid && typeof examEvent.listActiveKryptonEventsForContest === 'function'
                ? examEvent.listActiveKryptonEventsForContest(authoritativeDomainId, tid, 5)
                : Promise.resolve([]),
        ]);
        const participationRevision = this.tdoc?.participationRevision ?? 0;
        const canUpdatePlannedTeamBatch =
            canManageTeamBatches &&
            (!tid || (new Date() < this.tdoc.beginAt && recordCount === 0 && activeTeamCount === 0 && !this.tdoc.teamBatchId));

        // Hydrate the school + user-group catalog when krypton-userbind is
        // loaded, so the participant-scope picker in the editor doesn't
        // have to make a second roundtrip. Non-unrestricted teachers only
        // receive schools within resolveStaffSchoolScope plus saved schools.
        const unrestricted = contestGroupsUnrestricted(this.user);
        const savedSchoolIds = this.tdoc ? storedParticipantSchoolIds(this.tdoc.participantSchoolIds) : [];
        let scopeSchools: any[] = [];
        try {
            scopeSchools = await contestEditScopeSchools(authoritativeDomainId, this.user, savedSchoolIds, unrestricted);
        } catch (error) {
            logger.error('Contest school catalog lookup failed domain=%s error=%o', authoritativeDomainId, error);
        }
        const savedGroupIds = this.tdoc ? storedParticipantGroupIds(this.tdoc.participantGroupIds) : [];
        const scopeGroupsRequired = Boolean(
            this.tdoc && (this.tdoc.participationMode || 'individual') !== 'team' && this.tdoc.participantScopeMode === 'groups',
        );
        let scopeGroups: ContestScopeGroupView[] = [];
        try {
            scopeGroups = await contestEditScopeGroups(
                authoritativeDomainId,
                this.user,
                savedGroupIds,
                unrestricted,
            );
        } catch (error) {
            logger.error('Contest group catalog lookup failed domain=%s error=%o', authoritativeDomainId, error);
            if (scopeGroupsRequired) throw error;
        }

        this.response.body = {
            rules,
            tdoc: this.tdoc,
            ...(tid && !this.tdoc.setConfig
                ? { legacyPaperVersion: legacyPaperVersion(this.tdoc), legacyPaperRetryVersion: competitionPaperRetryVersion(this.tdoc) } : {}),
            inviteCode: tid ? (this.tdoc._code ?? '') : '',
            pdict,
            duration: tid && this.tdoc.beginAt instanceof Date && this.tdoc.endAt instanceof Date
                ? -beginAt.diff(this.tdoc.endAt, 'hour', true)
                : 2,
            pids: tid ? this.tdoc.pids.join(',') : '',
            beginAt,
            page_name: tid ? 'contest_edit' : 'contest_create',
            files: tid ? this.tdoc.files : [],
            urlForFile: (filename: string) => this.url('contest_file_download', { tid, filename, type: 'public' }),
            scopeSchools,
            scopeGroups,
            canAutoHideProblems: canAutoHideContestProblems(this.user),
            activeTeamCount,
            recordCount,
            participationRevision,
            canManageTeamBatches,
            canUpdatePlannedTeamBatch,
            teamBatches: teamBatches.map((batch) => ({
                batchId: batch.batchId,
                name: batch.name,
                status: batch.status,
                teamCount: batch.teamCount,
                memberCount: batch.memberCount,
                closedAt: batch.closedAt,
            })),
            teamModeClearConfirmation: tid && activeTeamCount > 0 ? contest.teamModeClearConfirmation(tid, participationRevision) : '',
            vigilGlobalProcessWhitelist: parseStringList(system.get('vigil.processWhitelistGlobal')),
            vigilLinkedExamEvents: (linkedActiveEvents ?? []).map((event) => ({
                id: typeof event._id === 'string' ? event._id : event._id.toHexString(),
                title: event.title,
            })),
        };
    }

    @param('tid', Types.ObjectId)
    @param('legacyPaperVersion', Types.String)
    @param('savedPaperVersion', Types.String)
    @serializedContestEdit
    async postResumePaper(_domainId: string, tid: ObjectId, original: string, saved: string) {
        const domainId = String(this.domain._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const token = this.tdoc.statusRecalcToken;
        if (!token || !original || original !== competitionPaperRetryVersion(this.tdoc) || saved !== legacyPaperVersion(this.tdoc)) {
            throw new ValidationError('legacyPaperVersion', null, localizedErrorText`试卷或待处理状态已变化，请刷新后核对。`);
        }
        await saveContestVisibility(this, this.tdoc, this.tdoc.pids, async (visibility) => {
            if (visibility.autoHidePendingPids) await contest.edit(domainId, tid, visibility);
            return tid;
        });
        await finishLegacyPaperRecalc(contest, document, this.tdoc, this.user._id, token);
        logger.info('Competition paper visibility resumed domain=%s contest=%s actor=%d', domainId, tid, this.user._id);
        this.response.body = { tid, legacyPaperVersion: saved };
    }

    @param('tid', Types.ObjectId)
    @param('pids', Types.Content, true)
    @param('problemScores', Types.Content, true)
    @param('paperEdit', Types.Content, true)
    @param('hintOverrides', Types.Content, true)
    @param('hintRevision', Types.PositiveInt, true)
    @serializedContestEdit
    async postUpdateProblems(_domainId: string, tid: ObjectId, rawPids = '', problemScores?: string, paperEdit?: string,
        hintOverrides?: string, hintRevision?: number) {
        const domainId = String(this.domain._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const pids = parseProblemDocIds(rawPids);
        await assertProblemBankSelection(domainId, pids, this.user, this.tdoc.pids);
        await assertContainerProblemKinds(domainId, 'exam', pids, this.tdoc.pids);
        if (!storedSetConfigOrNull(this.tdoc)) {
            const legacy = await planLegacyPaperEdit(problem, this.tdoc, 'exam', pids, paperEdit, hintOverrides, problemScores, hintRevision);
            const { patch, poolChanged, quotasChanged, quotas, unsetQuotas, version, updateVisibility, recalcToken, pending } = legacy;
            if (patch.score || quotasChanged) {
                await assertLegacyExamPaper(domainId, this.tdoc, pids, poolChanged, patch.score, quotas, parseExamPassScore(this.tdoc.examPassScore));
            }
            const persist = async (visibility: Partial<VisibilityProgress>) => {
                if (Object.keys(patch).length || unsetQuotas || visibility.autoHidePendingPids) {
                    await contest.edit(domainId, tid, { ...patch, ...visibility }, unsetQuotas ? { unset: { examPaperQuotas: 1 } } : {});
                }
                return tid;
            };
            if (updateVisibility) await saveContestVisibility(this, this.tdoc, pids, persist);
            else await persist({});
            if (recalcToken) await finishLegacyPaperRecalc(contest, document, this.tdoc, this.user._id, recalcToken);
            logger.info('Legacy exam paper saved domain=%s contest=%s actor=%d fields=%j unsetQuotas=%s visibility=%s recalc=%s pending=%s',
                domainId, tid, this.user._id, Object.keys(patch), unsetQuotas, updateVisibility, Boolean(recalcToken), pending);
            this.response.body = { tid, legacyPaperVersion: version, legacyPaperPending: pending };
            return;
        }
        const plan = await planSetPaperEdit(this.tdoc, pids, problemScores, paperEdit, this.user._id, { model: problem, hintOverrides, hintRevision });
        if (plan.confirmation) {
            this.response.body = { confirmation: plan.confirmation };
            return;
        }
        const { patch, needsRecalc } = plan;
        await saveContestVisibility(this, this.tdoc, pids, async (visibility) => {
            if (plan.audit) await oplog.add({ type: 'set.paper-score-change', stage: 'confirmed', ...plan.audit, time: new Date() });
            await contest.edit(domainId, tid, { ...patch, ...visibility }, { confirmedPaperCorrection: Boolean(plan.audit) });
            return tid;
        });
        if (needsRecalc) await contest.recalcConfiguredSet({ ...this.tdoc, ...patch }, plan.changedPids);
        logger.info('Problem set paper updated domain=%s contest=%s actor=%d problems=%d', domainId, tid, this.user._id, pids.length);
        this.response.body = { tid, revision: plan.revision };
    }

    @param('tid', Types.ObjectId, true)
    @param('beginAtDate', Types.Date)
    @param('beginAtTime', Types.Time)
    @param('duration', Types.Float)
    @param('title', Types.Title)
    @param('content', Types.Content, true)
    @param('rule', Types.String)
    @param('pids', Types.Content, true)
    @param('rated', Types.Boolean)
    @param('code', Types.String, true)
    @param('autoHide', Types.Boolean)
    @param('assign', Types.CommaSeperatedArray, true)
    @param('hidden', Types.Boolean)
    @param('lock', Types.UnsignedInt, true)
    @param('contestDuration', Types.Float, true)
    @param('maintainer', Types.NumericArray, true)
    @param('allowViewCode', Types.Boolean)
    @param('allowPrint', Types.Boolean)
    @param('keepScoreboardHidden', Types.Boolean)
    @param('allowVirtual', Types.Boolean, true)
    @param('allowPostContestPractice', Types.Boolean, true)
    @param('allowPostContestView', Types.Boolean, true)
    @param('allowPostContestSubmit', Types.Boolean, true)
    @param('langs', Types.CommaSeperatedArray, true)
    // ── Krypton: client-required & Vigil anti-cheat ─────────────────────
    @param('vigilEnabled', Types.Boolean)
    @param('entryMode', Types.Range(['open', 'client_required']), true)
    @param('approvalMode', Types.Range(['strict', 'auto']), true)
    @param('lockdownMode', Types.Boolean)
    @param('networkLockdownMode', Types.Boolean)
    @param('networkLockdownFailurePolicy', Types.Range(['strict', 'report_only', 'off']), true)
    @param('networkWhitelistHosts', Types.Content, true)
    @param('networkWhitelistIps', Types.Content, true)
    @param('networkWhitelistPorts', Types.Content, true)
    @param('pauseOnDisconnect', Types.Boolean)
    @param('screenshotIntervalMs', Types.UnsignedInt, true)
    @param('exclusive', Types.Any, true)
    @param('clientLoginBlockBeforeMinutes', Types.UnsignedInt, true)
    @param('clientLoginBlockAfterMinutes', Types.UnsignedInt, true)
    // ── Krypton: live media + recording + event detection ───────────────
    @param('liveEnabled', Types.Boolean)
    @param('recordEnabled', Types.Boolean)
    @param('cameraEnabled', Types.Boolean)
    @param('screenshotJitterMs', Types.UnsignedInt, true)
    @param('vigilProcessWhitelist', Types.Content, true)
    @param('reviewProcessStarts', Types.Boolean, true)
    // ── Krypton: participant scope ──────────────────────────────────────
    @param('participantScopeMode', Types.Range(['none', 'schools', 'groups']), true)
    @param('participantSchoolIds', Types.CommaSeperatedArray, true)
    @param('participantGroupIds', Types.CommaSeperatedArray, true)
    @param('participationMode', Types.Range(['individual', 'team']), true)
    @param('participationRevision', Types.UnsignedInt, true)
    @param('teamModeClearConfirmation', Types.String, true)
    @param('plannedTeamBatchId', Types.ObjectId, true)
    @param('examPaperQuotas', Types.Content, true)
    @param('examShowVerdict', Types.Boolean, true)
    @param('examPassScore', Types.Content, true)
    @param('examAttemptLimit', Types.Content, true)
    @param('examScores', Types.Content, true)
    @param('audienceOnly', Types.Boolean, true)
    @param('hintOverrides', Types.Content, true)
    @param('legacyPaperVersion', Types.String, true)
    @serializedContestEdit
    async postUpdate(
        _domainId: string,
        tid: ObjectId,
        beginAtDate: string,
        beginAtTime: string,
        duration: number,
        title: string,
        content: string,
        rule: string,
        _pids = '',
        rated = false,
        _code = '',
        autoHide = false,
        assign?: string[],
        hidden = false,
        lock: number = null,
        contestDuration: number = null,
        _maintainer: number[] = [],
        allowViewCode = false,
        allowPrint = false,
        keepScoreboardHidden = false,
        allowVirtual: boolean = null,
        allowPostContestPractice: boolean = null,
        allowPostContestView: boolean = null,
        allowPostContestSubmit: boolean = null,
        langs: string[] = [],
        vigilEnabled = false,
        entryMode: 'open' | 'client_required' = 'open',
        approvalMode: 'strict' | 'auto' = 'strict',
        lockdownMode = false,
        networkLockdownMode = false,
        networkLockdownFailurePolicy: 'strict' | 'report_only' | 'off' = 'strict',
        networkWhitelistHosts = '',
        networkWhitelistIps = '',
        networkWhitelistPorts = '',
        _pauseOnDisconnect = false,
        screenshotIntervalMs: number = null,
        exclusive: unknown = undefined,
        clientLoginBlockBeforeMinutes: number = null,
        clientLoginBlockAfterMinutes: number = null,
        liveEnabled = true,
        recordEnabled = false,
        cameraEnabled = true,
        screenshotJitterMs: number = null,
        vigilProcessWhitelist = '',
        reviewProcessStarts = false,
        participantScopeMode: 'none' | 'schools' | 'groups' = 'none',
        participantSchoolIds: string[] = [],
        participantGroupIds: string[] = [],
        participationMode: 'individual' | 'team' = null,
        participationRevision: number = null,
        teamModeClearConfirmation = '',
        plannedTeamBatchId: ObjectId = null,
        examPaperQuotas = '',
        examShowVerdict: boolean = undefined,
        examPassScore = '',
        examAttemptLimit = '',
        examScores = '',
        audienceOnly = false,
        rawHintOverrides?: string,
        expectedPaperVersion?: string,
    ) {
        content = content ?? '';
        const rawBodyExclusive = this.request?.body && typeof this.request.body === 'object' && !Array.isArray(this.request.body)
            && Object.hasOwn(this.request.body, 'exclusive')
            ? (this.request.body as Record<string, unknown>).exclusive
            : undefined;
        if (isTruthyExclusiveInput(exclusive) || isTruthyExclusiveInput(rawBodyExclusive)) {
            throw new ValidationError('exclusive', null, localizedErrorText`已移除「锁定考试」设置，不再支持开启锁定考试。`);
        }
        const creatingContest = !tid;
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        const setConfig = this.tdoc ? storedSetConfigOrNull(this.tdoc) : null;
        if (rawHintOverrides !== undefined) {
            throw new ValidationError('hintOverrides', null, localizedErrorText`请刷新组卷页后再保存测试点提示。`);
        }
        if (setConfig) {
            if (rule !== this.tdoc.rule) throw new ValidationError('rule', null, localizedErrorText`请在高级设置中调整计分方式。`);
            if (rated) throw new ValidationError('rated', null, localizedErrorText`新版题目集暂不支持开启 Rated 计分。`);
        } else if (!Object.keys(contest.RULES).includes(rule) || contest.RULES[rule].hidden) throw new ValidationError('rule');
        if (audienceOnly && !setConfig) throw new ValidationError('setConfig');
        const effectiveParticipationMode = participationMode || (this.tdoc ? contest.getParticipationMode(this.tdoc) : 'individual');
        if (!creatingContest && this.tdoc && effectiveParticipationMode === 'team') {
            const practiceEnabled = setConfig
                ? deadlineMode(setConfig.settings.late) === 'practice'
                : Boolean(this.tdoc.legacyDeadline && deadlineMode(this.tdoc.legacyDeadline.late) === 'practice');
            if (practiceEnabled) {
                throw new ValidationError('participationMode', null, localizedErrorText`小组模式不支持截止后补题`);
            }
        }
        if (!creatingContest && this.tdoc && readUnrankRoster(this.tdoc).kind !== 'off') {
            try {
                assertUnrankRosterCanEnable(setConfig ? unrankRosterRule(this.tdoc) : rule, effectiveParticipationMode);
            } catch (error) {
                if (error instanceof ValidationError) {
                    throw new ValidationError('rule', null, localizedErrorText`这场比赛已打开指定打星名单，请先关闭后再修改赛制或参赛方式。`);
                }
                throw error;
            }
        }
        const existingTeamBatchId = this.tdoc?.teamBatchId ? new ObjectId(this.tdoc.teamBatchId) : null;
        const existingPlannedTeamBatchId = this.tdoc?.plannedTeamBatchId ? new ObjectId(this.tdoc.plannedTeamBatchId) : null;
        if (audienceOnly && effectiveParticipationMode === 'team') plannedTeamBatchId = existingPlannedTeamBatchId;
        if (plannedTeamBatchId && effectiveParticipationMode !== 'team') throw new ValidationError('plannedTeamBatchId');
        const requestedPlannedTeamBatchId = effectiveParticipationMode === 'team' ? plannedTeamBatchId : null;
        const plannedTeamBatchChanged =
            !!existingPlannedTeamBatchId !== !!requestedPlannedTeamBatchId ||
            (!!existingPlannedTeamBatchId && !!requestedPlannedTeamBatchId && !existingPlannedTeamBatchId.equals(requestedPlannedTeamBatchId));
        if (plannedTeamBatchChanged) {
            if (!contestTeamBatch.canManageTeamBatches(this.user)) throw new PermissionError(PERM.PERM_EDIT_CONTEST);
            if (existingTeamBatchId) {
                throw new ValidationError('plannedTeamBatchId', null, localizedErrorText`A finalized contest roster cannot be rebound.`);
            }
            if (requestedPlannedTeamBatchId && !(await contestTeamBatch.getBatch(authoritativeDomainId, requestedPlannedTeamBatchId))) {
                throw new ValidationError('plannedTeamBatchId');
            }
        }

        // Participant scope normalization (§5.2): the two lists are
        // mutually exclusive — clear whichever isn't active.
        const unrestricted = contestGroupsUnrestricted(this.user);
        let sids: ObjectId[] = [];
        if (participantScopeMode === 'schools') {
            const previousSchools = creatingContest || !this.tdoc ? [] : storedParticipantSchoolIds(this.tdoc.participantSchoolIds);
            sids = parseSchoolIdList('participantSchoolIds', participantSchoolIds);
            if (!sids.length && participantSchoolIds.length) {
                throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
            }
            await assertContestSchoolsAttachable(authoritativeDomainId, this.user, {
                field: 'participantSchoolIds',
                previous: previousSchools,
                next: sids,
                unrestricted,
            });
        }
        let gids: ObjectId[] = [];
        const previous = creatingContest || !this.tdoc ? [] : storedParticipantGroupIds(this.tdoc.participantGroupIds);
        if (participantScopeMode === 'groups') {
            gids = parseGroupIdList('participantGroupIds', participantGroupIds);
            // 空白 token 会被 parseGroupIdList 跳过。全被跳过时不能静默存成空范围。
            if (!gids.length && participantGroupIds.length) throw new ValidationError('participantGroupIds');
            await assertGroupsAttachable(authoritativeDomainId, this.user, {
                field: 'participantGroupIds',
                previous,
                next: gids,
                unrestricted,
            });
        }
        if (!creatingContest && setConfig) {
            assertContestAuthorizationGroupsInScope(setConfig, participantScopeMode, gids);
        }

        const audience = { _code, participantScopeMode, participantSchoolIds: sids, participantGroupIds: gids };
        const participationOptions = {
            actor: this.user,
            expectedParticipationRevision: participationRevision ?? (this.tdoc?.participationRevision || 0),
            teamModeClearConfirmation,
        };
        const saveTeamBatch = async () => {
            if (effectiveParticipationMode === 'individual' && existingTeamBatchId) {
                await contestTeamBatch.clearContestTeamBatchPointers(authoritativeDomainId, tid, { user: this.user });
            } else if (this.tdoc && plannedTeamBatchChanged) {
                await contestTeamBatch.setContestPlannedBatch(authoritativeDomainId, tid, requestedPlannedTeamBatchId, existingPlannedTeamBatchId, {
                    user: this.user,
                });
            }
        };
        if (audienceOnly) {
            const patch = { ...audience, participationMode: effectiveParticipationMode, setAudienceConfirmed: true };
            await assertSetBasicEdit(this.tdoc, patch);
            await contest.edit(authoritativeDomainId, tid, patch, participationOptions);
            await saveTeamBatch();
            logger.info('Contest audience updated domain=%s uid=%s tid=%s mode=%s groups=%d schools=%d participation=%s',
                authoritativeDomainId, this.user._id, tid, participantScopeMode, gids.length, sids.length, effectiveParticipationMode);
            this.response.body = { tid };
            this.response.redirect = this.url('contest_detail', { tid });
            return;
        }

        const pids = parseProblemDocIds(_pids);
        if (!setConfig && rule !== 'exam' && examPaperQuotas) {
            throw new ValidationError('examPaperQuotas', null, localizedErrorText`只有选择题考试能设置抽题`);
        }
        if (!setConfig && rule !== 'exam' && examShowVerdict !== undefined) {
            throw new ValidationError('examShowVerdict', null, localizedErrorText`只有选择题考试能设置是否显示对错`);
        }
        if (!setConfig && !TEACH_SCORED_CONTEST_RULES.includes(rule) && examScores) {
            throw new ValidationError('examScores', null, localizedErrorText`只有考试和 OI/IOI 比赛能设置题目分数`);
        }
        if (!setConfig && rule !== 'exam' && examPassScore) {
            throw new ValidationError('examPassScore', null, localizedErrorText`只有选择题考试能设置及格分`);
        }
        if (!setConfig && rule !== 'exam' && examAttemptLimit) {
            throw new ValidationError('examAttemptLimit', null, localizedErrorText`只有选择题考试能设置补考次数`);
        }
        let nextExamScores: Record<number, number> | undefined;
        if ((setConfig || TEACH_SCORED_CONTEST_RULES.includes(rule)) && examScores) {
            try {
                nextExamScores = examScoresForPool(parseContestProblemScores(JSON.parse(examScores)), pids);
            } catch {
                throw new ValidationError('examScores', null, localizedErrorText`考试分数无效`);
            }
        }
        let nextExamPassScore: number | null = null;
        let nextExamAttemptLimit = 1;
        if (!setConfig && rule === 'exam') {
            try {
                nextExamPassScore = parseExamPassScore(examPassScore);
            } catch {
                throw new ValidationError('examPassScore', null, localizedErrorText`考试及格分无效`);
            }
            try {
                nextExamAttemptLimit = parseExamAttemptLimit(examAttemptLimit);
            } catch {
                throw new ValidationError('examAttemptLimit', null, localizedErrorText`考试补考次数无效`);
            }
        }
        let nextExamPaperQuotas: ExamPaperQuotas | null = null;
        if (!setConfig && examPaperQuotas) {
            try {
                nextExamPaperQuotas = parseExamPaperQuotas(JSON.parse(examPaperQuotas));
            } catch {
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`抽题配额无效`);
            }
        }
        if (tid) {
            assertLegacySettingsPaper(this.tdoc, expectedPaperVersion, {
                rule, pids, score: nextExamScores ?? this.tdoc.score, examPaperQuotas: nextExamPaperQuotas ?? undefined,
            });
        }
        const previousPids = new Set(this.tdoc?.pids || []);

        // Only the versioned settings editor owns a configured set's window.
        // Audience and advanced forms include display defaults for unscheduled drafts.
        const legacyWindow = () => {
            const beginAtMoment = moment.tz(`${beginAtDate} ${beginAtTime}`, this.user.timeZone);
            if (!beginAtMoment.isValid()) throw new ValidationError('beginAtDate', 'beginAtTime');
            const endAt = beginAtMoment.clone().add(duration, 'hours').toDate();
            if (beginAtMoment.isSameOrAfter(endAt)) throw new ValidationError('duration');
            return { beginAt: beginAtMoment.toDate(), endAt };
        };
        const { beginAt, endAt } = setConfig ? this.tdoc : legacyWindow();

        const previousSortedPids = Array.from(previousPids).sort((a, b) => a - b);
        const nextSortedPids = [...pids].sort((a, b) => a - b);
        const pidsChanged =
            previousSortedPids.length !== nextSortedPids.length || previousSortedPids.some((pid, index) => pid !== nextSortedPids[index]);

        const lockAt = setConfig ? this.tdoc.lockAt ?? null : lock ? moment(endAt).add(-lock, 'minutes').toDate() : null;
        if (!setConfig && lockAt && contestDuration) throw new ValidationError('lockAt', 'duration');
        const statusRecalcReasons: string[] = [];
        let lockBoundaryChanged = false;
        if (tid) {
            const timestamp = (value: Date | null | undefined) => value?.getTime() ?? null;
            if (timestamp(this.tdoc.beginAt) !== timestamp(beginAt)) statusRecalcReasons.push('beginAt');
            if (timestamp(this.tdoc.endAt) !== timestamp(endAt)) statusRecalcReasons.push('endAt');
            if (pidsChanged) statusRecalcReasons.push('pids');
            if (this.tdoc.rule !== rule) statusRecalcReasons.push('rule');
            lockBoundaryChanged = timestamp(this.tdoc.lockAt) !== timestamp(lockAt);
            if (lockBoundaryChanged) statusRecalcReasons.push('lockAt');
            if (this.tdoc.statusRecalcToken) statusRecalcReasons.push('pending');
            if (
                nextExamScores &&
                pids.some((pid) => contestProblemScoreWeight(this.tdoc, pid) !== (nextExamScores[pid] ?? 100))
            ) {
                statusRecalcReasons.push('score');
            }
        }
        let statusRecalcToken = statusRecalcReasons.length ? randomstring(24) : null;
        await assertProblemBankSelection(authoritativeDomainId, pids, this.user, this.tdoc?.pids);
        await assertContainerProblemKinds(authoritativeDomainId, setConfig ? 'exam' : teachTypeOfContestRule(rule), pids, this.tdoc?.pids ?? []);
        if (setConfig) {
            await assertSetBasicEdit(this.tdoc, { rule, pids, ...(nextExamScores ? { score: nextExamScores } : {}) });
        } else {
            await assertLegacyExamPaper(authoritativeDomainId, tid ? this.tdoc : undefined, pids, pidsChanged,
                nextExamScores, nextExamPaperQuotas, nextExamPassScore, { rule, hidden });
        }

        if (!creatingContest && !setConfig && rule === 'exam' && this.tdoc?.legacyDeadline?.late.enabled) {
            const onTimeAt = this.tdoc.legacyDeadline.late.onTimeAt;
            if (beginAt > onTimeAt || endAt <= onTimeAt) {
                throw setValidationError('duration', setConfigMessage('set_config_late_outside_window'));
            }
        }
        // Normalize the shared client-entry contract before the first write so
        // a participation-mode change can never leave a half-configured team contest.
        if (effectiveParticipationMode === 'team') {
            vigilEnabled = true;
            entryMode = 'client_required';
            rated = false;
        } else if (entryMode === 'client_required') vigilEnabled = true;
        else if (!vigilEnabled) entryMode = 'open';
        if (setConfig) rated = false;

        // ── Krypton: Vigil anti-cheat normalization & pre-write validation ─────
        if (!vigilEnabled) {
            networkLockdownMode = false;
            networkLockdownFailurePolicy = 'off';
        } else if (!networkLockdownMode) {
            networkLockdownFailurePolicy = 'off';
        }

        // Default lockout-window values when the editor leaves them blank
        // (i.e., the param decoded to `null`). The 60/30 default mirrors
        // §7.2 and the v1 migration backfill in krypton-vigilguard.
        const beforeMin = clientLoginBlockBeforeMinutes ?? 60;
        const afterMin = clientLoginBlockAfterMinutes ?? 30;
        if (!Number.isSafeInteger(beforeMin) || beforeMin < 0 || beforeMin > MAX_POST_EXAM_BUFFER_MINUTES) {
            throw new ValidationError('clientLoginBlockBeforeMinutes', null, localizedErrorText`开考前封锁时长必须是 0 到 ${MAX_POST_EXAM_BUFFER_MINUTES} 之间的整数分钟。`);
        }
        if (!Number.isSafeInteger(afterMin) || afterMin < 0 || afterMin > MAX_POST_EXAM_BUFFER_MINUTES) {
            throw new ValidationError('clientLoginBlockAfterMinutes', null, localizedErrorText`考后封锁与缓冲时长必须是 0 到 ${MAX_POST_EXAM_BUFFER_MINUTES} 之间的整数分钟。`);
        }
        if (beginAt instanceof Date && Number.isFinite(beginAt.getTime())) {
            const blockStart = new Date(beginAt.getTime() - beforeMin * 60_000);
            if (Number.isNaN(blockStart.getTime())) {
                throw new ValidationError('clientLoginBlockBeforeMinutes', null, localizedErrorText`开考前封锁时长超出有效时间范围。`);
            }
        }
        if (endAt instanceof Date && Number.isFinite(endAt.getTime())) {
            try {
                contestBufferEndAt(endAt, {
                    entryMode,
                    clientLoginBlockAfterMinutes: afterMin,
                    postExamBufferMinutes: this.tdoc?.postExamBufferMinutes,
                });
            } catch (error) {
                if (error instanceof TypeError && (error.message === 'exam_control_time_invalid' || error.message === 'exam_control_buffer_invalid')) {
                    throw new ValidationError('clientLoginBlockAfterMinutes', null, localizedErrorText`考后封锁与缓冲时长过大，已超出有效时间范围。`);
                }
                throw error;
            }
        }
        if (
            entryMode === 'client_required'
            && beginAt instanceof Date && Number.isFinite(beginAt.getTime())
            && endAt instanceof Date && Number.isFinite(endAt.getTime())
            && beginAt < endAt
        ) {
            try {
                effectiveLockoutWindow({
                    beginAt,
                    endAt,
                    entryMode,
                    clientLoginBlockBeforeMinutes: beforeMin,
                    clientLoginBlockAfterMinutes: afterMin,
                } as Tdoc);
            } catch (error) {
                if (error instanceof TypeError) {
                    throw new ValidationError('clientLoginBlockAfterMinutes', null, localizedErrorText`封锁时间窗口超出有效时间范围。`);
                }
                throw error;
            }
        }

        const shotMs = screenshotIntervalMs ?? 60000;
        if (vigilEnabled && shotMs !== this.tdoc?.screenshotIntervalMs && (shotMs < 5000 || shotMs > 600000 || shotMs % 1000)) {
            throw new ValidationError('screenshotIntervalMs', null, localizedErrorText`截图间隔必须是 5 到 600 秒之间的整秒值。`);
        }
        const jitterMs = screenshotJitterMs ?? 30000;
        const networkHosts = parseStringList(networkWhitelistHosts);
        const networkIps = parseStringList(networkWhitelistIps);
        const networkPorts = parsePortList(networkWhitelistPorts);
        const processWhitelist = parseStringList(vigilProcessWhitelist);
        if (reviewProcessStarts && vigilEnabled) {
            const names = new Set([...parseStringList(system.get('vigil.processWhitelistGlobal')), ...processWhitelist]);
            if (!names.size || names.size > 256 || [...names].some((name) => name.length > 260)) {
                throw new ValidationError('vigilProcessWhitelist', null, localizedErrorText`请填写待核程序白名单。合并全局配置后需要 1 至 256 个名称，每个最多 260 个字符。`);
            }
        }

        // recordEnabled implies liveEnabled (cannot record without streaming).
        // If admin set recordEnabled=true but liveEnabled=false, force liveEnabled.
        if (recordEnabled && !liveEnabled) liveEnabled = true;
        // When vigilEnabled=false, all media switches are moot.
        if (!vigilEnabled) {
            liveEnabled = false;
            recordEnabled = false;
            cameraEnabled = false;
        }
        if (!creatingContest && this.tdoc?.recordEnabled && (!vigilEnabled || !recordEnabled || !liveEnabled)) {
            const readinessDb = (this.ctx as { db?: Parameters<typeof assertVigilMediaChange>[0] } | undefined)?.db ?? serviceDb();
            await assertVigilMediaChange(readinessDb, authoritativeDomainId, tid, {
                vigilEnabled,
                liveEnabled,
                recordEnabled,
            });
        }

        const editNow = new Date();
        if (!creatingContest && this.tdoc) {
            await examControlModel().latchContestFeedbackBeforeSettingsChange(authoritativeDomainId, this.tdoc.docId, this.tdoc, editNow);
        }
        const unsetExamPaperQuotas = !setConfig && !creatingContest && nextExamPaperQuotas === null && this.tdoc.examPaperQuotas != null;
        tid = await saveContestVisibility(this, creatingContest ? undefined : this.tdoc, pids, async (visibility) => {
            if (tid) {
                const hints = setConfig ? undefined : await planFormHintOverrides(problem, this.tdoc, pids, rule);
                if (statusRecalcToken && expectedPaperVersion && !setConfig && rule === this.tdoc.rule
                    && visibility.autoHidePendingPids?.length && ['acm', 'oi'].includes(teachTypeOfContestRule(rule))) {
                    const saved = legacyPaperVersion({
                        rule, pids, score: nextExamScores ?? this.tdoc.score, hintOverrides: hints ?? this.tdoc.hintOverrides,
                    });
                    if (saved !== expectedPaperVersion) statusRecalcToken += `.paper.${expectedPaperVersion}.${saved}`;
                }
                await contest.edit(
                    authoritativeDomainId,
                    tid,
                    {
                        rule,
                        pids,
                        ...(hints !== undefined ? { hintOverrides: hints } : {}),
                        rated,
                        ...(!setConfig ? { title, content, beginAt, endAt, duration: contestDuration } : {}),
                        participationMode: effectiveParticipationMode,
                        vigilEnabled,
                        entryMode,
                        autoHide,
                        ...visibility,
                        ...(statusRecalcToken ? { statusRecalcToken } : {}),
                        ...(nextExamPaperQuotas ? { examPaperQuotas: nextExamPaperQuotas } : {}),
                        ...(nextExamScores ? { score: nextExamScores } : {}),
                        ...(setConfig && statusRecalcReasons.includes('score') ? { setConfig: { ...setConfig, revision: setConfig.revision + 1 } } : {}),
                    },
                    {
                        ...participationOptions,
                        ...(unsetExamPaperQuotas ? { unset: { examPaperQuotas: 1 as const } } : {}),
                    },
                );
            } else {
                try {
                    assertSetCreateAllowed(
                        {
                            privEditSystem: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                            createHomework: this.user.hasPerm(PERM.PERM_CREATE_HOMEWORK),
                            createExam: this.user.hasPerm(PERM.PERM_CREATE_CONTEST),
                            createPractice: this.user.hasPerm(PERM.PERM_CREATE_TRAINING),
                        },
                        legacyRuleCreateKind(rule),
                    );
                } catch (error) {
                    rejectSetConfigError('rule', error);
                }
                tid = await contest.add(authoritativeDomainId, title, content, this.user._id, rule, beginAt, endAt, pids, rated, {
                    duration: contestDuration,
                    participationMode: effectiveParticipationMode,
                    vigilEnabled,
                    entryMode,
                    autoHide,
                    ...visibility,
                    ...(!setConfig && allowVirtual != null ? { allowVirtual } : {}),
                    ...(!setConfig && allowPostContestPractice != null ? { allowPostContestPractice } : {}),
                    ...(!setConfig && allowPostContestView != null ? { allowPostContestView } : {}),
                    ...(!setConfig && allowPostContestSubmit != null ? { allowPostContestSubmit } : {}),
                    ...(nextExamPaperQuotas ? { examPaperQuotas: nextExamPaperQuotas } : {}),
                    ...(nextExamScores ? { score: nextExamScores } : {}),
                });
                if (requestedPlannedTeamBatchId) {
                    try {
                        await contestTeamBatch.writeCreatedContestPlannedBatch(authoritativeDomainId, tid, requestedPlannedTeamBatchId, {
                            user: this.user,
                        });
                    } catch (error) {
                        try {
                            await contest.del(authoritativeDomainId, tid);
                        } catch (cleanupError) {
                            logger.error(
                                'Contest planned team-batch create write cleanup failed domain=%s contest=%s actor=%s error=%o cleanupError=%o',
                                authoritativeDomainId,
                                tid,
                                this.user._id,
                                error,
                                cleanupError,
                            );
                        }
                        throw error;
                    }
                }
            }
            return tid;
        }, { autoHide, endAt });

        const unsetExamPassScore = !setConfig && rule === 'exam' && nextExamPassScore === null && this.tdoc?.examPassScore != null;
        const unsetExamAttemptLimit = !setConfig && rule === 'exam' && nextExamAttemptLimit <= 1 && this.tdoc?.examAttemptLimit != null;
        const unsetExamPassOnRuleChange = !setConfig && rule !== 'exam' && this.tdoc?.examPassScore != null;
        const unsetExamLimitOnRuleChange = !setConfig && rule !== 'exam' && this.tdoc?.examAttemptLimit != null;
        const unsetExamShowVerdictOnRuleChange = !setConfig && rule !== 'exam' && this.tdoc && 'examShowVerdict' in this.tdoc;
        const unsetLegacyDeadlineOnRuleChange = !creatingContest && !setConfig && rule !== 'exam' && Boolean(this.tdoc?.legacyDeadline);
        const effectiveAllowPostContestSubmit = !creatingContest && !setConfig && rule === 'exam'
            && this.tdoc?.legacyDeadline && deadlineMode(this.tdoc.legacyDeadline.late) === 'practice'
            ? true : allowPostContestSubmit;
        const savedContest = await contest.edit(authoritativeDomainId, tid, {
            ...(creatingContest ? { assign: assign ?? [] } : assign !== undefined ? { assign } : {}),
            ...audience,
            ...(!setConfig ? { hidden, langs, lockAt, allowViewCode, allowPrint, keepScoreboardHidden } : {}),
            ...(lockBoundaryChanged ? { unlocked: false } : {}),
            ...(statusRecalcToken ? { statusRecalcToken } : {}),
            ...(!setConfig && rule === 'exam' ? { examShowVerdict: examShowVerdict !== false } : {}),
            ...(!setConfig && rule === 'exam' && nextExamPassScore !== null ? { examPassScore: nextExamPassScore } : {}),
            ...(!setConfig && rule === 'exam' && nextExamAttemptLimit > 1 ? { examAttemptLimit: nextExamAttemptLimit } : {}),
            ...(!setConfig && allowVirtual != null ? { allowVirtual } : {}),
            ...(!setConfig && allowPostContestPractice != null ? { allowPostContestPractice } : {}),
            ...(!setConfig && allowPostContestView != null ? { allowPostContestView } : {}),
            ...(!setConfig && effectiveAllowPostContestSubmit != null ? { allowPostContestSubmit: effectiveAllowPostContestSubmit } : {}),
            vigilEnabled,
            entryMode,
            approvalMode,
            lockdownMode,
            networkLockdownMode,
            networkLockdownFailurePolicy,
            networkWhitelistHosts: networkHosts,
            networkWhitelistIps: networkIps,
            networkWhitelistPorts: networkPorts,
            pauseOnDisconnect: false,
            screenshotIntervalMs: shotMs,
            clientLoginBlockBeforeMinutes: beforeMin,
            clientLoginBlockAfterMinutes: afterMin,
            liveEnabled,
            recordEnabled,
            cameraEnabled,
            screenshotJitterMs: jitterMs,
            vigilProcessWhitelist: processWhitelist,
            reviewProcessStarts: vigilEnabled && reviewProcessStarts === true,
        }, {
            ...(unsetExamPassScore || unsetExamAttemptLimit || unsetExamPassOnRuleChange || unsetExamLimitOnRuleChange || unsetExamShowVerdictOnRuleChange || unsetLegacyDeadlineOnRuleChange
                ? {
                    unset: {
                        ...(unsetExamPassScore || unsetExamPassOnRuleChange ? { examPassScore: 1 as const } : {}),
                        ...(unsetExamAttemptLimit || unsetExamLimitOnRuleChange ? { examAttemptLimit: 1 as const } : {}),
                        ...(unsetExamShowVerdictOnRuleChange ? { examShowVerdict: 1 as const } : {}),
                        ...(unsetLegacyDeadlineOnRuleChange ? { legacyDeadline: 1 as const } : {}),
                    },
                }
                : {}),
        });
        if (!creatingContest && savedContest) {
            await examControlModel().latchContestFeedbackAfterSettingsChange(authoritativeDomainId, tid, savedContest, editNow);
        }
        await saveTeamBatch();
        if (statusRecalcReasons.length) {
            try {
                await contest.recalcStatus(authoritativeDomainId, tid);
            } catch (error) {
                logger.error(
                    'Contest status recalculation failed after persisted edit domain=%s contest=%s actor=%s token=%s reasons=%j oldLockAt=%s newLockAt=%s stage=recalc error=%o',
                    authoritativeDomainId,
                    tid,
                    this.user._id,
                    statusRecalcToken,
                    statusRecalcReasons,
                    this.tdoc.lockAt?.toISOString?.() || null,
                    lockAt?.toISOString() || null,
                    error,
                );
                throw error;
            }
            let cleared;
            try {
                cleared = await document.coll.findOneAndUpdate(
                    {
                        domainId: authoritativeDomainId,
                        docType: document.TYPE_CONTEST,
                        docId: tid,
                        statusRecalcToken,
                    },
                    { $unset: { statusRecalcToken: '' } },
                    { returnDocument: 'after' },
                );
                if (!cleared && expectedPaperVersion !== undefined && !setConfig) {
                    throw new ValidationError('legacyPaperVersion', null, localizedErrorText`成绩重算状态已变化，请刷新后核对。`);
                }
            } catch (error) {
                logger.error(
                    'Contest status recalculation token clear failed domain=%s contest=%s actor=%s token=%s reasons=%j stage=clear-token error=%o',
                    authoritativeDomainId,
                    tid,
                    this.user._id,
                    statusRecalcToken,
                    statusRecalcReasons,
                    error,
                );
                throw error;
            }
            logger.info(
                'Contest status recalculated after persisted edit domain=%s contest=%s actor=%s token=%s reasons=%j oldLockAt=%s newLockAt=%s stage=%s',
                authoritativeDomainId,
                tid,
                this.user._id,
                statusRecalcToken,
                statusRecalcReasons,
                this.tdoc.lockAt?.toISOString?.() || null,
                lockAt?.toISOString() || null,
                cleared ? 'complete' : 'superseded',
            );
        }
        this.response.body = {
            tid,
            ...(expectedPaperVersion !== undefined && !setConfig ? { legacyPaperVersion: legacyPaperVersion(savedContest) } : {}),
        };
        this.response.redirect = this.url(creatingContest ? 'contest_edit' : 'contest_detail', { tid });
    }

    @param('tid', Types.ObjectId)
    @param('plannedTeamBatchId', Types.ObjectId)
    async postFinalizeTeamBatch(_domainId: string, tid: ObjectId, plannedTeamBatchId: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        try {
            await contestTeamBatch.finalizePlannedBatchToContest(authoritativeDomainId, tid, plannedTeamBatchId, { user: this.user });
        } catch (error) {
            logger.error(
                'Contest planned team-batch finalization failed domain=%s contest=%s batch=%s actor=%s stage=%s error=%o',
                authoritativeDomainId,
                tid,
                plannedTeamBatchId,
                this.user._id,
                (error as any)?.snapshotStage || 'unknown',
                error,
            );
            throw error;
        }
        this.response.redirect = this.url('contest_edit', { tid });
    }

    @param('tid', Types.ObjectId)
    async postCheckTeamReadiness(_domainId: string, tid: ObjectId) {
        const readiness = await contestTeamBatch.checkContestReadiness(String(this.domain?._id), tid, { user: this.user });
        this.response.body = { ok: true, readiness };
    }

    @param('tid', Types.ObjectId)
    @serializedContestEdit
    async postDelete(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        if (!canDeleteTeachContainer(this.user, teachTypeForContestDoc(this.tdoc), this.tdoc)) {
            throw new PermissionError(PERM.PERM_EDIT_CONTEST);
        }

        // ── Krypton: block delete while Vigil client sessions are active ─
        //
        // A `vigilEnabled` contest with live `vigil.client_sessions` rows
        // means students are *currently* inside the Qt Client for this
        // contest. Deleting now would orphan their session. Force the
        // admin to force-close those first (the Vigil dashboard has the
        // tool). DESIGN: deferred decision Q12 → friendly error wins
        // over auto-cleanup.
        if (this.tdoc?.vigilEnabled) {
            const vg = (global as any).Hydro?.model?.vigilguard;
            if (vg?.listActiveSessionsForContest) {
                const active = await vg.listActiveSessionsForContest(authoritativeDomainId, tid);
                if (active.length) {
                    throw new BadRequestError(
                        localizedErrorText`Cannot delete this contest: ${active.length} Vigil client session(s) are still active. Force-close them from the Vigil dashboard first.`,
                    );
                }
            }
        }

        const tracked = trackedAutoHideProblems(this.tdoc);
        const ddocs = await withContestVisibilityBoundary(authoritativeDomainId, tracked, async () => {
            if (tracked.length) {
                if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) this.checkPerm(PERM.PERM_EDIT_PROBLEM);
                await assertCanPublishAutoHiddenProblems(authoritativeDomainId, tracked, this.user);
                const progress = await startVisibilityRelease(authoritativeDomainId, tid, this.tdoc, tracked, true);
                await unhideContestProblems(authoritativeDomainId, tid, tracked, 'delete-contest', progress.acknowledge, this.user._id);
            }
            try {
                const discussions = await discussion.getMulti(authoritativeDomainId, { parentType: document.TYPE_CONTEST, parentId: tid })
                    .project({ _id: 1 }).toArray();
                await contest.del(authoritativeDomainId, tid);
                return discussions;
            } catch (error) {
                logger.error('Contest deletion failed after auto-hide cleanup domain=%s contest=%s actor=%s stage=delete-contest error=%o',
                    authoritativeDomainId, tid, this.user._id, error);
                throw error;
            }
        });
        const tasks: any[] = ddocs.map((i) => discussion.del(authoritativeDomainId, i._id));
        await Promise.all(
            tasks.concat([
                record.updateMulti(authoritativeDomainId, { domainId: authoritativeDomainId, contest: tid }, undefined, undefined, { contest: '' }),
                ScheduleModel.deleteMany({
                    type: 'schedule',
                    subType: 'contest',
                    domainId: authoritativeDomainId,
                    tid,
                }),
                storage.del(
                    (this.tdoc.files?.map((i) => `contest/${authoritativeDomainId}/${tid}/public/${i.name}`) || []).concat(
                        this.tdoc.privateFiles?.map((i) => `contest/${authoritativeDomainId}/${tid}/private/${i.name}`) || [],
                    ),
                    this.user._id,
                ),
            ]),
        );
        this.response.redirect = this.url('contest_main');
    }
}

export class ContestManagementBaseHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId)
    async __prepare(_domainId: string, tid: ObjectId) {
        try {
            await super.__prepare(_domainId, tid);
        } catch (error) {
            if (error instanceof NotAssignedError || (error instanceof Error && error.name === 'NotAssignedError')) {
                throw new ContestNotFoundError(this.authoritativeDomainId(), tid);
            }
            throw error;
        }
        if (!storedRuleAllows(this.tdoc)) throw new ContestNotFoundError(this.authoritativeDomainId(), tid);
    }

    async prepare() {
        const access = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(this.authoritativeDomainId(), this.user, this.tdoc));
        if (!access.canOperateRuntime) this.checkPerm(PERM.PERM_EDIT_CONTEST);
    }
}

export class ContestCodeHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('all', Types.Boolean)
    async get(_domainId: string, tid: ObjectId, all: boolean) {
        const authoritativeDomainId = String(this.domain?._id);
        await this.limitRate('contest_code', 60, 10);
        const tdoc = await contest.get(authoritativeDomainId, tid);
        const access = await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, tdoc);
        const hasScopedCodeAccess = access.canViewCode;
        contest.requirePublishedForStudent(
            tdoc,
            hasScopedCodeAccess || this.user.own(tdoc, true) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
        );
        if (!storedRuleAllows(tdoc, 'download')) {
            throw new ContestNotFoundError(authoritativeDomainId, tid);
        }
        if (!hasScopedCodeAccess) {
            if (tdoc.rule === 'homework') await assertHomeworkAccessOrHide(authoritativeDomainId, tdoc, this.user);
            else await hideAssignRestrictedContest(authoritativeDomainId, tdoc, this.user);
        }
        if (!hasScopedCodeAccess && !this.user.own(tdoc, true) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            const vg = (global as any).Hydro?.model?.vigilguard;
            if (vg?.effectiveContestAccess) {
                const sid = vg.clientSessionKeyFromSession
                    ? vg.clientSessionKeyFromSession((this as any).session)
                    : (this as any).session?.sessionId || (this as any).session?._id || '';
                const result = await vg.effectiveContestAccess(authoritativeDomainId, tdoc, this.user._id, sid);
                if (!result.ok && result.reason === 'scope_miss') throw new ContestNotFoundError(authoritativeDomainId, tid);
            }
        }
        const teamMode = contest.getParticipationMode(tdoc) === 'team';
        const statusSources = teamMode
            ? (await contest.getTeamScoreboardEntries(tdoc)).map(({ team, status }) => ({
                  identity: `T${team.name.replace(/[^\p{L}\p{N}_.-]+/gu, '_')}_${team.teamId.toHexString().slice(-6)}`,
                  status,
              }))
            : (await contest.getAndListStatus(authoritativeDomainId, tid))[1].map((status) => ({ identity: `U${status.uid}`, status }));
        if (!hasScopedCodeAccess && !this.user.own(tdoc, true)) {
            if (!this.user.hasPriv(PRIV.PRIV_READ_RECORD_CODE)) {
                this.checkPerm(PERM.PERM_READ_RECORD_CODE);
            }
            if (!(await resolveContestAfterDeadline(authoritativeDomainId, tid, new Date(), tdoc, { latch: false })).open) {
                throw new ContestNotEndedError(authoritativeDomainId, tid);
            }
        }
        if (!hasScopedCodeAccess && !(await contest.canShowRecordForUser.call(this, tdoc as any, true))) {
            throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
        }
        const rnames: Record<string, string> = {};
        for (const { identity, status: tsdoc } of statusSources) {
            if (all) {
                for (const j of tsdoc.journal || []) {
                    let name = `${identity}_P${j.pid}_R${j.rid}`;
                    if (typeof j.score === 'number') name += `_S${j.status || 0}@${j.score}`;
                    rnames[String(j.rid)] = name;
                }
            } else {
                for (const pid in tsdoc.detail || {}) {
                    let name = `${identity}_P${pid}_R${tsdoc.detail[pid].rid}`;
                    if (typeof tsdoc.detail[pid].score === 'number') name += `_S${tsdoc.detail[pid].status || 0}@${tsdoc.detail[pid].score}`;
                    rnames[String(tsdoc.detail[pid].rid)] = name;
                }
            }
        }
        const recordIds = Object.keys(rnames)
            .filter((id) => ObjectId.isValid(id))
            .map((id) => new ObjectId(id));

        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
        const zip = new ZipWriter(writable, { bufferedWrite: false });
        const nodeStream = Readable.fromWeb(readable as any);

        let aborted = false;
        let finished = false;
        const openStreams = new Set<Readable>();
        const activeCursors = new Set<{ close?: () => Promise<void> }>();

        const destroyStorageStream = (stream: Readable) => {
            if (stream.listenerCount('error') === 0) stream.on('error', () => {});
            if (!stream.destroyed) stream.destroy();
        };

        const destroyReadableSafe = (stream: Readable, err?: Error) => {
            if (stream.destroyed) return;
            if (stream.listenerCount('error') === 0) stream.once('error', () => {});
            stream.destroy(err);
        };

        const abortAll = (err?: unknown) => {
            if (aborted) return;
            aborted = true;
            const errorObj = err instanceof Error ? err : undefined;
            for (const stream of openStreams) {
                destroyStorageStream(stream);
            }
            openStreams.clear();
            for (const cursor of activeCursors) {
                cursor.close?.().catch(() => {});
            }
            activeCursors.clear();
            if (!nodeStream.destroyed) {
                destroyReadableSafe(nodeStream, errorObj);
            }
            writable.abort(err).catch(() => {});
            readable.cancel(err).catch(() => {});
        };

        const res = (this as any).context?.res;
        const req = (this as any).context?.req;
        const onResClose = () => {
            if (!res?.writableFinished) abortAll();
        };
        const onReqAborted = () => {
            abortAll();
        };
        const detachAbortListeners = () => {
            res?.off?.('close', onResClose);
            req?.off?.('aborted', onReqAborted);
        };
        res?.once?.('close', onResClose);
        req?.once?.('aborted', onReqAborted);
        nodeStream.once('close', () => {
            detachAbortListeners();
            if (!finished) abortAll();
        });
        nodeStream.once('end', detachAbortListeners);
        nodeStream.once('error', (err) => {
            detachAbortListeners();
            abortAll(err);
        });

        const MAX_STORAGE_CONCURRENCY = 4;
        const RECORD_CHUNK_SIZE = 500;

        interface PrefetchedStream {
            stream: Readable;
            getEarlyError: () => unknown;
            detachEarlyError: () => void;
        }

        const openStorageStream = (submissionId: string): Promise<PrefetchedStream> => {
            const promise = Promise.resolve(storage.get(`submission/${submissionId}`)).then((stream) => {
                let earlyError: unknown = null;
                const onEarlyError = (err: unknown) => {
                    earlyError = err;
                };
                const detachEarlyError = () => {
                    if (stream instanceof Readable) stream.off('error', onEarlyError);
                };
                if (stream instanceof Readable) {
                    stream.once('error', onEarlyError);
                }
                if (aborted) {
                    detachEarlyError();
                    if (stream instanceof Readable) destroyStorageStream(stream);
                    return { stream, getEarlyError: () => earlyError, detachEarlyError };
                }
                if (stream instanceof Readable) openStreams.add(stream);
                return { stream, getEarlyError: () => earlyError, detachEarlyError };
            });
            // Attach rejection guard while queued in prefetch window; flushNext rethrows it.
            promise.catch(() => {});
            return promise;
        };

        const streamArchive = async () => {
            interface PrefetchTask {
                entryName: string;
                streamPromise?: Promise<PrefetchedStream>;
                code?: string;
            }
            const pending: PrefetchTask[] = [];
            const flushNext = async () => {
                const task = pending.shift();
                if (!task) return;
                if (task.streamPromise) {
                    const { stream, getEarlyError, detachEarlyError } = await task.streamPromise;
                    if (aborted) {
                        openStreams.delete(stream);
                        detachEarlyError();
                        if (stream instanceof Readable) destroyStorageStream(stream);
                        return;
                    }
                    const earlyErr = getEarlyError() ?? (stream instanceof Readable ? stream.errored : null);
                    if (earlyErr) {
                        openStreams.delete(stream);
                        detachEarlyError();
                        if (stream instanceof Readable) destroyStorageStream(stream);
                        throw earlyErr;
                    }
                    try {
                        detachEarlyError();
                        await zip.add(task.entryName, Readable.toWeb(stream) as any);
                    } finally {
                        openStreams.delete(stream);
                        detachEarlyError();
                        if (stream instanceof Readable) destroyStorageStream(stream);
                    }
                } else if (task.code !== undefined && !aborted) {
                    await zip.add(task.entryName, new TextReader(task.code));
                }
            };

            try {
                for (let offset = 0; offset < recordIds.length && !aborted; offset += RECORD_CHUNK_SIZE) {
                    const chunk = recordIds.slice(offset, offset + RECORD_CHUNK_SIZE);
                    const cursor = record
                        .getMulti(authoritativeDomainId, { _id: { $in: chunk } })
                        .project<{ _id: ObjectId; code?: string; lang?: string; files?: Record<string, string> }>({
                            _id: 1,
                            code: 1,
                            lang: 1,
                            files: 1,
                        });
                    activeCursors.add(cursor);
                    try {
                        for await (const rdoc of cursor) {
                            if (aborted) break;
                            const baseName = rnames[rdoc._id.toHexString()];
                            if (!baseName) continue;
                            if (rdoc.files?.code) {
                                const [id, filename] = rdoc.files.code.split('#');
                                if (!id) continue;
                                const entryName = `${baseName}.${filename || 'txt'}`;
                                pending.push({ entryName, streamPromise: openStorageStream(id) });
                                if (pending.length >= MAX_STORAGE_CONCURRENCY) {
                                    await flushNext();
                                }
                            } else if (rdoc.code) {
                                while (pending.length > 0 && !aborted) {
                                    await flushNext();
                                }
                                if (aborted) break;
                                await zip.add(`${baseName}.${rdoc.lang}`, new TextReader(rdoc.code));
                            }
                        }
                    } finally {
                        activeCursors.delete(cursor);
                        await cursor.close?.().catch(() => {});
                    }
                }
                while (pending.length > 0 && !aborted) {
                    await flushNext();
                }
                if (!aborted) {
                    await zip.close();
                    finished = true;
                }
            } catch (error) {
                logger.error('Contest code archive stream failed domain=%s tid=%s error=%o', authoritativeDomainId, tid, error);
                abortAll(error);
            } finally {
                // Drain any remaining prefetched streams on early abort/error so no handles leak.
                const leftovers = pending.splice(0, pending.length);
                await Promise.allSettled(
                    leftovers.map(async (item) => {
                        if (!item.streamPromise) return;
                        try {
                            const { stream, detachEarlyError } = await item.streamPromise;
                            openStreams.delete(stream);
                            detachEarlyError();
                            if (stream instanceof Readable) destroyStorageStream(stream);
                        } catch {
                            // Already handled in abortAll
                        }
                    }),
                );
            }
        };

        void streamArchive();
        this.binary(nodeStream, `${tdoc.title}.zip`);
    }
}

export class ContestManagementHandler extends ContestManagementBaseHandler {
    @param('tid', Types.ObjectId)
    @param('d', Types.Range(['public', 'private']), true)
    @param('sidebar', Types.Boolean)
    @param('groupIds', Types.CommaSeperatedArray, true)
    async get(_domainId: string, tid: ObjectId, d?: string, sidebar?: boolean, groupIds: string[] = []) {
        const authoritativeDomainId = this.authoritativeDomainId();
        // 本场提交统计（PLAN 2026-07-02 §8）：总量/AC/参与人数 + 按题分布 +
        // 按小时曲线。本 handler 已由 ContestManagementBaseHandler 限定
        // own || PERM_EDIT_CONTEST，学生不可达。聚合失败不阻塞页面。
        // 用户组过滤在聚合之前校验；空选择保持原来的全场统计。
        const statsGroupDocs = await listContestScopeGroups(authoritativeDomainId, groupIds.some((id) => id.trim()));
        const statsGroups = statsGroupDocs.map((group) => statsGroupOption(group));
        const selectedGroupIds = parseStatsGroupIds(groupIds, new Set(statsGroups.map((group) => group._id)));
        const statsGroupIds = selectedGroupIds ? selectedGroupIds.map((id) => id.toHexString()) : [];
        let statsGroupMemberCount: number | null = null;
        let memberUids: number[] | null = null;
        if (selectedGroupIds) {
            const students = await studentDirectory().findBoundStudentsByGroupIds(authoritativeDomainId, selectedGroupIds);
            memberUids = boundUserIdsForStats(students);
            statsGroupMemberCount = memberUids.length;
            logger.info(
                'Contest management stats group filter domain=%s contest=%s groups=%d members=%d',
                authoritativeDomainId,
                tid,
                selectedGroupIds.length,
                memberUids.length,
            );
        }
        const teamMode = contest.getParticipationMode(this.tdoc) === 'team';
        const participantUnit = teamMode ? 'team' : 'user';
        let submissionStats: any = null;
        if (memberUids && memberUids.length === 0) {
            submissionStats = {
                total: 0,
                accepted: 0,
                participants: 0,
                participantUnit,
                byProblem: [],
                byHour: [],
            };
        } else {
            try {
                const scope = memberUids
                    ? { domainId: authoritativeDomainId, contest: tid, uid: { $in: memberUids } }
                    : { domainId: authoritativeDomainId, contest: tid };
                const [overall, byProblem, byHour] = await Promise.all([
                    memberUids
                        ? Promise.all([
                              record.coll.countDocuments(scope),
                              record.coll.countDocuments({ ...scope, status: STATUS.STATUS_ACCEPTED }),
                          ]).then(([total, accepted]) => ({ total, accepted }))
                        : record.stat(authoritativeDomainId, tid),
                    record.coll
                        .aggregate([
                            { $match: scope },
                            {
                                $group: {
                                    _id: '$pid',
                                    total: { $sum: 1 },
                                    accepted: { $sum: { $cond: [{ $eq: ['$status', STATUS.STATUS_ACCEPTED] }, 1, 0] } },
                                },
                            },
                            { $sort: { _id: 1 } },
                        ])
                        .toArray(),
                    record.coll
                        .aggregate([
                            { $match: scope },
                            {
                                $group: {
                                    _id: {
                                        $dateToString: {
                                            format: '%Y-%m-%dT%H',
                                            date: { $toDate: '$_id' },
                                            // 不带 timezone 时 mongo 按 UTC 分桶，中国部署下
                                            // 曲线整体偏 8 小时（对抗性审查发现 #3）。
                                            timezone: (this.user as any).timeZone || 'Asia/Shanghai',
                                        },
                                    },
                                    count: { $sum: 1 },
                                },
                            },
                            { $sort: { _id: 1 } },
                        ])
                        .toArray(),
                ]);
                const participants = teamMode
                    ? await record.coll.distinct('contestTeamId', { ...scope, contestTeamId: { $type: 'objectId' } }).then((ids) => ids.length)
                    : memberUids
                      ? await record.coll.distinct('uid', scope).then((ids) => ids.length)
                      : ((overall as any).participants ?? 0);
                submissionStats = {
                    total: overall.total,
                    accepted: (overall as any).accepted ?? 0,
                    participants,
                    participantUnit,
                    byProblem: byProblem.map((r) => ({ pid: r._id, total: r.total, accepted: r.accepted })),
                    byHour: byHour.map((r) => ({ hour: r._id, count: r.count })),
                };
            } catch (error) {
                logger.error(
                    'Contest management statistics failed domain=%s contest=%s groups=%d error=%o',
                    authoritativeDomainId,
                    tid,
                    statsGroupIds.length,
                    error,
                );
            }
        }
        const scopeGroups =
            contest.getParticipationMode(this.tdoc) !== 'team' && this.tdoc.participantScopeMode === 'groups'
                ? await listContestScopeGroups(authoritativeDomainId, true)
                : [];
        this.response.body = {
            tdoc: this.tdoc,
            ...(!this.tdoc.setConfig ? { legacyPaperVersion: legacyPaperVersion(this.tdoc) } : {}),
            tsdoc: this.tsdoc,
            owner_udoc: await user.getById(authoritativeDomainId, this.tdoc.owner),
            pdict: await problem.getList(authoritativeDomainId, this.tdoc.pids, true, true, [...problem.PROJECTION_CONTEST_LIST, 'tag', 'problemKind']),
            files: sortFiles(this.tdoc.files || []),
            privateFiles: sortFiles(this.tdoc.privateFiles || []),
            scopeGroups,
            statsGroups,
            statsGroupIds,
            statsGroupMemberCount,
            urlForFile: (filename: string, type: string) => this.url('contest_file_download', { tid, filename, type }),
            submissionStats,
        };
        this.response.pjax = [
            ...(!d || d === 'public' ? [['partials/files.html', { filetype: 'public', sidebar }] as const] : []),
            ...(!d || d === 'private'
                ? [
                      [
                          'partials/files.html',
                          {
                              files: this.response.body.privateFiles,
                              filetype: 'private',
                              sidebar,
                          },
                      ] as const,
                  ]
                : []),
        ];
        this.response.template = 'contest_manage.html';
    }

    @param('tid', Types.ObjectId)
    @post('filename', Types.Filename, true)
    @post('type', Types.Range(['private', 'public']), true)
    async postUploadFile(_domainId: string, tid: ObjectId, filename: string, type: 'private' | 'public' = 'private') {
        const authoritativeDomainId = this.authoritativeDomainId();
        const allFiles = [...(this.tdoc.files || []), ...(this.tdoc.privateFiles || [])];
        if (allFiles.length >= this.ctx.setting.get('limit.contest_files')) {
            throw new FileLimitExceededError('count');
        }
        const file = this.request.files?.file;
        if (!file) throw new ValidationError('file');
        if (Math.sum(allFiles.map((i) => i.size)) + file.size >= this.ctx.setting.get('limit.contest_files_size')) {
            throw new FileLimitExceededError('size');
        }
        filename ||= file.originalFilename || randomstring(16);
        const target = `contest/${authoritativeDomainId}/${tid}/${type}/${filename}`;
        await storage.put(target, file.filepath, this.user._id);
        const meta = await storage.getMeta(target);
        const payload = { _id: filename, name: filename, ...pick(meta, ['size', 'lastModified', 'etag']) };
        if (!meta) throw new FileUploadError();
        const updateList = (files: FileInfo[], newFile: FileInfo) => (files || []).filter((i) => i._id !== newFile._id).concat(newFile);
        await contest.edit(authoritativeDomainId, tid, {
            files: type === 'private' ? this.tdoc.files : updateList(this.tdoc.files, payload),
            privateFiles: type === 'private' ? updateList(this.tdoc.privateFiles, payload) : this.tdoc.privateFiles,
        });
        this.back();
    }

    @param('tid', Types.ObjectId)
    @post('files', Types.ArrayOf(Types.Filename))
    @post('type', Types.Range(['public', 'private']), true)
    async postDeleteFiles(_domainId: string, tid: ObjectId, files: string[], type = 'private') {
        const authoritativeDomainId = this.authoritativeDomainId();
        await Promise.all([
            storage.del(
                files.map((t) => `contest/${authoritativeDomainId}/${tid}/${type}/${t}`),
                this.user._id,
            ),
            contest.edit(
                authoritativeDomainId,
                tid,
                type === 'private'
                    ? { privateFiles: this.tdoc.privateFiles?.filter((i) => !files.includes(i.name)) }
                    : { files: this.tdoc.files?.filter((i) => !files.includes(i.name)) },
            ),
        ]);
        this.back();
    }

    @param('pid', Types.PositiveInt)
    @param('score', Types.Float)
    @param('legacyPaperVersion', Types.String, true)
    async postSetScore(_domainId: string, pid: number, score: number, expectedPaperVersion?: string) {
        await this.writeContestProblemScores([pid], score, expectedPaperVersion);
    }

    @param('pids', Types.NumericArray)
    @param('score', Types.Float)
    @param('legacyPaperVersion', Types.String, true)
    async postSetScores(_domainId: string, pids: number[], score: number, expectedPaperVersion?: string) {
        await this.writeContestProblemScores(pids, score, expectedPaperVersion);
    }

    private async writeContestProblemScores(pids: number[], score: number, expectedPaperVersion?: string) {
        const domainId = this.authoritativeDomainId();
        return withContestEditBoundary(domainId, this.tdoc.docId, async () => {
            const tid = this.tdoc.docId;
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc) throw new ContestNotFoundError(domainId, tid);
            const scoreAccess = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc);
            if (!scoreAccess.canEditContent) {
                if (!this.user.own(this.tdoc)) this.checkPerm(PERM.PERM_EDIT_CONTEST);
                else this.checkPerm(PERM.PERM_EDIT_CONTEST_SELF);
            }
            return this.persistContestProblemScores(pids, score, expectedPaperVersion);
        });
    }

    private async persistContestProblemScores(pids: number[], score: number, expectedPaperVersion?: string) {
        const authoritativeDomainId = this.authoritativeDomainId();
        let next: Record<number, number>;
        try {
            next = assignContestProblemScores(this.tdoc.score, this.tdoc.pids, pids, score);
        } catch (error) {
            if (error instanceof TypeError && error.message === 'contest_score_pids') {
                throw new ValidationError('pids', null, localizedErrorText`只能给这场考试里的题目改分数`);
            }
            if (error instanceof TypeError && error.message === 'contest_score_value') {
                throw new ValidationError('score', null, localizedErrorText`考试分数无效`);
            }
            throw error;
        }
        const config = storedSetConfigOrNull(this.tdoc);
        if (!config) {
            const { version, patch, recalcToken } = planLegacyScoreEdit(this.tdoc, expectedPaperVersion, pids, next);
            if (patch) {
                if (this.tdoc.rule === 'exam') {
                    await assertLegacyExamPaper(authoritativeDomainId, this.tdoc, this.tdoc.pids, false, next,
                        readExamPaperQuotas(this.tdoc.examPaperQuotas), parseExamPassScore(this.tdoc.examPassScore));
                }
                await contest.edit(authoritativeDomainId, this.tdoc.docId, patch);
            }
            if (recalcToken) await finishLegacyPaperRecalc(contest, document, this.tdoc, this.user._id, recalcToken);
            logger.info('Legacy contest scores saved domain=%s contest=%s actor=%d selected=%d changed=%s recalc=%s',
                authoritativeDomainId, this.tdoc.docId, this.user._id, pids.length, Boolean(patch), Boolean(recalcToken));
            this.back({ legacyPaperVersion: version });
            return;
        }
        if (expectedPaperVersion !== undefined) {
            throw new ValidationError('legacyPaperVersion', null, localizedErrorText`题目集设置已变更，请刷新后再保存分值。`);
        }
        const changedPids = this.tdoc.pids.filter((pid) => contestProblemScoreWeight(this.tdoc, pid) !== next[pid]);
        await assertSetBasicEdit(this.tdoc, { score: next });
        const pending = Boolean(this.tdoc.statusRecalcToken);
        const statusRecalcToken = changedPids.length || pending ? randomstring(24) : null;
        const patch = {
            score: next,
            ...(changedPids.length ? { setConfig: { ...config, revision: config.revision + 1 } } : {}),
            ...(statusRecalcToken ? { statusRecalcToken } : {}),
        };
        await contest.edit(authoritativeDomainId, this.tdoc.docId, patch);
        this.tdoc = { ...this.tdoc, ...patch };
        if (statusRecalcToken) await contest.recalcConfiguredSet(this.tdoc, pending ? this.tdoc.pids : changedPids);
        this.back();
    }
}

class ContestClarificationHandler extends ContestManagementBaseHandler {
    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const tcdocs = await contest.getMultiClarification(authoritativeDomainId, tid);
        this.response.body = {
            tdoc: this.tdoc,
            tsdoc: this.tsdoc,
            owner_udoc: await user.getById(authoritativeDomainId, this.tdoc.owner),
            pdict: await problem.getList(authoritativeDomainId, this.tdoc.pids, true, true, [...problem.PROJECTION_CONTEST_LIST, 'tag']),
            tcdocs,
            udict: await user.getListForRender(
                authoritativeDomainId,
                tcdocs.map((i) => i.owner),
                this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO),
            ),
        };
        this.response.pjax = 'partials/contest_clarification.html';
        this.response.template = 'contest_clarification.html';
    }

    @param('tid', Types.ObjectId)
    @param('content', Types.Content)
    @param('did', Types.ObjectId, true)
    @param('subject', Types.Int, true)
    async postClarification(_domainId: string, tid: ObjectId, content: string, did: ObjectId, subject = 0) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (did) {
            const tcdoc = await contest.getClarification(authoritativeDomainId, did);
            if (!tcdoc || typeof tcdoc.parentId?.equals !== 'function' || !tcdoc.parentId.equals(tid)) {
                throw localizeError(new NotFoundError(did.toHexString()), 'Resource {0} not found.', did.toHexString());
            }
            await Promise.all([
                contest.addClarificationReply(authoritativeDomainId, did, 0, content, this.request.ip),
                message.send(
                    1,
                    tcdoc.owner,
                    JSON.stringify({
                        message: 'Contest {0} jury replied to your clarification, please go to contest page to view.',
                        params: [this.tdoc.title],
                        url: this.url('contest_problemlist', { tid }),
                    }),
                    message.FLAG_I18N | message.FLAG_ALERT,
                ),
            ]);
        } else {
            const tsdocs = await contest.getMultiStatus(authoritativeDomainId, { docId: tid, subscribe: 1 }).toArray();
            const uids = Array.from<number>(new Set(tsdocs.map((tsdoc) => tsdoc.uid)));
            const flag = contest.isOngoing(this.tdoc) ? message.FLAG_ALERT : message.FLAG_UNREAD;
            await Promise.all([
                contest.addClarification(authoritativeDomainId, tid, 0, content, this.request.ip, subject),
                message.send(
                    1,
                    uids,
                    JSON.stringify({
                        message: 'Broadcast message from contest {0}:\n{1}',
                        params: [this.tdoc.title, content],
                        url: this.url('contest_problemlist', { tid }),
                    }),
                    flag | message.FLAG_I18N,
                ),
            ]);
        }
        this.back();
    }
}

export class ContestFileDownloadHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean)
    @param('type', Types.Range(['public', 'private']), true)
    async get(_domainId: string, tid: ObjectId, filename: string, noDisposition = false, type = 'private') {
        const authoritativeDomainId = this.authoritativeDomainId();
        requireContestViewUnlessEditor(this, this.tdoc);
        if (!storedRuleAllows(this.tdoc, 'download')) {
            throw new ContestNotFoundError(authoritativeDomainId, tid);
        }
        const published = type === 'private' ? this.tdoc.privateFiles : this.tdoc.files;
        if (!(published || []).some((file) => file.name === filename)) throw localizeError(new NotFoundError(filename), 'Resource {0} not found.', filename);
        if (type === 'private' && !this.user.own(this.tdoc) && !this.teachAccess?.canView && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            if (!this.tsdoc?.attend) throw new ContestNotAttendedError(authoritativeDomainId, tid);
            const ongoing = contest.isOngoing(this.tdoc);
            if (!ongoing && !contest.isDone(this.tdoc)) throw new ContestNotLiveError(authoritativeDomainId, tid);
            if (ongoing && !storedSetConfigOrNull(this.tdoc) && this.tdoc.rule !== 'exam' && !this.tsdoc.startAt
                && !this.staffSchoolContestView && !canManageWorkspaceContainer(this.user, this.tdoc)) {
                await startLegacyClock(authoritativeDomainId, this.tdoc, this.user._id, contest.setStatus);
            }
        }
        this.response.addHeader('Cache-Control', 'public');
        const target = `contest/${authoritativeDomainId}/${tid}/${type}/${filename}`;
        const file = await storage.getMeta(target);
        await oplog.log(this, 'download.file.contest', {
            target,
            size: file?.size || 0,
        });
        this.response.redirect = await storage.signDownloadLink(target, noDisposition ? undefined : filename, false, 'user');
    }
}

export class ContestUserHandler extends ContestManagementBaseHandler {
    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const tsdocs = await contest
            .getMultiStatus(authoritativeDomainId, { docId: tid })
            .project({
                uid: 1,
                attend: 1,
                startAt: 1,
                unrank: 1,
            })
            .toArray();
        for (const tsdoc of tsdocs) {
            tsdoc.endAt = this.tdoc.duration && tsdoc.startAt ? moment(tsdoc.startAt).add(this.tdoc.duration, 'hours').toDate() : null;
        }
        const roster = readUnrankRoster(this.tdoc);
        const rosterUids = roster.kind === 'locked' ? [...roster.uids] : [];
        const groupIds = contestHasGroupScope(this.tdoc) ? storedParticipantGroupIds(this.tdoc.participantGroupIds) : [];
        let candidates: Array<{ uid: number; realName: string }> = [];
        if (groupIds.length) {
            const students = await studentDirectory().findBoundStudentsByGroupIds(authoritativeDomainId, groupIds);
            candidates = students.flatMap((student) => (
                typeof student.boundUserId === 'number' && student.boundUserId > 0
                    ? [{ uid: student.boundUserId, realName: student.realName }]
                    : []
            ));
        }
        const udict = await user.getListForRender(
            authoritativeDomainId,
            [this.tdoc.owner, ...tsdocs.map((i) => i.uid), ...rosterUids, ...candidates.map((candidate) => candidate.uid)],
            this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO),
        );
        const canStar = contestCanStar(this.tdoc);
        this.response.body = {
            tdoc: this.tdoc,
            tsdocs,
            udict,
            canStar,
            unrankRoster: {
                applicable: contest.getParticipationMode(this.tdoc) !== 'team'
                    && ['acm', 'ioi'].includes(unrankRosterRule(this.tdoc).toLowerCase()),
                canStar,
                enabled: roster.kind !== 'off',
                saved: roster.kind === 'locked',
                uids: rosterUids,
                candidates,
            },
        };
        this.response.pjax = 'partials/contest_user.html';
        this.response.template = 'contest_user.html';
    }

    @param('tid', Types.ObjectId)
    @param('enabled', Types.Boolean)
    async postUnrankRosterSwitch(_domainId: string, tid: ObjectId, enabled: boolean) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (enabled) {
            assertUnrankRosterCanEnable(unrankRosterRule(this.tdoc), contest.getParticipationMode(this.tdoc));
            await contest.edit(authoritativeDomainId, tid, { unrankRosterEnabled: true });
            logger.info('contest unrank-roster enable domain=%s contest=%s actor=%d stage=enable', authoritativeDomainId, tid, this.user._id);
        } else {
            await contest.edit(authoritativeDomainId, tid, {}, { unset: { unrankRosterEnabled: 1, unrankRosterUids: 1 } });
            logger.info('contest unrank-roster disable domain=%s contest=%s actor=%d stage=disable', authoritativeDomainId, tid, this.user._id);
        }
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('uids', Types.NumericArray, true)
    async postUnrankRosterSave(_domainId: string, tid: ObjectId, uids: number[] = []) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const roster = readUnrankRoster(this.tdoc);
        if (roster.kind === 'off') {
            throw new ValidationError('unrankRoster', null, localizedErrorText`请先打开指定打星名单，再保存名单。`);
        }
        assertUnrankRosterCanEnable(unrankRosterRule(this.tdoc), contest.getParticipationMode(this.tdoc));
        const next = canonicalizeRosterUids(uids || []);
        const previous = roster.kind === 'locked' ? roster.uids : [];
        const { added } = rosterUidChanges(previous, next);
        const groupIds = contestHasGroupScope(this.tdoc) ? storedParticipantGroupIds(this.tdoc.participantGroupIds) : [];
        const eligible = new Set<number>();
        if (added.length && groupIds.length) {
            const students = await studentDirectory().findBoundStudentsByGroupIds(authoritativeDomainId, groupIds);
            for (const student of students) {
                if (typeof student.boundUserId === 'number' && student.boundUserId > 0) eligible.add(student.boundUserId);
            }
        }
        assertAddedRosterUids(added, eligible, groupIds.length > 0);
        await contest.edit(authoritativeDomainId, tid, { unrankRosterEnabled: true, unrankRosterUids: next });
        const rewrite = await contest.rewriteUnrankFromRoster(authoritativeDomainId, tid, next);
        logger.info(
            'contest unrank-roster save domain=%s contest=%s actor=%d roster=%d updated=%d stage=save',
            authoritativeDomainId,
            tid,
            this.user._id,
            next.length,
            rewrite.updated,
        );
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('uids', Types.NumericArray)
    @param('unrank', Types.Boolean)
    async postAddUser(_domainId: string, tid: ObjectId, uids: number[], unrank = false) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const roster = readUnrankRoster(this.tdoc);
        if (roster.kind !== 'locked' && unrank) assertIndividualContestUnrankAllowed(unrankRosterRule(this.tdoc), contest.getParticipationMode(this.tdoc));
        await Promise.all(uids.map((uid) => contest.attend(authoritativeDomainId, tid, uid, roster.kind === 'locked' ? {} : (unrank ? { unrank: true } : {}))));
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('uid', Types.PositiveInt)
    async postRank(_domainId: string, tid: ObjectId, uid: number) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (readUnrankRoster(this.tdoc).kind === 'locked') {
            throw new ValidationError('unrank', null, localizedErrorText`打星名单已经保存，不能单独修改某个人的打星。请修改打星名单。`);
        }
        const tsdoc = await contest.getStatus(authoritativeDomainId, tid, uid);
        if (!tsdoc) throw new ContestNotAttendedError(uid);
        if (tsdoc.unrank !== undefined && tsdoc.unrank !== null && typeof tsdoc.unrank !== 'boolean') {
            throw new ValidationError('unrank', null, localizedErrorText`打星标记必须是布尔值。`);
        }
        const nextUnrank = !tsdoc.unrank;
        if (nextUnrank) assertIndividualContestUnrankAllowed(unrankRosterRule(this.tdoc), contest.getParticipationMode(this.tdoc));
        await contest.setStatus(authoritativeDomainId, tid, uid, { unrank: nextUnrank });
        logger.info(
            'contest unrank-toggle domain=%s contest=%s uid=%d unrank=%s actor=%d stage=admin',
            authoritativeDomainId,
            tid,
            uid,
            nextUnrank,
            this.user._id,
        );
        this.back();
    }
}

export class ContestBalloonHandler extends ContestManagementBaseHandler {
    @param('tid', Types.ObjectId)
    @param('todo', Types.Boolean)
    async get(_domainId: string, tid: ObjectId, todo = false) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const bdocs = await contest
            .getMultiBalloon(authoritativeDomainId, tid, {
                ...(todo ? { sent: { $exists: false } } : {}),
            })
            .sort({ _id: -1 })
            .toArray();
        const uids = bdocs.map((i) => i.uid).concat(bdocs.filter((i) => i.sent).map((i) => i.sent));
        const teamIds = Array.from(
            new Map(bdocs.filter((item) => item.contestTeamId).map((item) => [item.contestTeamId.toHexString(), item.contestTeamId])).values(),
        );
        const teamDocs = teamIds.length ? await contestTeam.listTeams(authoritativeDomainId, tid, { teamId: { $in: teamIds } }) : [];
        this.response.body = {
            tdoc: this.tdoc,
            tsdoc: this.tsdoc,
            owner_udoc: await user.getById(authoritativeDomainId, this.tdoc.owner),
            pdict: await problem.getList(authoritativeDomainId, this.tdoc.pids, true, true, problem.PROJECTION_CONTEST_LIST),
            bdocs,
            teamDict: Object.fromEntries(
                teamDocs.map((team) => [team.teamId.toHexString(), pick(team, ['teamId', 'name', 'captainUid', 'memberUids'])]),
            ),
            udict: await user.getListForRender(authoritativeDomainId, uids, this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO)),
        };
        this.response.pjax = 'partials/contest_balloon.html';
        this.response.template = 'contest_balloon.html';
    }

    @param('tid', Types.ObjectId)
    @param('color', Types.Content)
    async postSetColor(_domainId: string, tid: ObjectId, color: string) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const config = yaml.load(color);
        if (typeof config !== 'object') throw new ValidationError('color');
        const balloon = {};
        for (const pid of this.tdoc.pids) {
            if (!config[pid]) throw new ValidationError('color');
            balloon[pid] = config[pid.toString()];
        }
        await contest.edit(authoritativeDomainId, tid, { balloon });
        this.back();
    }

    @param('tid', Types.ObjectId)
    @param('balloon', Types.ObjectId)
    async postDone(_domainId: string, tid: ObjectId, bid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const balloon = await contest.getBalloon(authoritativeDomainId, tid, bid);
        if (!balloon) throw new ValidationError('balloon');
        if (balloon.sent) throw new ValidationError('Balloon already sent');
        await contest.updateBalloon(authoritativeDomainId, tid, bid, { sent: this.user._id, sentAt: new Date() });
        this.back();
    }
}

interface BuiltinInput {
    tdoc: Tdoc;
    groups: any[];
}
type AnyFunction = (...args: any) => any;
type ParseArgs<T extends { [key: string]: keyof BuiltinInput | AnyFunction | Type<any> }> = {
    [key in keyof T]: T[key] extends keyof BuiltinInput ? BuiltinInput[T[key]] : T[key] extends AnyFunction ? ReturnType<T[key]> : any;
};
export interface ScoreboardView<T extends { [key: string]: keyof BuiltinInput | AnyFunction | Type<any> }> {
    id: string;
    name: string;
    supportedRules: string[];
    cacheTime?: number; // in seconds
    args: T;
    display: (this: ContestScoreboardHandler, args: ParseArgs<T>) => Promise<void>;
    checker?: (this: ContestScoreboardHandler) => boolean;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

function escapeHtml(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

function formatScoreboardHtmlText(value: unknown): string {
    return escapeHtml(value).replace(/\r?\n/g, '<br>');
}

function resolveScoreboardExportHref(serverUrl: string, relPath: string): string {
    const base = serverUrl.replace(/\/+$/, '');
    if (!base) return relPath;
    if (!relPath) return base;
    return relPath.startsWith('/') ? `${base}${relPath}` : `${base}/${relPath}`;
}

export function renderScoreboardDownloadHtml(input: {
    rows: ScoreboardRow[];
    tdoc: Pick<Tdoc, '_id' | 'docId' | 'title' | 'rule'>;
    serverUrl?: string;
    buildUrl: (routeName: string, params: Record<string, unknown>) => string;
}): string {
    const { rows, tdoc, buildUrl } = input;
    const serverUrl = String(input.serverUrl || '').trim();
    const tid = tdoc.docId || tdoc._id;
    const problemRoute = tdoc.rule === 'homework' ? 'homework_detail_problem' : 'contest_detail_problem';
    const safeBuildUrl = (routeName: string, params: Record<string, unknown>): string => {
        try {
            return String(buildUrl(routeName, params) || '');
        } catch {
            return '';
        }
    };

    const headerCells = (rows[0] || [])
        .map((column) => {
            const colType = String(column.type || '');
            const isProblemHeader = (colType === 'problem' || colType === 'problem_detail') && column.raw !== undefined && column.raw !== null;
            if (isProblemHeader) {
                const rel = safeBuildUrl(problemRoute, { tid, pid: column.raw });
                if (rel) {
                    const href = resolveScoreboardExportHref(serverUrl, rel);
                    return `<th class="col--${escapeHtml(colType)}"><a href="${escapeHtml(href)}">${formatScoreboardHtmlText(column.value)}</a></th>`;
                }
            }
            return `<th class="col--${escapeHtml(colType)}">${formatScoreboardHtmlText(column.value)}</th>`;
        })
        .join('');

    const renderRecordCell = (node: { raw?: unknown; value?: unknown; scorePercentage?: number; score?: number }) => {
        if (node.raw !== undefined && node.raw !== null && node.raw !== '') {
            const rel = safeBuildUrl('record_detail', { rid: node.raw });
            const color = getScoreColor((node.scorePercentage ?? node.score ?? node.value) as number | string);
            const inner = `<span style="font-weight:bold;color:${escapeHtml(color)}">${formatScoreboardHtmlText(node.value)}</span>`;
            if (rel) {
                const href = resolveScoreboardExportHref(serverUrl, rel);
                return `<a href="${escapeHtml(href)}">${inner}</a>`;
            }
            return inner;
        }
        return formatScoreboardHtmlText(node.value);
    };

    const bodyRows = rows
        .slice(1)
        .map((row) => {
            const cells = row
                .map((column) => {
                    if (column.type === 'record' && column.raw) {
                        return `<td>${renderRecordCell(column)}</td>`;
                    }
                    if (column.type === 'records' && Array.isArray(column.raw)) {
                        const parts = column.raw.map((entry) => renderRecordCell(entry)).join('/');
                        return `<td>${parts}</td>`;
                    }
                    return `<td>${formatScoreboardHtmlText(column.value)}</td>`;
                })
                .join('');
            return `<tr>${cells}</tr>`;
        })
        .join('\n');

    const exportedLine = serverUrl
        ? `<p>Exported from <a href="${escapeHtml(serverUrl)}">${escapeHtml(serverUrl)}</a></p>`
        : '';

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(tdoc.title)}</title>
<style>
  body {
    font-family: "Open Sans", "Seravek", "Segoe UI", "Verdana", "PingFang SC", "Hiragino Sans GB", "Lantinghei SC", "Microsoft Yahei", "WenQuanYi Micro Hei", sans-serif;
    font-size: 14px;
  }
  table {
    table-layout: fixed;
    width: 100%;
    border-collapse: collapse;
    border-spacing: 0;
    font-size: inherit;
  }
  th, td {
    text-align: left;
    border: 1px solid #CCC;
    padding: 5px;
  }
  thead tr {
    background: #5f9fd6;
    color: #FFF;
  }
  thead th a {
    color: inherit;
  }
  tbody tr:nth-child(even) {
    background: #F0F0F0;
  }
</style>
</head>
<body>
<h2>${escapeHtml(tdoc.title)}</h2>
${exportedLine}
<table>
  <thead>
    <tr>${headerCells}</tr>
  </thead>
  <tbody>
${bodyRows}
  </tbody>
</table>
</body>
</html>`;
}

export class ContestScoreboardHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId)
    @param('view', Types.String, true)
    async get(_domainId: string, tid: ObjectId, viewId = 'default') {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (!storedRuleAllows(this.tdoc, 'scoreboard')) {
            throw new ContestNotFoundError(authoritativeDomainId, tid);
        }
        if (
            !this.teachAccess?.canViewGrades &&
            !this.user.own(this.tdoc) &&
            !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) &&
            !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        ) {
            if (!(await contest.canShowScoreboardForUser.call(this, this.tdoc, true))) throw new ContestScoreboardHiddenError(tid);
            if (contest.isNotStarted(this.tdoc)) throw new ContestNotLiveError(authoritativeDomainId, tid);
        }
        const view = this.ctx.scoreboard.getView(viewId);
        if (!view) throw localizeError(new NotFoundError(`View ${viewId} not found`), 'View {0} not found', viewId);
        const args = {};
        const fetcher = {
            tdoc: () => this.tdoc,
            groups: async () => [],
        };
        for (const key in view.args) {
            if (typeof view.args[key] === 'function') {
                try {
                    args[key] = view.args[key](this.args[key]);
                } catch (e) {
                    throw new ValidationError(key);
                }
            } else if (view.args[key] instanceof Array) {
                if (this.args[key] === undefined && view.args[key].find((i) => i === true)) continue;
                if (view.args[key][1] && !view.args[key][1](this.args[key])) throw new ValidationError(key);
                args[key] = view.args[key][0](this.args[key]);
            } else if (fetcher[view.args[key]]) {
                args[key] = await fetcher[view.args[key]]();
            }
        }
        const display = view.display as unknown as (this: ContestScoreboardHandler, args: Record<string, unknown>) => Promise<void>;
        await display.call(this, args);
        if (this.response.body && typeof this.response.body === 'object' && !Buffer.isBuffer(this.response.body)) {
            const access = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(this.authoritativeDomainId(), this.user, this.tdoc));
            const canManageContest = access.canOperateRuntime || access.canEditContent;
            this.response.body.canManageContest = canManageContest;
            this.response.body.canUnlockScoreboard = Boolean(
                canManageContest && contest.isDone(this.tdoc) && this.tdoc.lockAt && !this.tdoc.unlocked,
            );
        }
    }

    @param('tid', Types.ObjectId)
    async postUnlock(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const access = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user, this.tdoc));
        if (!access.canOperateRuntime && !access.canEditContent) this.checkPerm(PERM.PERM_EDIT_CONTEST);
        if (!contest.isDone(this.tdoc)) throw new ContestNotEndedError(authoritativeDomainId, tid);
        await contest.unlockScoreboard(authoritativeDomainId, tid);
        this.back();
    }
}

class ScoreboardService extends Service {
    views: Record<string, ScoreboardView<any>> = {};
    constructor(ctx: Context) {
        super(ctx, 'scoreboard');
    }

    addView<T extends { [key: string]: keyof BuiltinInput | AnyFunction | Type<any> }>(
        id: string,
        name: string,
        args: T,
        {
            display,
            supportedRules,
            cacheTime,
            checker,
        }: {
            display: (this: ContestScoreboardHandler, args: ParseArgs<T>) => Promise<void>;
            supportedRules: string[];
            cacheTime?: number;
            checker?: (this: ContestScoreboardHandler) => boolean;
        },
    ) {
        if (this.views[id]) throw new Error(`View ${id} already exists`);
        this.ctx.effect(() => {
            this.views[id] = {
                id,
                name,
                args,
                display,
                supportedRules,
                cacheTime,
                checker,
            };
            return () => {
                delete this.views[id];
            };
        });
    }

    getAvailableViews(rule: string, handler?: ContestScoreboardHandler) {
        return Object.fromEntries(
            Object.values(this.views)
                .filter(
                    (i) =>
                        (i.supportedRules.includes(rule) || i.supportedRules.includes('*')) &&
                        (!i.checker || !handler || i.checker.call(handler)),
                )
                .map((i) => [i.id, i.name]),
        );
    }

    getView(id: string) {
        return this.views[id];
    }
}

declare module 'cordis' {
    interface Context {
        scoreboard: ScoreboardService;
    }
}

export async function apply(ctx: Context) {
    ctx.Route('contest_create', '/contest/create', ContestEditHandler);
    ctx.Route('contest_main', '/contest', ContestListHandler);
    ctx.Route('contest_detail', '/contest/:tid', ContestDetailHandler);
    ctx.Route('contest_problemlist', '/contest/:tid/problems', ContestProblemListHandler);
    ctx.Route('contest_edit', '/contest/:tid/edit', ContestEditHandler);
    ctx.Route('contest_print', '/contest/:tid/print', ContestPrintHandler, PERM.PERM_VIEW_CONTEST);
    // Support for DOMJudge printfile
    ctx.Route('contest_print_alt', '/contest/:tid/api/printing/team', ContestPrintHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_manage', '/contest/:tid/management', ContestManagementHandler);
    ctx.Route('contest_clarification', '/contest/:tid/clarification', ContestClarificationHandler);
    ctx.Route('contest_code', '/contest/:tid/code', ContestCodeHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_file_download', '/contest/:tid/file/:type/:filename', ContestFileDownloadHandler);
    ctx.Route('contest_user', '/contest/:tid/user', ContestUserHandler);
    ctx.Route('contest_balloon', '/contest/:tid/balloon', ContestBalloonHandler);
    ctx.worker.addHandler('contest', runContestScheduleTask);
    ctx.plugin(ScoreboardService);
    await ctx.inject(['scoreboard'], ({ Route, scoreboard }) => {
        Route('contest_scoreboard', '/contest/:tid/scoreboard', ContestScoreboardHandler, PERM.PERM_VIEW_CONTEST_SCOREBOARD);
        Route('contest_scoreboard_view', '/contest/:tid/scoreboard/:view', ContestScoreboardHandler, PERM.PERM_VIEW_CONTEST_SCOREBOARD);
        scoreboard.addView(
            'default',
            'Default',
            { tdoc: 'tdoc', groups: 'groups', realtime: Types.Boolean },
            {
                async display({ realtime, tdoc }) {
                    const boardAccess = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc));
                    this.teachAccess ??= boardAccess;
                    const canViewHiddenScoreboard =
                        boardAccess.canViewGrades ||
                        this.user.own(tdoc, true) ||
                        this.user.hasPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
                    if (realtime && !canViewHiddenScoreboard) this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
                    const scoreboardLocked = contest.isLocked(this.tdoc);
                    const lockView = scoreboardLockView({
                        realtime: !!realtime,
                        locked: scoreboardLocked,
                        rule: this.tdoc.rule,
                        allowed: canViewHiddenScoreboard,
                        team: contest.getParticipationMode(this.tdoc) === 'team',
                    });
                    const config: ScoreboardConfig = {
                        isExport: false,
                        showDisplayName: this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) || boardAccess.canViewRoster,
                        showSelfResults: true,
                        ...(lockView.revealLocked ? { revealLocked: true } : {}),
                        ...(lockView.lockAtActive && this.tdoc.lockAt ? { lockAt: this.tdoc.lockAt } : {}),
                    };
                    const [boardDoc, loadedRows, udict, pdict] = await contest.getScoreboard.call(this, tdoc.domainId, tdoc._id, config);
                    const rows = concealHomeworkObjectiveFromStudent(
                        tdoc,
                        boardAccess.canViewGrades || canManageTeachContainer(this.user, 'homework', tdoc),
                    )
                        ? maskHomeworkObjectiveScoreboard(loadedRows, await loadHomeworkProblemKinds(tdoc.domainId, tdoc.pids))
                        : loadedRows;
                    const studentTdoc = { ...boardDoc };
                    delete studentTdoc.unrankRosterUids;

                    const page_name = tdoc.rule === 'homework' ? 'homework_scoreboard' : 'contest_scoreboard';
                    const availableViews = scoreboard.getAvailableViews(tdoc.rule, this);
                    // 学号 / 姓名 / userbind 用户组只给具备本场 view_roster 能力的管理者与协作者。普通参赛者拿不到任何他人班级或身份字典。
                    let canSeeStudents = boardAccess.canViewRoster;
                    if (!canSeeStudents) {
                        try {
                            canSeeStudents = canManageWorkspaceContainer(this.user, tdoc);
                        } catch (error) {
                            if (!(error instanceof TypeError) || error.message !== 'teach_rule_unsupported') throw error;
                            canSeeStudents = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
                        }
                    }
                    let studentDict: Record<string, { studentId: string; realName: string; groupIds: string[] }> = {};
                    let scoreboardGroups: GroupRefView[] = [];
                    if (canSeeStudents) {
                        const uids = Object.keys(udict)
                            .map(Number)
                            .filter((u) => u && u > 1);
                        const students = uids.length ? await studentDirectory().findStudentsByUserIds(tdoc.domainId, uids) : {};
                        const relevantGroupMap = new Map<string, ObjectId>();
                        const addRelevantGroup = (groupId: unknown) => {
                            if (groupId instanceof ObjectId) {
                                const hex = groupId.toHexString();
                                if (!relevantGroupMap.has(hex)) relevantGroupMap.set(hex, groupId);
                            } else if (typeof groupId === 'string' && ObjectId.isValid(groupId)) {
                                const oid = new ObjectId(groupId);
                                const hex = oid.toHexString();
                                if (!relevantGroupMap.has(hex)) relevantGroupMap.set(hex, oid);
                            }
                        };
                        studentDict = Object.fromEntries(
                            Object.entries(students).map(([uid, s]: [string, any]) => {
                                const groupIds = Array.isArray(s.groupIds)
                                    ? s.groupIds.map((gid: unknown) => {
                                          addRelevantGroup(gid);
                                          return gid instanceof ObjectId ? gid.toHexString() : String(gid);
                                      })
                                    : [];
                                return [uid, { studentId: s.studentId, realName: s.realName, groupIds }];
                            }),
                        );
                        if (tdoc.participantScopeMode === 'groups' && Array.isArray(tdoc.participantGroupIds)) {
                            for (const gid of tdoc.participantGroupIds) addRelevantGroup(gid);
                        }
                        if (relevantGroupMap.size > 0) {
                            const described = await describeGroupRefs(
                                tdoc.domainId,
                                this.user,
                                Array.from(relevantGroupMap.values()),
                                { unrestricted: true },
                            );
                            scoreboardGroups = described
                                .filter((group) => group.state !== 'deleted')
                                .sort((left, right) => {
                                    const ls = left.schoolName ?? '';
                                    const rs = right.schoolName ?? '';
                                    if (ls < rs) return -1;
                                    if (ls > rs) return 1;
                                    const ln = left.name ?? '';
                                    const rn = right.name ?? '';
                                    if (ln < rn) return -1;
                                    if (ln > rn) return 1;
                                    return left._id.localeCompare(right._id);
                                });
                        }
                    }
                    const scoreboardExportCapabilities = getScoreboardExportCapabilities({
                        ownsContest: boardAccess.canViewGrades || this.user.own(tdoc, true),
                        canEditContest: this.user.hasPerm(PERM.PERM_EDIT_CONTEST),
                        isSystemAdmin: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                        hasPrivateIdentityData: Object.keys(studentDict).length > 0,
                        teamMode: contest.getParticipationMode(tdoc) === 'team',
                    });
                    this.response.body = {
                        tdoc: studentTdoc,
                        tsdoc: this.tsdocAsPublic(),
                        rows,
                        udict,
                        pdict: pdictForStudentPids(pdict, boardDoc.pids),
                        page_name,
                        groups: scoreboardGroups,
                        scoreboardGroups,
                        availableViews,
                        studentDict,
                        canExportScoreboardImage: scoreboardExportCapabilities.canExportImage,
                        canExportScoreboardPrivateIdentity: scoreboardExportCapabilities.canIncludePrivateIdentity,
                        scoreboardLocked,
                        scoreboardSnapshotMode: getScoreboardSnapshotMode(!!realtime, scoreboardLocked),
                        canViewLockedRealtime: lockView.canToggle,
                    };
                    this.response.pjax = 'partials/scoreboard.html';
                    this.response.template = 'contest_scoreboard.html';
                },
                supportedRules: ['*'],
            },
        );
        scoreboard.addView(
            'ghost',
            'Ghost',
            { tdoc: 'tdoc' },
            {
                checker() {
                    const doc = this.tdoc;
                    if (!doc) return true;
                    if (doc.rule === 'exam' && readExamPaperQuotas(doc.examPaperQuotas) !== null) return false;
                    const boardAccess = this.teachAccess;
                    const canViewGrades = Boolean(boardAccess?.canViewGrades);
                    let canManage = false;
                    try {
                        canManage = canManageWorkspaceContainer(this.user, doc);
                    } catch {
                        canManage = Boolean(this.user?.own?.(doc, true) || this.user?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM));
                    }
                    const locked = typeof contest.isLocked === 'function'
                        ? contest.isLocked(doc)
                        : Boolean(doc.lockAt && !doc.unlocked);
                    if (
                        locked
                        && !canViewGrades
                        && !this.user?.own?.(doc, true)
                        && !this.user?.hasPerm?.(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD)
                    ) {
                        return false;
                    }
                    if (storedSetConfigOrNull(doc) && !canViewGrades && !canManage) {
                        return false;
                    }
                    return true;
                },
                async display({ tdoc }) {
                    const ghostAccess = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc));
                    if (storedSetConfigOrNull(tdoc) && !ghostAccess.canViewGrades && !canManageWorkspaceContainer(this.user, tdoc)) {
                        throw localizeError(new NotFoundError('View ghost not found'), 'View {0} not found', 'ghost');
                    }
                    if (contest.isLocked(tdoc) && !ghostAccess.canViewGrades && !this.user.own(tdoc, true)) {
                        this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
                    }
                    if (tdoc.rule === 'exam' && readExamPaperQuotas(tdoc.examPaperQuotas) !== null) {
                        throw localizeError(new NotFoundError('View ghost not found'), 'View {0} not found', 'ghost');
                    }
                    const concealHomeworkObjective = concealHomeworkObjectiveFromStudent(
                        tdoc,
                        ghostAccess.canViewGrades || canManageTeachContainer(this.user, 'homework', tdoc),
                    );
                    const homeworkKinds = concealHomeworkObjective ? await loadHomeworkProblemKinds(tdoc.domainId, tdoc.pids) : null;
                    if (contest.getParticipationMode(tdoc) === 'team') {
                        const [pdict, entries] = await Promise.all([
                            problem.getList(tdoc.domainId, tdoc.pids, true, false, problem.PROJECTION_LIST, true),
                            contest.getTeamScoreboardEntries(tdoc),
                        ]);
                        const memberUids = Array.from(new Set(entries.flatMap(({ team }) => team.memberUids)));
                        const udict = await user.getList(tdoc.domainId, memberUids);
                        const elapsed = (rid: ObjectId) => Math.floor((rid.getTimestamp().getTime() - tdoc.beginAt.getTime()) / Time.second);
                        const problemLabel = (index: number) => getAlphabeticId(index);
                        const escapeGhost = (value: string) => value.replace(/[",]/g, '');
                        const statusMap = {
                            [STATUS.STATUS_ACCEPTED]: 'OK',
                            [STATUS.STATUS_WRONG_ANSWER]: 'WA',
                            [STATUS.STATUS_COMPILE_ERROR]: 'CE',
                            [STATUS.STATUS_TIME_LIMIT_EXCEEDED]: 'TL',
                            [STATUS.STATUS_RUNTIME_ERROR]: 'RT',
                        };
                        const submissions = entries.flatMap(({ status }, index) => {
                            const counts = Counter();
                            return (status.journal || [])
                                .filter((item) => tdoc.pids.includes(item.pid) && (!homeworkKinds || homeworkKindRevealsVerdict(homeworkKinds.get(item.pid) ?? 'blank')))
                                .map((item) => {
                                    const label = problemLabel(tdoc.pids.indexOf(item.pid));
                                    counts[label]++;
                                    return `@s ${index + 1},${label},${counts[label]},${elapsed(item.rid)},${statusMap[item.status] || 'RJ'}`;
                                });
                        });
                        const res = [
                            `@contest "${escapeGhost(tdoc.title)}"`,
                            `@contlen ${Math.floor((tdoc.endAt.getTime() - tdoc.beginAt.getTime()) / Time.minute)}`,
                            `@problems ${tdoc.pids.length}`,
                            `@teams ${entries.length}`,
                            `@submissions ${submissions.length}`,
                        ].concat(
                            tdoc.pids.map(
                                (problemId, index) => `@p ${problemLabel(index)},${escapeGhost(pdict[problemId]?.title || 'Unknown Problem')},20,0`,
                            ),
                            entries.map(({ team }, index) => {
                                const captain = udict[team.captainUid]?.uname || `UID ${team.captainUid}`;
                                const members = team.memberUids.map((uid) => udict[uid]?.uname || `UID ${uid}`).join('/');
                                return `@t ${index + 1},0,1,"${escapeGhost(`${team.name} [${captain}; ${members}]`)}"`;
                            }),
                            submissions,
                        );
                        this.binary(res.join('\n'), `${this.tdoc.title}.ghost`);
                        return;
                    }
                    const [pdict, teams] = await Promise.all([
                        problem.getList(tdoc.domainId, tdoc.pids, true, false, problem.PROJECTION_LIST, true),
                        contest.getMultiStatus(tdoc.domainId, { docId: tdoc._id }).toArray(),
                    ]);
                    const udict = await user.getList(
                        tdoc.domainId,
                        teams.map((i) => i.uid),
                    );
                    const time = (t: ObjectId) => Math.floor((t.getTimestamp().getTime() - tdoc.beginAt.getTime()) / Time.second);
                    const pid = (i: number) => getAlphabeticId(i);
                    const escape = (i: string) => i.replace(/[",]/g, '');
                    const unknownSchool = this.translate('Unknown School');
                    const statusMap = {
                        [STATUS.STATUS_ACCEPTED]: 'OK',
                        [STATUS.STATUS_WRONG_ANSWER]: 'WA',
                        [STATUS.STATUS_COMPILE_ERROR]: 'CE',
                        [STATUS.STATUS_TIME_LIMIT_EXCEEDED]: 'TL',
                        [STATUS.STATUS_RUNTIME_ERROR]: 'RT',
                    };
                    const submissions = teams.flatMap((i, idx) => {
                        if (!i.journal) return [];
                        const journal = i.journal.filter(
                            (s) => tdoc.pids.includes(s.pid) && (!homeworkKinds || homeworkKindRevealsVerdict(homeworkKinds.get(s.pid) ?? 'blank')),
                        );
                        const c = Counter();
                        return journal.map((s) => {
                            const id = pid(tdoc.pids.indexOf(s.pid));
                            c[id]++;
                            return `@s ${idx + 1},${id},${c[id]},${time(s.rid)},${statusMap[s.status] || 'RJ'}`;
                        });
                    });
                    const res = [
                        `@contest "${escape(tdoc.title)}"`,
                        `@contlen ${Math.floor((tdoc.endAt.getTime() - tdoc.beginAt.getTime()) / Time.minute)}`,
                        `@problems ${tdoc.pids.length}`,
                        `@teams ${tdoc.attend}`,
                        `@submissions ${submissions.length}`,
                    ].concat(
                        tdoc.pids.map((i, idx) => `@p ${pid(idx)},${escape(pdict[i]?.title || 'Unknown Problem')},20,0`),
                        teams.map((i, idx) => {
                            const showName =
                                this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) && udict[i.uid].displayName
                                    ? udict[i.uid].displayName
                                    : udict[i.uid].uname;
                            const teamName = `${i.rank ? '*' : ''}${escape(udict[i.uid].school || unknownSchool)}-${escape(showName)}`;
                            return `@t ${idx + 1},0,1,"${teamName}"`;
                        }),
                        submissions,
                    );
                    this.binary(res.join('\n'), `${this.tdoc.title}.ghost`);
                },
                supportedRules: ['*'],
            },
        );
        scoreboard.addView(
            'html',
            'HTML',
            { tdoc: 'tdoc' },
            {
                async display({ tdoc }) {
                    await this.limitRate('scoreboard_download', 60, 3);
                    const boardAccess = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc));
                    this.teachAccess = boardAccess;
                    const [, loadedRows] = await contest.getScoreboard.call(this, tdoc.domainId, tdoc._id, {
                        isExport: true,
                        ...(this.tdoc.lockAt && !this.tdoc.unlocked ? { lockAt: this.tdoc.lockAt } : {}),
                        showDisplayName: this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) || boardAccess.canViewRoster,
                    });
                    const rows = concealHomeworkObjectiveFromStudent(
                        tdoc,
                        boardAccess.canViewGrades || canManageTeachContainer(this.user, 'homework', tdoc),
                    )
                        ? maskHomeworkObjectiveScoreboard(loadedRows, await loadHomeworkProblemKinds(tdoc.domainId, tdoc.pids))
                        : loadedRows;
                    const html = renderScoreboardDownloadHtml({
                        rows,
                        tdoc,
                        serverUrl: String(system.get('server.url') || ''),
                        buildUrl: (routeName, params) => this.url(routeName, params),
                    });
                    this.binary(html, `${this.tdoc.title}.html`);
                    this.response.type = 'text/html; charset=utf-8';
                },
                supportedRules: ['*'],
            },
        );
        scoreboard.addView(
            'csv',
            'CSV',
            { tdoc: 'tdoc' },
            {
                async display({ tdoc }) {
                    await this.limitRate('scoreboard_download', 60, 3);
                    const boardAccess = this.teachAccess ?? (await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc));
                    this.teachAccess = boardAccess;
                    const [, loadedRows] = await contest.getScoreboard.call(this, tdoc.domainId, tdoc._id, {
                        isExport: true,
                        ...(this.tdoc.lockAt && !this.tdoc.unlocked ? { lockAt: this.tdoc.lockAt } : {}),
                        showDisplayName: this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) || boardAccess.canViewRoster,
                    });
                    const rows = concealHomeworkObjectiveFromStudent(
                        tdoc,
                        boardAccess.canViewGrades || canManageTeachContainer(this.user, 'homework', tdoc),
                    )
                        ? maskHomeworkObjectiveScoreboard(loadedRows, await loadHomeworkProblemKinds(tdoc.domainId, tdoc.pids))
                        : loadedRows;
                    this.binary(
                        toCSV(
                            rows.map((r) => r.map((c) => c.value.toString())),
                            { bom: true },
                        ),
                        `${this.tdoc.title}.csv`,
                    );
                },
                supportedRules: ['*'],
            },
        );
    });
}
