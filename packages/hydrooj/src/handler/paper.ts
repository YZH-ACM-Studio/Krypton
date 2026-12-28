import { createHash } from 'node:crypto';
/**
 * Paper-mode HTTP routes — answer-sheet save/lock/submit/finalize for
 * `exam`-rule contests and the shared `/paper/:tid` workspace.
 *
 * Auth: normal browser users require `PERM_ATTEND_CONTEST`; Vigil client
 * sessions may enter through the client-bound access gate even when the
 * domain role does not grant the legacy permission.
 * Admin variants (force-submit, force-unlock) live under `handler/admin/`.
 *
 * See PRD §1.6 for submission semantics, §1.8 for the API list.
 */
import yaml from 'js-yaml';
import { ObjectId } from 'mongodb';
import {
    effectiveProblemKind,
    examPaperCloseReason,
    formalSetEnd,
    gradeObjectiveAnswer,
    readStoredSetConfig,
    resolveRoundCloseReason,
    STATUS,
    teachTypeOfContestRule,
    type ProblemKind,
    type RoundCloseReason,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import {
    localizeErrorParameter,
    localizedErrorText,
    Context,
    Handler,
    getProblemConfigErrorText,
    NotFoundError,
    OplogModel,
    PaperDraftModel,
    param,
    parseProblemConfigObject,
    parseStructuredRegionSubmission,
    PERM,
    PermissionError,
    PRIV,
    problemFingerprint,
    ProblemModel,
    questionKindMap,
    route,
    type LocalizedErrorText,
    Types,
    UserModel,
    validateCompiledStructuredConfig,
    validateStructuredCodeJudgeConfig,
    ValidationError,
} from 'hydrooj';
import { ContestClientFinishedError, ContestNotAttendedError, ContestNotFoundError, ContestNotLiveError, ContestTeamConflictError } from '../error';
import type { ContestStat, Tdoc } from '../interface';
import { setPracticeLink, storedSetConfigOrNull } from '../lib/set-publication';
import { captureLegacyPaper, openLegacyPaperOnEntry, startLegacyClock } from '../lib/legacy-paper-start';
import { workspaceEdition, type WorkspaceEdition } from '../lib/issued-workspace';
import { isActiveTeachCollaboratorForContestDoc } from '../lib/teach-access';
import { assertSetParticipation } from '../lib/set-participation-access';
import {
    attachExamControlToWorkspace,
    loadSetStudentState,
    loadStudentExamControlProjection,
    parseOptionalExpectedControlVersion,
    setWorkspaceState,
    type SetWorkspaceWithControl,
    type StudentExamControlProjection,
} from '../lib/set-student-state';
import { participantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { setProblemFact } from '../lib/set-problem-fact';
import { isActiveSupplementRound, readParticipantRound } from '../model/set-round';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import {
    allowsPostContestView,
    getPostContestPracticeState,
    hasActiveExtendedRound,
    isPostContestPracticeRule,
    resolveCanUsePostContestPractice,
    resolveContestAfterDeadline,
    resolvePostContestPracticeState,
} from '../lib/contest-correction';
import { decideContainerVisibility } from '../lib/container-visibility';
import { assertCourseExamWatchGate } from '../lib/course-exam-gate';
import { buildLatestContestProblemStatusByPid } from '../lib/contest-problem-status';
import { buildSetWorkspace, scoreWorkspaceProblems, type DraftFacts, type SetWorkspace } from '../lib/set-workspace';
import { setWorkspaceResponse } from '../lib/set-workspace-response';
import { projectAndAbsolutizeStudentPdict } from '../lib/workspace-files';
import { buildExamModeRecordCodePayload } from '../lib/exam-mode-record';
import { logExamWorkspace, readExamLoad } from '../lib/exam-load';
import {
    asExamPaperDate,
    canRetakeExamPaper,
    canStartExamPaper,
    drawExamPaperPids,
    EXAM_ATTEMPT_PENDING_STATUSES,
    type ExamPaperStatusClock,
    examAttemptScore,
    examAttemptsUsed,
    examJournalFloorFilter,
    examPaperPersonalEnd,
    examShowsVerdict,
    isExamAttemptJudgePending,
    isExamAttemptPassed,
    isExamDraftsClearing,
    isExamPaperDrawEnabled,
    isExamPaperFinalized,
    isExamPaperInWindow,
    isExamPaperStarted,
    isExamPaperWindowClosed,
    isSameExamAttempt,
    legacyExamAttemptTag,
    matchesExamAttemptIdentity,
    normalizeExamPaperPids,
    parseFrozenExamPaperPids,
    projectStudentContestTdoc,
    readExamAttemptLimit,
    readExamPaperQuotas,
    readExamPassScore,
    resolveExamPaperPids,
} from '../lib/exam-paper';
import * as contest from '../model/contest';
import * as contestTeam from '../model/contest-team';
import * as contestTeamStatus from '../model/contest-team-status';
import type { ContestTeamExamModeContext } from '../model/contest-team';
import * as contestTeamCode from '../model/contest-team-code';
import * as discussion from '../model/discussion';
import * as document from '../model/document';
import { markManualPending } from '../model/manual-grade';
import record from '../model/record';
import * as setting from '../model/setting';
import system from '../model/system';
import task from '../model/task';
import { ConnectionHandler, subscribe } from '../service/server';
import { closeSessionOnVigil } from '../service/vigil-bridge';
import { studentDirectory } from '../service/student-directory';
import {
    bindContestWorkspacePaperBridge,
    buildWorkspaceUrls,
    canManageWorkspaceContainer,
    ContestFileDownloadHandler,
    ContestPrintHandler,
    ContestProblemListHandler,
    ContestScoreboardHandler,
    hideAssignRestrictedContest,
    workspaceJournal,
    workspaceMessages,
    workspaceProblemInput,
    workspaceTeamOf,
} from './contest';
import { DiscussionDetailHandler } from './discussion';
import { ProblemDetailHandler, ProblemSubmitHandler } from './problem';
import { RecordDetailHandler, RecordListHandler } from './record';

export { projectAndAbsolutizeStudentPdict };

export function workspaceCodeLangRange(): Record<string, string> {
    const codeLang = setting.SETTINGS_BY_KEY.codeLang as { range?: Record<string, string> } | undefined;
    const range = codeLang?.range;
    if (!range || typeof range !== 'object') throw new Error('codeLang.range is missing from settings');
    return range;
}

bindContestWorkspacePaperBridge({
    projectAndAbsolutizeStudentPdict,
    codeLangRange: workspaceCodeLangRange,
});

/** 解析后的配置含标准答案，只能在服务端使用。 */
const parsedProblemConfig = parseProblemConfigObject;
const logger = new Logger('paper');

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

function parseControlVersion(body: unknown, query?: unknown): number | undefined {
    if (typeof parseOptionalExpectedControlVersion === 'function') {
        return parseOptionalExpectedControlVersion(body, query);
    }
    const read = (source: unknown): unknown => (
        source && typeof source === 'object' && !Array.isArray(source)
            ? (source as Record<string, unknown>).expectedControlVersion
            : undefined
    );
    const raw = read(body) ?? read(query);
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号无效。`);
    }
    return parsed;
}

function examPaperPidsOrThrow(tdoc: any, tsdoc: any, allowUnfrozenPool = false): number[] {
    try {
        return resolveExamPaperPids(tdoc, tsdoc);
    } catch (error) {
        if (allowUnfrozenPool && isExamPaperDrawEnabled(tdoc) && !isExamPaperStarted(tsdoc)) {
            return normalizeExamPaperPids(tdoc.pids);
        }
        if (error instanceof TypeError) {
            throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
        }
        throw error;
    }
}

function assertFrozenExamPaperPids(tdoc: any, tsdoc: any) {
    const quotas = readExamPaperQuotas(tdoc.examPaperQuotas);
    if (!quotas) {
        throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
    }
    try {
        parseFrozenExamPaperPids(tsdoc?.examPaperPids, quotas);
    } catch {
        throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
    }
}

function formalPaperDoc(tdoc: any) {
    if (!tdoc?.legacyDeadline) return tdoc;
    return { ...tdoc, endAt: formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt) };
}

function assertExamPaperCanStart(tdoc: any, tsdoc: any) {
    const now = new Date();
    const formal = formalPaperDoc(tdoc);
    const endAt = formal.endAt instanceof Date ? formal.endAt.getTime() : Number.NaN;
    if (isExamPaperStarted(tsdoc) || (now.getTime() < endAt && canStartExamPaper(formal, now))) return now;
    if (typeof formal.duration === 'number' && formal.duration > 0 && now >= formal.beginAt && now.getTime() < endAt) {
        throw new ValidationError('contest', null, localizedErrorText`剩余时间不足，不能开始考试`);
    }
    throw new ValidationError('contest', null, localizedErrorText`当前不在考试开放时间内，不能开始作答。`);
}

function projectStudentExamPaperTdoc(tdoc: any, tsdoc: any, allowUnfrozenPool = false) {
    const started = isExamPaperStarted(tsdoc);
    return {
        ...tdoc,
        pids: started || allowUnfrozenPool ? examPaperPidsOrThrow(tdoc, tsdoc, allowUnfrozenPool) : [],
        endAt: examPaperPersonalEnd(tdoc, tsdoc),
    };
}

function assertPidInExamPaper(tdoc: any, tsdoc: any, pid: number) {
    if (!examPaperPidsOrThrow(tdoc, tsdoc).includes(pid)) {
        throw new ValidationError('pid', null, localizedErrorText`题目不在你的试卷中`);
    }
}

async function loadExamPaperPoolKinds(domainId: string, tid: ObjectId, poolPids: number[]): Promise<Map<number, ProblemKind>> {
    const kinds = new Map<number, ProblemKind>();
    await Promise.all(
        poolPids.map(async (pid) => {
            const pdoc = await ProblemModel.get(domainId, pid, undefined, true);
            if (!pdoc) {
                logger.error('Exam paper pool problem missing domain=%s tid=%s pid=%d', domainId, String(tid), pid);
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`题型数量不足，不能开始考试`);
            }
            try {
                kinds.set(pid, effectiveProblemKind(pdoc));
            } catch (error) {
                logger.error('Exam paper pool kind missing domain=%s tid=%s pid=%d error=%o', domainId, String(tid), pid, error);
                throw error;
            }
        }),
    );
    return kinds;
}

async function writeExamPaperStart(domainId: string, tid: ObjectId, uid: number, tdoc: any): Promise<any> {
    if (!isExamPaperDrawEnabled(tdoc)) {
        const issued = await captureLegacyPaper(domainId, tdoc, tdoc.pids);
        const startAt = assertExamPaperCanStart(tdoc, null);
        const examJournalAfter = new ObjectId();
        const updated = await document.setStatusIfCondition(
            domainId,
            document.TYPE_CONTEST,
            tid,
            uid,
            { startAt: { $exists: false } },
            { startAt, examJournalAfter, ...issued },
        );
        const tsdoc = updated || (await contest.getStatus(domainId, tid, uid));
        if (!isExamPaperStarted(tsdoc)) {
            throw new ValidationError('startAt', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
        }
        return tsdoc;
    }
    const quotas = readExamPaperQuotas(tdoc.examPaperQuotas);
    if (!quotas) {
        throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
    }
    const poolPids = Array.isArray(tdoc.pids) ? (tdoc.pids as number[]) : [];
    const kinds = await loadExamPaperPoolKinds(domainId, tid, poolPids);
    let examPaperPids: number[];
    try {
        examPaperPids = drawExamPaperPids(normalizeExamPaperPids(poolPids), kinds, quotas);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'exam_paper_pool_short') {
            throw new ValidationError('examPaperQuotas', null, localizedErrorText`题型数量不足，不能开始考试`);
        }
        throw error;
    }
    const issued = await captureLegacyPaper(domainId, tdoc, examPaperPids);
    const startAt = assertExamPaperCanStart(tdoc, null);
    const examJournalAfter = new ObjectId();
    const updated = await document.setStatusIfCondition(
        domainId,
        document.TYPE_CONTEST,
        tid,
        uid,
        { startAt: { $exists: false } },
        { startAt, examPaperPids, examJournalAfter, ...issued },
    );
    const tsdoc = updated || (await contest.getStatus(domainId, tid, uid));
    if (isExamPaperStarted(tsdoc)) {
        assertFrozenExamPaperPids(tdoc, tsdoc);
    } else {
        throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
    }
    logger.info(
        'Exam paper start frozen domain=%s tid=%s uid=%d pidCount=%d cas=%s',
        domainId,
        String(tid),
        uid,
        examPaperPids.length,
        updated ? 'applied' : 're-read',
    );
    return tsdoc;
}

function assertExamPaperCanRetake(tdoc: any, tsdoc: any) {
    const now = new Date();
    const formal = formalPaperDoc(tdoc);
    if (formal.statusRecalcToken !== undefined) {
        throw new ValidationError('contest', null, localizedErrorText`成绩重算尚未完成，请稍后再补考。`);
    }
    const closedAtFormal = Boolean(formal.legacyDeadline && formal.endAt instanceof Date && now >= formal.endAt);
    if (!closedAtFormal && canRetakeExamPaper(formal, tsdoc, now)) return;
    if (!isExamPaperFinalized(tsdoc)) {
        throw new ValidationError('contest', null, localizedErrorText`还不能再考`);
    }
    if (isExamAttemptJudgePending(tsdoc)) {
        throw new ValidationError('contest', null, localizedErrorText`评测尚未结束，不能再考`);
    }
    if (isExamAttemptPassed(formal, tsdoc)) {
        throw new ValidationError('contest', null, localizedErrorText`已经及格，不能再考`);
    }
    if (readExamPassScore(formal) === null) {
        throw new ValidationError('contest', null, localizedErrorText`还不能再考`);
    }
    if (examAttemptsUsed(tsdoc) >= readExamAttemptLimit(formal)) {
        throw new ValidationError('contest', null, localizedErrorText`补考次数已用完`);
    }
    assertExamPaperCanStart({ ...formal }, { startAt: undefined, examPaperPids: undefined, paperFinalizedAt: undefined });
    throw new ValidationError('contest', null, localizedErrorText`还不能再考`);
}

function assertExamDraftsReady(status: { examDraftsClearing?: unknown } | null | undefined) {
    if (isExamDraftsClearing(status)) {
        throw new ValidationError('round', null, localizedErrorText`补考准备尚未完成，请返回考试入口重新开始本轮。`);
    }
}

/** A retry finishes clearing this exact attempt without drawing a second paper or restarting its clock. */
async function clearPreviousExamDrafts(domainId: string, tid: ObjectId, uid: number, status: Awaited<ReturnType<typeof contest.getStatus>>) {
    const { examDraftsClearing, ...ready } = status;
    const { startAt, examJournalAfter, examAttemptsUsed: used } = ready;
    if (examDraftsClearing !== true || !(startAt instanceof Date) || !Number.isFinite(+startAt)
        || !(examJournalAfter instanceof ObjectId) || !Number.isSafeInteger(used) || used < 1 || ready.paperFinalizedAt !== undefined) {
        throw new ValidationError('round', null, localizedErrorText`补考记录不完整，无法清理上一轮作答，请联系老师核对。`);
    }
    try {
        await PaperDraftModel.clearDrafts(domainId, tid, uid);
        const result = await document.collStatus.updateOne({
            domainId, docType: document.TYPE_CONTEST, docId: tid, uid, startAt, examJournalAfter, examAttemptsUsed: used,
            examDraftsClearing: true, paperFinalizedAt: { $exists: false },
        }, { $unset: { examDraftsClearing: 1 }, $inc: { rev: 1 } });
        if (result.matchedCount !== 1) {
            throw new ValidationError('round', null, localizedErrorText`补考状态已变化，请返回考试入口重新开始本轮。`);
        }
    } catch (error) {
        logger.error('Exam retake draft clear failed domain=%s tid=%s uid=%d used=%d error=%o', domainId, tid, uid, used, error);
        throw error;
    }
    logger.info('Exam retake drafts cleared domain=%s tid=%s uid=%d used=%d', domainId, tid, uid, used);
    return ready;
}

async function writeExamPaperRetakeStart(domainId: string, tid: ObjectId, uid: number, tdoc: any, tsdoc: any): Promise<any> {
    assertExamPaperCanRetake(tdoc, tsdoc);
    const live = await contest.get(domainId, tid);
    if (!live) throw new NotFoundError(localizedErrorText`Contest`);
    const formalLive = formalPaperDoc(live);
    const latest = await contest.getStatus(domainId, tid, uid);
    if (!isSameExamAttempt(tsdoc, latest)) {
        throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
    }
    assertExamPaperCanRetake(formalLive, latest);
    let examPaperPids: number[] | undefined;
    if (isExamPaperDrawEnabled(live)) {
        const quotas = readExamPaperQuotas(live.examPaperQuotas);
        if (!quotas) {
            throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
        }
        const poolPids = Array.isArray(live.pids) ? (live.pids as number[]) : [];
        const kinds = await loadExamPaperPoolKinds(domainId, tid, poolPids);
        try {
            examPaperPids = drawExamPaperPids(normalizeExamPaperPids(poolPids), kinds, quotas);
        } catch (error) {
            if (error instanceof TypeError && error.message === 'exam_paper_pool_short') {
                throw new ValidationError('examPaperQuotas', null, localizedErrorText`题型数量不足，不能开始考试`);
            }
            throw error;
        }
    }
    const used = examAttemptsUsed(latest);
    const pass = readExamPassScore(live);
    const issued = await captureLegacyPaper(domainId, live, examPaperPids ?? live.pids);
    const startAt = assertExamPaperCanStart(formalLive, null);
    const examJournalAfter = new ObjectId();
    const $set: Record<string, unknown> = { startAt, examJournalAfter, examAttemptsUsed: used, ...issued };
    const $unset: Record<string, 1> = {
        paperFinalizedAt: 1,
        effectiveDeadlineAt: 1,
        closeReason: 1,
        reopenedAt: 1,
        journal: 1,
        score: 1,
        detail: 1,
        display: 1,
    };
    if (examPaperPids) $set.examPaperPids = examPaperPids;
    else $unset.examPaperPids = 1;
    const filter: Record<string, unknown> = {
        domainId,
        docType: document.TYPE_CONTEST,
        docId: tid,
        uid,
        paperFinalizedAt: latest.paperFinalizedAt,
        startAt: latest.startAt,
        ...examJournalFloorFilter(latest),
        examDraftsClearing: { $exists: false },
        journal: {
            $not: {
                $elemMatch: {
                    status: { $in: [...EXAM_ATTEMPT_PENDING_STATUSES] },
                    manual: { $ne: true },
                },
            },
        },
        ...(used === 1
            ? { $or: [{ examAttemptsUsed: 1 }, { examAttemptsUsed: { $exists: false } }] }
            : { examAttemptsUsed: used }),
        ...(pass !== null ? { score: { $not: { $gte: pass } } } : {}),
    };
    const updated = await document.collStatus.findOneAndUpdate(
        filter,
        { $set: { ...$set, examDraftsClearing: true }, $unset, $inc: { rev: 1 } },
        { returnDocument: 'after' },
    );
    if (updated && isExamPaperStarted(updated) && !isExamPaperFinalized(updated)) {
        if (isExamPaperDrawEnabled(live)) assertFrozenExamPaperPids(live, updated);
        const ready = await clearPreviousExamDrafts(domainId, tid, uid, updated);
        logger.info(
            'Exam paper retake start domain=%s tid=%s uid=%d used=%d pidCount=%d cas=%s',
            domainId,
            String(tid),
            uid,
            used,
            Array.isArray(updated.examPaperPids) ? updated.examPaperPids.length : normalizeExamPaperPids(live.pids).length,
            'applied',
        );
        return ready;
    }
    const next = await contest.getStatus(domainId, tid, uid);
    if (isExamPaperStarted(next) && !isExamPaperFinalized(next)) {
        assertExamDraftsReady(next);
        if (isExamPaperDrawEnabled(live)) assertFrozenExamPaperPids(live, next);
        logger.info(
            'Exam paper retake start domain=%s tid=%s uid=%d used=%d pidCount=%d cas=%s',
            domainId,
            String(tid),
            uid,
            examAttemptsUsed(next),
            Array.isArray(next?.examPaperPids) ? next.examPaperPids.length : normalizeExamPaperPids(live.pids).length,
            're-read',
        );
        return next;
    }
    throw new ValidationError('contest', null, localizedErrorText`还不能再考`);
}

function localizedConfigValidation(field: string, detail: LocalizedErrorText) {
    return new ValidationError(field, null, detail);
}

function validatePaperRegionSubmission(
    pdoc: any,
    config: any,
    rawCode: string | undefined,
    context: { domainId: string; tid: ObjectId; uid: number; stage: string },
) {
    const effectiveKind = effectiveProblemKind(pdoc);
    if (!['program_fill', 'function'].includes(effectiveKind)) throw new ValidationError('problemKind');
    const kind = effectiveKind as 'program_fill' | 'function';
    try {
        validateStructuredCodeJudgeConfig(config, kind);
        validateCompiledStructuredConfig(effectiveKind, config);
        if (typeof rawCode !== 'string') throw new Error(`${kind}: region payload is required`);
        parseStructuredRegionSubmission(kind, config.template, rawCode);
    } catch (error: any) {
        logger.error(
            'Paper structured submission rejected stage=%s domain=%s tid=%s pid=%d kind=%s revision=%s uid=%d error=%o',
            context.stage,
            context.domainId,
            context.tid,
            pdoc.docId,
            kind,
            pdoc.structureRevision,
            context.uid,
            error,
        );
        const localizedDetail =
            error instanceof Error && error.message === `${kind}: region payload is required`
                ? localizedErrorText`${kind}: region payload is required`
                : getProblemConfigErrorText(error);
        if (localizedDetail) throw localizedConfigValidation('code', localizedDetail);
        throw localizeErrorParameter(new ValidationError('code', null, error.message), 2, 'The structured answer is invalid: {0}', error.message);
    }
    return { code: rawCode, lang: kind === 'program_fill' && config.mode === 'text' ? '_' : (config.template.lang as string) };
}

async function hideAssignUnlessPostContest(domainId: string, tdoc: any, user: any) {
    const tsdoc = await contest.getStatus(domainId, tdoc.docId, user._id);
    await decideContainerVisibility(domainId, tdoc, user);
    if (!await resolveCanUsePostContestPractice(tdoc, tsdoc, new Date(), { latch: false })) await hideAssignRestrictedContest(domainId, tdoc, user);
    return tsdoc;
}

function isExamPaperAdminPreview(user: { own(doc: any): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean }, tdoc: any) {
    return user.own(tdoc) || user.hasPerm(PERM.PERM_EDIT_CONTEST) || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

function parseStrictRouteTid(raw: unknown): ObjectId {
    if (raw instanceof ObjectId) return raw;
    if (typeof raw === 'string' && ObjectId.isValid(raw)) {
        const oid = new ObjectId(raw);
        if (oid.toHexString() === raw.toLowerCase()) return oid;
    }
    throw new ValidationError('tid');
}

export function resolveAuthoritativeRouteTid(
    handler: Pick<Handler, 'request' | 'args'>,
    fallbackTid?: ObjectId,
): ObjectId {
    const params = handler.request?.params;
    const hasRouteTid = Boolean(params && typeof params === 'object' && Object.hasOwn(params, 'tid') && params.tid !== undefined);
    const routeTid = hasRouteTid ? parseStrictRouteTid(params!.tid) : undefined;
    const authoritative = routeTid ?? fallbackTid;
    if (!authoritative) throw new ValidationError('tid');
    if (routeTid && fallbackTid && !fallbackTid.equals(routeTid)) {
        throw new ValidationError('tid');
    }
    const query = handler.request?.query;
    if (query && typeof query === 'object' && Object.hasOwn(query, 'tid') && query.tid !== undefined) {
        if (!parseStrictRouteTid(query.tid).equals(authoritative)) throw new ValidationError('tid');
    }
    const body = handler.request?.body;
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'tid') && (body as Record<string, unknown>).tid !== undefined) {
        if (!parseStrictRouteTid((body as Record<string, unknown>).tid).equals(authoritative)) throw new ValidationError('tid');
    }
    if (handler.args && typeof handler.args === 'object') {
        handler.args.tid = authoritative;
    }
    return authoritative;
}

function assertPaperProblemsReadable(handler: PaperBaseHandler) {
    if (handler.examPaperAdminPreview) return;
    if (contest.isNotStarted(handler.tdoc)) throw new ContestNotLiveError(handler.tid);
    if (!handler.tsdoc?.attend && !contest.isDone(handler.tdoc)) throw new ContestNotAttendedError(handler.tid);
}

function assertExamPaperDraftReadable(handler: PaperBaseHandler) {
    if (handler.examPaperAdminPreview) return;
    if (!isExamPaperStarted(handler.tsdoc)) {
        throw new ValidationError('contest', null, localizedErrorText`还没有开始答题`);
    }
}

function assertExamPaperStartedForWrite(handler: PaperBaseHandler) {
    assertExamPaperDraftReadable(handler);
    if (handler.examPaperAdminPreview) return;
    if (isExamPaperFinalized(handler.tsdoc)) {
        throw new ValidationError('contest', null, localizedErrorText`已经交卷`);
    }
}

/** Retakes reuse the same draft keys. Hold the participant lock through the status change and draft clear. */
export function withLegacyExamParticipant<T>(domainId: string, tid: ObjectId, uid: number, work: () => Promise<T>) {
    return withContestTeamReadBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, participantKey(uid), work));
}

function examStartIntent(status: ExamPaperStatusClock) {
    if (isExamPaperFinalized(status)) return 'retake';
    return isExamPaperStarted(status) ? 'resume' : 'start';
}

function bindLegacyExamUrls(workspace: SetWorkspace, status: ExamPaperStatusClock | null) {
    const attempt = legacyExamAttemptTag(status);
    const bind = (url: string | null) => url && `${url}${url.includes('?') ? '&' : '?'}examAttempt=${attempt ?? 'unstarted'}`;
    const { urls } = workspace;
    urls.start = bind(urls.start);
    if (!attempt || workspace.locked) return;
    urls.draftList = bind(urls.draftList);
    if (!workspace.action.canSubmit) return;
    for (const key of ['draftUpsert', 'lockKind', 'submitCode', 'finalize'] as const) urls[key] = bind(urls[key]);
}

class PaperBaseHandler extends Handler {
    tdoc: any;
    tid: ObjectId;
    tsdoc: any;
    examPaperAdminPreview = false;
    /** Browser GET of a client-required paper: locked workspace, no auto-attend, no problems. */
    clientOnlyView = false;
    officialTeam: contestTeam.ContestTeamDoc | null = null;

    protected allowsClientOnlyView(): boolean {
        return false;
    }

    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        this.clientOnlyView = false;
        const authoritativeDomainId = String(this.domain?._id);
        this.tid = tid;
        this.tdoc = await contest.get(authoritativeDomainId, tid);
        if (!this.tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        if (storedSetConfigOrNull(this.tdoc)) {
            const writing = this.request.method !== 'get';
            if (writing && !(this instanceof PaperSubmitCodeHandler)) {
                throw new ValidationError('round', null, localizedErrorText`请通过题目集作答页保存或结束本轮。`);
            }
            const access = await assertSetParticipation(this, this.tdoc, writing, this.allowsClientOnlyView());
            this.clientOnlyView = access.clientOnlyView;
            this.examPaperAdminPreview = canManageWorkspaceContainer(this.user, this.tdoc);
            this.tsdoc = access.status;
            if (contest.getParticipationMode(this.tdoc) === 'team' && !this.examPaperAdminPreview) {
                this.officialTeam = await contestTeam.getTeamByMember(authoritativeDomainId, tid, this.user._id);
                if (!this.officialTeam) throw new ValidationError('team');
            }
            return;
        }
        if (this.tdoc.rule !== 'exam') {
            throw new ContestNotFoundError(authoritativeDomainId, tid);
        }
        const activeCollaborator = await isActiveTeachCollaboratorForContestDoc(authoritativeDomainId, this.user._id, this.tdoc);
        if (activeCollaborator && this.request.method !== 'get') {
            throw new ValidationError('round', null, localizedErrorText`你是本场考试的协作者，不能以正式学生身份作答本场，请使用验题通道试跑。`);
        }
        const isAdminBypass = activeCollaborator || isExamPaperAdminPreview(this.user, this.tdoc);
        contest.requirePublishedForStudent(this.tdoc, isAdminBypass);
        this.tsdoc = await contest.getStatus(authoritativeDomainId, tid, this.user._id);
        await decideContainerVisibility(authoritativeDomainId, this.tdoc, this.user);
        if (!await resolveCanUsePostContestPractice(this.tdoc, this.tsdoc, new Date(), { latch: false })) {
            await hideAssignRestrictedContest(authoritativeDomainId, this.tdoc, this.user);
        }
        // ── Krypton: client-required gate ────────────────────────────
        // Paper mode's _prepare is its own (it doesn't extend
        // ContestDetailBaseHandler), so we apply the same gate here.
        this.examPaperAdminPreview = isAdminBypass;
        const hasAttendPerm = this.user.hasPerm(PERM.PERM_ATTEND_CONTEST);
        const vg = (global as any).Hydro?.model?.vigilguard;
        const sid = vg?.clientSessionKeyFromSession
            ? vg.clientSessionKeyFromSession((this as any).session)
            : (this as any).session?.sessionId || (this as any).session?._id || '';
        const hasClientSession =
            !isAdminBypass && sid && vg?.isValidClientSessionForContest
                ? await vg.isValidClientSessionForContest(sid, authoritativeDomainId, tid, this.user._id)
                : false;

        if (!isAdminBypass && !hasAttendPerm && !hasClientSession) {
            throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
        }

        if (!isAdminBypass) {
            if (vg?.effectiveContestAccess) {
                const result = await vg.effectiveContestAccess(authoritativeDomainId, this.tdoc, this.user._id, sid);
                if (!result.ok) {
                    // Paper UI surfaces the friendly /client-required-notice
                    // redirect through ContestClientRequiredError handling
                    // upstream; falling back to PERM_ATTEND_CONTEST is the
                    // simplest "deny" path here.
                    if (result.reason === 'scope_miss') {
                        throw new ContestNotFoundError(authoritativeDomainId, tid);
                    }
                    if (result.reason === 'client_only') {
                        if (contest.isDone(this.tdoc) || this.allowsClientOnlyView()) {
                            this.clientOnlyView = true;
                        } else {
                            throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
                        }
                    }
                }
            }
        }

        let tsdoc = this.tsdoc;
        if (!isAdminBypass && !contest.isDone(this.tdoc) && contest.isClientRequired(this.tdoc) && contest.isClientFinished(tsdoc)) {
            throw new ContestClientFinishedError();
        }
        await assertCourseExamWatchGate({ domainId: authoritativeDomainId, user: this.user, contest: this.tdoc });
        if (this.tdoc.rule === 'exam' && !isAdminBypass) {
            if (!this.clientOnlyView && !tsdoc?.attend) {
                try {
                    await contest.attend(authoritativeDomainId, tid, this.user._id, { subscribe: 1 });
                } catch (e) {
                    tsdoc = await contest.getStatus(authoritativeDomainId, tid, this.user._id);
                    if (!tsdoc?.attend) throw e;
                }
                tsdoc = await contest.getStatus(authoritativeDomainId, tid, this.user._id);
            }
            if (isExamPaperDrawEnabled(this.tdoc) && isExamPaperStarted(tsdoc)) {
                assertFrozenExamPaperPids(this.tdoc, tsdoc);
            }
        }
        this.tsdoc = tsdoc;
    }

    /** Resolve the contest's problem list to {pid, pdoc} map. */
    protected async getProblemDict(paperPids: number[]): Promise<Record<number, any>> {
        const authoritativeDomainId = String(this.domain?._id);
        const pdict: Record<number, any> = {};
        const configured = storedSetConfigOrNull(this.tdoc) !== null;
        const failOnMissingPaper = configured || (isExamPaperDrawEnabled(this.tdoc) && isExamPaperStarted(this.tsdoc));
        await Promise.all(
            paperPids.map(async (pid) => {
                const pdoc = await ProblemModel.get(authoritativeDomainId, pid, undefined, true);
                if (!pdoc) {
                    if (failOnMissingPaper) {
                        throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
                    }
                    return;
                }
                pdict[pid] = { ...pdoc, config: parsedProblemConfig(pdoc) };
            }),
        );
        return pdict;
    }

    private assertCurrentExamAttempt(latest: Awaited<ReturnType<typeof contest.getStatus>>, stage: string, expected?: unknown) {
        assertExamDraftsReady(latest);
        if (!this.examPaperAdminPreview && (!isSameExamAttempt(this.tsdoc, latest)
            || (expected !== undefined && expected !== legacyExamAttemptTag(latest)))) {
            logger.warn('Exam paper request rejected domain=%s tid=%s uid=%d stage=%s reason=attempt_changed',
                this.domain._id, this.tid, this.user._id, stage);
            throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
        }
    }

    protected readLegacyExamDrafts() {
        const domainId = this.domain._id;
        return withLegacyExamParticipant(domainId, this.tid, this.user._id, async () => {
            const latest = await contest.getStatus(domainId, this.tid, this.user._id);
            this.assertCurrentExamAttempt(latest, 'draft-read', this.request.query?.examAttempt);
            return PaperDraftModel.getDraftsForUser(domainId, this.tid, this.user._id, latest);
        });
    }

    protected useCurrentExamAttempt(current: Tdoc, latest: Awaited<ReturnType<typeof contest.getStatus>>, stage: string) {
        if (current.rule !== 'exam' || storedSetConfigOrNull(current)) throw new ValidationError('contest');
        if (!this.examPaperAdminPreview && !latest?.attend) throw new ContestNotAttendedError(this.tid);
        this.assertCurrentExamAttempt(latest, stage, this.request.query?.examAttempt);
        this.tdoc = current;
        this.tsdoc = latest;
        assertExamPaperStartedForWrite(this);
    }

    protected optionalControlVersion(): number | undefined {
        return parseControlVersion(this.request.body, this.request.query);
    }

    protected withOpenExamAttempt<T>(domainId: string, stage: string, write: (acceptedAt: Date) => Promise<T>) {
        return withLegacyExamParticipant(domainId, this.tid, this.user._id, async () => {
            const current = await contest.get(domainId, this.tid);
            if (!current) throw new NotFoundError(localizedErrorText`Contest`);
            const latest = await contest.getStatus(domainId, this.tid, this.user._id);
            this.useCurrentExamAttempt(current, latest, stage);
            const acceptedAt = new Date();
            if (!this.examPaperAdminPreview) {
                const formal = formalPaperDoc(current);
                const deadline = examPaperPersonalEnd(formal, latest);
                const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
                await examControl.assertParticipantCanWrite(domainId, this.tid, this.user._id, {
                    roundState: isExamPaperFinalized(latest) ? 'closed' : 'open',
                    closeReason: examPaperCloseReason(latest),
                    now: acceptedAt,
                    effectiveDeadline: deadline,
                    expectedControlVersion: this.optionalControlVersion(),
                });
            }
            if (!this.isInWindow(acceptedAt)) throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
            return write(acceptedAt);
        });
    }

    isInWindow(now = new Date()): boolean {
        const formal = formalPaperDoc(this.tdoc);
        if (formal.legacyDeadline) {
            const personalEnd = isExamPaperStarted(this.tsdoc) ? examPaperPersonalEnd(formal, this.tsdoc) : formal.endAt;
            if (personalEnd instanceof Date && now >= personalEnd) return false;
        }
        return isExamPaperInWindow(formal, this.tsdoc, now);
    }
}

type ExamModeSection = 'overview' | 'problems' | 'announcements' | 'discussion' | 'ranking' | 'print';

function tidOf(tdoc: any) {
    return String(tdoc?.docId || tdoc?._id || '');
}

function controlStatusUrl(
    handler: { url?: (name: string, args: { tid: ObjectId }) => string },
    prefix: 'paper' | 'homework' | 'contest',
    tid: ObjectId,
): string {
    try {
        const resolved = handler.url?.(`set_round_control_status_${prefix}`, { tid });
        if (typeof resolved === 'string' && resolved.includes('/round/control-status')) return resolved;
    } catch {
        // Test stubs may only map legacy route names.
    }
    return `/${prefix}/${tid.toHexString()}/round/control-status`;
}

async function readExamControlSafe(domainId: string, tid: ObjectId, uid: number) {
    const model = require('../model/exam-control') as Partial<typeof import('../model/exam-control')>;
    if (typeof model.getParticipantControl !== 'function') return null;
    return model.getParticipantControl(domainId, tid, uid);
}

function examModeContext(
    tdoc: any,
    section: ExamModeSection,
    contentTemplate: string,
    previewMode = false,
    teamContext: ContestTeamExamModeContext | null = null,
) {
    const tid = tidOf(tdoc);
    const usesPaperWorkspace = storedSetConfigOrNull(tdoc) !== null || tdoc?.rule === 'exam';
    const workspaceBase = usesPaperWorkspace ? `/paper/${tid}` : `/exam-mode/${tid}`;
    return {
        enabled: true,
        tid,
        section,
        contentTemplate,
        title: tdoc?.title || '',
        rule: tdoc?.rule || '',
        allowPrint: !!tdoc?.allowPrint,
        previewMode,
        // Surfaced so the exam top bar can render a "剩余时间" countdown
        // — see packages/ui-next/src/components/layout/exam-shell.tsx.
        beginAt: tdoc?.beginAt instanceof Date ? tdoc.beginAt.toISOString() : tdoc?.beginAt,
        endAt: tdoc?.endAt instanceof Date ? tdoc.endAt.toISOString() : tdoc?.endAt,
        urls: {
            overview: usesPaperWorkspace ? `/paper/${tid}` : `/exam-mode/${tid}`,
            problems: usesPaperWorkspace ? `/paper/${tid}?section=problems` : `/exam-mode/${tid}/problems`,
            announcements: usesPaperWorkspace ? `/paper/${tid}?section=notice` : `/exam-mode/${tid}/announcements`,
            discussion: `/exam-mode/${tid}/discussion`,
            ranking: usesPaperWorkspace ? `/paper/${tid}?section=ranking` : `/exam-mode/${tid}/ranking`,
            print: `/exam-mode/${tid}/print`,
            problem: `/exam-mode/${tid}/problem/__PID__`,
            submit: `/exam-mode/${tid}/problem/__PID__/submit`,
            records: `/exam-mode/${tid}/record`,
            record: `/exam-mode/${tid}/record/__RID__`,
            workspaceProblem: `${workspaceBase}?section=problems&q=__PID__`,
            workspaceRecords: `${workspaceBase}?section=records`,
            discussionDetail: `/exam-mode/${tid}/discussion/__DID__`,
            discussionCreate: `/exam-mode/${tid}/discussion/create`,
            ...(teamContext ? { teamCodeSnapshots: `/exam-mode/${tid}/team-code` } : {}),
        },
        ...(teamContext || {}),
    };
}

async function resolveExamModeTeamContext(
    handler: Handler | ConnectionHandler,
    domainId: string,
    tdoc: any,
    isAdminBypass: boolean,
): Promise<ContestTeamExamModeContext | null> {
    if (contest.getParticipationMode(tdoc) !== 'team' || !contest.usesAcmScoring(tdoc)) return null;
    const team = await contestTeam.getTeamByMember(domainId, tdoc.docId, handler.user._id);
    return contestTeam.buildExamModeTeamContext(team, handler.user._id, isAdminBypass);
}

async function resolveExamModeStudent(handler: Handler, domainId: string) {
    const rec = await studentDirectory().findStudentByUserId(domainId, handler.user._id);
    return rec ? { studentId: rec.studentId, realName: rec.realName } : null;
}

async function decorateExamMode(
    handler: Handler,
    tdoc: any,
    section: ExamModeSection,
    contentTemplate: string,
    previewMode = false,
    teamContext: ContestTeamExamModeContext | null = null,
    examControl?: StudentExamControlProjection | null,
) {
    handler.response.template = 'exam_contest.html';
    handler.response.body ||= {};
    const currentDomainId = String(handler.domain?._id);
    const activeCollaborator = await isActiveTeachCollaboratorForContestDoc(currentDomainId, handler.user._id, tdoc);
    const isAdminBypass =
        activeCollaborator ||
        handler.user.own(tdoc, true) ||
        handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
        handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    let tsdoc: any = null;
    if (tdoc?.rule === 'exam') {
        tsdoc = await contest.getStatus(currentDomainId, tdoc.docId, handler.user._id);
        const listProjection = section === 'problems' || section === 'announcements' ? handler.response.body.tdoc : null;
        tdoc = projectStudentExamPaperTdoc(listProjection ?? tdoc, tsdoc, isAdminBypass);
        handler.response.body.tdoc = tdoc;
    } else {
        handler.response.body.tdoc ||= tdoc;
    }
    let resolvedExamControl = examControl;
    if (resolvedExamControl === undefined && !previewMode && !isAdminBypass && tdoc?.docId instanceof ObjectId) {
        if (tsdoc === null && tdoc.setConfig === undefined) {
            tsdoc = await contest.getStatus(currentDomainId, tdoc.docId, handler.user._id);
        }
        resolvedExamControl = await loadControlProjection({
            tdoc,
            uid: handler.user._id,
            tsdoc,
            isTeamMember: teamContext?.teamRole === 'member',
            statusUrl: controlStatusUrl(handler, 'paper', tdoc.docId),
        });
    }
    handler.response.body.previewMode ||= previewMode;
    handler.response.body.currentUserId ||= handler.user?._id;
    const ctx: any = examModeContext(tdoc, section, contentTemplate, previewMode, teamContext);
    if (resolvedExamControl) {
        ctx.examControl = resolvedExamControl;
        if (resolvedExamControl.effectiveDeadlineAt) ctx.endAt = resolvedExamControl.effectiveDeadlineAt;
    }
    ctx.student = await resolveExamModeStudent(handler, tdoc.domainId);
    const exclusive = tdoc?.exclusive === true;
    ctx.exclusive = exclusive;
    ctx.switchContests = exclusive
        ? []
        : await loadExamSwitchContests(handler, String(tdoc?.domainId || handler.domain?._id || ''), String(ctx.tid || ''));
    handler.response.body.examMode = ctx;
}

async function loadExamSwitchContests(handler: Handler, domainId: string, currentTid: string) {
    if (!domainId) return [];
    const isAdmin = handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST);
    const now = new Date();
    const query = isAdmin ? {} : { beginAt: { $lte: now }, endAt: { $gt: now } };
    const tdocs = await contest.getMulti(domainId, query as any).limit(isAdmin ? 12 : 20).toArray();
    const rows: { id: string; title: string }[] = [];
    for (const item of tdocs) {
        const id = String(item?.docId || '');
        if (!id || id === currentTid) continue;
        if (!isAdmin && item?.hidden === true) continue;
        const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : '比赛';
        rows.push({ id, title });
        if (rows.length >= 8) break;
    }
    return rows;
}

async function ensureExamModeAccess(handler: Handler | ConnectionHandler, domainId: string, tid: ObjectId, tdoc: any) {
    const vg = (global as any).Hydro?.model?.vigilguard;
    const sessionKey = vg?.clientSessionKeyFromSession
        ? vg.clientSessionKeyFromSession((handler as any).session)
        : (handler as any).session?.sessionId || (handler as any).session?._id || '';
    const activeCollaborator = await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, tdoc);
    const requestMethod = (handler as { request?: { method?: string } }).request?.method;
    if (activeCollaborator && requestMethod && requestMethod !== 'get') {
        throw new ValidationError('round', null, localizedErrorText`你是本场考试的协作者，不能以正式学生身份作答本场，请使用验题通道试跑。`);
    }
    const isAdminBypass =
        activeCollaborator ||
        handler.user.own(tdoc, true) ||
        handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
        handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    let previewMode = false;
    if (isAdminBypass && vg?.currentClientSession) {
        const sess = await vg.currentClientSession(sessionKey);
        previewMode = !sess || !sess.contestId?.equals?.(tdoc.docId);
    }
    let tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    await decideContainerVisibility(domainId, tdoc, handler.user);
    const postContestPracticeEligible = await resolveCanUsePostContestPractice(tdoc, tsdoc, new Date(), { latch: false });
    if (!postContestPracticeEligible) await hideAssignRestrictedContest(domainId, tdoc, handler.user);
    if (!isAdminBypass && vg?.effectiveContestAccess) {
        const result = await vg.effectiveContestAccess(domainId, tdoc, handler.user._id, sessionKey);
        if (!result.ok) {
            if (result.reason === 'scope_miss' && !postContestPracticeEligible) {
                throw new ContestNotFoundError(domainId, tid);
            }
            if (result.reason !== 'scope_miss') throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
        }
    }

    const teamContext = await resolveExamModeTeamContext(handler, domainId, tdoc, isAdminBypass);

    if (!isAdminBypass && contest.isClientRequired(tdoc) && contest.isClientFinished(tsdoc)) {
        throw new ContestClientFinishedError();
    }
    await assertCourseExamWatchGate({ domainId, user: handler.user, contest: tdoc });
    if (!isAdminBypass && tdoc.rule === 'exam') {
        if (!tsdoc?.attend) {
            try {
                await contest.attend(domainId, tid, handler.user._id, { subscribe: 1 });
            } catch (e) {
                tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
                if (!tsdoc?.attend) throw e;
            }
            tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
        }
        if (isExamPaperDrawEnabled(tdoc) && isExamPaperStarted(tsdoc)) {
            assertFrozenExamPaperPids(tdoc, tsdoc);
        }
    } else if (!isAdminBypass && contest.isOngoing(tdoc, tsdoc)) {
        if (!tsdoc?.attend) {
            await contest.attend(domainId, tid, handler.user._id, { subscribe: 1 });
            tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
        }
        if (tsdoc?.attend && !tsdoc.startAt) {
            const control = await readExamControlSafe(domainId, tid, handler.user._id);
            if (!control?.paused && !control?.networkWait?.waiting) {
                const { startAt } = await startLegacyClock(domainId, tdoc, handler.user._id, contest.setStatus);
                tsdoc.startAt = startAt;
            }
        }
    }
    return { previewMode, tsdoc, isAdminBypass, teamContext };
}

async function redirectEndedProgrammingWorkspaceBeforeClientAccess(handler: Handler, domainId: string, tdoc: any, tid: ObjectId): Promise<boolean> {
    const activeCollaborator = await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, tdoc);
    const requestMethod = (handler as { request?: { method?: string } }).request?.method;
    if (activeCollaborator && requestMethod && requestMethod !== 'get') {
        throw new ValidationError('round', null, localizedErrorText`你是本场考试的协作者，不能以正式学生身份作答本场，请使用验题通道试跑。`);
    }
    const isAdminBypass =
        activeCollaborator ||
        handler.user.own(tdoc, true) ||
        handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) ||
        handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (isAdminBypass || !isPostContestPracticeRule(tdoc?.rule) || !(tdoc?.endAt instanceof Date) || new Date() < tdoc.endAt) {
        return false;
    }
    const tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    return redirectEndedProgrammingWorkspace(handler, tdoc, tsdoc, tid, false);
}

// ─── Cell + grading helpers ──────────────────────────────────────────────

/** Compute correctness for a single objective question. */
function gradeObjective(answerSpec: any, studentAnswer: any): 'correct' | 'wrong' | 'partial' {
    return gradeObjectiveAnswer(answerSpec, studentAnswer).outcome;
}

async function gradeObjectiveDraft(
    domainId: string,
    tid: ObjectId,
    uid: number,
    pid: number,
    pdoc: any,
    attempt: ExamPaperStatusClock,
    kindFilter?: string,
): Promise<Record<string, 'correct' | 'wrong' | 'partial'>> {
    const draft = await PaperDraftModel.getDraft(domainId, tid, pid, uid, attempt);
    if (!draft) return {};
    const config = parsedProblemConfig(pdoc);
    const answers = config?.answers || {};
    const kinds = questionKindMap(answers);
    const results: Record<string, 'correct' | 'wrong' | 'partial'> = {};
    for (const [key, kind] of Object.entries(kinds)) {
        if (kindFilter && kind !== kindFilter) continue;
        // 主观题（Rev.12）不做即时判分——由比赛「阅卷」人工给分。
        if (kind === 'subjective') continue;
        const studentAnswer = draft.answers?.[key];
        results[key] = gradeObjective(answers[key], studentAnswer);
    }
    if (Object.keys(results).length > 0) {
        await PaperDraftModel.setJudgeResults(domainId, tid, pid, uid, results);
    }
    return results;
}

async function boundClientSessionForDoc(
    handler: { session?: { sessionId?: string; _id?: string } },
    docId: ObjectId,
): Promise<boolean> {
    const vg = (global as any).Hydro?.model?.vigilguard;
    if (!vg?.currentClientSession) return false;
    const sessionKey = vg.clientSessionKeyFromSession
        ? vg.clientSessionKeyFromSession(handler.session)
        : handler.session?.sessionId || handler.session?._id || '';
    const sess = await vg.currentClientSession(sessionKey);
    return !!sess?.contestId?.equals?.(docId);
}

async function boundPaperClientSession(handler: { tdoc: { docId: ObjectId }; session?: { sessionId?: string; _id?: string } }): Promise<boolean> {
    return boundClientSessionForDoc(handler, handler.tdoc.docId);
}

function paperDraftFacts(rows: Array<{
    pid: number;
    answers?: DraftFacts['answers'];
    submittedAnswers?: DraftFacts['submittedAnswers'];
    code?: string | null;
    judgeResult?: DraftFacts['judgeResult'];
    lockedKinds?: readonly string[];
}>): { drafts: Map<number, DraftFacts>; lockedKinds: string[] } {
    const drafts = new Map<number, DraftFacts>();
    const lockedKinds: string[] = [];
    const seen = new Set<string>();
    for (const draft of rows) {
        for (const kind of draft.lockedKinds || []) {
            if (seen.has(kind)) continue;
            seen.add(kind);
            lockedKinds.push(kind);
        }
        drafts.set(draft.pid, {
            answers: draft.answers ?? null,
            submittedAnswers: draft.submittedAnswers ?? null,
            code: typeof draft.code === 'string' ? draft.code : null,
            judgeResult: draft.judgeResult ?? null,
        });
    }
    return { drafts, lockedKinds };
}

function workspaceStudentName(row: { realName?: string; studentId?: string } | null, uname: string | undefined): SetWorkspace['student'] {
    const realName = row?.realName?.trim() || '';
    const studentId = row?.studentId ? String(row.studentId) : null;
    return { name: realName || uname || '', studentId };
}

/** Q27: Record idempotent first entry only when a genuine student enters waiting/prep/workspace page. */
export function shouldRecordGenuineExamEntry(input: {
    uid: number;
    isStaffOrCollaborator: boolean;
    clientOnlyView: boolean;
    invitationRequired: boolean;
    postContestViewClosed: boolean;
    published?: boolean;
    alreadyStartedOrHasRound: boolean;
    formalEndAt: Date | null;
    now: Date;
}): boolean {
    if (!Number.isSafeInteger(input.uid) || input.uid <= 1) return false;
    if (input.isStaffOrCollaborator || input.clientOnlyView || input.invitationRequired || input.postContestViewClosed) {
        return false;
    }
    if (input.published === false) return false;
    if (input.alreadyStartedOrHasRound) return true;
    return input.formalEndAt instanceof Date
        && !Number.isNaN(input.formalEndAt.getTime())
        && input.now.getTime() < input.formalEndAt.getTime();
}

async function recordGenuineExamEntry(domainId: string, tid: ObjectId, uid: number, now: Date): Promise<void> {
    const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
    await examControl.recordExamParticipantEntry(domainId, tid, uid, now);
}

class PaperLayoutHandler extends PaperBaseHandler {
    examLoad?: ReturnType<typeof logExamWorkspace>;

    after() {
        this.examLoad = logExamWorkspace(this, 'paper');
    }

    protected allowsClientOnlyView(): boolean {
        return this.request.method === 'get';
    }

    private async renderWorkspace(tdoc: Tdoc, workspace: SetWorkspaceWithControl, pdict: Record<number, Record<string, unknown>>, edition: WorkspaceEdition) {
        this.response.template = 'exam_paper.html';
        const obscured = workspace.examControl?.obscurePaper === true;
        this.response.body = setWorkspaceResponse(tdoc, {
            workspace,
            workspaceProblems: workspace.locked === null && !obscured ? await projectAndAbsolutizeStudentPdict(this, pdict, this.tid, false, edition) : {},
            langRange: workspaceCodeLangRange(),
        });
    }

    async get() {
        if (storedSetConfigOrNull(this.tdoc)) return this.getConfigured();
        const domainId = this.domain._id;
        if (isExamDraftsClearing(this.tsdoc)) {
            // Wait for an active clear. Only POST /start may resume one that failed.
            const latest = await withLegacyExamParticipant(domainId, this.tid, this.user._id,
                () => contest.getStatus(domainId, this.tid, this.user._id));
            if (!latest?.attend) throw new ContestNotAttendedError(this.tid);
            this.tsdoc = latest;
        }
        const now = new Date();
        const formal = formalPaperDoc(this.tdoc);
        const legacyFormalClosed = Boolean(formal.legacyDeadline && formal.endAt instanceof Date && now >= formal.endAt);
        const canRetakeLegacy = !this.examPaperAdminPreview && !legacyFormalClosed && canRetakeExamPaper(formal, this.tsdoc, now);
        const examControl = !this.examPaperAdminPreview && !this.clientOnlyView
            ? await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                now,
                tsdoc: this.tsdoc ?? null,
                invitationRequired: !!this.tdoc._code && !this.tsdoc?.attend,
                canRetakeLegacy,
                statusUrl: controlStatusUrl(this, 'paper', this.tid),
            })
            : null;
        const obscuredByControl = examControl?.obscurePaper === true;
        const paperStarted = isExamPaperStarted(this.tsdoc);
        const paperFinalized = isExamPaperFinalized(this.tsdoc);
        const canViewPaper = !obscuredByControl && !isExamDraftsClearing(this.tsdoc) && (!this.clientOnlyView || contest.isDone(this.tdoc))
            && (paperStarted || this.examPaperAdminPreview);
        const visible = canViewPaper ? examPaperPidsOrThrow(this.tdoc, this.tsdoc, this.examPaperAdminPreview) : [];
        const edition = await workspaceEdition(this.tdoc, this.user._id, this.examPaperAdminPreview ? null : this.tsdoc, null, visible);
        const { pids: paperPids, views } = edition;
        const pdict = await this.getProblemDict(paperPids);
        const rows = paperPids.flatMap((pid) => pdict[pid] ? [workspaceProblemInput(pid, pdict[pid], views)] : []);
        const workspaceProblemRows = await scoreWorkspaceProblems(ProblemModel, this.domain._id, this.tdoc, rows);
        const mode: SetWorkspace['mode'] = await boundPaperClientSession(this)
            ? 'client'
            : this.examPaperAdminPreview ? 'preview' : 'browser';
        const teachType = teachTypeOfContestRule(this.tdoc.rule);
        const canManage = canManageWorkspaceContainer(this.user, this.tdoc);
        const submitByKind = this.tdoc.allowSubmitByKind === true;
        const showRanking = (await contest.canShowScoreboardForUser.call(this, this.tdoc, true));
        const canClarify = this.tsdoc?.attend === 1 && contest.isOngoing(this.tdoc);
        const afterDeadline = await resolveContestAfterDeadline(domainId, this.tid, now, this.tdoc, {
            latch: !this.examPaperAdminPreview,
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        const practice = getPostContestPracticeState(this.tdoc, this.tsdoc, now, {
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt,
        });
        const studentHasActiveRound = contest.isDone(this.tdoc, this.tsdoc) && !this.examPaperAdminPreview
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        const postContestViewClosed = contest.isDone(this.tdoc, this.tsdoc)
            && !allowsPostContestView(this.tdoc)
            && !this.examPaperAdminPreview
            && !studentHasActiveRound;
        const draftFacts = paperDraftFacts(canViewPaper ? await this.readLegacyExamDrafts() : []);
        const messages = workspaceMessages(await contest.getMultiClarification(domainId, this.tid, this.user._id),
            this.user._id, this.tdoc.rule, workspaceProblemRows);
        const studentRow = await resolveExamModeStudent(this, domainId);
        const legacyFormalEnd = formal.endAt instanceof Date && !Number.isNaN(formal.endAt.getTime()) ? formal.endAt : null;
        if (shouldRecordGenuineExamEntry({
            uid: this.user._id,
            isStaffOrCollaborator: this.examPaperAdminPreview,
            clientOnlyView: this.clientOnlyView,
            invitationRequired: !!this.tdoc._code && !this.tsdoc?.attend,
            postContestViewClosed,
            alreadyStartedOrHasRound: paperStarted,
            formalEndAt: legacyFormalEnd,
            now,
        })) {
            await recordGenuineExamEntry(domainId, this.tid, this.user._id, now);
        }
        const recalculating = formal.statusRecalcToken !== undefined;
        const workspace = buildSetWorkspace({
            kind: 'paper',
            tdoc: formal,
            tsdoc: this.tsdoc ?? null,
            now,
            mode,
            problems: workspaceProblemRows,
            drafts: draftFacts.drafts,
            journal: workspaceJournal(this.tdoc, this.tsdoc),
            paperFacts: {
                score: recalculating ? null : examAttemptScore(this.tsdoc),
                passed: recalculating ? null : isExamAttemptPassed(this.tdoc, this.tsdoc),
                judging: paperFinalized && (recalculating || isExamAttemptJudgePending(this.tsdoc)),
                passScore: readExamPassScore(this.tdoc),
                attemptLimit: readExamAttemptLimit(this.tdoc),
                attemptsUsed: examAttemptsUsed(this.tsdoc),
                canRetake: canRetakeLegacy && !examControl?.paused && !examControl?.networkWait.waiting,
                submitByKind,
                lockedKinds: draftFacts.lockedKinds,
            },
            canAttend: false,
            canUnrank: false,
            canShowScoreboard: showRanking,
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt,
            postContestPracticeOpen: practice.open,
            postContestViewClosed,
            virtualAvailable: false,
            canClarify,
            team: null,
            announcements: messages.announcements,
            clarifications: messages.clarifications,
            student: workspaceStudentName(studentRow, this.user.uname),
            urls: buildWorkspaceUrls(this.url.bind(this), {
                mode,
                kind: 'paper',
                tid: this.tdoc.docId,
                uid: this.user._id,
                overview: 'paper_layout',
                canManage,
                teachType,
                showScoreboard: showRanking,
                canClarify,
                allowPrint: !!this.tdoc.allowPrint,
                canAttend: false,
                practiceOpen: practice.open,
                virtualAvailable: false,
                teamAcm: false,
                submitByKind,
            }),
        });
        if (!this.examPaperAdminPreview) bindLegacyExamUrls(workspace, this.tsdoc);
        workspace.urls.practice = await setPracticeLink(this, this.tdoc, mode === 'browser');
        const workspaceWithControl = withExamControl(workspace, examControl);
        await this.renderWorkspace({ ...formal, endAt: examPaperPersonalEnd(formal, this.tsdoc) }, workspaceWithControl, obscuredByControl ? {} : pdict, edition);
    }

    async getConfigured() {
        const domainId = this.domain._id;
        const config = storedSetConfigOrNull(this.tdoc);
        if (!config) throw new ValidationError('setConfig');
        const now = new Date();
        const mode: SetWorkspace['mode'] = this.examPaperAdminPreview ? 'preview'
            : await boundPaperClientSession(this) ? 'client' : 'browser';
        const afterDeadline = await resolveContestAfterDeadline(domainId, this.tid, now, this.tdoc, {
            latch: mode !== 'preview',
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        const studentHasActiveRound = mode !== 'preview' && !this.clientOnlyView && now >= this.tdoc.endAt
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        const postContestViewClosed = mode !== 'preview'
            && (this.clientOnlyView || (now >= this.tdoc.endAt && !allowsPostContestView(this.tdoc) && !studentHasActiveRound));
        const invitationRequired = mode !== 'preview' && !!this.tdoc._code && !this.tsdoc?.attend;
        const isTeamMember = Boolean(this.officialTeam && this.officialTeam.captainUid !== this.user._id);
        const statusPrefix = mode === 'client' ? 'paper' : config.purpose === 'homework' ? 'homework' : config.purpose === 'contest' ? 'contest' : 'paper';
        const statusUrl = controlStatusUrl(this, statusPrefix, this.tid);
        const official = mode === 'preview' || postContestViewClosed ? null
            : await loadSetStudentState(this.tdoc, this.user._id, this.officialTeam?.teamId, now, {
                afterDeadline,
                statusUrl,
                invitationRequired,
                isTeamMember,
            });
        const examControl = mode === 'preview' || this.clientOnlyView
            ? null
            : official?.examControl ?? await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                now,
                teamId: this.officialTeam?.teamId,
                invitationRequired,
                isTeamMember,
                statusUrl,
            });
        const pids: number[] = mode === 'preview' ? this.tdoc.pids : (examControl?.obscurePaper ? [] : official?.pids ?? []);
        const edition = await workspaceEdition(this.tdoc, this.user._id, this.tsdoc, official?.round, pids);
        const pdict = await this.getProblemDict(pids);
        const rows = pids.map((pid) => workspaceProblemInput(pid, pdict[pid], edition.views));
        const problems = await scoreWorkspaceProblems(ProblemModel, domainId, this.tdoc, rows);
        const kind = config.purpose === 'exam' ? 'paper' : config.purpose;
        const canManage = canManageWorkspaceContainer(this.user, this.tdoc);
        const isActiveCollaborator = !this.examPaperAdminPreview
            && await isActiveTeachCollaboratorForContestDoc(domainId, this.user._id, this.tdoc);
        const configuredFormalEnd = this.tdoc.endAt instanceof Date && !Number.isNaN(this.tdoc.endAt.getTime())
            ? formalSetEnd(config.settings.late, this.tdoc.endAt)
            : null;
        if (shouldRecordGenuineExamEntry({
            uid: this.user._id,
            isStaffOrCollaborator: this.examPaperAdminPreview || isActiveCollaborator,
            clientOnlyView: this.clientOnlyView,
            invitationRequired,
            postContestViewClosed,
            published: config.publication === 'published',
            alreadyStartedOrHasRound: official?.round != null,
            formalEndAt: configuredFormalEnd,
            now,
        })) {
            await recordGenuineExamEntry(domainId, this.tid, this.user._id, now);
        }
        const showRanking = (await contest.canShowScoreboardForUser.call(this, this.tdoc, true));
        const canClarify = this.tsdoc?.attend === 1 && contest.isOngoing(this.tdoc);
        const messages = workspaceMessages(await contest.getMultiClarification(domainId, this.tid, this.user._id),
            this.user._id, this.tdoc.rule, problems);
        const practiceEligible = config.purpose === 'contest'
            && mode === 'browser'
            && official?.round != null
            && (!official.permissions || (official.permissions.afterEnd && official.permissions.problems === 'answer'))
            && getPostContestPracticeState(this.tdoc, this.tsdoc, now, {
                afterDeadlineOpen: afterDeadline.open,
                afterDeadlineAt,
            }).eligible;
        const workspace = buildSetWorkspace({
            kind, tdoc: this.tdoc, tsdoc: this.tsdoc, now, mode, problems,
            ...setWorkspaceState(official), paperFacts: null,
            canAttend: invitationRequired, invitationRequired, canUnrank: false, canShowScoreboard: showRanking,
            postContestPracticeOpen: practiceEligible,
            postContestViewClosed,
            virtualAvailable: false, canClarify,
            team: workspaceTeamOf(this.officialTeam, this.user._id),
            announcements: messages.announcements, clarifications: messages.clarifications,
            student: workspaceStudentName(await resolveExamModeStudent(this, domainId), this.user.uname),
            urls: buildWorkspaceUrls(this.url.bind(this), {
                mode, kind, tid: this.tid, uid: this.user._id, overview: 'paper_layout', canManage,
                teachType: teachTypeOfContestRule(this.tdoc.rule), showScoreboard: showRanking, canClarify,
                allowPrint: !!this.tdoc.allowPrint, canAttend: invitationRequired, practiceOpen: practiceEligible, virtualAvailable: false,
                teamAcm: this.officialTeam !== null, submitByKind: false, useRoundRoutes: true,
            }),
        });
        if (config.purpose !== 'contest') workspace.urls.practice = await setPracticeLink(this, this.tdoc, mode === 'browser');
        const workspaceWithControl = withExamControl(workspace, examControl);
        await this.renderWorkspace(this.tdoc, workspaceWithControl, examControl?.obscurePaper ? {} : pdict, edition);
    }
}

class PaperDraftListHandler extends PaperBaseHandler {
    async get() {
        if (storedSetConfigOrNull(this.tdoc)) {
            throw new ValidationError('round', null, localizedErrorText`请通过题目集作答页读取正式答案。`);
        }
        assertPaperProblemsReadable(this);
        assertExamPaperDraftReadable(this);
        if (!this.examPaperAdminPreview) {
            const examControl = await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                tsdoc: this.tsdoc ?? null,
                statusUrl: controlStatusUrl(this, 'paper', this.tid),
            });
            if (examControl?.obscurePaper) {
                const { ExamControlActionError } = require('../model/exam-control') as typeof import('../model/exam-control');
                throw new ExamControlActionError(examControl.blockReason ?? 'exam_control_network_wait');
            }
        }
        const drafts = await this.readLegacyExamDrafts();
        const pdict = await this.getProblemDict(examPaperPidsOrThrow(this.tdoc, this.tsdoc, this.examPaperAdminPreview));
        const staleness: Record<string, boolean> = {};
        for (const draft of drafts) {
            const pdoc = pdict[draft.pid];
            if (!pdoc) continue;
            const currentFp = problemFingerprint(pdoc.config); // getProblemDict 已解析
            staleness[draft.pid] = currentFp !== draft.problemFingerprint;
        }

        const showVerdict = this.examPaperAdminPreview || examShowsVerdict(this.tdoc);
        this.response.body = {
            drafts: showVerdict ? drafts : drafts.map((draft) => {
                if (draft.judgeResult == null) return draft;
                const { judgeResult: _judgeResult, ...rest } = draft;
                return rest;
            }),
            staleness,
        };
    }
}

// ─── PATCH /api/contests/:tid/paper/draft/:pid ────────────────────────────

class PaperDraftUpsertHandler extends PaperBaseHandler {
    @param('pid', Types.UnsignedInt)
    @param('answers', Types.Content, true)
    @param('code', Types.Content, true)
    @param('lang', Types.Name, true)
    async post({ domainId }: { domainId: string }, pid: number, answersJson?: string, code?: string, lang?: string) {
        assertExamPaperStartedForWrite(this);
        if (!this.isInWindow()) throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
        assertPidInExamPaper(this.tdoc, this.tsdoc, pid);
        // rawConfig=true + 自行解析：与 getProblemDict/finalize 的指纹口径
        // 一致（默认投影拿到的是 parseConfig 净化摘要，不含 answers，
        // 指纹永远对不上 —— 既有 bug，PLAN P3.2 一并修复）。
        const pdoc = await ProblemModel.get(this.tdoc.domainId, pid, undefined, true);
        if (!pdoc) throw new NotFoundError(localizedErrorText`Problem`);

        let parsedAnswers: Record<string, string | string[]> | undefined;
        if (answersJson) {
            try {
                parsedAnswers = JSON.parse(answersJson);
            } catch (e: any) {
                throw localizeErrorParameter(
                    new ValidationError('answers', null, e.message),
                    2,
                    'The answer data could not be parsed: {0}',
                    e.message,
                );
            }
            if (typeof parsedAnswers !== 'object' || parsedAnswers === null) {
                throw new ValidationError('answers', null, localizedErrorText`answers must be an object`);
            }
        }

        const config = parsedProblemConfig(pdoc);
        if (['program_fill', 'function'].includes(config?.type)) {
            const validated = validatePaperRegionSubmission(pdoc, config, code, {
                domainId,
                tid: this.tid,
                uid: this.user._id,
                stage: 'draft-save',
            });
            code = validated.code;
            lang = validated.lang;
        }
        const fp = problemFingerprint(config);
        const draft = await this.withOpenExamAttempt(domainId, 'draft-save', async (acceptedAt) => {
            assertPidInExamPaper(this.tdoc, this.tsdoc, pid);
            return PaperDraftModel.upsertDraft(domainId, this.tid, pid, this.user._id, {
                answers: parsedAnswers, code, lang, problemFingerprint: fp,
            }, acceptedAt, this.tsdoc);
        });
        this.response.body = { draft, fingerprintChanged: draft.problemFingerprint !== fp };
    }
}

// ─── POST /api/contests/:tid/paper/lock-kind ──────────────────────────────

class PaperLockKindHandler extends PaperBaseHandler {
    @param('kind', Types.Name)
    async post({ domainId }: { domainId: string }, kind: string) {
        if (!['single', 'multi', 'blank', 'fill_program', 'subjective'].includes(kind)) {
            throw new ValidationError('kind');
        }
        return this.withOpenExamAttempt(domainId, 'lock-kind', () => this.lockKind(domainId, kind));
    }

    private async lockKind(domainId: string, kind: string) {
        if (!this.tdoc.allowSubmitByKind) {
            throw new ValidationError(
                'allowSubmitByKind',
                null,
                localizedErrorText`This contest does not allow per-kind submission. Use finalize to submit.`,
            );
        }
        const paperPids = examPaperPidsOrThrow(this.tdoc, this.tsdoc);
        const pdict = await this.getProblemDict(paperPids);
        await PaperDraftModel.lockKindForUser(domainId, this.tid, this.user._id, kind as any, this.tsdoc);

        // Immediate grading for that kind across all objective problems.
        const aggregateResults: Record<string, Record<string, 'correct' | 'wrong' | 'partial'>> = {};
        const drawEnabled = isExamPaperDrawEnabled(this.tdoc);
        for (const pid of paperPids) {
            const pdoc = pdict[pid];
            if (!pdoc) {
                if (drawEnabled) {
                    throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
                }
                continue;
            }
            const cfg = pdoc.config; // getProblemDict 已解析
            if (cfg?.type !== 'objective') continue;
            const results = await gradeObjectiveDraft(domainId, this.tid, this.user._id, pid, pdoc, this.tsdoc, kind);
            if (Object.keys(results).length > 0) aggregateResults[pid] = results;
        }
        await OplogModel.log(this, 'paper.lock_kind', { tid: this.tid, kind });
        const showVerdict = this.examPaperAdminPreview || examShowsVerdict(this.tdoc);
        this.response.body = { kind, locked: true, judgeResults: showVerdict ? aggregateResults : {} };
    }
}

// ─── POST /api/contests/:tid/paper/submit-code/:pid ───────────────────────

class PaperSubmitCodeHandler extends PaperBaseHandler {
    @param('pid', Types.UnsignedInt)
    async post({ domainId }: { domainId: string }, pid: number) {
        if (storedSetConfigOrNull(this.tdoc)) return this.submitConfigured();
        return this.withOpenExamAttempt(domainId, 'immediate-submit', () => this.submitLegacy(domainId, pid));
    }

    private async submitLegacy(domainId: string, pid: number) {
        assertPidInExamPaper(this.tdoc, this.tsdoc, pid);
        const pdoc = await ProblemModel.get(this.tdoc.domainId, pid, undefined, true);
        if (!pdoc) throw new NotFoundError(localizedErrorText`Problem`);
        const config = parsedProblemConfig(pdoc);
        const type = config?.type || 'default';
        if (!['default', 'program_fill', 'function'].includes(type)) {
            throw new ValidationError('type', null, localizedErrorText`Only default and structured-code problems support immediate submit`);
        }

        const draft = await PaperDraftModel.getDraft(domainId, this.tid, pid, this.user._id, this.tsdoc);
        if (!draft || !draft.code) {
            throw new ValidationError('draft', null, localizedErrorText`No code saved yet — call save first`);
        }
        const validated = ['program_fill', 'function'].includes(type)
            ? validatePaperRegionSubmission(pdoc, config, draft.code, {
                  domainId,
                  tid: this.tid,
                  uid: this.user._id,
                  stage: 'immediate-submit',
              })
            : null;
        const lang = validated?.lang || draft.lang || config?.langs?.[0] || 'cpp';
        const finalCode = validated?.code || draft.code;

        const expectedControlVersion = this.optionalControlVersion();
        const rid = await record.add(domainId, pid, this.user._id, lang, finalCode, true, {
            contest: this.tid,
            type: 'judge',
            ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
        });
        this.response.body = { rid };
        await OplogModel.log(this, 'paper.submit_code', { tid: this.tid, pid, rid });
    }

    async submitConfigured() {
        const domainId = this.domain._id;
        const pid = Number(this.request.params.pid);
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new ValidationError('pid');
        const body: unknown = this.request.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body');
        const values = body as Record<string, unknown>;
        if (Object.keys(values).some((key) => !['roundId', 'code', 'lang', 'autoSaveId', 'operationId', 'expectedControlVersion'].includes(key))
            || typeof values.roundId !== 'string' || !/^[0-9a-f]{24}$/i.test(values.roundId)
            || typeof values.code !== 'string' || typeof values.lang !== 'string'
            || values.code.length > (system.get('limit.codelength') || 128 * 1024)) throw new ValidationError('code');
        const expectedControlVersion = this.optionalControlVersion();
        const roundId = new ObjectId(values.roundId);
        const submittedCode = values.code;
        const submittedLang = values.lang;
        const automatic = values.autoSaveId !== undefined;
        if (automatic && values.operationId !== undefined) throw new ValidationError('operationId');
        const idField = automatic ? 'autoSaveId' : 'operationId';
        const id = values[idField];
        if (id !== undefined && (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
            throw new ValidationError(idField);
        }
        const operation = typeof id === 'string' ? { id,
            hash: createHash('sha256').update(JSON.stringify([values.roundId, pid, submittedLang, submittedCode])).digest('hex') } : null;
        return withContestTeamReadBoundary(domainId, this.tid, async () => {
            const live = await contest.get(domainId, this.tid);
            const access = await assertSetParticipation(this, live, true);
            if (automatic && !readStoredSetConfig(live).settings.experience?.autoSaveBeforeEnd) throw new ValidationError('autoSaveId');
            const team = contest.getParticipationMode(live) === 'team'
                ? await contestTeam.getTeamByMember(domainId, this.tid, this.user._id) : null;
            if (contest.getParticipationMode(live) === 'team' && !team) throw new ValidationError('team');
            return withSetParticipantBoundary(domainId, this.tid, participantKey(this.user._id, team?.teamId), async () => {
                if (operation) {
                    const [prior] = await record.getMulti(domainId, {
                        contest: this.tid, uid: this.user._id, setRoundId: roundId,
                        $or: [{ 'setCodeOperation.id': operation.id }, { setAutoSaveId: operation.id }],
                    }, { projection: { _id: 1, status: 1, setCodeOperation: 1, setAutoSaveHash: 1 } }).limit(1).toArray();
                    if (prior) {
                        if ((prior.setCodeOperation?.hash ?? prior.setAutoSaveHash) !== operation.hash) {
                            throw new ValidationError(idField, null, localizedErrorText`该请求编号已用于不同内容，请使用新的请求编号。`);
                        }
                        // A worker removes the task before reporting progress. Never enqueue a second copy during that gap.
                        const started = prior.status > STATUS.STATUS_WAITING;
                        if (!started && !await task.coll.findOne({ domainId, rid: prior._id }, { projection: { _id: 1 } })) {
                            logger.error('Code submission queue unconfirmed domain=%s tid=%s round=%s uid=%d pid=%d rid=%s',
                                domainId, this.tid, roundId, this.user._id, pid, prior._id);
                            throw new ValidationError(idField, null, localizedErrorText`暂时无法确认代码是否进入评测队列，请稍后重试或联系管理员。`);
                        }
                        logger.info('Code submission reused domain=%s tid=%s round=%s uid=%d pid=%d rid=%s',
                            domainId, this.tid, roundId, this.user._id, pid, prior._id);
                        this.response.body = { rid: prior._id };
                        return;
                    }
                }
                const round = await readParticipantRound(domainId, this.tid, this.user._id, team?.teamId);
                if (!round || !round._id.equals(roundId) || !round.paperPids.includes(pid)) {
                    throw new ValidationError('roundId', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
                }
                if (round.state !== 'open') {
                    const liveConfig = readStoredSetConfig(live);
                    const now = new Date();
                    if (resolveRoundCloseReason(round.closeReason) === 'admin_force_hand_in') {
                        const { ExamControlActionError } = require('../model/exam-control') as typeof import('../model/exam-control');
                        throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                    }
                    if (!isActiveSupplementRound(round, liveConfig.settings, live.endAt, now)) {
                        throw new ValidationError('roundId', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
                    }
                    if (!round.supplementPids!.includes(pid)) {
                        const { ExamControlActionError } = require('../model/exam-control') as typeof import('../model/exam-control');
                        throw new ExamControlActionError('exam_control_original_problem_locked');
                    }
                }
                const pdoc = await ProblemModel.get(domainId, pid, undefined, true);
                if (!pdoc) throw new ValidationError('pid');
                const config = parsedProblemConfig(pdoc);
                if (!setProblemFact({ ...pdoc, config }).judged) throw new ValidationError('code');
                const structured = config.type === 'program_fill' || config.type === 'function';
                const validated = structured ? validatePaperRegionSubmission(pdoc, config, submittedCode,
                    { domainId, tid: this.tid, uid: this.user._id, stage: 'formal-submit' }) : null;
                const lang = validated?.lang ?? submittedLang;
                const language = setting.langs[lang];
                if (!language || language.disabled) throw new ValidationError('lang');
                const allows = (range: string[]) => range.some((name) => name === lang || lang.startsWith(`${name}.`) || language.validAs?.[name]);
                if ((config.langs?.length && !allows(config.langs)) || (live.langs?.length && !allows(live.langs))
                    || (this.domain.langs && !allows(this.domain.langs.split(',').map((name) => name.trim()).filter(Boolean)))) {
                    throw new ValidationError('lang');
                }
                const receipt = operation && (automatic ? { setAutoSave: operation } : { setCodeOperation: operation });
                const rid = await record.add(domainId, pid, this.user._id, lang, validated?.code ?? submittedCode, true, {
                    contest: this.tid,
                    type: 'judge',
                    vigilSessionKey: access.sessionKey,
                    ...receipt,
                    ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
                });
                this.response.body = { rid };
                await OplogModel.log(this, 'paper.submit_code', { tid: this.tid, pid, rid, roundId, automatic });
            });
        });
    }
}

// ─── POST /paper/:tid/start ───────────────────────────────────────────────

class PaperStartHandler extends PaperBaseHandler {
    private assertStartTarget(latest: LegacyExamStatus) {
        const expected = this.request.query?.examAttempt;
        const requested = this.request.body?.startIntent;
        const intent = examStartIntent(latest);
        // Older pages have no tag. Their request can still only perform the action observed before taking the lock.
        const unchanged = intent === examStartIntent(this.tsdoc) && (intent === 'start' || matchesExamAttemptIdentity(this.tsdoc, latest));
        const tagMatches = expected === undefined ? requested === undefined || intent === 'start'
            : expected === (legacyExamAttemptTag(latest) ?? 'unstarted');
        if (!unchanged || !tagMatches || (requested !== undefined && requested !== intent)) {
            logger.warn('Exam paper request rejected domain=%s tid=%s uid=%d stage=start reason=attempt_changed intent=%s',
                this.domain._id, this.tid, this.user._id, intent);
            throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
        }
        return intent;
    }

    async post() {
        const domainId = String(this.domain?._id);
        if (this.examPaperAdminPreview) {
            throw new ValidationError('contest', null, localizedErrorText`预览考试不能开始答题`);
        }
        if (!this.tsdoc?.attend) {
            throw new ContestNotAttendedError(this.tid);
        }
        const { tsdoc, formal, intent } = await withLegacyExamParticipant(domainId, this.tid, this.user._id, async () => {
            const current = await contest.get(domainId, this.tid);
            if (!current) throw new NotFoundError(localizedErrorText`Contest`);
            if (current.rule !== 'exam' || storedSetConfigOrNull(current)) throw new ValidationError('contest');
            let latest = await contest.getStatus(domainId, this.tid, this.user._id);
            if (!latest?.attend) throw new ContestNotAttendedError(this.tid);
            const startIntent = this.assertStartTarget(latest);
            const formalDoc = formalPaperDoc(current);
            const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
            await examControl.assertParticipantCanOpenRound(domainId, this.tid, this.user._id, {
                expectedControlVersion: this.optionalControlVersion(),
                resumingExistingOpenRound: startIntent === 'resume',
            });
            if (isExamDraftsClearing(latest)) {
                if (isExamPaperDrawEnabled(current)) assertFrozenExamPaperPids(current, latest);
                latest = await clearPreviousExamDrafts(domainId, this.tid, this.user._id, latest);
            } else if (isExamPaperFinalized(latest)) {
                latest = await writeExamPaperRetakeStart(domainId, this.tid, this.user._id, formalDoc, latest);
            } else if (!isExamPaperStarted(latest)) {
                assertExamPaperCanStart(formalDoc, latest);
                latest = await writeExamPaperStart(domainId, this.tid, this.user._id, formalDoc);
            }
            return { tsdoc: latest, formal: formalDoc, intent: startIntent };
        });
        this.tdoc = formal;
        this.tsdoc = tsdoc;
        await OplogModel.log(this, 'paper.start', { tid: this.tid, startAt: tsdoc.startAt, intent });
        this.response.body = {
            started: true,
            startAt: tsdoc.startAt,
            endAt: examPaperPersonalEnd(formal, tsdoc),
        };
    }
}

// ─── POST /api/contests/:tid/paper/finalize ───────────────────────────────

type LegacyExamStatus = ExamPaperStatusClock & Pick<ContestStat, 'examJournalAfter' | 'examAttemptsUsed' | 'examDraftsClearing'>
    & { attend?: number };

export async function finalizePaperForUser(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: {
        tdoc?: Tdoc;
        meta?: Record<string, unknown>;
        requestedAt?: Date;
        expectedAttempt?: LegacyExamStatus | null;
        markClientFinished?: () => Promise<void>;
        closeReason?: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'>;
        source?: string;
        expectedControlVersion?: number;
    } = {},
): Promise<ObjectId[]> {
    const requestedAt = options.requestedAt ?? new Date();
    const tdoc = options.tdoc || (await contest.get(domainId, tid));
    if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
    const effectiveCloseReason: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'> =
        options.closeReason ?? (options.meta?.proctorForced === true ? 'admin_force_hand_in' : 'student_hand_in');
    if (tdoc.setConfig !== undefined) {
        const { finalizeFormalSetForUser } = require('../lib/course-exam-set') as typeof import('../lib/course-exam-set');
        await finalizeFormalSetForUser(
            domainId,
            tid,
            uid,
            effectiveCloseReason === 'admin_force_hand_in' || options.meta?.proctorForced === true,
            requestedAt,
            options.markClientFinished,
            {
                closeReason: effectiveCloseReason,
                expectedControlVersion: options.expectedControlVersion,
            },
        );
        return [];
    }
    if (tdoc.rule !== 'exam') return [];
    const expected = options.expectedAttempt === undefined ? await contest.getStatus(domainId, tid, uid) : options.expectedAttempt;
    return withLegacyExamParticipant(domainId, tid, uid, async () => {
        const [current, existing] = await Promise.all([contest.get(domainId, tid), contest.getStatus(domainId, tid, uid)]);
        if (current.rule !== 'exam' || current.setConfig !== undefined) throw new ValidationError('contest');
        assertExamDraftsReady(existing);
        if ((options.meta?.proctorForced === true || options.markClientFinished) && expected?.startAt == null && existing?.startAt == null) {
            await options.markClientFinished?.();
            logger.info('Exam finalization skipped domain=%s tid=%s uid=%d reason=unstarted', domainId, tid, uid);
            return [];
        }
        const startedAt = asExamPaperDate(existing?.startAt);
        if (!expected?.attend || !existing?.attend || !startedAt || startedAt > requestedAt || !isSameExamAttempt(expected, existing)) {
            logger.warn('Exam paper request rejected domain=%s tid=%s uid=%d stage=finalize reason=attempt_changed', domainId, tid, uid);
            throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
        }
        const formal = formalPaperDoc(current);
        const deadline = examPaperPersonalEnd(formal, existing);
        if (effectiveCloseReason === 'student_hand_in' && requestedAt.getTime() < deadline.getTime()) {
            const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
            await examControl.assertParticipantCanWrite(domainId, tid, uid, {
                roundState: isExamPaperFinalized(existing) ? 'closed' : 'open',
                closeReason: examPaperCloseReason(existing),
                now: requestedAt,
                effectiveDeadline: deadline,
                expectedControlVersion: options.expectedControlVersion,
            });
        }
        const finalCloseReason: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'> =
            effectiveCloseReason === 'student_hand_in' && requestedAt.getTime() >= deadline.getTime()
                ? 'timeout'
                : effectiveCloseReason;
        const rids = await finalizeLegacyExam(domainId, tid, uid, current, existing, options.meta, finalCloseReason);
        await options.markClientFinished?.();
        return rids;
    });
}

async function finalizeLegacyExam(
    domainId: string,
    tid: ObjectId,
    uid: number,
    tdoc: Tdoc,
    existing: LegacyExamStatus,
    meta?: unknown,
    closeReason: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'> = 'student_hand_in',
): Promise<ObjectId[]> {
    if (existing?.paperFinalizedAt instanceof Date && !Number.isNaN(existing.paperFinalizedAt.getTime())) {
        return [];
    }

    const drafts = await PaperDraftModel.getDraftsForUser(domainId, tid, uid, existing);
    const pdict: Record<number, any> = {};
    const paperPids = examPaperPidsOrThrow(tdoc, existing);
    const drawEnabled = isExamPaperDrawEnabled(tdoc);
    await Promise.all(
        paperPids.map(async (pid) => {
            const pdoc = await ProblemModel.get(tdoc.domainId, pid, undefined, true);
            if (!pdoc) {
                if (drawEnabled) {
                    throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
                }
                return;
            }
            pdict[pid] = pdoc;
        }),
    );
    const rids: ObjectId[] = [];
    const manualRids = new Set<string>();
    for (const draft of drafts) {
        const recordMeta = { ...(meta ? { meta } : {}), legacyDraftAcceptedAt: draft.contentAcceptedAt ?? draft.updatedAt };
        const pdoc = pdict[draft.pid];
        if (!pdoc) continue;
        const config = parsedProblemConfig(pdoc);
        const type = config?.type || 'default';

        if (type === 'objective') {
            const isSubjective = effectiveProblemKind(pdoc) === 'subjective';
            if (!isSubjective) await gradeObjectiveDraft(domainId, tid, uid, draft.pid, pdoc, existing);
            const rawSubjectiveAnswer = draft.answers?.main;
            if (isSubjective && rawSubjectiveAnswer !== undefined && typeof rawSubjectiveAnswer !== 'string') {
                throw new ValidationError('answer', null, localizedErrorText`主观题答案必须是文本`);
            }
            const code = isSubjective ? (rawSubjectiveAnswer as string | undefined) || '' : yaml.dump(draft.answers || {});
            const rid = await record.add(domainId, draft.pid, uid, '_', code, true, {
                contest: tid,
                type: isSubjective ? 'manual' : 'judge',
                ...recordMeta,
            } as any);
            if (isSubjective) {
                manualRids.add(String(rid));
                await markManualPending({ domainId, tid, pid: draft.pid, uid, rid });
            }
            rids.push(rid);
        } else if (['program_fill', 'function'].includes(type)) {
            const validated = validatePaperRegionSubmission(pdoc, config, draft.code, {
                domainId,
                tid,
                uid,
                stage: 'finalize',
            });
            const rid = await record.add(domainId, draft.pid, uid, validated.lang, validated.code, true, {
                contest: tid,
                type: 'judge',
                ...recordMeta,
            } as any);
            rids.push(rid);
        } else if (type === 'default') {
            if (!draft.code) continue;
            const lang = draft.lang || config?.langs?.[0] || 'cpp';
            const rid = await record.add(domainId, draft.pid, uid, lang, draft.code, true, { contest: tid, type: 'judge', ...recordMeta } as any);
            rids.push(rid);
        } else if (type === 'submit_answer') {
            const codeBody = draft.code || '';
            const rid = await record.add(domainId, draft.pid, uid, '_', codeBody, true, { contest: tid, type: 'judge', ...recordMeta } as any);
            rids.push(rid);
        }
    }

    for (const rid of rids) {
        if (manualRids.has(String(rid))) continue;
        const rdoc = await record.get(domainId, rid);
        if (!rdoc) throw new ValidationError('record');
        if (rdoc.uid !== uid) throw new ValidationError('record');
        if (!Number.isSafeInteger(rdoc.pid) || rdoc.pid <= 0) throw new ValidationError('pid');
        if (!(rdoc.contest instanceof ObjectId) || !rdoc.contest.equals(tid)) throw new ValidationError('contest');
        await contest.updateStatus(domainId, tid, uid, rid, rdoc.pid, rdoc);
    }
    const paperFinalizedAt = new Date();
    const examAttemptsUsedNext = examAttemptsUsed(existing) + 1;
    const written = await document.collStatus.findOneAndUpdate(
        {
            domainId,
            docType: document.TYPE_CONTEST,
            docId: tid,
            uid,
            attend: existing.attend,
            startAt: existing.startAt,
            ...examJournalFloorFilter(existing),
            examAttemptsUsed: existing.examAttemptsUsed ?? { $exists: false },
            examDraftsClearing: { $exists: false },
            paperFinalizedAt: { $exists: false },
        },
        { $set: { paperFinalizedAt, examAttemptsUsed: examAttemptsUsedNext, closeReason } },
        { returnDocument: 'after' },
    );
    if (!written || !isExamPaperFinalized(written) || written.examAttemptsUsed !== examAttemptsUsedNext) {
        logger.warn('Exam finalization conflict domain=%s tid=%s uid=%d used=%d rids=%d', domainId, tid, uid, examAttemptsUsed(existing), rids.length);
        throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
    }
    logger.info(
        'Paper finalized domain=%s tid=%s uid=%d rids=%d used=%d paperFinalizedAt=%s result=success',
        domainId,
        String(tid),
        uid,
        rids.length,
        examAttemptsUsed(written),
        paperFinalizedAt.toISOString(),
    );
    return rids;
}

class PaperFinalizeHandler extends PaperBaseHandler {
    async post({ domainId }: { domainId: string }) {
        if (this.examPaperAdminPreview) {
            throw new ValidationError('contest', null, localizedErrorText`预览考试不能交卷`);
        }
        const rids = await withLegacyExamParticipant(domainId, this.tid, this.user._id, async () => {
            const current = await contest.get(domainId, this.tid);
            if (!current) throw new NotFoundError(localizedErrorText`Contest`);
            const latest = await contest.getStatus(domainId, this.tid, this.user._id);
            this.useCurrentExamAttempt(current, latest, 'finalize');
            const formal = formalPaperDoc(current);
            if (isExamPaperWindowClosed(formal, latest, new Date())) {
                throw new ValidationError('contest', null, localizedErrorText`Contest finalize window has closed`);
            }
            return finalizePaperForUser(domainId, this.tid, this.user._id, {
                tdoc: formal,
                expectedAttempt: latest,
                closeReason: 'student_hand_in',
                source: 'paper_student_finalize',
                expectedControlVersion: this.optionalControlVersion(),
            });
        });
        const closedVigilSession = await this.closeVigilClientSession(domainId);
        await OplogModel.log(this, 'paper.finalize', { tid: this.tid, count: rids.length });
        this.response.body = { rids, count: rids.length, closedVigilSession };
    }

    private async closeVigilClientSession(domainId: string): Promise<boolean> {
        const vg = (global as any).Hydro?.model?.vigilguard;
        if (!vg?.currentClientSession) return false;
        const sid = vg.clientSessionKeyFromSession
            ? vg.clientSessionKeyFromSession((this as any).session)
            : (this as any).session?.sessionId || (this as any).session?._id || '';
        const sess = await vg.currentClientSession(sid);
        if (!sess) return false;
        if (sess.domainId !== domainId || sess.uid !== this.user._id || !sess.contestId?.equals?.(this.tid)) {
            return false;
        }
        try {
            await closeSessionOnVigil(this.tid.toString(), sess.vigilSessionId, 'submitted');
            await vg.deleteClientSessionByVigilSessionId?.(sess.vigilSessionId);
            await OplogModel.log(this, 'vigil.session_close_requested', {
                tid: this.tid,
                sessionId: sess.vigilSessionId,
                closeReason: 'submitted',
            });
            return true;
        } catch (e: any) {
            await OplogModel.log(this, 'vigil.session_close_failed', {
                tid: this.tid,
                sessionId: sess.vigilSessionId,
                error: e?.message || String(e),
            });
            return false;
        }
    }
}

// ─── GET /exam-mode — home (eligible exams card grid) ────────────────────

class ExamModeHomeHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    /**
     * /exam-mode fallback (DESIGN §10.1 + Q7=c):
     *   - Admins (PRIV_EDIT_SYSTEM / PERM_EDIT_CONTEST): see a list of
     *     vigilEnabled contests they can preview the workspace for.
     *   - Other users: see a short explainer + bind / claim entrances.
     *
     * The "normal" Qt Client flow never lands here — Vigil's
     * `/vigil-launch` redirects straight to `/exam-mode/:tid`.
     */
    async get(_args: { domainId?: string }) {
        const authoritativeDomainId = String(this.domain?._id);
        const isAdmin = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);

        let contests: any[] = [];
        if (isAdmin) {
            const cursor = contest
                .getMulti(authoritativeDomainId, { vigilEnabled: true } as any)
                .sort({ beginAt: -1 })
                .limit(50);
            const tdocs = await cursor.toArray();
            const now = Date.now();
            contests = tdocs.map((t: any) => ({
                _id: t._id,
                docId: t.docId,
                title: t.title,
                rule: t.rule,
                entryMode: t.entryMode || 'open',
                beginAt: t.beginAt,
                endAt: t.endAt,
                approvalMode: t.approvalMode,
                lockdownMode: !!t.lockdownMode,
                networkLockdownMode: !!t.networkLockdownMode,
                pids: t.pids || [],
                inWindow:
                    t.beginAt instanceof Date &&
                    t.endAt instanceof Date &&
                    !Number.isNaN(t.beginAt.getTime()) &&
                    !Number.isNaN(t.endAt.getTime()) &&
                    t.beginAt.getTime() <= now &&
                    now <= t.endAt.getTime(),
            }));
        }

        this.response.template = 'exam_mode_home.html';
        const student = await resolveExamModeStudent(this, authoritativeDomainId);
        this.response.body = {
            // legacy field for the existing ui-next `/exam-mode` page; tracks
            // the renamed "contests" view (all rules) — old name retained
            // for backward-compat with template references.
            exams: contests,
            contests,
            isAdmin,
            user: {
                name: this.user.uname,
                ...(student || {}),
            },
        };
    }
}

async function examWorkspaceProblemStatuses(
    handler: Handler,
    domainId: string,
    tdoc: any,
    tsdoc: { journal?: unknown } | null | undefined,
    teamContext: ContestTeamExamModeContext | null,
): Promise<Record<string, { rid: string; status: number }> | undefined> {
    if (!tsdoc || !examShowsVerdict(tdoc) || !(await contest.canShowSelfRecordForUser.call(handler, tdoc, true))) return undefined;
    const problemIds = (Array.isArray(tdoc.pids) ? tdoc.pids : []).filter((pid: unknown) => Number.isSafeInteger(pid) && Number(pid) > 0);
    if (!problemIds.length) return {};
    let journal = tsdoc.journal;
    if (contest.getParticipationMode(tdoc) === 'team' && teamContext?.teamId) {
        const teamStatus = await contestTeamStatus.get(domainId, tdoc.docId, new ObjectId(teamContext.teamId));
        journal = teamStatus?.journal;
    }
    const byPid = buildLatestContestProblemStatusByPid(Array.isArray(journal) ? journal : [], problemIds);
    const statuses: Record<string, { rid: string; status: number }> = {};
    for (const [pid, snapshot] of Object.entries(byPid)) {
        statuses[pid] = { rid: String(snapshot.rid), status: snapshot.status };
    }
    return statuses;
}

function contestPublicFilePrefix(
    url: (name: string, args: { tid: ObjectId; type?: string; filename?: string }) => string,
    tid: ObjectId,
): string {
    const sample = url('contest_file_download', { tid, type: 'public', filename: 'x' });
    const marker = '/file/public/';
    const at = sample.lastIndexOf(marker);
    if (at >= 0) return sample.slice(0, at + marker.length);
    return `${url('contest_detail', { tid })}/file/public/`;
}

function rewriteContestDescriptionFiles(content: string, prefix: string): string {
    return content.replace(/\(file:\/\//g, `(${prefix}`).replace(/="file:\/\//g, `="${prefix}`);
}

function homeworkStatementsOpen(
    tdoc: any,
    tsdoc: { attend?: number; startAt?: Date | null } | null,
    manager: boolean,
    studentHasActiveRound = false,
): boolean {
    if (contest.isNotStarted(tdoc)) return manager;
    if (!tsdoc?.attend && !contest.isDone(tdoc)) return manager;
    if (contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !manager && !studentHasActiveRound) return false;
    const hours = tdoc.duration;
    const timed = typeof hours === 'number' && Number.isFinite(hours) && hours > 0;
    if (timed && !contest.isDone(tdoc, tsdoc) && !(tsdoc?.startAt instanceof Date)) return false;
    return true;
}

async function renderBoundHomeworkExamMode(handler: Handler, domainId: string, tid: ObjectId, tdoc: any) {
    const now = new Date();
    const tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    const isAdminBypass = handler.user.own(tdoc)
        || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST)
        || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (!isAdminBypass && contest.isClientRequired(tdoc) && contest.isClientFinished(tsdoc) && !contest.isDone(tdoc)) {
        throw new ContestClientFinishedError();
    }
    const manager = canManageWorkspaceContainer(handler.user, tdoc);
    const studentHasActiveRound = contest.isDone(tdoc, tsdoc) && !manager && !isAdminBypass
        ? await hasActiveExtendedRound(tdoc, handler.user._id, now)
        : false;
    const examControl = !manager && !isAdminBypass
        ? await loadControlProjection({
            tdoc,
            uid: handler.user._id,
            now,
            tsdoc: tsdoc ?? null,
            invitationRequired: !!tdoc._code && !tsdoc?.attend,
            statusUrl: controlStatusUrl(handler, 'paper', tid),
        })
        : null;
    const obscuredByControl = examControl?.obscurePaper === true;
    const open = !obscuredByControl && homeworkStatementsOpen(tdoc, tsdoc, manager, studentHasActiveRound);
    const pids = (Array.isArray(tdoc.pids) ? tdoc.pids : []).filter((pid: unknown): pid is number => (
        typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    ));
    const pdict: Record<number, any> = {};
    if (open) {
        // A client can check in before the homework opens. Bind its first visible paper here.
        if (pids.length && !manager && !isAdminBypass && tsdoc?.attend === 1
            && !examControl?.paused && !examControl?.networkWait.waiting
            && !await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, tdoc)) {
            await openLegacyPaperOnEntry(domainId, tdoc, tsdoc, handler.user._id, contest);
        }
        await Promise.all(pids.map(async (pid) => {
            const pdoc = await ProblemModel.get(domainId, pid, undefined, true);
            if (!pdoc) return;
            pdoc.config = parsedProblemConfig(pdoc);
            pdict[pid] = pdoc;
        }));
    }
    const edition = await workspaceEdition(tdoc, handler.user._id, manager ? null : tsdoc, null, open ? pids : []);
    const projected = open ? await projectAndAbsolutizeStudentPdict(handler, pdict, tdoc.docId, false, edition) : {};
    const rows = edition.pids.filter((pid) => pdict[pid]).map((pid) => workspaceProblemInput(pid, pdict[pid], edition.views));
    const problems = await scoreWorkspaceProblems(ProblemModel, domainId, tdoc, rows);
    const showRanking = (await contest.canShowScoreboardForUser.call(handler, tdoc, true));
    const postContestViewClosed = contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !manager && !studentHasActiveRound;
    const activeCollaborator = !isAdminBypass && !manager
        && await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, tdoc);
    const homeworkFormalEnd = formalPaperDoc(tdoc).endAt instanceof Date && !Number.isNaN(formalPaperDoc(tdoc).endAt.getTime())
        ? formalPaperDoc(tdoc).endAt
        : null;
    if (shouldRecordGenuineExamEntry({
        uid: handler.user._id,
        isStaffOrCollaborator: isAdminBypass || manager || activeCollaborator,
        clientOnlyView: false,
        invitationRequired: !!tdoc._code && !tsdoc?.attend,
        postContestViewClosed,
        alreadyStartedOrHasRound: tsdoc?.startAt instanceof Date,
        formalEndAt: homeworkFormalEnd,
        now,
    })) {
        await recordGenuineExamEntry(domainId, tid, handler.user._id, now);
    }
    const content = typeof tdoc.content === 'string' ? tdoc.content : '';
    const workspace = buildSetWorkspace({
        kind: 'homework',
        tdoc: { ...tdoc, content },
        tsdoc: tsdoc ?? null,
        now,
        mode: 'client',
        problems,
        drafts: new Map(),
        journal: workspaceJournal(tdoc, tsdoc),
        paperFacts: null,
        canAttend: false,
        canUnrank: false,
        canShowScoreboard: showRanking,
        postContestPracticeOpen: false,
        postContestViewClosed,
        virtualAvailable: false,
        canClarify: false,
        team: null,
        announcements: [],
        clarifications: [],
        student: workspaceStudentName(await resolveExamModeStudent(handler, domainId), handler.user.uname),
        urls: buildWorkspaceUrls(handler.url.bind(handler), {
            mode: 'client',
            kind: 'homework',
            tid: tdoc.docId,
            uid: handler.user._id,
            overview: 'exam_mode_entry',
            canManage: manager,
            teachType: teachTypeOfContestRule(tdoc.rule),
            showScoreboard: showRanking,
            canClarify: false,
            allowPrint: !!tdoc.allowPrint,
            canAttend: false,
            practiceOpen: false,
            virtualAvailable: false,
            teamAcm: false,
            submitByKind: false,
            useRoundRoutes: storedSetConfigOrNull(tdoc) !== null,
        }),
    });
    const workspaceWithControl = withExamControl(workspace, examControl);
    const statementsOpen = workspaceWithControl.locked === null && !obscuredByControl;
    const visiblePdict = statementsOpen ? projected : {};
    handler.response.body = {
        tdoc,
        pdict: visiblePdict,
        workspace: workspaceWithControl,
        workspaceProblems: visiblePdict,
        langRange: workspaceCodeLangRange(),
        previewMode: false,
        currentUserId: handler.user._id,
        page_name: 'homework_workspace',
    };
    await decorateExamMode(handler, tdoc, 'overview', 'contest_workspace.html', false, null, examControl);
    handler.response.template = 'set_workspace.html';
}

