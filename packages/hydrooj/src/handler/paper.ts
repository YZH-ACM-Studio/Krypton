import { formalSetEnd, readStoredSetConfig } from '@hydrooj/common';
import { createHash } from 'node:crypto';
/**
 * Paper-mode HTTP routes — answer-sheet save/lock/submit/finalize for
 * `exam`-rule contests. Backs the ui-next `/exam-mode/:tid` UI.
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
import { effectiveProblemKind, examPaperQuotaTotal, gradeObjectiveAnswer, homeworkKindRevealsVerdict, PROBLEM_KINDS, teachTypeOfContestRule, type ProblemKind } from '@hydrooj/common';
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
import { setPracticeLink, storedSetConfigOrNull } from '../lib/set-publication';
import { assertSetParticipation } from '../lib/set-participation-access';
import { loadSetStudentState, setWorkspaceState } from '../lib/set-student-state';
import { withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { setProblemFact } from '../lib/set-problem-fact';
import { participantKey, readParticipantRound } from '../model/set-round';
import { withContestTeamBoundary } from '../model/contest-team-gate';
import {
    allowsPostContestView,
    canUsePostContestPractice,
    getPostContestPracticeState,
    isPostContestPracticeRule,
} from '../lib/contest-correction';
import { decideContainerVisibility } from '../lib/container-visibility';
import { assertCourseExamWatchGate } from '../lib/course-exam-gate';
import { buildLatestContestProblemStatusByPid } from '../lib/contest-problem-status';
import { buildSetWorkspace, scoreWorkspaceProblems, type DraftFacts, type SetWorkspace } from '../lib/set-workspace';
import { projectStudentPdict } from '../lib/student-pdict';
import { buildExamModeRecordCodePayload } from '../lib/exam-mode-record';
import {
    canRetakeExamPaper,
    canStartExamPaper,
    drawExamPaperPids,
    EXAM_ATTEMPT_PENDING_STATUSES,
    examAttemptScore,
    examAttemptsUsed,
    examPaperPersonalEnd,
    examShowsVerdict,
    isExamAttemptJudgePending,
    isExamAttemptPassed,
    isExamPaperDrawEnabled,
    scaleByContestProblemScore,
    isExamPaperFinalized,
    isExamPaperInWindow,
    isExamPaperStarted,
    isExamPaperWindowClosed,
    minProblemsToPass,
    normalizeExamPaperPids,
    parseFrozenExamPaperPids,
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

/**
 * Exam-mode renders problem statements inside ui-next at deep routes such as
 * `/exam-mode/:tid/problem/:pid`. The classic ProblemDetailHandler rewrites
 * `file://name` image attachments to the *relative* `./<docId>/file/name`,
 * which only resolves at the shallow `/p/:pid` depth — under the exam-mode URL
 * it resolves to `/exam-mode/:tid/problem/<docId>/file/name` and 404s, so the
 * problem images vanish. JSON / client-side navigations skip that rewrite
 * entirely and leave a raw `file://` src, which also can't load. And the paper
 * answer-sheet's getProblemDict() reads raw pdocs that are never rewritten.
 * Normalise BOTH forms to an absolute, domain-correct file URL so images render
 * regardless of page depth or load type.
 */
function absolutizeProblemFileUrls(handler: Handler, content: string, pdoc: any, tid: ObjectId | string, practice = false): string {
    if (!content || !pdoc) return content;
    const docId = pdoc.docId;
    const tidHex = typeof tid === 'string' ? tid : tid.toHexString();
    // Absolute, domain-aware base, e.g. "/p/123/file/" or "/d/x/p/123/file/".
    // A plain alnum placeholder isn't URL-encoded by handler.url, so slicing it
    // back off yields a clean prefix.
    const ph = 'KRYPTONFILEPH';
    const sample = practice ? handler.url('set_practice_file', { tid, pid: docId, filename: ph })
        : handler.url('problem_file_download', { pid: docId, filename: ph });
    const absBase = sample.slice(0, sample.lastIndexOf(ph));
    const withTid = (url: string) => `${url}${url.includes('?') ? '&' : '?'}tid=${tidHex}`;
    // 1) raw file:// — JSON-load path + getProblemDict's untouched raw pdoc.
    let out = content.replace(/file:\/\/([^ \n)\\"]+)/g, (str: string, fileinfo: string) => {
        let filename = fileinfo.split('?')[0];
        try {
            filename = decodeURIComponent(filename);
        } catch {
            /* keep encoded */
        }
        if (!pdoc.additional_file?.find((i: any) => i.name === filename)) return str;
        return practice ? `${absBase}${fileinfo}` : withTid(`${absBase}${fileinfo}`);
    });
    // 2) relative ./<docId>/file/ — non-JSON path where super.get() already
    //    rewrote (and already appended ?tid=); only swap the prefix.
    const relPrefix = `./${docId}/file/`;
    if (out.includes(relPrefix)) out = out.split(relPrefix).join(absBase);
    return out;
}

function absolutizeProgrammingStatementFileUrls(handler: Handler, view: any, pdoc: any, tid: ObjectId | string, practice = false): void {
    if (!view) return;
    for (const section of ['background', 'description', 'input', 'output', 'hints']) {
        if (typeof view[section]?.content === 'string') {
            view[section].content = absolutizeProblemFileUrls(handler, view[section].content, pdoc, tid, practice);
        }
    }
    for (const item of view.examples?.items || []) {
        if (typeof item.note === 'string') item.note = absolutizeProblemFileUrls(handler, item.note, pdoc, tid, practice);
    }
}

export function projectAndAbsolutizeStudentPdict(
    handler: Handler,
    pdict: Record<string | number, Record<string, unknown>>,
    tid: ObjectId | string,
    practice = false,
): Record<string, Record<string, unknown>> {
    const projected = projectStudentPdict(pdict);
    for (const pdoc of Object.values(projected)) {
        if (typeof pdoc.content === 'string') {
            pdoc.content = absolutizeProblemFileUrls(handler, pdoc.content, pdoc, tid, practice);
        }
        if (pdoc.programmingStatementView) {
            absolutizeProgrammingStatementFileUrls(handler, pdoc.programmingStatementView, pdoc, tid, practice);
        }
    }
    return projected;
}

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

/**
 * pdoc.config 统一解析（见 lib/problem-config.ts parseProblemConfigObject）。
 * 此前 `typeof pdoc.config === 'object'` 的判断对字符串永远为 false，
 * objective/structured-code 的 cells 构建与 finalize 分流在生产从未生效
 * （PLAN P3.2 修复）。完整对象含标准答案，**只许服务端用**；发给
 * 客户端一律经 clientProblemConfig 净化。
 */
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
    const closedAtFormal = Boolean(formal.legacyDeadline && !isExamPaperStarted(tsdoc) && formal.endAt instanceof Date && now >= formal.endAt);
    if (!closedAtFormal && (isExamPaperStarted(tsdoc) || canStartExamPaper(formal, now))) return;
    const endAt = formal.endAt instanceof Date ? formal.endAt.getTime() : Number.NaN;
    if (!closedAtFormal && typeof formal.duration === 'number' && formal.duration > 0 && Number.isFinite(endAt) && now.getTime() <= endAt) {
        throw new ValidationError('contest', null, localizedErrorText`剩余时间不足，不能开始考试`);
    }
    throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
}

