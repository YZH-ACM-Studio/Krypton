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
import { resolveTeachCapabilitiesForContestDoc, type ResolvedTeachAccess } from '../lib/teach-permissions';
import { assertSetParticipation, resolveActiveClientSessionState } from '../lib/set-participation-access';
import {
    attachExamControlToWorkspace,
    loadSetStudentState,
    loadStudentExamControlProjection,
    parseOptionalExpectedControlVersion,
    setWorkspaceState,
    type SetWorkspaceWithControl,
    type StudentExamControlProjection,
} from '../lib/set-student-state';
import { participantKey, withSetParticipantBoundary, withVigilIdentity } from '../lib/set-participant-boundary';
import { setProblemFact } from '../lib/set-problem-fact';
import { isActiveSupplementRound, readParticipantRound } from '../model/set-round';
import { requireReady } from '../model/exam-readiness';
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
import {
    contestViewerClass,
    decideContainerVisibility,
    loadTeacherContainerScope,
    teacherSeesContest,
    type TeacherContainerScope,
} from '../lib/container-visibility';
import { assertCourseExamWatchGate } from '../lib/course-exam-gate';
import { buildLatestContestProblemStatusByPid } from '../lib/contest-problem-status';
import { buildSetWorkspace, scoreWorkspaceProblems, type DraftFacts, type SetWorkspace } from '../lib/set-workspace';
import { setWorkspaceResponse } from '../lib/set-workspace-response';
import { projectAndAbsolutizeStudentPdict } from '../lib/workspace-files';
import { buildExamModeRecordCodePayload } from '../lib/exam-mode-record';
import { logExamWorkspace, readExamLoad } from '../lib/exam-load';
import { pendingVigilPage, pendingVigilSection, resolveVigilPage } from '../lib/vigil-page';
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
    legacyExamRoundId,
    matchesExamAttemptIdentity,
    normalizeExamPaperPids,
    parseFrozenExamPaperPids,
    projectStudentContestTdoc,
    readExamAttemptLimit,
    readExamPaperQuotas,
    readExamPassScore,
    resolveExamPaperPids,
} from '../lib/exam-paper';
import { resolvePersonalEffectiveDeadlineFromRecords } from '../lib/contest-lockout';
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
import { buildVigilContestRoleResolution, type VigilContestRoleResolution } from '../model/vigil-contest-role';
import { ConnectionHandler, subscribe } from '../service/server';
import {
    classifyVigilBridgeFailure,
    closeSessionOnVigil,
    confirmVisiblePageOnVigil,
    getSelectStatusOnVigil,
    selectContestOnVigil,
    syncStudentPersonalDeadlineOnVigil,
    unbindContestOnVigil,
    type VigilSelectContestResult,
} from '../service/vigil-bridge';
import { studentDirectory, StudentDirectoryUnavailableError } from '../service/student-directory';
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

async function loadPaperProblemsBatch(
    domainId: string,
    pids: readonly number[],
): Promise<Map<number, any>> {
    const uniquePids = Array.from(new Set(pids));
    const map = new Map<number, any>();
    if (!uniquePids.length) return map;
    if (typeof ProblemModel.getMulti !== 'function') {
        await Promise.all(uniquePids.map(async (pid) => {
            const pdoc = await ProblemModel.get(domainId, pid, undefined, true);
            if (pdoc) map.set(pid, pdoc);
        }));
        return map;
    }
    const proj = ProblemModel.PROJECTION_PUBLIC ?? ProblemModel.PROJECTION_CONTEST_DETAIL;
    const loaded = await ProblemModel.getMulti(domainId, { docId: { $in: uniquePids } }, proj).toArray();
    const refsByDomain = new Map<string, Set<number>>();
    for (const pdoc of loaded) {
        map.set(pdoc.docId, pdoc);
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
            const rows = await ProblemModel.getMulti(refDomain, { docId: { $in: Array.from(refPids) } }, proj).toArray();
            for (const item of rows) refDocs.set(`${refDomain}:${item.docId}`, item);
        }));
        for (const [pid, pdoc] of map.entries()) {
            const ref = pdoc.reference;
            const source = ref ? refDocs.get(`${ref.domainId}:${ref.pid}`) : null;
            if (source) {
                map.set(pid, {
                    ...pdoc,
                    config: source.config,
                    additional_file: source.additional_file ?? pdoc.additional_file,
                });
            }
        }
    }
    return map;
}

async function loadExamPaperPoolKinds(domainId: string, tid: ObjectId, poolPids: number[]): Promise<Map<number, ProblemKind>> {
    const kinds = new Map<number, ProblemKind>();
    const loaded = await loadPaperProblemsBatch(domainId, poolPids);
    for (const pid of poolPids) {
        const pdoc = loaded.get(pid);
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
    }
    return kinds;
}