interface ExamLoadGate {
    isValidClientSessionForContest(key: string, domainId: string, contestId: ObjectId, uid: number): Promise<boolean>;
}

class ExamModeEntryHandler extends Handler {
    examLoad?: ReturnType<typeof logExamWorkspace>;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    after() {
        this.examLoad = logExamWorkspace(this, 'entry');
    }

    /** Same bound workspace URL. Timing reports never load a paper or start a round. */
    @param('tid', Types.ObjectId)
    async post(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const sid: unknown = this.session?.sessionId;
        if (!this.request.json || this.request.querystring || typeof sid !== 'string' || !sid
            || this.session.examContestId !== tid.toHexString()) throw new ValidationError('timing');
        const timing = readExamLoad(this.request.body, sid);
        if (!timing) throw new ValidationError('timing');
        const guard = (global.Hydro.model as { vigilguard?: ExamLoadGate }).vigilguard;
        if (!guard || !await guard.isValidClientSessionForContest(sid, this.domain._id, tid, this.user._id)) {
            throw new ContestNotFoundError(this.domain._id, tid);
        }
        logger.info('exam-load trace=%s page=%d stage=browser phase=%s navigation=%s release=%s assetErrors=%d ms=%s',
            timing.trace, timing.page, timing.phase, timing.navigation, timing.release, timing.assetErrors, JSON.stringify(timing.ms));
        this.response.body = { ok: true };
    }

