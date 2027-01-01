import { isEqual, omit, pick, throttle } from 'lodash';
import { effectiveProblemKind, homeworkKindRevealsVerdict, isRecord, letterLabel, normalizeSubtasks, readStoredSetConfig, type ProblemConfigFile } from '@hydrooj/common';
import { readYamlCases } from '@hydrooj/common/cases';
import { load as loadYaml } from 'js-yaml';
import { Filter, ObjectId } from 'mongodb';
import {
    localizeError,
    localizedErrorText,
    ContestClientFinishedError,
    ContestNotFoundError,
    ForbiddenError,
    HackRejudgeFailedError,
    NotFoundError,
    PermissionError,
    PretestRejudgeFailedError,
    ProblemConfigError,
    ProblemNotFoundError,
    RecordNotFoundError,
    ValidationError,
} from '../error';
import { RecordDoc, Tdoc } from '../interface';
import { canAccessPostContestPracticeRecord, resolveCanUsePostContestPractice } from '../lib/contest-correction';
import {
    concealHomeworkObjectiveFromStudent,
    concealObjectiveRecord,
    loadHomeworkProblemKinds,
} from '../lib/homework-objective-verdict';
import {
    canManageTeachContainer,
    resolveTeachCapabilitiesForContestDoc,
    type ResolvedTeachAccess,
    type TeachActor,
} from '../lib/teach-permissions';
import { studentContestProblemPids, type ExamPaperStatusClock } from '../lib/exam-paper';
import { currentSetProblemPids, legacyProblemTitles, projectCurrentSetTdoc } from '../lib/set-problem-access';
import { issuedProblemOrder, legacyWorkspacePaper } from '../lib/issued-workspace';
import { assertSetParticipation } from '../lib/set-participation-access';
import { hintOverrideFor } from '../lib/set-hint-overrides';
import { isJudgedSetStatus } from '../lib/set-judged-attempts';
import { canUseSetCapability, isSetManager } from '../lib/set-permissions';
import { isLegacyHintsReleased, projectLiveExamRecord } from '../lib/exam-live-record';
import { canViewVirtualContestRecord, isVirtualAttemptOpen } from '../lib/virtual-contest';
import { buildPersonalPracticeRecordQuery } from '../lib/contest-problem-status';
import { buildExamModeRecordCodePayload, shouldUseLiveClientRecordCodeOnly } from '../lib/exam-mode-record';
import { assertSingleRecordRejudgeAllowed, filterRejudgeRecords } from '../lib/rejudge-eligibility';
import { formatRecordJudgeMessages } from '../lib/record-judge-presentation';
import { matchesRecordConnectionScope, RECORD_PRETEST_CONTEST_ID } from '../lib/record-connection-scope';
import { recordDateRange, resolveRecordUserIds } from '../lib/record-list-filter';
import {
    clientProblemConfig,
    getProblemConfigErrorText,
    parseProblemConfigObject,
    parseStructuredRegionSubmission,
    validateCompiledStructuredConfig,
    validateStructuredCodeJudgeConfig,
} from '../lib/problem-config';
import { parseConfig } from '../lib/testdataConfig';
import { PERM, PRIV, STATUS, STATUS_TEXTS } from '../model/builtin';
import * as contest from '../model/contest';
import * as contestTeam from '../model/contest-team';
import problem, { ProblemDoc } from '../model/problem';
import {
    PROBLEM_ACL_INTERNAL_FIELDS,
    readContextViewableProblem,
    type ProblemAclUser,
    type ProblemViewContext,
} from '../model/problem-access';
import record from '../model/record';
import {
    auditRecordScorePermissionRejection,
    buildRecordScoreAction,
    cancelRecordScore,
    getRecordScoreAction,
    recoverCanceledRecord,
    type RecordScoreAction,
} from '../model/record-score-cancellation';
import { langs } from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import user from '../model/user';
import { ConnectionHandler, param, subscribe, Types } from '../service/server';
import { studentDirectory } from '../service/student-directory';
import { Logger } from '../logger';
import { buildProjection, Time } from '../utils';
import {
    canManageVirtualContest,
    virtualContestService,
    type VirtualContestActor,
    type VirtualContestAttemptDoc,
} from '../model/virtual-contest';
import { assertHomeworkAccessOrHide, ContestDetailBaseHandler, hideAssignRestrictedContest } from './contest';

const logger = new Logger('record-handler');

function isolatedDomainUser<T extends object>(actor: T): T {
    return Object.assign(Object.create(actor), {
        _permitPids: undefined,
        _authoredPids: undefined,
        _maintainedPids: undefined,
        _dataContributionPids: undefined,
        _tagContributionPids: undefined,
        _problemCapabilitiesByPid: undefined,
        _aclFencedPids: undefined,
        _ownsLegacyProblems: undefined,
        _shareGrantPids: undefined,
        _managedContainerPids: undefined,
        _managedContainerPidsLoaded: false,
        _problemAclDomainId: undefined,
        _problemAclLoaded: false,
        _pidNamespaceAuthorIds: undefined,
        _pidNamespaceManagerIds: undefined,
        _pidNamespaceEditAllIds: undefined,
        _pidNamespaceAclDomainId: undefined,
        _pidNamespaceAclLoaded: false,
    }) as T;
}

function resolveAfterDeadlineState(
    domainId: string,
    tid: ObjectId,
    now: Date,
    tdoc: Tdoc,
    options?: { latch?: boolean },
) {
    const examControl = require('../model/exam-control') as typeof import('../model/exam-control');
    return examControl.resolveContestAfterDeadlineState(domainId, tid, now, tdoc, options);
}
const INTERNAL_RECORD_FIELDS = ['scoreCancellation', 'setCodeOperation', 'setAutoSaveId', 'setAutoSaveHash'] as const;
const NON_CONTEST_RECORD_SENTINELS = [record.RECORD_GENERATE, record.RECORD_PRETEST, record.RECORD_VERIFY];
const SCORE_ACTION_PROBLEM_PROJECTION = [
    'domainId',
    'docId',
    'pid',
    'problemKind',
    'codeEvaluationStatus',
    'structureRevision',
    'config',
    'data',
    'reference',
] as const;

function isExpectedScoreActionPreflightError(error: unknown): boolean {
    return (
        error instanceof ValidationError ||
        error instanceof ProblemConfigError ||
        error instanceof ProblemNotFoundError ||
        Boolean(getProblemConfigErrorText(error))
    );
}

/**
 * Batch score-action preflight for the record list page:
 * 1. Filters locked legacy / unbound set records per domain in one batch.
 * 2. Loads and validates each distinct problem config once per page.
 * 3. Fetches `code` on demand only for `program_fill` / `function` records missing `code`.
 */
export async function resolveRecordListScoreActions(rdocs: RecordDoc[]): Promise<Record<string, RecordScoreAction>> {
    const candidates: Array<{ rdoc: RecordDoc; action: RecordScoreAction }> = [];
    for (const rdoc of rdocs) {
        const action = buildRecordScoreAction(rdoc, true);
        if (action) candidates.push({ rdoc, action });
    }
    if (!candidates.length) return {};

    const byDomain = new Map<string, Array<{ rdoc: RecordDoc; action: RecordScoreAction }>>();
    for (const entry of candidates) {
        const list = byDomain.get(entry.rdoc.domainId) || [];
        list.push(entry);
        byDomain.set(entry.rdoc.domainId, list);
    }

    const actions: Record<string, RecordScoreAction> = {};

    for (const [candDomainId, domainEntries] of byDomain) {
        const { eligible } = await filterRejudgeRecords(
            candDomainId,
            domainEntries.map((entry) => entry.rdoc),
            { skipEndedContests: false },
        );
        const eligibleIds = new Set(eligible.map((rdoc) => rdoc._id.toHexString()));
        const eligibleEntries = domainEntries.filter((entry) => eligibleIds.has(entry.rdoc._id.toHexString()));
        if (!eligibleEntries.length) continue;

        const byPid = new Map<number, Array<{ rdoc: RecordDoc; action: RecordScoreAction }>>();
        for (const entry of eligibleEntries) {
            const group = byPid.get(entry.rdoc.pid) || [];
            group.push(entry);
            byPid.set(entry.rdoc.pid, group);
        }
        const uniquePids = Array.from(byPid.keys());
        const pdocs = await problem
            .getMulti(candDomainId, { docId: { $in: uniquePids } }, [...SCORE_ACTION_PROBLEM_PROJECTION])
            .toArray();
        const pdocByPid = new Map<number, ProblemDoc>(pdocs.map((pdoc) => [pdoc.docId, pdoc]));

        const refsByDomain = new Map<string, Set<number>>();
        for (const pdoc of pdocs) {
            if (pdoc.reference) {
                const refSet = refsByDomain.get(pdoc.reference.domainId) || new Set<number>();
                refSet.add(pdoc.reference.pid);
                refsByDomain.set(pdoc.reference.domainId, refSet);
            }
        }
        const refDocs = new Map<string, ProblemDoc>();
        for (const [refDomainId, refPidSet] of refsByDomain) {
            const fetched = await problem
                .getMulti(refDomainId, { docId: { $in: Array.from(refPidSet) } }, [...SCORE_ACTION_PROBLEM_PROJECTION])
                .toArray();
            for (const refDoc of fetched) {
                refDocs.set(`${refDomainId}/${refDoc.docId}`, refDoc);
            }
        }

        const structuredChecks: Array<{
            entry: { rdoc: RecordDoc; action: RecordScoreAction };
            problemKind: 'program_fill' | 'function';
            judgeConfig: any;
        }> = [];
        const missingCodeRids: ObjectId[] = [];

        for (const [pid, group] of byPid) {
            let pdoc = pdocByPid.get(pid);
            if (!pdoc) continue;
            if (pdoc.reference) {
                pdoc = refDocs.get(`${pdoc.reference.domainId}/${pdoc.reference.pid}`);
                if (!pdoc) continue;
            }
            let judgeConfig: any;
            let problemKind: string;
            try {
                problem.assertProblemReadyForUse(pdoc, { actor: group[0].rdoc.uid, stage: 'judge-queue' });
                judgeConfig =
                    parseProblemConfigObject(pdoc) ??
                    (pdoc.config == null || (typeof pdoc.config === 'string' && !pdoc.config.trim()) ? {} : null);
                if (!judgeConfig) throw new ProblemConfigError();
                problemKind = effectiveProblemKind(pdoc);
                if (['program_fill', 'function'].includes(judgeConfig.type)) {
                    validateStructuredCodeJudgeConfig(judgeConfig, problemKind as 'program_fill' | 'function');
                }
                validateCompiledStructuredConfig(problemKind, judgeConfig);
            } catch (error) {
                if (isExpectedScoreActionPreflightError(error)) continue;
                logger.error(
                    'Record list score action preflight failed unexpectedly domain=%s pid=%d error=%o',
                    candDomainId,
                    pid,
                    error,
                );
                throw error;
            }

            if (['program_fill', 'function'].includes(judgeConfig.type) && ['program_fill', 'function'].includes(problemKind)) {
                for (const entry of group) {
                    structuredChecks.push({
                        entry,
                        problemKind: problemKind as 'program_fill' | 'function',
                        judgeConfig,
                    });
                    if (entry.rdoc.code === undefined) {
                        missingCodeRids.push(entry.rdoc._id);
                    }
                }
            } else {
                for (const entry of group) {
                    actions[entry.rdoc._id.toHexString()] = entry.action;
                }
            }
        }

        if (structuredChecks.length) {
            const codeByRid = new Map<string, string | undefined>();
            if (missingCodeRids.length) {
                const codeDocs = await record.coll
                    .find({ domainId: candDomainId, _id: { $in: missingCodeRids } })
                    .project<{ _id: ObjectId; code?: string }>({ _id: 1, code: 1 })
                    .toArray();
                for (const doc of codeDocs) {
                    codeByRid.set(doc._id.toHexString(), doc.code);
                }
            }
            for (const { entry, problemKind, judgeConfig } of structuredChecks) {
                const code = entry.rdoc.code !== undefined ? entry.rdoc.code : codeByRid.get(entry.rdoc._id.toHexString());
                try {
                    parseStructuredRegionSubmission(problemKind, judgeConfig.template, code);
                    const expectedLang = problemKind === 'program_fill' && judgeConfig.mode === 'text' ? '_' : judgeConfig.template?.lang;
                    if (entry.rdoc.lang !== expectedLang) continue;
                    actions[entry.rdoc._id.toHexString()] = entry.action;
                } catch (error) {
                    if (isExpectedScoreActionPreflightError(error)) continue;
                    logger.error(
                        'Record list structured score action preflight failed unexpectedly domain=%s rid=%s pid=%d error=%o',
                        candDomainId,
                        entry.rdoc._id.toHexString(),
                        entry.rdoc.pid,
                        error,
                    );
                    throw error;
                }
            }
        }
    }

    return actions;
}

async function canSearchRecordStudents(actor: TeachActor, tdoc?: Tdoc): Promise<boolean> {
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (!tdoc) return false;
    const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, actor, tdoc);
    return access.canViewRoster;
}

/**
 * Single-record rejudge / score-cancellation authorization (W4 5-step check).
 * NEVER relies on `handler.tdoc`, because `RecordDetailHandler.prepare` clears
 * `this.tdoc = undefined` for individual contests.
 */
export async function canRejudgeOrCancelRecord(
    domainId: string,
    actor: TeachActor,
    rdoc: RecordDoc,
    prefetchedTdoc?: Tdoc | null,
): Promise<boolean> {
    if (actor.hasPerm(PERM.PERM_REJUDGE)) return true;
    // Step 1: same domain
    if (!domainId || rdoc.domainId !== domainId) return false;
    // Step 2: real contest ObjectId (exclude ordinary problem bank, pretest, generate, verify)
    if (!(rdoc.contest instanceof ObjectId) || isNonContestSentinel(rdoc.contest)) return false;
    // Step 3: exclude virtual attempts and post-contest practice / practice-pretest
    if (rdoc.virtualAttemptId || rdoc.setPractice || rdoc.setPracticePretest) return false;
    // Step 4: live-read contest document (or reuse verified refreshed prefetchedTdoc) and verify domain + rejudge_records capability
    let tdoc: Tdoc | null = null;
    if (
        prefetchedTdoc &&
        prefetchedTdoc.domainId === domainId &&
        prefetchedTdoc.docId instanceof ObjectId &&
        prefetchedTdoc.docId.equals(rdoc.contest)
    ) {
        tdoc = prefetchedTdoc;
    } else {
        try {
            tdoc = await contest.get(domainId, rdoc.contest);
        } catch (error) {
            if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
                return false;
            }
            throw error;
        }
    }
    if (!tdoc || tdoc.domainId !== domainId) return false;
    const access = await resolveTeachCapabilitiesForContestDoc(domainId, actor, tdoc);
    return access.canRejudgeRecords;
}

async function resolveRecordListScoreActionsForActor(
    domainId: string,
    actor: TeachActor,
    rdocs: RecordDoc[],
    prefetchedTdoc?: Tdoc | null,
): Promise<Record<string, RecordScoreAction>> {
    if (!rdocs.length) return {};
    if (actor.hasPerm(PERM.PERM_REJUDGE)) {
        return resolveRecordListScoreActions(rdocs);
    }
    const contestPermCache = new Map<string, boolean>();
    const eligible: RecordDoc[] = [];
    for (const rdoc of rdocs) {
        if (!domainId || rdoc.domainId !== domainId) continue;
        if (!(rdoc.contest instanceof ObjectId) || isNonContestSentinel(rdoc.contest)) continue;
        if (rdoc.virtualAttemptId || rdoc.setPractice || rdoc.setPracticePretest) continue;
        const key = rdoc.contest.toHexString();
        let allowed = contestPermCache.get(key);
        if (allowed === undefined) {
            allowed = await canRejudgeOrCancelRecord(domainId, actor, rdoc, prefetchedTdoc);
            contestPermCache.set(key, allowed);
        }
        if (allowed) eligible.push(rdoc);
    }
    if (!eligible.length) return {};
    return resolveRecordListScoreActions(eligible);
}