function projectStudentExamPaperTdoc(tdoc: any, tsdoc: any, allowUnfrozenPool = false) {
    const started = isExamPaperStarted(tsdoc);
    return {
        ...tdoc,
        pids: started || allowUnfrozenPool ? examPaperPidsOrThrow(tdoc, tsdoc, allowUnfrozenPool) : [],
        endAt: examPaperPersonalEnd(tdoc, tsdoc),
    };
}

function examPaperOutline(tdoc: any): { questionCount: number; kinds: Array<{ kind: string; count: number }> } {
    const quotas = readExamPaperQuotas(tdoc.examPaperQuotas);
    if (quotas) {
        const kinds = PROBLEM_KINDS.filter((kind) => (quotas[kind] || 0) > 0).map((kind) => ({ kind, count: quotas[kind] as number }));
        return { questionCount: examPaperQuotaTotal(quotas), kinds };
    }
    return { questionCount: normalizeExamPaperPids(tdoc.pids).length, kinds: [] };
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
        const startAt = new Date();
        const examJournalAfter = new ObjectId();
        const updated = await document.setStatusIfCondition(
            domainId,
            document.TYPE_CONTEST,
            tid,
            uid,
            { startAt: { $exists: false } },
            { startAt, examJournalAfter },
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
    const startAt = new Date();
    const examJournalAfter = new ObjectId();
    const updated = await document.setStatusIfCondition(
        domainId,
        document.TYPE_CONTEST,
        tid,
        uid,
        { startAt: { $exists: false } },
        { startAt, examPaperPids, examJournalAfter },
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

async function writeExamPaperRetakeStart(domainId: string, tid: ObjectId, uid: number, tdoc: any, tsdoc: any): Promise<any> {
    assertExamPaperCanRetake(tdoc, tsdoc);
    const live = await contest.get(domainId, tid);
    if (!live) throw new NotFoundError(localizedErrorText`Contest`);
    const formalLive = formalPaperDoc(live);
    const latest = await contest.getStatus(domainId, tid, uid);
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
    const startAt = new Date();
    const examJournalAfter = new ObjectId();
    const $set: Record<string, unknown> = { startAt, examJournalAfter, examAttemptsUsed: used };
    const $unset: Record<string, 1> = {
        paperFinalizedAt: 1,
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
        paperFinalizedAt: { $exists: true },
        startAt: { $exists: true },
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
        { $set, $unset, $inc: { rev: 1 } },
        { returnDocument: 'after' },
    );
    if (updated && isExamPaperStarted(updated) && !isExamPaperFinalized(updated)) {
        if (isExamPaperDrawEnabled(live)) assertFrozenExamPaperPids(live, updated);
        await PaperDraftModel.clearDrafts(domainId, tid, uid);
        logger.info(
            'Exam paper retake start domain=%s tid=%s uid=%d used=%d pidCount=%d cas=%s',
            domainId,
            String(tid),
            uid,
            used,
            Array.isArray(updated.examPaperPids) ? updated.examPaperPids.length : normalizeExamPaperPids(live.pids).length,
            'applied',
        );
        return updated;
    }
    const next = await contest.getStatus(domainId, tid, uid);
    if (isExamPaperStarted(next) && !isExamPaperFinalized(next)) {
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
    if (!canUsePostContestPractice(tdoc, tsdoc)) await hideAssignRestrictedContest(domainId, tdoc, user);
    return tsdoc;
}

function isExamPaperAdminPreview(user: { own(doc: any): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean }, tdoc: any) {
    return user.own(tdoc) || user.hasPerm(PERM.PERM_EDIT_CONTEST) || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

function assertPaperProblemsReadable(handler: PaperBaseHandler) {
    const canManageContest = handler.user.own(handler.tdoc) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST);
    if (canManageContest) return;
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

class PaperBaseHandler extends Handler {
    tdoc: any;
    tid: ObjectId;
    tsdoc: any;
    examPaperAllowPool = false;
    examPaperAdminPreview = false;
    /** Browser GET of a client-required paper: locked workspace, no auto-attend, no problems. */
    clientOnlyView = false;
    officialTeamId: ObjectId | null = null;

    protected allowsClientOnlyView(): boolean {
        return false;
    }

    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, tid: ObjectId) {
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
            this.examPaperAllowPool = this.examPaperAdminPreview;
            if (contest.getParticipationMode(this.tdoc) === 'team' && !this.examPaperAdminPreview) {
                const team = await contestTeam.getTeamByMember(authoritativeDomainId, tid, this.user._id);
                if (!team) throw new ValidationError('team');
                this.officialTeamId = team.teamId;
            }
            const round = this.examPaperAdminPreview ? null
                : await readParticipantRound(authoritativeDomainId, tid, this.user._id, this.officialTeamId);
            // A request-local adapter lets the legacy statement serializer use the canonical current paper.
            this.tsdoc = { ...access.status, startAt: round?.startedAt, paperFinalizedAt: round?.closedAt ?? undefined,
                examPaperPids: round?.paperPids, examAttemptsUsed: round?.roundNo ?? 0 };
            return;
        }
        if (this.tdoc.rule !== 'exam') {
            throw new ContestNotFoundError(authoritativeDomainId, tid);
        }
        const paperManager = this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        contest.requirePublishedForStudent(this.tdoc, paperManager);
        this.tsdoc = await contest.getStatus(authoritativeDomainId, tid, this.user._id);
        await decideContainerVisibility(authoritativeDomainId, this.tdoc, this.user);
        if (!canUsePostContestPractice(this.tdoc, this.tsdoc)) {
            await hideAssignRestrictedContest(authoritativeDomainId, this.tdoc, this.user);
        }
        // ── Krypton: client-required gate ────────────────────────────
        // Paper mode's _prepare is its own (it doesn't extend
        // ContestDetailBaseHandler), so we apply the same gate here.
        const isAdminBypass = isExamPaperAdminPreview(this.user, this.tdoc);
        this.examPaperAllowPool = isAdminBypass;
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
    async getProblemDict(): Promise<Record<number, any>> {
        const authoritativeDomainId = String(this.domain?._id);
        const pdict: Record<number, any> = {};
        const configured = storedSetConfigOrNull(this.tdoc) !== null;
        const paperPids = configured ? this.examPaperAllowPool ? this.tdoc.pids : this.tsdoc?.examPaperPids ?? []
            : examPaperPidsOrThrow(this.tdoc, this.tsdoc, this.examPaperAllowPool);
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
                // 考试上下文不得下发原赛通过率（难度提示）——public 投影会带上它。
                delete pdoc.origStat;
                delete pdoc.reactions;
                // 统一解析为完整 config 对象（服务端内部用；含标准答案）。
                // 客户端投影必须先对照原始 content 做 compile 校验，再 absolutize。
                pdoc.config = parsedProblemConfig(pdoc);
                pdict[pid] = pdoc;
            }),
        );
        return pdict;
    }

    /**
     * pdict 的客户端安全版：结构化题面换成 client view，config 换成净化子集。
     * 原始 config 含 answers，任何 response.body 里的 pdict 必须走这里。
     */
    sanitizePdictForClient(pdict: Record<number, any>): Record<number, any> {
        const projected = projectAndAbsolutizeStudentPdict(this, pdict, this.tdoc.docId);
        if (!this.tdoc.setConfig || !readStoredSetConfig(this.tdoc).settings.experience?.showDifficulty) {
            for (const pdoc of Object.values(projected)) delete pdoc.difficulty;
        }
        return projected;
    }

    isInWindow(): boolean {
        const formal = formalPaperDoc(this.tdoc);
        const now = new Date();
        if (formal.legacyDeadline && formal.endAt instanceof Date && now >= formal.endAt) return false;
        return isExamPaperInWindow(formal, this.tsdoc, now);
    }
}

type ExamModeSection = 'overview' | 'problems' | 'announcements' | 'discussion' | 'ranking' | 'print';

function tidOf(tdoc: any) {
    return String(tdoc?.docId || tdoc?._id || '');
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
    if (contest.getParticipationMode(tdoc) !== 'team' || tdoc.rule !== 'acm') return null;
    const team = await contestTeam.getTeamByMember(domainId, tdoc.docId, handler.user._id);
    return contestTeam.buildExamModeTeamContext(team, handler.user._id, isAdminBypass);
}

/**
 * Resolve the student record for the current viewer, injected so the exam
 *  top bar can render `学号 + 姓名` next to the avatar.
 */
async function resolveExamModeStudent(handler: any, domainId: string): Promise<{ studentId: string; realName: string } | null> {
    const uid = handler?.user?._id;
    if (!uid) return null;
    try {
        const rec = await studentDirectory().findStudentByUserId(domainId, uid);
        if (!rec) return null;
        return {
            studentId: String(rec.studentId || ''),
            realName: String(rec.realName || ''),
        };
    } catch {
        return null;
    }
}

async function decorateExamMode(
    handler: Handler,
    tdoc: any,
    section: ExamModeSection,
    contentTemplate: string,
    previewMode = false,
    teamContext: ContestTeamExamModeContext | null = null,
) {
    handler.response.template = 'exam_contest.html';
    handler.response.body ||= {};
    if (tdoc?.rule === 'exam') {
        const tsdoc = await contest.getStatus(String(handler.domain?._id), tdoc.docId, handler.user._id);
        const isAdminBypass = handler.user.own(tdoc) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        tdoc = projectStudentExamPaperTdoc(tdoc, tsdoc, isAdminBypass);
        handler.response.body.tdoc = tdoc;
    } else {
        handler.response.body.tdoc ||= tdoc;
    }
    handler.response.body.previewMode ||= previewMode;
    handler.response.body.currentUserId ||= handler.user?._id;
    const ctx: any = examModeContext(tdoc, section, contentTemplate, previewMode, teamContext);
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
    const isAdminBypass = handler.user.own(tdoc) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    let previewMode = false;
    if (isAdminBypass && vg?.currentClientSession) {
        const sess = await vg.currentClientSession(sessionKey);
        previewMode = !sess || !sess.contestId?.equals?.(tdoc.docId);
    }
    let tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    await decideContainerVisibility(domainId, tdoc, handler.user);
    if (!canUsePostContestPractice(tdoc, tsdoc)) await hideAssignRestrictedContest(domainId, tdoc, handler.user);
    if (!isAdminBypass && vg?.effectiveContestAccess) {
        const result = await vg.effectiveContestAccess(domainId, tdoc, handler.user._id, sessionKey);
        if (!result.ok) {
            if (result.reason === 'scope_miss' && !canUsePostContestPractice(tdoc, tsdoc)) {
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
            const startAt = new Date();
            await contest.setStatus(domainId, tid, handler.user._id, { startAt });
            tsdoc.startAt = startAt;
        }
    }
    return { previewMode, tsdoc, isAdminBypass, teamContext };
}

async function redirectEndedProgrammingWorkspaceBeforeClientAccess(handler: Handler, domainId: string, tdoc: any, tid: ObjectId): Promise<boolean> {
    const isAdminBypass = handler.user.own(tdoc) || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST) || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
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
    kindFilter?: string,
): Promise<Record<string, 'correct' | 'wrong' | 'partial'>> {
    const draft = await PaperDraftModel.getDraft(domainId, tid, pid, uid);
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

// ─── GET /api/contests/:tid/paper ─────────────────────────────────────────

class PaperLayoutHandler extends PaperBaseHandler {
    protected allowsClientOnlyView(): boolean {
        return this.request.method === 'get';
    }

    async get({ domainId }: { domainId: string }) {
        if (storedSetConfigOrNull(this.tdoc)) return this.getConfigured();
        const paperStarted = isExamPaperStarted(this.tsdoc);
        const paperFinalized = isExamPaperFinalized(this.tsdoc);
        const canViewPaper = (!this.clientOnlyView || contest.isDone(this.tdoc)) && (paperStarted || this.examPaperAdminPreview);
        const pdict = canViewPaper ? await this.getProblemDict() : {};
        // Build the cell map: each entry describes one answerable slot.
        const cells: Array<{
            pid: number;
            questionKey: string | null;
            kind: string;
            score: number;
            prompt?: string;
        }> = [];
        const paperPids = canViewPaper ? examPaperPidsOrThrow(this.tdoc, this.tsdoc, this.examPaperAllowPool) : [];
        const failOnMissingPaper = isExamPaperDrawEnabled(this.tdoc) && isExamPaperStarted(this.tsdoc);
        const rows = paperPids.flatMap((pid) => {
            if (!pdict[pid]) {
                if (failOnMissingPaper) {
                    throw new ValidationError('examPaperPids', null, localizedErrorText`个人试卷缺失或损坏，不能进入`);
                }
                return [];
            }
            return [workspaceProblemInput(pid, pdict[pid])];
        });
        const workspaceProblemRows = await scoreWorkspaceProblems(ProblemModel, this.domain._id, this.tdoc, rows);
        for (const { pid, score } of workspaceProblemRows) {
            const pdoc = pdict[pid];
            const config = pdoc.config; // getProblemDict 已解析为完整对象
            const type = config?.type || 'default';
            if (type === 'objective') {
                const kinds = questionKindMap(config?.answers);
                for (const [key, kind] of Object.entries(kinds)) {
                    const baseScore = Array.isArray(config.answers?.[key]) ? config.answers[key][1] : 0;
                    const meta = Array.isArray(config.answers?.[key]) && config.answers[key].length >= 3 ? config.answers[key][2] : undefined;
                    cells.push({
                        pid,
                        questionKey: key,
                        kind,
                        score: scaleByContestProblemScore(this.tdoc, pid, typeof baseScore === 'number' ? baseScore : 0),
                        prompt: meta?.prompt,
                    });
                }
            } else if (['program_fill', 'function'].includes(type)) {
                const kind = effectiveProblemKind(pdoc);
                cells.push({
                    pid,
                    questionKey: null,
                    kind: kind === 'program_fill' ? (config.mode === 'compile' ? 'program_fill_compile' : 'program_fill_text') : 'function',
                    score,
                });
            } else {
                cells.push({
                    pid,
                    questionKey: null,
                    kind: type === 'submit_answer' ? 'submit_answer' : 'default',
                    score,
                });
            }
        }

        // Owner display name.
        let ownerInfo: any = null;
        try {
            const owner = await UserModel.getById(domainId, this.tdoc.owner);
            ownerInfo = owner ? { uid: owner._id, uname: owner.uname } : null;
        } catch {}

        // Broadcasts — clarification entries with owner=0 = admin broadcast.
        let broadcasts: any[] = [];
        let clarificationDocs: unknown[] = [];
        try {
            const tcdocs = await (contest as any).getMultiClarification(domainId, this.tid);
            clarificationDocs = Array.isArray(tcdocs) ? tcdocs : [];
            broadcasts = clarificationDocs
                .filter((c: any) => c.owner === 0)
                .map((c: any) => ({
                    _id: c._id,
                    content: c.content,
                    createdAt: c._id?.getTimestamp?.() || new Date(),
                    subject: c.subject,
                }))
                .sort((a: any, b: any) => (b.createdAt?.getTime?.() || 0) - (a.createdAt?.getTime?.() || 0));
        } catch {
            broadcasts = [];
            clarificationDocs = [];
        }

        // Scoreboard (best-effort).
        const allowRealtime = !!this.tdoc.realtimeScoreboard;
        const showScoreboard = !this.isInWindow() || allowRealtime;
        let scoreboard: Array<{ rank: number; uid: number; uname: string; realName?: string; studentId?: string; score: number }> = [];
        if (showScoreboard) {
            try {
                const tsdocs = await (contest as any).getMultiStatus(domainId, { docId: this.tid }).sort({ score: -1 }).limit(100).toArray();
                const uids = tsdocs.map((t: any) => t.uid);
                const udict = uids.length > 0 ? await UserModel.getListForRender(domainId, uids, false).catch(() => ({})) : {};
                const students = uids.length > 0 ? await studentDirectory().findStudentsByUserIds(domainId, uids) : {};
                scoreboard = tsdocs.map((t: any, i: number) => {
                    const u = (udict as any)[t.uid] || {};
                    const student = students[String(t.uid)];
                    return {
                        rank: i + 1,
                        uid: t.uid,
                        uname: u.uname || `UID ${t.uid}`,
                        realName: student?.realName,
                        studentId: student?.studentId,
                        score: t.score || 0,
                    };
                });
            } catch {
                scoreboard = [];
            }
        }

        const now = new Date();
        const mode: SetWorkspace['mode'] = await boundPaperClientSession(this)
            ? 'client'
            : this.examPaperAdminPreview ? 'preview' : 'browser';
        const teachType = teachTypeOfContestRule(this.tdoc.rule);
        const canManage = canManageWorkspaceContainer(this.user, this.tdoc);
        const submitByKind = this.tdoc.allowSubmitByKind === true;
        const showRanking = (await contest.canShowScoreboardForUser.call(this, this.tdoc, true));
        const canClarify = this.tsdoc?.attend === 1 && contest.isOngoing(this.tdoc);
        const practice = getPostContestPracticeState(this.tdoc, this.tsdoc, now);
        const postContestViewClosed = contest.isDone(this.tdoc, this.tsdoc)
            && !allowsPostContestView(this.tdoc)
            && !this.examPaperAdminPreview;
        const draftFacts = paperDraftFacts(await PaperDraftModel.getDraftsForUser(domainId, this.tid, this.user._id));
        const messages = workspaceMessages(clarificationDocs, this.user._id, this.tdoc.rule, workspaceProblemRows);
        const studentRow = await resolveExamModeStudent(this, domainId);
        const formal = formalPaperDoc(this.tdoc);
        const legacyFormalClosed = Boolean(formal.legacyDeadline && formal.endAt instanceof Date && now >= formal.endAt);
        const canRetakeLegacy = !this.examPaperAdminPreview && !legacyFormalClosed && canRetakeExamPaper(formal, this.tsdoc, now);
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
                score: examAttemptScore(this.tsdoc),
                passed: isExamAttemptPassed(this.tdoc, this.tsdoc),
                judging: paperFinalized && isExamAttemptJudgePending(this.tsdoc),
                passScore: readExamPassScore(this.tdoc),
                attemptLimit: readExamAttemptLimit(this.tdoc),
                attemptsUsed: examAttemptsUsed(this.tsdoc),
                canRetake: canRetakeLegacy,
                submitByKind,
                lockedKinds: draftFacts.lockedKinds,
            },
            canAttend: false,
            canUnrank: false,
            canShowScoreboard: showRanking,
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
                useRoundRoutes: storedSetConfigOrNull(this.tdoc) !== null,
            }),
        });
        workspace.urls.practice = await setPracticeLink(this, this.tdoc, mode === 'browser');
        const statementsOpen = workspace.locked === null;
        const studentPdict = statementsOpen ? this.sanitizePdictForClient(pdict) : {};
        const visibleCells = statementsOpen ? cells : [];

        this.response.template = 'exam_paper.html';
        this.response.body = {
            tdoc: projectStudentExamPaperTdoc(formal, this.tsdoc, this.examPaperAllowPool),
            pdict: studentPdict,
            workspaceProblems: studentPdict,
            langRange: workspaceCodeLangRange(),
            workspace,
            cells: visibleCells,
            now: Date.now(),
            inWindow: this.isInWindow(),
            paperStarted,
            paperFinalized,
            canStartPaper: !this.examPaperAdminPreview && !legacyFormalClosed && (
                (!paperStarted && !paperFinalized && canStartExamPaper(formal, now))
                || canRetakeExamPaper(formal, this.tsdoc, now)
            ),
            canViewPaper,
            contestBeginAt: this.tdoc.beginAt,
            contestEndAt: formal.endAt,
            durationHours: typeof this.tdoc.duration === 'number' && this.tdoc.duration > 0 ? this.tdoc.duration : null,
            paperOutline: examPaperOutline(this.tdoc),
            canFinalize: !this.examPaperAdminPreview && paperStarted && !paperFinalized && !isExamPaperWindowClosed(formal, this.tsdoc, now),
            examShowVerdict: this.examPaperAdminPreview || examShowsVerdict(this.tdoc),
            examPassScore: readExamPassScore(this.tdoc),
            examAttemptLimit: readExamAttemptLimit(this.tdoc),
            examAttemptsUsed: examAttemptsUsed(this.tsdoc),
            examScore: examAttemptScore(this.tsdoc),
            examJudging: paperFinalized && isExamAttemptJudgePending(this.tsdoc),
            examPassed: isExamAttemptPassed(this.tdoc, this.tsdoc),
            canRetake: canRetakeLegacy,
            examMinProblemsToPass: (() => {
                const pass = readExamPassScore(this.tdoc);
                if (pass === null || !canViewPaper) return null;
                if (!this.examPaperAdminPreview && !examShowsVerdict(this.tdoc)) return null;
                return minProblemsToPass(pass, workspaceProblemRows.map(({ score }) => score));
            })(),
            paperPreview: this.examPaperAdminPreview,
            owner: ownerInfo,
            broadcasts,
            scoreboard,
            showScoreboard,
            allowSubmitByKind: !!this.tdoc.allowSubmitByKind && !this.examPaperAdminPreview,
            examMode: {
                student: studentRow,
            },
        };
    }

    async getConfigured() {
        const domainId = this.domain._id;
        const config = storedSetConfigOrNull(this.tdoc);
        if (!config) throw new ValidationError('setConfig');
        const now = new Date();
        const mode: SetWorkspace['mode'] = this.examPaperAdminPreview ? 'preview'
            : await boundPaperClientSession(this) ? 'client' : 'browser';
        const postContestViewClosed = mode !== 'preview' && (this.clientOnlyView || (now >= this.tdoc.endAt && !allowsPostContestView(this.tdoc)));
        const official = mode === 'preview' || postContestViewClosed ? null
            : await loadSetStudentState(this.tdoc, this.user._id, this.officialTeamId, now);
        const pdict = postContestViewClosed ? {} : await this.getProblemDict();
        const pids: number[] = mode === 'preview' ? this.tdoc.pids : official?.pids ?? [];
        const rows = pids.map((pid) => {
            if (!pdict[pid]) throw new ValidationError('pid');
            return workspaceProblemInput(pid, pdict[pid]);
        });
        const problems = await scoreWorkspaceProblems(ProblemModel, domainId, this.tdoc, rows);
        const kind = config.purpose === 'exam' ? 'paper' : config.purpose;
        const canManage = canManageWorkspaceContainer(this.user, this.tdoc);
        const invitationRequired = mode !== 'preview' && !!this.tdoc._code && !this.tsdoc?.attend;
        const showRanking = (await contest.canShowScoreboardForUser.call(this, this.tdoc, true));
        const canClarify = this.tsdoc?.attend === 1 && contest.isOngoing(this.tdoc);
        const messages = workspaceMessages(await contest.getMultiClarification(domainId, this.tid, this.user._id),
            this.user._id, this.tdoc.rule, problems);
        const team = this.officialTeamId ? await contestTeam.getTeamByMember(domainId, this.tid, this.user._id) : null;
        const practiceEligible = config.purpose === 'contest'
            && mode === 'browser'
            && official?.round != null
            && (!official.permissions || (official.permissions.afterEnd && official.permissions.problems === 'answer'))
            && getPostContestPracticeState(this.tdoc, this.tsdoc, now).eligible;
        const workspace = buildSetWorkspace({
            kind, tdoc: this.tdoc, tsdoc: this.tsdoc, now, mode, problems,
            ...setWorkspaceState(official), paperFacts: null,
            canAttend: invitationRequired, invitationRequired, canUnrank: false, canShowScoreboard: showRanking,
            postContestPracticeOpen: practiceEligible,
            postContestViewClosed,
            virtualAvailable: false, canClarify,
            team: workspaceTeamOf(team, this.user._id),
            announcements: messages.announcements, clarifications: messages.clarifications,
            student: workspaceStudentName(await resolveExamModeStudent(this, domainId), this.user.uname),
            urls: buildWorkspaceUrls(this.url.bind(this), {
                mode, kind, tid: this.tid, uid: this.user._id, overview: 'paper_layout', canManage,
                teachType: teachTypeOfContestRule(this.tdoc.rule), showScoreboard: showRanking, canClarify,
                allowPrint: !!this.tdoc.allowPrint, canAttend: invitationRequired, practiceOpen: practiceEligible, virtualAvailable: false,
                teamAcm: team !== null, submitByKind: false, useRoundRoutes: true,
            }),
        });
        if (config.purpose !== 'contest') workspace.urls.practice = await setPracticeLink(this, this.tdoc, mode === 'browser');
        const studentPdict = workspace.locked === null ? this.sanitizePdictForClient(pdict) : {};
        this.response.template = 'exam_paper.html';
        this.response.body = {
            tdoc: { docId: this.tid, title: this.tdoc.title, content: this.tdoc.content,
                rule: this.tdoc.rule, beginAt: this.tdoc.beginAt, endAt: this.tdoc.endAt, pids },
            workspace, workspaceProblems: studentPdict, pdict: studentPdict, langRange: workspaceCodeLangRange(),
            paperPreview: this.examPaperAdminPreview,
        };
    }
}