    /**
     * Client workspace entry. Contest-style pages stay under
     * `/exam-mode/:tid/...` so the Qt client never falls back to the normal
     * OJ sidebar. Exam-rule paper answering keeps the existing paper workflow,
     * which already renders without the OJ sidebar.
     */
    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        const tdoc = await contest.get(authoritativeDomainId, tid);
        if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        await decideContainerVisibility(authoritativeDomainId, tdoc, this.user);
        if (storedSetConfigOrNull(tdoc)) {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        const boundClient = await boundClientSessionForDoc(this, tdoc.docId);
        if (tdoc.rule === 'homework') {
            if (!boundClient) {
                this.response.redirect = this.url('homework_detail', { tid });
                return;
            }
            await renderBoundHomeworkExamMode(this, authoritativeDomainId, tid, tdoc);
            return;
        }
        if (!boundClient && await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, tdoc, tid)) return;
        const { previewMode, tsdoc, isAdminBypass, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, tdoc);
        if (tdoc.rule === 'exam') {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        if (!boundClient && await redirectEndedProgrammingWorkspace(this, tdoc, tsdoc, tid, isAdminBypass)) return;

        // Before the start time, or while pre-start paused / network-wait obscured,
        // students must not receive problem ids/titles/statements in the bootstrap JSON.
        const now = new Date();
        const examControl = !isAdminBypass && !previewMode
            ? await loadControlProjection({
                tdoc,
                uid: this.user._id,
                now,
                tsdoc: tsdoc ?? null,
                invitationRequired: !!tdoc._code && !tsdoc?.attend,
                isTeamMember: teamContext?.teamRole === 'member',
                statusUrl: controlStatusUrl(this, 'paper', tid),
            })
            : null;
        const obscuredByControl = examControl?.obscurePaper === true;
        const hideProblemsBeforeStart = (contest.isNotStarted(tdoc) && !isAdminBypass) || obscuredByControl;
        const workspaceTdoc = hideProblemsBeforeStart ? { ...tdoc, pids: [], allowPrint: false } : tdoc;

        // Resolve problem dict so the workspace can render the problem list inline.
        const pdict: Record<number, any> = {};
        if (!hideProblemsBeforeStart) {
            await Promise.all(
                ((tdoc.pids as number[]) || []).map(async (pid) => {
                    const pdoc = await ProblemModel.get(authoritativeDomainId, pid, undefined, true);
                    if (!pdoc) return;
                    pdoc.config = parsedProblemConfig(pdoc);
                    pdict[pid] = pdoc;
                }),
            );
        }

        const edition = await workspaceEdition(tdoc, this.user._id, previewMode ? null : tsdoc, null, hideProblemsBeforeStart ? [] : tdoc.pids);
        const projectedPdict = await projectAndAbsolutizeStudentPdict(this, pdict, tdoc.docId, false, edition);
        const mode: SetWorkspace['mode'] = previewMode ? 'preview' : 'client';
        const teachType = teachTypeOfContestRule(tdoc.rule);
        const canManage = canManageWorkspaceContainer(this.user, tdoc);
        const showRanking = (await contest.canShowScoreboardForUser.call(this, tdoc, true));
        const canClarify = tsdoc?.attend === 1 && contest.isOngoing(tdoc);
        const afterDeadline = await resolveContestAfterDeadline(authoritativeDomainId, tid, now, tdoc, {
            latch: !isAdminBypass && !previewMode,
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        const ended = tdoc.endAt instanceof Date && now >= tdoc.endAt;
        const practiceOpen = ended
            ? getPostContestPracticeState(tdoc, tsdoc, now, {
                afterDeadlineOpen: afterDeadline.open,
                afterDeadlineAt,
            }).open
            : false;
        const studentHasActiveRound = contest.isDone(tdoc, tsdoc) && !isAdminBypass
            ? await hasActiveExtendedRound(tdoc, this.user._id, now)
            : false;
        const postContestViewClosed = contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !isAdminBypass && !studentHasActiveRound;
        const examModeFormalEnd = formalPaperDoc(tdoc).endAt instanceof Date && !Number.isNaN(formalPaperDoc(tdoc).endAt.getTime())
            ? formalPaperDoc(tdoc).endAt
            : null;
        if (shouldRecordGenuineExamEntry({
            uid: this.user._id,
            isStaffOrCollaborator: isAdminBypass || previewMode,
            clientOnlyView: false,
            invitationRequired: !!tdoc._code && !tsdoc?.attend,
            postContestViewClosed,
            alreadyStartedOrHasRound: tsdoc?.startAt instanceof Date,
            formalEndAt: examModeFormalEnd,
            now,
        })) {
            await recordGenuineExamEntry(authoritativeDomainId, tid, this.user._id, now);
        }
        const teamInfo = teamContext?.teamInfo;
        const team = teamContext?.teamRole === 'captain' || teamContext?.teamRole === 'member'
            ? workspaceTeamOf(teamInfo ? {
                name: teamInfo.name,
                captainUid: teamInfo.captainUid,
                memberUids: teamInfo.memberUids,
                active: true,
            } : null, this.user._id)
            : null;
        const contestPids = (Array.isArray(tdoc.pids) ? tdoc.pids : []).filter((pid: unknown): pid is number => (
            typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
        ));
        const visiblePids = edition.pids.filter((pid) => pdict[pid]);
        const rows = hideProblemsBeforeStart
            ? contestPids.map((pid) => ({
                pid,
                title: '',
                kind: 'programming' as const,
            }))
            : visiblePids.map((pid) => workspaceProblemInput(pid, pdict[pid], edition.views));
        const workspaceProblemRows = await scoreWorkspaceProblems(ProblemModel, authoritativeDomainId, tdoc, rows);
        const messages = workspaceMessages(
            await contest.getMultiClarification(authoritativeDomainId, tdoc.docId, this.user._id),
            this.user._id,
            tdoc.rule,
            workspaceProblemRows,
        );
        const teamStatus = teamContext?.teamId
            ? await contestTeamStatus.get(authoritativeDomainId, tdoc.docId, new ObjectId(teamContext.teamId))
            : null;
        const studentRow = await resolveExamModeStudent(this, authoritativeDomainId);
        // Client sessions may only request whitelist paths. buildSetWorkspace turns
        // file:// into ./<tid>/file/public/, which the bound client allows. Preview
        // keeps the ordinary contest public-file URL.
        const description = mode !== 'client' && typeof tdoc.content === 'string'
            ? rewriteContestDescriptionFiles(tdoc.content, contestPublicFilePrefix(this.url.bind(this), tdoc.docId))
            : tdoc.content;
        const workspace = buildSetWorkspace({
            kind: 'contest',
            tdoc: { ...tdoc, content: description },
            tsdoc: tsdoc ?? null,
            now,
            mode,
            problems: workspaceProblemRows,
            drafts: new Map(),
            journal: workspaceJournal(tdoc, teamContext?.teamId ? (teamStatus ?? { journal: [] }) : tsdoc),
            paperFacts: null,
            canAttend: false,
            canUnrank: false,
            canShowScoreboard: showRanking,
            postContestPracticeOpen: practiceOpen,
            postContestViewClosed,
            virtualAvailable: false,
            canClarify,
            team,
            announcements: messages.announcements,
            clarifications: messages.clarifications,
            student: workspaceStudentName(studentRow, this.user.uname),
            urls: buildWorkspaceUrls(this.url.bind(this), {
                mode,
                kind: 'contest',
                tid: tdoc.docId,
                uid: this.user._id,
                overview: 'exam_mode_entry',
                canManage,
                teachType,
                showScoreboard: showRanking,
                canClarify,
                allowPrint: !!tdoc.allowPrint,
                canAttend: false,
                practiceOpen,
                virtualAvailable: false,
                teamAcm: contest.getParticipationMode(tdoc) === 'team' && contest.usesAcmScoring(tdoc) && team !== null,
                submitByKind: false,
                useRoundRoutes: storedSetConfigOrNull(tdoc) !== null,
            }),
        });
        const workspaceWithControl = withExamControl(workspace, examControl);
        const statementsOpen = workspaceWithControl.locked === null && !obscuredByControl;
        const visiblePdict = statementsOpen ? projectedPdict : {};
        this.response.body = {
            tdoc: projectStudentContestTdoc(edition.views ? { ...workspaceTdoc, pids: visiblePids } : workspaceTdoc, tsdoc, isAdminBypass),
            pdict: visiblePdict,
            workspace: workspaceWithControl,
            workspaceProblems: visiblePdict,
            langRange: workspaceCodeLangRange(),
            previewMode,
            currentUserId: this.user._id,
            // Empty pids before beginAt are withheld, not a contest with no problems.
            problemsHiddenBeforeStart: hideProblemsBeforeStart,
            page_name: 'contest_workspace',
            ...(hideProblemsBeforeStart
                ? {}
                : {
                      problemStatusByPid: await examWorkspaceProblemStatuses(
                          this,
                          authoritativeDomainId,
                          tdoc,
                          tsdoc,
                          teamContext,
                      ),
                  }),
        };
        await decorateExamMode(this, tdoc, 'overview', 'contest_workspace.html', previewMode, teamContext, examControl);
        this.response.template = 'set_workspace.html';
    }
}

/**
 * Common bounce: any /exam-mode sub-page that would touch a not-yet-
 * started contest's data should redirect to the overview rather than
 * letting the inherited base handler throw ContestNotLiveError (which
 * unwraps to the OJ-chrome error page and breaks the exam-shell).
 */
function bounceExamOverview(handler: any, tid: ObjectId): true {
    handler.response.redirect = handler.url('exam_mode_entry', { tid });
    return true;
}

async function redirectEndedProgrammingWorkspace(handler: Handler, tdoc: any, tsdoc: any, tid: ObjectId, isAdminBypass: boolean): Promise<boolean> {
    const now = new Date();
    if (isAdminBypass || !isPostContestPracticeRule(tdoc?.rule) || !(tdoc?.endAt instanceof Date) || now < tdoc.endAt) {
        return false;
    }
    if (await hasActiveExtendedRound(tdoc, handler.user._id, now)) {
        return false;
    }
    const practice = await resolvePostContestPracticeState(tdoc, tsdoc, now, { latch: false });
    const lockoutPending = practice.availableAt instanceof Date && now < practice.availableAt;
    if (!practice.open) {
        if (!practice.closedBySetting || lockoutPending) throw new ContestNotLiveError(tid);
        if (!allowsPostContestView(tdoc)) {
            throw new ValidationError('contest', null, localizedErrorText`比赛结束后不能查看题目。`);
        }
    }
    handler.response.redirect = handler.url('contest_problemlist', { tid });
    return true;
}

class ExamModeProblemListHandler extends ContestProblemListHandler {
    // 考试壳不下发本场热度统计（P1.4 红线：exam-mode payload/DOM 不变）。
    protected liveStatsEnabled = false;
    protected latestProblemStatusesEnabled = true;

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        if (this.tdoc.setConfig) {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const { previewMode, tsdoc, isAdminBypass, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.tsdoc = tsdoc;
        const canManageContest = this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        if (!canManageContest && (contest.isNotStarted(this.tdoc) || (!tsdoc?.attend && !contest.isDone(this.tdoc)))) {
            bounceExamOverview(this, tid);
            return;
        }
        const examControl = !isAdminBypass && !previewMode
            ? await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                tsdoc: tsdoc ?? null,
                isTeamMember: teamContext?.teamRole === 'member',
                statusUrl: controlStatusUrl(this, 'paper', tid),
            })
            : null;
        if (examControl?.obscurePaper) {
            bounceExamOverview(this, tid);
            return;
        }
        if (await redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super.get(authoritativeDomainId, tid);
        await decorateExamMode(this, this.tdoc, 'problems', 'contest_problemlist.html', previewMode, teamContext, examControl);
    }
}

class ExamModeAnnouncementsHandler extends ContestProblemListHandler {
    // 同 ExamModeProblemListHandler：考试壳不带本场热度统计。
    protected liveStatsEnabled = false;

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        if (this.tdoc.setConfig) {
            this.response.redirect = this.url('paper_layout', { tid });
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        const { previewMode, tsdoc, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.tsdoc = tsdoc;
        const canManageContest = this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        if (!canManageContest && (contest.isNotStarted(this.tdoc) || (!tsdoc?.attend && !contest.isDone(this.tdoc)))) {
            bounceExamOverview(this, tid);
            return;
        }
        await super.get(authoritativeDomainId, tid);
        await decorateExamMode(this, this.tdoc, 'announcements', 'exam_announcements.html', previewMode, teamContext);
    }
}

class ExamModeProblemDetailHandler extends ProblemDetailHandler {
    private examModeAccess?: { tid: string; previewMode: boolean; teamContext: ContestTeamExamModeContext | null };

    @route('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, pid: number | string, tid?: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        if (!tid) throw new NotFoundError(localizedErrorText`Contest`);
        if (this.tdoc?.setConfig || this.tdoc?.rule === 'exam') {
            this.response.redirect = `${this.url('paper_layout', { tid })}?section=problems&q=${encodeURIComponent(String(pid))}`;
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const access = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.examModeAccess = { tid: tid.toHexString(), previewMode: access.previewMode, teamContext: access.teamContext };
        const { tsdoc, isAdminBypass } = access;
        this.tsdoc = tsdoc;
        // If the student is *early* (auto-approved, walked in but the
        // contest start hasn't fired yet), `ProblemDetailHandler._prepare`
        // throws ContestNotLiveError → Hydro renders its default error
        // page, which doesn't extend the exam shell → student gets
        // dropped onto the bare OJ chrome. Instead, bounce back to the
        // exam-mode overview which IS wrapped in exam-shell and shows a
        // friendly "等待开始" view.
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            this.response.redirect = `/exam-mode/${tid.toHexString()}`;
            return;
        }
        if (!isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                tsdoc: tsdoc ?? null,
                isTeamMember: access.teamContext?.teamRole === 'member',
                statusUrl: controlStatusUrl(this, 'paper', tid),
            });
            if (examControl?.obscurePaper) {
                bounceExamOverview(this, tid);
                return;
            }
        }
        if (await redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super._prepare(authoritativeDomainId, pid, tid);
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = this.authoritativeDomainId();
        if (this.response.redirect) return; // _prepare already bounced.
        await super.get(authoritativeDomainId, tid, false);
        const { previewMode, teamContext } =
            this.examModeAccess?.tid === tid.toHexString()
                ? this.examModeAccess
                : await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'problems', 'problem_detail.html', previewMode, teamContext);
    }
}

class ExamModeScoreboardHandler extends ContestScoreboardHandler {
    @param('tid', Types.ObjectId)
    @param('view', Types.String, true)
    async get(_domainId: string, tid: ObjectId, viewId = 'default') {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = this.authoritativeDomainId();
        if (
            !this.user.own(this.tdoc) &&
            (contest.isNotStarted(this.tdoc) || !(await contest.canShowScoreboardForUser.call(this, this.tdoc, true)))
        ) {
            bounceExamOverview(this, tid);
            return;
        }
        await super.get(authoritativeDomainId, tid, viewId);
        if (this.response.template !== 'contest_scoreboard.html') return;
        const { previewMode, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'ranking', 'contest_scoreboard.html', previewMode, teamContext);
    }
}

class ExamModePrintHandler extends ContestPrintHandler {
    private examModeAccess?: { tid: string; previewMode: boolean; teamContext: ContestTeamExamModeContext | null };