async function writeExamPaperStart(domainId: string, tid: ObjectId, uid: number, tdoc: any): Promise<any> {
    if (!isExamPaperDrawEnabled(tdoc)) {
        const issued = await captureLegacyPaper(domainId, tdoc, tdoc.pids);
        await requireReady(domainId, tid.toHexString(), uid);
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
    await requireReady(domainId, tid.toHexString(), uid);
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
    await requireReady(domainId, tid.toHexString(), uid);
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
    teachAccess?: ResolvedTeachAccess;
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
            const teachAccess = await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user as any, this.tdoc);
            this.teachAccess = teachAccess;
            const writing = this.request.method !== 'get';
            if (writing && !(this instanceof PaperSubmitCodeHandler)) {
                throw new ValidationError('round', null, localizedErrorText`请通过题目集作答页保存或结束本轮。`);
            }
            const access = await assertSetParticipation(this, this.tdoc, writing, this.allowsClientOnlyView());
            this.clientOnlyView = access.clientOnlyView;
            this.examPaperAdminPreview = canManageWorkspaceContainer(this.user, this.tdoc) || teachAccess.canView;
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
        const teachAccess = await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user as any, this.tdoc);
        this.teachAccess = teachAccess;
        const activeCollaborator = teachAccess.isCollaborator
            || await isActiveTeachCollaboratorForContestDoc(authoritativeDomainId, this.user._id, this.tdoc);
        if (activeCollaborator && this.request.method !== 'get') {
            throw new ValidationError('round', null, localizedErrorText`你是本场考试的协作者，不能以正式学生身份作答本场，请使用验题通道试跑。`);
        }
        const isAdminBypass = teachAccess.canView || activeCollaborator || isExamPaperAdminPreview(this.user, this.tdoc);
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
        const rawClientSession =
            !isAdminBypass && sid && vg?.currentClientSession
                ? await vg.currentClientSession(sid)
                : null;
        const clientSessionState = resolveActiveClientSessionStateSafe(rawClientSession, authoritativeDomainId, this.user._id, tid);
        const hasActiveClientSession = clientSessionState !== 'none';
        const sessionCanMatchContest = !hasActiveClientSession || clientSessionState === 'bound';
        const hasClientSession =
            !isAdminBypass && sid && sessionCanMatchContest && vg?.isValidClientSessionForContest
                ? await vg.isValidClientSessionForContest(sid, authoritativeDomainId, tid, this.user._id)
                : false;
        const unmatchedClientSession = !isAdminBypass && hasActiveClientSession && !hasClientSession;

        if (!isAdminBypass && (unmatchedClientSession || (!hasAttendPerm && !hasClientSession))) {
            throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
        }

        const now = new Date();
        const formal = formalPaperDoc(this.tdoc);
        const formalEnd = formal.endAt instanceof Date && !Number.isNaN(formal.endAt.getTime()) ? formal.endAt : null;
        const beforeFormalEnd = formalEnd !== null && now.getTime() < formalEnd.getTime();
        let activeExtendedPromise: Promise<boolean> | undefined;
        const inActiveWindow = async () => {
            if (beforeFormalEnd) return true;
            if (activeExtendedPromise === undefined) {
                activeExtendedPromise = hasActiveExtendedRound(this.tdoc, this.user._id, now);
            }
            return activeExtendedPromise;
        };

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
                        const writing = this.request.method !== 'get';
                        if (writing) {
                            throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
                        }
                        if (this.allowsClientOnlyView() || !(await inActiveWindow())) {
                            this.clientOnlyView = true;
                        } else {
                            throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
                        }
                    }
                }
            }
        }

        let tsdoc = this.tsdoc;
        if (!isAdminBypass && contest.isClientRequired(this.tdoc) && contest.isClientFinished(tsdoc) && await inActiveWindow()) {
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
        const loaded = await loadPaperProblemsBatch(authoritativeDomainId, paperPids);
        for (const pid of paperPids) {
            const pdoc = loaded.get(pid);
            if (!pdoc) {
                if (failOnMissingPaper) {
                    throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
                }
                continue;
            }
            pdict[pid] = { ...pdoc, config: parsedProblemConfig(pdoc) };
        }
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
        return parseOptionalExpectedControlVersion(this.request.body, this.request.query);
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
            selector: '/exam-mode',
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

function examModeHomeUrl(handler: Pick<Handler, 'domain' | 'url'>): string {
    try {
        const resolved = handler.url?.('exam_mode_home');
        if (typeof resolved === 'string' && resolved.includes('/exam-mode')) return resolved;
    } catch {
        // Test stubs may omit exam_mode_home.
    }
    const domainId = String(handler.domain?._id || '');
    return domainId && domainId !== 'system' ? `/d/${encodeURIComponent(domainId)}/exam-mode` : '/exam-mode';
}

function examModeEntryUrl(handler: Pick<Handler, 'domain' | 'url'>, tid: ObjectId): string {
    try {
        const resolved = handler.url?.('exam_mode_entry', { tid });
        if (typeof resolved === 'string' && resolved.includes('/exam-mode/')) return resolved;
    } catch {
        // Test stubs may omit exam_mode_entry.
    }
    const domainId = String(handler.domain?._id || '');
    const suffix = `/exam-mode/${tid.toHexString()}`;
    return domainId && domainId !== 'system' ? `/d/${encodeURIComponent(domainId)}${suffix}` : suffix;
}

function examModeDiscussionDetailUrl(handler: Pick<Handler, 'domain' | 'url'>, tid: ObjectId, did: ObjectId): string {
    try {
        const resolved = handler.url?.('exam_mode_discussion_detail', { tid, did });
        if (typeof resolved === 'string' && resolved.includes('/discussion/')) return resolved;
    } catch {
        // Test stubs may omit exam_mode_discussion_detail.
    }
    const domainId = String(handler.domain?._id || '');
    const suffix = `/exam-mode/${tid.toHexString()}/discussion/${did.toHexString()}`;
    return domainId && domainId !== 'system' ? `/d/${encodeURIComponent(domainId)}${suffix}` : suffix;
}

function getVigilGuardModel(): any {
    return (global as any).Hydro?.model?.vigilguard;
}

function resolveClientSessionKey(handler: { session?: Record<string, any> }): string {
    const vg = getVigilGuardModel();
    if (vg?.clientSessionKeyFromSession) {
        return vg.clientSessionKeyFromSession(handler.session);
    }
    const session = handler.session;
    if (!session || typeof session !== 'object') return '';
    if (typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
    if (typeof session.sid === 'string' && session.sid) return session.sid;
    if (typeof session.examSessionId === 'string' && session.examSessionId) return `vigil:${session.examSessionId}`;
    return '';
}

async function loadActiveClientSessionForHandler(handler: { session?: Record<string, any>; user: { _id: number } }, domainId: string) {
    const vg = getVigilGuardModel();
    const sid = resolveClientSessionKey(handler);
    if (!sid || !vg?.currentClientSession) return { sid, session: null as any };
    const sess = await vg.currentClientSession(sid);
    if (!sess || sess.domainId !== domainId || sess.uid !== handler.user._id) {
        return { sid, session: null as any };
    }
    return { sid, session: sess };
}

interface RebindVigilClientSessionContestInput {
    bindingEpoch?: number;
    bindingRevision?: number | null;
    expectedBindingEpoch?: number;
    sid?: string;
    vigilSessionId?: string;
    domainId: string;
    uid: number;
    contestId: ObjectId | string | null;
    expectedContestId?: ObjectId | string | null;
    role?: {
        participationMode: 'individual' | 'team';
        teamId?: ObjectId | string | null;
        role: 'captain' | 'member' | 'individual' | 'none';
        teamRevision?: number | null;
        capabilities?: Record<string, boolean> | null;
    } | null;
    scopeOverride?: boolean;
    scopeOverrideContestId?: ObjectId | string | null;
    scopeOverrideContestIds?: ReadonlyArray<ObjectId | string> | null;
    now?: Date;
}

interface RebindVigilClientSessionContestResult {
    rebound: boolean;
    session: any;
    previousContestId: ObjectId | null;
    displacedCount: number;
}

async function callRebindVigilClientSessionContest(
    input: RebindVigilClientSessionContestInput,
): Promise<RebindVigilClientSessionContestResult> {
    return withVigilIdentity(input.domainId, input.uid, () => rebindUnderIdentity(input));
}

async function rebindUnderIdentity(input: RebindVigilClientSessionContestInput) {
    const vg = getVigilGuardModel();
    if (typeof vg?.rebindVigilClientSessionContest === 'function') {
        return await vg.rebindVigilClientSessionContest(input);
    }
    const helpers = require('@hydrooj/krypton-vigilguard/src/helpers') as {
        rebindVigilClientSessionContest?: (
            arg: RebindVigilClientSessionContestInput,
        ) => Promise<RebindVigilClientSessionContestResult>;
    };
    if (typeof helpers?.rebindVigilClientSessionContest !== 'function') {
        throw new TypeError('Vigil client session rebind helper is unavailable.');
    }
    return await helpers.rebindVigilClientSessionContest(input);
}

function asObjectIdOrNull(value: unknown): ObjectId | null {
    if (value instanceof ObjectId) return value;
    if (typeof value === 'string' && ObjectId.isValid(value)) {
        const oid = new ObjectId(value);
        if (oid.toHexString() === value.toLowerCase()) return oid;
    }
    return null;
}

function resolveActiveClientSessionStateSafe(
    rawSession: unknown,
    domainId: string,
    uid: number,
    tid: ObjectId,
): 'none' | 'bound' | 'unselected' | 'switched' {
    if (!rawSession) return 'none';
    if (typeof resolveActiveClientSessionState === 'function') {
        return resolveActiveClientSessionState(rawSession, domainId, uid, tid);
    }
    if (typeof rawSession !== 'object') return 'none';
    const doc = rawSession as {
        active?: unknown;
        expiresAt?: unknown;
        domainId?: unknown;
        uid?: unknown;
        contestId?: unknown;
    };
    if (doc.active === false) return 'none';
    if (doc.expiresAt instanceof Date && doc.expiresAt.getTime() < Date.now()) return 'none';
    const boundTid = asObjectIdOrNull(doc.contestId);
    if (doc.domainId === domainId && doc.uid === uid && boundTid?.equals(tid)) {
        return 'bound';
    }
    return boundTid === null ? 'unselected' : 'switched';
}

async function getContestOrNull(domainId: string, tid: ObjectId) {
    try {
        return await contest.get(domainId, tid);
    } catch (error) {
        if (error instanceof ContestNotFoundError || error instanceof NotFoundError) return null;
        throw error;
    }
}

export interface StudentExamModeSelectorContest {
    _id: ObjectId;
    docId: ObjectId;
    title: string;
    rule: string;
    entryMode: 'open' | 'client_required';
    beginAt: Date;
    endAt: Date;
    personalEndAt: string | null;
    entryReadyAt: string | null;
    approvalMode: 'strict' | 'auto';
    lockdownMode: boolean;
    networkLockdownMode: boolean;
    pids: number[];
    attended: boolean;
    isClientFinished: boolean;
    inWindow: boolean;
    entryReady: boolean;
    isCurrentBound: boolean;
}

interface StudentExamModeContestEligible {
    eligible: true;
    contest: StudentExamModeSelectorContest;
    role: VigilContestRoleResolution;
    tsdoc: any;
    ended: boolean;
    hasScopeOverride: boolean;
}

interface StudentExamModeContestIneligible {
    eligible: false;
    reason: string;
    entryReadyAt?: string | null;
}

type StudentExamModeContestEvaluation = StudentExamModeContestEligible | StudentExamModeContestIneligible;

function isEligibleExamModeContest(
    evaluation: StudentExamModeContestEvaluation,
): evaluation is StudentExamModeContestEligible {
    return evaluation.eligible === true;
}

const EXAM_MODE_UPCOMING_HORIZON_MS = 24 * 60 * 60 * 1000;
const EXAM_MODE_QUERY_BEGIN_HORIZON_MS = 48 * 60 * 60 * 1000;
const EXAM_MODE_ENDED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

function checkStudentRecordParticipantScope(
    tdoc: any,
    studentRecord: { schoolId?: ObjectId | string | null; groupIds?: Array<ObjectId | string> } | null | undefined,
): boolean {
    if (!studentRecord) return false;
    if (tdoc.participantScopeMode === 'schools') {
        const wantIds = (tdoc.participantSchoolIds || []).map((id: ObjectId | string) => String(id));
        const have = studentRecord.schoolId ? String(studentRecord.schoolId) : '';
        return !!have && wantIds.includes(have);
    }
    if (tdoc.participantScopeMode === 'groups') {
        const wantIds = (tdoc.participantGroupIds || []).map((id: ObjectId | string) => String(id));
        const have = Array.isArray(studentRecord.groupIds) ? studentRecord.groupIds : [];
        return have.some((g) => wantIds.includes(String(g)));
    }
    return true;
}

async function readStudentRoundsBatch(
    domainId: string,
    configTids: ObjectId[],
    uid: number,
): Promise<Map<string, any[]> | null> {
    if (!configTids.length) return new Map();
    const dbRef = (global as any).app?.get?.('db');
    const roundsColl = dbRef?.collection?.('contest.rounds');
    if (!roundsColl || typeof roundsColl.find !== 'function') return null;
    const cursor = roundsColl.find({
        domainId,
        tid: { $in: configTids },
        participantKey: participantKey(uid),
    });
    const projected = typeof cursor?.project === 'function'
        ? cursor.project({ tid: 1, roundNo: 1, state: 1, startedAt: 1, closedAt: 1, baseDeadlineAt: 1, effectiveDeadlineAt: 1 })
        : cursor;
    const rows = (await projected.toArray()) as Array<Record<string, unknown>>;
    const byTid = new Map<string, any[]>();
    for (const row of rows) {
        const tidHex = row?.tid ? String(row.tid) : (configTids.length === 1 ? configTids[0].toHexString() : '');
        if (!tidHex) continue;
        const list = byTid.get(tidHex);
        if (list) list.push(row);
        else byTid.set(tidHex, [row]);
    }
    return byTid;
}

async function probeStudentActiveExtensions(
    domainId: string,
    uid: number,
    now: Date,
    endedConfigTids: ObjectId[],
    endedLegacyExamTids: ObjectId[],
): Promise<{
    extendedTidHexes: Set<string>;
    probedRoundsByTid: Map<string, any[]>;
    probedStatusByTid: Map<string, any>;
}> {
    const extendedTidHexes = new Set<string>();
    const probedRoundsByTid = new Map<string, any[]>();
    const probedStatusByTid = new Map<string, any>();
    if (!endedConfigTids.length && !endedLegacyExamTids.length) {
        return { extendedTidHexes, probedRoundsByTid, probedStatusByTid };
    }

    const dbRef = (global as any).app?.get?.('db');
    const roundsColl = dbRef?.collection?.('contest.rounds');
    const statusColl = (document as unknown as {
        collStatus?: {
            find?: (filter: Record<string, unknown>) => {
                toArray(): Promise<Array<Record<string, unknown>>>;
            };
        };
    }).collStatus;

    await Promise.all([
        (async () => {
            if (!endedConfigTids.length || !roundsColl || typeof roundsColl.find !== 'function') return;
            // Always scope by `tid: { $in: endedConfigTids }` so MongoDB uses `{ domainId: 1, tid: 1, participantKey: 1 }`.
            const cursor = roundsColl.find({
                domainId,
                tid: { $in: endedConfigTids },
                participantKey: participantKey(uid),
                state: 'open',
                effectiveDeadlineAt: { $gt: now },
            });
            const projected = typeof cursor?.project === 'function'
                ? cursor.project({ tid: 1, roundNo: 1, state: 1, startedAt: 1, closedAt: 1, baseDeadlineAt: 1, effectiveDeadlineAt: 1 })
                : cursor;
            const rows = (await projected.toArray()) as Array<Record<string, unknown>>;
            for (const row of rows) {
                const tidObj = asObjectIdOrNull(row?.tid);
                if (!tidObj) continue;
                const hex = tidObj.toHexString();
                extendedTidHexes.add(hex);
                const list = probedRoundsByTid.get(hex);
                if (list) list.push(row);
                else probedRoundsByTid.set(hex, [row]);
            }
        })(),
        (async () => {
            if (!endedLegacyExamTids.length || !statusColl || typeof statusColl.find !== 'function') return;
            // Scope by `docId: { $in: endedLegacyExamTids }` so MongoDB uses `{ domainId: 1, docType: 1, docId: 1, uid: 1 }`.
            const rows = await statusColl.find({
                domainId,
                docType: document.TYPE_CONTEST,
                docId: { $in: endedLegacyExamTids },
                uid,
                effectiveDeadlineAt: { $gt: now },
                paperFinalizedAt: { $exists: false },
            }).toArray();
            for (const row of rows) {
                const tidObj = asObjectIdOrNull(row?.docId);
                if (!tidObj) continue;
                const hex = tidObj.toHexString();
                extendedTidHexes.add(hex);
                probedStatusByTid.set(hex, row);
            }
        })(),
    ]);

    return { extendedTidHexes, probedRoundsByTid, probedStatusByTid };
}

async function loadActiveCollaboratorContestIdsBatch(
    domainId: string,
    uid: number,
    tids: ObjectId[],
): Promise<Set<string> | null> {
    if (!tids.length) return new Set();
    const dbRef = (global as any).app?.get?.('db');
    const hasCollabColl = Boolean(dbRef && typeof dbRef.collection === 'function' && dbRef.collection('teach.collaborators'));
    if (!hasCollabColl) return null;
    try {
        const teachCollaborator = require('../model/teach-collaborator') as Partial<typeof import('../model/teach-collaborator')>;
        if (typeof teachCollaborator.listActiveForUserAndContainers === 'function') {
            const docType = teachCollaborator.TEACH_COLLAB_DOC_TYPE_CONTEST ?? (30 as const);
            const byDocId = await teachCollaborator.listActiveForUserAndContainers(
                domainId,
                docType,
                tids,
                uid,
            );
            return new Set(byDocId.keys());
        }
    } catch (error) {
        if (!(error instanceof ReferenceError)) throw error;
    }
    return null;
}

async function loadStudentTeamsBatch(
    domainId: string,
    teamContestIds: ObjectId[],
    uid: number,
): Promise<Map<string, contestTeam.ContestTeamDoc> | null> {
    if (!teamContestIds.length) return new Map();
    const coll = (contestTeam as unknown as {
        coll?: {
            find?: (filter: Record<string, unknown>) => {
                toArray(): Promise<contestTeam.ContestTeamDoc[]>;
            };
        };
    }).coll;
    if (!coll || typeof coll.find !== 'function') return null;
    const rows = await coll.find({
        domainId,
        contestId: { $in: teamContestIds },
        active: true,
        memberUids: uid,
    }).toArray();
    const byTid = new Map<string, contestTeam.ContestTeamDoc>();
    for (const team of rows) {
        const tidObj = asObjectIdOrNull(team?.contestId);
        if (tidObj) byTid.set(tidObj.toHexString(), team);
    }
    return byTid;
}

function extractScopeOverrideContestIds(clientSession: any): ObjectId[] {
    if (!clientSession || typeof clientSession !== 'object') return [];
    const vg = getVigilGuardModel();
    if (typeof vg?.resolveSessionScopeOverrideContestIds === 'function') {
        return vg.resolveSessionScopeOverrideContestIds(clientSession);
    }
    if (clientSession.scopeOverride !== true) return [];
    const seen = new Set<string>();
    const ids: ObjectId[] = [];
    const add = (raw: unknown) => {
        const oid = asObjectIdOrNull(raw);
        if (!oid) return;
        const hex = oid.toHexString();
        if (seen.has(hex)) return;
        seen.add(hex);
        ids.push(oid);
    };
    if (Array.isArray(clientSession.scopeOverrideContestIds)) {
        for (const item of clientSession.scopeOverrideContestIds) add(item);
        return ids;
    }
    if (clientSession.scopeOverrideContestId !== undefined) {
        add(clientSession.scopeOverrideContestId);
        return ids;
    }
    // Legacy row without scopeOverrideContestIds/scopeOverrideContestId: pin strictly to its original bound contestId.
    add(clientSession.contestId);
    return ids;
}

function isTemporaryExamActor(
    user: { isTemporary?: unknown },
    clientSession: any | null,
): boolean {
    return Boolean(user?.isTemporary === true || clientSession?.isTemporary === true);
}

function resolveTemporaryAllowedContestId(
    user: { isTemporary?: unknown; tempContestId?: unknown },
    clientSession: any | null,
): ObjectId | null {
    if (!isTemporaryExamActor(user, clientSession)) return null;
    return (
        asObjectIdOrNull(user?.tempContestId)
        ?? extractScopeOverrideContestIds(clientSession)[0]
        ?? asObjectIdOrNull(clientSession?.contestId)
    );
}

function hasSingleContestScopeOverride(
    tid: ObjectId,
    user: { isTemporary?: unknown; tempContestId?: unknown },
    clientSession: any | null,
): boolean {
    if (user?.isTemporary === true && asObjectIdOrNull(user.tempContestId)?.equals(tid)) {
        return true;
    }
    return extractScopeOverrideContestIds(clientSession).some((overrideTid) => overrideTid.equals(tid));
}

async function evaluateStudentExamModeContestEligibility(input: {
    domainId: string;
    tdoc: any;
    user: Handler['user'];
    now: Date;
    clientSession: any | null;
    getUserLegacyGroups: () => Promise<ReadonlySet<string>>;
    getStudentRecord: () => Promise<{ schoolId?: ObjectId; groupIds?: ObjectId[] } | null>;
    tsdoc?: any;
    rounds?: readonly any[] | null;
    preloadedCollaboratorIds?: ReadonlySet<string> | null;
    getTeacherContainerScope?: () => Promise<TeacherContainerScope>;
    preloadedTeam?: contestTeam.ContestTeamDoc | null;
    hasPreloadedTeam?: boolean;
    enforceSelectorHorizon?: boolean;
}): Promise<StudentExamModeContestEvaluation> {
    const { domainId, tdoc, user, now, clientSession } = input;
    if (!tdoc || tdoc.vigilEnabled !== true) return { eligible: false, reason: 'contest_not_found' };
    if (tdoc.domainId && tdoc.domainId !== domainId) return { eligible: false, reason: 'contest_not_found' };
    const tid = asObjectIdOrNull(tdoc.docId ?? tdoc._id);
    if (!tid) return { eligible: false, reason: 'contest_not_found' };
    const tidHex = tid.toHexString();
    const beginAt = tdoc.beginAt instanceof Date && !Number.isNaN(tdoc.beginAt.getTime()) ? tdoc.beginAt : null;
    const endAt = tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime()) ? tdoc.endAt : null;
    if (!beginAt || !endAt || beginAt.getTime() >= endAt.getTime()) {
        return { eligible: false, reason: 'not_in_window' };
    }
    const config = storedSetConfigOrNull(tdoc);
    if (config && config.publication !== 'published') return { eligible: false, reason: 'contest_not_published' };
    if (tdoc.hidden === true) return { eligible: false, reason: 'contest_hidden' };

    // Temporary accounts are strictly restricted to their single approved contest.
    if (isTemporaryExamActor(user as any, clientSession)) {
        const allowedTempTid = resolveTemporaryAllowedContestId(user as any, clientSession);
        if (!allowedTempTid || !allowedTempTid.equals(tid)) {
            return { eligible: false, reason: 'temp_user_contest_restricted' };
        }
    }

    const isCollaborator = input.preloadedCollaboratorIds !== undefined && input.preloadedCollaboratorIds !== null
        ? input.preloadedCollaboratorIds.has(tidHex)
        : await isActiveTeachCollaboratorForContestDoc(domainId, user._id, tdoc);
    if (isCollaborator) {
        return { eligible: false, reason: 'collaborator_cannot_attend' };
    }

    if (typeof contestViewerClass === 'function' && typeof teacherSeesContest === 'function') {
        const viewer = contestViewerClass(user, tdoc.rule);
        if (viewer === 'teacher' && !user.own(tdoc)) {
            const scope = input.getTeacherContainerScope
                ? await input.getTeacherContainerScope()
                : await loadTeacherContainerScope(domainId, user._id);
            if (!teacherSeesContest(scope, tdoc)) {
                return { eligible: false, reason: 'contest_not_found' };
            }
        }
    } else {
        try {
            await decideContainerVisibility(domainId, tdoc, user);
        } catch (error) {
            if (error instanceof ContestNotFoundError) return { eligible: false, reason: 'contest_not_found' };
            throw error;
        }
    }

    const boundContestId = asObjectIdOrNull(clientSession?.contestId);
    const isCurrentBound = Boolean(boundContestId && boundContestId.equals(tid));
    const hasScopeOverride = hasSingleContestScopeOverride(tid, user as any, clientSession);
    const isTempForContest = Boolean((user as any).isTemporary === true && asObjectIdOrNull((user as any).tempContestId)?.equals(tid));

    if (Array.isArray(tdoc.assign) && tdoc.assign.length > 0 && !isTempForContest) {
        const legacyGroups = await input.getUserLegacyGroups();
        if (!tdoc.assign.some((groupName: string) => legacyGroups.has(groupName))) {
            return { eligible: false, reason: 'not_assigned' };
        }
    }

    const isHomework = tdoc.rule === 'homework' || config?.purpose === 'homework';
    const hasParticipantScope = typeof contest.hasParticipantScope === 'function'
        ? contest.hasParticipantScope(tdoc)
        : (tdoc.participantScopeMode === 'schools' || tdoc.participantScopeMode === 'groups');
    if (!hasScopeOverride) {
        if (isHomework) {
            if (tdoc.participantScopeMode !== 'groups') {
                return { eligible: false, reason: 'scope_miss' };
            }
            if (!checkStudentRecordParticipantScope(tdoc, await input.getStudentRecord())) {
                return { eligible: false, reason: 'scope_miss' };
            }
        } else if (hasParticipantScope) {
            if (!checkStudentRecordParticipantScope(tdoc, await input.getStudentRecord())) {
                return { eligible: false, reason: 'scope_miss' };
            }
        }
    }

    const tsdoc = input.tsdoc !== undefined ? input.tsdoc : await contest.getStatus(domainId, tid, user._id);
    const attended = Boolean(tsdoc?.attend);
    if (tdoc._code && !attended && !isCurrentBound) {
        return { eligible: false, reason: 'invitation_required' };
    }
    const isClientFinished = typeof contest.isClientFinished === 'function'
        ? contest.isClientFinished(tsdoc)
        : Boolean(tsdoc?.clientFinishedAt);

    let role: VigilContestRoleResolution = buildVigilContestRoleResolution(tdoc, null, user._id);
    const participationMode = typeof contest.getParticipationMode === 'function'
        ? contest.getParticipationMode(tdoc)
        : (tdoc.participationMode === 'team' ? 'team' : 'individual');
    if (participationMode === 'team') {
        if (typeof contest.isTeamBatchFinalizationPending === 'function' && contest.isTeamBatchFinalizationPending(tdoc)) {
            return { eligible: false, reason: 'team_batch_not_finalized' };
        }
        const team = input.hasPreloadedTeam
            ? (input.preloadedTeam ?? null)
            : await contestTeam.getTeamByMember(domainId, tid, user._id);
        role = buildVigilContestRoleResolution(tdoc, team, user._id);
        if (!role.eligible) {
            return { eligible: false, reason: role.reason || 'active_team_required' };
        }
    }

    const nowMs = now.getTime();
    const beginMs = beginAt.getTime();
    const formalEnd = config
        ? formalSetEnd(config.settings.late, endAt)
        : (tdoc.legacyDeadline ? formalSetEnd(tdoc.legacyDeadline.late, endAt) : endAt);
    const formalEndMs = formalEnd instanceof Date && !Number.isNaN(formalEnd.getTime()) ? formalEnd.getTime() : endAt.getTime();

    const personalDeadline = resolvePersonalEffectiveDeadlineFromRecords(
        tdoc,
        config ? (input.rounds ?? null) : null,
        tsdoc ?? null,
    );
    let hasActiveExtension = false;
    if (nowMs >= formalEndMs) {
        if (config) {
            if (input.rounds !== undefined && input.rounds !== null) {
                hasActiveExtension = Boolean(
                    personalDeadline
                    && nowMs < personalDeadline.getTime()
                    && input.rounds.some((round: any) => round?.state === 'open'),
                );
            } else {
                hasActiveExtension = await hasActiveExtendedRound(tdoc, user._id, now);
            }
        } else if (tdoc.rule === 'exam') {
            hasActiveExtension = Boolean(
                personalDeadline
                && nowMs < personalDeadline.getTime()
                && isExamPaperStarted(tsdoc)
                && !isExamPaperFinalized(tsdoc),
            );
        }
    }
    const effectiveEndMs = Math.max(
        formalEndMs,
        hasActiveExtension && personalDeadline ? personalDeadline.getTime() : 0,
    );
    const ended = nowMs >= effectiveEndMs;
    const beforeMin = Number.isSafeInteger(tdoc.clientLoginBlockBeforeMinutes) && tdoc.clientLoginBlockBeforeMinutes >= 0
        ? tdoc.clientLoginBlockBeforeMinutes
        : 60;
    const entryWindowStartMs = beginMs - beforeMin * 60_000;
    const entryReadyAt = new Date(entryWindowStartMs).toISOString();
    const inWindow = (beginMs <= nowMs && nowMs < formalEndMs) || hasActiveExtension;
    const entryReady = !ended && !isClientFinished && nowMs >= entryWindowStartMs;

    if (input.enforceSelectorHorizon !== false) {
        if (ended && !isCurrentBound) return { eligible: false, reason: 'contest_ended' };
        const withinHorizon = isCurrentBound
            || inWindow
            || entryReady
            || beginMs <= nowMs + EXAM_MODE_UPCOMING_HORIZON_MS
            || entryWindowStartMs <= nowMs + EXAM_MODE_UPCOMING_HORIZON_MS;
        if (!withinHorizon) return { eligible: false, reason: 'outside_selector_horizon', entryReadyAt };
    }

    return {
        eligible: true,
        role,
        tsdoc,
        ended,
        hasScopeOverride,
        contest: {
            _id: tdoc._id ?? tid,
            docId: tid,
            title: typeof tdoc.title === 'string' && tdoc.title.trim() ? tdoc.title.trim() : '比赛',
            rule: String(tdoc.rule || ''),
            entryMode: tdoc.entryMode === 'client_required' ? 'client_required' : 'open',
            beginAt,
            endAt,
            personalEndAt: personalDeadline ? personalDeadline.toISOString() : null,
            entryReadyAt,
            approvalMode: tdoc.approvalMode === 'auto' ? 'auto' : 'strict',
            lockdownMode: !!tdoc.lockdownMode,
            networkLockdownMode: !!tdoc.networkLockdownMode,
            pids: Array.isArray(tdoc.pids) ? tdoc.pids : [],
            attended,
            isClientFinished,
            inWindow,
            entryReady,
            isCurrentBound,
        },
    };
}

function selectorContestPriority(item: StudentExamModeSelectorContest): number {
    if (item.isCurrentBound) return 0;
    if (item.inWindow && !item.isClientFinished) return 1;
    if (item.entryReady && !item.isClientFinished) return 2;
    if (!item.isClientFinished) return 3;
    return 4;
}

export async function loadStudentExamModeSelectorContests(
    handler: Pick<Handler, 'user' | 'domain' | 'session'>,
    domainId: string,
    options: { now?: Date; clientSession?: any } = {},
): Promise<StudentExamModeSelectorContest[]> {
    if (!domainId || typeof contest.getMulti !== 'function') return [];
    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    const clientSession = options.clientSession !== undefined
        ? options.clientSession
        : (await loadActiveClientSessionForHandler(handler as any, domainId)).session;
    const boundContestId = asObjectIdOrNull(clientSession?.contestId);
    const isTemporary = isTemporaryExamActor(handler.user as any, clientSession);
    const allowedTempTid = isTemporary ? resolveTemporaryAllowedContestId(handler.user as any, clientSession) : null;
    if (isTemporary && !allowedTempTid) return [];

    // 1. Bounded active/upcoming query (prevents 7-day history or full-semester future contests from truncating live exams).
    const beginUpperBound = new Date(nowMs + EXAM_MODE_QUERY_BEGIN_HORIZON_MS);
    const rawDocs: any[] = [];
    const seen = new Set<string>();
    const addCandidateDoc = (doc: any) => {
        const tid = asObjectIdOrNull(doc?.docId ?? doc?._id);
        if (!tid) return;
        const hex = tid.toHexString();
        if (seen.has(hex)) return;
        seen.add(hex);
        rawDocs.push(doc);
    };

    let probedRoundsByTid = new Map<string, any[]>();
    let probedStatusByTid = new Map<string, any>();
    let extendedTidHexes = new Set<string>();

    if (isTemporary && allowedTempTid) {
        const singleDoc = await getContestOrNull(domainId, allowedTempTid);
        if (singleDoc) addCandidateDoc(singleDoc);
    } else {
        const endedLowerBound = new Date(nowMs - EXAM_MODE_ENDED_LOOKBACK_MS);
        const [activeDocs, recentEndedDocs] = await Promise.all([
            (async () => {
                const cursor: any = contest.getMulti(domainId, {
                    vigilEnabled: true,
                    endAt: { $gte: now },
                    beginAt: { $lte: beginUpperBound },
                } as any);
                const sorted = typeof cursor?.sort === 'function' ? cursor.sort({ beginAt: 1 }) : cursor;
                const limited = typeof sorted?.limit === 'function' ? sorted.limit(100) : sorted;
                return (await limited.toArray()) as any[];
            })(),
            (async () => {
                const cursor: any = contest.getMulti(domainId, {
                    vigilEnabled: true,
                    endAt: { $gte: endedLowerBound, $lt: now },
                } as any);
                const sorted = typeof cursor?.sort === 'function' ? cursor.sort({ endAt: -1 }) : cursor;
                const limited = typeof sorted?.limit === 'function' ? sorted.limit(100) : sorted;
                return (await limited.toArray()) as any[];
            })(),
        ]);

        const endedDocsByHex = new Map<string, any>();
        const endedConfigTids: ObjectId[] = [];
        const endedLegacyExamTids: ObjectId[] = [];
        const seenEnded = new Set<string>();
        const classifyRecentEnded = (doc: any) => {
            if (!doc || doc.vigilEnabled !== true || doc.hidden === true) return;
            if (doc.domainId && doc.domainId !== domainId) return;
            const tid = asObjectIdOrNull(doc.docId ?? doc._id);
            if (!tid) return;
            const hex = tid.toHexString();
            if (seenEnded.has(hex)) return;
            const beginAt = doc.beginAt instanceof Date && !Number.isNaN(doc.beginAt.getTime()) ? doc.beginAt : null;
            const endAt = doc.endAt instanceof Date && !Number.isNaN(doc.endAt.getTime()) ? doc.endAt : null;
            if (!beginAt || !endAt || beginAt.getTime() >= endAt.getTime()) return;
            if (endAt.getTime() >= nowMs || endAt.getTime() < endedLowerBound.getTime()) return;
            const config = storedSetConfigOrNull(doc);
            if (config && config.publication !== 'published') return;
            seenEnded.add(hex);

            const formalEnd = config
                ? formalSetEnd(config.settings.late, endAt)
                : (doc.legacyDeadline ? formalSetEnd(doc.legacyDeadline.late, endAt) : endAt);
            const formalEndMs = formalEnd instanceof Date && !Number.isNaN(formalEnd.getTime()) ? formalEnd.getTime() : endAt.getTime();
            if (formalEndMs > nowMs) {
                addCandidateDoc(doc);
                return;
            }
            const participationMode = typeof contest.getParticipationMode === 'function'
                ? contest.getParticipationMode(doc)
                : (doc.participationMode === 'team' ? 'team' : 'individual');
            if (participationMode === 'team') return;
            endedDocsByHex.set(hex, doc);
            if (config !== null) endedConfigTids.push(tid);
            else if (doc.rule === 'exam') endedLegacyExamTids.push(tid);
        };

        for (const doc of activeDocs) {
            const endAt = doc?.endAt instanceof Date && !Number.isNaN(doc.endAt.getTime()) ? doc.endAt : null;
            if (endAt && endAt.getTime() < nowMs) {
                classifyRecentEnded(doc);
            } else {
                addCandidateDoc(doc);
            }
        }
        for (const doc of recentEndedDocs) classifyRecentEnded(doc);

        if (endedConfigTids.length > 0 || endedLegacyExamTids.length > 0) {
            const extensionProbe = await probeStudentActiveExtensions(
                domainId,
                handler.user._id,
                now,
                endedConfigTids,
                endedLegacyExamTids,
            );
            probedRoundsByTid = extensionProbe.probedRoundsByTid;
            probedStatusByTid = extensionProbe.probedStatusByTid;
            extendedTidHexes = extensionProbe.extendedTidHexes;
            for (const hex of extendedTidHexes) {
                const endedDoc = endedDocsByHex.get(hex);
                if (endedDoc) addCandidateDoc(endedDoc);
            }
        }

        if (boundContestId && !seen.has(boundContestId.toHexString())) {
            const cachedEnded = endedDocsByHex.get(boundContestId.toHexString());
            if (cachedEnded) {
                addCandidateDoc(cachedEnded);
            } else {
                const boundDoc = await getContestOrNull(domainId, boundContestId);
                if (boundDoc) addCandidateDoc(boundDoc);
            }
        }
    }

    if (!rawDocs.length) return [];

    // 2. Pure in-memory pre-filter BEFORE any batch DB lookups.
    const survivingTdocs: any[] = [];
    const survivingTids: ObjectId[] = [];
    const survivingConfigTids: ObjectId[] = [];
    const survivingTeamTids: ObjectId[] = [];
    let needsLegacyGroups = false;
    let needsStudentRecord = false;
    let needsTeacherScope = false;

    for (const tdoc of rawDocs) {
        if (!tdoc || tdoc.vigilEnabled !== true) continue;
        if (tdoc.domainId && tdoc.domainId !== domainId) continue;
        const tid = asObjectIdOrNull(tdoc.docId ?? tdoc._id);
        if (!tid) continue;
        const tidHex = tid.toHexString();
        if (isTemporary && (!allowedTempTid || !allowedTempTid.equals(tid))) continue;

        const beginAt = tdoc.beginAt instanceof Date && !Number.isNaN(tdoc.beginAt.getTime()) ? tdoc.beginAt : null;
        const endAt = tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime()) ? tdoc.endAt : null;
        if (!beginAt || !endAt || beginAt.getTime() >= endAt.getTime()) continue;

        const config = storedSetConfigOrNull(tdoc);
        if (config && config.publication !== 'published') continue;
        if (tdoc.hidden === true) continue;

        const isCurrentBound = Boolean(boundContestId && boundContestId.equals(tid));
        const formalEnd = config
            ? formalSetEnd(config.settings.late, endAt)
            : (tdoc.legacyDeadline ? formalSetEnd(tdoc.legacyDeadline.late, endAt) : endAt);
        const formalEndMs = formalEnd instanceof Date && !Number.isNaN(formalEnd.getTime()) ? formalEnd.getTime() : endAt.getTime();
        const beforeMin = Number.isSafeInteger(tdoc.clientLoginBlockBeforeMinutes) && tdoc.clientLoginBlockBeforeMinutes >= 0
            ? tdoc.clientLoginBlockBeforeMinutes
            : 60;
        const beginMs = beginAt.getTime();
        const entryWindowStartMs = beginMs - beforeMin * 60_000;

        if (nowMs >= formalEndMs) {
            // Globally ended contest: keep only if currently bound or hit by the indexed extension probe.
            if (!isCurrentBound && !extendedTidHexes.has(tidHex)) continue;
        } else {
            const withinHorizon = isCurrentBound
                || beginMs <= nowMs + EXAM_MODE_UPCOMING_HORIZON_MS
                || entryWindowStartMs <= nowMs + EXAM_MODE_UPCOMING_HORIZON_MS;
            if (!withinHorizon) continue;
        }

        const participationMode = typeof contest.getParticipationMode === 'function'
            ? contest.getParticipationMode(tdoc)
            : (tdoc.participationMode === 'team' ? 'team' : 'individual');
        if (participationMode === 'team') {
            if (typeof contest.isTeamBatchFinalizationPending === 'function' && contest.isTeamBatchFinalizationPending(tdoc)) {
                continue;
            }
            survivingTeamTids.push(tid);
        }

        const hasScopeOverride = hasSingleContestScopeOverride(tid, handler.user as any, clientSession);
        const isTempForContest = Boolean((handler.user as any).isTemporary === true && asObjectIdOrNull((handler.user as any).tempContestId)?.equals(tid));
        if (Array.isArray(tdoc.assign) && tdoc.assign.length > 0 && !isTempForContest) {
            needsLegacyGroups = true;
        }
        const isHomework = tdoc.rule === 'homework' || config?.purpose === 'homework';
        const hasParticipantScope = typeof contest.hasParticipantScope === 'function'
            ? contest.hasParticipantScope(tdoc)
            : (tdoc.participantScopeMode === 'schools' || tdoc.participantScopeMode === 'groups');
        if (!hasScopeOverride) {
            if (isHomework) {
                if (tdoc.participantScopeMode !== 'groups') continue;
                needsStudentRecord = true;
            } else if (hasParticipantScope) {
                needsStudentRecord = true;
            }
        }
        if (typeof contestViewerClass === 'function' && contestViewerClass(handler.user, tdoc.rule) === 'teacher' && !handler.user.own(tdoc)) {
            needsTeacherScope = true;
        }

        survivingTdocs.push(tdoc);
        survivingTids.push(tid);
        if (config) survivingConfigTids.push(tid);
    }

    if (!survivingTdocs.length) return [];

    // 3. Single O(1) batch fan-out across collaborators, container scope, userbind, status, rounds, and teams.
    const [
        preloadedCollaboratorIds,
        preloadedTeacherScope,
        statusByTid,
        batchRoundsByTid,
        teamsByTid,
        legacyGroupsSet,
        studentRecord,
    ] = await Promise.all([
        loadActiveCollaboratorContestIdsBatch(domainId, handler.user._id, survivingTids),
        needsTeacherScope ? loadTeacherContainerScope(domainId, handler.user._id) : Promise.resolve(null),
        (async () => {
            if (typeof (contest as any).getMultiStatus !== 'function') return null;
            const statusCursor = (contest as any).getMultiStatus(domainId, {
                docId: { $in: survivingTids },
                uid: handler.user._id,
            });
            if (!statusCursor || typeof statusCursor.toArray !== 'function') return null;
            const statusRows = (await statusCursor.toArray()) as any[];
            const map = new Map<string, any>(probedStatusByTid);
            for (const row of statusRows) {
                const rowTid = asObjectIdOrNull(row?.docId);
                if (rowTid) map.set(rowTid.toHexString(), row);
            }
            return map;
        })(),
        readStudentRoundsBatch(domainId, survivingConfigTids, handler.user._id),
        loadStudentTeamsBatch(domainId, survivingTeamTids, handler.user._id),
        (async (): Promise<ReadonlySet<string>> => {
            if (!needsLegacyGroups) return new Set();
            if (typeof (UserModel as any).listGroup === 'function') {
                const groups = await (UserModel as any).listGroup(domainId, handler.user._id);
                if (Array.isArray(groups)) {
                    return new Set(groups.map((g: any) => (typeof g === 'string' ? g : String(g?.name || ''))).filter(Boolean));
                }
            }
            const fallback = (handler.user as any)?.group;
            return new Set(Array.isArray(fallback) ? fallback.map(String) : []);
        })(),
        (async () => {
            if (!needsStudentRecord) return null;
            try {
                return await studentDirectory().findStudentByUserId(domainId, handler.user._id);
            } catch (error) {
                if (error instanceof StudentDirectoryUnavailableError) return null;
                throw error;
            }
        })(),
    ]);

    const mergedRoundsByTid = batchRoundsByTid ? new Map(batchRoundsByTid) : (probedRoundsByTid.size > 0 ? new Map(probedRoundsByTid) : null);
    if (mergedRoundsByTid) {
        for (const [hex, rows] of probedRoundsByTid.entries()) {
            if (!mergedRoundsByTid.has(hex)) mergedRoundsByTid.set(hex, rows);
        }
    }

    const getUserLegacyGroups = async () => legacyGroupsSet;
    const getStudentRecord = async () => studentRecord;
    const getTeacherContainerScope = preloadedTeacherScope
        ? async () => preloadedTeacherScope
        : undefined;

    const rows: StudentExamModeSelectorContest[] = [];
    for (const tdoc of survivingTdocs) {
        const tid = asObjectIdOrNull(tdoc.docId ?? tdoc._id)!;
        const tidHex = tid.toHexString();
        const evaluation = await evaluateStudentExamModeContestEligibility({
            domainId,
            tdoc,
            user: handler.user,
            now,
            clientSession,
            getUserLegacyGroups,
            getStudentRecord,
            tsdoc: statusByTid ? (statusByTid.get(tidHex) ?? null) : (probedStatusByTid.get(tidHex) ?? undefined),
            rounds: mergedRoundsByTid ? (mergedRoundsByTid.get(tidHex) ?? []) : undefined,
            preloadedCollaboratorIds,
            getTeacherContainerScope,
            preloadedTeam: teamsByTid ? (teamsByTid.get(tidHex) ?? null) : undefined,
            hasPreloadedTeam: teamsByTid !== null,
            enforceSelectorHorizon: true,
        });
        if (isEligibleExamModeContest(evaluation)) rows.push(evaluation.contest);
    }

    rows.sort((a, b) => {
        const prioDiff = selectorContestPriority(a) - selectorContestPriority(b);
        if (prioDiff !== 0) return prioDiff;
        const beginDiff = a.beginAt.getTime() - b.beginAt.getTime();
        if (beginDiff !== 0) return beginDiff;
        return a.docId.toHexString().localeCompare(b.docId.toHexString());
    });
    return rows;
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

interface ExamModeView {
    domainId: string;
    tid: string;
    uid: number;
    sessionKey: string;
    switchSession: unknown;
    previewMode: boolean;
    teamContext: ContestTeamExamModeContext | null;
}

// Request-local data for rendering only. Starts, submissions and switches check access independently.
function matchesExamView(handler: Handler, domainId: string, tid: string, view?: ExamModeView): view is ExamModeView {
    return !!view && view.domainId === domainId && view.tid === tid
        && view.uid === handler.user._id && view.sessionKey === resolveClientSessionKey(handler);
}

async function examView(handler: Handler, domainId: string, tid: ObjectId, tdoc: Tdoc, prepared?: ExamModeView) {
    if (matchesExamView(handler, domainId, tid.toHexString(), prepared)) return prepared;
    return (await ensureExamModeAccess(handler, domainId, tid, tdoc)).view;
}

function resolveClientRoundForExamMode(
    tdoc: any,
    tsdoc: any,
    examControl: StudentExamControlProjection | null | undefined,
    previewMode: boolean,
    isAdminBypass: boolean,
): { id: string; mode: 'regular' | 'supplement' } | null {
    if (previewMode || isAdminBypass) return null;
    if (storedSetConfigOrNull(tdoc) !== null) {
        if (examControl?.roundId && (examControl.roundState === 'open' || examControl.entryStage === 'supplement_answering')) {
            return {
                id: examControl.roundId,
                mode: examControl.entryStage === 'supplement_answering' ? 'supplement' : 'regular',
            };
        }
        return null;
    }
    if (tdoc?.rule === 'exam') {
        if ((examControl && examControl.roundState !== 'open')
            || !isExamPaperStarted(tsdoc)
            || isExamPaperFinalized(tsdoc)
            || isExamDraftsClearing(tsdoc)) return null;
        const roundId = legacyExamRoundId(tsdoc);
        return roundId ? { id: roundId, mode: 'regular' } : null;
    }
    return null;
}

async function decorateExamMode(
    handler: Handler,
    tdoc: any,
    section: ExamModeSection,
    contentTemplate: string,
    previewMode = false,
    teamContext: ContestTeamExamModeContext | null = null,
    examControl?: StudentExamControlProjection | null,
    view?: ExamModeView,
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
        resolvedExamControl = await loadStudentExamControlProjection({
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
    ctx.clientRound = resolveClientRoundForExamMode(tdoc, tsdoc, resolvedExamControl, previewMode, isAdminBypass);
    ctx.student = await resolveExamModeStudent(handler, tdoc.domainId);
    ctx.switchContests = handler.request?.json === true || section === 'print'
        ? []
        : await loadExamSwitchContests(handler, String(tdoc?.domainId || handler.domain?._id || ''), String(ctx.tid || ''), view);
    handler.response.body.examMode = ctx;
    if (section !== 'overview') await describeClientPage(handler);
}

async function loadExamSwitchContests(handler: Handler, domainId: string, currentTid: string, view?: ExamModeView) {
    if (!domainId) return [];
    const isAdmin = handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST);
    const activeClientSession = matchesExamView(handler, domainId, currentTid, view)
        ? view.switchSession
        : (await loadActiveClientSessionForHandler(handler, domainId)).session;
    if (isAdmin && !activeClientSession) {
        if (typeof contest.getMulti !== 'function') return [];
        const cursor: any = contest.getMulti(domainId, { vigilEnabled: true } as any);
        const sorted = typeof cursor?.sort === 'function' ? cursor.sort({ beginAt: -1 }) : cursor;
        const limited = typeof sorted?.limit === 'function' ? sorted.limit(12) : sorted;
        const tdocs = (await limited.toArray()) as any[];
        const rows: { id: string; title: string }[] = [];
        for (const item of tdocs) {
            const id = String(item?.docId || '');
            if (!id || id === currentTid) continue;
            const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : '比赛';
            rows.push({ id, title });
            if (rows.length >= 8) break;
        }
        return rows;
    }
    const eligible = await loadStudentExamModeSelectorContests(handler, domainId, { clientSession: activeClientSession });
    return eligible
        .filter((item) => item.docId.toHexString() !== currentTid && item.entryReady && !item.isClientFinished)
        .slice(0, 8)
        .map((item) => ({ id: item.docId.toHexString(), title: item.title }));
}

async function ensureExamModeAccess(
    handler: Handler | ConnectionHandler, domainId: string, tid: ObjectId, tdoc: any, requireBoundClient = false,
) {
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
    const rawClientSession = sessionKey && vg?.currentClientSession ? await vg.currentClientSession(sessionKey) : null;
    if (isAdminBypass && vg?.currentClientSession) {
        previewMode = !rawClientSession || !rawClientSession.contestId?.equals?.(tdoc.docId);
    }
    const clientSessionState = resolveActiveClientSessionStateSafe(rawClientSession, domainId, handler.user._id, tid);
    const unmatchedClientSession = !isAdminBypass && clientSessionState !== 'none' && clientSessionState !== 'bound';
    if (unmatchedClientSession || (requireBoundClient && clientSessionState !== 'bound')) {
        throw new PermissionError(PERM.PERM_ATTEND_CONTEST);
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
    } else if (!isAdminBypass && contest.isOngoing(formalPaperDoc(tdoc), tsdoc)) {
        const formal = formalPaperDoc(tdoc);
        if (!tsdoc?.attend) {
            await contest.attend(domainId, tid, handler.user._id, { subscribe: 1 });
            tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
        }
        if (tsdoc?.attend && !tsdoc.startAt && clientSessionState === 'none' && !contest.isClientRequired(formal)) {
            const control = await readExamControlSafe(domainId, tid, handler.user._id);
            if (!control?.paused && !control?.networkWait?.waiting) {
                const { startAt } = await startLegacyClock(domainId, formal, handler.user._id, contest.setStatus);
                tsdoc.startAt = startAt;
            }
        }
    }
    const view: ExamModeView = {
        domainId, tid: tid.toHexString(), uid: handler.user._id, sessionKey, previewMode, teamContext,
        switchSession: rawClientSession?.domainId === domainId && rawClientSession.uid === handler.user._id ? rawClientSession : null,
    };
    return { previewMode, tsdoc, isAdminBypass, teamContext, view };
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

function pageIdentity(handler: Handler, sid: string) {
    return { sid, domainId: handler.domain._id, uid: handler.user._id, vigilSessionId: handler.session?.examSessionId };
}

async function describeClientPage(handler: Handler) {
    const workspace = handler.response.body?.workspace;
    const section = handler.response.body?.examMode;
    if (handler.request.method !== 'get' || handler.request.json || handler.response.redirect
        || (workspace ? workspace.mode !== 'client' : !section?.enabled) || !handler.session?.examSessionId) return;
    const { session, sid } = await loadActiveClientSessionForHandler(handler, handler.domain._id);
    const identity = pageIdentity(handler, sid);
    const view = workspace ? pendingVigilPage(identity, workspace, session, handler.args.__start)
        : pendingVigilSection(identity, section, session, handler.args.__start);
    if (view) handler.response.body.vigilPage = view;
}

class ClientPageHandler extends Handler {
    async post() {
        const { session, sid } = await loadActiveClientSessionForHandler(this, this.domain._id);
        const mark = resolveVigilPage(this.request.body, pageIdentity(this, sid), session);
        if (!mark) throw new ValidationError('target_changed');
        await confirmVisiblePageOnVigil(mark);
        this.response.body = { confirmed: true, page: mark.page, trace: mark.trace };
    }
}

class PaperLayoutHandler extends PaperBaseHandler {
    examLoad?: ReturnType<typeof logExamWorkspace>;

    async after() {
        this.examLoad = logExamWorkspace(this, 'paper');
        await describeClientPage(this);
    }

    protected allowsClientOnlyView(): boolean {
        return this.request.method === 'get';
    }

    private async renderWorkspace(tdoc: Tdoc, workspace: SetWorkspaceWithControl, pdict: Record<number, Record<string, unknown>>, edition: WorkspaceEdition) {
        this.response.template = 'exam_paper.html';
        if (workspace.mode === 'client' && !workspace.urls.back) {
            workspace.urls.back = examModeHomeUrl(this);
        }
        const obscured = workspace.examControl?.obscurePaper === true;
        this.response.body = setWorkspaceResponse(tdoc, {
            workspace,
            workspaceProblems: workspace.locked === null && !obscured ? await projectAndAbsolutizeStudentPdict(this, pdict, this.tid, false, edition) : {},
            langRange: workspaceCodeLangRange(),
        });
        if (workspace.mode === 'client' && !this.request?.json) {
            const domainId = String(tdoc?.domainId || this.domain?._id || '');
            const teamContext = await resolveExamModeTeamContext(this, domainId, this.tdoc, this.examPaperAdminPreview);
            const ctx: any = examModeContext(tdoc, 'overview', 'exam_paper.html', false, teamContext);
            if (workspace.examControl) {
                ctx.examControl = workspace.examControl;
                if (workspace.examControl.effectiveDeadlineAt) ctx.endAt = workspace.examControl.effectiveDeadlineAt;
            }
            ctx.student = await resolveExamModeStudent(this, domainId);
            ctx.switchContests = await loadExamSwitchContests(this, domainId, String(ctx.tid || ''));
            this.response.body.examMode = ctx;
        }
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
            ? await loadStudentExamControlProjection({
                tdoc: this.tdoc,
                uid: this.user._id,
                now,
                tsdoc: this.tsdoc ?? null,
                invitationRequired: !!this.tdoc._code && !this.tsdoc?.attend,
                statusUrl: controlStatusUrl(this, 'paper', this.tid),
            })
            : null;
        const obscuredByControl = examControl?.obscurePaper === true;
        const paperStarted = isExamPaperStarted(this.tsdoc);
        const paperFinalized = isExamPaperFinalized(this.tsdoc);
        const legacyFormalEnd = formal.endAt instanceof Date && !Number.isNaN(formal.endAt.getTime()) ? formal.endAt : null;
        const legacyBeforeFormalEnd = legacyFormalEnd !== null && now.getTime() < legacyFormalEnd.getTime();
        const studentHasActiveRound = !this.examPaperAdminPreview && (!legacyBeforeFormalEnd || contest.isDone(this.tdoc, this.tsdoc))
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        const canViewPaper = !obscuredByControl && !isExamDraftsClearing(this.tsdoc)
            && (!this.clientOnlyView || (!legacyBeforeFormalEnd && !studentHasActiveRound))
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
        const postContestViewClosed = contest.isDone(this.tdoc, this.tsdoc)
            && !allowsPostContestView(this.tdoc)
            && !this.examPaperAdminPreview
            && !studentHasActiveRound;
        const draftFacts = paperDraftFacts(canViewPaper ? await this.readLegacyExamDrafts() : []);
        const messages = workspaceMessages(await contest.getMultiClarification(domainId, this.tid, this.user._id),
            this.user._id, this.tdoc.rule, workspaceProblemRows);
        const studentRow = await resolveExamModeStudent(this, domainId);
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
            canVerify: canManage || Boolean(this.teachAccess?.canVerify),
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
        const workspaceWithControl = attachExamControlToWorkspace(workspace, examControl);
        await this.renderWorkspace({ ...formal, endAt: examPaperPersonalEnd(formal, this.tsdoc) }, workspaceWithControl, obscuredByControl ? {} : pdict, edition);
    }

    async getConfigured() {
        const domainId = this.domain._id;
        const config = storedSetConfigOrNull(this.tdoc);
        if (!config) throw new ValidationError('setConfig');
        const now = new Date();
        const configuredFormalEnd = this.tdoc.endAt instanceof Date && !Number.isNaN(this.tdoc.endAt.getTime())
            ? formalSetEnd(config.settings.late, this.tdoc.endAt)
            : null;
        const mode: SetWorkspace['mode'] = this.examPaperAdminPreview ? 'preview'
            : await boundPaperClientSession(this) ? 'client' : 'browser';
        const afterDeadline = await resolveContestAfterDeadline(domainId, this.tid, now, this.tdoc, {
            latch: mode !== 'preview',
        });
        const afterDeadlineAt = afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt;
        const studentHasActiveRound = mode !== 'preview' && !this.clientOnlyView && configuredFormalEnd !== null && now >= configuredFormalEnd
            ? await hasActiveExtendedRound(this.tdoc, this.user._id, now)
            : false;
        const postContestViewClosed = mode !== 'preview'
            && (this.clientOnlyView || (configuredFormalEnd !== null && now >= configuredFormalEnd && !allowsPostContestView(this.tdoc) && !studentHasActiveRound));
        const invitationRequired = mode !== 'preview' && !!this.tdoc._code && !this.tsdoc?.attend;
        const canAttend = invitationRequired && (configuredFormalEnd === null || now.getTime() < configuredFormalEnd.getTime());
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
            : official?.examControl ?? await loadStudentExamControlProjection({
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
            drafts: new Map(), journal: new Map(),
            ...setWorkspaceState(official), paperFacts: null,
            canAttend, invitationRequired, canVerify: canManage || Boolean(this.teachAccess?.canVerify), canUnrank: false, canShowScoreboard: showRanking,
            postContestPracticeOpen: practiceEligible,
            postContestViewClosed,
            virtualAvailable: false, canClarify,
            team: workspaceTeamOf(this.officialTeam, this.user._id),
            announcements: messages.announcements, clarifications: messages.clarifications,
            student: workspaceStudentName(await resolveExamModeStudent(this, domainId), this.user.uname),
            urls: buildWorkspaceUrls(this.url.bind(this), {
                mode, kind, tid: this.tid, uid: this.user._id, overview: 'paper_layout', canManage,
                teachType: teachTypeOfContestRule(this.tdoc.rule), showScoreboard: showRanking, canClarify,
                allowPrint: !!this.tdoc.allowPrint, canAttend, practiceOpen: practiceEligible, virtualAvailable: false,
                teamAcm: this.officialTeam !== null, submitByKind: false, useRoundRoutes: true,
            }),
        });
        if (config.purpose !== 'contest') workspace.urls.practice = await setPracticeLink(this, this.tdoc, mode === 'browser');
        const workspaceWithControl = attachExamControlToWorkspace(workspace, examControl);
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
            const examControl = await loadStudentExamControlProjection({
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
            const remember = await requireReady(domainId, this.tid.toHexString(), this.user._id, {
                roundId: startIntent === 'resume' ? legacyExamRoundId(latest) : null, roundNo: examAttemptsUsed(latest) + 1,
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
            if (remember) await remember({ roundId: legacyExamRoundId(latest), roundNo: examAttemptsUsed(latest) + 1 });
            return { tsdoc: latest, formal: formalDoc, intent: startIntent };
        });
        this.tdoc = formal;
        this.tsdoc = tsdoc;
        await OplogModel.log(this, 'paper.start', { tid: this.tid, startAt: tsdoc.startAt, intent });
        if (this.session?.examSessionId) {
            const { syncOpenedVigilRound } = require('./vigil-integration') as typeof import('./vigil-integration');
            await syncOpenedVigilRound(this, this.tid, examAttemptsUsed(tsdoc) + 1);
        }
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
        finishOperationId?: string;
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
                ...(options.finishOperationId && { finishOperationId: options.finishOperationId }),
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
        const rids = await finalizeLegacyExam(
            domainId, tid, uid, current, existing, options.meta, finalCloseReason, options.finishOperationId,
        );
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
    finishOperationId?: string,
): Promise<ObjectId[]> {
    if (existing?.paperFinalizedAt instanceof Date && !Number.isNaN(existing.paperFinalizedAt.getTime())) {
        return [];
    }

    const drafts = await PaperDraftModel.getDraftsForUser(domainId, tid, uid, existing);
    const pdict: Record<number, any> = {};
    const paperPids = examPaperPidsOrThrow(tdoc, existing);
    const drawEnabled = isExamPaperDrawEnabled(tdoc);
    const loaded = await loadPaperProblemsBatch(tdoc.domainId, paperPids);
    for (const pid of paperPids) {
        const pdoc = loaded.get(pid);
        if (!pdoc) {
            if (drawEnabled) {
                throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
            }
            continue;
        }
        pdict[pid] = pdoc;
    }
    const rids: ObjectId[] = [];
    const manualRids = new Set<string>();
    for (const draft of drafts) {
        const recordMeta = { ...(meta ? { meta } : {}), legacyDraftAcceptedAt: draft.contentAcceptedAt ?? draft.updatedAt };
        const pdoc = pdict[draft.pid];
        if (!pdoc) continue;
        const config = parsedProblemConfig(pdoc);
        const type = config?.type || 'default';
        // A confirmed client exit grades saved answers. Code requires its own explicit submission.
        if (finishOperationId && type !== 'objective') continue;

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
        { $set: {
            paperFinalizedAt, examAttemptsUsed: examAttemptsUsedNext, closeReason,
            ...(finishOperationId && { finishOperationId }),
        } },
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
        if (this.session?.examSessionId) throw new ValidationError('finish_confirmation_required');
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
        const vigilOutcome = await this.closeVigilClientSession(domainId);
        const closedVigilSession = vigilOutcome.closed;
        await OplogModel.log(this, 'paper.finalize', { tid: this.tid, count: rids.length });
        this.response.body = {
            rids,
            count: rids.length,
            closedVigilSession,
            ...(vigilOutcome.unboundToSelector
                ? { unboundToSelector: true, redirect: vigilOutcome.redirect }
                : {}),
        };
    }

    private async closeVigilClientSession(domainId: string): Promise<{ closed: boolean; unboundToSelector: boolean; redirect: string | null }> {
        const vg = getVigilGuardModel();
        if (!vg?.currentClientSession) return { closed: false, unboundToSelector: false, redirect: null };
        const sid = resolveClientSessionKey(this as any);
        const sess = await vg.currentClientSession(sid);
        if (!sess) return { closed: false, unboundToSelector: false, redirect: null };
        if (sess.domainId !== domainId || sess.uid !== this.user._id || !asObjectIdOrNull(sess.contestId)?.equals(this.tid)) {
            return { closed: false, unboundToSelector: false, redirect: null };
        }
        let vigilUnbound = false;
        try {
            const isTemporary = isTemporaryExamActor(this.user as any, sess);
            if (!isTemporary) {
                const remainingContests = await loadStudentExamModeSelectorContests(this, domainId, {
                    now: new Date(),
                    clientSession: sess,
                });
                const otherEligible = remainingContests.filter(
                    (item) => item.docId.toHexString() !== this.tid.toHexString() && !item.isClientFinished,
                );
                if (otherEligible.length > 0) {
                    const remainingContestIds = otherEligible.map((item) => item.docId.toHexString());
                    await contest.markClientFinished(domainId, this.tid, this.user._id, {
                        reason: 'submitted',
                        sessionId: sess.vigilSessionId,
                        machineId: sess.machineId || '',
                    });
                    await vg.invalidateLockoutCache?.(domainId, this.user._id);
                    let unbindFailureReason = 'unbind_rejected';
                    let unboundEpoch: number | undefined;
                    try {
                        const unbindResult = await unbindContestOnVigil({
                            sessionId: sess.vigilSessionId,
                            ojDomainId: domainId,
                            expectedContestId: this.tid.toHexString(),
                            ojUserId: this.user._id,
                            remainingContestIds,
                        });
                        if (unbindResult.status === 'unbound') {
                            vigilUnbound = true;
                            unboundEpoch = unbindResult.bindingEpoch;
                        } else if (unbindResult.reason === 'pending_switch') {
                            await OplogModel.log(this, 'vigil.session_unbind_pending', { tid: this.tid, sessionId: sess.vigilSessionId });
                            return { closed: false, unboundToSelector: false, redirect: null };
                        } else {
                            unbindFailureReason = unbindResult.reason || 'unbind_rejected';
                        }
                    } catch (unbindError: any) {
                        unbindFailureReason = unbindError?.message || String(unbindError);
                    }
                    if (vigilUnbound) {
                        const preservedOverrides = extractScopeOverrideContestIds(sess);
                        const rebound = await callRebindVigilClientSessionContest({
                            sid,
                            vigilSessionId: sess.vigilSessionId,
                            domainId,
                            uid: this.user._id,
                            contestId: null,
                            expectedContestId: this.tid,
                            expectedBindingEpoch: sess.bindingEpoch,
                            bindingEpoch: unboundEpoch,
                            scopeOverrideContestIds: preservedOverrides,
                        });
                        if (rebound.rebound) {
                            if ((this as any).session && typeof (this as any).session === 'object') {
                                delete (this as any).session.examContestId;
                            }
                            await OplogModel.log(this, 'vigil.session_unbound_to_selector', {
                                tid: this.tid,
                                sessionId: sess.vigilSessionId,
                                closeReason: 'submitted',
                                remainingEligibleCount: otherEligible.length,
                            });
                            return { closed: false, unboundToSelector: true, redirect: examModeHomeUrl(this) };
                        }
                        unbindFailureReason = 'local_rebind_cas_failed';
                        logger.warn(
                            'Vigil session unbound on Vigil but local CAS rebind failed; closing unbound session domain=%s tid=%s uid=%d sessionId=%s',
                            domainId,
                            this.tid.toHexString(),
                            this.user._id,
                            sess.vigilSessionId,
                        );
                    }
                    await OplogModel.log(this, 'vigil.session_unbind_failed', {
                        tid: this.tid,
                        sessionId: sess.vigilSessionId,
                        reason: unbindFailureReason,
                        vigilUnbound,
                    });
                }
            }
            const closeContestId = vigilUnbound ? '' : this.tid.toString();
            await closeSessionOnVigil(closeContestId, sess.vigilSessionId, 'submitted', {
                ojDomainId: domainId,
                throwOnError: true,
            });
            await vg.deleteClientSessionByVigilSessionId?.(sess.vigilSessionId);
            if ((this as any).session && typeof (this as any).session === 'object') {
                delete (this as any).session.examContestId;
            }
            await OplogModel.log(this, 'vigil.session_close_requested', {
                tid: this.tid,
                sessionId: sess.vigilSessionId,
                closeReason: 'submitted',
                closeContestId,
                afterUnbindCasMismatch: vigilUnbound,
            });
            return { closed: true, unboundToSelector: false, redirect: null };
        } catch (e: any) {
            const closeContestId = vigilUnbound ? '' : this.tid.toString();
            logger.warn(
                'Failed to close Vigil session during paper finalize domain=%s tid=%s uid=%d sessionId=%s closeContestId=%s vigilUnbound=%s error=%o',
                domainId,
                this.tid.toHexString(),
                this.user._id,
                sess.vigilSessionId,
                closeContestId || '<unbound>',
                String(vigilUnbound),
                e,
            );
            await OplogModel.log(this, 'vigil.session_close_failed', {
                tid: this.tid,
                sessionId: sess.vigilSessionId,
                closeContestId,
                vigilUnbound,
                error: e?.message || String(e),
            });
            return { closed: false, unboundToSelector: false, redirect: null };
        }
    }
}

// ─── GET /exam-mode — home (eligible exams card grid) ────────────────────

class ExamModeHomeHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    /**
     * /exam-mode exam selector home:
     *   - Admins without an active Vigil client session see vigilEnabled
     *     contests they can preview directly.
     *   - Students (and anyone inside a Vigil client session) receive the
     *     authoritative list of eligible exams in this domain and enter via
     *     POST /api/exam-mode/select.
     */
    async get(_args: { domainId?: string }) {
        const authoritativeDomainId = String(this.domain?._id);
        const isAdmin = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        const { session: activeClientSession } = await loadActiveClientSessionForHandler(this as any, authoritativeDomainId);
        const hasClientSession = Boolean(activeClientSession);
        const page = hasClientSession && this.session?.examSessionId
            ? pendingVigilPage(pageIdentity(this, resolveClientSessionKey(this)), null, activeClientSession, this.args.__start)
            : null;
        const currentContestId = asObjectIdOrNull(activeClientSession?.contestId)?.toHexString() ?? null;

        let contests: any[] = [];
        if (isAdmin && !hasClientSession) {
            const cursor = contest
                .getMulti(authoritativeDomainId, { vigilEnabled: true } as any)
                .sort({ beginAt: -1 })
                .limit(50);
            const tdocs = await cursor.toArray();
            const now = Date.now();
            contests = tdocs.map((t: any) => {
                const validBegin = t.beginAt instanceof Date && !Number.isNaN(t.beginAt.getTime());
                const validEnd = t.endAt instanceof Date && !Number.isNaN(t.endAt.getTime());
                const beforeMin = Number.isSafeInteger(t.clientLoginBlockBeforeMinutes) && t.clientLoginBlockBeforeMinutes >= 0
                    ? t.clientLoginBlockBeforeMinutes
                    : 60;
                const entryWindowStartMs = validBegin ? t.beginAt.getTime() - beforeMin * 60_000 : null;
                const inWindow = validBegin && validEnd && t.beginAt.getTime() <= now && now <= t.endAt.getTime();
                const entryReady = validBegin && validEnd && entryWindowStartMs !== null && entryWindowStartMs <= now && now <= t.endAt.getTime();
                return {
                    _id: t._id,
                    docId: t.docId,
                    title: t.title,
                    rule: t.rule,
                    entryMode: t.entryMode || 'open',
                    beginAt: t.beginAt,
                    endAt: t.endAt,
                    personalEndAt: null,
                    entryReadyAt: entryWindowStartMs !== null ? new Date(entryWindowStartMs).toISOString() : null,
                    approvalMode: t.approvalMode || 'strict',
                    lockdownMode: !!t.lockdownMode,
                    networkLockdownMode: !!t.networkLockdownMode,
                    pids: t.pids || [],
                    attended: false,
                    isClientFinished: false,
                    inWindow,
                    entryReady,
                    isCurrentBound: false,
                };
            });
        } else {
            contests = await loadStudentExamModeSelectorContests(this, authoritativeDomainId, {
                clientSession: activeClientSession,
            });
        }

        this.response.template = 'exam_mode_home.html';
        const student = await resolveExamModeStudent(this, authoritativeDomainId);
        this.response.body = {
            // legacy field for the existing ui-next `/exam-mode` page; tracks
            // the renamed "contests" view (all rules) — old name retained
            // for backward-compat with template references.
            exams: contests,
            ...(page ? { vigilPage: page } : {}),
            contests,
            isAdmin,
            hasClientSession,
            currentContestId,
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
    const formal = formalPaperDoc(tdoc);
    if (contest.isNotStarted(formal)) return manager;
    if (!tsdoc?.attend && !contest.isDone(formal)) return manager;
    if (contest.isDone(formal, tsdoc) && !allowsPostContestView(formal) && !manager && !studentHasActiveRound) return false;
    const hours = formal.duration;
    const timed = typeof hours === 'number' && Number.isFinite(hours) && hours > 0;
    if (timed && !contest.isDone(formal, tsdoc) && !(tsdoc?.startAt instanceof Date)) return false;
    return true;
}

async function renderBoundHomeworkExamMode(handler: Handler, domainId: string, tid: ObjectId, tdoc: any) {
    const now = new Date();
    const formal = formalPaperDoc(tdoc);
    const tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    const isAdminBypass = handler.user.own(formal)
        || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST)
        || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (!isAdminBypass && contest.isClientRequired(formal) && contest.isClientFinished(tsdoc) && !contest.isDone(formal)) {
        throw new ContestClientFinishedError();
    }
    const manager = canManageWorkspaceContainer(handler.user, formal);
    const studentHasActiveRound = contest.isDone(formal, tsdoc) && !manager && !isAdminBypass
        ? await hasActiveExtendedRound(formal, handler.user._id, now)
        : false;
    const examControl = !manager && !isAdminBypass
        ? await loadStudentExamControlProjection({
            tdoc,
            uid: handler.user._id,
            now,
            tsdoc: tsdoc ?? null,
            invitationRequired: !!tdoc._code && !tsdoc?.attend,
            explicitClientStart: true,
            statusUrl: controlStatusUrl(handler, 'paper', tid),
        })
        : null;
    const obscuredByControl = examControl?.obscurePaper === true;
    const open = !obscuredByControl && (manager || isAdminBypass || !!tsdoc?.startAt) && homeworkStatementsOpen(formal, tsdoc, manager, studentHasActiveRound);
    const pids = (Array.isArray(formal.pids) ? formal.pids : []).filter((pid: unknown): pid is number => (
        typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    ));
    const pdict: Record<number, any> = {};
    if (open) {
        // A client can check in before the homework opens. Bind its first visible paper here.
        if (pids.length && !manager && !isAdminBypass && tsdoc?.attend === 1
            && !examControl?.paused && !examControl?.networkWait.waiting
            && !await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, formal)) {
            await openLegacyPaperOnEntry(domainId, formal, tsdoc, handler.user._id, contest);
        }
        const loaded = await loadPaperProblemsBatch(domainId, pids);
        for (const pid of pids) {
            const pdoc = loaded.get(pid);
            if (!pdoc) continue;
            pdoc.config = parsedProblemConfig(pdoc);
            pdict[pid] = pdoc;
        }
    }
    const edition = await workspaceEdition(formal, handler.user._id, manager ? null : tsdoc, null, open ? pids : []);
    const projected = open ? await projectAndAbsolutizeStudentPdict(handler, pdict, formal.docId, false, edition) : {};
    const rows = edition.pids.filter((pid) => pdict[pid]).map((pid) => workspaceProblemInput(pid, pdict[pid], edition.views));
    const problems = await scoreWorkspaceProblems(ProblemModel, domainId, formal, rows);
    const showRanking = (await contest.canShowScoreboardForUser.call(handler, formal, true));
    const postContestViewClosed = contest.isDone(formal, tsdoc) && !allowsPostContestView(formal) && !manager && !studentHasActiveRound;
    const activeCollaborator = !isAdminBypass && !manager
        && await isActiveTeachCollaboratorForContestDoc(domainId, handler.user._id, formal);
    const homeworkFormalEnd = formal.endAt instanceof Date && !Number.isNaN(formal.endAt.getTime())
        ? formal.endAt
        : null;
    if (shouldRecordGenuineExamEntry({
        uid: handler.user._id,
        isStaffOrCollaborator: isAdminBypass || manager || activeCollaborator,
        clientOnlyView: false,
        invitationRequired: !!formal._code && !tsdoc?.attend,
        postContestViewClosed,
        alreadyStartedOrHasRound: tsdoc?.startAt instanceof Date,
        formalEndAt: homeworkFormalEnd,
        now,
    })) {
        await recordGenuineExamEntry(domainId, tid, handler.user._id, now);
    }
    const content = typeof formal.content === 'string' ? formal.content : '';
    const workspace = buildSetWorkspace({
        kind: 'homework',
        tdoc: { ...formal, content },
        tsdoc: tsdoc ?? null,
        now,
        mode: 'client',
        problems,
        drafts: new Map(),
        journal: workspaceJournal(formal, tsdoc),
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
            tid: formal.docId,
            uid: handler.user._id,
            overview: 'exam_mode_entry',
            canManage: manager,
            teachType: teachTypeOfContestRule(formal.rule),
            showScoreboard: showRanking,
            canClarify: false,
            allowPrint: !!formal.allowPrint,
            canAttend: false,
            practiceOpen: false,
            virtualAvailable: false,
            teamAcm: false,
            submitByKind: false,
            useRoundRoutes: storedSetConfigOrNull(formal) !== null,
        }),
    });
    const workspaceWithControl = attachExamControlToWorkspace(workspace, examControl);
    const statementsOpen = workspaceWithControl.locked === null && !obscuredByControl;
    const visiblePdict = statementsOpen ? projected : {};
    handler.response.body = {
        tdoc: formal,
        pdict: visiblePdict,
        workspace: workspaceWithControl,
        workspaceProblems: visiblePdict,
        langRange: workspaceCodeLangRange(),
        previewMode: false,
        currentUserId: handler.user._id,
        page_name: 'homework_workspace',
    };
    await decorateExamMode(handler, formal, 'overview', 'contest_workspace.html', false, null, examControl);
    handler.response.template = 'set_workspace.html';
}

interface ExamLoadGate {
    isValidClientSessionForContest(key: string, domainId: string, contestId: ObjectId, uid: number): Promise<boolean>;
}

/** Legacy contests have no RoundDoc. Entering the waiting room must not issue the paper or start a timer. */
class ExamModeStartHandler extends Handler {
    @param('tid', Types.ObjectId)
    async post(_domainId: string, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const domainId = this.domain._id;
        const uid = this.user._id;
        const expectedControlVersion = parseOptionalExpectedControlVersion(this.request.body, this.request.query);
        const startAt = await withLegacyExamParticipant(domainId, tid, uid, async () => {
            const tdoc = await contest.get(domainId, tid);
            if (!tdoc || tdoc.domainId !== domainId || tdoc.rule === 'exam' || tdoc.setConfig) throw new ValidationError('contest');
            contest.requirePublishedForStudent(tdoc, false);
            const formal = formalPaperDoc(tdoc);
            const { tsdoc, isAdminBypass, previewMode } = await ensureExamModeAccess(this, domainId, tid, tdoc, true);
            const live = tsdoc?.startAt ? contest.isOngoing(formal, tsdoc) : contest.isOngoing(formal);
            if (isAdminBypass || previewMode || !tsdoc?.attend || !live) throw new ValidationError('startAt');
            const control = require('../model/exam-control') as typeof import('../model/exam-control');
            await control.assertParticipantCanOpenRound(domainId, tid, uid, { expectedControlVersion });
            const remember = await requireReady(domainId, tid.toHexString(), uid, { roundId: legacyExamRoundId(tsdoc), roundNo: 1 });
            const start = tsdoc.startAt ?? (await startLegacyClock(domainId, formal, uid, contest.setStatus)).startAt;
            if (remember) await remember({ roundId: legacyExamRoundId({ startAt: start }), roundNo: 1 });
            return start;
        });
        await OplogModel.log(this, 'exam_mode.start', { tid, startAt });
        const { syncOpenedVigilRound } = require('./vigil-integration') as typeof import('./vigil-integration');
        await syncOpenedVigilRound(this, tid, 1);
        this.response.body = { started: true, startAt };
    }
}

class ExamModeEntryHandler extends Handler {
    examLoad?: ReturnType<typeof logExamWorkspace>;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    async after() {
        this.examLoad = logExamWorkspace(this, 'entry');
        await describeClientPage(this);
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
        const { session: activeClientSession } = await loadActiveClientSessionForHandler(this as any, authoritativeDomainId);
        const isGlobalAdmin = this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (!isGlobalAdmin && activeClientSession && !asObjectIdOrNull(activeClientSession.contestId)?.equals(tid)) {
            this.response.redirect = examModeHomeUrl(this);
            return;
        }
        const tdoc = await contest.get(authoritativeDomainId, tid);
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
            ? await loadStudentExamControlProjection({
                tdoc,
                uid: this.user._id,
                now,
                tsdoc: tsdoc ?? null,
                invitationRequired: !!tdoc._code && !tsdoc?.attend,
                isTeamMember: teamContext?.teamRole === 'member',
                explicitClientStart: true,
                statusUrl: controlStatusUrl(this, 'paper', tid),
            })
            : null;
        const obscuredByControl = examControl?.obscurePaper === true;
        const hideProblemsBeforeStart = ((!tsdoc?.startAt || contest.isNotStarted(tdoc)) && !isAdminBypass) || obscuredByControl;
        const workspaceTdoc = hideProblemsBeforeStart ? { ...tdoc, pids: [], allowPrint: false } : tdoc;

        // Resolve problem dict so the workspace can render the problem list inline.
        const pdict: Record<number, any> = {};
        if (!hideProblemsBeforeStart) {
            const pids = (tdoc.pids as number[]) || [];
            const loaded = await loadPaperProblemsBatch(authoritativeDomainId, pids);
            for (const pid of pids) {
                const pdoc = loaded.get(pid);
                if (!pdoc) continue;
                pdoc.config = parsedProblemConfig(pdoc);
                pdict[pid] = pdoc;
            }
        }

        const edition = await workspaceEdition(tdoc, this.user._id, previewMode ? null : tsdoc, null, hideProblemsBeforeStart ? [] : tdoc.pids);
        const projectedPdict = await projectAndAbsolutizeStudentPdict(this, pdict, tdoc.docId, false, edition);
        const mode: SetWorkspace['mode'] = previewMode ? 'preview' : 'client';
        const teachType = teachTypeOfContestRule(tdoc.rule);
        const canManage = canManageWorkspaceContainer(this.user, tdoc);
        const teachAccess = !canManage && (isAdminBypass || previewMode)
            ? await resolveTeachCapabilitiesForContestDoc(authoritativeDomainId, this.user as any, tdoc)
            : null;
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
            canVerify: canManage || Boolean(teachAccess?.canVerify),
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
        const workspaceWithControl = attachExamControlToWorkspace(workspace, examControl);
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
        const canManageContest =
            isAdminBypass
            || previewMode
            || Boolean(this.teachAccess?.canView)
            || this.user.own(this.tdoc)
            || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        if (!canManageContest && (contest.isNotStarted(this.tdoc) || (!tsdoc?.attend && !contest.isDone(this.tdoc)))) {
            bounceExamOverview(this, tid);
            return;
        }
        const examControl = !isAdminBypass && !previewMode
            ? await loadStudentExamControlProjection({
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
        const { previewMode, tsdoc, isAdminBypass, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.tsdoc = tsdoc;
        const canManageContest =
            isAdminBypass
            || previewMode
            || Boolean(this.teachAccess?.canView)
            || this.user.own(this.tdoc)
            || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        if (!canManageContest && (contest.isNotStarted(this.tdoc) || (!tsdoc?.attend && !contest.isDone(this.tdoc)))) {
            bounceExamOverview(this, tid);
            return;
        }
        const examControl = !isAdminBypass && !previewMode
            ? await loadStudentExamControlProjection({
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
        await super.get(authoritativeDomainId, tid);
        await decorateExamMode(this, this.tdoc, 'announcements', 'exam_announcements.html', previewMode, teamContext, examControl);
    }
}

class ExamModeProblemDetailHandler extends ProblemDetailHandler {
    private examModeAccess?: ExamModeView;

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
        this.examModeAccess = access.view;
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
            bounceExamOverview(this, tid);
            return;
        }
        if (!isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadStudentExamControlProjection({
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
        const view = await examView(this, authoritativeDomainId, tid, this.tdoc, this.examModeAccess);
        await decorateExamMode(this, this.tdoc, 'problems', 'problem_detail.html', view.previewMode, view.teamContext, undefined, view);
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
    private examModeAccess?: ExamModeView;

    @param('tid', Types.ObjectId)
    async prepare(_args: { domainId?: string }, tid: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        const authoritativeDomainId = this.authoritativeDomainId();
        const access = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.examModeAccess = access.view;
        const { tsdoc } = access;
        this.tsdoc = tsdoc;
        if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !tsdoc?.attend) {
            bounceExamOverview(this, tid);
            return;
        }
        if (!access.isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadStudentExamControlProjection({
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
        const view = await examView(this, this.authoritativeDomainId(), tid, this.tdoc, this.examModeAccess);
        await decorateExamMode(this, this.tdoc, 'print', 'contest_print.html', view.previewMode, view.teamContext, undefined, view);
    }
}

class ExamModeProblemSubmitHandler extends ProblemSubmitHandler {
    private examModeAccess?: ExamModeView;

    @route('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, pid: number | string, tid?: ObjectId) {
        tid = resolveAuthoritativeRouteTid(this, tid);
        if (!tid) throw new NotFoundError(localizedErrorText`Contest`);
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const access = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.examModeAccess = access.view;
        const { tsdoc, isAdminBypass } = access;
        this.tsdoc = tsdoc;
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            bounceExamOverview(this, tid);
            return;
        }
        if (!isAdminBypass && !access.previewMode && this.tdoc) {
            const examControl = await loadStudentExamControlProjection({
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
        const view = await examView(this, this.authoritativeDomainId(), tid, this.tdoc, this.examModeAccess);
        await decorateExamMode(this, this.tdoc, 'problems', 'problem_submit.html', view.previewMode, view.teamContext, undefined, view);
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
        this.response.redirect = examModeDiscussionDetailUrl(this, tid, did);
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

// ─── Exam-mode shell contest selection APIs ──────────────────────────────

function localizedSelectRejectMessage(reason: string): string {
    switch (reason) {
        case 'client_session_required':
            return '请通过监考客户端登录后再选择考试。';
        case 'invalid_machine_id':
            return '客户端设备标识缺失，请重新登录监考客户端。';
        case 'temp_user_contest_restricted':
            return '临时考试账号仅限进入已批准的指定场次。';
        case 'switch_push_failed':
            return '切换考试命令未能送达客户端，请保持客户端在线后重试。';
        case 'invalid_contest_id':
            return '考试编号无效。';
        case 'invalid_request_id':
            return '缺少审批请求编号。';
        case 'contest_not_found':
        case 'contest_not_published':
        case 'contest_hidden':
            return '未找到该考试或考试尚未开放。';
        case 'collaborator_cannot_attend':
            return '你是本场考试的协作者，不能以正式学生身份参加。';
        case 'not_assigned':
        case 'scope_miss':
            return '你不在本场考试允许的参赛范围内。';
        case 'invitation_required':
            return '本场考试需要邀请码，请先完成报名。';
        case 'student_finished':
            return '你已在客户端主动结束本场考试，不能再次进入。如需重进请联系监考老师重置。';
        case 'contest_ended':
            return '该场考试已结束。';
        case 'not_in_window':
        case 'outside_selector_horizon':
            return '该场考试尚未开放入场，请等待开放后再进入。';
        case 'active_team_required':
            return '你尚未加入本场团队赛的有效队伍。';
        case 'team_batch_not_finalized':
            return '本场团队赛分队尚未定版，请联系考务。';
        case 'client_protocol_too_old':
            return '当前监考客户端版本过低，请更新后再进入本场团队赛。';
        case 'session_not_found':
        case 'session_not_active':
        case 'session_id_required':
        case 'session_rebind_failed':
            return '客户端考试会话已失效，请重新登录监考客户端。';
        case 'request_not_found':
            return '未找到对应的入场审批记录，请重新发起申请。';
        case 'rejected_by_proctor':
            return '监考老师已驳回你的入场申请。';
        case 'switch_endpoint_ineligible':
            return '当前终端不符合本场考试准入或换机条件。';
        case 'vigil_unavailable':
            return '监考服务暂时不可用，请稍后重试或联系监考老师。';
        default:
            return '暂时无法进入该场考试，请联系监考老师。';
    }
}

function selectRejection(
    status: number,
    reason: string,
    message?: string | null,
    extra: Record<string, unknown> = {},
): { ok: false; status: number; body: Record<string, unknown> } {
    return {
        ok: false,
        status,
        body: {
            ok: false,
            status: 'rejected',
            reason,
            message: message && message.trim() ? message.trim() : localizedSelectRejectMessage(reason),
            ...extra,
        },
    };
}

function selectErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof ValidationError) {
        const paramMsg = Array.isArray((error as any).params) ? (error as any).params[2] : undefined;
        if (typeof paramMsg === 'string' && paramMsg.trim()) return paramMsg.trim();
        if (paramMsg && typeof paramMsg === 'object' && typeof (paramMsg as any).text === 'string' && (paramMsg as any).text.trim()) {
            return (paramMsg as any).text.trim();
        }
    }
    if (error instanceof Error && error.message && error.message.trim()) {
        return error.message.trim();
    }
    return fallback;
}

async function completeLocalContestBinding(input: {
    handler: Handler;
    sid: string;
    session: any;
    domainId: string;
    tid: ObjectId;
    tdoc: any;
    role: VigilContestRoleResolution;
    hasScopeOverride: boolean;
    vigilResult: Extract<VigilSelectContestResult, { status: 'bound' }>;
}): Promise<{ ok: true; status: 200; body: Record<string, unknown> } | { ok: false; status: number; body: Record<string, unknown> }> {
    const { handler, sid, session, domainId, tid, tdoc, role, vigilResult } = input;
    const tidHex = tid.toHexString();
    const uid = handler.user._id;
    if (vigilResult.ojContestId.toLowerCase() !== tidHex || vigilResult.sessionId !== session.vigilSessionId) {
        return selectRejection(503, 'vigil_unavailable', '监考服务返回的场次或会话标识不匹配，请重试。');
    }
    if (role.participationMode === 'team') {
        const protocolVersion = Number.isSafeInteger(session.clientProtocolVersion) ? session.clientProtocolVersion : 0;
        if (!role.eligible) {
            return selectRejection(403, role.reason || 'active_team_required');
        }
        if (protocolVersion < role.minClientProtocolVersion) {
            return selectRejection(426, 'client_protocol_too_old');
        }
        if (vigilResult.teamRole && vigilResult.teamRole !== role.role) {
            return selectRejection(409, 'team_role_mismatch', '队伍角色状态已变化，请刷新后重试。');
        }
    }

    const prevBoundContestId = asObjectIdOrNull(session.contestId);
    const priorOverrideIds = extractScopeOverrideContestIds(session);
    const previousExamContestId = (handler as any).session?.examContestId;
    const isTempForThisContest = Boolean((handler.user as any)?.isTemporary === true && asObjectIdOrNull((handler.user as any)?.tempContestId)?.equals(tid));
    const targetOverrideIds = isTempForThisContest && !priorOverrideIds.some((id) => id.equals(tid))
        ? [...priorOverrideIds, tid]
        : priorOverrideIds;

    const rebindResult = await callRebindVigilClientSessionContest({
        sid,
        vigilSessionId: session.vigilSessionId,
        domainId,
        uid,
        contestId: tid,
        expectedContestId: prevBoundContestId,
        expectedBindingEpoch: session.bindingEpoch,
        bindingEpoch: vigilResult.bindingEpoch,
        bindingRevision: vigilResult.bindingRevision,
        role: {
            participationMode: role.participationMode,
            teamId: role.teamId ?? null,
            role: role.role,
            teamRevision: role.teamRevision ?? null,
            capabilities: role.capabilities ? { ...role.capabilities } : null,
        },
        scopeOverrideContestIds: targetOverrideIds,
    });
    if (!rebindResult.rebound) {
        return selectRejection(409, 'session_rebind_failed');
    }
    if ((handler as any).session && typeof (handler as any).session === 'object') {
        (handler as any).session.examContestId = tidHex;
    }

    const forceCloseDesyncedSession = async (reason: string, closeContestId: string) => {
        logger.error(
            'Exam mode select rollback Vigil desync; force-closing session domain=%s tid=%s uid=%d sessionId=%s reason=%s closeContestId=%s',
            domainId,
            tidHex,
            uid,
            session.vigilSessionId,
            reason,
            closeContestId || '<unbound>',
        );
        let vigilCloseOk = true;
        try {
            await closeSessionOnVigil(closeContestId, session.vigilSessionId, 'rollback_failed', {
                ojDomainId: domainId,
                throwOnError: true,
            });
        } catch (closeError) {
            vigilCloseOk = false;
            logger.error(
                'Exam mode select rollback force-close on Vigil failed domain=%s tid=%s uid=%d sessionId=%s error=%o',
                domainId,
                tidHex,
                uid,
                session.vigilSessionId,
                closeError,
            );
        }
        const vg = getVigilGuardModel();
        try {
            await vg?.deleteClientSessionByVigilSessionId?.(session.vigilSessionId);
        } catch (deleteError) {
            logger.error(
                'Exam mode select rollback local session delete failed domain=%s tid=%s uid=%d sessionId=%s error=%o',
                domainId,
                tidHex,
                uid,
                session.vigilSessionId,
                deleteError,
            );
        }
        if ((handler as any).session && typeof (handler as any).session === 'object') {
            delete (handler as any).session.examContestId;
        }
        await OplogModel.log(handler, 'exam_mode.select_rollback_force_closed', {
            tid,
            previousContestId: prevBoundContestId,
            sessionId: session.vigilSessionId,
            reason,
            closeContestId,
            vigilCloseOk,
        }).catch(() => undefined);
    };

    const rollbackLocalRebind = async () => {
        let casRestored = false;
        let localRollbackThrew = false;
        try {
            const rollbackRes = await callRebindVigilClientSessionContest({
                sid,
                vigilSessionId: session.vigilSessionId,
                domainId,
                uid,
                contestId: prevBoundContestId,
                expectedContestId: tid,
                expectedBindingEpoch: vigilResult.bindingEpoch,
                ...(prevBoundContestId
                    ? {
                        role: session.participationMode === 'team'
                            ? {
                                participationMode: 'team' as const,
                                teamId: session.teamId ?? null,
                                role: session.teamRole ?? 'none',
                                teamRevision: session.teamRevision ?? null,
                                capabilities: session.capabilities ?? null,
                            }
                            : {
                                participationMode: 'individual' as const,
                                teamId: null,
                                role: session.teamRole ?? 'individual',
                                teamRevision: null,
                                capabilities: session.capabilities ?? null,
                            },
                    }
                    : {}),
                scopeOverrideContestIds: priorOverrideIds,
            });
            casRestored = rollbackRes.rebound === true;
        } catch (rollbackError) {
            localRollbackThrew = true;
            logger.error(
                'Exam mode select rollback failed domain=%s tid=%s uid=%d sessionId=%s error=%o',
                domainId,
                tidHex,
                uid,
                session.vigilSessionId,
                rollbackError,
            );
        }
        if (localRollbackThrew) {
            await forceCloseDesyncedSession('local_rollback_error', tidHex);
            return;
        }
        if (!casRestored) {
            // Concurrent session switch/close already moved this session off `tid`; do not stomp it.
            return;
        }
        if ((handler as any).session && typeof (handler as any).session === 'object') {
            if (previousExamContestId !== undefined) (handler as any).session.examContestId = previousExamContestId;
            else delete (handler as any).session.examContestId;
        }
        const confirmRestoration = async (bindingEpoch?: number, bindingRevision?: number | null) => {
            if (bindingEpoch === undefined) return;
            const restored = await callRebindVigilClientSessionContest({
                sid, vigilSessionId: session.vigilSessionId, domainId, uid, contestId: prevBoundContestId,
                expectedContestId: prevBoundContestId, expectedBindingEpoch: vigilResult.bindingEpoch,
                bindingEpoch, bindingRevision, role: {
                    participationMode: session.participationMode, teamId: session.teamId, role: session.teamRole || 'individual',
                    teamRevision: session.teamRevision, capabilities: session.capabilities,
                },
                scopeOverrideContestIds: priorOverrideIds,
            });
            if (!restored.rebound) await OplogModel.log(handler, 'exam_mode.rollback_binding_changed', { tid, bindingEpoch });
        };
        if (prevBoundContestId === null) {
            let vigilUnbound = false;
            let failReason = 'unbind_rejected';
            try {
                const unbindRes = await unbindContestOnVigil({
                    sessionId: session.vigilSessionId,
                    ojDomainId: domainId,
                    expectedContestId: tidHex,
                    ojUserId: uid,
                    allowEmptyRemaining: true,
                });
                if (unbindRes.status === 'unbound') {
                    await confirmRestoration(unbindRes.bindingEpoch, unbindRes.bindingRevision);
                    vigilUnbound = true;
                } else {
                    failReason = unbindRes.reason || 'unbind_rejected';
                }
            } catch (unbindError) {
                failReason = unbindError instanceof Error ? unbindError.message : String(unbindError);
            }
            if (!vigilUnbound) {
                await forceCloseDesyncedSession(`unbind_failed:${failReason}`, tidHex);
            }
            return;
        }
        if (!prevBoundContestId.equals(tid)) {
            const prevHex = prevBoundContestId.toHexString();
            const rollbackMachineId = typeof session.machineId === 'string' ? session.machineId.trim() : '';
            let vigilReverted = false;
            let failReason = 'revert_rejected';
            if (!rollbackMachineId) {
                failReason = 'missing_machine_id';
            } else {
                try {
                    const revertRes = await selectContestOnVigil({
                        sessionId: session.vigilSessionId,
                        ojContestId: prevHex,
                        ojUserId: uid,
                        domainId,
                        machineId: rollbackMachineId,
                    });
                    if (revertRes.status === 'bound' && revertRes.ojContestId.toLowerCase() === prevHex) {
                        await confirmRestoration(revertRes.bindingEpoch, revertRes.bindingRevision);
                        vigilReverted = true;
                    } else {
                        failReason = revertRes.status === 'rejected'
                            ? (revertRes.reason || 'revert_rejected')
                            : `revert_${revertRes.status}`;
                    }
                } catch (revertError) {
                    failReason = revertError instanceof Error ? revertError.message : String(revertError);
                }
            }
            if (!vigilReverted) {
                await forceCloseDesyncedSession(`revert_failed:${failReason}`, tidHex);
            }
        }
    };

    try {
        const { ensureVigilContestParticipation } = require('../lib/vigil-integration-attendance') as typeof import('../lib/vigil-integration-attendance');
        await ensureVigilContestParticipation(handler, domainId, tidHex, uid);
    } catch (attendError) {
        await rollbackLocalRebind();
        await OplogModel.log(handler, 'exam_mode.select_attend_failed', {
            tid,
            sessionId: session.vigilSessionId,
            error: attendError instanceof Error ? attendError.message : String(attendError),
        });
        const status = attendError instanceof ValidationError || attendError instanceof ContestNotFoundError ? 403 : 500;
        const reason = status === 403 ? 'course_exam_gate_blocked' : 'contest_attend_failed';
        return selectRejection(status, reason, selectErrorMessage(attendError, '自动报名本场考试失败，请联系考务。'));
    }

    const machineId = typeof session.machineId === 'string' ? session.machineId.trim() : '';
    if (!machineId) {
        await rollbackLocalRebind();
        return selectRejection(403, 'invalid_machine_id');
    }
    const examControl = require('../model/exam-control') as Partial<typeof import('../model/exam-control')>;
    let switchElig: Awaited<ReturnType<typeof import('../model/exam-control').verifyContestSwitchEndpointEligibility>> | null = null;
    if (typeof examControl.verifyContestSwitchEndpointEligibility === 'function') {
        try {
            switchElig = await examControl.verifyContestSwitchEndpointEligibility({
                domainId,
                tid,
                endpointId: machineId,
            });
        } catch (eligError) {
            const failureReason = eligError instanceof Error ? eligError.message : String(eligError);
            await rollbackLocalRebind();
            if (typeof examControl.latchMachineSwitchLockApplyFailed === 'function') {
                await examControl.latchMachineSwitchLockApplyFailed({
                    domainId,
                    tid,
                    uid,
                    endpointId: machineId,
                    failureReason,
                }).catch(() => undefined);
            }
            await OplogModel.log(handler, 'exam_mode.select_switch_endpoint_check_failed', {
                tid,
                sessionId: session.vigilSessionId,
                machineId,
                reason: failureReason,
            });
            return selectRejection(
                503,
                'exam_network_lock_reconcile_failed',
                '无法核验终端网络锁准入状态，已阻断入场并遮蔽试卷，请联系考务。',
            );
        }
    }
    const hasActiveNetworkLock = Boolean(switchElig?.networkLockActive);
    if (switchElig && !switchElig.eligible) {
        await rollbackLocalRebind();
        await OplogModel.log(handler, 'exam_mode.select_switch_endpoint_ineligible', {
            tid,
            sessionId: session.vigilSessionId,
            machineId,
            reason: switchElig.reason,
        });
        return selectRejection(403, switchElig.reason || 'switch_endpoint_ineligible', switchElig.message);
    }
    if (typeof examControl.reconcileStudentMachineSwitchNetworkLock === 'function') {
        try {
            await examControl.reconcileStudentMachineSwitchNetworkLock({
                domainId,
                tid,
                tdoc,
                uid,
                sessionId: session.vigilSessionId,
                newMachineId: machineId,
            });
        } catch (switchError) {
            const failureReason = switchError instanceof Error ? switchError.message : String(switchError);
            await rollbackLocalRebind();
            if (typeof examControl.latchMachineSwitchLockApplyFailed === 'function') {
                await examControl.latchMachineSwitchLockApplyFailed({
                    domainId,
                    tid,
                    uid,
                    endpointId: machineId,
                    failureReason,
                    activityId: switchElig?.execution?.activityId,
                    eventId: switchElig?.event?._id?.toHexString(),
                    executionId: switchElig?.execution?._id?.toHexString(),
                    networkPolicyRevision: switchElig?.execution?.networkPolicyRevision,
                    baseHardEndAt: switchElig?.execution?.hardEndAt,
                }).catch(() => undefined);
            }
            await OplogModel.log(handler, 'exam_mode.select_network_switch_failed', {
                tid,
                sessionId: session.vigilSessionId,
                machineId,
                hasActiveNetworkLock,
                reason: failureReason,
            });
            if (switchError instanceof ValidationError) {
                return selectRejection(
                    403,
                    'switch_endpoint_ineligible',
                    selectErrorMessage(switchError, '当前终端不符合本场换机条件。'),
                );
            }
            return selectRejection(
                503,
                'exam_network_lock_reconcile_failed',
                '单机网络锁同步失败，已阻断入场并遮蔽试卷，请联系考务。',
            );
        }
    }

    if (tdoc.vigilEnabled) {
        try {
            const vigilIntegration = require('./vigil-integration') as Partial<typeof import('./vigil-integration')>;
            if (typeof vigilIntegration.resolveVigilStudentControlProjection === 'function') {
                const studentControl = await vigilIntegration.resolveVigilStudentControlProjection(domainId, tdoc, uid, {
                    machineId: machineId || undefined,
                });
                const hasNonDefaultControl = Boolean(
                    studentControl.roundNo !== null
                    || studentControl.controlVersion > 0
                    || studentControl.paused
                    || studentControl.seatLabel !== null
                    || (
                        studentControl.effectiveDeadlineAt !== null
                        && tdoc.endAt instanceof Date
                        && Date.parse(studentControl.effectiveDeadlineAt) > tdoc.endAt.getTime()
                    ),
                );
                if (hasNonDefaultControl) {
                    await syncStudentPersonalDeadlineOnVigil({
                        domainId,
                        contestId: tidHex,
                        ojUserId: uid,
                        expectedSessionId: session.vigilSessionId,
                        effectiveDeadlineAt: studentControl.effectiveDeadlineAt,
                        baseDeadlineAt: studentControl.baseDeadlineAt,
                        paused: studentControl.paused,
                        controlVersion: studentControl.controlVersion,
                        roundNo: studentControl.roundNo,
                        closeReason: studentControl.closeReason,
                        finishRevocation: studentControl.finishRevocation,
                        seatLabel: studentControl.seatLabel,
                    });
                }
            }
        } catch (syncError) {
            void OplogModel.log(handler, 'exam_mode.select_personal_deadline_sync_warn', {
                tid,
                sessionId: session.vigilSessionId,
                ...classifyVigilBridgeFailure(syncError),
            });
        }
    }

    await OplogModel.log(handler, 'exam_mode.select_bound', {
        tid,
        sessionId: session.vigilSessionId,
        previousContestId: prevBoundContestId,
        displacedCount: rebindResult.displacedCount,
    });
    return {
        ok: true,
        status: 200,
        body: {
            ok: true,
            status: 'bound',
            tid: tidHex,
            redirect: examModeEntryUrl(handler, tid),
        },
    };
}

function buildSingleContestEvaluators(domainId: string, user: Handler['user']) {
    let legacyGroupsPromise: Promise<ReadonlySet<string>> | null = null;
    const getUserLegacyGroups = () => {
        if (!legacyGroupsPromise) {
            legacyGroupsPromise = (async () => {
                if (typeof (UserModel as any).listGroup === 'function') {
                    const groups = await (UserModel as any).listGroup(domainId, user._id);
                    if (Array.isArray(groups)) {
                        return new Set(groups.map((g: any) => (typeof g === 'string' ? g : String(g?.name || ''))).filter(Boolean));
                    }
                }
                const fallback = (user as any)?.group;
                return new Set(Array.isArray(fallback) ? fallback.map(String) : []);
            })();
        }
        return legacyGroupsPromise;
    };

    let studentRecordPromise: Promise<{ schoolId?: ObjectId; groupIds?: ObjectId[] } | null> | null = null;
    const getStudentRecord = () => {
        if (!studentRecordPromise) {
            studentRecordPromise = (async () => {
                try {
                    return await studentDirectory().findStudentByUserId(domainId, user._id);
                } catch (error) {
                    if (error instanceof StudentDirectoryUnavailableError) return null;
                    throw error;
                }
            })();
        }
        return studentRecordPromise;
    };
    return { getUserLegacyGroups, getStudentRecord };
}

function selectRejectionFromBridgeError(bridgeError: unknown): { ok: false; status: number; body: Record<string, unknown> } {
    const failure = classifyVigilBridgeFailure(bridgeError);
    if (failure.detailReason) {
        const status = typeof failure.httpStatus === 'number' && failure.httpStatus >= 400 && failure.httpStatus < 600
            ? failure.httpStatus
            : 503;
        return selectRejection(status, failure.detailReason, failure.detailMessage);
    }
    return selectRejection(503, 'vigil_unavailable');
}

class ExamModeSelectHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    async post(_args?: Record<string, unknown>) {
        const authoritativeDomainId = String(this.domain?._id);
        const body = this.request?.body && typeof this.request.body === 'object' && !Array.isArray(this.request.body)
            ? (this.request.body as Record<string, unknown>)
            : (_args && typeof _args === 'object' ? _args : {});
        const rawTid = body.tid;
        const tid = asObjectIdOrNull(rawTid);
        if (!tid) {
            const rejected = selectRejection(400, 'invalid_contest_id');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        const rawTakeover = body.takeoverSessionId;
        let takeoverSessionId: string | undefined;
        if (rawTakeover !== undefined && rawTakeover !== null && rawTakeover !== '') {
            if (typeof rawTakeover !== 'string' || !rawTakeover.trim()) {
                const rejected = selectRejection(400, 'invalid_takeover_session_id', '接管会话编号无效。');
                this.response.status = rejected.status;
                this.response.body = rejected.body;
                return;
            }
            takeoverSessionId = rawTakeover.trim();
        }

        const { sid, session: activeClientSession } = await loadActiveClientSessionForHandler(this as any, authoritativeDomainId);
        if (!activeClientSession || typeof activeClientSession.vigilSessionId !== 'string' || !activeClientSession.vigilSessionId) {
            const rejected = selectRejection(403, 'client_session_required');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        const machineId = typeof activeClientSession.machineId === 'string' ? activeClientSession.machineId.trim() : '';
        if (!machineId) {
            const rejected = selectRejection(403, 'invalid_machine_id');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const tdoc = await getContestOrNull(authoritativeDomainId, tid);
        if (!tdoc || tdoc.vigilEnabled !== true) {
            const rejected = selectRejection(404, 'contest_not_found');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const now = new Date();
        const { getUserLegacyGroups, getStudentRecord } = buildSingleContestEvaluators(authoritativeDomainId, this.user);
        const config = storedSetConfigOrNull(tdoc);
        const roundsByTid = config ? await readStudentRoundsBatch(authoritativeDomainId, [tid], this.user._id) : null;
        const evaluation = await evaluateStudentExamModeContestEligibility({
            domainId: authoritativeDomainId,
            tdoc,
            user: this.user,
            now,
            clientSession: activeClientSession,
            getUserLegacyGroups,
            getStudentRecord,
            rounds: roundsByTid ? (roundsByTid.get(tid.toHexString()) ?? []) : undefined,
            enforceSelectorHorizon: false,
        });
        if (!isEligibleExamModeContest(evaluation)) {
            const status = evaluation.reason === 'contest_not_found' ? 404 : 403;
            const rejected = selectRejection(status, evaluation.reason, null, evaluation.entryReadyAt ? { entryReadyAt: evaluation.entryReadyAt } : {});
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (evaluation.contest.isClientFinished) {
            const rejected = selectRejection(403, 'student_finished');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (evaluation.ended) {
            const rejected = selectRejection(403, 'contest_ended');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (!evaluation.contest.entryReady) {
            const rejected = selectRejection(
                403,
                'not_in_window',
                null,
                evaluation.contest.entryReadyAt ? { entryReadyAt: evaluation.contest.entryReadyAt } : {},
            );
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (evaluation.role.participationMode === 'team') {
            const protocolVersion = Number.isSafeInteger(activeClientSession.clientProtocolVersion) ? activeClientSession.clientProtocolVersion : 0;
            if (protocolVersion < evaluation.role.minClientProtocolVersion) {
                const rejected = selectRejection(426, 'client_protocol_too_old');
                this.response.status = rejected.status;
                this.response.body = rejected.body;
                return;
            }
        }
        try {
            await assertCourseExamWatchGate({ domainId: authoritativeDomainId, user: this.user, contest: tdoc });
        } catch (gateError) {
            const rejected = selectRejection(403, 'course_exam_gate_blocked', selectErrorMessage(gateError, '尚未满足本场考试的前置学习要求。'));
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const tidHex = tid.toHexString();
        let vigilResult: VigilSelectContestResult;
        try {
            vigilResult = await selectContestOnVigil({
                sessionId: activeClientSession.vigilSessionId,
                ojContestId: tidHex,
                ojUserId: this.user._id,
                domainId: authoritativeDomainId,
                machineId,
                ...(takeoverSessionId ? { takeoverSessionId } : {}),
            });
        } catch (bridgeError) {
            await OplogModel.log(this, 'exam_mode.select_bridge_failed', {
                tid,
                sessionId: activeClientSession.vigilSessionId,
                ...classifyVigilBridgeFailure(bridgeError),
            });
            const rejected = selectRejectionFromBridgeError(bridgeError);
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        if (vigilResult.status === 'pending_approval') {
            await OplogModel.log(this, 'exam_mode.select_pending_approval', {
                tid,
                sessionId: activeClientSession.vigilSessionId,
                requestId: vigilResult.requestId,
            });
            this.response.status = 200;
            this.response.body = {
                ok: true,
                status: 'pending_approval',
                requestId: vigilResult.requestId,
                tid: tidHex,
                ...(vigilResult.message ? { message: vigilResult.message } : {}),
            };
            return;
        }
        if (vigilResult.status === 'takeover_required') {
            await OplogModel.log(this, 'exam_mode.select_takeover_required', {
                tid,
                sessionId: activeClientSession.vigilSessionId,
                takeoverSessionId: vigilResult.takeoverSessionId,
                previousMachineId: vigilResult.previousMachineId,
            });
            this.response.status = 200;
            this.response.body = {
                ok: true,
                status: 'takeover_required',
                previousMachineId: vigilResult.previousMachineId,
                takeoverSessionId: vigilResult.takeoverSessionId,
                tid: tidHex,
                ...(vigilResult.reason ? { reason: vigilResult.reason } : {}),
                ...(vigilResult.message ? { message: vigilResult.message } : {}),
            };
            return;
        }
        if (vigilResult.status === 'rejected') {
            await OplogModel.log(this, 'exam_mode.select_rejected', {
                tid,
                sessionId: activeClientSession.vigilSessionId,
                reason: vigilResult.reason,
            });
            const rejectStatus = typeof vigilResult.httpStatus === 'number'
                && vigilResult.httpStatus >= 400
                && vigilResult.httpStatus < 500
                ? vigilResult.httpStatus
                : 200;
            const rejected = selectRejection(
                rejectStatus,
                vigilResult.reason,
                vigilResult.message,
                vigilResult.waitUntil ? { waitUntil: vigilResult.waitUntil } : {},
            );
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const bound = await completeLocalContestBinding({
            handler: this,
            sid,
            session: activeClientSession,
            domainId: authoritativeDomainId,
            tid,
            tdoc,
            role: evaluation.role,
            hasScopeOverride: evaluation.hasScopeOverride,
            vigilResult,
        });
        this.response.status = bound.status;
        this.response.body = bound.body;
    }
}

class ExamModeSelectStatusHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    async get(_args?: Record<string, unknown>) {
        const authoritativeDomainId = String(this.domain?._id);
        const rawRequestId = this.request?.query?.requestId ?? _args?.requestId;
        const requestId = typeof rawRequestId === 'string' ? rawRequestId.trim() : '';
        if (!requestId) {
            const rejected = selectRejection(400, 'invalid_request_id');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const { sid, session: activeClientSession } = await loadActiveClientSessionForHandler(this as any, authoritativeDomainId);
        if (!activeClientSession || typeof activeClientSession.vigilSessionId !== 'string' || !activeClientSession.vigilSessionId) {
            const rejected = selectRejection(403, 'client_session_required');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        const machineId = typeof activeClientSession.machineId === 'string' ? activeClientSession.machineId.trim() : '';
        if (!machineId) {
            const rejected = selectRejection(403, 'invalid_machine_id');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        let vigilResult: VigilSelectContestResult;
        try {
            vigilResult = await getSelectStatusOnVigil({
                requestId,
                sessionId: activeClientSession.vigilSessionId,
            });
        } catch (bridgeError) {
            await OplogModel.log(this, 'exam_mode.select_status_bridge_failed', {
                requestId,
                sessionId: activeClientSession.vigilSessionId,
                ...classifyVigilBridgeFailure(bridgeError),
            });
            const rejected = selectRejectionFromBridgeError(bridgeError);
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        if (vigilResult.status === 'pending_approval') {
            this.response.status = 200;
            this.response.body = {
                ok: true,
                status: 'pending_approval',
                requestId: vigilResult.requestId,
                ...(vigilResult.ojContestId ? { tid: vigilResult.ojContestId } : {}),
                ...(vigilResult.message ? { message: vigilResult.message } : {}),
            };
            return;
        }
        if (vigilResult.status === 'takeover_required') {
            this.response.status = 200;
            this.response.body = {
                ok: true,
                status: 'takeover_required',
                previousMachineId: vigilResult.previousMachineId,
                takeoverSessionId: vigilResult.takeoverSessionId,
                ...(vigilResult.ojContestId ? { tid: vigilResult.ojContestId } : {}),
                ...(vigilResult.reason ? { reason: vigilResult.reason } : {}),
                ...(vigilResult.message ? { message: vigilResult.message } : {}),
            };
            return;
        }
        if (vigilResult.status === 'rejected') {
            const rejectStatus = typeof vigilResult.httpStatus === 'number'
                && vigilResult.httpStatus >= 400
                && vigilResult.httpStatus < 500
                ? vigilResult.httpStatus
                : 200;
            const rejected = selectRejection(
                rejectStatus,
                vigilResult.reason,
                vigilResult.message,
                {
                    requestId,
                    ...(vigilResult.waitUntil ? { waitUntil: vigilResult.waitUntil } : {}),
                },
            );
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const tid = asObjectIdOrNull(vigilResult.ojContestId);
        if (!tid) {
            const rejected = selectRejection(503, 'vigil_unavailable', '监考服务返回的场次编号无效。');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        const tdoc = await getContestOrNull(authoritativeDomainId, tid);
        if (!tdoc || tdoc.vigilEnabled !== true) {
            const rejected = selectRejection(404, 'contest_not_found');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const now = new Date();
        const { getUserLegacyGroups, getStudentRecord } = buildSingleContestEvaluators(authoritativeDomainId, this.user);
        const config = storedSetConfigOrNull(tdoc);
        const roundsByTid = config ? await readStudentRoundsBatch(authoritativeDomainId, [tid], this.user._id) : null;
        // Never blindly honor Vigil's session-level `scopeOverride` boolean across contests;
        // rely strictly on per-contest `scopeOverrideContestIds` / `tempContestId`.
        const evaluation = await evaluateStudentExamModeContestEligibility({
            domainId: authoritativeDomainId,
            tdoc,
            user: this.user,
            now,
            clientSession: activeClientSession,
            getUserLegacyGroups,
            getStudentRecord,
            rounds: roundsByTid ? (roundsByTid.get(tid.toHexString()) ?? []) : undefined,
            enforceSelectorHorizon: false,
        });
        if (!isEligibleExamModeContest(evaluation)) {
            const status = evaluation.reason === 'contest_not_found' ? 404 : 403;
            const rejected = selectRejection(status, evaluation.reason);
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (evaluation.contest.isClientFinished) {
            const rejected = selectRejection(403, 'student_finished');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        if (evaluation.ended) {
            const rejected = selectRejection(403, 'contest_ended');
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }
        try {
            await assertCourseExamWatchGate({ domainId: authoritativeDomainId, user: this.user, contest: tdoc });
        } catch (gateError) {
            const rejected = selectRejection(403, 'course_exam_gate_blocked', selectErrorMessage(gateError, '尚未满足本场考试的前置学习要求。'));
            this.response.status = rejected.status;
            this.response.body = rejected.body;
            return;
        }

        const bound = await completeLocalContestBinding({
            handler: this,
            sid,
            session: activeClientSession,
            domainId: authoritativeDomainId,
            tid,
            tdoc,
            role: evaluation.role,
            hasScopeOverride: evaluation.hasScopeOverride,
            vigilResult,
        });
        this.response.status = bound.status;
        this.response.body = bound.body;
    }
}

// ─── Route registration ───────────────────────────────────────────────────

export async function apply(ctx: Context) {
    ctx.Connection('exam_mode_team_role_conn', '/exam-mode/team-role-conn', ExamModeTeamRoleConnectionHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_visible', '/api/exam-mode/visible', ClientPageHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_home', '/exam-mode', ExamModeHomeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_select', '/api/exam-mode/select', ExamModeSelectHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_select_status', '/api/exam-mode/select-status', ExamModeSelectStatusHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_mode_start', '/exam-mode/:tid/start', ExamModeStartHandler, PRIV.PRIV_USER_PROFILE);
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