// ─── GET /api/contests/:tid/paper/draft ───────────────────────────────────

class PaperDraftListHandler extends PaperBaseHandler {
    async get({ domainId }: { domainId: string }) {
        if (storedSetConfigOrNull(this.tdoc)) {
            throw new ValidationError('round', null, localizedErrorText`请通过题目集作答页读取正式答案。`);
        }
        assertPaperProblemsReadable(this);
        assertExamPaperDraftReadable(this);
        const drafts = await PaperDraftModel.getDraftsForUser(domainId, this.tid, this.user._id);
        const pdict = await this.getProblemDict();
        const staleness: Record<string, boolean> = {};
        const recordStatus: Record<string, string> = {};
        for (const draft of drafts) {
            const pdoc = pdict[draft.pid];
            if (!pdoc) continue;
            const currentFp = problemFingerprint(pdoc.config); // getProblemDict 已解析
            staleness[draft.pid] = currentFp !== draft.problemFingerprint;
        }

        // Look up most recent record per (tid, uid, pid) for programming-style cells.
        try {
            const rdocs = await (record as any)
                .getUserInProblemMulti(domainId, this.user._id, {
                    tid: this.tid,
                    hidden: false,
                })
                .sort({ _id: -1 })
                .limit(200)
                .toArray();
            const journalFloor = this.tsdoc?.examJournalAfter;
            const journalFloorHex = journalFloor instanceof ObjectId ? journalFloor.toHexString() : '';
            for (const r of rdocs || []) {
                const rid = r?._id;
                if (journalFloorHex && rid instanceof ObjectId && rid.toHexString() <= journalFloorHex) continue;
                if (!recordStatus[String(r.pid)]) {
                    recordStatus[String(r.pid)] = String(r.status || '');
                }
            }
        } catch {}

        const showVerdict = this.examPaperAdminPreview || examShowsVerdict(this.tdoc);
        const visibleStatus: Record<string, string> = {};
        for (const [pid, status] of Object.entries(recordStatus)) {
            const pdoc = pdict[Number(pid)];
            const revealed = pdoc ? homeworkKindRevealsVerdict(effectiveProblemKind(pdoc)) : false;
            if (showVerdict || revealed) visibleStatus[pid] = status;
        }
        this.response.body = {
            drafts: showVerdict ? drafts : drafts.map((draft) => {
                if (draft.judgeResult == null) return draft;
                const { judgeResult: _judgeResult, ...rest } = draft;
                return rest;
            }),
            staleness,
            recordStatus: visibleStatus,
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
        const draft = await withContestTeamBoundary(domainId, this.tid, async () => {
            const current = await contest.get(domainId, this.tid);
            const endAt = current.legacyDeadline ? formalSetEnd(current.legacyDeadline.late, current.endAt) : current.endAt;
            const acceptedAt = new Date();
            if (!isExamPaperInWindow({ ...current, endAt }, this.tsdoc, acceptedAt) || (current.legacyDeadline && acceptedAt >= endAt)) {
                throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
            }
            return PaperDraftModel.upsertDraft(domainId, this.tid, pid, this.user._id, {
                answers: parsedAnswers, code, lang, problemFingerprint: fp,
            }, acceptedAt);
        });
        this.response.body = { draft, fingerprintChanged: draft.problemFingerprint !== fp };
    }
}

// ─── POST /api/contests/:tid/paper/lock-kind ──────────────────────────────

class PaperLockKindHandler extends PaperBaseHandler {
    @param('kind', Types.Name)
    async post({ domainId }: { domainId: string }, kind: string) {
        assertExamPaperStartedForWrite(this);
        if (!['single', 'multi', 'blank', 'fill_program', 'subjective'].includes(kind)) {
            throw new ValidationError('kind');
        }
        if (!this.isInWindow()) throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
        if (!this.tdoc.allowSubmitByKind) {
            throw new ValidationError(
                'allowSubmitByKind',
                null,
                localizedErrorText`This contest does not allow per-kind submission. Use finalize to submit.`,
            );
        }
        const pdict = await this.getProblemDict();
        await PaperDraftModel.lockKindForUser(domainId, this.tid, this.user._id, kind as any);

        // Immediate grading for that kind across all objective problems.
        const aggregateResults: Record<string, Record<string, 'correct' | 'wrong' | 'partial'>> = {};
        const paperPids = examPaperPidsOrThrow(this.tdoc, this.tsdoc);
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
            const results = await gradeObjectiveDraft(domainId, this.tid, this.user._id, pid, pdoc, kind);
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
        assertExamPaperStartedForWrite(this);
        if (!this.isInWindow()) throw new ValidationError('contest', null, localizedErrorText`Contest not in active window`);
        assertPidInExamPaper(this.tdoc, this.tsdoc, pid);
        const pdoc = await ProblemModel.get(this.tdoc.domainId, pid, undefined, true);
        if (!pdoc) throw new NotFoundError(localizedErrorText`Problem`);
        const config = parsedProblemConfig(pdoc);
        const type = config?.type || 'default';
        if (!['default', 'program_fill', 'function'].includes(type)) {
            throw new ValidationError('type', null, localizedErrorText`Only default and structured-code problems support immediate submit`);
        }

        const draft = await PaperDraftModel.getDraft(domainId, this.tid, pid, this.user._id);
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

        const rid = await record.add(domainId, pid, this.user._id, lang, finalCode, true, { contest: this.tid, type: 'judge' });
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
        if (Object.keys(values).some((key) => !['roundId', 'code', 'lang', 'autoSaveId'].includes(key))
            || typeof values.roundId !== 'string' || !/^[0-9a-f]{24}$/i.test(values.roundId)
            || typeof values.code !== 'string' || typeof values.lang !== 'string'
            || values.code.length > (system.get('limit.codelength') || 128 * 1024)) throw new ValidationError('code');
        const roundId = new ObjectId(values.roundId);
        const submittedCode = values.code;
        const submittedLang = values.lang;
        if (values.autoSaveId !== undefined && (typeof values.autoSaveId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(values.autoSaveId))) throw new ValidationError('autoSaveId');
        const autoSave = typeof values.autoSaveId === 'string' ? { id: values.autoSaveId,
            hash: createHash('sha256').update(JSON.stringify([values.roundId, pid, submittedLang, submittedCode])).digest('hex') } : null;
        return withContestTeamBoundary(domainId, this.tid, async () => {
            const live = await contest.get(domainId, this.tid);
            const access = await assertSetParticipation(this, live, true);
            if (autoSave && !readStoredSetConfig(live).settings.experience?.autoSaveBeforeEnd) throw new ValidationError('autoSaveId');
            const team = contest.getParticipationMode(live) === 'team'
                ? await contestTeam.getTeamByMember(domainId, this.tid, this.user._id) : null;
            if (contest.getParticipationMode(live) === 'team' && !team) throw new ValidationError('team');
            return withSetParticipantBoundary(domainId, this.tid, participantKey(this.user._id, team?.teamId), async () => {
                if (autoSave) {
                    const prior = await record.getMulti(domainId, { contest: this.tid, uid: this.user._id, setRoundId: roundId, setAutoSaveId: autoSave.id }).limit(1).toArray();
                    if (prior.length) {
                        if (prior[0].setAutoSaveHash !== autoSave.hash) throw new ValidationError('autoSaveId', null, localizedErrorText`自动保存请求内容已变化。`);
                        this.response.body = { rid: prior[0]._id };
                        return;
                    }
                }
                const round = await readParticipantRound(domainId, this.tid, this.user._id, team?.teamId);
                if (!round || !round._id.equals(roundId) || round.state !== 'open' || !round.paperPids.includes(pid)) {
                    throw new ValidationError('roundId', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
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
                const rid = await record.add(domainId, pid, this.user._id, lang, validated?.code ?? submittedCode, true,
                    { contest: this.tid, type: 'judge', vigilSessionKey: access.sessionKey, ...(autoSave ? { setAutoSave: autoSave } : {}) });
                this.response.body = { rid };
                await OplogModel.log(this, 'paper.submit_code', { tid: this.tid, pid, rid, roundId });
            });
        });
    }
}

// ─── POST /paper/:tid/start ───────────────────────────────────────────────

class PaperStartHandler extends PaperBaseHandler {
    async post({ domainId }: { domainId: string }) {
        if (this.examPaperAdminPreview) {
            throw new ValidationError('contest', null, localizedErrorText`预览考试不能开始答题`);
        }
        if (!this.tsdoc?.attend) {
            throw new ContestNotAttendedError(this.tid);
        }
        const { tsdoc, formal } = await withContestTeamBoundary(domainId, this.tid, async () => {
            const current = await contest.get(domainId, this.tid);
            if (!current) throw new NotFoundError(localizedErrorText`Contest`);
            let latest = await contest.getStatus(domainId, this.tid, this.user._id);
            if (!latest?.attend) throw new ContestNotAttendedError(this.tid);
            const formalDoc = formalPaperDoc(current);
            if (isExamPaperFinalized(latest)) {
                latest = await writeExamPaperRetakeStart(domainId, this.tid, this.user._id, formalDoc, latest);
            } else if (!isExamPaperStarted(latest)) {
                assertExamPaperCanStart(formalDoc, latest);
                latest = await writeExamPaperStart(domainId, this.tid, this.user._id, formalDoc);
            }
            return { tsdoc: latest, formal: formalDoc };
        });
        this.tdoc = formal;
        this.tsdoc = tsdoc;
        await OplogModel.log(this, 'paper.start', { tid: this.tid, startAt: tsdoc.startAt });
        this.response.body = {
            started: true,
            startAt: tsdoc.startAt,
            endAt: examPaperPersonalEnd(formal, tsdoc),
        };
    }
}

// ─── POST /api/contests/:tid/paper/finalize ───────────────────────────────

export async function finalizePaperForUser(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: { tdoc?: any; meta?: any } = {},
): Promise<ObjectId[]> {
    const tdoc = options.tdoc || (await contest.get(domainId, tid));
    if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
    if (tdoc.setConfig !== undefined) {
        const { finalizeFormalSetForUser } = require('../lib/course-exam-set') as typeof import('../lib/course-exam-set');
        await finalizeFormalSetForUser(domainId, tid, uid, options.meta?.proctorForced === true);
        return [];
    }
    if (tdoc.rule !== 'exam') return [];
    const existing = await contest.getStatus(domainId, tid, uid);
    if (existing?.paperFinalizedAt instanceof Date && !Number.isNaN(existing.paperFinalizedAt.getTime())) {
        return [];
    }

    const drafts = await PaperDraftModel.getDraftsForUser(domainId, tid, uid);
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
        const recordMeta = { ...(options.meta ? { meta: options.meta } : {}), legacyDraftAcceptedAt: draft.contentAcceptedAt ?? draft.updatedAt };
        const pdoc = pdict[draft.pid];
        if (!pdoc) continue;
        const config = parsedProblemConfig(pdoc);
        const type = config?.type || 'default';

        if (type === 'objective') {
            const isSubjective = effectiveProblemKind(pdoc) === 'subjective';
            if (!isSubjective) await gradeObjectiveDraft(domainId, tid, uid, draft.pid, pdoc);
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
    const tsdoc = await contest.getStatus(domainId, tid, uid);
    if (!(tsdoc?.paperFinalizedAt instanceof Date) || Number.isNaN(tsdoc.paperFinalizedAt.getTime())) {
        const paperFinalizedAt = new Date();
        const examAttemptsUsedNext = examAttemptsUsed(existing) + 1;
        const written = await document.collStatus.findOneAndUpdate(
            {
                domainId,
                docType: document.TYPE_CONTEST,
                docId: tid,
                uid,
                paperFinalizedAt: { $exists: false },
            },
            { $set: { paperFinalizedAt, examAttemptsUsed: examAttemptsUsedNext } },
            { returnDocument: 'after' },
        );
        const settled = written || (await contest.getStatus(domainId, tid, uid));
        if (!(settled?.paperFinalizedAt instanceof Date) || Number.isNaN(settled.paperFinalizedAt.getTime())) {
            throw new ValidationError('contest', null, localizedErrorText`已经交卷`);
        }
        logger.info(
            'Paper finalized domain=%s tid=%s uid=%d rids=%d used=%d paperFinalizedAt=%s result=success',
            domainId,
            String(tid),
            uid,
            rids.length,
            examAttemptsUsed(settled),
            paperFinalizedAt.toISOString(),
        );
    }
    return rids;
}

class PaperFinalizeHandler extends PaperBaseHandler {
    async post({ domainId }: { domainId: string }) {
        if (this.examPaperAdminPreview) {
            throw new ValidationError('contest', null, localizedErrorText`预览考试不能交卷`);
        }
        const rids = await withContestTeamBoundary(domainId, this.tid, async () => {
            const current = await contest.get(domainId, this.tid);
            if (!current) throw new NotFoundError(localizedErrorText`Contest`);
            const latest = await contest.getStatus(domainId, this.tid, this.user._id);
            this.tdoc = current;
            this.tsdoc = latest;
            assertExamPaperStartedForWrite(this);
            const formal = formalPaperDoc(current);
            if (isExamPaperWindowClosed(formal, latest, new Date())) {
                throw new ValidationError('contest', null, localizedErrorText`Contest finalize window has closed`);
            }
            return finalizePaperForUser(domainId, this.tid, this.user._id, { tdoc: formal });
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
                inWindow: t.beginAt.getTime() <= now && now <= t.endAt.getTime(),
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

function homeworkStatementsOpen(tdoc: any, tsdoc: { attend?: number; startAt?: Date | null } | null, manager: boolean): boolean {
    if (contest.isNotStarted(tdoc)) return manager;
    if (!tsdoc?.attend && !contest.isDone(tdoc)) return manager;
    if (contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !manager) return false;
    const hours = tdoc.duration;
    const timed = typeof hours === 'number' && Number.isFinite(hours) && hours > 0;
    if (timed && !contest.isDone(tdoc, tsdoc) && !(tsdoc?.startAt instanceof Date)) return false;
    return true;
}

async function renderBoundHomeworkExamMode(handler: Handler, domainId: string, tid: ObjectId, tdoc: any) {
    const tsdoc = await contest.getStatus(domainId, tid, handler.user._id);
    const isAdminBypass = handler.user.own(tdoc)
        || handler.user.hasPerm(PERM.PERM_EDIT_CONTEST)
        || handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (!isAdminBypass && contest.isClientRequired(tdoc) && contest.isClientFinished(tsdoc) && !contest.isDone(tdoc)) {
        throw new ContestClientFinishedError();
    }
    const manager = canManageWorkspaceContainer(handler.user, tdoc);
    const open = homeworkStatementsOpen(tdoc, tsdoc, manager);
    const pids = (Array.isArray(tdoc.pids) ? tdoc.pids : []).filter((pid: unknown): pid is number => (
        typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    ));
    const pdict: Record<number, any> = {};
    if (open) {
        await Promise.all(pids.map(async (pid) => {
            const pdoc = await ProblemModel.get(domainId, pid, undefined, true);
            if (!pdoc) return;
            pdoc.config = parsedProblemConfig(pdoc);
            pdict[pid] = pdoc;
        }));
    }
    const projected = open ? projectAndAbsolutizeStudentPdict(handler, pdict, tdoc.docId) : {};
    const rows = pids.filter((pid) => pdict[pid]).map((pid) => workspaceProblemInput(pid, pdict[pid]));
    const problems = await scoreWorkspaceProblems(ProblemModel, domainId, tdoc, rows);
    const now = new Date();
    const showRanking = (await contest.canShowScoreboardForUser.call(handler, tdoc, true));
    const postContestViewClosed = contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !manager;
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
    const statementsOpen = workspace.locked === null;
    const visiblePdict = statementsOpen ? projected : {};
    handler.response.body = {
        tdoc,
        pdict: visiblePdict,
        workspace,
        workspaceProblems: visiblePdict,
        langRange: workspaceCodeLangRange(),
        previewMode: false,
        currentUserId: handler.user._id,
        page_name: 'homework_workspace',
    };
    await decorateExamMode(handler, tdoc, 'overview', 'contest_workspace.html', false, null);
    handler.response.template = 'set_workspace.html';
}

class ExamModeEntryHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    /**
     * Client workspace entry. Contest-style pages stay under
     * `/exam-mode/:tid/...` so the Qt client never falls back to the normal
     * OJ sidebar. Exam-rule paper answering keeps the existing paper workflow,
     * which already renders without the OJ sidebar.
     */
    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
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
        if (!boundClient && redirectEndedProgrammingWorkspace(this, tdoc, tsdoc, tid, isAdminBypass)) return;

        // Before the start time, the client workspace may be open for check-in,
        // but students must not receive problem ids/titles in the bootstrap JSON.
        const hideProblemsBeforeStart = contest.isNotStarted(tdoc) && !isAdminBypass;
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

        const projectedPdict = projectAndAbsolutizeStudentPdict(this, pdict, tdoc.docId);
        const now = new Date();
        const mode: SetWorkspace['mode'] = previewMode ? 'preview' : 'client';
        const teachType = teachTypeOfContestRule(tdoc.rule);
        const canManage = canManageWorkspaceContainer(this.user, tdoc);
        const showRanking = (await contest.canShowScoreboardForUser.call(this, tdoc, true));
        const canClarify = tsdoc?.attend === 1 && contest.isOngoing(tdoc);
        const ended = tdoc.endAt instanceof Date && now >= tdoc.endAt;
        const practiceOpen = ended ? getPostContestPracticeState(tdoc, tsdoc, now).open : false;
        const postContestViewClosed = contest.isDone(tdoc, tsdoc) && !allowsPostContestView(tdoc) && !isAdminBypass;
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
        const visiblePids = contestPids.filter((pid) => pdict[pid]);
        const rows = hideProblemsBeforeStart
            ? contestPids.map((pid) => ({
                pid,
                title: '',
                kind: 'programming' as const,
            }))
            : visiblePids.map((pid) => workspaceProblemInput(pid, pdict[pid]));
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
                teamAcm: contest.getParticipationMode(tdoc) === 'team' && tdoc.rule === 'acm' && team !== null,
                submitByKind: false,
                useRoundRoutes: storedSetConfigOrNull(tdoc) !== null,
            }),
        });
        const statementsOpen = workspace.locked === null;
        const visiblePdict = statementsOpen ? projectedPdict : {};
        this.response.body = {
            tdoc: workspaceTdoc,
            pdict: visiblePdict,
            workspace,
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
        await decorateExamMode(this, tdoc, 'overview', 'contest_workspace.html', previewMode, teamContext);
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
    handler.response.redirect = `/exam-mode/${tid.toHexString()}`;
    return true;
}

function redirectEndedProgrammingWorkspace(handler: Handler, tdoc: any, tsdoc: any, tid: ObjectId, isAdminBypass: boolean): boolean {
    if (isAdminBypass || !isPostContestPracticeRule(tdoc?.rule) || !(tdoc?.endAt instanceof Date) || new Date() < tdoc.endAt) {
        return false;
    }
    const practice = getPostContestPracticeState(tdoc, tsdoc);
    const lockoutPending = practice.availableAt instanceof Date && new Date() < practice.availableAt;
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
        if (redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super.get(authoritativeDomainId, tid);
        await decorateExamMode(this, this.tdoc, 'problems', 'contest_problemlist.html', previewMode, teamContext);
    }
}

class ExamModeAnnouncementsHandler extends ContestProblemListHandler {
    // 同 ExamModeProblemListHandler：考试壳不带本场热度统计。
    protected liveStatsEnabled = false;

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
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
    @route('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, pid: number | string, tid?: ObjectId) {
        if (!tid) throw new NotFoundError(localizedErrorText`Contest`);
        if (this.tdoc?.setConfig || this.tdoc?.rule === 'exam') {
            this.response.redirect = `${this.url('paper_layout', { tid })}?section=problems&q=${encodeURIComponent(String(pid))}`;
            return;
        }
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const { tsdoc, isAdminBypass } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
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
        if (redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super._prepare(authoritativeDomainId, pid, tid);
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        if (this.response.redirect) return; // _prepare already bounced.
        await super.get(authoritativeDomainId, tid, false);
        // super.get() rewrote file:// attachments to a *relative* ./<docId>/file/
        // path that breaks under the deep /exam-mode/:tid/problem/:pid URL (and
        // JSON loads leave raw file://). Re-absolutize so problem images load.
        const pdoc = this.response.body?.pdoc;
        if (pdoc && typeof pdoc.content === 'string') {
            pdoc.content = absolutizeProblemFileUrls(this, pdoc.content, pdoc, tid);
        }
        if (pdoc?.programmingStatementView) {
            absolutizeProgrammingStatementFileUrls(this, pdoc.programmingStatementView, pdoc, tid);
        }
        const { previewMode, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'problems', 'problem_detail.html', previewMode, teamContext);
    }
}

class ExamModeScoreboardHandler extends ContestScoreboardHandler {
    @param('tid', Types.ObjectId)
    @param('view', Types.String, true)
    async get(_domainId: string, tid: ObjectId, viewId = 'default') {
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
    @param('tid', Types.ObjectId)
    async prepare(_args: { domainId?: string }, tid: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const { tsdoc } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.tsdoc = tsdoc;
        if (!this.user.own(this.tdoc) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST) && !tsdoc?.attend) {
            bounceExamOverview(this, tid);
            return;
        }
        await super.prepare({ domainId: authoritativeDomainId }, tid);
    }

    async get() {
        if (this.response.redirect) return;
        await super.get();
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } = await ensureExamModeAccess(this, this.authoritativeDomainId(), tid, this.tdoc);
        await decorateExamMode(this, this.tdoc, 'print', 'contest_print.html', previewMode, teamContext);
    }
}

class ExamModeProblemSubmitHandler extends ProblemSubmitHandler {
    @route('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId)
    async _prepare(_domainId: string, pid: number | string, tid?: ObjectId) {
        if (!tid) throw new NotFoundError(localizedErrorText`Contest`);
        const authoritativeDomainId = this.authoritativeDomainId();
        if (await redirectEndedProgrammingWorkspaceBeforeClientAccess(this, authoritativeDomainId, this.tdoc, tid)) return;
        const { tsdoc, isAdminBypass } = await ensureExamModeAccess(this, authoritativeDomainId, tid, this.tdoc);
        this.tsdoc = tsdoc;
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            this.response.redirect = `/exam-mode/${tid.toHexString()}`;
            return;
        }
        if (redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, tid, isAdminBypass)) return;
        await super._prepare(authoritativeDomainId, pid, tid);
    }

    async get() {
        if (this.response.redirect) return;
        await super.get();
        const tid = this.tdoc.docId;
        const { previewMode, teamContext } = await ensureExamModeAccess(this, this.authoritativeDomainId(), tid, this.tdoc);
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
    ) {
        const contestId = tid || this.tdoc?.docId;
        if (!contestId) throw new NotFoundError(localizedErrorText`Contest`);
        const authoritativeDomainId = this.authoritativeDomainId();
        const boundClient = await boundClientSessionForDoc(this, contestId);
        const { previewMode, tsdoc, isAdminBypass, teamContext } = await ensureExamModeAccess(this, authoritativeDomainId, contestId, this.tdoc);
        this.tsdoc = tsdoc;
        if (!isAdminBypass && this.tdoc && contest.isNotStarted(this.tdoc)) {
            bounceExamOverview(this, contestId);
            return;
        }
        if (!boundClient && redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, contestId, isAdminBypass)) return;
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
        );
        if (this.response.redirect || this.request.json) return;
        await decorateExamMode(this, this.tdoc, 'problems', 'record_main.html', previewMode, teamContext);
    }
}

class ExamModeRecordDetailHandler extends RecordDetailHandler {
    @param('rid', Types.ObjectId)
    @param('download', Types.Boolean)
    @param('rev', Types.ObjectId, true)
    async get(_domainId: string, rid: ObjectId, download = false, rev?: ObjectId) {
        const authoritativeDomainId = this.authoritativeDomainId();
        const routeTidArg = this.args?.tid;
        const routeTid = routeTidArg instanceof ObjectId
            ? routeTidArg
            : typeof routeTidArg === 'string' && ObjectId.isValid(routeTidArg)
                ? new ObjectId(routeTidArg)
                : null;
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
        this.response.body = buildExamModeRecordCodePayload({
            ...this.response.body,
            ...(teamContext && !teamContext.canEditCode ? { examRecordDownloadAvailable: false } : {}),
        });
        if (this.request.json) return;
        await decorateExamMode(this, this.tdoc, 'problems', 'record_detail.html', previewMode, teamContext);
    }
}

class ExamModeDiscussionListHandler extends Handler {
    tdoc: any;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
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