    @param('tid', Types.ObjectId)
    async prepare(_args: { domainId?: string }, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = this.authoritativeDomainId();
        const access = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.examModeAccess = { tid: tid.toHexString(), previewMode: access.previewMode, teamContext: access.teamContext };
        const { tsdoc } = access;
        this.tsdoc = tsdoc;
        if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !tsdoc?.attend) {
            bounceExamOverview(this, tid);
            return;
        }
        if (!access.isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                tsdoc: tsdoc ?? null,
                isTeamMember: access.teamContext?.teamRole === 'member',
                statusUrl: controlStatusUrl(this, 'paper', tid),
            });
            if (examControl?.obscurePaper) {
                bounceExamOverview(this, tid);
                return;
            }
        }
        await super.prepare({ domainId: authoritativeDomainId }, tid);
    }

    async get() {
        if (this.response.redirect) return;
        await super.get();
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } =
            this.examModeAccess?.tid === tid.toHexString()
                ? this.examModeAccess
                : await ensureExamModeAccess(this, this.authoritativeDomainId(), tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'print', 'contest_print.html', previewMode, teamContext);
    }
}

class ExamModeProblemSubmitHandler extends ProblemSubmitHandler {
    private examModeAccess?: { tid: string; previewMode: boolean; teamContext: ContestTeamExamModeContext | null };