async function recordUserIds(domainId: string, query: string, allowStudents: boolean) {
    return resolveRecordUserIds(query, async (value) =>
        (/^\d+$/.test(value) ? await user.getById(domainId, +value) : null)
        || await user.getByUname(domainId, value)
        || await user.getByEmail(domainId, value),
    allowStudents ? (value) => studentDirectory().searchBoundStudents(domainId, value, 0) : undefined);
}

function isNonContestSentinel(contestId: unknown): boolean {
    return contestId instanceof ObjectId && NON_CONTEST_RECORD_SENTINELS.some((sentinel) => sentinel.equals(contestId));
}

function isVerifyRecord(contestId: unknown): boolean {
    return contestId instanceof ObjectId && record.RECORD_VERIFY.equals(contestId);
}

function assertVerifyRecordVisible(
    rdoc: RecordDoc,
    actor: { _id: number; hasPriv: (priv: number) => boolean },
    practice: boolean,
) {
    if (!isVerifyRecord(rdoc.contest)) return;
    if (!practice && (rdoc.uid === actor._id || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM))) return;
    logger.warn(
        'Verify record view rejected domain=%s uid=%d rid=%s stage=detail result=denied',
        rdoc.domainId,
        actor._id,
        rdoc._id.toHexString(),
    );
    throw new PermissionError(PERM.PERM_VIEW_RECORD);
}

function isContestNotFoundError(error: unknown): boolean {
    return error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError');
}

async function hideLoadedContest(domainId: string, tdoc: Tdoc, actor: any) {
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return;
    if (tdoc.rule === 'homework') await assertHomeworkAccessOrHide(domainId, tdoc, actor);
    else await hideAssignRestrictedContest(domainId, tdoc, actor);
}

async function assertSetRecordAccess(handler: Parameters<typeof assertSetParticipation>[0], tdoc: Tdoc) {
    const { status } = await assertSetParticipation(handler, tdoc, false);
    if (tdoc._code && !status?.attend && !isSetManager(tdoc, handler.user)) throw new PermissionError(PERM.PERM_VIEW_RECORD);
}

/** Viewing the grades list alone does not grant unfiltered record feedback. */
function hasFullRecordAccess(access?: ResolvedTeachAccess | null) {
    return Boolean(access?.canViewCode || access?.canGrade || access?.canRejudgeRecords);
}

function canSeeConcealedLegacyObjective(
    actor: TeachActor,
    tdoc: Tdoc | undefined | null,
    access: ResolvedTeachAccess | null | undefined,
): boolean {
    return Boolean(
        access?.canViewGrades
        || hasFullRecordAccess(access)
        || (tdoc?.rule === 'homework' && canManageTeachContainer(actor, 'homework', tdoc)),
    );
}

function shouldProjectRecord(actor: TeachActor, tdoc: Tdoc, access: ResolvedTeachAccess | null, scope: 'list' | 'details') {
    return !hasFullRecordAccess(access) && !actor.own(tdoc, scope === 'details') && !actor.hasPerm(PERM.PERM_EDIT_CONTEST);
}

function sameRecordPolicy(previous: Tdoc, latest: Tdoc) {
    // Joining changes the counter. Each viewer's attendance is checked separately.
    return isEqual(omit(previous, 'attend'), omit(latest, 'attend'));
}

function recordFeedbackWindow(tdoc?: Tdoc, afterDeadlineOpen?: boolean) {
    const now = Date.now();
    if (tdoc?.beginAt && now < tdoc.beginAt.getTime()) return 'upcoming';
    if (afterDeadlineOpen !== undefined) return afterDeadlineOpen ? 'ended' : 'open';
    return tdoc?.endAt && now >= tdoc.endAt.getTime() ? 'ended' : 'open';
}

function hasRoundFeedback(tdoc: Tdoc) {
    if (!tdoc?.setConfig) return false;
    const { feedback } = readStoredSetConfig(tdoc).settings;
    return feedback.code.when === 'after_round' || feedback.objective.when === 'after_round';
}

function closeUnstableRecordPolicy(handler: ConnectionHandler, tdoc: Tdoc, rid: ObjectId) {
    logger.info('Record policy changed repeatedly domain=%s tid=%s rid=%s uid=%d',
        tdoc.domainId, tdoc.docId, rid, handler.user._id);
    handler.close(1013, 'Record policy changed, please reconnect');
}

async function recheckSetRecordParticipation(
    handler: ConnectionHandler & { isDisposed?: () => boolean },
    tdoc: Tdoc,
    rid: ObjectId,
): Promise<boolean> {
    if (handler.isDisposed?.()) return false;
    try {
        await assertSetRecordAccess(handler, tdoc);
        return !handler.isDisposed?.();
    } catch (error) {
        if (handler.isDisposed?.()) return false;
        if (error instanceof PermissionError || error instanceof ContestNotFoundError
            || error instanceof ContestClientFinishedError || error instanceof ValidationError) {
            logger.info('Record connection access revoked domain=%s tid=%s rid=%s uid=%d reason=%s',
                tdoc.domainId, tdoc.docId, rid, handler.user._id, error.message);
            if (!handler.active) return false;
            handler.close(4003, 'Problem set record access revoked');
            return false;
        }
        throw error;
    }
}

async function projectRecordProblem(
    tdoc: Tdoc | undefined,
    actor: Parameters<typeof isSetManager>[1],
    pdoc: ProblemDoc,
    canViewSet?: boolean,
) {
    if (!tdoc?.setConfig || isSetManager(tdoc, actor)) return pdoc;
    const canView = canViewSet ?? (await canUseSetCapability(tdoc, actor, 'view'));
    if (!canView) {
        const config = pdoc.config && typeof pdoc.config === 'object' ? pdoc.config : { type: 'default' };
        const questions: unknown = 'questions' in config ? config.questions : undefined;
        return {
            ...pick(pdoc, ['domainId', 'docId', 'pid', 'problemKind']),
            title: '题目不可见',
            config: {
                type: config.type,
                ...(Array.isArray(questions) ? { questions: questions.map((question) => pick(question, ['key', 'kind', 'score', 'presentation'])) } : {}),
            },
        };
    }
    return readStoredSetConfig(tdoc).settings.experience?.showDifficulty ? pdoc : omit(pdoc, ['difficulty']);
}

function canRejudgeVirtualOnList(
    actor: VirtualContestActor,
    tdoc: Tdoc | undefined,
    rdocs: RecordDoc[],
): boolean {
    if (!rdocs.some((rdoc) => rdoc.virtualAttemptId)) return false;
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_EDIT_CONTEST)) return true;
    return Boolean(tdoc && canManageVirtualContest(actor, tdoc));
}

const STABLE_VIEW_AUTHORIZATION_FIELDS = ['domainId', 'docId', 'owner', 'hidden', 'authoringMode', 'pidNamespaceId', 'managedAuthoring'] as const;

function stableViewProjection(projection: readonly (keyof ProblemDoc)[]): (keyof ProblemDoc)[] {
    // ACL coordination fields are persisted but absent from ProblemDoc; they are
    // projected out again by stripUnrequestedStableViewFields.
    return Array.from(new Set([...projection, ...STABLE_VIEW_AUTHORIZATION_FIELDS, ...PROBLEM_ACL_INTERNAL_FIELDS])) as (keyof ProblemDoc)[];
}

function stripUnrequestedStableViewFields(pdoc: ProblemDoc | null, requested: readonly (keyof ProblemDoc)[]): ProblemDoc | null {
    if (!pdoc) return null;
    const wanted = new Set(requested);
    for (const field of STABLE_VIEW_AUTHORIZATION_FIELDS) {
        if (!wanted.has(field)) delete pdoc[field];
    }
    return pdoc;
}

async function parseProjectedConfig(pdoc: ProblemDoc, projection: readonly string[], rawConfig: boolean) {
    if (rawConfig || !projection.includes('config')) return pdoc;
    try {
        pdoc.config = await parseConfig(pdoc.config as string | ProblemConfigFile, pdoc.data?.map((item) => item.name) || []);
    } catch (error) {
        pdoc.config = `Cannot parse: ${(error as Error).message}`;
    }
    return pdoc;
}

function createStableProblemRead(domainId: string, pid: string | number, projection: readonly (keyof ProblemDoc)[], rawConfig = false) {
    const readProjection = stableViewProjection(projection);
    return async (filter?: Filter<ProblemDoc>) => {
        if (!filter) return problem.get(domainId, pid, readProjection, rawConfig);
        const [res] = await problem.getMulti(domainId, filter, readProjection).limit(1).toArray();
        if (!res) return null;
        return parseProjectedConfig(res, readProjection, rawConfig);
    };
}

async function readRecordContextProblem(
    domainId: string,
    // eslint-disable-next-line ts/no-shadow
    user: ProblemAclUser,
    context: ProblemViewContext,
    pid: string | number,
    projection: readonly (keyof ProblemDoc)[],
    rawConfig = false,
) {
    const pdoc = await readContextViewableProblem(domainId, user, context, {
        readDirectStable: createStableProblemRead(domainId, pid, projection, rawConfig),
        readContainer: () => problem.get(domainId, pid, [...projection], rawConfig),
    });
    return stripUnrequestedStableViewFields(pdoc, projection);
}

type TestHints = Record<string, { hint?: string; videoUrl?: string }>;

/** Use the judge's IDs even when subtasks or cases have been reordered. */
async function publicTestHints(raw: unknown, override: 'on' | 'off' | undefined, visibleCases: ReadonlySet<string> | null): Promise<TestHints> {
    const config = typeof raw === 'string' ? loadYaml(raw) : raw;
    if (config == null) return {};
    if (!isRecord(config)) throw new TypeError('Expected a problem configuration object');
    if (config.cases == null && config.subtasks == null) return {};
    const { subtasks, time, memory } = await readYamlCases(config);
    const hints: TestHints = {};
    for (const task of normalizeSubtasks(subtasks ?? [], (file) => file, time, memory, true)) {
        for (const item of task.cases) {
            const key = `${task.id}-${item.id}`;
            if (visibleCases && !visibleCases.has(key)) continue;
            const allowed = override !== 'off' && (item.hintPublic === true || (override === 'on' && item.hintTeacher === true));
            const hint = allowed && typeof item.hint === 'string' && item.hint;
            const videoUrl = (item.videoPublic ?? item.hintPublic) === true && item.videoUrl;
            if (hint || videoUrl) {
                hints[key] = {
                    ...(hint ? { hint } : {}),
                    ...(videoUrl ? { videoUrl } : {}),
                };
            }
        }
    }
    return hints;
}

function formalHintSet(rdoc: RecordDoc, tdoc?: Tdoc) {
    return tdoc && rdoc.contest instanceof ObjectId && !isNonContestSentinel(rdoc.contest)
        && rdoc.contest.equals(tdoc.docId) && !rdoc.virtualAttemptId ? tdoc : null;
}

function hintsReleased(
    tdoc: Tdoc | undefined,
    immediateVerdict: boolean,
    status?: Awaited<ReturnType<typeof contest.getStatus>>,
    afterDeadlineOpen?: boolean,
) {
    if (!tdoc || tdoc.setConfig || immediateVerdict) return true;
    return isLegacyHintsReleased(tdoc, immediateVerdict, contest.isDone(tdoc, status), status, { afterDeadlineOpen });
}

function hasJudgedCases(rdoc: RecordDoc) {
    return rdoc.judging !== true && Number.isInteger(rdoc.status) && isJudgedSetStatus(rdoc.status) && !!rdoc.testCases?.length;
}

/** Only use cases left by the current round's feedback projection. */
async function recordTestHints(
    rdoc: RecordDoc,
    tdoc: Tdoc | undefined,
    actor: TeachActor & ProblemAclUser,
    context: ProblemViewContext,
    canViewProblem?: boolean,
): Promise<TestHints> {
    const formal = formalHintSet(rdoc, tdoc);
    if ((formal || tdoc?.setConfig) && !hasJudgedCases(rdoc)) return {};
    if (tdoc?.setConfig && !(canViewProblem ?? await canUseSetCapability(tdoc, actor, 'view'))) return {};
    const visibleCases = formal ? new Set(rdoc.testCases.map((entry) => `${entry.subtaskId ?? 1}-${entry.id}`)) : null;
    const raw = await readRecordContextProblem(
        rdoc.domainId, actor, context, rdoc.pid, ['domainId', 'docId', 'config', 'reference'], true,
    );
    if (!raw) throw new ProblemNotFoundError(rdoc.domainId, rdoc.pid);
    let source = raw;
    if (raw.reference) {
        const referenced = await problem.get(raw.reference.domainId, raw.reference.pid, ['config'], true);
        if (!referenced) throw new ProblemNotFoundError(raw.reference.domainId, raw.reference.pid);
        source = referenced;
    }
    try {
        return await publicTestHints(source.config, formal ? hintOverrideFor(formal, rdoc.pid) : undefined, visibleCases);
    } catch (error) {
        throw new Error(`record_hint_config_invalid domain=${rdoc.domainId} pid=${rdoc.pid} rid=${rdoc._id}`, { cause: error });
    }
}

async function canViewRecordCode(params: {
    handler: Pick<ContestDetailBaseHandler, 'user' | 'domain'>;
    rdoc: RecordDoc;
    tdoc?: Tdoc;
    tsdoc?: { attend?: number } | null;
    selfStatus?: number;
    contextualProblemAccess: boolean;
    teamRecordAccess: boolean;
    canShowRecordForUser?: boolean;
    hasRealContestRecord?: boolean;
    afterDeadlineOpen?: boolean;
}): Promise<boolean> {
    const { handler, rdoc, tdoc, tsdoc, selfStatus, contextualProblemAccess, teamRecordAccess } = params;
    const actor = handler.user;
    let canView = isVerifyRecord(rdoc.contest)
        ? rdoc.uid === actor._id || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        : !contextualProblemAccess && tdoc && contest.getParticipationMode(tdoc) === 'team'
          ? teamRecordAccess
          : rdoc.uid === actor._id;
    canView ||= actor.hasPriv(PRIV.PRIV_READ_RECORD_CODE);
    canView ||= actor.hasPerm(PERM.PERM_READ_RECORD_CODE);
    canView ||= actor.hasPerm(PERM.PERM_READ_RECORD_CODE_ACCEPT) && selfStatus === STATUS.STATUS_ACCEPTED;
    const includeContestGrants = params.hasRealContestRecord !== undefined ? params.hasRealContestRecord : Boolean(tdoc);
    if (includeContestGrants && tdoc) {
        const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, actor, tdoc);
        if (access.canViewCode) return true;
        if (!access.isCollaborator && tdoc.setConfig && readStoredSetConfig(tdoc).settings.authorization) {
            const showRecord = params.canShowRecordForUser ?? (await contest.canShowRecordForUser.call(handler, tdoc));
            canView ||= showRecord;
        }
        const contestEndedForCode = contest.isDone(tdoc)
            && (
                params.afterDeadlineOpen === undefined
                || !(tdoc.endAt instanceof Date)
                || Date.now() < tdoc.endAt.getTime()
                || params.afterDeadlineOpen
            );
        if (contest.getParticipationMode(tdoc) !== 'team' && tdoc.allowViewCode && contestEndedForCode) {
            const status = tsdoc !== undefined ? tsdoc : await contest.getStatus(rdoc.domainId, tdoc.docId, actor._id);
            canView ||= !!status?.attend;
        }
    }
    return canView;
}