    @route('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, pid: number | string, tid?: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        if (!tid) throw new NotFoundError(localizedErrorText`Contest`);
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const access = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.examModeAccess = { tid: tid.toHexString(), previewMode: access.previewMode, teamContext: access.teamContext };
        const { tsdoc, isAdminBypass } = access;
        this.tsdoc = tsdoc;
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            this.response.redirect = `/exam-mode/${tid.toHexString()}`;
            return;
        }
        if (!isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                tsdoc: tsdoc ?? null,
                isTeamMember: access.teamContext?.teamRole === 'member',
                statusUrl: controlStatusUrl(this, 'paper', tid),
            });
            if (examControl?.obscurePaper) {
                bounceExamOverview(this, tid);
                return;
            }
        }
        if (await redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super._prepare(authoritativeDomainId, pid, tid);
    }

    async get() {
        if (this.response.redirect) return;
        await super.get();
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } =
            this.examModeAccess?.tid === tid.toHexString()
                ? this.examModeAccess
                : await ensureExamModeAccess(this, this.authoritativeDomainId(), tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'problems', 'problem_submit.html', previewMode, teamContext);
    }
}

class ExamModeRecordListHandler extends RecordListHandler {
    // RecordListHandler has no prepare. The signed-in student is pinned in get().
    @param('page', Types.PositiveInt, true)
    @param('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId, true)
    @param('practice', Types.Boolean)
    @param('virtual', Types.Boolean)
    @param('uidOrName', Types.UidOrName, true)
    @param('lang', Types.String, true)
    @param('status', Types.Int, true)
    @param('fullStatus', Types.Boolean)
    @param('all', Types.Boolean)
    @param('allDomain', Types.Boolean)
    @param('stat', Types.Boolean)
    @param('from', Types.String, true)
    @param('to', Types.String, true)
    @param('workspaceHistory', Types.Boolean)
    async get(
        _domainId: string,
        page = 1,
        pid?: string | number,
        tid?: ObjectId,
        _practice = false,
        _virtual = false,
        uidOrName?: string,
        lang?: string,
        status?: number,
        _full = false,
        _all = false,
        _allDomain = false,
        _stat = false,
        _from = '',
        _to = '',
        workspaceHistory = false,
    ) {
        const contestId = resolveAuthoritativeRouteTid(this, tid || this.tdoc?.docId);
        const authoritativeDomainId = this.authoritativeDomainId();
        const boundClient = await boundClientSessionForDoc(this, contestId);
        const { previewMode, tsdoc, isAdminBypass, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, contestId, this.tdoc);
        this.tsdoc = tsdoc;
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            bounceExamOverview(this, contestId);
            return;
        }
        if (!boundClient && await redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, contestId, isAdminBypass)) return;
        // The exam list is this contest and this user. Ignore the public list's
        // all / allDomain / stat switches so a student cannot widen the query.
        await super.get(
            authoritativeDomainId,
            page,
            pid,
            contestId,
            false,
            false,
            isAdminBypass ? (uidOrName || String(this.user._id)) : String(this.user._id),
            lang,
            status,
            false,
            false,
            false,
            false,
            '',
            '',
            workspaceHistory,
        );
        if (this.response.redirect || this.request.json) return;
        await decorateExamMode(this, this.tdoc, 'problems', 'record_main.html', previewMode, teamContext);
    }
}

class ExamModeRecordDetailHandler extends RecordDetailHandler {
    @param('tid', Types.ObjectId, true)
    async __prepare(_domainId: string, tid?: ObjectId) {
        const routeTid = resolveAuthoritativeRouteTid(this, tid);
        await super.__prepare(this.authoritativeDomainId(), routeTid);
    }

    @param('rid', Types.ObjectId)
    @param('download', Types.Boolean)
    @param('rev', Types.ObjectId, true)
    async get(_domainId: string, rid: ObjectId, download = false, rev?: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const routeTidArg = this.args?.tid;
        const fallbackTid = routeTidArg instanceof ObjectId
            ? routeTidArg
            : typeof routeTidArg === 'string' && ObjectId.isValid(routeTidArg)
                ? new ObjectId(routeTidArg)
                : undefined;
        const routeTid = resolveAuthoritativeRouteTid(this, fallbackTid);
        // Self-test records use the pretest sentinel, not this contest id.
        // The shell polls this same route, and the result needs compiler text
        // and per-case output, which the formal exam payload strips.
        if (this.contestPretestRecordAccess) {
            const pretestTid = this.tdoc?.docId;
            if (!routeTid || !pretestTid?.equals?.(routeTid)) throw new NotFoundError(localizedErrorText`Record`);
            const pretestAccess = await ensureExamModeAccess(this, authoritativeDomainId, pretestTid, this.tdoc);
            if (rev) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            await super.get(authoritativeDomainId, rid, download, rev);
            if (download || this.response.redirect || this.request.json) return;
            await decorateExamMode(this, this.tdoc, 'problems', 'record_detail.html', pretestAccess.previewMode, pretestAccess.teamContext);
            return;
        }
        // RecordDetailHandler.prepare clears tdoc for the student's own
        // non-team record. The route contest is still args.tid.
        const recordContest = this.rdoc?.contest instanceof ObjectId ? this.rdoc.contest : null;
        if (!routeTid || !recordContest?.equals(routeTid)) throw new NotFoundError(localizedErrorText`Record`);
        if (!this.tdoc?.docId?.equals?.(routeTid)) {
            this.tdoc = await contest.get(authoritativeDomainId, routeTid);
            this.tsdoc = await contest.getStatus(authoritativeDomainId, routeTid, this.user._id);
        }
        if (!this.tdoc) throw new NotFoundError(localizedErrorText`Record`);
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        if (rev) throw new PermissionError(PERM.PERM_VIEW_RECORD);
        if (download && teamContext && !teamContext.canEditCode) throw new PermissionError(PERM.PERM_READ_RECORD_CODE);
        await super.get(authoritativeDomainId, rid, download, rev);
        if (download || this.response.redirect) return;
        // Live client records have already been projected by RecordDetailHandler.
        if (!this.response.body.examRecordCodeOnly) {
            this.response.body = buildExamModeRecordCodePayload({
                ...this.response.body,
                ...(teamContext && !teamContext.canEditCode ? { examRecordDownloadAvailable: false } : {}),
            }, this.response.body.testHints);
        } else if (teamContext && !teamContext.canEditCode) {
            this.response.body.examRecordDownloadAvailable = false;
        }
        if (this.request.json) return;
        await decorateExamMode(this, this.tdoc, 'problems', 'record_detail.html', previewMode, teamContext);
    }
}