async function getCurrentTeamForRecord(domainId: string, rdoc: RecordDoc, uid: number): Promise<contestTeam.ContestTeamDoc | null> {
    if (!(rdoc.contest instanceof ObjectId) || !(rdoc.contestTeamId instanceof ObjectId)) return null;
    if (isNonContestSentinel(rdoc.contest)) return null;
    const team = await contestTeam.getTeam(domainId, rdoc.contest, rdoc.contestTeamId);
    return team?.memberUids.includes(uid) ? team : null;
}

async function canAccessCurrentTeamRecord(domainId: string, rdoc: RecordDoc, uid: number): Promise<boolean> {
    return !!(await getCurrentTeamForRecord(domainId, rdoc, uid));
}

async function assertVirtualContestRecordAccess(
    domainId: string,
    rdoc: RecordDoc,
    actor: { _id: number; hasPerm: (...perm: bigint[]) => boolean; hasPriv: (priv: number) => boolean; own: (doc: { owner?: number }) => boolean },
): Promise<VirtualContestAttemptDoc> {
    if (!rdoc.virtualAttemptId || !rdoc.sourceContestId) throw new PermissionError(PERM.PERM_VIEW_RECORD);
    const attempt = await virtualContestService.getAttempt(domainId, rdoc.virtualAttemptId);
    if (String(attempt.sourceContestId) !== String(rdoc.sourceContestId)) {
        throw new PermissionError(PERM.PERM_VIEW_RECORD);
    }
    const tdoc = await contest.get(domainId, attempt.sourceContestId);
    const mine = await virtualContestService.getOfficialAttempt(domainId, attempt.sourceContestId, actor._id);
    if (
        !canViewVirtualContestRecord({
            attempt,
            viewerUid: actor._id,
            canManage: canManageVirtualContest(actor, tdoc),
            viewerHasEnded: mine?.status === 'ended',
        })
    ) {
        throw new PermissionError(PERM.PERM_VIEW_RECORD);
    }
    return attempt;
}

export class RecordListHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId, true)
    async __prepare(domainId: string, tid: ObjectId) {
        if (!tid) return;
        try {
            await super.__prepare(domainId, tid);
        } catch (error) {
            if (this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) && this.tdoc && isContestNotFoundError(error)) return;
            throw error;
        }
    }

    @param('page', Types.PositiveInt, true)
    @param('pid', Types.ProblemId, true)
    @param('tid', Types.ObjectId, true)
    @param('practice', Types.Boolean)
    @param('virtual', Types.Boolean)
    @param('uidOrName', Types.String, true)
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
        domainId: string,
        page = 1,
        pid?: string | number,
        tid?: ObjectId,
        practice = false,
        virtual = false,
        uidOrName?: string,
        lang?: string,
        status?: number,
        full = false,
        all = false,
        allDomain = false,
        stat = false,
        from = '',
        to = '',
        workspaceHistory = false,
    ) {
        const notification = [];
        let tdoc = null;
        let invalid = false;
        let teamRecordAccess = false;
        let postContestPracticeActive = false;
        let virtualAttemptOpen = false;
        let virtualAttemptPids: number[] | undefined;
        this.response.template = 'record_main.html';
        // tid undefined → practice mode. The Node MongoDB driver strips
        // {contest: undefined} from the filter, which would otherwise let
        // pretest records (contest = RECORD_PRETEST sentinel) leak into
        // the per-problem "提交记录" list. Build the contest filter
        // explicitly to keep practice records (no contest field) only.
        let q: Filter<RecordDoc> = tid ? { contest: tid } : { contest: { $exists: false }, virtualAttemptId: { $exists: false } };
        if (practice && !tid) throw new PermissionError(PERM.PERM_VIEW_RECORD);
        if (virtual && practice) throw new ValidationError('virtual');
        if (virtual && !tid) throw new ValidationError('tid');
        if (virtual && (all || allDomain)) throw new ValidationError('virtual');
        if (tid && (all || allDomain)) throw new ValidationError('tid');
        if (full) uidOrName = this.user._id.toString();
        if (uidOrName) {
            const uids = await recordUserIds(domainId, uidOrName, await canSearchRecordStudents(this.user, this.tdoc));
            q.uid = uids.length === 1 ? uids[0] : { $in: uids };
            if (!uids.length) invalid = true;
        }
        let mainContestAccess: ResolvedTeachAccess | null = null;
        if (tid) {
            tdoc = this.tdoc || await contest.get(domainId, tid);
            if (tdoc) {
                mainContestAccess = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, tdoc);
                if (!mainContestAccess.canView) await hideLoadedContest(domainId, tdoc, this.user);
            }
            this.tdoc = tdoc;
            if (!tdoc) throw localizeError(new ContestNotFoundError(domainId, pid), 'Contest {0} not found.', tid);
            if (tdoc.setConfig && !practice && !virtual) await assertSetRecordAccess(this, tdoc);
            if (virtual) {
                const attempt = await virtualContestService.getOfficialAttempt(domainId, tid, this.user._id);
                if (!attempt) throw new ValidationError('virtual', null, localizedErrorText`虚拟参赛尚未开始`);
                const canManage = canManageVirtualContest(this.user, tdoc);
                if (!canManage && attempt.uid !== this.user._id) throw new PermissionError(PERM.PERM_VIEW_RECORD);
                virtualAttemptOpen = isVirtualAttemptOpen(attempt);
                virtualAttemptPids = attempt.snapshot.pids;
                q = { virtualAttemptId: attempt._id, uid: canManage && uidOrName ? q.uid : attempt.uid };
            } else {
                postContestPracticeActive = practice && await resolveCanUsePostContestPractice(tdoc, this.tsdoc);
                if (practice && !postContestPracticeActive) throw new PermissionError(PERM.PERM_VIEW_RECORD);
                if (postContestPracticeActive) {
                    if (!pid || all || allDomain || (q.uid !== undefined && q.uid !== this.user._id)) {
                        throw new PermissionError(PERM.PERM_VIEW_RECORD);
                    }
                    q = buildPersonalPracticeRecordQuery(this.user._id, tdoc.pids);
                } else if (contest.getParticipationMode(tdoc) === 'team' && q.uid === this.user._id) {
                    const team = await contestTeam.getTeamByMember(domainId, tid, this.user._id);
                    if (team) {
                        delete q.uid;
                        q.contestTeamId = team.teamId;
                        teamRecordAccess = true;
                    } else this.checkPerm(PERM.PERM_VIEW_RECORD);
                }
                if (!postContestPracticeActive) {
                    const hasCollabRecordList = mainContestAccess?.canViewGrades || hasFullRecordAccess(mainContestAccess);
                    if (!teamRecordAccess && q.uid !== this.user._id && !hasCollabRecordList && (!tdoc.setConfig || !await contest.canShowRecordForUser.call(this, tdoc, true, 'list'))) this.checkPerm(PERM.PERM_VIEW_RECORD);
                    const ownRecords = teamRecordAccess || q.uid === this.user._id;
                    // An open exam keeps the scoreboard hidden. That must not block a student from reading their own submissions.
                    const examOwnRecords = (tdoc.setConfig || tdoc.rule === 'exam') && ownRecords && (await contest.canShowSelfRecordForUser.call(this, tdoc, true));
                    const canListOthers = hasCollabRecordList || (await contest.canShowRecordForUser.call(this, tdoc, true, 'list'));
                    if (!examOwnRecords && !canListOthers && !(await contest.canShowScoreboardForUser.call(this, tdoc, true))) {
                        throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
                    }
                    if (!(ownRecords ? await contest.canShowSelfRecordForUser.call(this, tdoc, true) : canListOthers)) {
                        throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
                    }
                    if (!(await contest.getStatus(domainId, tid, this.user._id))?.attend) {
                        const name = tdoc.rule === 'homework' ? "You haven't claimed this homework yet." : "You haven't attended this contest yet.";
                        notification.push({ name, args: { type: 'note' }, checker: () => true });
                    }
                }
            }
        } else if (q.uid !== this.user._id) this.checkPerm(PERM.PERM_VIEW_RECORD);
        else if (q.uid === this.user._id) {
            q = { $or: [{ contest: { $exists: false }, virtualAttemptId: { $exists: false } }, { virtualAttemptId: { $exists: true } }], uid: this.user._id };
        }
        const canManageContest = !!tdoc && (Boolean(mainContestAccess?.canView) || this.user.own(tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST));
        const paper = tdoc && !virtual && !canManageContest && this.tsdoc?.attend
            ? await legacyWorkspacePaper(tdoc, this.user._id, this.tsdoc) : null;
        const issuedPids = paper ? issuedProblemOrder(paper, studentContestProblemPids(tdoc, this.tsdoc)) : null;
        if (pid) {
            if (typeof pid === 'string' && tdoc && /^[A-Z]+$/.test(pid)) {
                const visiblePids = virtualAttemptPids ?? issuedPids ?? await currentSetProblemPids(tdoc, this.user._id, canManageContest) ?? studentContestProblemPids(
                    tdoc,
                    this.tsdoc,
                    canManageContest,
                );
                const resolved = visiblePids.find((_pid, index) => letterLabel(index) === pid);
                if (resolved === undefined) throw new ProblemNotFoundError(domainId, pid);
                pid = resolved;
            }
            const pdoc = tdoc
                ? await problem.get(domainId, pid)
                : await problem.getViewableAuthorized(domainId, pid, this.user, problem.PROJECTION_LIST);
            if (pdoc) {
                if (
                    postContestPracticeActive &&
                    !canAccessPostContestPracticeRecord(tdoc, this.tsdoc, {
                        pid: pdoc.docId,
                        actorUid: this.user._id,
                        recordUid: this.user._id,
                    }, new Date(), { afterDeadlineOpen: true })
                ) {
                    throw new PermissionError(PERM.PERM_VIEW_RECORD);
                }
                q.pid = pdoc.docId;
            } else if (postContestPracticeActive) throw new ProblemNotFoundError(domainId, pid);
            else invalid = true;
        }
        if (lang) q.lang = lang;
        if (typeof status === 'number') {
            if (tdoc && !virtual && !postContestPracticeActive
                && !await contest.canFilterRecordStatus(
                    tdoc,
                    Boolean(mainContestAccess?.canViewGrades || mainContestAccess?.canViewCode || this.user.own(tdoc, true) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST)),
                    typeof q.pid === 'number' ? q.pid : undefined,
                )) {
                throw new ValidationError('status', null, localizedErrorText`评测结果尚未公开，暂时不能按结果筛选。`);
            }
            q.status = status;
        }
        if (all) {
            this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            this.checkPerm(PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
            q.contest = { $nin: NON_CONTEST_RECORD_SENTINELS };
            q.virtualAttemptId = { $exists: false };
        }
        if (allDomain) {
            this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
            q.contest = { $nin: NON_CONTEST_RECORD_SENTINELS };
            q.virtualAttemptId = { $exists: false };
            q._id = { $gt: Time.getObjectID(new Date(Date.now() - 10 * Time.week)) };
        }
        const dateRange = recordDateRange(from, to);
        if (dateRange) q.$and = [...(q.$and || []), { _id: dateRange }];
        q.setPractice = { $exists: false };
        q.setPracticePretest = { $exists: false };
        const limit = full ? 10 : system.get('pagination.record');
        const offset = (page - 1) * limit;
        let rdocs: RecordDoc[] = [];
        if (workspaceHistory) {
            if (!tid || !pid || practice || virtual || full || all || allDomain || (!teamRecordAccess && q.uid !== this.user._id)) {
                throw new ValidationError('workspaceHistory');
            }
            // A record ID is allocated before the submission is accepted. Order the
            // participant's own problem records by acceptance before applying the page limit.
            if (!invalid) {
                rdocs = await record.coll.aggregate<RecordDoc>([
                    { $match: { domainId, ...q } },
                    { $project: { ...buildProjection(record.PROJECTION_LIST), acceptedAt: { $ifNull: ['$setAcceptedAt', { $toDate: '$_id' }] } } },
                    { $sort: { acceptedAt: -1, _id: -1 } },
                    { $skip: offset },
                    { $limit: limit },
                    { $unset: 'acceptedAt' },
                ]).toArray();
            }
        } else if (!invalid) {
            let cursor = record.getMulti(allDomain ? '' : domainId, q).sort('_id', -1);
            if (!full) cursor = cursor.project(buildProjection(record.PROJECTION_LIST));
            rdocs = await cursor.skip(offset).limit(limit).toArray();
        }
        const excluded = workspaceHistory
            ? new Set(rdocs.filter((row) => row.status === STATUS.STATUS_CANCELED || row.status === STATUS.STATUS_IGNORED).map((row) => row._id.toHexString()))
            : null;
        const recordScoreActions = await resolveRecordListScoreActionsForActor(domainId, this.user, rdocs);
        rdocs = rdocs.map((rdoc) => omit(rdoc, INTERNAL_RECORD_FIELDS)) as RecordDoc[];
        if (tdoc && concealHomeworkObjectiveFromStudent(tdoc, canSeeConcealedLegacyObjective(this.user, tdoc, mainContestAccess))) {
            const kinds = await loadHomeworkProblemKinds(tdoc.domainId, tdoc.pids || []);
            rdocs = rdocs.map((rdoc) => {
                const kind = kinds.get(rdoc.pid);
                return kind && homeworkKindRevealsVerdict(kind) ? rdoc : concealObjectiveRecord(rdoc);
            });
        }
        let udict: Record<number, any> = {};
        let pdict: Record<number, ProblemDoc> = {};
        let pdictByDomain: Record<string, Record<number, ProblemDoc>> | undefined;
        if (!full) {
            const uids = rdocs.map((rdoc) => rdoc.uid);
            if (allDomain && !tid) {
                const pidsByDomain = new Map<string, Set<number>>();
                for (const rdoc of rdocs) {
                    const dId = rdoc.domainId || domainId;
                    const set = pidsByDomain.get(dId) || new Set<number>();
                    set.add(rdoc.pid);
                    pidsByDomain.set(dId, set);
                }
                const [loadedUdict, ...domainEntries] = await Promise.all([
                    user.getList(domainId, uids),
                    ...Array.from(pidsByDomain.entries()).map(async ([dId, pidSet]) => [
                        dId,
                        await problem.getListViewableAuthorized(dId, Array.from(pidSet), isolatedDomainUser(this.user), problem.PROJECTION_LIST),
                    ] as const),
                ]);
                udict = loadedUdict;
                pdictByDomain = Object.fromEntries(domainEntries);
                pdict = pdictByDomain[domainId] || {};
            } else {
                [udict, pdict] = await Promise.all([
                    user.getList(domainId, uids),
                    tid
                        ? problem.getList(
                              domainId,
                              rdocs.map((rdoc) => rdoc.pid),
                              true,
                              false,
                              problem.PROJECTION_CONTEST_LIST,
                          )
                        : problem.getListViewableAuthorized(
                              domainId,
                              rdocs.map((rdoc) => rdoc.pid),
                              this.user,
                              problem.PROJECTION_LIST,
                          ),
                ]);
            }
        }
        if (
            this.tdoc &&
            !postContestPracticeActive &&
            !virtual &&
            shouldProjectRecord(this.user, this.tdoc, mainContestAccess, 'list')
        ) {
            const listNow = new Date();
            const listAfterDeadline = await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, listNow, this.tdoc);
            if (rdocs.length) {
                const preload = { now: listNow, afterDeadlineOpen: listAfterDeadline.open };
                rdocs = typeof contest.applyProjectionBatch === 'function'
                    ? await contest.applyProjectionBatch(this.tdoc, rdocs, this.user, preload)
                    : await Promise.all(rdocs.map((i) => contest.applyProjection(this.tdoc, i, this.user, preload)));
            }
            if (this.tdoc.rule === 'exam') {
                const kinds = await loadHomeworkProblemKinds(this.tdoc.domainId, rdocs.map((item) => item.pid));
                rdocs = rdocs.map((item) => projectLiveExamRecord(this.tdoc, item, kinds.get(item.pid) ?? null, {
                    now: listNow,
                    afterDeadlineOpen: listAfterDeadline.open,
                }));
            }
        }
        // Score-only projections withhold status. Keep a canceled or ignored
        // submission out of restoration without returning the hidden verdict.
        if (excluded?.size) {
            rdocs = rdocs.map((row) => typeof row.judging === 'boolean' && excluded.has(row._id.toHexString())
                ? { ...row, workspaceExcluded: true } : row);
        }
        // Canonical student identity is available to system admins and this container
        // manager / view_roster collaborator; ordinary viewers retain the public account projection.
        const canSearchStudents = await canSearchRecordStudents(this.user, tdoc);
        let studentDict: Record<string, { studentId: string; realName: string }> = {};
        if (canSearchStudents) {
            const uids = Array.from(new Set(rdocs.map((r) => r.uid))).filter((u) => u && u > 1);
            const students = await studentDirectory().findStudentsByUserIds(domainId, uids);
            studentDict = Object.fromEntries(
                Object.entries(students).map(([uid, s]: [string, any]) => [uid, { studentId: s.studentId, realName: s.realName }]),
            );
        }
        let projectedPdict = paper ? await legacyProblemTitles(tdoc, paper, issuedPids, pdict) : pdict;
        if (tdoc?.setConfig) {
            const entries = Object.entries(pdict);
            if (entries.length && !isSetManager(tdoc, this.user)) {
                const canViewSet = await canUseSetCapability(tdoc, this.user, 'view');
                projectedPdict = Object.fromEntries(
                    await Promise.all(
                        entries.map(async ([problemId, pdoc]) => [problemId, await projectRecordProblem(tdoc, this.user, pdoc, canViewSet)]),
                    ),
                );
            }
        }
        this.response.body = {
            page,
            pageSize: limit,
            rdocs,
            tdoc: tdoc
                ? await projectCurrentSetTdoc(
                      issuedPids ? { ...tdoc, pids: issuedPids } : tdoc,
                      this.user._id,
                      hasFullRecordAccess(mainContestAccess) || canManageContest,
                      this.tsdoc,
                  )
                : tdoc,
            pdict: projectedPdict,
            ...(pdictByDomain ? { pdictByDomain } : {}),
            udict,
            studentDict,
            all,
            allDomain,
            filterPid: pid,
            filterTid: tid,
            virtual,
            virtualAttemptOpen,
            filterUidOrName: uidOrName,
            filterLang: lang,
            filterStatus: status,
            filterFrom: from,
            filterTo: to,
            canSearchStudents,
            notification,
            teamRecordAccess,
            postContestPracticeActive,
            recordDetailTid: postContestPracticeActive || virtual ? tid : undefined,
            recordScoreActions,
            canRejudgeVirtual: canRejudgeVirtualOnList(this.user, tdoc, rdocs),
            langs,
            statusTexts: STATUS_TEXTS,
        };
        if (stat) {
            // Contest scope (PLAN 2026-07-02 §8): owner/teacher only — a
            // student (incl. the vigil exam shell) never satisfies this, so
            // the exam-mode record list DOM is unchanged for them.
            if (tid && this.tdoc && (this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST))) {
                this.response.body.statistics = await record.stat(domainId, tid);
                this.response.body.statisticsScope = 'contest';
            } else if (this.user.hasPriv(PRIV.PRIV_VIEW_JUDGE_STATISTICS)) {
                this.response.body.statistics = await record.stat(allDomain ? undefined : domainId);
                this.response.body.statisticsScope = allDomain ? 'all' : 'domain';
            }
        }
    }
}