class ExamModeDiscussionListHandler extends Handler {
    tdoc: any;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.tdoc = await contest.get(authoritativeDomainId, tid);
        if (!this.tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        await hideAssignUnlessPostContest(authoritativeDomainId, this.tdoc, this.user);
        if (
            !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) &&
            !this.user.hasPerm(PERM.PERM_EDIT_DISCUSSION) &&
            !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) &&
            !this.user.own(this.tdoc)
        ) {
            this.checkPerm(PERM.PERM_VIEW_DISCUSSION);
        }
        await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
    }

    @param('tid', Types.ObjectId)
    @param('page', Types.PositiveInt, true)
    @param('all', Types.Boolean)
    async get(_domainId: string, tid: ObjectId, page = 1, all = false) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        const { previewMode, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        const vnode = await discussion.getVnode(authoritativeDomainId, document.TYPE_CONTEST, tid.toHexString(), this.user);
        all &&= this.user.hasPerm(PERM.PERM_MOD_BADGE);
        const canSeeHidden = this.user.hasPerm(PERM.PERM_MOD_BADGE)
            ? all
            : this.user.own(vnode) || this.user.hasPerm(PERM.PERM_EDIT_DISCUSSION);
        const hidden = canSeeHidden ? {} : { hidden: false };
        const [ddocs, dpcount] = await this.paginate(
            discussion.getMulti(authoritativeDomainId, { parentType: document.TYPE_CONTEST, parentId: tid, ...hidden }),
            page,
            'discussion',
        );
        const uids = ddocs.map((ddoc) => ddoc.owner);
        if (vnode?.owner) uids.push(vnode.owner);
        const udict = uids.length
            ? await UserModel.getListForRender(authoritativeDomainId, uids, this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO))
            : {};
        this.response.body = {
            ddocs,
            dpcount,
            udict,
            page,
            vndict: { [document.TYPE_CONTEST]: { [tid.toHexString()]: vnode } },
            vnode,
            vnodes: [],
            page_name: 'discussion_node',
            all,
            canViewHidden: this.user.hasPerm(PERM.PERM_MOD_BADGE),
        };
        await decorateExamMode(this, this.tdoc, 'discussion', 'discussion_main_or_node.html', previewMode, teamContext);
    }
}