async function practiceRecordPayload(handler: Pick<ContestDetailBaseHandler, 'domain' | 'user' | 'session' | 'translate'>, rdoc: RecordDoc) {
    const { recordPracticeResult, requirePracticePretest } = require('../lib/set-practice-submission') as typeof import('../lib/set-practice-submission');
    const judgeMaxScore = rdoc.judgeAt && typeof rdoc.judgeMaxScore === 'number' && Number.isFinite(rdoc.judgeMaxScore) && rdoc.judgeMaxScore > 0
        ? rdoc.judgeMaxScore
        : undefined;
    const base = {
        _id: rdoc._id,
        pid: rdoc.pid,
        uid: rdoc.uid,
        lang: rdoc.lang,
        status: rdoc.status,
        score: rdoc.judgeAt ? rdoc.score : null,
        ...(judgeMaxScore !== undefined ? { judgeMaxScore } : {}),
        judgeAt: rdoc.judgeAt ?? null,
    };
    if (rdoc.setPracticePretest) {
        await requirePracticePretest(handler, rdoc);
        const diagnostics = rdoc.setPracticePretest.kind === 'programming' ? { compilerTexts: rdoc.compilerTexts, judgeTexts: rdoc.judgeTexts } : {};
        return { rdoc: formatRecordJudgeMessages({ ...base, ...diagnostics, time: rdoc.time, memory: rdoc.memory, testCases: rdoc.testCases ?? [] }, handler.translate.bind(handler)) };
    }
    const result = await recordPracticeResult(handler, rdoc);
    return { result, rdoc: { ...base, testCases: result.cases ?? [], ...(result.cases && { time: rdoc.time, memory: rdoc.memory }) } };
}

function sanitizePracticeRecordConfig(config: unknown): Record<string, unknown> {
    if (!config || typeof config !== 'object' || Array.isArray(config)) return { type: 'default' };
    const cfg = config as Record<string, any>;
    const out: Record<string, unknown> = { type: typeof cfg.type === 'string' && cfg.type ? cfg.type : 'default' };
    if (Array.isArray(cfg.langs) && cfg.langs.length) out.langs = cfg.langs;
    if (typeof cfg.subType === 'string' && cfg.subType) out.subType = cfg.subType;
    if (out.type === 'program_fill' && typeof cfg.mode === 'string') out.mode = cfg.mode;
    if ((out.type === 'program_fill' || out.type === 'function') && cfg.template && typeof cfg.template === 'object') {
        if ('surface' in cfg.template && cfg.template.surface) {
            out.template = {
                ...(typeof cfg.template.lang === 'string' && cfg.template.lang ? { lang: cfg.template.lang } : {}),
                surface: cfg.template.surface,
            };
        } else if ('source' in cfg.template) {
            Object.assign(out, clientProblemConfig(cfg));
        }
    }
    if (typeof cfg.maxScore === 'number' && Number.isFinite(cfg.maxScore) && cfg.maxScore > 0) {
        out.maxScore = cfg.maxScore;
    }
    return out;
}

export class RecordDetailHandler extends ContestDetailBaseHandler {
    practicePayload?: Awaited<ReturnType<typeof practiceRecordPayload>>;
    rdoc: RecordDoc;
    authorizedSetRecord = false;
    teamRecordAccess = false;
    postContestPracticeRecordAccess = false;
    contestPretestRecordAccess = false;
    virtualAttempt?: VirtualContestAttemptDoc;

    // Same tid decoration as RecordListHandler. A direct call is (domainId, rid, tid);
    // the param decorator calls (domainId, tid) and the route rid stays on this.args.
    // Either way a verify record must return before the base handler loads ?tid=.
    @param('tid', Types.ObjectId, true)
    async __prepare(domainId: string, tid: ObjectId, positionalTid?: ObjectId) {
        const directCall = positionalTid !== undefined;
        const contestTid = directCall ? positionalTid : tid;
        const rawRid = directCall ? tid : this.args?.rid;
        const rid = rawRid instanceof ObjectId
            ? rawRid
            : typeof rawRid === 'string' && ObjectId.isValid(rawRid)
                ? new ObjectId(rawRid)
                : undefined;
        if (rid) {
            const rdoc = await record.get(domainId, rid);
            if (rdoc?.setPractice || rdoc?.setPracticePretest || isVerifyRecord(rdoc?.contest)) {
                this.tdoc = undefined;
                this.tsdoc = undefined;
                return;
            }
        }
        await super.__prepare(domainId, contestTid);
    }

    @param('rid', Types.ObjectId)
    @param('practice', Types.Boolean)
    async prepare(domainId: string, rid: ObjectId, practice = false) {
        this.rdoc = await record.get(domainId, rid);
        if (!this.rdoc) throw new RecordNotFoundError(rid);
        if (this.rdoc.setPractice || this.rdoc.setPracticePretest) {
            if (this.rdoc.setPractice && this.request.method.toLowerCase() === 'post' && this.user.hasPerm(PERM.PERM_REJUDGE)) return;
            this.practicePayload = await practiceRecordPayload(this, this.rdoc);
            return;
        }
        assertVerifyRecordVisible(this.rdoc, this.user, practice);
        if (isVerifyRecord(this.rdoc.contest)) {
            this.tdoc = undefined;
            this.tsdoc = undefined;
            return;
        }
        if (this.rdoc.virtualAttemptId) {
            if (practice) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            this.virtualAttempt = await assertVirtualContestRecordAccess(domainId, this.rdoc, this.user);
            this.tdoc = await contest.get(domainId, this.rdoc.sourceContestId);
            return;
        }
        const realContestRecord = this.rdoc.contest instanceof ObjectId && !isNonContestSentinel(this.rdoc.contest);
        if (practice) {
            if (!this.args.tid || !this.tdoc || realContestRecord) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            const ordinaryRecord = this.rdoc.contest === undefined;
            const pretestRecord = this.rdoc.contest instanceof ObjectId && record.RECORD_PRETEST.equals(this.rdoc.contest);
            const practiceNow = new Date();
            const practiceAfterDeadline = await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, practiceNow, this.tdoc);
            if (
                (!ordinaryRecord && !pretestRecord) ||
                this.rdoc.hackTarget !== undefined ||
                this.rdoc.contestTeamId !== undefined ||
                (ordinaryRecord && this.rdoc.input !== undefined) ||
                !canAccessPostContestPracticeRecord(this.tdoc, this.tsdoc, {
                    pid: this.rdoc.pid,
                    actorUid: this.user._id,
                    recordUid: this.rdoc.uid,
                }, practiceNow, { afterDeadlineOpen: practiceAfterDeadline.open })
            ) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
            this.postContestPracticeRecordAccess = true;
            return;
        }
        if (this.args.tid && this.tdoc && this.rdoc.contest instanceof ObjectId && record.RECORD_PRETEST.equals(this.rdoc.contest)) {
            const canManageContest = this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
            const allowedPids =
                (await currentSetProblemPids(this.tdoc, this.user._id, canManageContest))
                ?? studentContestProblemPids(this.tdoc, this.tsdoc, canManageContest);
            if (
                this.rdoc.uid !== this.user._id ||
                this.tsdoc?.attend !== 1 ||
                !allowedPids.includes(this.rdoc.pid)
            ) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
            this.contestPretestRecordAccess = true;
            return;
        }
        let prepareContestAccess: ResolvedTeachAccess | null = null;
        if (realContestRecord) {
            this.tdoc = await contest.get(domainId, this.rdoc.contest);
            prepareContestAccess = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc);
            if (this.tdoc.setConfig) {
                await assertSetRecordAccess(this, this.tdoc);
                this.authorizedSetRecord = true;
            }
            if (contest.getParticipationMode(this.tdoc) === 'team') {
                if (!(this.rdoc.contestTeamId instanceof ObjectId)) throw new PermissionError(rid);
                this.teamRecordAccess = await canAccessCurrentTeamRecord(domainId, this.rdoc, this.user._id);
                if (!this.teamRecordAccess && !hasFullRecordAccess(prepareContestAccess) && (!this.tdoc.setConfig || !await contest.canShowRecordForUser.call(this, this.tdoc))) this.checkPerm(PERM.PERM_VIEW_RECORD);
                return;
            }
        }
        if (this.rdoc.uid !== this.user._id && !hasFullRecordAccess(prepareContestAccess) && (!this.tdoc?.setConfig || !await contest.canShowRecordForUser.call(this, this.tdoc))) this.checkPerm(PERM.PERM_VIEW_RECORD);
        this.tdoc = undefined;
        this.tsdoc = undefined;
    }

    async download() {
        for (const file of ['code', 'hack']) {
            if (!this.rdoc.files?.[file]) continue;
            const [id, filename] = this.rdoc.files?.[file]?.split('#') || [];

            this.response.redirect = await storage.signDownloadLink(`submission/${id}`, filename || file, true, 'user');
            return;
        }
        const lang = langs[this.rdoc.lang]?.pretest || this.rdoc.lang;
        this.response.body = this.rdoc.code;
        this.response.type = 'text/plain';
        this.response.disposition = `attachment; filename="${langs[lang]?.code_file || `foo.${this.rdoc.lang}`}"`;
    }

    @param('rid', Types.ObjectId)
    @param('download', Types.Boolean)
    @param('rev', Types.ObjectId, true)
    async get(domainId: string, rid: ObjectId, download = false, rev?: ObjectId) {
        let rdoc = this.rdoc;
        const practice = rdoc.setPractice ?? rdoc.setPracticePretest;
        if (practice) {
            if (!this.practicePayload) throw new RecordNotFoundError(rid);
            this.response.addHeader('Cache-Control', 'private, no-store');
            if (download) return this.download();
            const pdoc = await problem.get(domainId, rdoc.pid, ['docId', 'title', 'problemKind', 'config', 'data', 'reference']);
            if (!pdoc) throw new RecordNotFoundError(rid);
            const source = pdoc.reference
                ? await problem.get(pdoc.reference.domainId, pdoc.reference.pid, ['config', 'data'])
                : null;
            if (pdoc.reference && !source) throw new RecordNotFoundError(rid);
            const configOwner = source ?? pdoc;
            let parsedCfg: unknown = configOwner.config;
            if (typeof parsedCfg === 'string' || (parsedCfg && typeof parsedCfg === 'object' && !('maxScore' in parsedCfg) && Array.isArray((parsedCfg as any).subtasks))) {
                try {
                    parsedCfg = await parseConfig(parsedCfg as string | ProblemConfigFile, configOwner.data?.map((item) => item.name) || []);
                } catch {
                    parsedCfg = null;
                }
            }
            this.response.template = 'record_detail.html';
            this.response.body = {
                ...this.practicePayload,
                code: rdoc.code,
                langs,
                pdoc: { docId: pdoc.docId, title: pdoc.title, problemKind: practice.kind, config: sanitizePracticeRecordConfig(parsedCfg) },
                udoc: { _id: this.user._id, uname: this.user.uname },
                setPracticeUrls: {
                    problem: this.url('set_practice', { tid: practice.tid, query: { section: 'problems', q: rdoc.pid } }),
                    records: this.url('set_practice', { tid: practice.tid, query: { section: 'records' } }),
                },
            };
            return;
        }
        let currentRecordTeam: contestTeam.ContestTeamDoc | null = null;
        const allRev = await record.collHistory.find({ rid }).project({ _id: 1, judgeAt: 1 }).sort({ _id: -1 }).toArray();
        const allRevs: Record<string, Date> = Object.fromEntries(allRev.map((i) => [i._id.toString(), i.judgeAt]));
        if (rev && allRevs[rev.toString()]) {
            rdoc = { ...omit(rdoc, ['judgeMaxScore']), ...omit(await record.collHistory.findOne({ _id: rev }), ['_id']), progress: null };
        }
        let detailContestAccess: ResolvedTeachAccess | null = null;
        const detailNow = new Date();
        let detailAfterDeadlineOpen: boolean | undefined;
        if (isVerifyRecord(rdoc.contest)) {
            assertVerifyRecordVisible(rdoc, this.user, false);
        } else if (rdoc.contest?.toString().startsWith('0'.repeat(23))) {
            if (rdoc.uid !== this.user._id) throw new PermissionError(PERM.PERM_READ_RECORD_CODE);
        } else if (rdoc.contest) {
            this.tdoc ||= await contest.get(domainId, rdoc.contest);
            detailContestAccess = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc);
            const teamContestRecord = contest.getParticipationMode(this.tdoc) === 'team';
            if (teamContestRecord) {
                currentRecordTeam = await getCurrentTeamForRecord(domainId, rdoc, this.user._id);
                this.teamRecordAccess = !!currentRecordTeam;
            }
            let canView = hasFullRecordAccess(detailContestAccess) || this.user.own(this.tdoc, true);
            canView ||= (await contest.canShowRecordForUser.call(this, this.tdoc));
            canView ||=
                (await contest.canShowSelfRecordForUser.call(this, this.tdoc, true)) && (teamContestRecord ? this.teamRecordAccess : rdoc.uid === this.user._id);
            if (!canView) throw new PermissionError(rid);
            this.args.tid = this.tdoc.docId;
            const shouldProject = shouldProjectRecord(this.user, this.tdoc, detailContestAccess, 'details');
            detailAfterDeadlineOpen = (await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, detailNow, this.tdoc, { latch: shouldProject })).open;
            if (shouldProject) {
                rdoc = await contest.applyProjection(this.tdoc, rdoc, this.user, {
                    now: detailNow,
                    afterDeadlineOpen: detailAfterDeadlineOpen,
                });
                this.rdoc = rdoc;
            }
        }

        if (this.tdoc) {
            this.tsdoc = await contest.getStatus(domainId, this.tdoc.docId, this.user._id);
            detailContestAccess ||= await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc);
        }
        const liveClientRecordCodeOnly =
            !!this.tdoc &&
            shouldUseLiveClientRecordCodeOnly({
                clientRequired: contest.isClientRequired(this.tdoc),
                ongoing: contest.isOngoing(this.tdoc),
                contestOwner: hasFullRecordAccess(detailContestAccess) || this.user.own(this.tdoc, true),
                canEditContest: this.user.hasPerm(PERM.PERM_EDIT_CONTEST),
                systemAdmin: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                contextualRecordAccess: this.postContestPracticeRecordAccess || this.contestPretestRecordAccess,
            });
        if (liveClientRecordCodeOnly && rev) throw new PermissionError(PERM.PERM_VIEW_RECORD);
        const contextualProblemAccess = this.postContestPracticeRecordAccess || this.contestPretestRecordAccess;
        const problemViewContext = {
            kind: 'record-detail' as const,
            contextualProblemAccess,
            authorizedSetRecord: this.authorizedSetRecord,
            virtualAttemptId: rdoc.virtualAttemptId,
            tdoc: this.tdoc,
            teamRecordAccess: this.teamRecordAccess,
            tsdoc: this.tsdoc,
        };
        const detailProjection = problem.PROJECTION_LIST.concat('config');
        const [pdoc, self, udoc] = await Promise.all([
            readRecordContextProblem(rdoc.domainId, this.user, problemViewContext, rdoc.pid, detailProjection),
            problem.getStatus(domainId, rdoc.pid, this.user._id),
            user.getById(domainId, rdoc.uid),
        ]);

        if (this.tdoc && detailAfterDeadlineOpen === undefined && !this.virtualAttempt && !this.postContestPracticeRecordAccess) {
            detailAfterDeadlineOpen = (await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, detailNow, this.tdoc, { latch: false })).open;
        }
        const canViewCode = await canViewRecordCode({
            handler: this,
            rdoc,
            tdoc: this.tdoc,
            tsdoc: this.tsdoc,
            selfStatus: self?.status,
            contextualProblemAccess,
            teamRecordAccess: this.teamRecordAccess,
            afterDeadlineOpen: detailAfterDeadlineOpen,
        });
        if (
            download &&
            !this.postContestPracticeRecordAccess &&
            this.tdoc &&
            contest.getParticipationMode(this.tdoc) === 'team' &&
            this.teamRecordAccess
        ) {
            if (
                !currentRecordTeam ||
                currentRecordTeam.captainUid !== this.user._id ||
                !(rdoc.contestTeamId instanceof ObjectId) ||
                !currentRecordTeam.teamId.equals(rdoc.contestTeamId)
            ) {
                throw new PermissionError(PERM.PERM_READ_RECORD_CODE);
            }
        }
        if (!pdoc) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_HIDDEN);
        if (['single', 'multi', 'true_false', 'blank', 'subjective'].includes(String(pdoc.problemKind || ''))) {
            const rawObjective = await readRecordContextProblem(rdoc.domainId, this.user, problemViewContext, rdoc.pid, ['config'], true);
            pdoc.config = clientProblemConfig(parseProblemConfigObject(rawObjective) || { type: 'objective' });
        }
        if (!canViewCode) {
            rdoc.code = '';
            rdoc.files = {};
            rdoc.compilerTexts = [];
        } else if (download) return await this.download();
        const virtualAttemptOpen = this.virtualAttempt ? isVirtualAttemptOpen(this.virtualAttempt) : false;
        const formalCases = !isNonContestSentinel(rdoc.contest) || isVerifyRecord(rdoc.contest);
        const kind = effectiveProblemKind(pdoc);
        const immediateVerdict = homeworkKindRevealsVerdict(kind);
        let recordStudent: { studentId: string; realName: string } | null = null;
        if ((this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || (this.tdoc && detailContestAccess?.canViewRoster)) && rdoc.uid > 1) {
            const students = await studentDirectory().findStudentsByUserIds(domainId, [rdoc.uid]);
            const student = students[String(rdoc.uid)];
            if (student) {
                recordStudent = {
                    studentId: String(student.studentId || ''),
                    realName: String(student.realName || ''),
                };
            }
        }
        this.response.template = 'record_detail.html';
        const canSeeConcealedHomework = canSeeConcealedLegacyObjective(this.user, this.tdoc, detailContestAccess);
        if (this.tdoc && !immediateVerdict && concealHomeworkObjectiveFromStudent(this.tdoc, canSeeConcealedHomework)) {
            rdoc = concealObjectiveRecord(rdoc);
        }
        if (this.tdoc && !canSeeConcealedHomework && !this.user.own(this.tdoc, true) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST)) {
            rdoc = projectLiveExamRecord(this.tdoc, rdoc, kind, { now: detailNow, afterDeadlineOpen: detailAfterDeadlineOpen });
        }
        const testHints = formalCases && !this.contestPretestRecordAccess && !virtualAttemptOpen
            && hintsReleased(this.tdoc, immediateVerdict, this.tsdoc, detailAfterDeadlineOpen)
            ? await recordTestHints(rdoc, this.tdoc, this.user, problemViewContext)
            : {};
        const responseRdoc = formatRecordJudgeMessages(omit(rdoc, INTERNAL_RECORD_FIELDS), this.translate.bind(this));
        const canRejudgeRecord = await canRejudgeOrCancelRecord(domainId, this.user, rdoc);
        const recordScoreAction = canRejudgeRecord ? await getRecordScoreAction(rdoc, true) : null;
        const virtualRecords = !!rdoc.virtualAttemptId;
        const canManageContest = !!this.tdoc
            && Boolean(detailContestAccess?.canView || this.user.own(this.tdoc, true) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST));
        let navigation = this.tdoc ? await projectCurrentSetTdoc(this.tdoc, this.user._id, canManageContest, this.tsdoc) : this.tdoc;
        let displayedProblem = pdoc;
        if (this.tdoc?.setConfig && !canManageContest && !virtualRecords && rdoc.setRoundId && !rdoc.contestTeamId
            && rdoc.uid === this.user._id && navigation.pids.includes(rdoc.pid)
            && readStoredSetConfig(this.tdoc).settings.codePolicy !== 'acm') {
            const { issuedRecordTitle } = require('../lib/issued-paper') as typeof import('../lib/issued-paper');
            const title = await issuedRecordTitle(this.tdoc, rdoc.setRoundId, this.user._id, rdoc.pid);
            if (title !== undefined) displayedProblem = { ...pdoc, title };
        } else if (this.tdoc && !this.tdoc.setConfig && !virtualRecords && !canManageContest && this.tsdoc?.attend) {
            const paper = await legacyWorkspacePaper(this.tdoc, this.user._id, this.tsdoc);
            if (paper) {
                const pids = issuedProblemOrder(paper, navigation.pids);
                navigation = { ...navigation, pids };
                const titled = await legacyProblemTitles(this.tdoc, paper, pids, { [pdoc.docId]: pdoc });
                displayedProblem = titled[pdoc.docId];
            }
        }
        const responseBody = {
            udoc,
            recordStudent,
            rdoc: responseRdoc,
            pdoc: await projectRecordProblem(this.tdoc, this.user, displayedProblem),
            tdoc: navigation,
            postContestPracticeRecordAccess: this.postContestPracticeRecordAccess,
            practiceTid: this.postContestPracticeRecordAccess || virtualRecords ? this.tdoc?.docId : undefined,
            ...(virtualRecords
                ? { virtual: true, virtualAttemptOpen, virtualContestActive: virtualAttemptOpen }
                : {}),
            rev,
            allRevs,
            // ui-next needs `langs` to render `rdoc.lang` (e.g. "cc.cc17") as
            // a human-readable label (e.g. "C++ 17"). RecordsMain already
            // ships this; mirror it here for the detail page.
            langs,
            testHints,
            ...(canRejudgeRecord ? { recordScoreAction } : {}),
            canRejudgeVirtual: Boolean(rdoc.virtualAttemptId && this.tdoc && canManageVirtualContest(this.user, this.tdoc)),
        };
        const teamMemberCannotDownload =
            !!this.tdoc &&
            contest.getParticipationMode(this.tdoc) === 'team' &&
            this.teamRecordAccess &&
            currentRecordTeam?.captainUid !== this.user._id;
        this.response.body = liveClientRecordCodeOnly
            ? buildExamModeRecordCodePayload({
                  ...responseBody,
                  ...(teamMemberCannotDownload ? { examRecordDownloadAvailable: false } : {}),
              }, testHints)
            : responseBody;
    }

    @param('rid', Types.ObjectId)
    async post() {
        const operation = String(this.args.operation || '');
        const domainId = String(this.domain?._id || this.args.domainId || '');
        const allowed = await canRejudgeOrCancelRecord(domainId, this.user, this.rdoc);
        if (!allowed) {
            if (operation === 'cancel' || (operation === 'rejudge' && this.rdoc.status === STATUS.STATUS_CANCELED)) {
                await auditRecordScorePermissionRejection({
                    rdoc: this.rdoc,
                    actor: this.user._id,
                    operation,
                });
            }
            throw new PermissionError(PERM.PERM_REJUDGE);
        }
        if (this.rdoc.virtualAttemptId && operation !== 'cancel') {
            throw new ValidationError('rid', null, localizedErrorText`确认后才能重测虚拟参赛记录`);
        }
        if (operation !== 'cancel') {
            if (this.rdoc.files?.hack) throw new HackRejudgeFailedError();
            if (this.rdoc.contest?.toString().startsWith('0'.repeat(23))) throw new PretestRejudgeFailedError();
        }
    }

    @param('expectedCancellationAt', Types.String, true)
    @param('rid', Types.ObjectId)
    async postRejudge(domainId: string, expectedCancellationAt: string | undefined, rid: ObjectId) {
        if (this.rdoc.virtualAttemptId) throw new ValidationError('rid', null, localizedErrorText`确认后才能重测虚拟参赛记录`);
        await assertSingleRecordRejudgeAllowed(domainId, this.rdoc);
        if (expectedCancellationAt !== undefined || this.rdoc.status === STATUS.STATUS_CANCELED || this.rdoc.scoreCancellation) {
            if (!expectedCancellationAt) throw new ValidationError('expectedCancellationAt');
            const cancellationAt = new Date(expectedCancellationAt);
            if (Number.isNaN(cancellationAt.getTime())) throw new ValidationError('expectedCancellationAt');
            const result = await recoverCanceledRecord({
                domainId,
                rid,
                actor: this.user._id,
                expectedCancellationAt: cancellationAt,
            });
            this.ctx.broadcast('record/change', result.rdoc);
            if (this.request.json) {
                this.response.body = result;
                return;
            }
            this.back();
            return;
        }
        const pdoc = await problem.get(domainId, this.rdoc.pid);
        if (!pdoc?.config || typeof pdoc.config === 'string') throw new ProblemConfigError();
        const priority = await record.submissionPriority(this.user._id, -20);
        const rdoc = await record.reset(domainId, rid, true);
        this.ctx.broadcast('record/change', rdoc);
        await record.judge(domainId, rid, priority, this.rdoc.contest ? { detail: false } : {});
        if (this.request.json) {
            this.response.body = {
                rdoc,
                recordScoreAction: null,
            };
            return;
        }
        this.back();
    }

    @param('expectedStatus', Types.Int)
    @param('expectedJudgeAt', Types.String)
    @param('reason', Types.String, true)
    @param('rid', Types.ObjectId)
    async postCancel(domainId: string, expectedStatus: number, expectedJudgeAt: string, reason: string | undefined, rid: ObjectId) {
        const judgeAt = new Date(expectedJudgeAt);
        if (Number.isNaN(judgeAt.getTime())) throw new ValidationError('expectedJudgeAt');
        await assertSingleRecordRejudgeAllowed(domainId, this.rdoc);
        const result = await cancelRecordScore({
            domainId,
            rid,
            actor: this.user._id,
            expectedStatus,
            expectedJudgeAt: judgeAt,
            reason,
        });
        this.ctx.broadcast('record/change', result.rdoc);
        if (this.request.json) {
            this.response.body = {
                ...result,
                rdoc: omit(result.rdoc, INTERNAL_RECORD_FIELDS),
            };
            return;
        }
        this.back();
    }
}

export class RecordMainConnectionHandler extends ConnectionHandler {
    all = false;
    allDomain = false;
    tid: string;
    virtualAttemptId?: string;
    uid: number;
    searchUids?: number[];
    dateRange?: ReturnType<typeof recordDateRange>;
    teamId?: ObjectId;
    pid: number;
    lang: string;
    status: number;
    pretest = false;
    practice = false;
    practiceTid?: string;
    practiceTsdoc?: { attend?: number } & Pick<ExamPaperStatusClock, 'startAt' | 'examPaperPids'>;
    tdoc: Tdoc;
    applyProjection = false;
    noTemplate = false;
    queue: Map<string, RecordDoc> = new Map();
    private readonly pendingReads = new Map<string, symbol>();
    private sending = false;
    private disposed = false;
    throttleQueueClear: ((() => void) & { cancel?: () => void }) | undefined;