class ExamModeDiscussionCreateHandler extends Handler {
    tdoc: any;
    vnode: any;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.checkPerm(PERM.PERM_CREATE_DISCUSSION);
        this.tdoc = await contest.get(authoritativeDomainId, tid);
        if (!this.tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        await hideAssignUnlessPostContest(authoritativeDomainId, this.tdoc, this.user);
        await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.vnode = await discussion.getVnode(authoritativeDomainId, document.TYPE_CONTEST, tid.toHexString(), this.user);
    }

    async get() {
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } = await ensureExamModeAccess(this, String(this.domain?._id), tid, this.tdoc);
        this.response.body = {
            vnode: this.vnode,
            permissions: {
                canHighlightDiscussion: this.user.hasPerm(PERM.PERM_HIGHLIGHT_DISCUSSION),
                canPinDiscussion: this.user.hasPerm(PERM.PERM_PIN_DISCUSSION),
            },
        };
        await decorateExamMode(this, this.tdoc, 'discussion', 'discussion_create.html', previewMode, teamContext);
    }

    @param('tid', Types.ObjectId)
    @param('title', Types.Title)
    @param('content', Types.Content)
    @param('highlight', Types.Boolean)
    @param('pin', Types.Boolean)
    async post(_domainId: string, tid: ObjectId, title: string, content: string, highlight = false, pin = false) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        await this.limitRate('add_discussion', 3600, 60);
        if (highlight) this.checkPerm(PERM.PERM_HIGHLIGHT_DISCUSSION);
        if (pin) this.checkPerm(PERM.PERM_PIN_DISCUSSION);
        const did = await discussion.add(
            authoritativeDomainId,
            document.TYPE_CONTEST,
            tid,
            this.user._id,
            title,
            content,
            this.request.ip,
            highlight,
            pin,
            this.vnode?.hidden ?? false,
        );
        this.response.body = { did };
        this.response.redirect = `/exam-mode/${tid.toHexString()}/discussion/${did.toHexString()}`;
    }
}

class ExamModeDiscussionDetailHandler extends DiscussionDetailHandler {
    tdoc: any;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = String(this.domain?._id);
        this.tdoc = await contest.get(authoritativeDomainId, tid);
        if (!this.tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        await hideAssignUnlessPostContest(authoritativeDomainId, this.tdoc, this.user);
        await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        if (this.ddoc?.parentType !== document.TYPE_CONTEST || !(this.ddoc.parentId as any)?.equals?.(tid)) {
            throw new NotFoundError(localizedErrorText`Discussion`);
        }
    }

    @param('did', Types.ObjectId)
    @param('page', Types.PositiveInt, true)
    async get(_domainId: string, did: ObjectId, page = 1) {
        await super.get(String(this.domain?._id), did, page);
        const { previewMode, teamContext } = await ensureExamModeAccess(this, String(this.domain?._id), this.tdoc.docId, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'discussion', 'discussion_detail.html', previewMode, teamContext);
    }
}

/**
 * One lightweight invalidation channel shared by every team Exam Mode page.
 * It carries only the new team revision; the browser always reloads the
 * authoritative bootstrap instead of applying role state from the socket.
 */
class ExamModeTeamRoleConnectionHandler extends ConnectionHandler {
    domainId: string;
    contestId: ObjectId;
    teamId: ObjectId;

    @param('tid', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('teamRevision', Types.UnsignedInt)
    async prepare(_domainId: string, tid: ObjectId, bootstrapTeamId: ObjectId, bootstrapTeamRevision: number) {
        const authoritativeDomainId = String(this.domain?._id);
        this.domainId = authoritativeDomainId;
        const tdoc = await contest.get(authoritativeDomainId, tid);
        if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        await hideAssignUnlessPostContest(authoritativeDomainId, tdoc, this.user);
        let teamContext: ContestTeamExamModeContext | null;
        try {
            ({ teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, tdoc));
        } catch (error) {
            if (!(error instanceof ContestTeamConflictError)) throw error;
            logger.info('Team Exam Mode role socket access revoked domain=%s tid=%s uid=%d', authoritativeDomainId, tid.toHexString(), this.user._id);
            this.send({ teamRoleChanged: true, teamRevision: null });
            this.close(4003, 'Team Exam Mode access revoked');
            return;
        }
        if (!teamContext?.teamId) throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
        this.contestId = tid;
        this.teamId = new ObjectId(teamContext.teamId);
        if (!bootstrapTeamId.equals(this.teamId) || bootstrapTeamRevision !== teamContext.teamInfo?.revision) {
            this.send({ teamRoleChanged: true, teamRevision: teamContext.teamInfo?.revision ?? null });
        }
    }

    @subscribe('contest/team-role-change')
    async onTeamRoleChange(payload: { after: contestTeam.ContestTeamDoc }) {
        if (!payload.after.contestId.equals(this.contestId) || !payload.after.teamId.equals(this.teamId)) return;
        this.send({ teamRoleChanged: true, teamRevision: payload.after.revision });
        if (!payload.after.active || !payload.after.memberUids.includes(this.user._id)) {
            this.close(4003, 'Team Exam Mode access revoked');
        }
    }

    @subscribe('contest/team-code-snapshot')
    async onTeamCodeSnapshot(payload: { domainId: string; contestId: ObjectId; teamId: ObjectId; targetUid: number; snapshotId: ObjectId }) {
        if (
            payload.domainId !== this.domainId ||
            !payload.contestId.equals(this.contestId) ||
            !payload.teamId.equals(this.teamId) ||
            payload.targetUid !== this.user._id
        ) {
            return;
        }
        const currentTeam = await contestTeam.getTeamByMember(this.domainId, this.contestId, this.user._id);
        if (!currentTeam?.active || !currentTeam.teamId.equals(this.teamId)) return;
        this.send({ teamCodeAvailable: true, snapshotId: payload.snapshotId.toHexString() });
        if (!(await contestTeamCode.markNotified(payload.snapshotId, this.user._id))) {
            logger.warn(
                'Team-code browser wake-up sent but state update was not applied domain=%s tid=%s team=%s target=%d snapshot=%s',
                this.domainId,
                this.contestId,
                this.teamId,
                this.user._id,
                payload.snapshotId,
            );
        }
    }
}

// ─── Route registration ───────────────────────────────────────────────────

export async function apply(ctx: Context) {
    ctx.Connection('exam_mode_team_role_conn', '/exam-mode/team-role-conn', ExamModeTeamRoleConnectionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_home', '/exam-mode', ExamModeHomeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_entry', '/exam-mode/:tid', ExamModeEntryHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_file_download', '/exam-mode/:tid/file/:type/:filename', ContestFileDownloadHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_problems', '/exam-mode/:tid/problems', ExamModeProblemListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_announcements', '/exam-mode/:tid/announcements', ExamModeAnnouncementsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_problem_submit', '/exam-mode/:tid/problem/:pid/submit', ExamModeProblemSubmitHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_problem_detail', '/exam-mode/:tid/problem/:pid', ExamModeProblemDetailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_record_list', '/exam-mode/:tid/record', ExamModeRecordListHandler, PRIV.PRIV_USER_PROFILE);
    await ctx.inject(['scoreboard'], ({ Route }) => {
        Route('exam_mode_ranking', '/exam-mode/:tid/ranking', ExamModeScoreboardHandler, PRIV.PRIV_USER_PROFILE);
        Route('exam_mode_ranking_view', '/exam-mode/:tid/ranking/:view', ExamModeScoreboardHandler, PRIV.PRIV_USER_PROFILE);
    });
    ctx.Route('exam_mode_print', '/exam-mode/:tid/print', ExamModePrintHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_record_detail', '/exam-mode/:tid/record/:rid', ExamModeRecordDetailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_discussion', '/exam-mode/:tid/discussion', ExamModeDiscussionListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_discussion_create', '/exam-mode/:tid/discussion/create', ExamModeDiscussionCreateHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_discussion_detail', '/exam-mode/:tid/discussion/:did', ExamModeDiscussionDetailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_layout', '/paper/:tid', PaperLayoutHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_file_download', '/paper/:tid/file/:type/:filename', ContestFileDownloadHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_start', '/paper/:tid/start', PaperStartHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_draft_list', '/paper/:tid/draft', PaperDraftListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_draft_upsert', '/paper/:tid/draft/:pid', PaperDraftUpsertHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_lock_kind', '/paper/:tid/lock-kind', PaperLockKindHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_submit_code', '/paper/:tid/submit-code/:pid', PaperSubmitCodeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('paper_finalize', '/paper/:tid/finalize', PaperFinalizeHandler, PRIV.PRIV_USER_PROFILE);
}

apply.inject = ['server'] as const;