    @param('tid', Types.ObjectId, true)
    @param('practice', Types.Boolean)
    @param('virtual', Types.Boolean)
    @param('pid', Types.ProblemId, true)
    @param('uidOrName', Types.String, true)
    @param('lang', Types.String, true)
    @param('status', Types.Int, true)
    @param('pretest', Types.Boolean)
    @param('all', Types.Boolean)
    @param('allDomain', Types.Boolean)
    @param('noTemplate', Types.Boolean, true)
    @param('from', Types.String, true)
    @param('to', Types.String, true)
    async prepare(
        domainId: string,
        tid?: ObjectId,
        practice = false,
        virtual = false,
        pid?: string | number,
        uidOrName?: string,
        lang?: string,
        status?: number,
        pretest = false,
        all = false,
        allDomain = false,
        noTemplate = false,
        from = '',
        to = '',
    ) {
        this.dateRange = recordDateRange(from, to);
        if (practice && !tid) throw new PermissionError(PERM.PERM_VIEW_RECORD);
        if (virtual && (practice || pretest || all || allDomain)) throw new ValidationError('virtual');
        if (tid && (all || allDomain)) throw new ValidationError('tid');
        if (virtual && !tid) throw new ValidationError('tid');
        if (virtual) {
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc) throw new ContestNotFoundError(domainId, tid);
            await hideLoadedContest(domainId, this.tdoc, this.user);
            const attempt = await virtualContestService.getOfficialAttempt(domainId, tid, this.user._id);
            if (!attempt) throw new ValidationError('virtual', null, localizedErrorText`虚拟参赛尚未开始`);
            const canManage = canManageVirtualContest(this.user, this.tdoc);
            if (!canManage && attempt.uid !== this.user._id) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            this.virtualAttemptId = attempt._id.toHexString();
            this.uid = attempt.uid;
        } else if (tid) {
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc) throw new ContestNotFoundError(domainId, tid);
            if (this.tdoc.setConfig && !practice && !pretest) await assertSetRecordAccess(this, this.tdoc);
            await hideLoadedContest(domainId, this.tdoc, this.user);
            this.practiceTsdoc = practice ? await contest.getStatus(domainId, tid, this.user._id) : undefined;
            this.practice = practice && await resolveCanUsePostContestPractice(this.tdoc, this.practiceTsdoc);
            if (practice && !this.practice) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            if (this.practice) this.practiceTid = tid.toHexString();
            else if (pretest || (await contest.canShowScoreboardForUser.call(this, this.tdoc, true)) || this.tdoc.setConfig || this.tdoc.rule === 'exam') this.tid = tid.toHexString();
            else throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
        }
        if (pretest) {
            this.pretest = true;
            this.uid = this.user._id;
        } else if (uidOrName && !this.virtualAttemptId) {
            const uids = await recordUserIds(domainId, uidOrName, await canSearchRecordStudents(this.user, this.tdoc));
            if (uids.length === 1) this.uid = uids[0];
            else this.searchUids = uids;
        }
        if (this.practice) {
            if ((typeof this.uid === 'number' && this.uid !== this.user._id) || !pid || all || allDomain) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
            this.uid = this.user._id;
        }
        if (!this.practice && !pretest && this.tdoc && contest.getParticipationMode(this.tdoc) === 'team' && this.uid === this.user._id) {
            const team = await contestTeam.getTeamByMember(domainId, tid, this.user._id);
            if (team) {
                this.teamId = team.teamId;
                this.uid = undefined;
            } else this.checkPerm(PERM.PERM_VIEW_RECORD);
        }
        const mainConnAccess = this.tdoc
            ? await resolveTeachCapabilitiesForContestDoc(domainId, this.user, this.tdoc)
            : null;
        this.applyProjection = !!this.tdoc && !virtual && !this.practice && shouldProjectRecord(this.user, this.tdoc, mainConnAccess, 'list');
        const hasMainConnCollabList = mainConnAccess?.canViewGrades || hasFullRecordAccess(mainConnAccess);
        if (!this.teamId && this.uid !== this.user._id && !hasMainConnCollabList && (!this.tdoc?.setConfig || !await contest.canShowRecordForUser.call(this, this.tdoc, true, 'list'))) this.checkPerm(PERM.PERM_VIEW_RECORD);
        if (
            (this.tdoc?.setConfig || this.tdoc?.rule === 'exam')
            && !this.practice
            && !pretest
            && !(await contest.canShowScoreboardForUser.call(this, this.tdoc, true))
        ) {
            const ownRecords = !!this.teamId || this.uid === this.user._id;
            if (!(ownRecords ? await contest.canShowSelfRecordForUser.call(this, this.tdoc, true) : await contest.canShowRecordForUser.call(this, this.tdoc, true, 'list'))) {
                throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            }
        }
        if (pid) {
            const pdoc = this.tdoc
                ? await problem.get(domainId, pid)
                : await problem.getViewableAuthorized(domainId, pid, this.user, problem.PROJECTION_LIST);
            if (
                pdoc &&
                this.practice &&
                !canAccessPostContestPracticeRecord(this.tdoc, this.practiceTsdoc, {
                    pid: pdoc.docId,
                    actorUid: this.user._id,
                    recordUid: this.user._id,
                })
            ) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
            if (pdoc) this.pid = pdoc.docId;
            else throw new ProblemNotFoundError(domainId, pid);
        }
        if (lang) this.lang = lang;
        if (typeof status === 'number') {
            if (this.tdoc && !this.virtualAttemptId && !this.practice && !pretest
                && !await contest.canFilterRecordStatus(this.tdoc, !this.applyProjection, this.pid)) {
                throw new ValidationError('status', null, localizedErrorText`评测结果尚未公开，暂时不能按结果筛选。`);
            }
            this.status = status;
        }
        if (all) {
            this.checkPerm(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
            this.checkPerm(PERM.PERM_VIEW_HOMEWORK_HIDDEN_SCOREBOARD);
            this.all = true;
        }
        if (allDomain) {
            this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
            this.allDomain = true;
        }
        this.noTemplate = noTemplate;
        this.throttleQueueClear = throttle(
            () => {
                if (this.disposed) return;
                void this.queueClear().catch(async (error) => {
                    if (this.disposed) return;
                    try {
                        await this.onerror(error);
                    } catch (onerrorFailure) {
                        logger.error('RecordMainConnectionHandler error handling failed error=%o', onerrorFailure);
                    }
                });
            },
            100,
            { trailing: true },
        );
    }

    isDisposed() {
        return this.disposed;
    }

    async cleanup() {
        this.disposed = true;
        this.active = false;
        this.throttleQueueClear?.cancel?.();
        this.queue.clear();
        this.pendingReads.clear();
    }

    async message(msg: { rids: unknown[] }) {
        if (this.disposed || !Array.isArray(msg?.rids)) return;
        const rids: ObjectId[] = [];
        const seen = new Set<string>();
        for (const id of msg.rids.slice(0, 100)) {
            if (typeof id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(id) || !ObjectId.isValid(id)) continue;
            const normalized = id.toLowerCase();
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            rids.push(new ObjectId(normalized));
        }
        if (!rids.length) return;
        // A later request or a concurrent live event supersedes only its own row.
        const request = Symbol('record-list-read');
        for (const id of seen) this.pendingReads.set(id, request);
        try {
            const rdocs = await record
                .getMulti(this.args.domainId, { _id: { $in: rids }, setPractice: { $exists: false }, setPracticePretest: { $exists: false } })
                .project<RecordDoc>({ ...buildProjection(record.PROJECTION_LIST), input: 1 })
                .toArray();
            for (const rdoc of rdocs) {
                if (this.disposed) return;
                if (this.pendingReads.get(rdoc._id.toHexString()) === request) await this.onRecordChange(rdoc);
            }
        } finally {
            for (const id of seen) {
                if (this.pendingReads.get(id) === request) this.pendingReads.delete(id);
            }
        }
    }

    @subscribe('record/change')
    async onRecordChange(rdoc: RecordDoc) {
        if (this.disposed) return;
        if (this.pendingReads.size) this.pendingReads.delete(rdoc._id.toHexString());
        if (rdoc.setPractice || rdoc.setPracticePretest) return;
        if (typeof this.pid === 'number' && rdoc.pid !== this.pid) return;
        if (typeof this.uid === 'number' && rdoc.uid !== this.uid) return;
        if (this.searchUids && !this.searchUids.includes(rdoc.uid)) return;
        if (this.dateRange?.$gte && rdoc._id.toHexString() < this.dateRange.$gte.toHexString()) return;
        if (this.dateRange?.$lt && rdoc._id.toHexString() >= this.dateRange.$lt.toHexString()) return;
        const contestId = rdoc.contest?.toString();
        const checkStatusFilterAfterAuth = Boolean(
            typeof this.status === 'number'
            && this.tdoc?.setConfig
            && !this.practice
            && !this.pretest
            && !this.virtualAttemptId
            && rdoc.contest?.equals(this.tdoc.docId),
        );
        if (
            !matchesRecordConnectionScope(
                {
                    domainId: rdoc.domainId,
                    contestId,
                    virtualAttemptId: rdoc.virtualAttemptId?.toHexString(),
                    lang: rdoc.lang,
                    status: rdoc.status,
                    input: rdoc.input,
                },
                {
                    domainId: this.args.domainId,
                    tid: this.tid,
                    virtualAttemptId: this.virtualAttemptId,
                    lang: this.lang,
                    status: checkStatusFilterAfterAuth ? undefined : this.status,
                    pretest: this.pretest,
                    all: this.all,
                    allDomain: this.allDomain,
                },
            )
        ) {
            return;
        }
        if (
            this.practice &&
            (rdoc.uid !== this.user._id ||
                rdoc.hackTarget !== undefined ||
                rdoc.contestTeamId !== undefined ||
                (this.pretest
                    ? !(rdoc.contest instanceof ObjectId) || !record.RECORD_PRETEST.equals(rdoc.contest)
                    : rdoc.contest !== undefined || rdoc.input !== undefined))
        ) {
            return;
        }
        if (!this.allDomain && !this.all && this.tid && contestId !== RECORD_PRETEST_CONTEST_ID && this.teamId) {
            if (!(rdoc.contestTeamId instanceof ObjectId) || !rdoc.contestTeamId.equals(this.teamId)) return;
        }
        // Only enqueue after synchronous scope checks; all DB/YAML work is batched in queueClear().
        this.queue.set(rdoc._id.toHexString(), rdoc);
        this.throttleQueueClear?.();
    }

    @subscribe('contest/team-role-change')
    async onTeamRoleChange(payload: { after: contestTeam.ContestTeamDoc }) {
        if (this.disposed) return;
        if (!this.teamId || !this.tid) return;
        if (!payload.after.teamId.equals(this.teamId) || payload.after.contestId.toHexString() !== this.tid) return;
        this.send({ teamRoleChanged: true, teamRevision: payload.after.revision });
        if (!payload.after.active || !payload.after.memberUids.includes(this.user._id)) this.close(4003, 'Team record access revoked');
    }

    async queueClear() {
        if (this.disposed || this.sending) return;
        // Keep updates arriving during permission checks in the next batch, in send order.
        const batch = [...this.queue.values()];
        this.queue.clear();
        if (!batch.length) return;
        this.sending = true;
        try {
            await this.sendListBatch(batch);
        } finally {
            this.sending = false;
        }
        if (!this.disposed && this.queue.size) this.throttleQueueClear?.();
    }

    private async readListPolicy(batch: RecordDoc[], live: boolean) {
        const scoped = !this.allDomain && !this.all && this.tid && !this.pretest;
        if (scoped && this.teamId) {
            const team = await contestTeam.getTeam(this.args.domainId, this.tdoc.docId, this.teamId);
            if (this.disposed) return;
            if (!team?.memberUids.includes(this.user._id)) {
                this.close(4003, 'Team record access revoked');
                return;
            }
        }
        let activeTdoc = this.tid || this.practice ? this.tdoc : null;
        if (live) {
            try {
                activeTdoc = await contest.get(this.tdoc.domainId, this.tdoc.docId);
                if (this.disposed) return;
                if (!activeTdoc) throw new ContestNotFoundError(this.tdoc.domainId, this.tdoc.docId);
                if (activeTdoc.setConfig) {
                    if (!await recheckSetRecordParticipation(this, activeTdoc, batch[0]._id)) return;
                } else await hideLoadedContest(this.tdoc.domainId, activeTdoc, this.user);
            } catch (error) {
                if (this.disposed) return;
                if (!(error instanceof PermissionError) && !(error instanceof ContestNotFoundError)) throw error;
                logger.info('Record list access revoked domain=%s tid=%s uid=%d reason=%s',
                    this.tdoc.domainId, this.tdoc.docId, this.user._id, error.message);
                this.close(4003, 'Problem set record access revoked');
                return;
            }
        }
        if (this.disposed) return;
        const access = activeTdoc ? await resolveTeachCapabilitiesForContestDoc(activeTdoc.domainId, this.user, activeTdoc) : null;
        if (this.disposed) return;
        const project = live ? shouldProjectRecord(this.user, activeTdoc, access, 'list') : this.applyProjection;
        const isSetConfigLive = !!activeTdoc?.setConfig && live;
        let eligible = batch;
        if (typeof this.status === 'number' && isSetConfigLive) {
            const canFilter = await contest.canFilterRecordStatus(activeTdoc, !project, this.pid);
            if (this.disposed) return;
            if (!canFilter) {
                this.close(4003, 'Record verdict filter is no longer public');
                return;
            }
            eligible = batch.filter((rdoc) => rdoc.status === this.status);
        }
        if (!eligible.length) return;
        if (scoped) {
            const own = (rdoc: RecordDoc) => !!this.teamId || rdoc.uid === this.user._id;
            const canShowSelf = !eligible.some(own) || await contest.canShowSelfRecordForUser.call(this, activeTdoc, true);
            if (this.disposed) return;
            const canShowOthers = !eligible.some((rdoc) => !own(rdoc))
                || await contest.canShowRecordForUser.call(this, activeTdoc, true, 'list');
            if (this.disposed) return;
            if (!canShowSelf || !canShowOthers) {
                if (isSetConfigLive || this.teamId) {
                    this.close(4003, 'Problem set record access revoked');
                    return;
                }
                eligible = eligible.filter((rdoc) => own(rdoc) ? canShowSelf : canShowOthers);
            }
        }
        if (!eligible.length) return;
        const problemTdoc = activeTdoc ?? this.tdoc;
        const canViewSet = !this.noTemplate && !this.pretest && problemTdoc?.setConfig && !isSetManager(problemTdoc, this.user)
            ? await canUseSetCapability(problemTdoc, this.user, 'view') : undefined;
        if (this.disposed) return;
        const policyNow = new Date();
        const afterDeadlineOpen = activeTdoc
            ? (await resolveAfterDeadlineState(activeTdoc.domainId, activeTdoc.docId, policyNow, activeTdoc, { latch: project })).open
            : undefined;
        if (this.disposed) return;
        return {
            activeTdoc, eligible, canViewSet, isSetConfigLive, project,
            afterDeadlineOpen,
            window: recordFeedbackWindow(activeTdoc, afterDeadlineOpen),
            canSeeActiveRecords: canSeeConcealedLegacyObjective(this.user, activeTdoc, access),
            canRejudge: !!access?.canRejudgeRecords,
        };
    }

    private projectSetRecords(tdoc: Tdoc, records: RecordDoc[], afterDeadlineOpen?: boolean) {
        const preload = afterDeadlineOpen !== undefined ? { afterDeadlineOpen } : undefined;
        return typeof contest.applyProjectionBatch === 'function'
            ? contest.applyProjectionBatch(tdoc, records, this.user, preload)
            : Promise.all(records.map((rdoc) => contest.applyProjection(tdoc, rdoc, this.user, preload)));
    }

    private async sendListBatch(batch: RecordDoc[]) {
        const live = !!this.tid && !!this.tdoc && !this.practice && !this.pretest && !this.virtualAttemptId;
        let current = await this.readListPolicy(batch, live);
        for (let attempt = 0; current; attempt++) {
            const { activeTdoc, eligible, canViewSet, isSetConfigLive, project, canSeeActiveRecords } = current;
            const needsTemplate = !this.pretest && !this.noTemplate;
            const needsHomeworkConceal = Boolean(
                activeTdoc && concealHomeworkObjectiveFromStudent(activeTdoc, canSeeActiveRecords),
            );
            const needsLiveExam = Boolean(
                activeTdoc && activeTdoc.rule === 'exam' && !activeTdoc.setConfig
                && !canSeeActiveRecords && !this.user.own(activeTdoc, true) && !this.user.hasPerm(PERM.PERM_EDIT_CONTEST),
            );

            const scoreActionsPromise = !this.pretest
                ? resolveRecordListScoreActionsForActor(String(this.domain?._id || this.args.domainId || ''), this.user, eligible, activeTdoc)
                : Promise.resolve<Record<string, RecordScoreAction>>({});

            let udict: Record<number, any> = {};
            const pdocByKey = new Map<string, ProblemDoc>();
            let problemKinds = new Map<number, ReturnType<typeof effectiveProblemKind>>();

            if (needsTemplate) {
                const uniqueUids = Array.from(new Set(eligible.map((rdoc) => rdoc.uid)));
                const contestPidsByDomain = new Map<string, Set<number>>();
                const publicPidsByDomain = new Map<string, Set<number>>();
                for (const rdoc of eligible) {
                    const targetMap = rdoc.contest || this.practice ? contestPidsByDomain : publicPidsByDomain;
                    const set = targetMap.get(rdoc.domainId) || new Set<number>();
                    set.add(rdoc.pid);
                    targetMap.set(rdoc.domainId, set);
                }
                const [loadedUdict] = await Promise.all([
                    user.getList(this.args.domainId, uniqueUids),
                    ...Array.from(contestPidsByDomain.entries()).map(async ([dId, pidSet]) => {
                        const pids = Array.from(pidSet);
                        const dict = await problem.getList(dId, pids, true, false, [...problem.PROJECTION_CONTEST_LIST, 'problemKind']);
                        for (const pid of pids) {
                            const pdoc = dict[pid];
                            if (pdoc) pdocByKey.set(`${dId}:${pid}`, pdoc);
                        }
                    }),
                    ...Array.from(publicPidsByDomain.entries()).map(async ([dId, pidSet]) => {
                        const pids = Array.from(pidSet);
                        const dict = await problem.getListViewableAuthorized(dId, pids, isolatedDomainUser(this.user), problem.PROJECTION_LIST);
                        for (const pid of pids) {
                            const pdoc = dict[pid];
                            if (pdoc) pdocByKey.set(`${dId}:${pid}`, pdoc);
                        }
                    }),
                ]);
                if (this.disposed) return;
                udict = loadedUdict;
                for (const rdoc of eligible) {
                    const pdoc = pdocByKey.get(`${rdoc.domainId}:${rdoc.pid}`);
                    if (pdoc) problemKinds.set(rdoc.pid, effectiveProblemKind(pdoc));
                }
            } else if (activeTdoc && (needsHomeworkConceal || needsLiveExam)) {
                const uniquePids = Array.from(new Set(eligible.map((rdoc) => rdoc.pid)));
                problemKinds = await loadHomeworkProblemKinds(activeTdoc.domainId, uniquePids);
                if (this.disposed) return;
            }

            const recordScoreActions = await scoreActionsPromise;
            if (this.disposed) return;

            const visibleFields = record.PROJECTION_LIST.filter((field) => field !== 'scoreCancellation' && field !== 'files');
            const sourceRecords = eligible.map((rdoc) => pick(rdoc, visibleFields) as RecordDoc);
            let projectedRecords = sourceRecords;
            if (project && isSetConfigLive) {
                projectedRecords = await this.projectSetRecords(activeTdoc, sourceRecords, current.afterDeadlineOpen);
                if (this.disposed) return;
            } else if (project && activeTdoc) {
                const preload = current.afterDeadlineOpen !== undefined ? { afterDeadlineOpen: current.afterDeadlineOpen } : undefined;
                projectedRecords = await Promise.all(
                    projectedRecords.map((rdoc) =>
                        rdoc.contest?.toString() !== '0'.repeat(24)
                            ? contest.applyProjection(activeTdoc, rdoc, this.user, preload)
                            : rdoc,
                    ),
                );
                if (this.disposed) return;
            }

            let studentTdoc: Tdoc | null = activeTdoc;
            const projectedPdocByKey = new Map<string, any>();
            if (needsTemplate) {
                if (activeTdoc) {
                    studentTdoc = await projectCurrentSetTdoc(
                        activeTdoc,
                        this.user._id,
                        this.user.own(activeTdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST),
                        this.practiceTsdoc
                            ? { startAt: this.practiceTsdoc.startAt, examPaperPids: this.practiceTsdoc.examPaperPids }
                            : undefined,
                    );
                    if (this.disposed) return;
                }
                for (const [key, pdoc] of pdocByKey.entries()) {
                    projectedPdocByKey.set(key, await projectRecordProblem(activeTdoc ?? this.tdoc, this.user, pdoc, canViewSet));
                    if (this.disposed) return;
                }
            }

            const afterDeadlineOpen = current.afterDeadlineOpen;
            const payloads = await Promise.all(
                projectedRecords.map(async (rdoc) => {
                    if (this.disposed) return;
                    let visibleRecord = rdoc;
                    if (activeTdoc && needsHomeworkConceal) {
                        const kind = problemKinds.get(visibleRecord.pid);
                        if (kind && !homeworkKindRevealsVerdict(kind)) {
                            visibleRecord = concealObjectiveRecord(visibleRecord);
                        }
                    }
                    if (activeTdoc && needsLiveExam) {
                        const kind = problemKinds.get(visibleRecord.pid);
                        if (kind) visibleRecord = projectLiveExamRecord(activeTdoc, visibleRecord, kind, { afterDeadlineOpen });
                    }
                    const ridHex = visibleRecord._id.toHexString();
                    if (this.pretest) {
                        return { rdoc: omit(visibleRecord, ['code', 'input']) };
                    } else if (this.noTemplate) {
                        return { rdoc: visibleRecord, recordScoreAction: recordScoreActions[ridHex] ?? null };
                    } else {
                        const recordScoreAction = recordScoreActions[ridHex] ?? null;
                        const html = await this.renderHTML('record_main_tr.html', {
                            rdoc: visibleRecord,
                            udoc: udict[visibleRecord.uid],
                            pdoc: projectedPdocByKey.get(`${visibleRecord.domainId}:${visibleRecord.pid}`),
                            tdoc: studentTdoc,
                            recordDetailTid: this.practice ? this.practiceTid : undefined,
                            allDomain: this.allDomain,
                            recordScoreActions: recordScoreAction ? { [ridHex]: recordScoreAction } : {},
                        });
                        return { html };
                    }
                }),
            );
            if (this.disposed) return;
            if (live) {
                // Hold the entire batch while templates render. Membership is not part of the contest document.
                const checkRound = project && sourceRecords.some((rdoc) => rdoc.setRoundId) && hasRoundFeedback(activeTdoc);
                const roundChanged = checkRound && !isEqual(projectedRecords, await this.projectSetRecords(activeTdoc, sourceRecords, current.afterDeadlineOpen));
                if (this.disposed) return;
                const latest = await this.readListPolicy(batch, live);
                if (!latest || this.disposed) return;
                if (roundChanged || !sameRecordPolicy(activeTdoc, latest.activeTdoc)
                    || !isEqual(omit(current, 'activeTdoc'), omit(latest, 'activeTdoc'))) {
                    if (attempt === 1) {
                        closeUnstableRecordPolicy(this, activeTdoc, batch[0]._id);
                        return;
                    }
                    current = latest;
                    continue;
                }
            }
            for (const payload of payloads) {
                if (this.disposed) return;
                this.send(payload);
            }
            return;
        }
    }
}

export class RecordDetailConnectionHandler extends ConnectionHandler {
    pdoc: ProblemDoc;
    tdoc?: Tdoc;
    rid: string = '';
    disconnectTimeout: NodeJS.Timeout | null = null;
    throttleSend: (((rdoc: RecordDoc) => void) & { cancel?: () => void }) | undefined;
    private disposed = false;
    private updateRevision = 0;
    private preparedRecord?: RecordDoc;
    private practicePendingRdoc: RecordDoc | null = null;
    private practiceInFlight: Promise<void> | null = null;
    noTemplate = false;
    canViewCode = false;
    authorizedSetRecord = false;
    teamRecordAccess = false;
    postContestPracticeRecordAccess = false;
    contestPretestRecordAccess = false;
    practiceTid?: ObjectId;
    practiceRecordPid?: number;
    recordTeamId?: ObjectId;
    recordContestId?: ObjectId;

    private async contestDetailAccess(tdoc: Tdoc, rdoc: RecordDoc, teamAccess: boolean) {
        const access = await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc);
        if (tdoc.setConfig) await assertSetRecordAccess(this, tdoc);
        if (!access.canView) await hideLoadedContest(tdoc.domainId, tdoc, this.user);
        const team = contest.getParticipationMode(tdoc) === 'team';
        if (team && !(rdoc.contestTeamId instanceof ObjectId)) throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
        const ownRecord = team ? teamAccess : this.user._id === rdoc.uid;
        const collaborator = hasFullRecordAccess(access);
        const details = await contest.canShowRecordForUser.call(this, tdoc);
        if (!ownRecord && !collaborator && (!tdoc.setConfig || !details)) this.checkPerm(PERM.PERM_VIEW_RECORD);
        const managesRecords = collaborator || this.user.own(tdoc, true);
        if (!managesRecords && !details && (!ownRecord || !await contest.canShowSelfRecordForUser.call(this, tdoc))) {
            throw new PermissionError(PERM.PERM_VIEW_CONTEST_HIDDEN_SCOREBOARD);
        }
        const canEditContest = this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
        return {
            access,
            details,
            project: shouldProjectRecord(this.user, tdoc, access, 'details'),
            codeOnly: shouldUseLiveClientRecordCodeOnly({
                clientRequired: contest.isClientRequired(tdoc),
                ongoing: contest.isOngoing(tdoc),
                contestOwner: managesRecords,
                canEditContest,
                systemAdmin: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
            }),
        };
    }

    @param('rid', Types.ObjectId)
    @param('tid', Types.ObjectId, true)
    @param('practice', Types.Boolean)
    @param('noTemplate', Types.Boolean, true)
    async prepare(domainId: string, rid: ObjectId, tid?: ObjectId, practice = false, noTemplate = false) {
        const rdoc = await record.get(domainId, rid);
        if (!rdoc) return;
        if (rdoc.setPractice || rdoc.setPracticePretest) {
            this.rid = rid.toHexString();
            await this.sendUpdate(rdoc);
            return;
        }
        assertVerifyRecordVisible(rdoc, this.user, practice);
        const realContestRecord = rdoc.contest instanceof ObjectId && !isNonContestSentinel(rdoc.contest);
        if (rdoc.virtualAttemptId) {
            if (practice) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            await assertVirtualContestRecordAccess(domainId, rdoc, this.user);
            this.tdoc = await contest.get(domainId, rdoc.sourceContestId);
            await hideLoadedContest(domainId, this.tdoc, this.user);
        } else if (practice) {
            if (!tid || realContestRecord) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            this.tdoc = await contest.get(domainId, tid);
            await hideLoadedContest(domainId, this.tdoc, this.user);
            const tsdoc = await contest.getStatus(domainId, tid, this.user._id);
            const ordinaryRecord = rdoc.contest === undefined;
            const pretestRecord = rdoc.contest instanceof ObjectId && record.RECORD_PRETEST.equals(rdoc.contest);
            const connPracticeNow = new Date();
            const connPracticeAfterDeadline = this.tdoc
                ? await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, connPracticeNow, this.tdoc)
                : null;
            if (
                !this.tdoc ||
                (!ordinaryRecord && !pretestRecord) ||
                rdoc.hackTarget !== undefined ||
                rdoc.contestTeamId !== undefined ||
                (ordinaryRecord && rdoc.input !== undefined) ||
                !canAccessPostContestPracticeRecord(this.tdoc, tsdoc, {
                    pid: rdoc.pid,
                    actorUid: this.user._id,
                    recordUid: rdoc.uid,
                }, connPracticeNow, { afterDeadlineOpen: connPracticeAfterDeadline?.open ?? false })
            ) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
            this.postContestPracticeRecordAccess = true;
            this.practiceTid = tid;
            this.practiceRecordPid = rdoc.pid;
        } else if (tid && rdoc.contest instanceof ObjectId && record.RECORD_PRETEST.equals(rdoc.contest)) {
            this.tdoc = await contest.get(domainId, tid);
            if (!this.tdoc) throw new PermissionError(PERM.PERM_VIEW_RECORD);
            await hideLoadedContest(domainId, this.tdoc, this.user);
            if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                const tsdoc = await contest.getStatus(domainId, tid, this.user._id);
                const canManageContest = this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
                const allowedPids =
                    (await currentSetProblemPids(this.tdoc, this.user._id, canManageContest)) ??
                    studentContestProblemPids(this.tdoc, tsdoc, canManageContest);
                if (rdoc.uid !== this.user._id || tsdoc?.attend !== 1 || !allowedPids.includes(rdoc.pid)) {
                    throw new PermissionError(PERM.PERM_VIEW_RECORD);
                }
            }
            this.contestPretestRecordAccess = true;
        } else if (isNonContestSentinel(rdoc.contest) || rdoc.contest?.toString().startsWith('0'.repeat(23))) {
            if (rdoc.uid !== this.user._id && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                throw new PermissionError(PERM.PERM_VIEW_RECORD);
            }
        } else if (realContestRecord) {
            this.tdoc = await contest.get(domainId, rdoc.contest);
            if (contest.getParticipationMode(this.tdoc) === 'team') {
                this.teamRecordAccess = await canAccessCurrentTeamRecord(domainId, rdoc, this.user._id);
                this.recordTeamId = rdoc.contestTeamId;
                this.recordContestId = rdoc.contest;
            }
            await this.contestDetailAccess(this.tdoc, rdoc, this.teamRecordAccess);
            this.authorizedSetRecord = !!this.tdoc.setConfig;
        } else if (rdoc.uid !== this.user._id) {
            this.checkPerm(PERM.PERM_VIEW_RECORD);
        }
        const contextualProblemAccess = this.postContestPracticeRecordAccess || this.contestPretestRecordAccess;
        const problemViewContext = {
            kind: 'record-detail-connection' as const,
            contextualProblemAccess,
            authorizedSetRecord: this.authorizedSetRecord,
            virtualAttemptId: rdoc.virtualAttemptId,
            contest: rdoc.contest,
            teamRecordAccess: this.teamRecordAccess,
            recordUid: rdoc.uid,
        };
        const [pdoc, self] = await Promise.all([
            readRecordContextProblem(
                rdoc.domainId,
                this.user,
                problemViewContext,
                rdoc.pid,
                Array.from(new Set([...problem.PROJECTION_PUBLIC, 'problemKind'])) as (keyof ProblemDoc)[],
            ),
            problem.getStatus(domainId, rdoc.pid, this.user._id),
        ]);
        const prepAfterDeadlineOpen = this.tdoc && realContestRecord
            ? (await resolveAfterDeadlineState(this.tdoc.domainId, this.tdoc.docId, new Date(), this.tdoc, { latch: false })).open
            : undefined;
        this.canViewCode = await canViewRecordCode({
            handler: this,
            rdoc,
            tdoc: this.tdoc,
            selfStatus: self?.status,
            contextualProblemAccess,
            teamRecordAccess: this.teamRecordAccess,
            hasRealContestRecord: realContestRecord,
            afterDeadlineOpen: prepAfterDeadlineOpen,
        });

        if (!pdoc) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_HIDDEN);

        this.pdoc = pdoc;
        this.noTemplate = noTemplate;
        this.throttleSend = throttle(
            (nextRdoc: RecordDoc) => {
                if (this.disposed) return;
                void this.sendUpdate(nextRdoc).catch(async (error) => {
                    if (this.disposed) return;
                    try {
                        await this.onerror(error);
                    } catch (onerrorFailure) {
                        logger.error('RecordDetailConnectionHandler error handling failed rid=%s error=%o', this.rid, onerrorFailure);
                    }
                });
            },
            1000,
            { trailing: true },
        );
        this.rid = rid.toString();
        await this.onRecordChange(rdoc);
        if (realContestRecord && !this.disposed) this.preparedRecord = rdoc;
    }

    /** The framework attaches record/change after prepare and before connection/active. */
    async refreshAfterSubscribe() {
        const prepared = this.preparedRecord;
        if (!prepared || this.disposed) return;
        const latest = await record.get(prepared.domainId, prepared._id);
        // An event received while reading is newer than this snapshot, even if throttled.
        if (this.disposed || this.preparedRecord !== prepared) return;
        this.preparedRecord = undefined;
        if (!latest || !latest.contest?.equals(prepared.contest) || latest.uid !== prepared.uid || latest.pid !== prepared.pid) {
            logger.info('Record changed during subscription domain=%s rid=%s uid=%d', prepared.domainId, prepared._id, this.user._id);
            this.close(4003, 'Problem set record access revoked');
            return;
        }
        if (!isEqual(prepared, latest)) await this.onRecordChange(latest);
    }

    isDisposed() {
        return this.disposed;
    }

    async cleanup() {
        this.disposed = true;
        this.preparedRecord = undefined;
        this.practicePendingRdoc = null;
        this.active = false;
        if (this.disconnectTimeout) {
            clearTimeout(this.disconnectTimeout);
            this.disconnectTimeout = null;
        }
        this.throttleSend?.cancel?.();
    }

    @subscribe('contest/team-role-change')
    async onTeamRoleChange(payload: { before: contestTeam.ContestTeamDoc; after: contestTeam.ContestTeamDoc }) {
        if (this.disposed) return;
        if (!this.teamRecordAccess || !this.recordTeamId || !this.recordContestId) return;
        if (!payload.after.teamId.equals(this.recordTeamId) || !payload.after.contestId.equals(this.recordContestId)) return;
        this.send({ teamRoleChanged: true, teamRevision: payload.after.revision });
        if (!payload.after.active || !payload.after.memberUids.includes(this.user._id)) this.close(4003, 'Team record access revoked');
    }

    private scheduleDisconnectTimeout(rdoc: RecordDoc) {
        if (this.disconnectTimeout) {
            clearTimeout(this.disconnectTimeout);
            this.disconnectTimeout = null;
        }
        if (rdoc.judging !== true && ![STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED].includes(rdoc.status)) {
            this.disconnectTimeout = setTimeout(() => {
                this.disconnectTimeout = null;
                if (this.disposed) return;
                this.close(4001, 'Ended');
            }, 30000);
        }
    }

    async sendUpdate(rdoc: RecordDoc) {
        if (this.disposed) return;
        const revision = ++this.updateRevision;
        if (rdoc.setPractice || rdoc.setPracticePretest) {
            const payload = await practiceRecordPayload(this, rdoc);
            if (this.disposed || revision !== this.updateRevision) return;
            this.send(payload);
            this.scheduleDisconnectTimeout(rdoc);
            return;
        }
        await this.sendDetailUpdate(rdoc, revision);
    }

    private enqueuePracticeUpdate(rdoc: RecordDoc): Promise<void> {
        if (this.practiceInFlight) {
            this.practicePendingRdoc = rdoc;
            return this.practiceInFlight;
        }
        const drain = (async () => {
            let next: RecordDoc | null = rdoc;
            while (next && !this.disposed) {
                try {
                    await this.sendUpdate(next);
                } catch (error) {
                    if (this.practicePendingRdoc && !this.disposed) {
                        next = this.practicePendingRdoc;
                        this.practicePendingRdoc = null;
                        continue;
                    }
                    if (error instanceof ContestNotFoundError || error instanceof NotFoundError || error instanceof ForbiddenError) {
                        if (!this.disposed) this.close(4003, 'Practice record access revoked');
                        return;
                    }
                    throw error;
                }
                next = this.practicePendingRdoc;
                this.practicePendingRdoc = null;
            }
        })();
        const promise: Promise<void> = drain.finally(() => {
            if (this.practiceInFlight === promise) this.practiceInFlight = null;
        });
        this.practiceInFlight = promise;
        return promise;
    }

    private async detailPolicy(source: RecordDoc, tdoc: Tdoc | undefined, live: boolean) {
        const teamAccess = this.teamRecordAccess && await canAccessCurrentTeamRecord(this.args.domainId, source, this.user._id);
        if (this.teamRecordAccess && !teamAccess) throw new PermissionError(PERM.PERM_VIEW_RECORD);
        const policy = live ? await this.contestDetailAccess(tdoc, source, teamAccess) : null;
        const access = policy?.access ?? (tdoc ? await resolveTeachCapabilitiesForContestDoc(tdoc.domainId, this.user, tdoc) : null);
        const codeOnly = !!policy?.codeOnly;
        const selfStatus = policy && this.user.hasPerm(PERM.PERM_READ_RECORD_CODE_ACCEPT)
            ? (await problem.getStatus(source.domainId, source.pid, this.user._id))?.status : undefined;
        const policyNow = new Date();
        const afterDeadlineOpen = tdoc
            ? (await resolveAfterDeadlineState(tdoc.domainId, tdoc.docId, policyNow, tdoc, { latch: !!policy?.project })).open
            : undefined;
        const canViewCode = policy ? await canViewRecordCode({
            handler: this,
            rdoc: source,
            tdoc,
            selfStatus,
            contextualProblemAccess: false,
            teamRecordAccess: teamAccess,
            canShowRecordForUser: policy.details,
            hasRealContestRecord: true,
            afterDeadlineOpen,
        }) : this.canViewCode;
        const canSeeHomework = canSeeConcealedLegacyObjective(this.user, tdoc, access);
        const canViewProblem = !tdoc?.setConfig || await canUseSetCapability(tdoc, this.user, 'view');
        const formal = formalHintSet(source, tdoc);
        let showHints = false;
        if (formal && this.noTemplate && !codeOnly && canViewProblem && hasJudgedCases(source)) {
            const immediate = homeworkKindRevealsVerdict(effectiveProblemKind(this.pdoc));
            const status = !formal.setConfig && !immediate && (formal.duration || formal.rule === 'exam')
                ? await contest.getStatus(formal.domainId, formal.docId, this.user._id) : undefined;
            showHints = hintsReleased(formal, immediate, status, afterDeadlineOpen);
        }
        return {
            teamAccess, codeOnly, canViewCode, canSeeHomework, canViewProblem, showHints,
            afterDeadlineOpen,
            window: recordFeedbackWindow(tdoc, afterDeadlineOpen),
            project: !!policy?.project,
            canRejudge: !!access?.canRejudgeRecords,
        };
    }

    private async readDetailPolicy(source: RecordDoc, live: boolean, superseded: () => boolean) {
        let tdoc = this.tdoc;
        try {
            if (live) tdoc = await contest.get(tdoc.domainId, tdoc.docId);
            if (superseded()) return null;
            const policy = await this.detailPolicy(source, tdoc, live);
            return superseded() ? null : { tdoc, policy };
        } catch (error) {
            if (superseded()) return null;
            const denied = error instanceof PermissionError || error instanceof ContestNotFoundError
                || error instanceof ContestClientFinishedError || error instanceof ValidationError;
            if (!live || !denied) throw error;
            logger.info('Record detail access revoked domain=%s tid=%s rid=%s uid=%d reason=%s',
                source.domainId, source.contest, source._id, this.user._id, error.message);
            this.close(4003, 'Problem set record access revoked');
            return null;
        }
    }

    private async detailPayload(
        projected: RecordDoc,
        tdoc: Tdoc | undefined,
        policy: Awaited<ReturnType<RecordDetailConnectionHandler['detailPolicy']>>,
        superseded: () => boolean,
    ) {
        let rdoc = projected;
        if (policy.project && !tdoc.setConfig && tdoc.rule === 'exam') {
            rdoc = projectLiveExamRecord(tdoc, rdoc, this.pdoc ? effectiveProblemKind(this.pdoc) : null, {
                afterDeadlineOpen: policy.afterDeadlineOpen,
            });
        }
        const canRejudge = !policy.codeOnly
            && await canRejudgeOrCancelRecord(String(this.domain?._id || this.args.domainId || rdoc.domainId), this.user, rdoc, tdoc);
        const recordScoreAction = canRejudge ? await getRecordScoreAction(rdoc, true) : null;
        if (superseded()) return null;
        if (tdoc && this.pdoc && concealHomeworkObjectiveFromStudent(tdoc, policy.canSeeHomework)
            && !homeworkKindRevealsVerdict(effectiveProblemKind(this.pdoc))) {
            rdoc = concealObjectiveRecord(rdoc);
        }
        rdoc = omit(rdoc, INTERNAL_RECORD_FIELDS) as RecordDoc;
        rdoc = formatRecordJudgeMessages(rdoc, this.translate.bind(this));
        if (!policy.canViewCode) {
            rdoc = {
                ...rdoc,
                code: '',
                files: {},
                compilerTexts: [],
            };
        }
        if (policy.codeOnly) {
            const payload = buildExamModeRecordCodePayload({ rdoc, tdoc, pdoc: this.pdoc, langs });
            return { rdoc: payload.rdoc };
        }
        if (this.noTemplate) {
            const formal = formalHintSet(rdoc, tdoc);
            const testHints = formal && policy.showHints && hasJudgedCases(rdoc)
                ? await recordTestHints(rdoc, formal, this.user, {
                    kind: 'record-detail-connection',
                    contextualProblemAccess: false,
                    authorizedSetRecord: !!formal.setConfig,
                    contest: rdoc.contest,
                    teamRecordAccess: policy.teamAccess,
                    recordUid: rdoc.uid,
                }, policy.canViewProblem) : {};
            return { rdoc, recordScoreAction, ...(formal && { testHints }) };
        }
        const pdoc = await projectRecordProblem(tdoc, this.user, this.pdoc, policy.canViewProblem);
        if (superseded()) return null;
        const statusHtml = await this.renderHTML('record_detail_status.html', { rdoc, pdoc });
        const summaryHtml = await this.renderHTML('record_detail_summary.html', { rdoc, pdoc });
        return { status: rdoc.status, status_html: statusHtml, summary_html: summaryHtml };
    }

    private async sendDetailUpdate(source: RecordDoc, revision: number): Promise<void> {
        const superseded = () => this.disposed || revision !== this.updateRevision;
        const live = !!this.tdoc && !this.postContestPracticeRecordAccess && !this.contestPretestRecordAccess
            && (!!this.tdoc.setConfig || !!formalHintSet(source, this.tdoc));
        let current = await this.readDetailPolicy(source, live, superseded);
        for (let attempt = 0; current; attempt++) {
            const { tdoc, policy } = current;
            const projectionPreload = policy.afterDeadlineOpen !== undefined ? { afterDeadlineOpen: policy.afterDeadlineOpen } : undefined;
            // Legacy ACM and OI remove fields in place. Keep the event intact for deadline retries.
            const projected = policy.project ? await contest.applyProjection(tdoc, { ...source }, this.user, projectionPreload) : source;
            if (superseded()) return;
            const payload = await this.detailPayload(projected, tdoc, policy, superseded);
            if (!payload || superseded()) return;
            if (!live) {
                this.send(payload);
                return;
            }

            // Group membership, client state and personal deadlines change independently of the set.
            // A retry may have no test cases left, but its verdict still needs the same final check.
            const checkRound = policy.project && source.setRoundId && hasRoundFeedback(tdoc);
            const roundChanged = checkRound && !isEqual(projected, await contest.applyProjection(tdoc, { ...source }, this.user, projectionPreload));
            if (superseded()) return;
            const latest = await this.readDetailPolicy(source, live, superseded);
            if (!latest) return;
            if (!roundChanged && sameRecordPolicy(tdoc, latest.tdoc) && isEqual(policy, latest.policy)) {
                this.send(payload);
                return;
            }
            if (attempt === 1) {
                closeUnstableRecordPolicy(this, tdoc, source._id);
                return;
            }
            current = latest;
        }
    }

    @subscribe('record/change')
    // eslint-disable-next-line
    async onRecordChange(rdoc: RecordDoc, $set?: any, $push?: any) {
        if (this.disposed) return;
        if (rdoc._id.toString() !== this.rid) return;
        this.preparedRecord = undefined;
        this.updateRevision++;
        if (rdoc.setPractice || rdoc.setPracticePretest) {
            if (this.disconnectTimeout) {
                clearTimeout(this.disconnectTimeout);
                this.disconnectTimeout = null;
            }
            await this.enqueuePracticeUpdate(rdoc);
            return;
        }
        if (
            this.postContestPracticeRecordAccess &&
            (rdoc.uid !== this.user._id ||
                rdoc.pid !== this.practiceRecordPid ||
                rdoc.hackTarget !== undefined ||
                rdoc.contestTeamId !== undefined ||
                (rdoc.contest === undefined && rdoc.input !== undefined) ||
                (rdoc.contest !== undefined && (!(rdoc.contest instanceof ObjectId) || !record.RECORD_PRETEST.equals(rdoc.contest))))
        ) {
            this.close(4003, 'Post-contest practice record access revoked');
            return;
        }
        this.scheduleDisconnectTimeout(rdoc);
        // Check access and project feedback inside the throttled send, after queued updates settle.
        this.throttleSend?.(rdoc);
    }
}

export async function apply(ctx) {
    ctx.on('connection/active', (handler: ConnectionHandler) => {
        if (handler instanceof RecordDetailConnectionHandler) return handler.refreshAfterSubscribe();
    });
    ctx.Route('record_main', '/record', RecordListHandler);
    ctx.Route('record_detail', '/record/:rid', RecordDetailHandler);
    ctx.Connection('record_conn', '/record-conn', RecordMainConnectionHandler);
    ctx.Connection('record_detail_conn', '/record-detail-conn', RecordDetailConnectionHandler);
}
