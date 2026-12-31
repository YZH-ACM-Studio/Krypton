import { parseOptionalExpectedControlVersion } from '../lib/set-student-state';
import { isActiveTeachCollaboratorForContestDoc } from '../lib/teach-access';
import { assertSetCapability } from '../lib/set-permissions';
import { listManagedSourceTemplates, listSourceTemplateViews, mutateSourceTemplate } from '../model/problem-source-template';
import {
    getVirtualAccountByUid,
    getVirtualAccountsByUids,
    isVirtualAccountDoc,
    listVirtualAccounts,
    parseVirtualAccountUid,
    toVirtualAccountSummary,
} from '../model/virtual-account';
import * as fsPromises from 'node:fs/promises';
import { basename } from 'path';
import { PassThrough, Writable } from 'stream';
import { Entry, FileEntry, Reader, ZipReader } from '@zip.js/zip.js';
import { readFile } from 'fs-extra';
import { escapeRegExp, flattenDeep, intersection, pick } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { nanoid } from 'nanoid';
import sanitize from 'sanitize-filename';
import Schema from 'schemastery';
import {
    BASIC_OBJECTIVE_KIND,
    type BasicObjectiveKind,
    effectiveProblemKind,
    hasTeachPaperScores,
    isBasicObjectiveKind,
    parseProblemKindSlug,
    PROBLEM_KIND_SLUGS,
    PROBLEM_KIND_TO_SLUG,
    PROBLEM_KINDS,
    type ProblemConfigFile,
    problemKindToSlug,
    readStoredSetConfig,
    resolveRoundCloseReason,
} from '@hydrooj/common';
import parser from '@hydrooj/utils/lib/search';
import type { WorkspaceEdition } from '../lib/issued-workspace';
import { attachmentVersionConflict, sendPaperAttachment, sendProblemAttachment } from '../lib/problem-attachment';
import {
    encodeStatementFilename, mapPaperLinks, mapStatementLanguages, paperAttachmentName, rewriteStatementDescriptors,
    statementFileOrigins, statementFileSearch,
} from '../lib/teach-paper-statement';
import { projectWorkspaceFileUrls } from '../lib/workspace-files';
import { Logger, randomstring, sortFiles, streamToBuffer } from '@hydrooj/utils/lib/utils';
import type { Context } from '../context';
import {
    localizeError,
    localizeErrorParameter,
    localizedErrorText,
    BadRequestError,
    ContestNotAttendedError,
    ContestNotEndedError,
    ContestNotFoundError,
    ContestNotLiveError,
    FileLimitExceededError,
    FileTooLargeError,
    ForbiddenError,
    HackFailedError,
    InvalidOperationError,
    ManagedProblemMetadataConflictError,
    MethodNotAllowedError,
    NoProblemError,
    NotFoundError,
    PermissionError,
    PrivilegeError,
    ProblemAlreadyExistError,
    ProblemAlreadyUsedByContestError,
    ProblemConfigError,
    ProblemIsReferencedError,
    ProblemNotAllowCopyError,
    ProblemNotAllowLanguageError,
    ProblemNotAllowPretestError,
    ProblemNotFoundError,
    RecordNotFoundError,
    SolutionNotFoundError,
    type LocalizedErrorText,
    ValidationError,
} from '../error';
import {
    DomainDoc,
    ProblemDataWriteConfirmation,
    ProblemDataWriteOperation,
    ProblemDoc,
    ProblemStatusDoc,
    RecordDoc,
    Tdoc,
    User,
} from '../interface';
import {
    assertStoredAntiAiMarkers,
    isRawStatementContentInput,
    remapAntiAiMarkerOffset,
    statementSourcesForAntiAiMarkers,
    type AntiAiMarkerSourceReplacement,
} from '../lib/anti-ai-marker';
import {
    allowsPostContestPractice,
    allowsPostContestSubmit,
    allowsPostContestView,
    canUsePostContestPractice,
    contestMembershipUsesContainerFace,
    getContestSubmissionScope,
    resolvePostContestProblemMode,
} from '../lib/contest-correction';
import {
    buildLatestContestProblemStatusByPid,
    buildPersonalPracticeRecordQuery,
    buildPersonalPracticeStatusByPid,
    PersonalPracticeRecord,
} from '../lib/contest-problem-status';
import { contestViewerClass, loadTeacherContainerScope, teacherContestFilter, teacherSeesContest } from '../lib/container-visibility';
import {
    examShowsVerdict, isExamDraftsClearing, isExamPaperDrawEnabled, isExamPaperFinalized, isExamPaperStarted, isSameExamAttempt,
    legacyExamAttemptTag, projectStudentContestTdoc, resolveExamPaperPids,
} from '../lib/exam-paper';
import { hasIndividualPaper, openLegacyPaperOnEntry } from '../lib/legacy-paper-start';
import { participantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { isActiveSupplementRound, settleParticipantRounds } from '../model/set-round';
import { getProblemConfigErrorText, isProblemConfigFilename, parseProblemConfigObject, parseStructuredRegionSubmission } from '../lib/problem-config';
import { parseConfig } from '../lib/testdataConfig';
import { assertDistinctFileTargets, assertProblemFileRename, testdataConfigName } from '../lib/problem-testdata-files';
import { problemSetIdFromSubmission } from '../lib/problem-set-submit-enroll';
import { currentSetProblemPids, projectCurrentSetTdoc } from '../lib/set-problem-access';
import { buildPracticeBar } from '../lib/practice-bar';
import { filterRejudgeRecords, type RejudgeRecordCandidate } from '../lib/rejudge-eligibility';
import { problemSetIntroPids, serializeProblemSetIntro, trainingNodeById } from '../lib/problem-set-stage';
import {
    compileProgrammingStatement,
    emptyProgrammingStatement,
    previewLegacyProgrammingStatement,
    programmingStatementClientView,
    programmingStatementFormError,
    programmingStatementLimits,
    ProgrammingStatementValidationError,
} from '../lib/programming-statement';
import { parseStoredProblemReactions } from '../lib/problem-reaction';
import {
    buildProblemSelfCheckPageView,
    buildProblemSelfCheckStatusView,
    loadProblemSelfCheckSummariesByDocId,
    loadProblemSelfCheckSummary,
    loadReferenceSolutionFromTestdata,
    runProblemSelfCheck,
    saveProblemReferenceSolution,
} from '../lib/problem-self-check';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import { PERM, PRIV, STATUS } from '../model/builtin';
import { virtualContestService } from '../model/virtual-contest';
import { normalizeCodeEvaluationDraftCreationConfig } from '../model/code-evaluation-lifecycle';
import { contextualCompletionService } from '../model/contextual-completion';
import * as contest from '../model/contest';
import * as contestTeam from '../model/contest-team';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import * as contestTeamStatus from '../model/contest-team-status';
import * as discussion from '../model/discussion';
import domain from '../model/domain';
import { markManualPending } from '../model/manual-grade';
import * as oplog from '../model/oplog';
import {
    PracticeIntegrityContextError,
    practiceIntegrityService,
    trustedPracticeContextReference,
    type PracticeContainerKind,
    type PracticeScopeKind,
    type TrustedPracticeContextReference,
} from '../model/practice-integrity';
import {
    canApplyInheritedPracticeEnforcement,
    inheritedPracticeEnforcementIsActive,
    type InheritedPracticeEnforcement,
} from '../lib/practice-enforcement';
import { selectPracticeIssueTargets } from '../lib/practice-issue-targets';
import {
    assertPracticeContextAccess,
    canManagePracticeContainer,
    canPreviewPracticeIntegrity,
    issuePracticeContext,
    loadPracticeContainer,
    preparePracticeIssue,
    resolveInheritedPracticeEnforcement,
} from '../model/practice-integrity-access';
import problem from '../model/problem';
import {
    canEditProblemReferenceSolution,
    canRunProblemSelfCheck,
    canViewProblemData,
    canViewProblemSelfCheck,
    type ProblemAclUser,
} from '../model/problem-access';
import {
    canToggleProblemSchoolBank,
    getProblemSchoolBank,
    listSchoolBankDocIds,
} from '../model/problem-school-bank';
import { hasProblemPublishedPublicMindmapNode } from '../lib/teach-fields';
import {
    classifyLegacyProgrammingTags,
    type DraftTrainingChange,
    listKnowledgeMapsForProblemSelection,
    listKnowledgeMindmapOptions,
    listManagedMindmapOptions,
    listManagedProblemTrainingPlacements,
    listManagedTrainingOptions,
    materializeKnowledgeMindmapTags,
    partitionKnowledgeNodeIdsForActor,
    prepareManagedProblemPublication,
    previewProgrammingTagNormalization,
} from '../model/managed-problem-authoring';
import {
    canManagePidNamespaces,
    canReviewPidNamespaceProblems,
    createCustomPidNamespace,
    DEFAULT_PID_NAMESPACE_ID,
    deleteCustomPidNamespace,
    listCreatablePidNamespaces,
    listManageablePidNamespaces,
    listPidNamespaces,
    managedPidNamespaceIds,
    setPidNamespaceMember,
    updatePidNamespaceConfig,
} from '../model/problem-pid-namespace';
import { structuredProblemConfigForEditor, structuredProblemUsesTestdata } from '../model/problem-lifecycle';
import record from '../model/record';
import * as training from '../model/training';
import * as setting from '../model/setting';
import solution from '../model/solution';
import storage from '../model/storage';
import system from '../model/system';
import token from '../model/token';
import user from '../model/user';
import { Handler, param, post, Query, query, route, Types } from '../service/server';
import { canBrowseAssignRestrictedContests, ContestDetailBaseHandler } from './contest';
import { getVisibleReferencedProblems } from './problem-reference';

export const parseCategory = (value: string) =>
    value
        .replace(/，/g, ',')
        .split(',')
        .map((e) => e.trim());
const logger = new Logger('problem-handler');

function examControlModel() {
    return require('../model/exam-control') as typeof import('../model/exam-control');
}

function localizedConfigValidation(field: string, detail: LocalizedErrorText) {
    return new ValidationError(field, null, detail);
}

function structuredCodeLanguageRange(ddoc: DomainDoc | null | undefined): Record<string, string> {
    const configured =
        typeof ddoc?.langs === 'string'
            ? ddoc.langs
                  .split(',')
                  .map((lang) => lang.trim())
                  .filter(Boolean)
            : [];
    const allowed = new Set(configured);
    return Object.fromEntries(
        Object.entries(setting.SETTINGS_BY_KEY.codeLang.range).filter(([lang]) => {
            const runtime = setting.langs[lang];
            if (!runtime || runtime.disabled || runtime.remote) return false;
            return allowed.size ? allowed.has(lang) : !runtime.hidden;
        }),
    );
}

function assertStructuredCodeLanguageAllowed(problemKind: string, configInput: unknown, ddoc: DomainDoc | null | undefined): void {
    if (problemKind !== PROGRAM_FILL_KIND && problemKind !== FUNCTION_KIND) return;
    if (!configInput || typeof configInput !== 'object' || Array.isArray(configInput)) throw new ValidationError('structuredConfig');
    const main = (configInput as Record<string, unknown>).main;
    if (!main || typeof main !== 'object' || Array.isArray(main)) throw new ValidationError('structuredConfig');
    const mode = (main as Record<string, unknown>).mode;
    if (problemKind === PROGRAM_FILL_KIND && mode === 'text') return;
    const lang = (main as Record<string, unknown>).lang;
    if (typeof lang !== 'string' || !Object.hasOwn(structuredCodeLanguageRange(ddoc), lang)) {
        throw new ValidationError('lang', null, localizedErrorText`请选择当前域允许的评测语言`);
    }
}

function pidNamespaceClientOption(namespace: Awaited<ReturnType<typeof listPidNamespaces>>[number]) {
    return {
        namespaceId: namespace.namespaceId,
        kind: namespace.kind,
        name: namespace.name,
        enabled: namespace.enabled,
        sourceTemplates: namespace.sourceTemplates,
        pidPattern: namespace.pidPattern,
        prefix: namespace.prefix,
        start: namespace.start,
        counter: namespace.counter,
        allocated: namespace.allocated,
    };
}

function extractManagedAuthorUids(pdoc: ProblemDoc, rows: any[], stage: string): number[] {
    const malformed = rows.find((row: any) => row?.role === 'author' && (!Number.isSafeInteger(row.uid) || row.uid <= 0));
    if (malformed) throw new TypeError(`managed problem ${pdoc.domainId}/${pdoc.docId} has a malformed author permit`);
    const authorUids = [...new Set<number>(rows.filter((row: any) => row?.role === 'author').map((row: any) => row.uid))].sort((a, b) => a - b);
    if (!authorUids.length) {
        logger.error(
            'Managed problem author unavailable domainId=%s docId=%d owner=%d authorUids=%o stage=%s',
            pdoc.domainId,
            pdoc.docId,
            pdoc.owner,
            authorUids,
            stage,
        );
    }
    return authorUids;
}

async function problemAuthorUsers(pdoc: ProblemDoc, owner?: User, stage = 'detail-author-resolution'): Promise<User[]> {
    if (pdoc.authoringMode !== 'managed') return owner ? [owner] : [];
    const permits = (global.Hydro?.model as any)?.permits;
    if (typeof permits?.listForProblem !== 'function') throw new TypeError('permits.listForProblem is unavailable');
    const rows = await permits.listForProblem(pdoc.domainId, pdoc.docId);
    const authorUids = extractManagedAuthorUids(pdoc, rows, stage);
    if (!authorUids.length) return [];
    const authorDict = await user.getList(pdoc.domainId, authorUids);
    const missing = authorUids.filter((uid) => authorDict[uid]?._id !== uid);
    if (missing.length) {
        logger.error(
            'Managed problem author unavailable domainId=%s docId=%d owner=%d authorUids=%o stage=%s missingProfiles=%o',
            pdoc.domainId,
            pdoc.docId,
            pdoc.owner,
            authorUids,
            stage,
            missing,
        );
        return [];
    }
    return authorUids.map((uid) => authorDict[uid]);
}

async function problemAuthorUsersBatch(
    pdocs: ProblemDoc[],
    stage = 'review-queue-author-resolution',
    ownersByDocId?: Map<number, User>,
): Promise<User[][]> {
    if (!pdocs.length) return [];
    const managedDocs = pdocs.filter((pdoc) => pdoc.authoringMode === 'managed');
    if (!managedDocs.length) {
        return pdocs.map((pdoc) => {
            const owner = ownersByDocId?.get(pdoc.docId);
            return owner ? [owner] : [];
        });
    }

    const permits = (global.Hydro?.model as any)?.permits;
    const rowsByKey = new Map<string, any[]>();
    if (typeof permits?.listForProblems === 'function') {
        const pidsByDomain = new Map<string, number[]>();
        for (const pdoc of managedDocs) {
            const list = pidsByDomain.get(pdoc.domainId) || [];
            if (!list.includes(pdoc.docId)) list.push(pdoc.docId);
            pidsByDomain.set(pdoc.domainId, list);
        }
        const domainBatches = await Promise.all(
            [...pidsByDomain.entries()].map(async ([docDomainId, pids]) => {
                const rows = await permits.listForProblems(docDomainId, pids);
                if (!Array.isArray(rows)) throw new TypeError('permits.listForProblems returned a non-array result');
                return [docDomainId, rows] as const;
            }),
        );
        for (const [docDomainId, rows] of domainBatches) {
            for (const row of rows) {
                if (row?.role === 'author' && (!Number.isSafeInteger(row?.pid) || row.pid <= 0)) {
                    throw new TypeError(`managed problem permit in ${docDomainId} has a malformed pid`);
                }
                if (!Number.isSafeInteger(row?.pid)) continue;
                const key = `${docDomainId}:${row.pid}`;
                const bucket = rowsByKey.get(key);
                if (bucket) bucket.push(row);
                else rowsByKey.set(key, [row]);
            }
        }
    } else if (typeof permits?.listForProblem === 'function') {
        const uniquePairs = new Map<string, [string, number]>();
        for (const pdoc of managedDocs) {
            const key = `${pdoc.domainId}:${pdoc.docId}`;
            if (!uniquePairs.has(key)) uniquePairs.set(key, [pdoc.domainId, pdoc.docId]);
        }
        await Promise.all(
            [...uniquePairs.entries()].map(async ([key, [docDomainId, docId]]) => {
                rowsByKey.set(key, await permits.listForProblem(docDomainId, docId));
            }),
        );
    } else {
        throw new TypeError('permits.listForProblems is unavailable');
    }

    const authorUidsByIndex: Array<number[] | null> = pdocs.map((pdoc) => {
        if (pdoc.authoringMode !== 'managed') return null;
        const rows = rowsByKey.get(`${pdoc.domainId}:${pdoc.docId}`) || [];
        return extractManagedAuthorUids(pdoc, rows, stage);
    });

    const uidsByDomain = new Map<string, Set<number>>();
    pdocs.forEach((pdoc, index) => {
        const authorUids = authorUidsByIndex[index];
        if (!authorUids?.length) return;
        let set = uidsByDomain.get(pdoc.domainId);
        if (!set) {
            set = new Set<number>();
            uidsByDomain.set(pdoc.domainId, set);
        }
        for (const uid of authorUids) set.add(uid);
    });

    const authorDictByDomain = new Map<string, Record<number, User>>();
    await Promise.all(
        [...uidsByDomain.entries()].map(async ([docDomainId, uidSet]) => {
            const uniqueAuthorUids = [...uidSet].sort((a, b) => a - b);
            authorDictByDomain.set(docDomainId, await user.getList(docDomainId, uniqueAuthorUids));
        }),
    );

    return pdocs.map((pdoc, index) => {
        const authorUids = authorUidsByIndex[index];
        if (authorUids === null) {
            const owner = ownersByDocId?.get(pdoc.docId);
            return owner ? [owner] : [];
        }
        if (!authorUids.length) return [];
        const authorDict = authorDictByDomain.get(pdoc.domainId) || {};
        const missing = authorUids.filter((uid) => authorDict[uid]?._id !== uid);
        if (missing.length) {
            logger.error(
                'Managed problem author unavailable domainId=%s docId=%d owner=%d authorUids=%o stage=%s missingProfiles=%o',
                pdoc.domainId,
                pdoc.docId,
                pdoc.owner,
                authorUids,
                stage,
                missing,
            );
            return [];
        }
        return authorUids.map((uid) => authorDict[uid]);
    });
}

async function problemDataContributorUsers(pdoc: ProblemDoc): Promise<User[]> {
    const permits = (global.Hydro?.model as any)?.permits;
    if (typeof permits?.listCompletedDataContributorUids !== 'function') {
        throw new TypeError('permits.listCompletedDataContributorUids is unavailable');
    }
    const uids = await permits.listCompletedDataContributorUids(pdoc.domainId, pdoc.docId);
    if (!uids.length) return [];
    const udict = await user.getList(pdoc.domainId, uids);
    const missing = uids.filter((uid: number) => udict[uid]?._id !== uid);
    if (missing.length) {
        logger.warn('Problem data contributor profiles missing domain=%s pid=%d uids=%o', pdoc.domainId, pdoc.docId, missing);
    }
    return uids.flatMap((uid: number) => (udict[uid]?._id === uid ? [udict[uid]] : []));
}

async function pendingProblemContributionReviewFacts(domainId: string, pids: number[]) {
    const uniquePids = [...new Set(pids)];
    const rowsByDocId: Record<string, Array<{ uid: number; scope: 'data' | 'tag' }>> = {};
    const fingerprintByDocId: Record<string, string> = {};
    if (!uniquePids.length) return { rowsByDocId, fingerprintByDocId, udict: {} as Record<string, User> };
    const permits = (global.Hydro?.model as any)?.permits;
    if (typeof permits?.listPendingContributionsForProblems !== 'function') {
        throw new TypeError('permits.listPendingContributionsForProblems is unavailable');
    }
    const rows = await permits.listPendingContributionsForProblems(domainId, uniquePids);
    if (!Array.isArray(rows)) throw new TypeError('pending contribution service returned a non-array result');
    for (const row of rows) {
        if (
            !uniquePids.includes(row?.pid) ||
            !Number.isSafeInteger(row?.uid) ||
            row.uid <= 0 ||
            !['data', 'tag'].includes(row.scope) ||
            row.active !== true ||
            row.status !== 'pending'
        ) {
            throw new TypeError('pending contribution service returned malformed facts');
        }
        (rowsByDocId[row.pid] ||= []).push({ uid: row.uid, scope: row.scope });
    }
    for (const pid of uniquePids) {
        const problemRows = rows.filter((row: any) => row.pid === pid);
        if (problemRows.length) fingerprintByDocId[pid] = problem.pendingProblemContributionFingerprint(problemRows);
    }
    const uids = [...new Set<number>(rows.map((row: any) => row.uid))];
    const udict = uids.length ? await user.getList(domainId, uids) : {};
    return { rowsByDocId, fingerprintByDocId, udict };
}

const BASIC_OBJECTIVE_TEMPLATES: Record<BasicObjectiveKind, string> = {
    [BASIC_OBJECTIVE_KIND.single]: 'problem_edit_single.html',
    [BASIC_OBJECTIVE_KIND.multi]: 'problem_edit_multi.html',
    [BASIC_OBJECTIVE_KIND.trueFalse]: 'problem_edit_true_false.html',
    [BASIC_OBJECTIVE_KIND.blank]: 'problem_edit_blank.html',
};
const SUBJECTIVE_KIND = PROBLEM_KIND_TO_SLUG.subjective;
const PROGRAM_FILL_KIND = 'program_fill' as const;
const FUNCTION_KIND = 'function' as const;
type DedicatedStructuredEditorKind = BasicObjectiveKind | typeof SUBJECTIVE_KIND | typeof PROGRAM_FILL_KIND | typeof FUNCTION_KIND;

function isDedicatedStructuredEditorKind(kind: ReturnType<typeof effectiveProblemKind>): kind is DedicatedStructuredEditorKind {
    return isBasicObjectiveKind(kind) || [SUBJECTIVE_KIND, PROGRAM_FILL_KIND, FUNCTION_KIND].includes(kind as any);
}

async function maskProblemKnowledgeNodesForActor(
    pdoc: ProblemDoc,
    actor: Parameters<typeof partitionKnowledgeNodeIdsForActor>[2],
): Promise<{
    responsePdoc: ProblemDoc;
    preservedPrivateNodeIds: string[];
}> {
    const storedIds = resolveProblemKnowledgeNodeIds(pdoc, `problem ${pdoc.domainId}/${pdoc.docId}`);
    if (!storedIds.length || !pdoc.knowledgeMapId) {
        return { responsePdoc: { ...pdoc }, preservedPrivateNodeIds: [] };
    }
    const partitioned = await partitionKnowledgeNodeIdsForActor(pdoc.knowledgeMapId, storedIds, actor);
    if (!partitioned?.preservedPrivateNodeIds?.length) {
        return { responsePdoc: { ...pdoc }, preservedPrivateNodeIds: [] };
    }
    const preservedSet = new Set(partitioned.preservedPrivateNodeIds);
    const filterIds = <T extends ObjectId | string>(ids: readonly T[] | undefined): T[] | undefined =>
        Array.isArray(ids) ? ids.filter((id) => !preservedSet.has(String(id))) : undefined;
    const responsePdoc: ProblemDoc = {
        ...pdoc,
        ...(Array.isArray(pdoc.knowledgeNodeIds) ? { knowledgeNodeIds: filterIds(pdoc.knowledgeNodeIds) } : {}),
        ...(pdoc.managedAuthoring
            ? {
                  managedAuthoring: {
                      ...pdoc.managedAuthoring,
                      selectedMindmapNodeIds: filterIds(pdoc.managedAuthoring.selectedMindmapNodeIds) ?? [],
                  },
              }
            : {}),
    };
    return { responsePdoc, preservedPrivateNodeIds: partitioned.preservedPrivateNodeIds };
}

async function programmingTagEditorState(
    pdoc: ProblemDoc,
    maps: Awaited<ReturnType<typeof listKnowledgeMapsForProblemSelection>>,
    mindmapOptions: Awaited<ReturnType<typeof listKnowledgeMindmapOptions>>,
    hasPreservedPrivateNodes = false,
) {
    const knowledgeMapId = pdoc.knowledgeMapId ? String(pdoc.knowledgeMapId) : '';
    const classification = classifyLegacyProgrammingTags(pdoc.tag || [], mindmapOptions, await listManagedSourceTemplates(pdoc.domainId));
    const knowledgeMapTitle = maps.find((map) => map.id === knowledgeMapId)?.title || '';
    const selectedNodeIds = resolveProblemKnowledgeNodeIds(pdoc, `problem ${pdoc.domainId}/${pdoc.docId}`);
    if (pdoc.authoringMode === 'managed') {
        return {
            mode: 'managed' as const,
            knowledgeMapId,
            knowledgeMapTitle,
            sourceTags: classification.sourceTags,
            selectedNodeIds,
        };
    }
    if (selectedNodeIds.length || hasPreservedPrivateNodes) {
        return {
            mode: 'converted' as const,
            knowledgeMapId,
            knowledgeMapTitle,
            sourceTags: classification.sourceTags,
            selectedNodeIds,
        };
    }
    return {
        mode: 'unconverted' as const,
        knowledgeMapId,
        knowledgeMapTitle,
        ...classification,
        selectedNodeIds: classification.suggestedNodeIds,
    };
}

async function programmingTagPreviewResponse(
    preview: Awaited<ReturnType<typeof previewProgrammingTagNormalization>>,
    _actor: Parameters<typeof partitionKnowledgeNodeIdsForActor>[2],
) {
    const selectedNodeIds = preview.selectedNodeIds.map(String);
    const knowledgeMapIds = (preview.knowledgeMapIds || (preview.knowledgeMapId ? [preview.knowledgeMapId] : [])).map(String);
    return {
        ...preview,
        ...(preview.mindmapPathVersion !== undefined ? { mindmapPathVersion: preview.mindmapPathVersion } : {}),
        knowledgeMapId: preview.knowledgeMapId ? String(preview.knowledgeMapId) : '',
        knowledgeMapIds,
        selectedNodeIds,
    };
}

async function managedProblemReviewPreview(pdoc: ProblemDoc, actor?: Parameters<typeof prepareManagedProblemPublication>[2]) {
    const revision = pdoc.structureRevision;
    if (pdoc.managedAuthoring?.metadataStatus !== 'draft') {
        return {
            state: 'confirmed' as const,
            structureRevision: revision,
            tags: [...(pdoc.tag || [])],
            selectedMindmapNodeIds: (pdoc.managedAuthoring?.selectedMindmapNodeIds || []).map(String),
        };
    }
    try {
        const prepared = await prepareManagedProblemPublication(pdoc.domainId, pdoc, actor);
        return {
            state: 'ready' as const,
            structureRevision: revision,
            tags: prepared.tags,
            selectedMindmapNodeIds: prepared.selectedMindmapNodeIds.map(String),
        };
    } catch (error) {
        logger.warn(
            'Managed review preview rejected domain=%s pid=%d publicPid=%s revision=%s stage=review-preview result=invalid error=%o',
            pdoc.domainId,
            pdoc.docId,
            pdoc.pid,
            revision ?? '-',
            error,
        );
        return {
            state: 'invalid' as const,
            structureRevision: revision,
            tags: [] as string[],
            selectedMindmapNodeIds: [] as string[],
            message: error instanceof Error && error.message ? error.message : '来源、知识节点或待挂训练预检失败',
        };
    }
}

function logProgrammingTagNormalizationRejected(
    pdoc: ProblemDoc,
    actor: number,
    stage: 'preview' | 'confirm',
    selectedNodeIds: unknown,
    error: unknown,
) {
    const tags = Array.isArray(pdoc.tag) ? pdoc.tag : [];
    const sourceTemplate = pdoc.sourceMeta?.template || '-';
    const selectedNodeCount = Array.isArray(selectedNodeIds) ? selectedNodeIds.length : 0;
    logger.warn(
        'Programming tag normalization rejected domain=%s pid=%s docId=%d actor=%d stage=%s result=rejected oldTagCount=%d sourceTemplate=%s selectedNodeCount=%d addedTagCount=0 removedTagCount=0 revision=%s error=%o',
        pdoc.domainId,
        pdoc.pid || `P${pdoc.docId}`,
        pdoc.docId,
        actor,
        stage,
        tags.length,
        sourceTemplate,
        selectedNodeCount,
        pdoc.structureRevision ?? '-',
        error,
    );
}

function structuredEditorTemplate(kind: DedicatedStructuredEditorKind): string {
    if (kind === SUBJECTIVE_KIND) return 'problem_edit_subjective.html';
    if (kind === PROGRAM_FILL_KIND) return 'problem_edit_program_fill.html';
    if (kind === FUNCTION_KIND) return 'problem_edit_function.html';
    return BASIC_OBJECTIVE_TEMPLATES[kind];
}

function defaultBasicObjectiveConfig(kind: BasicObjectiveKind): Record<string, unknown> {
    if (kind === BASIC_OBJECTIVE_KIND.single) return { main: { options: ['', ''], answerIndex: 0 } };
    if (kind === BASIC_OBJECTIVE_KIND.multi) {
        return { main: { options: ['', ''], answerIndexes: [0], partialCreditPercent: 0 } };
    }
    if (kind === BASIC_OBJECTIVE_KIND.trueFalse) return { main: { answer: true } };
    return { main: { answer: '' } };
}

function defaultDedicatedConfig(kind: DedicatedStructuredEditorKind): Record<string, unknown> {
    if (kind === SUBJECTIVE_KIND) return { main: { gradingInstructions: '' } };
    if (kind === PROGRAM_FILL_KIND) return { main: { mode: 'text', lang: '', source: '', regions: [] } };
    if (kind === FUNCTION_KIND) return { main: { mode: 'function', lang: '' } };
    return defaultBasicObjectiveConfig(kind);
}

function allowsStructuredTestdata(pdoc: ProblemDoc): boolean {
    if (pdoc.problemKind === undefined || pdoc.problemKind === 'programming') return true;
    const kind = effectiveProblemKind(pdoc);
    return structuredProblemUsesTestdata(kind, parseProblemConfigObject(pdoc));
}

function parseStructuredConfigInput(raw: string): unknown {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw localizeErrorParameter(
            new ValidationError('structuredConfig', null, error.message),
            2,
            'The structured problem configuration could not be parsed: {0}',
            error.message,
        );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ValidationError('structuredConfig', null, localizedErrorText`config must be an object`);
    }
    return parsed;
}

function createRequestUsesCodeEvaluationDraft(kind: DedicatedStructuredEditorKind, config: unknown): boolean {
    if (kind === FUNCTION_KIND) return true;
    if (kind !== PROGRAM_FILL_KIND || !config || typeof config !== 'object' || Array.isArray(config)) return false;
    const main = (config as Record<string, unknown>).main;
    return !!main && typeof main === 'object' && !Array.isArray(main) && (main as Record<string, unknown>).mode === 'compile';
}

function exactProblemFilter(id: string | number): Filter<ProblemDoc> {
    return Number.isSafeInteger(+id) ? { docId: +id } : { pid: id as string };
}

function buildProblemTextFilter(q: string, includeTag = true): Filter<ProblemDoc> {
    const escaped = escapeRegExp(q.toLowerCase());
    const $regex = new RegExp(q.length >= 2 ? escaped : `^${escaped}`, 'i');
    const alternatives: Filter<ProblemDoc>[] = [{ pid: { $regex } }, { title: { $regex } }];
    if (includeTag) alternatives.push({ tag: q });
    if (Number.isSafeInteger(+q)) alternatives.unshift({ docId: +q });
    else if (/^P\d+$/i.test(q) && Number.isSafeInteger(+q.substring(1))) {
        alternatives.unshift({ docId: +q.substring(1) });
    }
    return { $or: alternatives };
}

async function auditManagedWriteDenied(handler: Handler, pdoc: ProblemDoc, operation: string, capability: string, fields: string[] = []) {
    if (pdoc.authoringMode !== 'managed') return;
    logger.warn(
        'Managed write rejected domain=%s pid=%d actor=%d operation=%s capability=%s fields=%o result=denied',
        pdoc.domainId,
        pdoc.docId,
        handler.user._id,
        operation,
        capability,
        fields,
    );
    await oplog.log(handler, 'problem.managed.write.denied', {
        pid: pdoc.docId,
        action: operation,
        capability,
        fields,
        result: 'denied',
    });
}

async function assertProblemWriteCapability(handler: Handler, pdoc: ProblemDoc, allowed: boolean, operation: string, capability: string) {
    if (allowed) return;
    await auditManagedWriteDenied(handler, pdoc, operation, capability);
    throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
}

const MANAGED_FILE_WRITE_FIELDS: Record<string, string[]> = {
    prepare_data_write: ['operation', 'writeOperation'],
    upload_file: ['operation', 'filename', 'type', 'activeContainerConfirmation'],
    rename_files: ['operation', 'files', 'newNames', 'type', 'activeContainerConfirmation'],
    delete_files: ['operation', 'files', 'type', 'activeContainerConfirmation'],
    generate_testdata: ['operation', 'std', 'gen', 'activeContainerConfirmation'],
};

async function assertManagedFileWriteBody(handler: Handler, pdoc: ProblemDoc) {
    if (pdoc.authoringMode !== 'managed') return;
    const body = handler.request.body || {};
    const operation = String((handler.args as any).operation || body.operation || '');
    const allowed = MANAGED_FILE_WRITE_FIELDS[operation];
    if (!allowed) return;
    const unknownFields = Object.keys(body).filter((field) => !allowed.includes(field));
    if (!unknownFields.length) return;
    throw new ValidationError('fields', null, localizedErrorText`托管题文件操作不接受字段：${unknownFields.join(', ')}`);
}

function validateProblemBulkDownloadFiles(
    handler: Handler,
    pdoc: ProblemDoc,
    type: 'testdata' | 'additional_file',
    files: Set<unknown>,
): { names: string[]; metadata: Array<{ name: string; size?: number }> } {
    const requested = Array.from(files);
    const invalidTypeCount = requested.filter((file) => typeof file !== 'string').length;
    if (invalidTypeCount) {
        logger.warn(
            'Bulk problem download rejected domain=%s pid=%d actor=%d type=%s count=%d invalidTypeCount=%d result=invalid-files-shape',
            pdoc.domainId,
            pdoc.docId,
            handler.user._id,
            type,
            requested.length,
            invalidTypeCount,
        );
        throw new ValidationError('files', null, localizedErrorText`文件列表必须是字符串数组`);
    }

    const names = requested as string[];
    const metadata = (pdoc[type === 'testdata' ? 'data' : 'additional_file'] || []) as Array<{ name: string; size?: number }>;
    const available = new Set(metadata.map((file) => file.name));
    const missingCount = names.filter((name) => !available.has(name)).length;
    if (missingCount) {
        logger.warn(
            'Bulk problem download rejected domain=%s pid=%d actor=%d type=%s count=%d missingCount=%d result=missing-files',
            pdoc.domainId,
            pdoc.docId,
            handler.user._id,
            type,
            names.length,
            missingCount,
        );
        throw new ValidationError('files', null, localizedErrorText`请求的文件不存在（${missingCount} 个）`);
    }
    return { names, metadata };
}

function handlerTranslator(handler: Handler): (message: string) => string {
    return typeof handler.translate === 'function' ? (message: string) => handler.translate(message) : (message: string) => message;
}

function canViewDataForProblem(udoc: User, pdoc: ProblemDoc): boolean {
    if (typeof problem.canViewProblemData === 'function') return problem.canViewProblemData(udoc, pdoc);
    if (typeof canViewProblemData === 'function') {
        return problem.canEditProblemData(udoc, pdoc) || canViewProblemData(udoc, pdoc);
    }
    return problem.canEditProblemData(udoc, pdoc);
}

async function getViewDataAuthorizedForProblem(
    domainId: string,
    pid: string | number,
    udoc: User,
    projection?: any,
    rawConfig?: boolean,
): Promise<ProblemDoc | null> {
    if (typeof problem.getViewDataAuthorized === 'function') {
        return projection === undefined && rawConfig === undefined
            ? problem.getViewDataAuthorized(domainId, pid, udoc)
            : problem.getViewDataAuthorized(domainId, pid, udoc, projection, rawConfig);
    }
    return projection === undefined && rawConfig === undefined
        ? problem.getCapabilityAuthorized(domainId, pid, udoc, 'data')
        : problem.getCapabilityAuthorized(domainId, pid, udoc, 'data', projection, rawConfig);
}

function problemAuthoringCapabilities(udoc: User, pdoc: ProblemDoc) {
    const canEditContent = problem.canEditProblemContent(udoc, pdoc);
    const canEditData = problem.canEditProblemData(udoc, pdoc);
    const canViewData = canViewDataForProblem(udoc, pdoc);
    const canEditTags = problem.canEditProblemTags(udoc, pdoc);
    const canEditDraftMetadata = problem.canEditProblemMetadata(udoc, pdoc);
    const canEditReferenceSolution =
        typeof problem.canEditProblemReferenceSolution === 'function'
            ? problem.canEditProblemReferenceSolution(udoc, pdoc)
            : typeof canEditProblemReferenceSolution === 'function'
              ? canEditProblemReferenceSolution(udoc, pdoc)
              : false;
    return {
        managed: pdoc.authoringMode === 'managed',
        canViewData,
        canEditContent,
        canEditStatement: canEditContent,
        canEditData,
        canEditReference: canEditReferenceSolution,
        canEditTags,
        canEditMetadataTags: canEditTags || canEditDraftMetadata,
        canEditDraftMetadata,
        canEditFormalTitle: problem.canEditManagedFormalTitle(udoc, pdoc),
        canSubmitProblem: problem.canSubmitProblem(udoc, pdoc),
        canManageCollaborators: problem.canManageProblemCollaborators(udoc, pdoc),
        canManageContributions: problem.canManageProblemContributions(udoc, pdoc),
        canManageMaintainers: problem.canManageProblemMaintainers(udoc, pdoc),
        canPublish: problem.canPublishProblem(udoc, pdoc),
        canArchive: problem.canArchiveProblem(udoc, pdoc),
        canDelete: problem.canDeleteProblem(udoc, pdoc),
        canClone: problem.canCloneProblem(udoc, pdoc),
        canViewSelfCheck:
            typeof problem.canViewProblemSelfCheck === 'function'
                ? problem.canViewProblemSelfCheck(udoc, pdoc)
                : typeof canViewProblemSelfCheck === 'function'
                  ? canViewProblemSelfCheck(udoc, pdoc)
                  : false,
        canEditReferenceSolution,
        canRunSelfCheck:
            typeof problem.canRunProblemSelfCheck === 'function'
                ? problem.canRunProblemSelfCheck(udoc, pdoc)
                : typeof canRunProblemSelfCheck === 'function'
                  ? canRunProblemSelfCheck(udoc, pdoc)
                  : false,
    };
}

function isManagedPublicationCandidate(pdoc: ProblemDoc) {
    if (pdoc.authoringMode !== 'managed' || pdoc.hidden !== true) return false;
    return pdoc.managedAuthoring?.metadataStatus === 'draft' || pdoc.managedAuthoring?.metadataStatus === 'confirmed';
}

function hasManagedPublicationRevision(pdoc: ProblemDoc) {
    return Number.isSafeInteger(pdoc.structureRevision) && pdoc.structureRevision! >= 1;
}

function assertManagedPublicationRevision(pdoc: ProblemDoc) {
    if (!hasManagedPublicationRevision(pdoc)) {
        throw new Error(`Managed publication candidate ${pdoc.domainId}/${pdoc.docId} is missing an exact structure revision`);
    }
}

function isStaleKnowledgeMapError(error: unknown): boolean {
    if (error instanceof ManagedProblemMetadataConflictError) return true;
    return error instanceof Error && (error.name === 'MindmapConflictError' || error.name === 'ManagedProblemMetadataConflictError');
}

async function publishConfirmedManagedUnhide(handler: Handler, pdoc: ProblemDoc) {
    if (pdoc.authoringMode !== 'managed' || pdoc.hidden !== true || pdoc.managedAuthoring?.metadataStatus !== 'confirmed') {
        throw new ValidationError('hidden', null, localizedErrorText`托管草稿必须从统一题库审核入口发布`);
    }
    assertManagedPublicationRevision(pdoc);
    await assertProblemWriteCapability(handler, pdoc, problem.canPublishProblem(handler.user, pdoc), 'publish', 'publish');
    const result = await problem.publishManagedProgrammingProblem({
        domainId: pdoc.domainId,
        docId: pdoc.docId,
        formalTitle: String(pdoc.title || '').trim(),
        difficulty: Number.isSafeInteger(pdoc.difficulty) ? Number(pdoc.difficulty) : 0,
        expectedStructureRevision: pdoc.structureRevision!,
        actor: handler.user._id,
        user: handler.user,
        finalHidden: false,
    });
    if (result.state === 'committed_with_error') {
        throw new ValidationError('hidden', null, localizedErrorText`题目已经公开，但发布收尾未完成。请刷新题目后处理，不要重复取消隐藏。`);
    }
    return result.pdoc;
}

export function resolveManagedReviewReturnTo(handler: Pick<Handler, 'url'>, domainId: string, returnTo?: string): string {
    const fallback = handler.url('problem_review');
    if (typeof returnTo !== 'string') return fallback;
    const trimmed = returnTo.trim();
    if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) return fallback;
    for (let i = 0; i < trimmed.length; i += 1) {
        const code = trimmed.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return fallback;
    }
    try {
        const parsed = new URL(trimmed, 'http://local.invalid');
        if (parsed.origin !== 'http://local.invalid') return fallback;
        const expectedPathname = new URL(fallback, 'http://local.invalid').pathname;
        const domainPrefix = `/d/${encodeURIComponent(domainId)}`;
        const allowedPathnames = new Set([expectedPathname]);
        if (!expectedPathname.startsWith(`${domainPrefix}/`)) {
            allowedPathnames.add(`${domainPrefix}${expectedPathname}`);
        }
        if (!allowedPathnames.has(parsed.pathname)) return fallback;
        return `${parsed.pathname}${parsed.search}`;
    } catch {
        return fallback;
    }
}

async function requireStableCapabilityProblem(
    udoc: User,
    pdoc: ProblemDoc,
    capability: 'content' | 'data' | 'tag' | 'metadata' | 'collaborators' | 'contributions',
    projection: any = problem.PROJECTION_PUBLIC,
    rawConfig = false,
): Promise<ProblemDoc> {
    const stable = await problem.getCapabilityAuthorized(pdoc.domainId, pdoc.docId, udoc, capability, projection, rawConfig);
    if (!stable) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
    return stable;
}

async function requireStableViewDataProblem(
    udoc: User,
    pdoc: ProblemDoc,
    projection: any = problem.PROJECTION_PUBLIC,
    rawConfig = false,
): Promise<ProblemDoc> {
    const stable = await getViewDataAuthorizedForProblem(pdoc.domainId, pdoc.docId, udoc, projection, rawConfig);
    if (!stable) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
    return stable;
}

async function requireStableSelfCheckProblem(udoc: User, pdoc: ProblemDoc): Promise<ProblemDoc> {
    const stable = await problem.getSelfCheckAuthorized(
        pdoc.domainId,
        pdoc.docId,
        udoc,
        [...problem.PROJECTION_MANAGED_EDITOR, 'referenceSolution', 'authorSelfCheck'],
        true,
    );
    if (!stable) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
    return stable;
}

const PROBLEM_TAG_WORKSPACE_PROJECTION = [
    '_id',
    'domainId',
    'docType',
    'docId',
    'pid',
    'owner',
    'title',
    'difficulty',
    'tag',
    'hidden',
    'content',
    'html',
    'problemKind',
    'codeEvaluationStatus',
    'structureRevision',
    'archivedAt',
    'authoringMode',
    'sourceMeta',
    'knowledgeMapId',
    'knowledgeNodeIds',
    'managedAuthoring.metadataStatus',
    'managedAuthoring.workingTitle',
    'managedAuthoring.selectedMindmapNodeIds',
] as any;

function problemWorkspaceProjection(
    capability: 'content' | 'data' | 'tag' | 'metadata' | 'collaborators' | 'contributions',
    canEditTags: boolean,
) {
    if (capability === 'content') return problem.PROJECTION_MANAGED_EDITOR;
    if (capability === 'data') {
        return canEditTags
            ? ([
                  ...problem.PROJECTION_PUBLIC,
                  'sourceMeta',
                  'knowledgeNodeIds',
                  'managedAuthoring.metadataStatus',
                  'managedAuthoring.workingTitle',
                  'managedAuthoring.selectedMindmapNodeIds',
              ] as any)
            : problem.PROJECTION_PUBLIC;
    }
    return PROBLEM_TAG_WORKSPACE_PROJECTION;
}

const DATA_WRITE_CONFIRMATION_SESSION_KEY = 'problemDataWriteConfirmations';
const DATA_WRITE_CONFIRMATION_OPERATIONS: ProblemDataWriteOperation[] = ['files-upload', 'files-rename', 'files-delete', 'generate-testdata-request'];

function confirmationStore(handler: Handler): Record<string, ProblemDataWriteConfirmation> {
    const session = handler.session as any;
    const stored = session?.[DATA_WRITE_CONFIRMATION_SESSION_KEY];
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
}

async function resolveDataWriteConfirmation(
    handler: Handler,
    pdoc: ProblemDoc,
    operation: ProblemDataWriteOperation,
    requestId?: string,
): Promise<ProblemDataWriteConfirmation | undefined> {
    if (!requestId) return undefined;
    const confirmation: ProblemDataWriteConfirmation | undefined = operation === 'statement-edit'
        ? (await token.consume(requestId, token.TYPE_PROBLEM_STATEMENT_CONFIRMATION, {
              sessionId: handler.session._id,
              uid: handler.user._id,
              'confirmation.domainId': pdoc.domainId,
              'confirmation.pid': pdoc.docId,
          }))?.confirmation
        : confirmationStore(handler)[requestId];
    const now = Date.now();
    if (
        !confirmation ||
        confirmation.requestId !== requestId ||
        confirmation.domainId !== pdoc.domainId ||
        confirmation.pid !== pdoc.docId ||
        confirmation.actor !== handler.user._id ||
        confirmation.operation !== operation ||
        !Number.isSafeInteger(confirmation.issuedAt) ||
        confirmation.issuedAt > now ||
        now - confirmation.issuedAt > problem.PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS
    ) {
        logger.warn(
            'Active-container confirmation rejected domain=%s pid=%d actor=%d operation=%s confirmationRequestId=%s result=invalid-or-expired',
            pdoc.domainId,
            pdoc.docId,
            handler.user._id,
            operation,
            requestId,
        );
        if (operation === 'statement-edit') {
            throw new ValidationError('activeContainerConfirmation', null, localizedErrorText`赛中题面修改确认已失效，请重新操作并确认`);
        }
        throw new ValidationError('activeContainerConfirmation', null, localizedErrorText`赛中数据修改确认已失效，请重新操作并确认`);
    }
    if (operation === 'statement-edit') {
        logger.info(
            'Active-container statement confirmation consumed domain=%s pid=%d actor=%d confirmationRequestId=%s result=consumed',
            pdoc.domainId,
            pdoc.docId,
            handler.user._id,
            requestId,
        );
    }
    return confirmation;
}

async function dataWriteGuardState(
    handler: Handler,
    pdoc: ProblemDoc,
    scope: 'data' | 'statement' = 'data',
    operation?: ProblemDataWriteOperation,
) {
    const canOverride = problem.isProblemBankAdmin(handler.user);
    const guarded = scope === 'statement' || canOverride || !problem.canEditProblemContent(handler.user, pdoc);
    const facts = guarded ? problem.activeDataWriteContainerFacts(await problem.listActiveDataWriteContainers(pdoc.domainId, pdoc.docId)) : [];
    const active = facts.map(({ id, title, rule, endAt }) => ({ id, title, rule, endAt }));
    if (!operation) return { active, canOverride };

    let confirmationRequestId: string | null = null;
    if (active.length && canOverride) {
        if (!handler.session) throw new TypeError('active-container confirmation requires an HTTP session');
        const issuedAt = Date.now();
        confirmationRequestId = `problem-data-confirm:${nanoid(20)}`;
        const confirmation: ProblemDataWriteConfirmation = {
            requestId: confirmationRequestId,
            domainId: pdoc.domainId,
            pid: pdoc.docId,
            actor: handler.user._id,
            operation,
            containerFingerprint: problem.activeDataWriteContainerFingerprint(pdoc.domainId, pdoc.docId, facts),
            issuedAt,
        };
        if (operation === 'statement-edit') {
            // Session snapshots can overwrite another tab's consumption when requests finish out of order.
            if (!handler.session._id) throw new TypeError('statement confirmation requires a persisted HTTP session');
            await token.add(
                token.TYPE_PROBLEM_STATEMENT_CONFIRMATION,
                problem.PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS / 1000,
                { uid: handler.user._id, sessionId: handler.session._id, confirmation },
                confirmationRequestId,
            );
        } else {
            const retained = Object.values(confirmationStore(handler))
                .filter(
                    (entry) =>
                        Number.isSafeInteger(entry?.issuedAt) &&
                        entry.issuedAt <= issuedAt &&
                        issuedAt - entry.issuedAt <= problem.PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS,
                )
                .sort((left, right) => right.issuedAt - left.issuedAt)
                .slice(0, 28);
            (handler.session as any)[DATA_WRITE_CONFIRMATION_SESSION_KEY] = {
                ...Object.fromEntries(retained.map((entry) => [entry.requestId, entry])),
                [confirmationRequestId]: confirmation,
            };
        }
    }
    logger.info(
        'Active-container %s challenge prepared domain=%s pid=%d actor=%d operation=%s confirmationRequestId=%s containers=%o result=%s',
        scope,
        pdoc.domainId,
        pdoc.docId,
        handler.user._id,
        operation,
        confirmationRequestId || '-',
        active.map((item) => item.id),
        !active.length ? 'not-required' : confirmationRequestId ? 'issued' : 'denied',
    );
    return { ok: true, active, canOverride, confirmationRequestId };
}

export interface QueryContext {
    query: Filter<ProblemDoc>;
    sort: string[];
    pcountRelation: string;
    parsed: ReturnType<typeof parser.parse>;
    category: string[];
    text: string;
    total: number;
    fail: boolean;
    hint: string;
}

export class ProblemMainHandler extends Handler {
    queryContext: QueryContext = {
        query: {},
        sort: [],
        pcountRelation: 'eq',
        parsed: null,
        category: [],
        text: '',
        total: 0,
        fail: false,
        hint: 'sort',
    };

    @param('page', Types.PositiveInt, true)
    @param('q', Types.Content, true)
    @param('limit', Types.PositiveInt, true)
    @param('pjax', Types.Boolean)
    @param('quick', Types.Boolean)
    @param('sort', Types.Range(['default', 'recent', 'title']), true)
    @param('kind', Types.Range([...PROBLEM_KIND_SLUGS]), true)
    @param('tag', Types.Content, true)
    @param('owner', Types.PositiveInt, true)
    @param('visibility', Types.Range(['all', 'hidden', 'published']), true)
    @param('lifecycle', Types.Range(['active', 'archived', 'all']), true)
    @param('managedReview', Types.Range(['all', 'pending']), true)
    @param('pidNamespaceId', Types.String, true)
    @param('contest', Types.ObjectId, true)
    @param('virtualOwnerUid', Types.String, true)
    async get(
        _domainId: string,
        page = 1,
        q = '',
        limit: number,
        pjax = false,
        quick = false,
        sortStrategy: 'default' | 'recent' | 'title' = 'default',
        kindSlug = '',
        tag = '',
        owner = 0,
        visibility: 'all' | 'hidden' | 'published' = 'all',
        lifecycle: 'active' | 'archived' | 'all' = 'active',
        managedReview: 'all' | 'pending' = 'all',
        pidNamespaceId = '',
        contestId: ObjectId = null,
        virtualOwnerUid = '',
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId, { includeManagedContainers: false, preserveLoadedManagedContainers: true });
        problem.assertProblemAclDomain(this.user, domainId);
        if (!problem.canBrowseProblemBank(this.user)) {
            if (quick || this.request.json) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
            this.response.redirect = this.url('training_main');
            return;
        }
        this.response.template = 'problem_main.html';
        if (!limit || limit > this.ctx.setting.get('pagination.problem') || page > 1) limit = this.ctx.setting.get('pagination.problem');
        const problemBankScope = problem.buildProblemBankScope(this.user);
        const isBankAdmin = problem.isProblemBankAdmin(this.user);
        const canReviewManaged = canReviewPidNamespaceProblems(this.user, domainId);
        const canManageNamespaces = canManagePidNamespaces(this.user, domainId);
        if (owner && !isBankAdmin) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        if (managedReview === 'pending' && !canReviewManaged) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        const canFilterContest =
            this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPerm(PERM.PERM_VIEW_CONTEST);
        if (contestId && !canFilterContest) throw new PermissionError(PERM.PERM_VIEW_CONTEST);
        let contestAccessFilter: Filter<any> | null = null;
        if (canFilterContest && ((!quick && !pjax) || contestId)) {
            if (contestViewerClass(this.user, 'acm') === 'teacher') {
                contestAccessFilter = {
                    ...teacherContestFilter(await loadTeacherContainerScope(domainId, this.user._id)),
                    rule: { $ne: 'homework' },
                };
            } else {
                const canBrowseAssignRestricted = canBrowseAssignRestrictedContests(this.user);
                const contestGroups = (await user.listGroup(domainId, canBrowseAssignRestricted ? undefined : this.user._id)).map(
                    (item) => item.name,
                );
                const participantScope = await contest.resolveContestListParticipantScope(
                    domainId,
                    this.user._id,
                    canBrowseAssignRestricted,
                    contest.parentSchoolIdsFromUser(this.user),
                );
                contestAccessFilter = {
                    ...contest.listAccessQuery(this.user._id, contestGroups, canBrowseAssignRestricted, participantScope),
                    rule: { $ne: 'homework' },
                };
            }
        }
        const selectedContest = contestId
            ? await contest
                  .getMulti(domainId, { ...contestAccessFilter!, docId: contestId })
                  .limit(1)
                  .next()
            : null;
        if (contestId && !selectedContest) throw new ContestNotFoundError(domainId, contestId);
        const parsedVirtualOwnerUid = parseVirtualAccountUid(virtualOwnerUid, 'virtualOwnerUid');
        let resolvedVirtualOwnerUid: number | null = null;
        if (parsedVirtualOwnerUid !== null) {
            const virtualTarget = await getVirtualAccountByUid(parsedVirtualOwnerUid);
            if (!virtualTarget) {
                throw new ValidationError('virtualOwnerUid', null, localizedErrorText`虚拟账号不存在`);
            }
            resolvedVirtualOwnerUid = virtualTarget.uid;
        }
        const filterParts: Filter<ProblemDoc>[] = [problemBankScope];
        if (selectedContest) filterParts.push({ docId: { $in: selectedContest.pids || [] } });
        if (pidNamespaceId) filterParts.push({ pidNamespaceId });
        if (resolvedVirtualOwnerUid !== null) filterParts.push({ owner: resolvedVirtualOwnerUid });
        if (kindSlug) {
            const problemKind = parseProblemKindSlug(kindSlug);
            filterParts.push(
                problemKind === 'programming' ? { $or: [{ problemKind: 'programming' }, { problemKind: { $exists: false } }] } : { problemKind },
            );
        }
        const normalizedTag = tag.trim();
        if (normalizedTag) filterParts.push({ tag: normalizedTag });
        if (owner) filterParts.push({ owner });
        if (visibility === 'hidden') filterParts.push({ hidden: true });
        else if (visibility === 'published') filterParts.push({ hidden: { $ne: true } });
        if (lifecycle === 'active') filterParts.push({ archivedAt: { $exists: false } });
        else if (lifecycle === 'archived') filterParts.push({ archivedAt: { $exists: true } });
        if (managedReview === 'pending') {
            filterParts.push({ authoringMode: 'managed', hidden: true, 'managedAuthoring.metadataStatus': 'draft' });
        }
        this.queryContext.query = filterParts.length === 1 ? problemBankScope : { $and: filterParts };
        if (sortStrategy === 'recent') this.queryContext.hint = 'basic';
        // eslint-disable-next-line ts/no-shadow
        const query = this.queryContext.query;
        const psdict = {};
        const parsed = parser.parse(q, {
            keywords: ['category', 'difficulty', 'namespace'],
            offsets: false,
            alwaysArray: true,
            tokenize: true,
        });
        const category = parsed.category || [];
        const text = (parsed.text || []).join(' ');
        if (parsed.difficulty?.every((i) => Number.isSafeInteger(+i))) {
            query.difficulty = { $in: parsed.difficulty.flatMap((i) => (+i === 0 ? [0, undefined] : [+i])) };
        }
        if (category.length) {
            query.$and ||= [];
            query.$and.push(...category.map((categoryTag) => ({ tag: categoryTag })));
        }
        if (parsed.namespace?.length) {
            const mappedPrefix = this.domain.namespaces?.[parsed.namespace[0]];
            query.$and ||= [];
            if (mappedPrefix) query.$and.push({ sort: new RegExp(`^${mappedPrefix}-`) });
            else query.$and.push({ tag: parsed.namespace[0] });
        }
        if (text) category.push(text);
        if (category.length) this.UiContext.extraTitleContent = category.join(',');
        if (text) {
            query.$and ||= [];
            query.$and.push(buildProblemTextFilter(text));
            this.queryContext.hint = 'basic';
        }
        const sort = this.queryContext.sort;
        await this.ctx.parallel('problem/list', query, this, sort);
        const sortKey = (
            {
                default: { sort: 1, docId: 1 },
                recent: { docId: -1 },
                title: { title: 1, docId: 1 },
            } as const
        )[sortStrategy];
        let [pdocs, ppcount, pcount] = this.queryContext.fail
            ? [[], 0, 0]
            : await this.paginate(
                  problem
                      .getMulti(domainId, query, quick ? ['title', 'pid', 'domainId', 'docId'] : problem.PROJECTION_MANAGED_BANK)
                      .sort(sortKey)
                      .hint(this.queryContext.hint),
                  sort.length ? 1 : page,
                  limit,
              );
        if (sort.length) pdocs = pdocs.sort((a, b) => sort.indexOf(`${a.domainId}/${a.docId}`) - sort.indexOf(`${b.domainId}/${b.docId}`));
        if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            Object.assign(
                psdict,
                await problem.getListStatus(
                    domainId,
                    this.user._id,
                    pdocs.map((i) => i.docId),
                ),
            );
        }
        if (pjax) {
            this.response.body = {
                title: this.renderTitle(this.translate('problem_main')),
                fragments: (
                    await Promise.all([
                        this.renderHTML('partials/problem_list.html', {
                            page,
                            ppcount,
                            pcount,
                            pdocs,
                            psdict,
                            qs: q,
                            sort: sortStrategy,
                        }),
                        this.renderHTML('partials/problem_stat.html', { pcount, pcountRelation: this.queryContext.pcountRelation }),
                        this.renderHTML('partials/problem_lucky.html', { qs: q }),
                    ])
                ).map((i) => ({ html: i })),
            };
            return;
        }
        const ownerIds = quick ? [] : Array.from(new Set(pdocs.map((pdoc) => pdoc.owner)));
        const ownerDict = ownerIds.length ? await user.getList(domainId, ownerIds) : {};
        const ownerNames = Object.fromEntries(pdocs.map((pdoc) => [pdoc.owner, ownerDict[pdoc.owner]?.uname || `UID ${pdoc.owner}`]));
        const canManageByDocId = Object.fromEntries(
            (quick ? [] : pdocs).map((pdoc) => [pdoc.docId, problem.canOpenProblemWorkspace(this.user, pdoc)]),
        );
        const canArchiveByDocId = Object.fromEntries((quick ? [] : pdocs).map((pdoc) => [pdoc.docId, problem.canArchiveProblem(this.user, pdoc)]));
        const canCloneByDocId = Object.fromEntries((quick ? [] : pdocs).map((pdoc) => [pdoc.docId, problem.canCloneProblem(this.user, pdoc)]));
        const managedReviewableByDocId = Object.fromEntries(
            (quick ? [] : pdocs).map((pdoc) => {
                if (!isManagedPublicationCandidate(pdoc)) return [pdoc.docId, false];
                if (!hasManagedPublicationRevision(pdoc)) {
                    logger.warn(
                        'Managed publication candidate missing structure revision on list domain=%s pid=%d actor=%d stage=list result=skipped',
                        pdoc.domainId,
                        pdoc.docId,
                        this.user._id,
                    );
                    return [pdoc.docId, false];
                }
                return [pdoc.docId, problem.canPublishProblem(this.user, pdoc)];
            }),
        );
        const canManageContributionsByDocId = Object.fromEntries(
            (quick ? [] : pdocs).map((pdoc) => [pdoc.docId, problem.canManageProblemContributions(this.user, pdoc)]),
        );
        const reviewablePids = (quick ? [] : pdocs).filter((pdoc) => managedReviewableByDocId[pdoc.docId]).map((pdoc) => pdoc.docId);
        const pendingContributionFacts = await pendingProblemContributionReviewFacts(domainId, reviewablePids);
        const managedTrainingOptions =
            !quick &&
            canReviewManaged &&
            pdocs.some((pdoc) => managedReviewableByDocId[pdoc.docId] && pdoc.managedAuthoring?.pendingTrainingPlacement)
                ? await listManagedTrainingOptions(domainId)
                : [];
        const pidNamespaces = quick ? [] : (await listPidNamespaces(domainId)).map(pidNamespaceClientOption);
        const [virtualAccountOptions, pageVirtualOwnerMap] = quick
            ? [[], new Map()]
            : await Promise.all([
                  listVirtualAccounts({ includeInactive: true }),
                  getVirtualAccountsByUids(pdocs.map((pdoc) => pdoc.owner)),
              ]);
        const virtualOwnersByUid = Object.fromEntries(
            [...pageVirtualOwnerMap.entries()].map(([uid, view]) => [uid, toVirtualAccountSummary(view)]),
        );
        const contestOptions =
            quick || !contestAccessFilter
                ? []
                : await contest
                      .getMulti(domainId, contestAccessFilter)
                      .project({ docId: 1, title: 1, beginAt: 1 })
                      .sort({ beginAt: -1, docId: -1 })
                      .limit(200)
                      .toArray();
        if (!quick && selectedContest && !contestOptions.some((tdoc) => tdoc.docId.equals(selectedContest.docId))) {
            contestOptions.push({
                docId: selectedContest.docId,
                title: selectedContest.title,
                beginAt: selectedContest.beginAt,
            });
        }
        this.response.body = {
            page,
            pcount,
            ppcount,
            pcountRelation: this.queryContext.pcountRelation,
            pdocs,
            psdict,
            qs: q,
            sort: sortStrategy,
            filters: {
                kind: kindSlug,
                tag: normalizedTag,
                owner: owner || '',
                visibility,
                lifecycle,
                managedReview,
                pidNamespaceId,
                contest: contestId?.toHexString() || '',
                virtualOwnerUid: resolvedVirtualOwnerUid !== null ? String(resolvedVirtualOwnerUid) : '',
            },
            virtualOwnerOptions: virtualAccountOptions.map(toVirtualAccountSummary),
            virtualOwnersByUid,
            canManageVirtualAccounts: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
            contestOptions: contestOptions.map((tdoc) => ({
                id: tdoc.docId.toHexString(),
                title: tdoc.title,
                beginAt: tdoc.beginAt,
            })),
            problemKinds: PROBLEM_KINDS.map((kind) => ({
                kind,
                slug: problemKindToSlug(kind),
            })),
            canFilterOwner: isBankAdmin,
            canReviewManaged,
            problemReviewUrl: canReviewManaged ? this.url('problem_review') : '',
            canManagePidNamespaces: canManageNamespaces,
            pidNamespaceUrl: canManageNamespaces ? this.url('problem_pid_namespace') : '',
            sourceTemplateUrl: problem.isProblemBankAdmin(this.user) ? this.url('problem_source_template') : '',
            pidNamespaces,
            problemCreationCapabilities: {
                canCreateAny: problem.canCreateManagedProgrammingDraft(this.user),
                canImport: problem.canImportProblems(this.user),
            },
            ownerNames,
            canManageByDocId,
            canArchiveByDocId,
            canManageContributionsByDocId,
            canCloneByDocId,
            managedReviewableByDocId,
            pendingContributionsByDocId: pendingContributionFacts.rowsByDocId,
            pendingContributionFingerprintByDocId: pendingContributionFacts.fingerprintByDocId,
            contributionUdict: pendingContributionFacts.udict,
            managedSourceTemplates: await listManagedSourceTemplates(domainId),
            managedTrainingOptions,
        };
    }

    @param('pids', Types.NumericArray)
    @param('target', Types.String)
    @param('hidden', Types.Boolean)
    @param('redirect', Types.Boolean)
    @param('cloneLang', Types.Name, true)
    async postCopy(_domainId: string, pids: number[], target: string, hidden?: boolean, redirect = false, cloneLang?: string) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        let t = `,${this.domain.share || ''},`;
        if (t !== ',*,' && !t.includes(`,${target},`)) throw new ProblemNotAllowCopyError(this.domain._id, target);
        const ddoc = await domain.get(target);
        if (!ddoc) throw localizeError(new NotFoundError(target), 'Resource {0} not found.', target);
        const dudoc = await user.getById(target, this.user._id);
        if (!problem.canCreateAllProblemKinds(dudoc)) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        if (!pids.length) throw new ValidationError('pids');
        if (cloneLang) {
            if (pids.length !== 1) throw new ValidationError('cloneLang');
            if (!setting.langs[cloneLang] || setting.langs[cloneLang].disabled) {
                throw new ValidationError('cloneLang');
            }
        }
        await problem.assertProblemBankSelection(domainId, pids, this.user);
        const pdict = await problem.getList(domainId, pids, true, true, ['domainId', 'docId', 'reference', 'authoringMode'], true);
        const ids = [];
        for (const pid of pids) {
            let pdoc = pdict[pid];
            if (pdoc.authoringMode === 'managed') {
                await problem.refreshProblemAcl(this.user, pdoc.domainId);
                await assertProblemWriteCapability(this, pdoc, problem.canCloneProblem(this.user, pdoc), 'copy', 'clone');
            }
            if (pdoc.reference) {
                const [sourcePdoc, sourceDdoc] = await Promise.all([
                    problem.get(pdoc.reference.domainId, pdoc.reference.pid),
                    domain.get(pdoc.reference.domainId),
                ]);
                if (!sourcePdoc) throw new ProblemNotFoundError(pdoc.reference.domainId, pdoc.reference.pid);
                else pdoc = sourcePdoc;
                t = `,${sourceDdoc.share || ''},`;
                if (t !== ',*,' && !t.includes(`,${target},`)) throw new ProblemNotAllowCopyError(sourceDdoc._id, target);
            }
            if (pdoc.authoringMode === 'managed') {
                await problem.refreshProblemAcl(this.user, pdoc.domainId);
                await assertProblemWriteCapability(this, pdoc, problem.canCloneProblem(this.user, pdoc), 'copy', 'clone');
                ids.push(
                    await problem.withAuthorizedWriteClaim(
                        pdoc.domainId,
                        pdoc.docId,
                        this.user,
                        'copy',
                        (claim) =>
                            problem.copy(pdoc.domainId, pdoc.docId, target, undefined, hidden, cloneLang, {
                                actor: this.user._id,
                                claim,
                            }),
                        { capability: 'clone' },
                    ),
                );
            } else {
                ids.push(await problem.copy(pdoc.domainId, pdoc.docId, target, undefined, hidden, cloneLang, { actor: this.user._id }));
            }
        }
        if (redirect) this.response.redirect = this.url('problem_detail', { domainId: target, pid: ids[0] });
        else this.response.body = ids;
    }

    @param('pids', Types.NumericArray)
    async postDelete(_domainId: string, pids: number[]) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        let i = 0;
        for (const pid of pids) {
            const pdoc = await problem.get(domainId, pid);
            if (!pdoc) continue;
            await assertProblemWriteCapability(this, pdoc, problem.canDeleteProblem(this.user, pdoc), 'hard-delete', 'hard-delete');

            await problem.delAuthorized(domainId, pid, this.user);
            i++;
            this.progress('Deleting: ({0}/{1})', [i, pids.length]);
        }
        this.back();
    }

    @param('pids', Types.NumericArray)
    async postHide(_domainId: string, pids: number[]) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        for (const pid of pids) {
            const pdoc = await problem.get(domainId, pid);
            if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
            await assertProblemWriteCapability(this, pdoc, problem.canPublishProblem(this.user, pdoc), 'hide', 'publish');

            await problem.editAuthorized(domainId, pid, { hidden: true }, this.user);
        }
        this.back();
    }

    @param('pids', Types.NumericArray)
    async postUnhide(_domainId: string, pids: number[]) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        for (const pid of pids) {
            const pdoc = await problem.get(domainId, pid);
            if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
            if (pdoc.authoringMode === 'managed') {
                await publishConfirmedManagedUnhide(this, pdoc);
                continue;
            }
            await assertProblemWriteCapability(this, pdoc, problem.canPublishProblem(this.user, pdoc), 'publish', 'publish');

            await problem.editAuthorized(domainId, pid, { hidden: false }, this.user);
        }
        this.back();
    }

    @param('pid', Types.UnsignedInt)
    @param('formalTitle', Types.Title)
    @param('difficulty', Types.UnsignedInt)
    @param('expectedStructureRevision', Types.PositiveInt)
    @param('finalHidden', Types.Boolean, true)
    @param('pendingContributionsConfirmed', Types.Boolean, true)
    @param('pendingContributionFingerprint', Types.String, true)
    @param('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    @param('returnTo', Types.String, true)
    async postManagedPublish(
        _domainId: string,
        pid: number,
        formalTitle: string,
        difficulty: number,
        expectedStructureRevision: number,
        finalHidden = false,
        pendingContributionsConfirmed = false,
        pendingContributionFingerprint = '',
        knowledgeNodeIds?: string[],
        returnTo?: string,
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        if (difficulty > 10) throw new ValidationError('difficulty');
        const hasKnowledgeNodeIds =
            knowledgeNodeIds !== undefined || (this.args !== undefined && Object.hasOwn(this.args, 'knowledgeNodeIds'));
        const selectedMindmapNodeIds = hasKnowledgeNodeIds
            ? (knowledgeNodeIds ?? []).map((id) => String(id).trim()).filter(Boolean)
            : undefined;
        const result = await problem.publishManagedProgrammingProblem({
            domainId,
            docId: pid,
            formalTitle,
            difficulty,
            expectedStructureRevision,
            actor: this.user._id,
            user: this.user,
            finalHidden,
            pendingContributionsConfirmed,
            pendingContributionFingerprint,
            ...(hasKnowledgeNodeIds ? { selectedMindmapNodeIds } : {}),
        });
        if (result.state === 'committed_with_error') {
            const stageLabels: Record<(typeof result.incompleteStages)[number], string> = {
                'persistence-session-finalization': '数据库会话收尾',
                'publication-claim-finalization': '发布写入凭据收尾',
                'verifier-cleanup': '验题人权限清理',
                'edit-observers': '发布事件通知',
                'success-audit': '发布结果审计',
            };
            const stages = result.incompleteStages.map((stage) => stageLabels[stage]).join('、');
            this.response.status = 500;
            this.response.body = {
                error: {
                    name: 'ManagedPublicationFinalizationError',
                    message: `题目已经公开，但发布收尾未完成（${stages}）。请勿重复发布；刷新题目后按日志中的 requestId 处理。`,
                },
                publicationState: result.state,
                incompleteStages: result.incompleteStages,
                requestId: result.requestId,
                url: this.url('problem_detail', { pid: result.pdoc.pid || pid }),
            };
            return;
        }
        this.response.redirect = resolveManagedReviewReturnTo(this, domainId, returnTo);
    }

    @param('pid', Types.UnsignedInt)
    @param('workingTitle', Types.Title)
    @param('difficulty', Types.UnsignedInt)
    @param('expectedStructureRevision', Types.PositiveInt)
    @param('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    @param('returnNote', Types.Content, true)
    @param('returnTo', Types.String, true)
    async postManagedReview(
        _domainId: string,
        pid: number,
        workingTitle: string,
        difficulty: number,
        expectedStructureRevision: number,
        knowledgeNodeIds: string[] = [],
        returnNote?: string,
        returnTo?: string,
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        if (difficulty > 10) throw new ValidationError('difficulty');
        await problem.updateManagedProgrammingReview({
            domainId,
            docId: pid,
            workingTitle,
            difficulty,
            selectedMindmapNodeIds: knowledgeNodeIds,
            expectedStructureRevision,
            actor: this.user._id,
            user: this.user,
            returnNote,
        });
        this.response.redirect = resolveManagedReviewReturnTo(this, domainId, returnTo);
    }

    @param('pid', Types.UnsignedInt)
    @param('targetPidNamespaceId', Types.String)
    @param('template', Types.String)
    @param('year', Types.String, true)
    @param('expectedStructureRevision', Types.PositiveInt)
    @param('season', Types.String, true)
    @param('level', Types.String, true)
    @param('round', Types.String, true)
    async postManagedNamespaceCorrect(
        _domainId: string,
        pid: number,
        targetPidNamespaceId: string,
        template: string,
        year: string,
        expectedStructureRevision: number,
        season = '',
        level = '',
        round = '',
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const sourceMeta: Record<string, unknown> = { template, ...(year ? { year } : {}) };
        if (season) sourceMeta.season = season;
        if (level) sourceMeta.level = level;
        if (round) sourceMeta.round = round;
        const corrected = await problem.correctManagedProgrammingPidNamespace({
            domainId,
            docId: pid,
            targetPidNamespaceId,
            sourceMeta,
            expectedStructureRevision,
            actor: this.user._id,
            user: this.user,
        });
        this.response.redirect = this.url('problem_edit', { pid: corrected.pid || corrected.docId });
    }

    @param('pid', Types.PositiveInt)
    async postClone(_domainId: string, pid: number) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const pdoc = await problem.get(domainId, pid);
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        await assertProblemWriteCapability(this, pdoc, problem.canCloneProblem(this.user, pdoc), 'clone', 'clone');
        const cloneId = await problem.withAuthorizedWriteClaim(
            domainId,
            pid,
            this.user,
            'clone-revision',
            (claim) =>
                problem.copy(domainId, pid, domainId, undefined, true, undefined, {
                    owner: this.user._id,
                    actor: this.user._id,
                    claim,
                }),
            { capability: 'clone' },
        );
        this.response.redirect = this.url('problem_edit', { pid: cloneId });
    }

    @param('pid', Types.PositiveInt)
    @param('reason', Types.Content)
    async postArchive(_domainId: string, pid: number, reason: string) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const pdoc = await problem.get(domainId, pid);
        if (!pdoc) throw new ProblemNotFoundError(domainId, pid);
        await assertProblemWriteCapability(this, pdoc, problem.canArchiveProblem(this.user, pdoc), 'archive', 'archive');
        await problem.archiveProblem(domainId, pid, this.user._id, reason, this.user);
        this.back();
    }
}

export class ProblemReviewHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    @param('q', Types.Content, true)
    @param('limit', Types.PositiveInt, true)
    @param('status', Types.Range(['all', 'draft', 'confirmed']), true)
    async get(_domainId: string, page = 1, q = '', limit: number, status: 'all' | 'draft' | 'confirmed' = 'all') {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId, { includeManagedContainers: false, preserveLoadedManagedContainers: true });
        problem.assertProblemAclDomain(this.user, domainId);
        if (!canReviewPidNamespaceProblems(this.user, domainId)) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);

        this.response.template = 'problem_review.html';
        if (!limit || limit > this.ctx.setting.get('pagination.problem') || page > 1) limit = this.ctx.setting.get('pagination.problem');
        const normalizedQuery = q.trim();
        const reviewStatus = status === 'all' ? { $in: ['draft', 'confirmed'] } : status;
        const filters: Filter<ProblemDoc>[] = [
            problem.buildProblemBankScope(this.user),
            {
                authoringMode: 'managed',
                hidden: true,
                archivedAt: { $exists: false },
                'managedAuthoring.metadataStatus': reviewStatus,
            },
        ];
        if (!problem.isProblemBankAdmin(this.user)) {
            filters.push({ pidNamespaceId: { $in: managedPidNamespaceIds(this.user, domainId) } });
        }
        if (normalizedQuery) filters.push(buildProblemTextFilter(normalizedQuery, false));
        const reviewQuery: Filter<ProblemDoc> = { $and: filters };
        const [pdocs, ppcount, pcount] = await this.paginate(
            problem.getMulti(domainId, reviewQuery, problem.PROJECTION_MANAGED_BANK).sort({ docId: 1 }),
            page,
            limit,
        );
        const pendingContributionFacts = await pendingProblemContributionReviewFacts(
            domainId,
            pdocs.map((pdoc) => pdoc.docId),
        );
        const authorLists = await problemAuthorUsersBatch(pdocs, 'review-queue-author-resolution');
        const managedAuthorsByDocId = Object.fromEntries(
            pdocs.map((pdoc, index) => [
                pdoc.docId,
                authorLists[index].map((author) => ({
                    _id: author._id,
                    uname: author.uname,
                })),
            ]),
        );
        const managedTrainingOptions = pdocs.some((pdoc) => pdoc.managedAuthoring?.pendingTrainingPlacement)
            ? await listManagedTrainingOptions(domainId)
            : [];
        const [knowledgeMaps, knowledgeMindmapOptions, selfCheckSummaryByDocId] = await Promise.all([
            listKnowledgeMapsForProblemSelection(),
            listKnowledgeMindmapOptions({ actor: this.user }),
            loadProblemSelfCheckSummariesByDocId(
                domainId,
                pdocs.map((pdoc) => pdoc.docId),
                { translate: handlerTranslator(this) },
            ),
        ]);

        this.response.body = {
            page,
            ppcount,
            pcount,
            pdocs,
            qs: normalizedQuery,
            status,
            problemReviewUrl: this.url('problem_review'),
            managedAuthorsByDocId,
            pendingContributionsByDocId: pendingContributionFacts.rowsByDocId,
            pendingContributionFingerprintByDocId: pendingContributionFacts.fingerprintByDocId,
            contributionUdict: pendingContributionFacts.udict,
            selfCheckSummaryByDocId,
            managedSourceTemplates: await listManagedSourceTemplates(domainId),
            managedTrainingOptions,
            knowledgeMaps,
            knowledgeMindmapOptions,
            pidNamespaces: (await listPidNamespaces(domainId)).map(pidNamespaceClientOption),
            canCorrectPidNamespaces: problem.isProblemBankAdmin(this.user),
            canManagePidNamespaces: canManagePidNamespaces(this.user, domainId),
            pidNamespaceUrl: canManagePidNamespaces(this.user, domainId) ? this.url('problem_pid_namespace') : '',
            sourceTemplateUrl: problem.isProblemBankAdmin(this.user) ? this.url('problem_source_template') : '',
        };
    }
}

export class ProblemPidNamespaceHandler extends Handler {
    async get() {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        if (!canManagePidNamespaces(this.user, domainId)) throw new PermissionError(PERM.PERM_EDIT_PROBLEM);
        const pidNamespaces = await listManageablePidNamespaces(domainId, this.user);
        const namespaceIds = pidNamespaces.map((namespace) => namespace.namespaceId);
        const namespaceAudits = namespaceIds.length
            ? await oplog.coll
                  .find(
                      {
                          domainId,
                          namespaceId: { $in: namespaceIds },
                          type: { $in: [/^problem\.pid-namespace\./, 'problem.managed.publish'] },
                      } as any,
                      {
                          projection: {
                              type: 1,
                              operation: 1,
                              action: 1,
                              namespaceId: 1,
                              operator: 1,
                              problemId: 1,
                              result: 1,
                              requestId: 1,
                              time: 1,
                              completedAt: 1,
                          },
                      },
                  )
                  .sort({ time: -1, _id: -1 })
                  .limit(30)
                  .toArray()
            : [];
        const memberUids = [
            ...new Set([
                ...pidNamespaces.flatMap((namespace) => namespace.members.map((member) => member.uid)),
                ...namespaceAudits.map((entry: any) => entry.operator).filter((uid: unknown): uid is number => Number.isSafeInteger(uid)),
            ]),
        ];
        const memberUsers = memberUids.length ? await user.getList(domainId, memberUids) : {};
        this.response.template = 'problem_pid_namespace.html';
        this.response.body = {
            pidNamespaces,
            namespaceAudits,
            memberUsers,
            canAdministerPidNamespaces: problem.isProblemBankAdmin(this.user),
            sourceTemplateUrl: problem.isProblemBankAdmin(this.user) ? this.url('problem_source_template') : '',
            pidNamespaceUrl: this.url('problem_pid_namespace'),
            problemReviewUrl: canReviewPidNamespaceProblems(this.user, domainId) ? this.url('problem_review') : '',
        };
    }

    @post('name', Types.String)
    @post('prefix', Types.String)
    @post('start', Types.PositiveInt)
    async postCreate(_domainId: string, name: string, prefix: string, start: number) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const namespace = await createCustomPidNamespace(
            domainId,
            { name, prefix, start },
            this.user,
            `pid-namespace-create:${domainId}:${this.user._id}:${nanoid()}`,
        );
        this.response.body = { ok: true, namespace };
    }

    @post('namespaceId', Types.String)
    @post('expectedRevision', Types.UnsignedInt)
    @post('name', Types.String)
    @post('enabled', Types.Boolean)
    @post('prefix', Types.String, true)
    @post('start', Types.PositiveInt, true)
    async postUpdateConfig(_domainId: string, namespaceId: string, expectedRevision: number, name: string, enabled: boolean, prefix = '', start = 0) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const namespace = await updatePidNamespaceConfig({
            domainId,
            namespaceId,
            expectedRevision,
            user: this.user,
            requestId: `pid-namespace-config:${domainId}:${namespaceId}:${this.user._id}:${nanoid()}`,
            name,
            enabled,
            ...(prefix ? { prefix } : {}),
            ...(start ? { start } : {}),
        });
        this.response.body = { ok: true, namespace };
    }

    @post('namespaceId', Types.String)
    @post('expectedRevision', Types.UnsignedInt)
    @post('targetUid', Types.PositiveInt)
    @post('role', Types.Range(['author', 'manager']))
    @post('editAll', Types.Boolean)
    async postSetMember(
        _domainId: string,
        namespaceId: string,
        expectedRevision: number,
        targetUid: number,
        role: 'author' | 'manager',
        editAll: boolean,
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId, { includeManagedContainers: false, preserveLoadedManagedContainers: true });
        problem.assertProblemAclDomain(this.user, domainId);
        const target = await user.getById(domainId, targetUid);
        if (!target || target._id !== targetUid || isVirtualAccountDoc(target)) throw new ValidationError('targetUid');
        const namespace = await setPidNamespaceMember({
            domainId,
            namespaceId,
            expectedRevision,
            targetUid,
            role,
            editAll,
            user: this.user,
            requestId: `pid-namespace-member-set:${domainId}:${namespaceId}:${targetUid}:${this.user._id}:${nanoid()}`,
        });
        this.response.body = { ok: true, namespace };
    }

    @post('namespaceId', Types.String)
    @post('expectedRevision', Types.UnsignedInt)
    @post('targetUid', Types.PositiveInt)
    async postRemoveMember(_domainId: string, namespaceId: string, expectedRevision: number, targetUid: number) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const namespace = await setPidNamespaceMember({
            domainId,
            namespaceId,
            expectedRevision,
            targetUid,
            role: null,
            editAll: false,
            user: this.user,
            requestId: `pid-namespace-member-remove:${domainId}:${namespaceId}:${targetUid}:${this.user._id}:${nanoid()}`,
        });
        this.response.body = { ok: true, namespace };
    }

    @post('namespaceId', Types.String)
    @post('expectedRevision', Types.UnsignedInt)
    async postDelete(_domainId: string, namespaceId: string, expectedRevision: number) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        await deleteCustomPidNamespace({
            domainId,
            namespaceId,
            expectedRevision,
            user: this.user,
            requestId: `pid-namespace-delete:${domainId}:${namespaceId}:${this.user._id}:${nanoid()}`,
        });
        this.response.body = { ok: true };
    }
}

export class ProblemSourceTemplateHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get() {
        const domainId = String(this.domain._id);
        this.response.template = 'problem_source_template.html';
        this.response.body = {
            templates: await listSourceTemplateViews(domainId),
            pidNamespaces: (await listPidNamespaces(domainId)).map(pidNamespaceClientOption),
            sourceTemplateUrl: this.url('problem_source_template'),
            pidNamespaceUrl: this.url('problem_pid_namespace'),
            problemReviewUrl: this.url('problem_review'),
        };
    }

    @post('definition', Types.Content)
    async postCreate(_domainId: string, definition: string) {
        let input: unknown;
        try {
            input = JSON.parse(definition);
        } catch {
            throw new ValidationError('definition');
        }
        await mutateSourceTemplate({ domainId: String(this.domain._id), user: this.user, operation: 'create', definition: input });
        this.response.body = { ok: true };
    }

    @post('id', Types.String)
    @post('expectedRevision', Types.PositiveInt)
    @post('definition', Types.Content)
    async postUpdate(_domainId: string, id: string, expectedRevision: number, definition: string) {
        let input: unknown;
        try {
            input = JSON.parse(definition);
        } catch {
            throw new ValidationError('definition');
        }
        await mutateSourceTemplate({
            domainId: String(this.domain._id),
            user: this.user,
            operation: 'update',
            id,
            expectedRevision,
            definition: input,
        });
        this.response.body = { ok: true };
    }

    @post('id', Types.String)
    @post('expectedRevision', Types.PositiveInt)
    async postDelete(_domainId: string, id: string, expectedRevision: number) {
        await mutateSourceTemplate({ domainId: String(this.domain._id), user: this.user, operation: 'delete', id, expectedRevision });
        this.response.body = { ok: true };
    }
}

export class ProblemRandomHandler extends Handler {
    @param('q', Types.Content, true)
    async get(_domainId: string, qs = '') {
        const domainId = String(this.domain?._id);
        if (!problem.canBrowseProblemBank(this.user)) {
            this.response.redirect = this.url('training_main');
            return;
        }
        await problem.refreshProblemAcl(this.user, domainId, { includeManagedContainers: false, preserveLoadedManagedContainers: true });
        problem.assertProblemAclDomain(this.user, domainId);
        if (!problem.canBrowseProblemBank(this.user)) {
            this.response.redirect = this.url('training_main');
            return;
        }
        const category = flattenDeep(
            qs
                .split(' ')
                .filter((i) => i.startsWith('category:'))
                .map((i) => i.split('category:')[1]?.split(',')),
        );
        const q: Filter<ProblemDoc> = {
            $and: [problem.buildProblemBankScope(this.user), { archivedAt: { $exists: false } }],
        };
        if (category.length) {
            q.$and ||= [];
            q.$and.push(...category.map((tag) => ({ tag })));
        }
        await this.ctx.parallel('problem/list', q, this);
        const pid = await problem.random(domainId, q);
        if (!pid) throw new NoProblemError();
        this.response.body = { pid };
        this.response.redirect = this.url('problem_detail', { pid });
    }
}

function canEditHomeworkDocument(
    actor: { own(doc: Tdoc): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean },
    tdoc: Tdoc,
): boolean {
    if (tdoc.rule !== 'homework') return false;
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    return actor.own(tdoc) ? actor.hasPerm(PERM.PERM_EDIT_HOMEWORK_SELF) : actor.hasPerm(PERM.PERM_EDIT_HOMEWORK);
}

/** Owner, homework editor, or system admin. Not the contest-wide manage flag. */
function canManageHomeworkDocument(
    actor: { own(doc: Tdoc): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean },
    tdoc: Tdoc | null | undefined,
): boolean {
    if (!tdoc || tdoc.rule !== 'homework') return false;
    return actor.own(tdoc) || actor.hasPerm(PERM.PERM_EDIT_HOMEWORK) || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

/** Window is open and the personal clock is off only because this manager has not started. */
function homeworkManagerBeforePersonalStart(
    actor: { own(doc: Tdoc): boolean; hasPerm(...perm: bigint[]): boolean; hasPriv(...priv: number[]): boolean },
    tdoc: Tdoc | null | undefined,
    tsdoc: { startAt?: Date | null } | null | undefined,
): boolean {
    if (!tdoc || !canManageHomeworkDocument(actor, tdoc)) return false;
    return contest.isOngoing(tdoc) && contest.homeworkStartRequired(tdoc, tsdoc);
}

async function canAccessExamAwareContestProblem(tdoc: Tdoc, tsdoc: any, pid: number, canManageContest: boolean, uid: number): Promise<boolean> {
    if (!Array.isArray(tdoc?.pids) || !tdoc.pids.includes(pid)) return false;
    const currentPaper = await currentSetProblemPids(tdoc, uid, canManageContest);
    if (currentPaper !== null) return currentPaper.includes(pid);
    if (canManageContest || tdoc.rule !== 'exam' || !isExamPaperDrawEnabled(tdoc)) return true;
    try {
        return resolveExamPaperPids(tdoc, tsdoc).includes(pid);
    } catch {
        return false;
    }
}

export class ProblemDetailHandler extends ContestDetailBaseHandler {
    pdoc: ProblemDoc;
    udoc: User;
    psdoc: ProblemStatusDoc;
    protected canEditLoadedProblem = false;
    protected canEditLoadedProblemTags = false;
    protected canEditLoadedProblemMetadata = false;
    protected canSubmitLoadedProblem = false;
    protected studentPaper?: Tdoc;
    protected virtualAttempt?: import('../model/virtual-contest').VirtualContestAttemptDoc;
    protected knowledgeNodeIdsForDetail: string[] = [];

    protected get shouldHydrateProblemDetail(): boolean {
        return (this.request?.method || 'get').toLowerCase() !== 'post';
    }

    protected get shouldLoadProblemStatus(): boolean {
        return this.shouldHydrateProblemDetail;
    }

    protected get shouldLoadProblemOwner(): boolean {
        return this.shouldHydrateProblemDetail;
    }

    protected get shouldLoadPracticePolicy(): boolean {
        return this.shouldHydrateProblemDetail;
    }

    protected canManageLoadedContest(): boolean {
        return (
            !!this.tdoc &&
            (this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM))
        );
    }

    protected computeCanEditLoadedProblem(): boolean {
        return (
            this.canEditLoadedProblem ||
            problem.canEditProblemData(this.user, this.pdoc) ||
            this.canEditLoadedProblemTags ||
            problem.canEditProblemTags(this.user, this.pdoc) ||
            this.canEditLoadedProblemMetadata ||
            problem.canEditProblemMetadata(this.user, this.pdoc) ||
            problem.canManageProblemCollaborators(this.user, this.pdoc) ||
            problem.canManageProblemContributions(this.user, this.pdoc)
        );
    }

    protected async loadVisibleKnowledgeDetail(nodeIds: string[]) {
        if (!nodeIds.length) return null;
        return materializeKnowledgeMindmapTags(nodeIds, {
            required: false,
            actor: this.user,
            filterUnauthorized: true,
        })
            .then((knowledge) => {
                if (!knowledge.nodePaths.length) return { view: null, visibleNodeIds: [] as ObjectId[] | string[] };
                const distinctMaps = new Map<string, { id: string; title: string }>();
                for (const pathItem of knowledge.nodePaths) {
                    if (!distinctMaps.has(pathItem.mapId)) {
                        distinctMaps.set(pathItem.mapId, { id: pathItem.mapId, title: pathItem.mapTitle });
                    }
                }
                const maps = [...distinctMaps.values()];
                return {
                    view: {
                        id: maps[0]?.id || '',
                        title: maps[0]?.title || '',
                        maps,
                        nodes: knowledge.nodePaths,
                    },
                    visibleNodeIds: knowledge.nodeIds,
                };
            })
            .catch((error) => {
                if (!isStaleKnowledgeMapError(error)) throw error;
                logger.warn(
                    'Stale knowledge map omitted from problem detail domain=%s pid=%d actor=%d stage=detail result=omitted error=%o',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    this.user._id,
                    error,
                );
                return null;
            });
    }

    protected async buildClientSafeResponsePdoc(options?: {
        knowledgeDetail?: { view: unknown; visibleNodeIds: Array<ObjectId | string> } | null;
        canManageContest?: boolean;
    }): Promise<ProblemDoc & { programmingStatementView?: ReturnType<typeof programmingStatementClientView> }> {
        const tid = this.tdoc?.docId;
        const canManageContest = options?.canManageContest ?? this.canManageLoadedContest();
        const responsePdoc: ProblemDoc & { programmingStatementView?: ReturnType<typeof programmingStatementClientView> } = { ...this.pdoc };
        delete responsePdoc.antiAiMarkers;
        delete responsePdoc.referenceSolution;
        delete responsePdoc.authorSelfCheck;
        delete responsePdoc.managedAuthoring;
        if (responsePdoc.statementFormat === 'structured-v1') {
            try {
                const view = programmingStatementClientView(responsePdoc.programmingStatement, responsePdoc.config);
                if (compileProgrammingStatement(responsePdoc.programmingStatement) !== responsePdoc.content) {
                    throw new ValidationError('content', null, localizedErrorText`结构化题面投影不一致`);
                }
                responsePdoc.programmingStatementView = view;
                delete responsePdoc.programmingStatement;
            } catch (error) {
                logger.error(
                    'Programming statement render rejected domain=%s pid=%s docId=%d actor=%d statementFormat=%s revision=%s stage=detail-serialize result=denied error=%o',
                    this.pdoc.domainId,
                    this.pdoc.pid || '-',
                    this.pdoc.docId,
                    this.user._id,
                    this.pdoc.statementFormat,
                    this.pdoc.structureRevision ?? '-',
                    error,
                );
                if (error instanceof ProgrammingStatementValidationError) {
                    throw localizeErrorParameter(
                        new ValidationError(error.field, null, error.message),
                        2,
                        error.localizedMessage.template,
                        ...error.localizedMessage.params,
                    );
                }
                throw error;
            }
        } else {
            delete responsePdoc.programmingStatement;
        }
        const ordinaryProgramming = !tid && !this.virtualAttempt && effectiveProblemKind(this.pdoc) === 'programming';
        if (ordinaryProgramming) {
            try {
                responsePdoc.reactions = parseStoredProblemReactions(this.pdoc.reactions);
            } catch (error) {
                logger.error(
                    'Problem reaction serialize rejected domain=%s pid=%d actor=%d stage=detail-serialize result=denied error=%o',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    this.user._id,
                    error,
                );
                throw new ValidationError('reactions', null, localizedErrorText`题目反应数据无效`);
            }
        } else {
            delete responsePdoc.reactions;
        }
        if (tid) {
            delete responsePdoc.knowledgeMapId;
            delete responsePdoc.knowledgeNodeIds;
            if (!canManageContest) {
                delete (responsePdoc as Partial<ProblemDoc>).owner;
            }
        } else {
            const nodeIds = this.knowledgeNodeIdsForDetail.length
                ? this.knowledgeNodeIdsForDetail
                : resolveProblemKnowledgeNodeIds(this.pdoc, `problem ${this.pdoc.domainId}/${this.pdoc.docId}`);
            if (nodeIds.length) {
                const knowledgeDetail =
                    options && Object.hasOwn(options, 'knowledgeDetail')
                        ? options.knowledgeDetail
                        : await this.loadVisibleKnowledgeDetail(nodeIds);
                if (knowledgeDetail && knowledgeDetail.visibleNodeIds.length) {
                    responsePdoc.knowledgeNodeIds = knowledgeDetail.visibleNodeIds as any;
                } else {
                    delete responsePdoc.knowledgeMapId;
                    delete responsePdoc.knowledgeNodeIds;
                }
            }
        }
        return responsePdoc;
    }

    protected practicePageContext?: {
        controlled: boolean;
        bypassed: boolean;
        previewAvailable: boolean;
        entry: {
            containerKind: PracticeContainerKind;
            containerId: string;
            scopeKind: PracticeScopeKind;
            scopeId: number;
        };
        contextId?: string;
        expiresAt?: string;
        policy?: {
            prohibitExternalCodeInjection: boolean;
            removeIndependentSubmitForm: boolean;
            antiAiCopyInjection: boolean;
        };
        mode?: 'student' | 'preview';
        revisions?: Array<{
            containerKind: PracticeContainerKind;
            containerId: string;
            scopeKind: PracticeScopeKind;
            scopeId: number;
            revision: number;
        }>;
    };

    protected practiceEnforcement?: InheritedPracticeEnforcement;

    private async resolvePracticePageContext(
        containerKindRaw: string,
        containerId: ObjectId | undefined,
        scopeKindRaw: string,
        scopeId: number | undefined,
        preview: boolean,
    ) {
        const hasAnyRequestField = !!containerKindRaw || !!containerId || !!scopeKindRaw || scopeId !== undefined || preview;
        if (!hasAnyRequestField) return undefined;
        if (!containerKindRaw || !containerId || !scopeKindRaw || scopeId === undefined) {
            throw new ValidationError('practiceContext', null, localizedErrorText`真实性训练入口参数不完整，请返回课程或题集重新进入题目`);
        }
        if (this.tdoc) throw new ValidationError('practiceContext', null, localizedErrorText`比赛或 VP 题目不能使用真实性训练入口`);
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (containerKindRaw !== 'course' && containerKindRaw !== 'problemSet') {
            throw new ValidationError('practiceContainerKind', null, localizedErrorText`真实性训练容器类型无效`);
        }
        if (scopeKindRaw !== 'chapter' && scopeKindRaw !== 'stage') {
            throw new ValidationError('practiceScopeKind', null, localizedErrorText`真实性训练范围类型无效`);
        }
        const containerKind = containerKindRaw as PracticeContainerKind;
        const scopeKind = scopeKindRaw as PracticeScopeKind;
        const target = { containerKind, containerId, scopeKind, scopeId };
        let rejectionReason = 'context-access-denied';
        try {
            rejectionReason = 'container-unavailable';
            const tdoc = await loadPracticeContainer(this.pdoc.domainId, containerKind, containerId);
            const canPreview = canPreviewPracticeIntegrity(this.user, this.pdoc, canManagePracticeContainer(this.user, tdoc, containerKind));
            const entry = { containerKind, containerId: containerId.toHexString(), scopeKind, scopeId };
            // Bypass must not mint a PracticeContext; issuePracticeContext would persist one.
            if (canPreview && !preview) {
                rejectionReason = 'context-access-denied';
                const prepared = await preparePracticeIssue({
                    domainId: this.pdoc.domainId,
                    user: this.user,
                    handler: this,
                    target,
                    pid: this.pdoc.docId,
                    mode: 'student',
                    setRejectionReason: (reason) => {
                        rejectionReason = reason;
                    },
                });
                rejectionReason = 'policy-read-failed';
                const published = await practiceIntegrityService.getLatestPublished(this.pdoc.domainId, containerKind, containerId);
                const extraPublished = prepared.extra
                    ? await practiceIntegrityService.getLatestPublished(this.pdoc.domainId, prepared.extra.containerKind, prepared.extra.containerId)
                    : null;
                const selected = selectPracticeIssueTargets({
                    primary: target,
                    extra: prepared.extra,
                    primaryPublished: published,
                    extraPublished,
                });
                if (!selected.controlled) return { controlled: false, bypassed: false, previewAvailable: false, entry, mode: 'student' as const };
                return { controlled: false, bypassed: true, previewAvailable: true, entry, mode: 'student' as const };
            }
            rejectionReason = 'context-access-denied';
            const issued = await issuePracticeContext({
                domainId: this.pdoc.domainId,
                user: this.user,
                handler: this,
                target,
                pid: this.pdoc.docId,
                mode: preview ? 'preview' : 'student',
                setRejectionReason: (reason) => {
                    rejectionReason = reason;
                },
            });
            if (!issued.controlled) {
                return {
                    controlled: false,
                    bypassed: false,
                    previewAvailable: false,
                    entry,
                    mode: preview ? ('preview' as const) : ('student' as const),
                };
            }
            const context = issued.context;
            const contextId = context._id.toHexString();
            logger.info(
                'Practice problem entry issued domain=%s contextId=%s uid=%d container=%s/%s scope=%s/%d pid=%d mode=%s revisions=%o stage=problem-entry result=success',
                this.pdoc.domainId,
                contextId,
                this.user._id,
                containerKind,
                containerId,
                scopeKind,
                scopeId,
                this.pdoc.docId,
                context.mode,
                context.revisions.map((revision) => `${revision.containerKind}:${revision.containerId.toHexString()}:${revision.revision}`),
            );
            return {
                controlled: true,
                bypassed: false,
                previewAvailable: canPreview,
                entry,
                contextId,
                expiresAt: context.expiresAt.toISOString(),
                policy: context.policy,
                mode: context.mode,
                revisions: context.revisions.map((revision) => ({
                    containerKind: revision.containerKind,
                    containerId: revision.containerId.toHexString(),
                    scopeKind: revision.scopeKind,
                    scopeId: revision.scopeId,
                    revision: revision.revision,
                })),
            };
        } catch (error) {
            logger.warn(
                'Practice problem entry rejected domain=%s uid=%d container=%s/%s scope=%s/%s pid=%d preview=%s reason=%s stage=problem-entry result=rejected',
                this.pdoc.domainId,
                this.user._id,
                containerKindRaw || 'invalid',
                containerId || 'invalid',
                scopeKindRaw || 'invalid',
                scopeId ?? 'invalid',
                this.pdoc.docId,
                preview,
                rejectionReason,
            );
            throw error;
        }
    }

    @route('pid', Types.ProblemId, true)
    @query('tid', Types.ObjectId, true)
    @query('practiceContainerKind', Types.String, true)
    @query('practiceContainerId', Types.ObjectId, true)
    @query('practiceScopeKind', Types.String, true)
    @query('practiceScopeId', Types.PositiveInt, true)
    @query('practicePreview', Types.Boolean, true)
    @query('virtual', Types.Boolean, true)
    async _prepare(
        _domainId: string,
        pid: number | string,
        tid?: ObjectId,
        practiceContainerKind = '',
        practiceContainerId?: ObjectId,
        practiceScopeKind = '',
        practiceScopeId?: number,
        practicePreview = false,
        virtual = false,
    ) {
        const domainId = String(this.domain?._id);
        // __prepare authorizes the merged route, query and body. A query must agree with that same contest.
        if (tid && String(tid) !== String(this.tdoc?.docId)) throw new ValidationError('tid');
        tid = this.tdoc?.docId;
        const canManageContest =
            !!tid && (this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM));
        const studentEntry = !!tid && !virtual && !canManageContest && !this.staffSchoolContestView
            && !this.teachAccess?.canView && !canManageHomeworkDocument(this.user, this.tdoc) && this.tsdoc?.attend === 1;
        if (studentEntry && !this.tdoc.setConfig && this.tdoc.rule === 'exam' && contest.isOngoing(this.tdoc)) {
            if (isExamDraftsClearing(this.tsdoc)) {
                throw new ValidationError('round', null, localizedErrorText`补考试卷尚未准备完成，请返回考试页重试。`);
            }
            if (!isExamPaperStarted(this.tsdoc)) {
                throw new ValidationError('tid', null, localizedErrorText`请先在考试页点「开始作答」，开始后才能看题和提交。`);
            }
        }
        const examAttempt = !virtual && this.tdoc?.rule === 'exam' && hasIndividualPaper(this.tdoc) && this.tsdoc?.attend === 1
            ? legacyExamAttemptTag(this.tsdoc) : null;
        const expected = this.request?.query?.examAttempt;
        if (expected !== undefined && (!examAttempt || expected !== examAttempt)) {
            logger.warn('Exam problem request rejected domain=%s tid=%s uid=%d pid=%s stage=prepare reason=attempt_changed',
                domainId, tid, this.user._id, pid);
            throw new ValidationError('round', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
        }
        // Window only. isOngoing(tdoc, tsdoc) is false while a personal start is still required.
        const homeworkDoc = this.tdoc;
        if (
            homeworkDoc &&
            contest.homeworkStartRequired(homeworkDoc, this.tsdoc) &&
            contest.isOngoing(homeworkDoc) &&
            !canManageHomeworkDocument(this.user, homeworkDoc)
        ) {
            throw new ValidationError('tid', null, localizedErrorText`请先在作业页点「开始作答」，开始后才能看题和提交。`);
        }
        if (tid) {
            this.pdoc = await problem.get(domainId, pid);
        } else {
            this.pdoc = await problem.getViewableAuthorized(domainId, pid, this.user, [
                ...problem.PROJECTION_PUBLIC,
                'managedAuthoring',
                'reactions',
            ]);
            if (!this.pdoc) {
                const workspace = await problem.get(domainId, pid, [...problem.PROJECTION_PUBLIC, 'managedAuthoring', 'reactions']);
                if (workspace) {
                    const aclUser = this.user as ProblemAclUser;
                    if (
                        aclUser._problemAclLoaded !== true ||
                        aclUser._problemAclDomainId !== domainId ||
                        aclUser._pidNamespaceAclLoaded !== true ||
                        aclUser._pidNamespaceAclDomainId !== domainId
                    ) {
                        await problem.refreshProblemAcl(this.user, domainId);
                    }
                    if (problem.canOpenProblemWorkspace(this.user, workspace)) this.pdoc = workspace;
                }
            }
        }
        if (!this.pdoc) throw new ProblemNotFoundError(domainId, pid);
        this.canSubmitLoadedProblem = tid ? this.user.hasPerm(PERM.PERM_SUBMIT_PROBLEM) : problem.canSubmitProblem(this.user, this.pdoc);
        const canViewDirectly = !!tid && problem.canViewBy(this.pdoc, this.user);
        const detailNow = new Date();
        const detailAfterDeadline = tid && this.tdoc && !virtual
            ? await examControlModel().resolveContestAfterDeadlineState(domainId, this.tdoc.docId, detailNow, this.tdoc, { latch: !canManageContest })
            : null;
        const detailStudentHasActiveRound = tid && this.tdoc && !virtual && contest.isDone(this.tdoc) && !canManageContest
            ? await examControlModel().hasActiveExtendedRoundForUser(this.tdoc, this.user._id, detailNow)
            : false;
        const detailOpenOptions = detailAfterDeadline
            ? {
                  afterDeadlineOpen: detailAfterDeadline.open,
                  afterDeadlineAt: detailAfterDeadline.latestBlockingDeadline ?? detailAfterDeadline.bufferEndAt,
                  studentHasActiveRound: detailStudentHasActiveRound,
              }
            : undefined;
        const postContestProblemMode = tid
            ? resolvePostContestProblemMode(this.tdoc, this.tsdoc, {
                  canManageContest,
                  canViewDirectly,
                  subjective: effectiveProblemKind(this.pdoc) === SUBJECTIVE_KIND,
              }, detailNow, detailOpenOptions)
            : null;
        if (!tid) {
            this.canEditLoadedProblem = problem.canEditProblemContent(this.user, this.pdoc);
            this.canEditLoadedProblemTags = problem.canEditProblemTags(this.user, this.pdoc);
            this.canEditLoadedProblemMetadata = problem.canEditProblemMetadata(this.user, this.pdoc);
            this.knowledgeNodeIdsForDetail = resolveProblemKnowledgeNodeIds(this.pdoc, `problem ${domainId}/${this.pdoc.docId}`);
            // `managedAuthoring` is read only to evaluate the author draft
            // capability. Keep the internal workflow state out of hooks and
            // every public problem-detail response.
            delete this.pdoc.managedAuthoring;
        }
        if (tid) {
            if (virtual) {
                this.checkPriv(PRIV.PRIV_USER_PROFILE);
                const attempt = await virtualContestService.getOfficialAttempt(domainId, tid, this.user._id);
                if (!attempt) throw new ValidationError('virtual', null, localizedErrorText`虚拟参赛尚未开始`);
                this.virtualAttempt = await virtualContestService.assertActiveForUser(domainId, attempt._id, this.user._id, this.pdoc.docId);
            } else {
                if (!(await canAccessExamAwareContestProblem(this.tdoc, this.tsdoc, this.pdoc.docId, canManageContest, this.user._id))) {
                    throw new ContestNotFoundError(domainId, tid);
                }
                if (contest.isNotStarted(this.tdoc) && !canManageContest) throw new ContestNotLiveError(tid);
                // Krypton: a privileged viewer (contest owner / editor / system admin)
                // who opened a problem from an external scoreboard hasn't "attended"
                // the live contest. Don't block them — let them view it (contest
                // "view" mode, no submit, since !attend). Ordinary contestants still
                // must attend before the contest ends.
                if (!canManageContest && !this.staffSchoolContestView && !(detailAfterDeadline?.open ?? contest.isDone(this.tdoc)) && !this.tsdoc?.attend) {
                    throw new ContestNotAttendedError(tid);
                }
                if (
                    contest.isDone(this.tdoc) &&
                    !allowsPostContestView(this.tdoc) &&
                    !canManageContest &&
                    !canEditHomeworkDocument(this.user, this.tdoc) &&
                    !detailStudentHasActiveRound
                ) {
                    throw new ValidationError('contest', null, localizedErrorText`比赛结束后不能查看题目。`);
                }
                if (postContestProblemMode === 'none') throw new ProblemNotFoundError(domainId, pid);
                // File management, statistics and other handlers also inherit this preparation.
                const opensPaper = (this.constructor === ProblemDetailHandler && this.request.method === 'get')
                    || (this instanceof ProblemSubmitHandler && this.canSubmitLoadedProblem);
                if (studentEntry && postContestProblemMode !== 'correction' && contest.getParticipationMode(this.tdoc) === 'individual'
                    && hasTeachPaperScores(this.tdoc.rule, this.tdoc.setConfig?.settings.codePolicy)
                    && contestMembershipUsesContainerFace(this.tdoc, this.tsdoc, false, detailNow, detailOpenOptions)) {
                    if (opensPaper) await openLegacyPaperOnEntry(domainId, this.tdoc, this.tsdoc, this.user._id, contest);
                    if (this.tdoc.setConfig || this.tsdoc.startAt instanceof Date) this.studentPaper = this.tdoc;
                }
            }
            // Delete problem-related info in contest mode
            if (this.pdoc.tag) this.pdoc.tag.length = 0;
            delete this.pdoc.nAccept;
            delete this.pdoc.nSubmit;
            if (!this.tdoc.setConfig || !readStoredSetConfig(this.tdoc).settings.experience?.showDifficulty) delete this.pdoc.difficulty;
            delete this.pdoc.stats;
            delete this.pdoc.origStat;
            delete this.pdoc.knowledgeMapId;
            delete this.pdoc.knowledgeNodeIds;
            delete this.pdoc.reactions;
        }
        let ddoc = this.domain;
        if (this.pdoc.reference) {
            ddoc = await domain.get(this.pdoc.reference.domainId);
            const pdoc = await problem.get(this.pdoc.reference.domainId, this.pdoc.reference.pid);
            if (!ddoc || !pdoc) throw new ProblemNotFoundError(this.pdoc.reference.domainId, this.pdoc.reference.pid);
            this.pdoc.config = pdoc.config;
            this.pdoc.additional_file = pdoc.additional_file;
        }
        if (typeof this.pdoc.config !== 'string') {
            let baseLangs;
            const t = [];
            if (this.pdoc.config.langs) t.push(this.pdoc.config.langs);
            if (ddoc.langs) {
                t.push(
                    ddoc.langs
                        .split(',')
                        .map((i) => i.trim())
                        .filter((i) => i),
                );
            }
            if (this.domain.langs) {
                t.push(
                    this.domain.langs
                        .split(',')
                        .map((i) => i.trim())
                        .filter((i) => i),
                );
            }
            if (this.virtualAttempt?.snapshot.langs.length) t.push(this.virtualAttempt.snapshot.langs);
            else if (this.tdoc?.langs?.length) t.push(this.tdoc.langs);
            if (this.pdoc.config.type === 'remote_judge') {
                const p = this.pdoc.config.subType;
                const dl = Object.keys(setting.langs).filter((i) => i.startsWith(`${p}.`) || setting.langs[i].validAs[p]);
                if (setting.langs[p]) dl.push(p);
                baseLangs = dl;
            } else {
                const needHiddenLangs = flattenDeep(t).length;
                baseLangs = Object.keys(setting.langs).filter((i) =>
                    needHiddenLangs ? !setting.langs[i].remote : !setting.langs[i].remote && !setting.langs[i].hidden,
                );
            }
            this.pdoc.config.langs = ['objective', 'submit_answer'].includes(this.pdoc.config.type) ? ['_'] : intersection(baseLangs, ...t);
        }
        await this.ctx.parallel('problem/get', this.pdoc, this);
        if (this.shouldLoadPracticePolicy) {
            if (this.virtualAttempt && (practiceContainerKind || practiceContainerId || practiceScopeKind || practiceScopeId)) {
                throw new ValidationError('virtual', null, localizedErrorText`比赛或 VP 提交不能使用真实性训练上下文`);
            }
            this.practicePageContext = this.virtualAttempt
                ? undefined
                : await this.resolvePracticePageContext(practiceContainerKind, practiceContainerId, practiceScopeKind, practiceScopeId, practicePreview);
            this.practiceEnforcement = undefined;
            if (
                !this.practicePageContext?.controlled &&
                !this.practicePageContext?.bypassed &&
                canApplyInheritedPracticeEnforcement({ virtualAttempt: this.virtualAttempt, tdoc: this.tdoc })
            ) {
                this.practiceEnforcement = await resolveInheritedPracticeEnforcement({
                    domainId: this.pdoc.domainId,
                    user: this.user,
                    pid: this.pdoc.docId,
                });
                if (inheritedPracticeEnforcementIsActive(this.practiceEnforcement)) {
                    logger.info(
                        'Inherited practice enforcement applied domain=%s uid=%d pid=%d paste=%s ideOnly=%s stage=problem-entry result=success',
                        this.pdoc.domainId,
                        this.user._id,
                        this.pdoc.docId,
                        this.practiceEnforcement.prohibitExternalCodeInjection,
                        this.practiceEnforcement.removeIndependentSubmitForm,
                    );
                }
            }
        }
        [this.psdoc, this.udoc] = await Promise.all([
            this.shouldLoadProblemStatus ? problem.getStatus(this.pdoc.domainId, this.pdoc.docId, this.user._id) : Promise.resolve(null),
            !tid && this.shouldLoadProblemOwner ? user.getById(this.pdoc.domainId, this.pdoc.owner) : Promise.resolve(null),
        ]);
        const postContestPracticeActive = !this.virtualAttempt && postContestProblemMode === 'correction';
        const buildNavigation = async () => {
            let navigation = this.tdoc ? await projectCurrentSetTdoc(this.tdoc, this.user._id, canManageContest, this.tsdoc) : this.tdoc;
            // Practice keeps today's statement and files, but the letters still refer to the issued paper.
            if (
                studentEntry &&
                postContestPracticeActive &&
                (this.request?.method || 'get').toLowerCase() === 'get' &&
                hasIndividualPaper(this.tdoc)
            ) {
                const { legacyWorkspacePaper, issuedProblemOrder } = require('../lib/issued-workspace') as typeof import('../lib/issued-workspace');
                const paper = await legacyWorkspacePaper(this.tdoc, this.user._id, this.tsdoc);
                if (paper) navigation = { ...navigation, pids: issuedProblemOrder(paper, navigation.pids) };
            }
            return navigation;
        };
        if (!this.shouldHydrateProblemDetail) {
            if (this instanceof ProblemSubmitHandler && (this.request?.method || 'get').toLowerCase() !== 'post') {
                const responsePdoc = await this.buildClientSafeResponsePdoc({ canManageContest });
                const navigation = await buildNavigation();
                this.response.body = {
                    pdoc: responsePdoc,
                    title: this.pdoc.title,
                    tdoc: navigation,
                    canSubmitProblem: this.canSubmitLoadedProblem,
                    ...(examAttempt ? { examAttempt } : {}),
                    ...(this.practicePageContext ? { practiceIntegrity: this.practicePageContext } : {}),
                    ...(inheritedPracticeEnforcementIsActive(this.practiceEnforcement) ? { practiceEnforcement: this.practiceEnforcement } : {}),
                    ...(this.virtualAttempt ? { virtualContestActive: true } : {}),
                };
                if (this.virtualAttempt) this.response.addHeader('Cache-Control', 'no-store');
                if (this.tdoc && this.tsdoc) {
                    const fields = ['attend', 'startAt'];
                    if (this.tdoc.duration) fields.push('endAt');
                    if (!this.tdoc.setConfig && (await contest.canShowSelfRecordForUser.call(this, this.tdoc, true))) fields.push('detail');
                    this.response.body.tsdoc = pick(this.tsdoc, fields);
                }
                this.UiContext.extraTitleContent = this.pdoc.title;
            } else if (this instanceof ProblemFilesHandler && this.response.body) {
                this.response.body.canEditProblem = this.computeCanEditLoadedProblem();
            }
            return;
        }
        const [scnt, dcnt, authorUdocs, dataContributorUdocs, knowledgeDetail, virtualOwner] = await Promise.all([
            solution.count(this.pdoc.domainId, { parentId: this.pdoc.docId }),
            discussion.count(this.pdoc.domainId, { parentId: this.pdoc.docId }),
            tid ? Promise.resolve([]) : problemAuthorUsers(this.pdoc, this.udoc),
            tid ? Promise.resolve([]) : problemDataContributorUsers(this.pdoc),
            !tid && this.knowledgeNodeIdsForDetail.length ? this.loadVisibleKnowledgeDetail(this.knowledgeNodeIdsForDetail) : Promise.resolve(null),
            !tid
                ? getVirtualAccountByUid(this.pdoc.owner).then((view) => (view ? toVirtualAccountSummary(view) : null))
                : Promise.resolve(null),
        ]);
        const knowledgeMapView = knowledgeDetail?.view ?? null;
        const responsePdoc = await this.buildClientSafeResponsePdoc({ knowledgeDetail, canManageContest });
        const ordinaryProgramming = !tid && !this.virtualAttempt && effectiveProblemKind(this.pdoc) === 'programming';
        let contestSelfStatus: { rid: string; status: number } | null | undefined;
        if (
            tid &&
            this.tdoc &&
            !this.tdoc.setConfig &&
            this.tsdoc &&
            examShowsVerdict(this.tdoc) &&
            (await contest.canShowSelfRecordForUser.call(this, this.tdoc, true))
        ) {
            let journal = this.tsdoc.journal;
            if (contest.getParticipationMode(this.tdoc) === 'team') {
                const team = await contestTeam.getTeamByMember(this.pdoc.domainId, this.tdoc.docId, this.user._id);
                const teamStatus = team ? await contestTeamStatus.get(this.pdoc.domainId, this.tdoc.docId, team.teamId) : null;
                journal = teamStatus?.journal;
            }
            const snapshot = buildLatestContestProblemStatusByPid(Array.isArray(journal) ? journal : [], [this.pdoc.docId])[this.pdoc.docId] || null;
            contestSelfStatus = snapshot ? { rid: String(snapshot.rid), status: snapshot.status } : null;
        }
        const personalPracticePsdoc = postContestPracticeActive
            ? buildPersonalPracticeStatusByPid(
                  await record
                      .getMulti(this.pdoc.domainId, buildPersonalPracticeRecordQuery(this.user._id, [this.pdoc.docId]))
                      .project<PersonalPracticeRecord>({
                          _id: 1,
                          pid: 1,
                          status: 1,
                          contest: 1,
                          contestTeamId: 1,
                          hackTarget: 1,
                          input: 1,
                      })
                      .toArray(),
                  [this.pdoc.docId],
                  this.tdoc.beginAt,
                  this.tdoc.endAt,
              )[this.pdoc.docId] || null
            : null;
        let mode = 'normal';
        if (this.virtualAttempt) mode = 'contest';
        else if (tid) {
            if (postContestProblemMode) mode = postContestProblemMode;
            else if (!this.tsdoc?.attend) mode = 'view';
            else if (!contest.isDone(this.tdoc)) mode = 'contest';
            else if (problem.canViewBy(this.pdoc, this.user)) mode = 'correction';
            else mode = 'none';
        }
        let antiAiMarkerView: Awaited<ReturnType<typeof problem.getAntiAiMarkerClientView>>;
        if (this.practicePageContext?.controlled && this.practicePageContext.policy?.antiAiCopyInjection) {
            try {
                antiAiMarkerView = await problem.getAntiAiMarkerClientView(this.pdoc.domainId, this.pdoc.docId, this.pdoc);
            } catch (error) {
                logger.error(
                    'Anti AI marker serialization rejected domain=%s pid=%d uid=%d stage=detail-serialize result=denied error=%o',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    this.user._id,
                    error,
                );
                throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记数据无效，请联系题目维护者`);
            }
        }
        const navigation = await buildNavigation();
        const ownerUdoc = tid && this.tdoc.owner !== this.pdoc.owner ? await user.getById(this.pdoc.domainId, this.tdoc.owner) : null;
        const canEditProblem = this.computeCanEditLoadedProblem();
        this.response.body = {
            pdoc: responsePdoc,
            udoc: tid ? null : this.udoc,
            authorUdocs,
            dataContributorUdocs,
            virtualOwner: tid ? null : virtualOwner,
            knowledgeMapView: tid ? null : knowledgeMapView,
            psdoc: !tid
                ? ordinaryProgramming
                    ? this.psdoc
                    : this.psdoc
                      ? { ...this.psdoc, reaction: undefined }
                      : this.psdoc
                : personalPracticePsdoc,
            title: this.pdoc.title,
            solutionCount: scnt,
            discussionCount: dcnt,
            tdoc: navigation,
            owner_udoc: ownerUdoc,
            mode,
            postContestPracticeActive,
            ...(examAttempt ? { examAttempt } : {}),
            ...(contestSelfStatus !== undefined ? { contestSelfStatus } : {}),
            ...(antiAiMarkerView ? { antiAiMarkerView } : {}),
            canPreviewSubjective: effectiveProblemKind(this.pdoc) === SUBJECTIVE_KIND && problem.canMaintainProblem(this.user, this.pdoc),
            canSubmitProblem: this.canSubmitLoadedProblem,
            canRejudgeProblem: !tid && !this.virtualAttempt && this.user.hasPerm(PERM.PERM_REJUDGE_PROBLEM),
            canEditProblem,
            canViewProblemData: canViewDataForProblem(this.user, this.pdoc),
            canViewSelfCheck:
                typeof problem.canViewProblemSelfCheck === 'function' ? problem.canViewProblemSelfCheck(this.user, this.pdoc) : false,
            canArchiveProblem: !tid && !this.virtualAttempt && problem.canArchiveProblem(this.user, this.pdoc),
            ...(this.practicePageContext ? { practiceIntegrity: this.practicePageContext } : {}),
            ...(inheritedPracticeEnforcementIsActive(this.practiceEnforcement) ? { practiceEnforcement: this.practiceEnforcement } : {}),
            ...(this.virtualAttempt
                ? {
                      virtualContestActive: true,
                      virtualAttemptId: this.virtualAttempt._id,
                      virtualRemainingMs: Math.max(0, this.virtualAttempt.endAt.getTime() - Date.now()),
                      solutionCount: 0,
                      discussionCount: 0,
                  }
                : {}),
        };
        if (this.virtualAttempt) this.response.addHeader('Cache-Control', 'no-store');
        if (this.tdoc && this.tsdoc) {
            const fields = ['attend', 'startAt'];
            if (this.tdoc.duration) fields.push('endAt');
            if (!this.tdoc.setConfig && (await contest.canShowSelfRecordForUser.call(this, this.tdoc, true))) fields.push('detail');
            this.response.body.tsdoc = pick(this.tsdoc, fields);
        }
        this.response.template = 'problem_detail.html';
        this.UiContext.extraTitleContent = this.pdoc.title;
    }

    /** Counts match TrainingDetailHandler. Stage access is not re-checked; context resolution already authorized this read. */
    private async attachPracticeBar() {
        const context = this.practicePageContext;
        if (!context || context.bypassed) return;
        const { entry } = context;
        if (entry.containerKind !== 'problemSet' || entry.scopeKind !== 'stage') return;
        const domainId = this.pdoc.domainId;
        const tdoc = await training.get(domainId, new ObjectId(entry.containerId));
        const pids = problemSetIntroPids(tdoc);
        const pdict = await getVisibleReferencedProblems(domainId, pids, this.user);
        const exist = pids.filter((pid) => pdict[pid]?.docId);
        const [psdict, publishedIntegrity] = await Promise.all([
            problem.getListStatus(domainId, this.user._id, exist),
            practiceIntegrityService.getLatestPublished(domainId, 'problemSet', tdoc.docId),
        ]);
        const contextualDoneByScope = publishedIntegrity
            ? await contextualCompletionService.getCompletedByScope(domainId, this.user._id, 'problemSet', tdoc.docId)
            : null;
        const intro = serializeProblemSetIntro(
            tdoc,
            { accessible: true, stageAccess: 'all' },
            {
                psdict,
                publishedIntegrity,
                contextualDoneByScope,
                selfContextualDoneByScope: null,
            },
        );
        const stage = trainingNodeById(tdoc.dag, entry.scopeId);
        if (!stage) {
            logger.error(
                'practice bar rejected domain=%s uid=%d tid=%s stage=%d pid=%d reason=stage_missing',
                domainId,
                this.user._id,
                entry.containerId,
                entry.scopeId,
                this.pdoc.docId,
            );
            throw new ValidationError('practiceScopeId', null, localizedErrorText`练习阶段不存在`);
        }
        const visiblePids = new Set(stage.pids.filter((pid) => pdict[pid]?.docId));
        const bar = buildPracticeBar({
            title: tdoc.title,
            tid: entry.containerId,
            stage,
            pid: this.pdoc.docId,
            visiblePids,
            doneCount: intro.completedProblemCount,
            totalCount: intro.totalProblemCount,
            detailUrl: this.url('training_detail', { tid: entry.containerId }),
            problemUrl: (pid) => {
                const base = this.url('problem_detail', { pid });
                const practiceQuery = new URLSearchParams({
                    practiceContainerKind: entry.containerKind,
                    practiceContainerId: entry.containerId,
                    practiceScopeKind: entry.scopeKind,
                    practiceScopeId: String(entry.scopeId),
                });
                return `${base}${base.includes('?') ? '&' : '?'}${practiceQuery.toString()}`;
            },
        });
        if (!bar) {
            logger.info(
                'practice bar skipped domain=%s uid=%d tid=%s stage=%d pid=%d reason=not_in_stage',
                domainId,
                this.user._id,
                entry.containerId,
                entry.scopeId,
                this.pdoc.docId,
            );
            return;
        }
        this.response.body.practiceBar = bar;
    }

    /** Apply the edition only to the student projection. Submission validation still reads the original problem. */
    protected async restoreStudentQuestion() {
        if (!this.tdoc || this.virtualAttempt) return;
        const { pdoc } = this.response.body;
        let edition: WorkspaceEdition | undefined;
        if (this.studentPaper) {
            const { restoreWorkspaceQuestion } = require('../lib/issued-workspace') as typeof import('../lib/issued-workspace');
            const navigation = { ...this.response.body.tdoc };
            edition = await restoreWorkspaceQuestion(this.studentPaper, this.user._id, this.tsdoc, pdoc, navigation);
            this.response.body.tdoc = navigation;
            this.response.body.title = pdoc.title;
            this.UiContext.extraTitleContent = pdoc.title;
        }
        const origins = edition?.views ? undefined : await statementFileOrigins(this.domain._id, [pdoc]);
        projectWorkspaceFileUrls(this, pdoc, this.tdoc.docId, false, edition, origins);
    }

    private rewriteStandaloneFiles(tid?: ObjectId, pjax?: boolean) {
        const files = new Set(this.pdoc.additional_file?.map(({ name }) => name));
        const rewriteFileUrls = (source: string) => {
            const replacements: AntiAiMarkerSourceReplacement[] = [];
            const content = mapPaperLinks(source, (url, offset) => {
                if (!url.startsWith('file://')) return url;
                const filename = paperAttachmentName(url, 'file://');
                if (!filename || !files.has(filename)) return url;
                const { query: search, hash } = statementFileSearch(url);
                if (tid) search.set('tid', String(tid));
                if (this.virtualAttempt) search.set('virtual', '1');
                const replacement = `./${this.pdoc.docId}/file/${encodeStatementFilename(filename)}${search.size ? `?${search}` : ''}${hash}`;
                replacements.push({ start: offset, end: offset + url.length, replacementLength: replacement.length });
                return replacement;
            });
            return { content, replacements };
        };
        const { pdoc } = this.response.body;
        const rewrite = (text: string) => rewriteFileUrls(text).content;
        const contentRewritten = files.size > 0 && (!this.request.json || Boolean(pjax));
        const descriptorsRewritten = files.size > 0;
        if (files.size) {
            if (!this.request.json || pjax) pdoc.content = mapStatementLanguages(pdoc.content, rewrite);
            rewriteStatementDescriptors(pdoc, rewrite);
        }
        const antiAiMarkerView = this.response.body.antiAiMarkerView;
        if (antiAiMarkerView && descriptorsRewritten) {
            try {
                const sources = statementSourcesForAntiAiMarkers(this.pdoc);
                const replacementsByPath = new Map<string, AntiAiMarkerSourceReplacement[]>();
                for (const marker of antiAiMarkerView.markers) {
                    const isContentMarker = marker.path === 'content' || marker.path.startsWith('content.');
                    if (isContentMarker ? !contentRewritten : !descriptorsRewritten) continue;
                    let replacements = replacementsByPath.get(marker.path);
                    if (!replacements) {
                        const source = sources.get(marker.path);
                        if (source === undefined) throw new TypeError(`anti AI marker source is unavailable: ${marker.id}`);
                        replacements = rewriteFileUrls(source).replacements;
                        replacementsByPath.set(marker.path, replacements);
                    }
                    marker.offset = remapAntiAiMarkerOffset(marker.offset, replacements);
                }
            } catch (error) {
                logger.error(
                    'Anti AI marker attachment remap rejected domain=%s pid=%d uid=%d stage=detail-attachment-remap result=denied error=%o',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    this.user._id,
                    error,
                );
                throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记数据无效，请联系题目维护者`);
            }
        }
    }

    @query('tid', Types.ObjectId, true)
    @query('pjax', Types.Boolean)
    async get(...args: any[]) {
        if (this.tdoc && !this.virtualAttempt) await this.restoreStudentQuestion();
        else this.rewriteStandaloneFiles(args[1], args[2]);
        this.response.body.page_name = this.tdoc
            ? this.tdoc.rule === 'homework'
                ? 'homework_detail_problem'
                : 'contest_detail_problem'
            : 'problem_detail';
        if (args[2]) {
            const data = { pdoc: this.response.body.pdoc, tdoc: this.response.body.tdoc };
            this.response.body = {
                title: this.renderTitle(this.response.body.page_name),
                fragments: [{ html: await this.renderHTML('partials/problem_description.html', data) }],
                raw: data,
            };
        }
        if (!this.response.body.tdoc) {
            if (this.psdoc?.rid) {
                const recent = await record.get(this.pdoc.domainId, this.psdoc.rid);
                if (recent && !recent.setPractice) this.response.body.rdoc = recent;
            }
            const canEditContest = this.user.hasPerm(PERM.PERM_EDIT_CONTEST);
            const canBrowseAssignRestricted = canBrowseAssignRestrictedContests(this.user);
            const participantScope = await contest.resolveContestListParticipantScope(
                this.pdoc.domainId,
                this.user._id,
                canBrowseAssignRestricted,
                contest.parentSchoolIdsFromUser(this.user),
            );
            let teacherScope: ReturnType<typeof loadTeacherContainerScope> | undefined;
            const projectRelatedContests = async (tdocs: Awaited<ReturnType<typeof contest.getRelated>>) => {
                const visible = [];
                for (const tdoc of tdocs) {
                    if (contestViewerClass(this.user, tdoc.rule) === 'teacher') {
                        teacherScope ??= loadTeacherContainerScope(String(this.domain?._id), this.user._id);
                        if (teacherSeesContest(await teacherScope, tdoc)) visible.push(tdoc);
                        continue;
                    }
                    if (contest.isListVisibleToUser(tdoc, this.user._id, this.user.group, canBrowseAssignRestricted, participantScope)) {
                        visible.push(tdoc);
                    }
                }
                if (!visible.length) return visible;
                const tsdict = await contest.getListStatus(
                    this.pdoc.domainId,
                    this.user._id,
                    visible.map((tdoc) => tdoc.docId),
                );
                return visible.map((tdoc) =>
                    projectStudentContestTdoc(tdoc, tsdict[tdoc.docId.toHexString()], canEditContest || this.user.own(tdoc)),
                );
            };
            [this.response.body.ctdocs, this.response.body.htdocs] = await Promise.all([
                contest.getRelated(this.pdoc.domainId, this.pdoc.docId).then(projectRelatedContests),
                contest.getRelated(this.pdoc.domainId, this.pdoc.docId, 'homework').then(projectRelatedContests),
            ]);
        }
        await this.attachPracticeBar();
    }

    async postRejudge() {
        const domainId = this.pdoc.domainId;
        this.checkPerm(PERM.PERM_REJUDGE_PROBLEM);
        if (this.tdoc) {
            logger.warn(
                'Whole-problem rejudge rejected domain=%s contest=%s pid=%d actor=%d stage=context-gate result=denied',
                domainId,
                this.tdoc.docId,
                this.pdoc.docId,
                this.user._id,
            );
            throw new ValidationError('tid', null, localizedErrorText`整题重测仅支持从题目详情页执行`);
        }
        if (!this.pdoc.config || typeof this.pdoc.config === 'string') throw new ProblemConfigError();
        const candidates = await record
            .getMulti(domainId, {
                pid: this.pdoc.docId,
                contest: { $nin: [record.RECORD_GENERATE, record.RECORD_PRETEST, record.RECORD_VERIFY] },
                virtualAttemptId: { $exists: false },
                status: { $ne: STATUS.STATUS_CANCELED },
                'files.hack': { $exists: false },
                manualPending: { $ne: true },
                manualGrade: { $exists: false },
            })
            .project<RejudgeRecordCandidate>({ _id: 1, contest: 1, setRoundId: 1 })
            .toArray();
        const { eligible: rdocs, skippedEndedContest, skippedLockedLegacy } = await filterRejudgeRecords(
            domainId,
            candidates,
            { skipEndedContests: true },
        );
        if (rdocs.length) {
            const priority = await record.submissionPriority(this.user._id, -10000 - rdocs.length * 5 - 50);
            await record.reset(
                domainId,
                rdocs.map((rdoc) => rdoc._id),
                true,
            );
            await Promise.all([
                record.judge(
                    domainId,
                    rdocs.filter((i) => i.contest).map((i) => i._id),
                    priority,
                    { detail: false },
                    { rejudge: true },
                ),
                record.judge(
                    domainId,
                    rdocs.filter((i) => !i.contest).map((i) => i._id),
                    priority,
                    {},
                    { rejudge: true },
                ),
            ]);
        }
        logger.info(
            'Whole-problem rejudge queued domain=%s pid=%d actor=%d count=%d skippedEndedContest=%d skippedLockedLegacy=%d result=success',
            domainId,
            this.pdoc.docId,
            this.user._id,
            rdocs.length,
            skippedEndedContest,
            skippedLockedLegacy,
        );
        await oplog.log(this, 'problem.rejudge.all', {
            pid: this.pdoc.docId,
            count: rdocs.length,
            skippedEndedContest,
            skippedLockedLegacy,
            result: 'success',
        });
        this.back({
            ok: true,
            rejudged: rdocs.length,
            ...(skippedEndedContest > 0 ? { skippedEndedContest } : {}),
            ...(skippedLockedLegacy > 0 ? { skippedLockedLegacy } : {}),
        });
    }

    async postDelete() {
        await assertProblemWriteCapability(this, this.pdoc, problem.canDeleteProblem(this.user, this.pdoc), 'hard-delete', 'hard-delete');
        const tdocs = await contest.getRelated(this.pdoc.domainId, this.pdoc.docId);
        if (tdocs.length) throw new ProblemAlreadyUsedByContestError(this.pdoc.docId, tdocs[0]._id);
        await problem.delAuthorized(this.pdoc.domainId, this.pdoc.docId, this.user);
        this.response.redirect = this.url('problem_main');
    }

    @param('star', Types.Boolean)
    async postStar(_domainId: string, star: boolean) {
        await problem.setStar(this.pdoc.domainId, this.pdoc.docId, this.user._id, star);
        this.back({ star });
    }

    @param('reaction', Types.String, true)
    async postReaction(_domainId: string, reaction = '') {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (this.tdoc || this.virtualAttempt || this.args.tid) {
            logger.warn(
                'Problem reaction rejected domain=%s pid=%d uid=%d stage=contest-or-virtual result=denied',
                this.pdoc.domainId,
                this.pdoc.docId,
                this.user._id,
            );
            throw new ValidationError('reaction', null, localizedErrorText`比赛和考试中不能对题目反应`);
        }
        try {
            const result = await problem.setReaction(this.pdoc.domainId, this.pdoc.docId, this.user._id, reaction);
            this.back({ reaction: result.reaction, reactions: result.reactions });
        } catch (error) {
            if (error instanceof TypeError) {
                logger.warn(
                    'Problem reaction rejected domain=%s pid=%d uid=%d stage=parse result=denied error=%s',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    this.user._id,
                    error.message,
                );
                throw new ValidationError('reaction', null, localizedErrorText`反应无效`);
            }
            throw error;
        }
    }
}

export class ProblemSubmitHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    protected get shouldLoadPracticePolicy(): boolean {
        return true;
    }

    private async assertContestSubmissionContext(tid?: ObjectId) {
        if (!tid && this.tdoc) throw new ValidationError('tid');
        if (!tid) return;
        if (
            !this.tdoc ||
            String(this.tdoc.docId) !== String(tid) ||
            (!this.virtualAttempt &&
                !(await canAccessExamAwareContestProblem(
                    this.tdoc,
                    this.tsdoc,
                    this.pdoc.docId,
                    this.user.own(this.tdoc) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                    this.user._id,
                )))
        ) {
            throw new ContestNotFoundError(this.pdoc.domainId, tid);
        }
    }

    private async withSubmissionAttempt<T>(tid: ObjectId | undefined, write: () => Promise<T>): Promise<T> {
        if (!tid || !hasIndividualPaper(this.tdoc)) return write();
        if (this.tsdoc?.attend !== 1 || !isExamPaperStarted(this.tsdoc)) {
            throw new ValidationError('tid', null, localizedErrorText`请先进入题目集开始作答，再提交答案。`);
        }
        if (this.tdoc.rule !== 'exam') return write();
        const { domainId, docId: pid } = this.pdoc;
        const uid = this.user._id;
        return withContestTeamReadBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, participantKey(uid), async () => {
            const [current, latest] = await Promise.all([contest.get(domainId, tid), contest.getStatus(domainId, tid, uid)]);
            const expected = this.request?.query?.examAttempt;
            if (!current || current.rule !== 'exam' || !hasIndividualPaper(current) || latest?.attend !== 1
                || !isSameExamAttempt(this.tsdoc, latest) || isExamPaperFinalized(latest)
                || (expected !== undefined && expected !== legacyExamAttemptTag(latest))
                || !await canAccessExamAwareContestProblem(current, latest, pid, false, uid)) {
                logger.warn('Exam problem submission rejected domain=%s tid=%s uid=%d pid=%d reason=attempt_changed', domainId, tid, uid, pid);
                throw new ValidationError('round', null, localizedErrorText`本轮考试已结束或试卷已改变，请重新打开题目集。`);
            }
            if (!contest.isOngoing(current, latest)) throw new ContestNotLiveError(tid);
            return write();
        }));
    }

    private rejectPracticeContext(error: unknown): never {
        if (!(error instanceof PracticeIntegrityContextError)) throw error;
        if (error.reason === 'expired') {
            throw new ValidationError('practiceContextId', null, localizedErrorText`真实性训练上下文已过期，请返回课程或题集重新进入题目`);
        }
        if (error.reason === 'identity_mismatch' || error.reason === 'scope_container_mismatch') {
            throw new ValidationError('practiceContextId', null, localizedErrorText`真实性训练上下文与当前提交不匹配`);
        }
        throw new ValidationError('practiceContextId', null, localizedErrorText`真实性训练上下文无效，请返回课程或题集重新进入题目`);
    }

    private async resolvePracticeContext(practiceContextId: string, tid?: ObjectId): Promise<TrustedPracticeContextReference | undefined> {
        if (!practiceContextId) return undefined;
        if (tid || this.tdoc) throw new ValidationError('practiceContextId', null, localizedErrorText`比赛或 VP 提交不能使用真实性训练上下文`);
        const domainId = this.pdoc.domainId;
        const canonicalContextId = /^[0-9a-f]{24}$/i.test(practiceContextId) ? practiceContextId.toLowerCase() : 'invalid';
        let rejectionReason = canonicalContextId === 'invalid' ? 'invalid-context-id' : 'context-read-failed';
        try {
            if (canonicalContextId === 'invalid') throw new PracticeIntegrityContextError('invalid_context_id');
            const context = await practiceIntegrityService.assertSubmissionContext({
                contextId: canonicalContextId,
                domainId,
                uid: this.user._id,
                pid: this.pdoc.docId,
            });
            await assertPracticeContextAccess({
                domainId,
                user: this.user,
                handler: this,
                targets: context.revisions,
                pid: this.pdoc.docId,
                mode: context.mode,
                setRejectionReason: (reason) => {
                    rejectionReason = reason;
                },
            });
            const reference = trustedPracticeContextReference(context);
            logger.info(
                'Practice context accepted for submission domain=%s contextId=%s uid=%d container=%s/%s scope=%s/%d pid=%d revisions=%o stage=submit-gate result=success',
                domainId,
                reference.contextId,
                this.user._id,
                reference.containerKind,
                reference.containerId,
                reference.scopeKind,
                reference.scopeId,
                this.pdoc.docId,
                reference.targets.map((target) => `${target.containerKind}:${target.containerId}:${target.revision}`),
            );
            return reference;
        } catch (error) {
            const reason = error instanceof PracticeIntegrityContextError ? error.reason : rejectionReason;
            logger.warn(
                'Practice context rejected for submission domain=%s contextId=%s uid=%d pid=%d stage=submit-gate reason=%s result=rejected',
                domainId,
                canonicalContextId,
                this.user._id,
                this.pdoc.docId,
                reason,
            );
            this.rejectPracticeContext(error);
        }
    }

    @param('tid', Types.ObjectId, true)
    async prepare(_domainId: string, tid?: ObjectId) {
        if (tid && this.staffSchoolContestView && !this.tsdoc?.attend) throw new ContestNotAttendedError(tid);
        if (!this.canSubmitLoadedProblem) {
            logger.warn(
                'Problem submit rejected domain=%s container=%s pid=%d actor=%d stage=submit-prepare result=denied',
                this.pdoc.domainId,
                tid || '-',
                this.pdoc.docId,
                this.user._id,
            );
            throw new PermissionError(PERM.PERM_SUBMIT_PROBLEM);
        }
        await this.assertContestSubmissionContext(tid);
        if (this.tdoc?.setConfig) await assertSetCapability(this.tdoc, this.user, 'answer');
        if (this.virtualAttempt) {
            await virtualContestService.assertActiveForUser(this.pdoc.domainId, this.virtualAttempt._id, this.user._id, this.pdoc.docId);
        } else {
            const submitNow = new Date();
            const submitAfterDeadline = tid && this.tdoc
                ? await examControlModel().resolveContestAfterDeadlineState(this.pdoc.domainId, this.tdoc.docId, submitNow, this.tdoc, { latch: false })
                : null;
            const submitStudentHasActiveRound = tid && this.tdoc
                && !contest.isNotStarted(this.tdoc)
                && (contest.isDone(this.tdoc) || contest.isDone(this.tdoc, this.tsdoc) || !contest.isOngoing(this.tdoc, this.tsdoc))
                ? await examControlModel().hasActiveExtendedRoundForUser(this.tdoc, this.user._id, submitNow)
                : false;
            if (tid && this.tdoc && contest.isDone(this.tdoc) && !submitStudentHasActiveRound) {
                if (!allowsPostContestView(this.tdoc)) {
                    throw new ValidationError('contest', null, localizedErrorText`比赛结束后不能查看题目。`);
                }
                if (!allowsPostContestSubmit(this.tdoc) || !allowsPostContestPractice(this.tdoc)) {
                    throw new ValidationError('contest', null, localizedErrorText`比赛结束后不能提交。`);
                }
            }
            const postContestPractice =
                !!tid && effectiveProblemKind(this.pdoc) !== SUBJECTIVE_KIND && canUsePostContestPractice(this.tdoc, this.tsdoc, submitNow, {
                    afterDeadlineOpen: submitAfterDeadline?.open,
                    afterDeadlineAt: submitAfterDeadline ? (submitAfterDeadline.latestBlockingDeadline ?? submitAfterDeadline.bufferEndAt) : null,
                });
            if (
                tid &&
                !postContestPractice &&
                !contest.isOngoing(this.tdoc, this.tsdoc) &&
                !submitStudentHasActiveRound &&
                !homeworkManagerBeforePersonalStart(this.user, this.tdoc, this.tsdoc)
            ) {
                throw new ContestNotLiveError(this.tdoc.docId);
            }
        }
        if (effectiveProblemKind(this.pdoc) === SUBJECTIVE_KIND && (!tid || !this.tdoc || !['exam', 'homework', 'oi'].includes(this.tdoc.rule))) {
            throw new ValidationError('rule', null, localizedErrorText`主观题仅允许在 exam、homework 或 oi 容器中提交`);
        }
        if (typeof this.pdoc.config === 'string') throw new ProblemConfigError();
        if (this.pdoc.config.langs && !this.pdoc.config.langs.length) throw new ProblemConfigError();
        const kind = effectiveProblemKind(this.pdoc);
        if (['program_fill', 'function'].includes(kind)) {
            try {
                const rawPdoc = await problem.get(this.pdoc.domainId, this.pdoc.docId, undefined, true);
                if (!rawPdoc) throw new ProblemNotFoundError(this.pdoc.domainId, this.pdoc.docId);
                problem.assertProblemReadyForUse(rawPdoc, { actor: this.user._id, stage: 'submit-prepare' });
            } catch (error) {
                logger.error(
                    'Structured submit prepare rejected domain=%s container=%s pid=%d kind=%s revision=%s uid=%d error=%o',
                    this.pdoc.domainId,
                    tid || '-',
                    this.pdoc.docId,
                    kind,
                    this.pdoc.structureRevision,
                    this.user._id,
                    error,
                );
                throw new ProblemConfigError();
            }
        }
    }

    async get() {
        const problemKind = effectiveProblemKind(this.pdoc);
        const structuredIde = ['program_fill', 'function'].includes(problemKind);
        const ideOnly =
            (this.practicePageContext?.controlled && this.practicePageContext.policy?.removeIndependentSubmitForm === true) ||
            this.practiceEnforcement?.removeIndependentSubmitForm === true;
        if (ideOnly && !structuredIde) {
            logger.warn(
                'Independent submit page rejected domain=%s contextId=%s uid=%d pid=%d stage=submit-page reason=ide-only result=rejected',
                this.pdoc.domainId,
                this.practicePageContext?.contextId || '-',
                this.user._id,
                this.pdoc.docId,
            );
            throw new ValidationError('practiceContext', null, localizedErrorText`当前真实性训练只能使用题面内的 Krypton IDE 提交`);
        }
        await this.restoreStudentQuestion();
        this.response.template = 'problem_submit.html';
        if (this.practicePageContext) this.response.body.practiceIntegrity = this.practicePageContext;
        if (inheritedPracticeEnforcementIsActive(this.practiceEnforcement)) this.response.body.practiceEnforcement = this.practiceEnforcement;
        const langRange =
            typeof this.pdoc.config === 'object' && this.pdoc.config.langs
                ? Object.fromEntries(this.pdoc.config.langs.map((i) => [i, setting.langs[i]?.display || i]))
                : setting.SETTINGS_BY_KEY.codeLang.range;
        this.response.body.langRange = langRange;
        this.response.body.page_name = this.tdoc
            ? this.tdoc.rule === 'homework'
                ? 'homework_detail_problem_submit'
                : 'contest_detail_problem_submit'
            : 'problem_submit';
        if (this.virtualAttempt) this.response.body.virtualContestActive = true;
    }

    @param('lang', Types.Name)
    @param('code', Types.String, true)
    @param('pretest', Types.Boolean)
    @param('input', Types.ArrayOf(Types.String, true), true)
    @param('tid', Types.ObjectId, true)
    @param('practiceContextId', Types.ShortString, true)
    @param('examShell', Types.Boolean)
    async post(
        _domainId: string,
        lang: string,
        code: string,
        pretest = false,
        input: string[] = [],
        tid?: ObjectId,
        practiceContextId = '',
        examShell = false,
    ) {
        if (pretest && this.tdoc?.setConfig && readStoredSetConfig(this.tdoc).settings.experience?.allowSelfTest === false) {
            throw new ValidationError('pretest', null, localizedErrorText`本题目集未开放自测。`);
        }
        if (tid && this.staffSchoolContestView && !this.tsdoc?.attend) throw new ContestNotAttendedError(tid);
        if (!this.virtualAttempt && tid && !pretest && this.tdoc) {
            if (await isActiveTeachCollaboratorForContestDoc(this.pdoc.domainId, this.user._id, this.tdoc)) {
                throw new ValidationError('tid', null, localizedErrorText`你是本场题目集的协作者，不能以正式学生身份提交本场，请使用验题通道试跑。`);
            }
        }
        await this.assertContestSubmissionContext(tid);
        if (this.tdoc?.setConfig) await assertSetCapability(this.tdoc, this.user, 'answer');
        const domainId = this.pdoc.domainId;
        const config = this.pdoc.config;
        const isSubjective = effectiveProblemKind(this.pdoc) === SUBJECTIVE_KIND;
        const problemKind = effectiveProblemKind(this.pdoc);
        if (this.virtualAttempt) {
            await virtualContestService.assertActiveForUser(domainId, this.virtualAttempt._id, this.user._id, this.pdoc.docId);
        }
        const postNow = new Date();
        const expectedControlVersion = parseOptionalExpectedControlVersion(this.request.body, this.request.query);
        const postAfterDeadline = !this.virtualAttempt && tid && this.tdoc
            ? await examControlModel().resolveContestAfterDeadlineState(domainId, this.tdoc.docId, postNow, this.tdoc)
            : null;
        const postStudentHasActiveRound = !this.virtualAttempt && tid && this.tdoc
            && !contest.isNotStarted(this.tdoc)
            && (contest.isDone(this.tdoc) || contest.isDone(this.tdoc, this.tsdoc) || !contest.isOngoing(this.tdoc, this.tsdoc))
            ? await examControlModel().hasActiveExtendedRoundForUser(this.tdoc, this.user._id, postNow)
            : false;
        const submissionScope = this.virtualAttempt
            ? {
                  postContestPractice: false,
                  recordContestId: undefined,
                  virtualAttemptId: this.virtualAttempt._id,
                  sourceContestId: this.virtualAttempt.sourceContestId,
              }
            : tid
              ? getContestSubmissionScope(this.tdoc, this.tsdoc, tid, postNow, {
                    afterDeadlineOpen: postAfterDeadline?.open,
                    afterDeadlineAt: postAfterDeadline ? (postAfterDeadline.latestBlockingDeadline ?? postAfterDeadline.bufferEndAt) : null,
                })
              : { postContestPractice: false, recordContestId: undefined };
        if (
            !this.virtualAttempt &&
            tid &&
            !submissionScope.postContestPractice &&
            !contest.isOngoing(this.tdoc, this.tsdoc) &&
            !postStudentHasActiveRound &&
            !homeworkManagerBeforePersonalStart(this.user, this.tdoc, this.tsdoc)
        ) {
            throw new ContestNotLiveError(this.tdoc.docId);
        }
        if (isSubjective && submissionScope.postContestPractice) throw new ContestNotLiveError(this.tdoc.docId);
        if (isSubjective && (pretest || !tid || !this.tdoc || !['exam', 'homework', 'oi'].includes(this.tdoc.rule))) {
            throw new ValidationError('rule', null, localizedErrorText`主观题仅允许在 exam、homework 或 oi 容器中提交`);
        }
        if (typeof config === 'string' || config === null) throw new ProblemConfigError();
        const structuredCode = ['program_fill', 'function'].includes(config.type) && ['program_fill', 'function'].includes(problemKind);
        if (structuredCode) lang = config.type === 'program_fill' && config.mode === 'text' ? '_' : config.template?.lang || '';
        if (['submit_answer', 'objective'].includes(config.type) || (config.type === 'program_fill' && config.mode === 'text')) {
            lang = '_';
        } else if ((config.langs && !config.langs.includes(lang)) || !setting.langs[lang] || setting.langs[lang].disabled) {
            throw new ProblemNotAllowLanguageError();
        }
        if (pretest) {
            const supportsStructuredPretest = structuredCode && (config.type !== 'program_fill' || config.mode !== 'text');
            if (!structuredCode && setting.langs[lang]?.pretest) lang = setting.langs[lang].pretest as string;
            if (!supportsStructuredPretest && !['default', 'remote_judge'].includes(config.type)) {
                throw new ProblemNotAllowPretestError('type');
            }
            if (!input.length) throw new ValidationError('input');
            input = input.map((i) => i || '');
        }
        await this.limitRate('add_record', 60, system.get('limit.submission_user'), '{{user}}');
        await this.limitRate('add_record', 60, pretest ? system.get('limit.pretest') : system.get('limit.submission'));
        const files: Record<string, string> = {};
        const lengthLimit = system.get('limit.codelength') || 128 * 1024;
        if (!code) {
            const file = this.request.files?.file;
            if (!file || file.size === 0) throw new ValidationError('code');
            const sizeLimit = config.type === 'submit_answer' ? 128 * 1024 * 1024 : lengthLimit;
            if (file.size > sizeLimit) throw new FileTooLargeError('file');
            const shouldReadFile = () => {
                if (config.type === 'objective') return true;
                if (lang === '_') return false;
                return file.size < lengthLimit && !file.filepath.endsWith('.zip') && !setting.langs[lang].isBinary;
            };
            if (shouldReadFile()) code = await readFile(file.filepath, 'utf-8');
            else {
                const id = nanoid();
                await storage.put(`submission/${this.user._id}/${id}`, file.filepath, this.user._id);
                files.code = `${this.user._id}/${id}#${file.originalFilename}`;
            }
        } else {
            if (!isSubjective) code = code.replace(/\r\n/g, '\n');
            if (code.length > lengthLimit) throw new ValidationError('code');
        }
        if (structuredCode) {
            const structuredKind = problemKind === 'program_fill' ? 'program_fill' : 'function';
            const rawPdoc = await problem.get(domainId, this.pdoc.docId, undefined, true);
            if (!rawPdoc) throw new ProblemNotFoundError(domainId, this.pdoc.docId);
            const privateTemplate = parseProblemConfigObject(rawPdoc)?.template;
            try {
                parseStructuredRegionSubmission(structuredKind, privateTemplate, code);
            } catch (error: any) {
                logger.error(
                    'Structured submission rejected domain=%s container=%s pid=%d kind=%s revision=%s uid=%d error=%o',
                    domainId,
                    tid || '-',
                    this.pdoc.docId,
                    problemKind,
                    this.pdoc.structureRevision,
                    this.user._id,
                    error,
                );
                const localizedDetail = getProblemConfigErrorText(error);
                if (localizedDetail) throw localizedConfigValidation('code', localizedDetail);
                throw localizeErrorParameter(
                    new ValidationError('code', null, error.message),
                    2,
                    'The structured answer is invalid: {0}',
                    error.message,
                );
            }
        }
        const practiceContext = await this.resolvePracticeContext(practiceContextId, tid || this.virtualAttempt?.sourceContestId);
        if (this.virtualAttempt && (isSubjective || practiceContext)) {
            throw new ValidationError('virtual', null, localizedErrorText`比赛或 VP 提交不能使用真实性训练上下文`);
        }
        if (this.virtualAttempt && !pretest) {
            await virtualContestService.markFirstRecord({
                domainId,
                attemptId: this.virtualAttempt._id,
                uid: this.user._id,
                pid: this.pdoc.docId,
            });
        }
        const guardedContest = pretest && this.request?.query?.examAttempt === undefined ? undefined : submissionScope.recordContestId;
        const rid = await this.withSubmissionAttempt(guardedContest, async () => {
            if (
                pretest
                && !this.virtualAttempt
                && !submissionScope.postContestPractice
                && submissionScope.recordContestId
                && this.tdoc?.setConfig
            ) {
                const liveConfig = readStoredSetConfig(this.tdoc);
                let teamId: ObjectId | null = null;
                if (contest.getParticipationMode(this.tdoc) === 'team') {
                    const contestTeamModel = require('../model/contest-team') as typeof import('../model/contest-team');
                    const team = await contestTeamModel.getTeamByMember(domainId, submissionScope.recordContestId, this.user._id);
                    teamId = team?.teamId ?? null;
                }
                const rounds = await settleParticipantRounds(
                    domainId, submissionScope.recordContestId, this.user._id, teamId, postNow,
                );
                const latestRound = rounds.find((entry) => entry.state === 'open') ?? rounds[rounds.length - 1] ?? null;
                if (latestRound && latestRound.state === 'closed') {
                    const { ExamControlActionError } = examControlModel();
                    if (resolveRoundCloseReason(latestRound.closeReason) === 'admin_force_hand_in') {
                        throw new ExamControlActionError('exam_control_force_hand_in_irreversible');
                    }
                    if (!isActiveSupplementRound(latestRound, liveConfig.settings, this.tdoc.endAt, postNow)) {
                        throw new ExamControlActionError('exam_control_round_closed');
                    }
                    if (!latestRound.supplementPids!.includes(this.pdoc.docId)) {
                        throw new ExamControlActionError('exam_control_original_problem_locked');
                    }
                }
            }
            const bypassLegacyControlCheck = Boolean(
                !pretest
                && !this.virtualAttempt
                && !submissionScope.postContestPractice
                && submissionScope.recordContestId
                && this.tdoc
                && !this.tdoc.setConfig
                && this.tdoc.rule !== 'exam'
                && homeworkManagerBeforePersonalStart(this.user, this.tdoc, this.tsdoc),
            );
            const recordId = await record.add(
                domainId,
                this.pdoc.docId,
                this.user._id,
                lang,
                code,
                true,
                pretest
                    ? {
                          input,
                          type: 'pretest',
                          contestContext: submissionScope.recordContestId,
                          vigilSessionKey: (global as any).Hydro?.model?.vigilguard?.clientSessionKeyFromSession?.(this.session),
                          ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
                      }
                    : {
                          contest: submissionScope.recordContestId,
                          files,
                          type: isSubjective ? 'manual' : 'judge',
                          practiceContext,
                          virtualAttemptId: this.virtualAttempt?._id,
                          sourceContestId: this.virtualAttempt?.sourceContestId,
                          vigilSessionKey: (global as any).Hydro?.model?.vigilguard?.clientSessionKeyFromSession?.(this.session),
                          ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
                          ...(bypassLegacyControlCheck ? { bypassLegacyControlCheck: true } : {}),
                      },
            );
            if (submissionScope.postContestPractice) {
                logger.info(
                    'Post-contest practice record created domain=%s contest=%s pid=%d uid=%d rid=%s pretest=%s stage=record-created',
                    domainId,
                    tid,
                    this.pdoc.docId,
                    this.user._id,
                    recordId,
                    pretest,
                );
            }
            if (!pretest) {
                const updates: Promise<unknown>[] = [
                    problem.inc(domainId, this.pdoc.docId, 'nSubmit', 1),
                    domain.incUserInDomain(domainId, this.user._id, 'nSubmit'),
                ];
                if (isSubjective) {
                    updates.push(
                        markManualPending({
                            domainId,
                            tid: submissionScope.recordContestId,
                            pid: this.pdoc.docId,
                            uid: this.user._id,
                            rid: recordId,
                        }),
                    );
                } else if (this.virtualAttempt) {
                    updates.push(
                        virtualContestService.updateStatus({
                            domainId,
                            attemptId: this.virtualAttempt._id,
                            uid: this.user._id,
                            rid: recordId,
                            pid: this.pdoc.docId,
                            result: { status: STATUS.STATUS_WAITING, score: 0 },
                        }),
                    );
                } else if (submissionScope.recordContestId) {
                    updates.push(contest.updateStatus(domainId, submissionScope.recordContestId, this.user._id, recordId, this.pdoc.docId));
                }
                await Promise.all(updates);
            }
            return recordId;
        });
        await this.recordProblemSetEnrollment(pretest, practiceContext);
        // A Vigil client cannot open /record or /contest. The exam shell posts
        // examShell=1 so the result stays on /exam-mode/:tid/...
        const examShellTid = examShell && tid && !this.virtualAttempt && !submissionScope.postContestPractice ? tid.toHexString() : '';
        if (submissionScope.recordContestId && !pretest && !(await contest.canShowSelfRecordForUser.call(this, this.tdoc))) {
            this.response.body = { tid: submissionScope.recordContestId };
            this.response.redirect = examShellTid
                ? this.url('exam_mode_problems', { tid: examShellTid })
                : this.url(this.tdoc.rule === 'homework' ? 'homework_detail' : 'contest_problemlist', {
                      tid: submissionScope.recordContestId,
                  });
        } else {
            this.response.body = { rid };
            const ridText =
                typeof rid === 'object' && rid && typeof (rid as { toHexString?: unknown }).toHexString === 'function'
                    ? (rid as { toHexString: () => string }).toHexString()
                    : String(rid);
            this.response.redirect = examShellTid
                ? this.url('exam_mode_record_detail', { tid: examShellTid, rid: ridText })
                : this.url('record_detail', {
                      rid,
                      query: this.virtualAttempt ? { tid, virtual: 1 } : submissionScope.postContestPractice ? { tid, practice: 1 } : undefined,
                  });
        }
    }

    private async recordProblemSetEnrollment(pretest: boolean, practiceContext?: TrustedPracticeContextReference) {
        const entry = this.practicePageContext?.entry;
        const containerId = problemSetIdFromSubmission({
            pretest,
            trusted: practiceContext
                ? {
                      containerKind: practiceContext.containerKind,
                      containerId: practiceContext.containerId.toHexString(),
                      mode: practiceContext.mode,
                  }
                : null,
            entry: entry
                ? {
                      containerKind: entry.containerKind,
                      containerId: entry.containerId,
                      mode: this.practicePageContext?.mode,
                  }
                : null,
        });
        if (!containerId) return;
        const created = await training.ensureEnrolled(this.pdoc.domainId, new ObjectId(containerId), this.user._id);
        logger.info(
            'Problem set enrollment from submission domain=%s tid=%s uid=%d pid=%d created=%s stage=submit-enroll result=%s',
            this.pdoc.domainId,
            containerId,
            this.user._id,
            this.pdoc.docId,
            created,
            created ? 'created' : 'existing',
        );
    }
}

export class ProblemHackHandler extends ProblemDetailHandler {
    rdoc: RecordDoc;

    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    protected get shouldLoadProblemStatus(): boolean {
        return true;
    }

    protected get shouldLoadProblemOwner(): boolean {
        return true;
    }

    @param('rid', Types.ObjectId)
    @param('tid', Types.ObjectId, true)
    async prepare(_domainId: string, rid: ObjectId, tid?: ObjectId) {
        if (tid && this.staffSchoolContestView && !this.tsdoc?.attend) throw new ContestNotAttendedError(tid);
        const domainId = this.pdoc.domainId;
        if (typeof this.pdoc.config !== 'object' || !this.pdoc.config.hackable) {
            throw new HackFailedError(localizedErrorText`This problem is not hackable.`);
        }
        this.rdoc = await record.get(domainId, rid);
        if (!this.rdoc || this.rdoc.pid !== this.pdoc.docId || this.rdoc.contest?.toString() !== tid?.toString()) {
            throw localizeError(new RecordNotFoundError(domainId, rid), 'Record {0} not found.', rid);
        }
        if (this.rdoc.virtualAttemptId) throw new HackFailedError(localizedErrorText`虚拟参赛记录不能被 hack`);
        if (tid) {
            if (this.tdoc.rule !== 'codeforces') throw new HackFailedError(localizedErrorText`This contest is not hackable.`);
            if (!contest.isOngoing(this.tdoc, this.tsdoc)) throw new ContestNotLiveError(this.tdoc.docId);
        }
        if (this.rdoc.uid === this.user._id) throw new HackFailedError(localizedErrorText`You cannot hack your own submission`);
        if (this.psdoc?.status !== STATUS.STATUS_ACCEPTED) {
            throw new HackFailedError(localizedErrorText`You must accept this problem before hacking.`);
        }
        if (this.rdoc.status !== STATUS.STATUS_ACCEPTED) {
            throw new HackFailedError(localizedErrorText`You cannot hack a unsuccessful submission.`);
        }
    }

    async get() {
        const pdoc = await this.buildClientSafeResponsePdoc();
        this.response.template = 'problem_hack.html';
        this.response.body = {
            pdoc,
            udoc: this.udoc,
            rid: this.rdoc._id,
            title: this.pdoc.title,
            page_name: this.tdoc ? 'contest_detail_problem_hack' : 'problem_hack',
        };
    }

    @param('input', Types.String, true)
    @param('autoOrganizeInput', Types.Boolean, true)
    @param('tid', Types.ObjectId, true)
    async post(_domainId: string, input = '', autoOrganizeInput = false, tid?: ObjectId) {
        const domainId = this.pdoc.domainId;
        const file = this.request.files?.file;
        const hasFile = Boolean(file && file.size > 0);
        if (!hasFile && !input) throw new ValidationError('input');
        if (hasFile && file.size > 2 * 1024 * 1024) throw new ValidationError('input');
        await this.limitRate('add_record', 60, system.get('limit.submission_user'), '{{user}}');
        await this.limitRate('add_record', 60, system.get('limit.submission'));
        const id = `${this.user._id}/${nanoid()}`;
        if (hasFile) {
            await storage.put(`submission/${id}`, file.filepath, this.user._id);
        } else if (input) {
            if (autoOrganizeInput) input = input.replace(/\s+\n/g, '\n').replace(/\s+ /g, ' ');
            await storage.put(`submission/${id}`, Buffer.from(input), this.user._id);
        } else {
            throw new ValidationError('input');
        }
        const rid = await record.add(domainId, this.pdoc.docId, this.user._id, this.rdoc.lang, this.rdoc.code, true, {
            contest: tid,
            type: 'hack',
            hackTarget: this.rdoc._id,
            files: { hack: `${id}#input.txt` },
            vigilSessionKey: (global as any).Hydro?.model?.vigilguard?.clientSessionKeyFromSession?.(this.session),
        });
        this.response.body = { rid };
        this.response.redirect = this.url('record_detail', { rid });
    }
}

export class ProblemManageHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    async prepare() {
        const canEditTags = this.canEditLoadedProblemTags || problem.canEditProblemTags(this.user, this.pdoc);
        const canEditMetadata = this.canEditLoadedProblemMetadata || problem.canEditProblemMetadata(this.user, this.pdoc);
        const capability = this.canEditLoadedProblem
            ? 'content'
            : problem.canEditProblemData(this.user, this.pdoc)
              ? 'data'
              : canEditTags
                ? 'tag'
                : canEditMetadata
                  ? 'metadata'
                  : problem.canManageProblemCollaborators(this.user, this.pdoc)
                    ? 'collaborators'
                    : problem.canManageProblemContributions(this.user, this.pdoc)
                      ? 'contributions'
                      : null;
        if (!capability) throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
        this.pdoc = await requireStableCapabilityProblem(
            this.user,
            this.pdoc,
            capability,
            problemWorkspaceProjection(capability, canEditTags),
        );
        this.canEditLoadedProblem = problem.canEditProblemContent(this.user, this.pdoc);
        // `_prepare` may have loaded the statement through a contest `tid`.
        // That container access never upgrades the response to editor data.
        if (this.response.body) {
            this.response.body.pdoc = this.pdoc;
            this.response.body.problemAuthoringCapabilities = problemAuthoringCapabilities(this.user, this.pdoc);
            this.response.body.canEditProblem = this.canEditLoadedProblem;
            this.response.body.canDeleteProblem = problem.canDeleteProblem(this.user, this.pdoc);
        }
    }
}

export class ProblemEditHandler extends ProblemManageHandler {
    protected get shouldLoadProblemOwner(): boolean {
        return true;
    }

    async get() {
        const capabilities = problemAuthoringCapabilities(this.user, this.pdoc);
        const { responsePdoc, preservedPrivateNodeIds } = await maskProblemKnowledgeNodesForActor(this.pdoc, this.user);
        this.response.body.pdoc = responsePdoc;
        this.response.body.problemAuthoringCapabilities = capabilities;
        const canTransferVirtualOwner = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) && !this.pdoc.archivedAt;
        const storedNodeIdsForEdit = resolveProblemKnowledgeNodeIds(this.pdoc, `problem ${this.pdoc.domainId}/${this.pdoc.docId}`);
        const [currentVirtualOwner, catalogVirtualAccounts, storedSchoolBank, hasPublishedPublicNode] = await Promise.all([
            getVirtualAccountByUid(this.pdoc.owner).then((view) => (view ? toVirtualAccountSummary(view) : null)),
            canTransferVirtualOwner ? listVirtualAccounts({ includeInactive: false }) : Promise.resolve([]),
            getProblemSchoolBank(this.pdoc.domainId, this.pdoc.docId),
            storedNodeIdsForEdit.length ? hasProblemPublishedPublicMindmapNode(storedNodeIdsForEdit) : Promise.resolve(false),
        ]);
        const virtualOwnerOptions = canTransferVirtualOwner
            ? [
                  ...catalogVirtualAccounts.map(toVirtualAccountSummary),
                  ...(currentVirtualOwner && !currentVirtualOwner.active ? [currentVirtualOwner] : []),
              ]
            : undefined;
        this.response.body.virtualOwner = currentVirtualOwner;
        this.response.body.ownerSummary = {
            uid: this.pdoc.owner,
            uname: currentVirtualOwner?.uname || this.udoc?.uname || `UID ${this.pdoc.owner}`,
            isVirtual: Boolean(currentVirtualOwner || isVirtualAccountDoc(this.udoc)),
        };
        this.response.body.canTransferVirtualOwner = canTransferVirtualOwner;
        if (virtualOwnerOptions) {
            this.response.body.virtualOwnerOptions = virtualOwnerOptions;
        }
        this.response.body.inSchoolBank = Boolean(storedSchoolBank);
        this.response.body.schoolBank = storedSchoolBank
            ? { sharedBy: storedSchoolBank.sharedBy, sharedAt: storedSchoolBank.sharedAt.toISOString() }
            : null;
        this.response.body.canToggleSchoolBank = isProblemToggleableForSchoolBank(this.user, this.pdoc);
        this.response.body.hasPublishedPublicNode = hasPublishedPublicNode;
        if (capabilities.canViewSelfCheck) {
            const selfCheckSummary = await loadProblemSelfCheckSummary(this.pdoc.domainId, this.pdoc.docId, {
                translate: handlerTranslator(this),
            });
            if (selfCheckSummary) this.response.body.selfCheckSummary = selfCheckSummary;
        }
        if (capabilities.canEditData || capabilities.canViewData) {
            this.response.body.testdata = sortFiles(this.pdoc.data || []);
            this.response.body.additional_file = sortFiles(this.pdoc.additional_file || []);
        } else if (capabilities.canEditContent) {
            this.response.body.additional_file = sortFiles(this.pdoc.additional_file || []);
        }
        if (capabilities.canEditContent) {
            this.response.body.statementLangs = this.ctx.i18n.langs(false);
            this.response.body.statementWriteGuard = await dataWriteGuardState(this, this.pdoc, 'statement');
        }
        const problemKind = effectiveProblemKind(this.pdoc);
        if (problemKind === 'programming') {
            const canReviewManaged = this.pdoc.authoringMode === 'managed' && capabilities.canPublish;
            const managedDraftHidden =
                this.pdoc.authoringMode === 'managed' && this.pdoc.hidden === true && this.pdoc.managedAuthoring?.metadataStatus === 'draft';
            const canAssignManagedTraining = managedDraftHidden && problem.canAssignManagedAuthor(this.user);
            const canCorrectManagedPidNamespace = managedDraftHidden && problem.isProblemBankAdmin(this.user);
            const canLoadManagedWorkflow = this.pdoc.authoringMode === 'managed' && (capabilities.canEditContent || canReviewManaged);
            const [
                knowledgeMaps,
                programmingMindmapOptions,
                managedTrainingOptions,
                managedTrainingPlacements,
                managedReviewPreview,
                pendingContributionFacts,
                pidNamespaces,
            ] = await Promise.all([
                capabilities.canEditTags ? listKnowledgeMapsForProblemSelection() : Promise.resolve([]),
                capabilities.canEditTags ? listKnowledgeMindmapOptions({ actor: this.user }) : Promise.resolve([]),
                canLoadManagedWorkflow || canAssignManagedTraining ? listManagedTrainingOptions(this.pdoc.domainId) : Promise.resolve([]),
                canLoadManagedWorkflow ? listManagedProblemTrainingPlacements(this.pdoc.domainId, this.pdoc.docId) : Promise.resolve([]),
                canReviewManaged ? managedProblemReviewPreview(this.pdoc, this.user) : Promise.resolve(undefined),
                canReviewManaged ? pendingProblemContributionReviewFacts(this.pdoc.domainId, [this.pdoc.docId]) : Promise.resolve(undefined),
                canCorrectManagedPidNamespace
                    ? listCreatablePidNamespaces(this.pdoc.domainId, this.user).then((namespaces) => namespaces.map(pidNamespaceClientOption))
                    : Promise.resolve([]),
            ]);
            const maskedReviewPreview = managedReviewPreview && preservedPrivateNodeIds.length
                ? {
                      ...managedReviewPreview,
                      selectedMindmapNodeIds: managedReviewPreview.selectedMindmapNodeIds.filter(
                          (nodeId) => !preservedPrivateNodeIds.includes(nodeId),
                      ),
                  }
                : managedReviewPreview;
            Object.assign(this.response.body, {
                canAssignManagedTraining,
                canCorrectManagedPidNamespace,
                ...(capabilities.canEditTags
                    ? {
                          programmingMindmapOptions,
                          knowledgeMaps,
                          programmingTagState: await programmingTagEditorState(
                              responsePdoc,
                              knowledgeMaps,
                              programmingMindmapOptions,
                              preservedPrivateNodeIds.length > 0,
                          ),
                      }
                    : {}),
                ...(this.pdoc.authoringMode === 'managed'
                    ? {
                          managedSourceTemplates: await listManagedSourceTemplates(this.pdoc.domainId),
                          managedTrainingOptions,
                          managedTrainingPlacements,
                          ...(pidNamespaces.length ? { pidNamespaces } : {}),
                          ...(capabilities.canEditTags ? { managedMindmapOptions: programmingMindmapOptions } : {}),
                          ...(maskedReviewPreview ? { managedReviewPreview: maskedReviewPreview } : {}),
                          ...(pendingContributionFacts
                              ? {
                                    managedPendingContributions: pendingContributionFacts.rowsByDocId[this.pdoc.docId] || [],
                                    managedPendingContributionFingerprint: pendingContributionFacts.fingerprintByDocId[this.pdoc.docId] || '',
                                    managedContributionUdict: pendingContributionFacts.udict,
                                }
                              : {}),
                      }
                    : {}),
            });
        } else if (capabilities.canEditTags && !isDedicatedStructuredEditorKind(problemKind)) {
            const [knowledgeMaps, knowledgeMindmapOptions] = await Promise.all([
                listKnowledgeMapsForProblemSelection(),
                listKnowledgeMindmapOptions({ actor: this.user }),
            ]);
            Object.assign(this.response.body, {
                knowledgeMaps,
                programmingMindmapOptions: knowledgeMindmapOptions,
                programmingTagState: await programmingTagEditorState(
                    responsePdoc,
                    knowledgeMaps,
                    knowledgeMindmapOptions,
                    preservedPrivateNodeIds.length > 0,
                ),
            });
        }
        // Dedicated structured kinds keep their dedicated editor template even
        // when the collaborator holds only `edit_data`, `edit_metadata_tags`,
        // or `manage_collaborators` (e.g. structured-code `cases` maintenance).
        if (isDedicatedStructuredEditorKind(problemKind)) {
            const projection = [...problem.PROJECTION_MANAGED_EDITOR, 'config', ...(this.canEditLoadedProblem ? ['antiAiMarkers'] : [])] as any;
            const rawPdoc =
                !this.canEditLoadedProblem &&
                !capabilities.canEditData &&
                !capabilities.canEditTags &&
                !capabilities.canEditDraftMetadata &&
                !capabilities.canManageCollaborators &&
                !capabilities.canManageContributions &&
                capabilities.canViewData
                    ? await requireStableViewDataProblem(this.user, this.pdoc, projection, true)
                    : await requireStableCapabilityProblem(
                          this.user,
                          this.pdoc,
                          this.canEditLoadedProblem
                              ? 'content'
                              : capabilities.canEditData
                                ? 'data'
                                : capabilities.canEditTags
                                  ? 'tag'
                                  : capabilities.canEditDraftMetadata
                                    ? 'metadata'
                                    : capabilities.canManageCollaborators
                                      ? 'collaborators'
                                      : 'contributions',
                          projection,
                          true,
                      );
            if (this.canEditLoadedProblem && rawPdoc.antiAiMarkers !== undefined) {
                try {
                    this.response.body.pdoc.antiAiMarkers = assertStoredAntiAiMarkers(rawPdoc.antiAiMarkers, rawPdoc);
                } catch (error) {
                    logger.error(
                        'Anti AI marker authoring load rejected domain=%s pid=%d actor=%d stage=author-load result=denied error=%o',
                        rawPdoc.domainId,
                        rawPdoc.docId,
                        this.user._id,
                        error,
                    );
                    throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记数据无效，已阻止题面编辑`);
                }
            }
            const config = parseProblemConfigObject(rawPdoc);
            const fullEditorConfig = structuredProblemConfigForEditor(problemKind, config);
            if (!fullEditorConfig.main || typeof fullEditorConfig.main !== 'object') {
                throw new ValidationError('config', null, localizedErrorText`结构化题缺少 main 配置`);
            }
            const fullMain = fullEditorConfig.main as Record<string, unknown>;
            const canSeePrivateStructure =
                this.canEditLoadedProblem ||
                ([PROGRAM_FILL_KIND, FUNCTION_KIND].includes(problemKind as any) && (capabilities.canEditData || capabilities.canViewData));
            const editorConfig = canSeePrivateStructure
                ? fullEditorConfig
                : [PROGRAM_FILL_KIND, FUNCTION_KIND].includes(problemKind as any)
                  ? {
                        main: {
                            ...(fullMain.mode !== undefined ? { mode: fullMain.mode } : {}),
                            ...(fullMain.lang !== undefined ? { lang: fullMain.lang } : {}),
                            source: '',
                            regions: [],
                        },
                    }
                  : defaultDedicatedConfig(problemKind);
            this.response.body.editorProblemKind = problemKind;
            this.response.body.structuredConfig = editorConfig;
            if (!this.response.body.knowledgeMaps || !this.response.body.knowledgeMindmapOptions) {
                const [knowledgeMaps, knowledgeMindmapOptions] = await Promise.all([
                    listKnowledgeMapsForProblemSelection(),
                    listKnowledgeMindmapOptions({ actor: this.user }),
                ]);
                this.response.body.knowledgeMaps = knowledgeMaps;
                this.response.body.knowledgeMindmapOptions = knowledgeMindmapOptions;
            }
            this.response.body.canUseCustomPid = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
            if ([PROGRAM_FILL_KIND, FUNCTION_KIND].includes(problemKind as any)) {
                this.response.body.langRange = structuredCodeLanguageRange(this.domain);
                if (capabilities.canEditData) {
                    this.response.body.dataWriteGuard = await dataWriteGuardState(this, this.pdoc, 'data');
                }
            }
            this.response.template = structuredEditorTemplate(problemKind);
            return;
        }
        // 原始 config YAML（本页 gated by ProblemManageHandler）：前端类型
        // 编辑器直接从页面数据初始化。此前前端 fetch 文件下载路由读取——
        // 该路由对缺失文件不返回 404（照签跳转链接），新题/无 config 题的
        // 类型编辑永远初始化失败（Rev.12 bug 修复）。
        if (!this.canEditLoadedProblem) {
            this.response.template = 'problem_edit.html';
            return;
        }
        const rawPdoc = await requireStableCapabilityProblem(
            this.user,
            this.pdoc,
            'content',
            [...problem.PROJECTION_MANAGED_EDITOR, 'config', 'antiAiMarkers'] as any,
            true,
        );
        if (rawPdoc.antiAiMarkers !== undefined) {
            try {
                this.response.body.pdoc.antiAiMarkers = assertStoredAntiAiMarkers(rawPdoc.antiAiMarkers, rawPdoc);
            } catch (error) {
                logger.error(
                    'Anti AI marker authoring load rejected domain=%s pid=%d actor=%d stage=author-load result=denied error=%o',
                    rawPdoc.domainId,
                    rawPdoc.docId,
                    this.user._id,
                    error,
                );
                throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记数据无效，已阻止题面编辑`);
            }
        }
        if (problemKind === 'programming' && rawPdoc.statementFormat !== 'structured-v1') {
            try {
                this.response.body.legacyStatementPreview = previewLegacyProgrammingStatement(rawPdoc.content || '');
            } catch (error) {
                logger.warn(
                    'Legacy statement preview rejected domain=%s pid=%d actor=%d stage=author-preview result=denied error=%o',
                    rawPdoc.domainId,
                    rawPdoc.docId,
                    this.user._id,
                    error,
                );
                const formError = programmingStatementFormError(error);
                if (formError) throw formError;
                throw error;
            }
            this.response.body.legacyStatementConversionRequired =
                rawPdoc.authoringMode === 'managed' && rawPdoc.managedAuthoring?.metadataStatus === 'draft';
        }
        if (problemKind === 'programming') {
            this.response.body.programmingStatementLimits = programmingStatementLimits(rawPdoc.config);
        }
        this.response.body.configRaw = typeof rawPdoc?.config === 'string' ? rawPdoc.config : '';
        this.response.template = 'problem_edit.html';
    }

    async postPrepareDataWrite() {
        await assertProblemWriteCapability(this, this.pdoc, this.canEditLoadedProblem, 'prepare_data_write', 'content');
        const body = this.request.body;
        if (body.writeOperation !== 'statement-edit' || Object.keys(body).some((key) => key !== 'operation' && key !== 'writeOperation')) {
            throw new ValidationError('writeOperation', null, localizedErrorText`题面编辑页仅支持准备题面修改确认`);
        }
        this.response.body = await dataWriteGuardState(this, this.pdoc, 'statement', 'statement-edit');
    }

    @route('pid', Types.ProblemId)
    @post('editorProblemKind', Types.String)
    @post('cases', Types.Content)
    @post('expectedStructureRevision', Types.UnsignedInt)
    @post('activeContainerConfirmation', Types.String, true)
    async postSaveStructuredCases(
        _domainId: string,
        _pid: string | number,
        editorProblemKind: string,
        casesRaw: string,
        expectedStructureRevision: number,
        activeContainerConfirmation?: string,
    ) {
        const body = this.request.body || {};
        const allowedFields = new Set(['operation', 'editorProblemKind', 'cases', 'expectedStructureRevision', 'activeContainerConfirmation']);
        const unknownFields = Object.keys(body).filter((field) => !allowedFields.has(field));
        if (unknownFields.length) {
            throw new ValidationError('fields', null, localizedErrorText`测试点映射保存不接受字段：${unknownFields.join(', ')}`);
        }
        const problemKind = effectiveProblemKind(this.pdoc);
        if (
            !isDedicatedStructuredEditorKind(problemKind) ||
            ![PROGRAM_FILL_KIND, FUNCTION_KIND].includes(problemKind as any) ||
            editorProblemKind !== problemKind
        ) {
            throw new ValidationError('editorProblemKind', null, localizedErrorText`只有编译型结构化代码题支持测试点映射保存`);
        }
        await assertProblemWriteCapability(this, this.pdoc, problem.canEditProblemData(this.user, this.pdoc), 'save_structured_cases', 'data');
        let parsedCases: unknown;
        try {
            parsedCases = JSON.parse(casesRaw);
        } catch {
            throw new ValidationError('cases', null, localizedErrorText`测试点映射 JSON 无效`);
        }
        if (!Array.isArray(parsedCases)) {
            throw new ValidationError('cases', null, localizedErrorText`测试点映射必须是数组`);
        }
        const confirmation = await resolveDataWriteConfirmation(this, this.pdoc, 'files-upload', activeContainerConfirmation);
        const updated = await problem.saveStructuredCodeCases({
            domainId: this.pdoc.domainId,
            pid: this.pdoc.docId,
            actor: this.user._id,
            user: this.user,
            problemKind,
            expectedStructureRevision,
            cases: parsedCases,
            activeContainerConfirmation: confirmation,
        });
        const responsePid = updated.pid || updated.docId;
        this.response.body = {
            ok: true,
            pid: responsePid,
            problemKind,
            structureRevision: updated.structureRevision,
        };
    }

    @route('pid', Types.ProblemId)
    @post('title', Types.Title, true)
    @post('content', Types.String, true, isRawStatementContentInput)
    @post('pid', Types.ProblemId, true, (i) => /^(?:[a-z0-9]{1,10}-)?[a-z][a-z0-9]*$/i.test(i))
    @post('hidden', Types.Boolean)
    @post('tag', Types.Content, true, null, parseCategory)
    @post('knowledgeMapId', Types.String, true)
    @post('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    @post('difficulty', Types.UnsignedInt, (i) => +i <= 10, true)
    @post('lockHidden', Types.Boolean, true)
    @post('expectedStructureRevision', Types.UnsignedInt, true)
    @post('editorProblemKind', Types.String, true)
    @post('structuredConfig', Types.Content, true)
    @post('metadataOnly', Types.Boolean, true)
    @post('completeCodeEvaluationDraft', Types.Boolean, true)
    @post('activeContainerConfirmation', Types.String, true)
    @post('programmingStatement', Types.Content, true)
    @post('antiAiMarkers', Types.String, true)
    @post('conversionFingerprint', Types.String, true)
    @post('conversionUnclassified', Types.Content, true)
    @post('formalTitle', Types.Title, true)
    @post('trainingId', Types.String, true)
    @post('chapterId', Types.String, true)
    async post(
        _domainId: string,
        pid: string | number,
        title: string | undefined,
        content: string | undefined,
        newPid: string | number | undefined,
        hidden = false,
        tag: string[] = [],
        _knowledgeMapId: string,
        knowledgeNodeIds: string[] = [],
        difficulty?: number,
        lockHidden?: boolean,
        expectedStructureRevision?: number,
        editorProblemKind = '',
        structuredConfig = '',
        metadataOnly = false,
        completeCodeEvaluationDraft = false,
        activeContainerConfirmation?: string,
        programmingStatementInput?: string,
        antiAiMarkersInput?: string,
        conversionFingerprint?: string,
        parsedConversionUnclassified?: string,
        formalTitle?: string,
        trainingId?: string,
        chapterId?: string,
    ) {
        // The framework invokes post before the operation-specific handler.
        if (
            this.request.body?.operation === 'delete' ||
            this.request.body?.operation === 'prepare_data_write' ||
            this.request.body?.operation === 'save_structured_cases'
        ) {
            return;
        }
        const domainId = this.pdoc.domainId;
        const problemKind = effectiveProblemKind(this.pdoc);
        const managed = this.pdoc.authoringMode === 'managed';
        const body = this.request.body || {};
        const capabilities = problemAuthoringCapabilities(this.user, this.pdoc);
        const bodyKeys = Object.keys(body);
        const programmingMetadataOnlyFields = new Set(['title', 'difficulty', 'knowledgeNodeIds', 'expectedStructureRevision']);
        const isProgrammingMetadataOnly =
            !this.canEditLoadedProblem &&
            problemKind === 'programming' &&
            !metadataOnly &&
            bodyKeys.length > 0 &&
            bodyKeys.every((field) => programmingMetadataOnlyFields.has(field)) &&
            (Object.hasOwn(body, 'title') || Object.hasOwn(body, 'difficulty') || Object.hasOwn(body, 'knowledgeNodeIds'));
        const isStructuredMetadataOnly = !this.canEditLoadedProblem && metadataOnly && isDedicatedStructuredEditorKind(problemKind);
        if (isProgrammingMetadataOnly || isStructuredMetadataOnly) {
            await assertProblemWriteCapability(
                this,
                this.pdoc,
                capabilities.canEditMetadataTags || capabilities.canEditDraftMetadata || capabilities.canEditTags,
                'edit',
                'metadata',
            );
        } else {
            await assertProblemWriteCapability(this, this.pdoc, this.canEditLoadedProblem, 'edit', 'content');
        }
        const conversionUnclassified = Object.hasOwn(body, 'conversionUnclassified') ? (parsedConversionUnclassified ?? '') : undefined;
        const dedicatedStructured = isDedicatedStructuredEditorKind(problemKind);
        const legacyProgramming = !managed && problemKind === 'programming';
        let structuredKnowledge: Awaited<ReturnType<typeof materializeKnowledgeMindmapTags>> | null = null;
        let managedKnowledge: Awaited<ReturnType<typeof materializeKnowledgeMindmapTags>> | null = null;
        let draftPlacement: DraftTrainingChange | undefined;
        if (!managed && title === undefined) {
            if (isProgrammingMetadataOnly || (this.canEditLoadedProblem && !capabilities.canEditDraftMetadata)) {
                title = this.pdoc.title;
            } else {
                throw new ValidationError('title');
            }
        }
        if (managed) {
            const allowed = new Set([
                'title',
                'formalTitle',
                'content',
                'programmingStatement',
                'antiAiMarkers',
                'conversionFingerprint',
                'conversionUnclassified',
                'pid',
                'hidden',
                'tag',
                'knowledgeNodeIds',
                'difficulty',
                'lockHidden',
                'expectedStructureRevision',
                'editorProblemKind',
                'structuredConfig',
                'metadataOnly',
                'activeContainerConfirmation',
                'trainingId',
                'chapterId',
            ]);
            if (Object.hasOwn(body, 'trainingId') || Object.hasOwn(body, 'chapterId')) {
                if (this.pdoc.managedAuthoring?.metadataStatus !== 'draft' || this.pdoc.hidden !== true) {
                    throw new ValidationError('trainingId', null, localizedErrorText`只有隐藏的托管草稿可以绑定待挂训练`);
                }
                if (!problem.canAssignManagedAuthor(this.user)) {
                    throw new ValidationError('trainingId', null, localizedErrorText`当前角色不能绑定待挂训练`);
                }
                if (expectedStructureRevision == null) throw new ValidationError('expectedStructureRevision');
                const selectedTraining = trainingId?.trim();
                if (selectedTraining) {
                    const selectedChapter = Number(chapterId);
                    if (!Number.isSafeInteger(selectedChapter) || selectedChapter < 1) {
                        throw new ValidationError('chapterId', null, localizedErrorText`训练章节编号无效`);
                    }
                    draftPlacement = { trainingId: selectedTraining, chapterId: selectedChapter };
                } else {
                    if (chapterId || !Object.hasOwn(body, 'trainingId')) throw new ValidationError('trainingId');
                    draftPlacement = null;
                }
            }
            const unknownFields = Object.keys(body).filter((field) => !allowed.has(field));
            if (unknownFields.length) {
                throw new ValidationError('fields', null, localizedErrorText`托管题编辑不接受字段：${unknownFields.join(', ')}`);
            }
            const canonicalFields = ['pid', 'tag'].filter((field) => Object.hasOwn(body, field));
            if (canonicalFields.length) {
                await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', canonicalFields);
                throw new ValidationError('fields', null, localizedErrorText`托管题字段只能由服务端派生：${canonicalFields.join(', ')}`);
            }
            const metadataFields = ['title', 'difficulty'].filter((field) => Object.hasOwn(body, field));
            const publishFields = ['hidden', 'lockHidden'].filter((field) => Object.hasOwn(body, field));
            const knowledgeFields = Object.hasOwn(body, 'knowledgeNodeIds') ? ['knowledgeNodeIds'] : [];
            const forbiddenFields = [
                ...(!capabilities.canEditDraftMetadata ? metadataFields : []),
                ...(!capabilities.canPublish ? publishFields : []),
                ...((!capabilities.canEditContent && !capabilities.canEditTags) || this.pdoc.managedAuthoring?.metadataStatus !== 'draft'
                    ? knowledgeFields
                    : []),
            ];
            if (forbiddenFields.length) {
                await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', forbiddenFields);
                throw new ValidationError('fields', null, localizedErrorText`当前角色不可修改字段：${forbiddenFields.join(', ')}`);
            }
            if (knowledgeFields.length) {
                try {
                    managedKnowledge = await materializeKnowledgeMindmapTags(knowledgeNodeIds, {
                        required: true,
                        field: 'knowledgeNodeIds',
                        actor: this.user,
                    });
                } catch (error) {
                    logger.warn(
                        'Managed knowledge suggestion rejected domain=%s pid=%d actor=%d stage=knowledge-materialize result=denied error=%o',
                        domainId,
                        this.pdoc.docId,
                        this.user._id,
                        error,
                    );
                    throw error;
                }
            }
        }
        if (legacyProgramming) {
            const canonicalFields = ['tag', 'knowledgeMapId', 'knowledgeNodeIds'].filter((field) => Object.hasOwn(body, field));
            if (canonicalFields.length) {
                logger.warn(
                    'Programming tag write rejected domain=%s pid=%d actor=%d stage=ordinary-save fields=%o result=denied',
                    domainId,
                    this.pdoc.docId,
                    this.user._id,
                    canonicalFields,
                );
                throw new ValidationError('fields', null, localizedErrorText`编程题标签只能从知识导图选择并单独确认`);
            }
            const requestedPid = typeof newPid === 'number' ? `P${newPid}` : newPid;
            if (
                (this.pdoc.pidNamespaceId || this.pdoc.knowledgeNodeIds?.length) &&
                Object.hasOwn(body, 'pid') &&
                requestedPid !== undefined &&
                requestedPid !== this.pdoc.pid
            ) {
                logger.warn(
                    'Namespaced programming PID write rejected domain=%s pid=%d namespace=%s actor=%d stage=ordinary-save result=denied',
                    domainId,
                    this.pdoc.docId,
                    this.pdoc.pidNamespaceId || 'legacy-canonical-tags',
                    this.user._id,
                );
                throw new ValidationError('pid', null, localizedErrorText`已归入题号命名空间或已规范化的编号只能通过管理员迁移流程修改`);
            }
        }
        if (dedicatedStructured) {
            if (Object.hasOwn(body, 'tag')) throw new ValidationError('tag', null, localizedErrorText`结构化题标签只能从知识导图选择`);
            const hasKnowledgeNodes = Object.hasOwn(body, 'knowledgeNodeIds');
            if (Object.hasOwn(body, 'pid') && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                throw new ValidationError('pid', null, localizedErrorText`只有站点管理员可自定义结构化题编号`);
            }
            if (hasKnowledgeNodes) {
                const effectiveHidden = Object.hasOwn(body, 'hidden') ? hidden : this.pdoc.hidden;
                const requirePublishedStructuredNodes =
                    effectiveHidden !== true || Boolean(await getProblemSchoolBank(domainId, this.pdoc.docId));
                try {
                    structuredKnowledge = await materializeKnowledgeMindmapTags(knowledgeNodeIds, {
                        required: false,
                        requirePublished: requirePublishedStructuredNodes,
                        field: 'knowledgeNodeIds',
                        actor: this.user,
                    });
                } catch (error) {
                    logger.warn(
                        'Structured knowledge save rejected domain=%s pid=%d kind=%s actor=%d stage=knowledge-materialize error=%o',
                        domainId,
                        this.pdoc.docId,
                        problemKind,
                        this.user._id,
                        error,
                    );
                    throw error;
                }
            }
        }
        if (metadataOnly) {
            if (
                !isDedicatedStructuredEditorKind(problemKind) ||
                content !== undefined ||
                antiAiMarkersInput !== undefined ||
                newPid !== undefined ||
                lockHidden !== undefined ||
                expectedStructureRevision !== undefined ||
                editorProblemKind ||
                structuredConfig ||
                completeCodeEvaluationDraft
            ) {
                throw new ValidationError('metadataOnly');
            }
            if (isStructuredMetadataOnly && Object.hasOwn(body, 'hidden') && hidden !== !!this.pdoc.hidden && !capabilities.canPublish) {
                throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
            }
            const pdoc = await problem.saveStructuredProblemMetadata({
                domainId,
                pid: this.pdoc.docId,
                actor: this.user._id,
                user: this.user,
                problemKind,
                metadata: {
                    title: title || this.pdoc.title,
                    ...(Object.hasOwn(body, 'hidden') ? { hidden } : {}),
                    ...(Object.hasOwn(body, 'difficulty') ? { difficulty: difficulty ?? this.pdoc.difficulty ?? 0 } : {}),
                    ...(structuredKnowledge
                        ? {
                              tag: structuredKnowledge.tags,
                              knowledgeNodeIds: structuredKnowledge.nodeIds,
                          }
                        : {}),
                },
            });
            const responsePid = this.pdoc.pid || pdoc.docId;
            this.response.body = { ok: true, pid: responsePid, problemKind };
            this.response.redirect = this.url('problem_detail', { pid: responsePid });
            return;
        }
        if (isProgrammingMetadataOnly) {
            const $metaUpdate: Partial<ProblemDoc> = {};
            if (!managed) {
                if (Object.hasOwn(body, 'title')) $metaUpdate.title = title;
                if (Object.hasOwn(body, 'difficulty')) $metaUpdate.difficulty = difficulty ?? 0;
            } else {
                const reloadManagedAuthoring = Object.hasOwn(body, 'title') || Boolean(managedKnowledge);
                const stableManaged = reloadManagedAuthoring
                    ? await requireStableCapabilityProblem(
                          this.user,
                          this.pdoc,
                          Object.hasOwn(body, 'title') || capabilities.canEditDraftMetadata ? 'metadata' : 'tag',
                          ['managedAuthoring'],
                      )
                    : this.pdoc;
                const currentManagedAuthoring = stableManaged.managedAuthoring;
                let nextManagedAuthoring = currentManagedAuthoring;
                if (Object.hasOwn(body, 'title')) {
                    if (currentManagedAuthoring?.metadataStatus !== 'draft') {
                        await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', ['title']);
                        throw new ValidationError('title', null, localizedErrorText`正式标题只能从统一题库审核入口确认`);
                    }
                    const workingTitle = title?.trim();
                    if (!workingTitle) throw new ValidationError('title');
                    $metaUpdate.title = `待审核 · ${workingTitle}`;
                    nextManagedAuthoring = { ...nextManagedAuthoring!, workingTitle };
                }
                if (managedKnowledge) {
                    nextManagedAuthoring = {
                        ...nextManagedAuthoring!,
                        selectedMindmapNodeIds: managedKnowledge.nodeIds,
                    };
                }
                if (nextManagedAuthoring !== currentManagedAuthoring) $metaUpdate.managedAuthoring = nextManagedAuthoring;
                if (Object.hasOwn(body, 'difficulty')) $metaUpdate.difficulty = difficulty ?? 0;
            }
            const pdoc = await problem.editAuthorized(domainId, this.pdoc.docId, $metaUpdate, this.user, {}, { expectedStructureRevision });
            const responsePid = pdoc.pid || pdoc.docId;
            this.response.body = { ok: true, pid: responsePid, problemKind };
            this.response.redirect = this.url('problem_detail', { pid: responsePid });
            return;
        }
        const structuredStatementSave =
            problemKind === 'programming' && (this.pdoc.statementFormat === 'structured-v1' || programmingStatementInput !== undefined);
        if (structuredStatementSave && content !== undefined) {
            throw new ValidationError('content', null, localizedErrorText`结构化题面不接受直接 Markdown 写入`);
        }
        if (!structuredStatementSave && content === undefined) throw new ValidationError('content');
        if (
            problemKind === 'programming' &&
            this.pdoc.authoringMode === 'managed' &&
            this.pdoc.managedAuthoring?.metadataStatus === 'draft' &&
            !this.pdoc.statementFormat &&
            !structuredStatementSave
        ) {
            throw new ValidationError('statementFormat', null, localizedErrorText`旧托管草稿必须先完成显式题面转换`);
        }
        const consumeStatementConfirmation = () => resolveDataWriteConfirmation(this, this.pdoc, 'statement-edit', activeContainerConfirmation);
        if (newPid === undefined) newPid = this.pdoc.pid || '';
        else if (typeof newPid !== 'string') newPid = `P${newPid}`;
        if (newPid !== this.pdoc.pid && (await problem.get(domainId, newPid))) throw new ProblemAlreadyExistError(newPid);
        const $update: Partial<ProblemDoc> = content === undefined ? {} : { content, html: false };
        if (Object.hasOwn(body, 'antiAiMarkers')) {
            if (antiAiMarkersInput === undefined) throw new ValidationError('antiAiMarkers');
            try {
                $update.antiAiMarkers = JSON.parse(antiAiMarkersInput);
            } catch {
                throw new ValidationError('antiAiMarkers', null, localizedErrorText`防 AI 标记 JSON 无效`);
            }
        }
        const statementOnlyEditor =
            capabilities.canEditContent &&
            !capabilities.canEditDraftMetadata &&
            !capabilities.canPublish &&
            !problem.canMaintainProblem(this.user, this.pdoc);
        if (!managed) {
            if (statementOnlyEditor) {
                const titleChanged = Object.hasOwn(body, 'title') && title !== this.pdoc.title;
                const difficultyChanged = Object.hasOwn(body, 'difficulty') && (difficulty ?? 0) !== (this.pdoc.difficulty ?? 0);
                const hiddenChanged = Object.hasOwn(body, 'hidden') && hidden !== !!this.pdoc.hidden;
                const lockHiddenChanged = Object.hasOwn(body, 'lockHidden') && !!lockHidden !== !!this.pdoc.lockHidden;
                const pidChanged = Object.hasOwn(body, 'pid') && newPid !== (this.pdoc.pid || '');
                if (titleChanged || difficultyChanged || hiddenChanged || lockHiddenChanged || pidChanged || structuredKnowledge) {
                    throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
                }
            } else {
                Object.assign($update, {
                    title,
                    pid: newPid,
                    ...(Object.hasOwn(body, 'hidden') ? { hidden } : {}),
                    ...(Object.hasOwn(body, 'difficulty') ? { difficulty: difficulty ?? 0 } : {}),
                    ...(Object.hasOwn(body, 'lockHidden') ? { lockHidden: !!lockHidden } : {}),
                    ...(structuredKnowledge
                        ? {
                              tag: structuredKnowledge.tags,
                              knowledgeNodeIds: structuredKnowledge.nodeIds,
                          }
                        : {}),
                });
            }
        } else {
            let nextManagedAuthoring = this.pdoc.managedAuthoring;
            if (Object.hasOwn(body, 'title')) {
                if (this.pdoc.managedAuthoring?.metadataStatus !== 'draft') {
                    await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', ['title']);
                    throw new ValidationError('title', null, localizedErrorText`正式标题只能从统一题库审核入口确认`);
                }
                const workingTitle = title?.trim();
                if (!workingTitle) throw new ValidationError('title');
                $update.title = `待审核 · ${workingTitle}`;
                nextManagedAuthoring = { ...nextManagedAuthoring!, workingTitle };
            }
            // A reviewed formal title travels in its own field, so a page loaded
            // while the problem was still a draft can never overwrite it.
            if (Object.hasOwn(body, 'formalTitle')) {
                if (!problem.canEditManagedFormalTitle(this.user, this.pdoc)) {
                    await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', ['formalTitle']);
                    throw new ValidationError('formalTitle', null, localizedErrorText`正式标题只能从统一题库审核入口确认`);
                }
                const correctedTitle = formalTitle?.trim();
                if (!correctedTitle) throw new ValidationError('formalTitle');
                if (correctedTitle !== this.pdoc.title) $update.title = correctedTitle;
            }
            if (managedKnowledge) {
                nextManagedAuthoring = {
                    ...nextManagedAuthoring!,
                    selectedMindmapNodeIds: managedKnowledge.nodeIds,
                };
            }
            if (nextManagedAuthoring !== this.pdoc.managedAuthoring) $update.managedAuthoring = nextManagedAuthoring;
            if (Object.hasOwn(body, 'pid')) $update.pid = newPid;
            if (Object.hasOwn(body, 'hidden')) $update.hidden = hidden;
            if (Object.hasOwn(body, 'tag')) $update.tag = tag ?? [];
            if (Object.hasOwn(body, 'difficulty')) $update.difficulty = difficulty ?? 0;
            if (Object.hasOwn(body, 'lockHidden')) $update.lockHidden = !!lockHidden;
        }
        let wantsConfirmedUnhide = false;
        if (managed && Object.hasOwn(body, 'hidden') && hidden === false && this.pdoc.hidden === true) {
            if (this.pdoc.managedAuthoring?.metadataStatus === 'confirmed') {
                if ($update.title !== undefined) {
                    await auditManagedWriteDenied(this, this.pdoc, 'edit', 'fields', ['formalTitle', 'hidden']);
                    throw new ValidationError('formalTitle', null, localizedErrorText`修改正式标题时不能同时公开题目`);
                }
                wantsConfirmedUnhide = true;
                delete ($update as { hidden?: boolean }).hidden;
            } else {
                throw new ValidationError('hidden', null, localizedErrorText`托管草稿必须从统一题库审核入口发布`);
            }
        }
        if (structuredStatementSave) {
            if (!programmingStatementInput) throw new ValidationError('programmingStatement');
            let programmingStatement: unknown;
            try {
                programmingStatement = JSON.parse(programmingStatementInput);
            } catch {
                throw new ValidationError('programmingStatement', null, localizedErrorText`结构化题面 JSON 无效`);
            }
            if (expectedStructureRevision == null) throw new ValidationError('expectedStructureRevision');
            let pdoc = await problem.saveProgrammingStatement({
                domainId,
                pid: this.pdoc.docId,
                user: this.user,
                expectedStructureRevision,
                programmingStatement,
                draftPlacement,
                activeContainerConfirmation: await consumeStatementConfirmation(),
                ...(conversionFingerprint ? { conversionFingerprint } : {}),
                ...(conversionUnclassified !== undefined ? { conversionUnclassified } : {}),
                metadata: $update,
            });
            if (wantsConfirmedUnhide) pdoc = await publishConfirmedManagedUnhide(this, { ...this.pdoc, ...pdoc });
            const responsePid = pdoc.pid || pdoc.docId;
            this.response.body = {
                ok: true,
                pid: responsePid,
                problemKind,
                statementFormat: pdoc.statementFormat,
                structureRevision: pdoc.structureRevision,
            };
            this.response.redirect = this.url('problem_detail', { pid: responsePid });
            return;
        }
        if (isDedicatedStructuredEditorKind(problemKind)) {
            if (editorProblemKind !== problemKind) throw new ValidationError('editorProblemKind');
            if (!structuredConfig) throw new ValidationError('structuredConfig');
            const parsedStructuredConfig = parseStructuredConfigInput(structuredConfig);
            assertStructuredCodeLanguageAllowed(problemKind, parsedStructuredConfig, this.domain);
            const pdoc = await problem.saveStructuredProblem({
                domainId,
                pid: this.pdoc.docId,
                actor: this.user._id,
                user: this.user,
                expectedStructureRevision,
                problemKind,
                content,
                config: parsedStructuredConfig,
                metadata: $update,
                completeCodeEvaluationDraft,
                activeContainerConfirmation: await consumeStatementConfirmation(),
            });
            const responsePid = newPid || pdoc.docId;
            this.response.body = {
                ok: true,
                pid: responsePid,
                problemKind,
                codeEvaluationStatus: pdoc.codeEvaluationStatus,
                structureRevision: pdoc.structureRevision,
            };
            this.response.redirect = this.url(pdoc.codeEvaluationStatus === 'draft' ? 'problem_edit' : 'problem_detail', { pid: responsePid });
            return;
        }
        if (editorProblemKind || structuredConfig || completeCodeEvaluationDraft) throw new ValidationError('problemKind');
        let pdoc = this.pdoc;
        if (Object.keys($update).length || !wantsConfirmedUnhide) {
            pdoc = await problem.editAuthorized(
                domainId,
                this.pdoc.docId,
                $update,
                this.user,
                {},
                {
                    expectedStructureRevision,
                    draftPlacement,
                    activeContainerConfirmation: await consumeStatementConfirmation(),
                },
            );
        }
        if (wantsConfirmedUnhide) pdoc = await publishConfirmedManagedUnhide(this, { ...this.pdoc, ...pdoc });
        const responsePid = newPid || pdoc.docId;
        this.response.body = { ok: true, pid: responsePid, problemKind };
        this.response.redirect = this.url('problem_detail', { pid: responsePid });
    }
}

export class ProblemVirtualOwnerHandler extends ProblemManageHandler {
    @route('pid', Types.ProblemId)
    @post('targetUid', Types.String)
    @post('expectedRevision', Types.PositiveInt, true)
    @post('expectedStructureRevision', Types.PositiveInt, true)
    async post(
        _domainId: string,
        _pid: string | number,
        targetUid: string,
        expectedRevision?: number,
        expectedStructureRevision?: number,
    ) {
        if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
        }
        if (this.session?.sudoUid) {
            throw new ForbiddenError(localizedErrorText`请先退出代理身份再转移题目归属`);
        }
        const resolvedExpectedRevision = expectedRevision ?? expectedStructureRevision;
        const result = await problem.setVirtualOwner(this.pdoc.domainId, this.pdoc.docId, {
            targetUid,
            actor: this.user,
            ...(resolvedExpectedRevision !== undefined ? { expectedRevision: resolvedExpectedRevision } : {}),
        });
        this.response.template = null;
        this.response.body = {
            ok: true,
            owner: result.owner,
            ownerName: result.ownerName,
            virtualOwner: result.virtualOwner,
            structureRevision: result.structureRevision,
        };
    }
}

export class ProblemProgrammingTagPreviewHandler extends ProblemManageHandler {
    @route('pid', Types.ProblemId)
    @post('knowledgeMapId', Types.String, true)
    @post('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    async post(_domainId: string, _pid: string | number, knowledgeMapId = '', knowledgeNodeIds: string[] = []) {
        try {
            const bodyFields = Object.keys(this.request.body || {});
            if (bodyFields.some((field) => !['knowledgeMapId', 'knowledgeNodeIds'].includes(field))) {
                throw new ValidationError('fields', null, localizedErrorText`标签预览只接受公共知识导图节点`);
            }
            const domainId = this.pdoc.domainId;
            await problem.assertProgrammingTagNormalizationUnlocked(domainId, this.pdoc.docId);
            const [live, storedSchoolBank] = await Promise.all([
                requireStableCapabilityProblem(this.user, this.pdoc, 'tag', problem.PROJECTION_MANAGED_EDITOR),
                getProblemSchoolBank(domainId, this.pdoc.docId),
            ]);
            const requiresPublishedPublicNode = live.hidden !== true || Boolean(storedSchoolBank);
            const allowEmpty = !requiresPublishedPublicNode && live.authoringMode !== 'managed';
            const preview = await previewProgrammingTagNormalization({
                domainId,
                docId: live.docId,
                problemKind: effectiveProblemKind(live),
                structureRevision: live.structureRevision,
                currentTags: live.tag || [],
                currentKnowledgeMapId: live.knowledgeMapId,
                currentKnowledgeNodeIds: resolveProblemKnowledgeNodeIds(live, `problem ${live.domainId}/${live.docId}`),
                ...(knowledgeMapId ? { targetKnowledgeMapId: knowledgeMapId } : {}),
                selectedNodeIds: knowledgeNodeIds,
                actor: this.user,
                allowEmpty,
                requirePublished: requiresPublishedPublicNode,
            });
            logger.info(
                'Programming tag normalization previewed domain=%s pid=%s docId=%d actor=%d stage=preview result=success oldTagCount=%d sourceTemplate=%s selectedNodeCount=%d addedTagCount=%d removedTagCount=%d revision=%s addedTags=%o removedTags=%o',
                domainId,
                live.pid || `P${live.docId}`,
                live.docId,
                this.user._id,
                live.tag?.length || 0,
                preview.sourceTags.length,
                preview.selectedNodeIds.length,
                preview.addedTags.length,
                preview.removedTags.length,
                live.structureRevision ?? 'legacy',
                preview.sourceTags,
                preview.addedTags,
                preview.removedTags,
            );
            this.response.body = {
                ok: true,
                preview: await programmingTagPreviewResponse(preview, this.user),
                structureRevision: live.structureRevision,
            };
        } catch (error) {
            logProgrammingTagNormalizationRejected(this.pdoc, this.user._id, 'preview', knowledgeNodeIds, error);
            throw error;
        }
    }
}

export class ProblemProgrammingTagApplyHandler extends ProblemManageHandler {
    @route('pid', Types.ProblemId)
    @post('knowledgeMapId', Types.String, true)
    @post('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    @post('intent', Types.String)
    @post('confirmed', Types.Boolean)
    @post('previewFingerprint', Types.String)
    async post(
        _domainId: string,
        _pid: string | number,
        knowledgeMapId = '',
        knowledgeNodeIds: string[] = [],
        intent: string,
        confirmed: boolean,
        previewFingerprint: string,
    ) {
        try {
            const bodyFields = Object.keys(this.request.body || {});
            const allowedFields = new Set(['knowledgeMapId', 'knowledgeNodeIds', 'intent', 'confirmed', 'previewFingerprint']);
            if (bodyFields.some((field) => !allowedFields.has(field))) {
                throw new ValidationError('fields', null, localizedErrorText`标签规范化请求包含未允许字段`);
            }
            if (intent !== 'normalize' || confirmed !== true) {
                throw new ValidationError('confirmed', null, localizedErrorText`请先查看完整增删预览并明确确认`);
            }
            const result = await problem.applyProgrammingTagNormalization({
                domainId: this.pdoc.domainId,
                pid: this.pdoc.docId,
                user: this.user,
                ...(knowledgeMapId ? { targetKnowledgeMapId: knowledgeMapId } : {}),
                selectedNodeIds: knowledgeNodeIds,
                previewFingerprint,
            });
            const appliedNodeIds = result.preview.selectedNodeIds.map(String);
            const appliedMapIds = (result.preview.knowledgeMapIds || (result.preview.knowledgeMapId ? [result.preview.knowledgeMapId] : [])).map(String);
            this.response.body = {
                ok: true,
                pid: result.pdoc.pid || result.pdoc.docId,
                structureRevision: result.pdoc.structureRevision,
                programmingTagState: {
                    mode: 'converted',
                    knowledgeMapId: result.preview.knowledgeMapId ? String(result.preview.knowledgeMapId) : '',
                    knowledgeMapIds: appliedMapIds,
                    knowledgeMapTitle: result.preview.knowledgeMapTitle,
                    sourceTags: result.preview.sourceTags,
                    selectedNodeIds: appliedNodeIds,
                },
            };
        } catch (error) {
            logProgrammingTagNormalizationRejected(this.pdoc, this.user._id, 'confirm', knowledgeNodeIds, error);
            throw error;
        }
    }
}

abstract class DedicatedStructuredCreateHandler extends Handler {
    abstract problemKind: DedicatedStructuredEditorKind;

    async get() {
        if (!problem.canCreateAllProblemKinds(this.user)) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        const [knowledgeMaps, knowledgeMindmapOptions] = await Promise.all([
            listKnowledgeMapsForProblemSelection(),
            listKnowledgeMindmapOptions({ actor: this.user }),
        ]);
        const defaultMapId = knowledgeMaps.length === 1 ? knowledgeMaps[0].id : '';
        this.response.template = structuredEditorTemplate(this.problemKind);
        this.response.body = {
            page_name: `problem_create_${this.problemKind}`,
            editorProblemKind: this.problemKind,
            structuredConfig: defaultDedicatedConfig(this.problemKind),
            pdoc: { hidden: true, problemKind: this.problemKind, knowledgeMapId: defaultMapId, knowledgeNodeIds: [] },
            knowledgeMaps,
            knowledgeMindmapOptions,
            canUseCustomPid: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
        };
        if ([PROGRAM_FILL_KIND, FUNCTION_KIND].includes(this.problemKind as any)) {
            this.response.body.langRange = structuredCodeLanguageRange(this.domain);
        }
    }

    @post('title', Types.Title)
    @post('content', Types.Content, true)
    @post('pid', Types.ProblemId, true, (i) => /^(?:[a-z0-9]{1,10}-)?[a-z][a-z0-9]*$/i.test(i))
    @post('difficulty', Types.UnsignedInt, (i) => +i <= 10, true)
    @post('knowledgeMapId', Types.String, true)
    @post('knowledgeNodeIds', Types.CommaSeperatedArray, true)
    @post('editorProblemKind', Types.String)
    @post('structuredConfig', Types.Content)
    @post('codeEvaluationDraft', Types.Boolean, true)
    async post(
        _domainId: string,
        title: string,
        content: string | undefined,
        pid: string | number = '',
        difficulty = 0,
        _knowledgeMapId = '',
        knowledgeNodeIds: string[] = [],
        editorProblemKind = '',
        structuredConfig = '',
        codeEvaluationDraft = false,
    ) {
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        if (!problem.canCreateAllProblemKinds(this.user)) throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        const canUseCustomPid = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        const allowedFields = new Set([
            'title',
            'content',
            'difficulty',
            'knowledgeMapId',
            'knowledgeNodeIds',
            'editorProblemKind',
            'structuredConfig',
            'codeEvaluationDraft',
            ...(canUseCustomPid ? ['pid'] : []),
        ]);
        const unknownFields = Object.keys(this.request.body || {}).filter((field) => !allowedFields.has(field));
        if (unknownFields.length) {
            logger.warn(
                'Structured problem create rejected domain=%s kind=%s actor=%d fields=%o stage=field-gate result=denied',
                domainId,
                this.problemKind,
                this.user._id,
                unknownFields,
            );
            throw new ValidationError('fields', null, localizedErrorText`结构化题创建不接受字段：${unknownFields.join(', ')}`);
        }
        if (editorProblemKind !== this.problemKind) {
            throw new ValidationError('editorProblemKind');
        }
        const parsedConfig = parseStructuredConfigInput(structuredConfig);
        const requiresCodeEvaluationDraft = createRequestUsesCodeEvaluationDraft(this.problemKind, parsedConfig);
        if (requiresCodeEvaluationDraft !== codeEvaluationDraft) {
            if (requiresCodeEvaluationDraft) {
                throw new ValidationError('codeEvaluationDraft', null, localizedErrorText`代码评测题必须先创建真实隐藏草稿`);
            }
            throw new ValidationError('codeEvaluationDraft', null, localizedErrorText`当前题型或模式不能创建代码评测草稿`);
        }
        let persistedConfig = parsedConfig;
        if (codeEvaluationDraft) {
            if (Object.hasOwn(this.request.body || {}, 'content')) {
                throw new ValidationError('content', null, localizedErrorText`代码评测草稿第一阶段不接受题面、模板或测试数据`);
            }
            persistedConfig = normalizeCodeEvaluationDraftCreationConfig(this.problemKind, parsedConfig);
            assertStructuredCodeLanguageAllowed(this.problemKind, persistedConfig, this.domain);
        } else if (content === undefined) {
            throw new ValidationError('content');
        }
        if (typeof pid !== 'string') pid = `P${pid}`;
        if (pid && (await problem.get(domainId, pid))) throw new ProblemAlreadyExistError(pid);
        let knowledge: Awaited<ReturnType<typeof materializeKnowledgeMindmapTags>>;
        try {
            knowledge = await materializeKnowledgeMindmapTags(knowledgeNodeIds, {
                required: false,
                field: 'knowledgeNodeIds',
                actor: this.user,
            });
        } catch (error) {
            logger.warn(
                'Structured knowledge create rejected domain=%s kind=%s actor=%d stage=knowledge-materialize error=%o',
                domainId,
                this.problemKind,
                this.user._id,
                error,
            );
            throw error;
        }
        const docId = await problem.createProblemByKind(this.problemKind, domainId, pid, title, content || '', this.user._id, knowledge.tags, {
            difficulty,
            structuredConfig: persistedConfig,
            knowledgeNodeIds: knowledge.nodeIds,
            ...(codeEvaluationDraft ? { codeEvaluationStatus: 'draft' as const } : {}),
        });
        if (codeEvaluationDraft) {
            logger.info(
                'Code evaluation draft created domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=create structureRevision=1 result=draft',
                domainId,
                pid || `P${docId}`,
                docId,
                this.problemKind,
                this.user._id,
            );
        }
        this.response.body = {
            ok: true,
            pid: pid || docId,
            hidden: true,
            problemKind: this.problemKind,
            ...(codeEvaluationDraft ? { codeEvaluationStatus: 'draft' } : {}),
            structureRevision: 1,
        };
        this.response.redirect = this.url('problem_edit', { pid: pid || docId });
    }
}

export class ProblemCreateSingleHandler extends DedicatedStructuredCreateHandler {
    problemKind = BASIC_OBJECTIVE_KIND.single;
}
export class ProblemCreateMultiHandler extends DedicatedStructuredCreateHandler {
    problemKind = BASIC_OBJECTIVE_KIND.multi;
}
export class ProblemCreateTrueFalseHandler extends DedicatedStructuredCreateHandler {
    problemKind = BASIC_OBJECTIVE_KIND.trueFalse;
}
export class ProblemCreateBlankHandler extends DedicatedStructuredCreateHandler {
    problemKind = BASIC_OBJECTIVE_KIND.blank;
}

export class ProblemCreateSubjectiveHandler extends DedicatedStructuredCreateHandler {
    problemKind = SUBJECTIVE_KIND;
}
export class ProblemCreateProgramFillHandler extends DedicatedStructuredCreateHandler {
    problemKind = PROGRAM_FILL_KIND;
}
export class ProblemCreateFunctionHandler extends DedicatedStructuredCreateHandler {
    problemKind = FUNCTION_KIND;
}

export class ProblemConfigHandler extends ProblemManageHandler {
    async prepare() {
        if (this.tdoc) throw new ContestNotEndedError();
        this.pdoc = await requireStableViewDataProblem(this.user, this.pdoc, problem.PROJECTION_MANAGED_EDITOR);
        this.canEditLoadedProblem = problem.canEditProblemContent(this.user, this.pdoc);
        if (this.response.body) {
            this.response.body.pdoc = this.pdoc;
            this.response.body.problemAuthoringCapabilities = problemAuthoringCapabilities(this.user, this.pdoc);
            this.response.body.canEditProblem = this.canEditLoadedProblem;
            this.response.body.canDeleteProblem = problem.canDeleteProblem(this.user, this.pdoc);
        }
    }

    async get() {
        this.pdoc = await requireStableViewDataProblem(this.user, this.pdoc, problem.PROJECTION_MANAGED_EDITOR);
        if (this.pdoc.reference) throw new ProblemIsReferencedError(localizedErrorText`edit config`);
        if (effectiveProblemKind(this.pdoc) !== 'programming') {
            throw new ValidationError('problemKind', null, localizedErrorText`结构化题或客观题配置请在题目编辑页修改`);
        }
        const capabilities = problemAuthoringCapabilities(this.user, this.pdoc);
        this.response.body.pdoc = this.pdoc;
        this.response.body.problemAuthoringCapabilities = capabilities;
        if (capabilities.canViewSelfCheck) {
            const selfCheckSummary = await loadProblemSelfCheckSummary(this.pdoc.domainId, this.pdoc.docId, {
                translate: handlerTranslator(this),
            });
            if (selfCheckSummary) this.response.body.selfCheckSummary = selfCheckSummary;
        }
        this.response.body.dataWriteGuard = capabilities.canEditData ? await dataWriteGuardState(this, this.pdoc) : { active: [], canOverride: false };
        this.response.body.testdata = sortFiles(this.pdoc.data || []);
        const configFile = testdataConfigName(this.pdoc.data || []);
        this.response.body.config = '';
        if (configFile) {
            try {
                this.response.body.config = (
                    await streamToBuffer(await storage.get(`problem/${this.pdoc.domainId}/${this.pdoc.docId}/testdata/${configFile}`))
                ).toString();
            } catch (error) {
                logger.error(
                    'Problem config read failed domain=%s pid=%d file=%s error=%o',
                    this.pdoc.domainId,
                    this.pdoc.docId,
                    configFile,
                    error,
                );
                throw error;
            }
        }
        this.response.template = 'problem_config.html';
    }
}

export class FileHandleZipReader extends Reader<fsPromises.FileHandle> {
    size = 0;

    constructor(private readonly fh: fsPromises.FileHandle) {
        super(fh);
    }

    async init(): Promise<void> {
        const stat = await this.fh.stat();
        this.size = stat.size;
        await super.init?.();
    }

    async readUint8Array(index: number, length: number): Promise<Uint8Array> {
        if (!Number.isFinite(index) || index < 0 || !Number.isFinite(length) || index >= this.size || length <= 0) {
            return new Uint8Array(0);
        }
        const toRead = Math.min(length, this.size - index);
        const out = new Uint8Array(toRead);
        let offset = 0;
        while (offset < toRead) {
            const { bytesRead } = await this.fh.read(out, offset, toRead - offset, index + offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        return offset === toRead ? out : out.slice(0, offset);
    }
}

class LazyZipEntryStream extends PassThrough {
    private started = false;
    private finished = false;
    private readonly controller = new AbortController();
    private extraction: Promise<void> | null = null;
    private extractionError: unknown = null;

    constructor(private readonly fileEntry: FileEntry) {
        super();
        const abortExtraction = () => {
            if (this.started && !this.finished && !this.writableFinished && !this.controller.signal.aborted) {
                this.controller.abort();
            }
        };
        this.once('close', abortExtraction);
    }

    override _read(size: number): void {
        if (!this.started && !this.destroyed) {
            this.startExtraction();
        }
        super._read(size);
    }

    private startExtraction(): void {
        if (this.started) return;
        this.started = true;
        this.extraction = this.fileEntry
            .getData(Writable.toWeb(this), { signal: this.controller.signal })
            .then(() => {
                this.finished = true;
            })
            .catch((error) => {
                this.finished = true;
                if (this.controller.signal.aborted) {
                    if (!this.destroyed) this.destroy();
                    return;
                }
                const normalized = error instanceof Error ? error : new Error(String(error));
                this.extractionError = normalized;
                if (!this.destroyed) {
                    this.destroy(normalized);
                }
            });
    }

    async cleanup(failed: boolean): Promise<void> {
        if (!this.started) {
            if (!this.destroyed) this.destroy();
            return;
        }
        if (failed || (!this.finished && !this.writableEnded)) {
            if (!this.controller.signal.aborted) this.controller.abort();
            if (!this.destroyed) this.destroy();
        }
        if (this.extraction) {
            await this.extraction;
        }
        if (!failed && this.extractionError) {
            throw this.extractionError;
        }
    }
}

export class ProblemFilesHandler extends ProblemDetailHandler {
    notUsage = true;

    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    @param('d', Types.CommaSeperatedArray, true)
    @param('sidebar', Types.Boolean)
    async get({}, d = ['testdata', 'additional_file'], sidebar = false) {
        if (this.tdoc) throw new ContestNotEndedError();
        const canViewData = canViewDataForProblem(this.user, this.pdoc);
        const canEditContent = this.canEditLoadedProblem || problem.canEditProblemContent(this.user, this.pdoc);
        if (!canViewData && canEditContent) {
            this.pdoc = await requireStableCapabilityProblem(this.user, this.pdoc, 'content', problem.PROJECTION_MANAGED_EDITOR);
        } else {
            this.pdoc = await requireStableViewDataProblem(this.user, this.pdoc, problem.PROJECTION_MANAGED_EDITOR);
        }
        const capabilities = problemAuthoringCapabilities(this.user, this.pdoc);
        const canEditData = capabilities.canEditData;
        const canEditAdditional = canEditData || capabilities.canEditContent;
        this.canEditLoadedProblem = canEditData;
        // The files page shares the editor workspace but does not inherit
        // ProblemManageHandler. Publish the same server-computed capability
        // contract so managed authors, maintainers, verifiers and administrators
        // see consistent navigation and read-only states.
        const responsePdoc = capabilities.canViewData ? this.pdoc : { ...this.pdoc, data: [] };
        this.response.body.pdoc = responsePdoc;
        this.response.body.problemAuthoringCapabilities = capabilities;
        if (capabilities.canViewSelfCheck) {
            const selfCheckSummary = await loadProblemSelfCheckSummary(this.pdoc.domainId, this.pdoc.docId, {
                translate: handlerTranslator(this),
            });
            if (selfCheckSummary) this.response.body.selfCheckSummary = selfCheckSummary;
        }
        this.response.body.dataWriteGuard = canEditAdditional ? await dataWriteGuardState(this, this.pdoc) : { active: [], canOverride: false };
        this.response.body.testdata = capabilities.canViewData ? sortFiles(this.pdoc.data || []) : [];
        this.response.body.additional_file = sortFiles(this.pdoc.additional_file || []);
        this.response.body.reference = this.pdoc.reference;
        this.response.pjax = d.map((i) => ['partials/problem_files.html', { filetype: i, sidebar, can_edit: i === 'testdata' ? canEditData : canEditAdditional }]);
        if (!sidebar) this.response.pjax.push(['partials/problem-sidebar-information.html', {}]);
        this.response.template = 'problem_files.html';
    }

    async post() {
        if (this.args.operation === 'get_links') return;
        await assertManagedFileWriteBody(this, this.pdoc);
        const body = (this.request?.body || {}) as Record<string, unknown>;
        const operation = String(this.args.operation || body.operation || '');
        const rawType = String(body.type ?? (this.args as any)?.type ?? 'testdata');
        const isAdditionalFileOp =
            ['upload_file', 'rename_files', 'delete_files'].includes(operation) && rawType === 'additional_file';
        const isPrepareAttachmentOp =
            operation === 'prepare_data_write' &&
            String(body.writeOperation || '') !== 'generate-testdata-request';
        const allowsContentFallback = isAdditionalFileOp || isPrepareAttachmentOp;
        const canEditData = problem.canEditProblemData(this.user, this.pdoc);
        const canEditContent = this.canEditLoadedProblem || problem.canEditProblemContent(this.user, this.pdoc);
        const requiredCapability: 'data' | 'content' =
            allowsContentFallback && !canEditData && canEditContent ? 'content' : 'data';
        // File-write policy must inspect the canonical lifecycle config. The
        // normal editor projection parses config into a client-safe view, and
        // incomplete code-evaluation drafts intentionally cannot be rendered
        // through that view yet. Using it here made a valid compile-mode
        // program-fill draft look as if it did not support testdata.
        this.pdoc = await requireStableCapabilityProblem(this.user, this.pdoc, requiredCapability, problem.PROJECTION_MANAGED_EDITOR, true);
        this.canEditLoadedProblem =
            requiredCapability === 'data' ? problem.canEditProblemData(this.user, this.pdoc) : problem.canEditProblemContent(this.user, this.pdoc);
        if (this.pdoc.reference) throw new ProblemIsReferencedError(localizedErrorText`edit files`);
        await assertProblemWriteCapability(this, this.pdoc, this.canEditLoadedProblem, 'files', requiredCapability);
    }

    @post('writeOperation', Types.Range(DATA_WRITE_CONFIRMATION_OPERATIONS))
    async postPrepareDataWrite(_domainId: string, writeOperation: ProblemDataWriteOperation) {
        const scope = problem.canEditProblemData(this.user, this.pdoc) ? 'data' : 'statement';
        this.response.body = await dataWriteGuardState(this, this.pdoc, scope, writeOperation);
    }

    @post('files', Types.Set)
    @post('type', Types.Range(['testdata', 'additional_file']), true)
    async postGetLinks(_domainId: string, files: Set<unknown>, type: 'testdata' | 'additional_file' = 'testdata') {
        if (type === 'testdata' && this.pdoc.reference) {
            throw new ProblemIsReferencedError(localizedErrorText`download testdata.`);
        }
        if (type === 'testdata') {
            const dataViewable = await getViewDataAuthorizedForProblem(this.pdoc.domainId, this.pdoc.docId, this.user);
            if (dataViewable) this.pdoc = dataViewable;
            else {
                if (!this.user.hasPriv(PRIV.PRIV_READ_PROBLEM_DATA)) this.checkPerm(PERM.PERM_READ_PROBLEM_DATA);
                if (this.tdoc && !contest.isDone(this.tdoc)) throw new ContestNotEndedError(this.tdoc.domainId, this.tdoc.docId);
            }
        }
        if (this.pdoc.reference) this.pdoc = await problem.get(this.pdoc.reference.domainId, this.pdoc.reference.pid);
        const { names, metadata } = validateProblemBulkDownloadFiles(this, this.pdoc, type, files);
        const requestedNames = new Set(names);
        const links: Record<string, string> = Object.create(null);
        const size = Math.sum(metadata.filter((file) => requestedNames.has(file.name)).map((file) => file.size || 0)) || 0;
        await oplog.log(this, 'download.problem.bulk', {
            target: names.map((file) => `problem/${this.pdoc.domainId}/${this.pdoc.docId}/${type}/${file}`),
            size,
        });
        const signedLinks = await storage.signDownloadLinks(
            names.map((file) => ({
                path: `problem/${this.pdoc.domainId}/${this.pdoc.docId}/${type}/${file}`,
                filename: file,
            })),
            false,
            'user',
        );
        names.forEach((file, index) => {
            links[file] = signedLinks[index];
        });
        this.response.body.links = links;
    }

    @post('filename', Types.Filename, true)
    @post('type', Types.Range(['testdata', 'additional_file']), true)
    @post('activeContainerConfirmation', Types.String, true)
    async postUploadFile(_domainId: string, filename: string, type = 'testdata', activeContainerConfirmation?: string) {
        const domainId = this.pdoc.domainId;
        if (type === 'testdata' && !allowsStructuredTestdata(this.pdoc)) {
            throw new ValidationError('type', null, localizedErrorText`此结构化题不接受 testdata 文件写入`);
        }
        const file = this.request.files.file;
        if (!file) throw new ValidationError('file');
        filename = (filename || file.originalFilename || randomstring(16)).trim();
        if (type === 'testdata' && this.pdoc.problemKind !== undefined && this.pdoc.problemKind !== 'programming') {
            if (isProblemConfigFilename(filename)) {
                throw new ValidationError('filename', null, localizedErrorText`结构化题配置不通过 testdata 文件修改`);
            }
            if (filename.toLowerCase().endsWith('.zip')) {
                throw new ValidationError('filename', null, localizedErrorText`结构化编译题请直接上传测试数据文件`);
            }
        }
        const isZipTestdata = filename.toLowerCase().endsWith('.zip') && type === 'testdata';
        if (isZipTestdata && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            const maxFileSize = this.ctx.setting.get('limit.problem_files_max_size');
            const existingSize = Math.sum(
                (this.pdoc.data || []).map((i) => i.size),
                (this.pdoc.additional_file || []).map((i) => i.size),
            );
            if (existingSize + (file.size || 0) >= maxFileSize) {
                throw new FileLimitExceededError('size');
            }
        }
        interface PreparedUploadEntry {
            type: string;
            name: string;
            source: string;
            size: number;
            open: () => {
                data: PassThrough | string;
                cleanup: (failed: boolean) => Promise<void>;
            };
        }
        const files: PreparedUploadEntry[] = [];
        let zipHandle: fsPromises.FileHandle | null = null;
        let zipReader: ZipReader<fsPromises.FileHandle> | null = null;
        try {
            if (isZipTestdata) {
                let entries: Entry[];
                try {
                    zipHandle = await fsPromises.open(file.filepath, 'r');
                    zipReader = new ZipReader(new FileHandleZipReader(zipHandle));
                    entries = await zipReader.getEntries();
                } catch (e: any) {
                    throw localizeErrorParameter(new ValidationError('zip', null, e.message), 2, 'Unable to read the archive: {0}', e.message);
                }
                for (const entry of entries) {
                    if (!entry.filename || entry.directory === true || !entry.getData) continue;
                    const fileEntry = entry;
                    files.push({
                        type,
                        name: sanitize(basename(fileEntry.filename.replaceAll('\\', '/'))).trim(),
                        source: fileEntry.filename,
                        size: fileEntry.uncompressedSize,
                        open: () => {
                            const stream = new LazyZipEntryStream(fileEntry);
                            return {
                                data: stream,
                                cleanup: (failed: boolean) => stream.cleanup(failed),
                            };
                        },
                    });
                }
                assertDistinctFileTargets(files);
                const config = testdataConfigName(files);
                if (config) {
                    testdataConfigName(this.pdoc.data || []);
                    // Validate and persist the sole configuration before writing other archive entries.
                    const index = files.findIndex((entry) => entry.name === config);
                    files.unshift(...files.splice(index, 1));
                }
            } else {
                files.push({
                    type,
                    name: filename,
                    source: filename,
                    size: file.size,
                    open: () => ({
                        data: file.filepath,
                        cleanup: async () => undefined,
                    }),
                });
            }
            if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                if (
                    (this.pdoc.data?.length || 0) + (this.pdoc.additional_file?.length || 0) + files.length >=
                    this.ctx.setting.get('limit.problem_files_max')
                ) {
                    throw new FileLimitExceededError('count');
                }
                const size = Math.sum(
                    (this.pdoc.data || []).map((i) => i.size),
                    (this.pdoc.additional_file || []).map((i) => i.size),
                    files.map((i) => i.size),
                );
                if (size >= this.ctx.setting.get('limit.problem_files_max_size')) {
                    throw new FileLimitExceededError('size');
                }
            }
            const runFileClaim =
                type === 'additional_file' && typeof problem.withAuthorizedAdditionalFileWriteClaim === 'function'
                    ? problem.withAuthorizedAdditionalFileWriteClaim.bind(problem)
                    : problem.withAuthorizedDataWriteClaim.bind(problem);
            await runFileClaim(
                domainId,
                this.pdoc.docId,
                this.user,
                'files-upload',
                async (claim) => {
                    for (const entry of files) {
                        const opened = entry.open();
                        let failed = false;
                        try {
                            if (entry.type === 'testdata') {
                                await problem.addTestdataWithClaim(claim, entry.name, opened.data, this.user._id);
                            } else {
                                await problem.addAdditionalFileWithClaim(claim, entry.name, opened.data, this.user._id);
                            }
                        } catch (error) {
                            failed = true;
                            throw error;
                        } finally {
                            await opened.cleanup(failed);
                        }
                    }
                },
                { activeContainerConfirmation: await resolveDataWriteConfirmation(this, this.pdoc, 'files-upload', activeContainerConfirmation) },
            );
        } finally {
            try {
                if (zipReader) await zipReader.close();
            } finally {
                if (zipHandle) await zipHandle.close();
            }
        }
        const includeTests = type === 'testdata';
        if (includeTests || (type === 'additional_file' && this.pdoc.problemKind !== undefined)) {
            const latest = await problem.get(domainId, this.pdoc.docId, includeTests ? ['structureRevision', 'data'] : ['structureRevision'], true);
            if (!latest) throw new ProblemNotFoundError(domainId, this.pdoc.docId);
            this.back({
                ok: true,
                operation: 'upload_file',
                type,
                filename,
                structureRevision: latest.structureRevision,
                ...(includeTests ? { testdata: sortFiles(latest.data || []) } : {}),
            });
            return;
        }
        this.back({ ok: true, operation: 'upload_file', type, filename });
    }

    @post('files', Types.ArrayOf(Types.Filename))
    @post('newNames', Types.ArrayOf(Types.Filename))
    @post('type', Types.Range(['testdata', 'additional_file']), true)
    @post('activeContainerConfirmation', Types.String, true)
    async postRenameFiles(
        _domainId: string,
        files: string[],
        newNames: string[],
        type: 'testdata' | 'additional_file' = 'testdata',
        activeContainerConfirmation?: string,
    ) {
        const domainId = this.pdoc.domainId;
        newNames = newNames.map((name) => name.trim());
        if (type === 'testdata' && !allowsStructuredTestdata(this.pdoc)) {
            throw new ValidationError('type', null, localizedErrorText`此结构化题不接受 testdata 文件写入`);
        }
        if (
            type === 'testdata' &&
            this.pdoc.problemKind !== undefined &&
            this.pdoc.problemKind !== 'programming' &&
            [...files, ...newNames].some(isProblemConfigFilename)
        ) {
            throw new ValidationError('newNames');
        }
        if (files.length !== newNames.length) throw new ValidationError('files', 'newNames');
        const existing = type === 'testdata' ? this.pdoc.data : this.pdoc.additional_file;
        assertProblemFileRename(existing || [], files, newNames, type);
        const runRenameClaim =
            type === 'additional_file' && typeof problem.withAuthorizedAdditionalFileWriteClaim === 'function'
                ? problem.withAuthorizedAdditionalFileWriteClaim.bind(problem)
                : problem.withAuthorizedDataWriteClaim.bind(problem);
        await runRenameClaim(
            domainId,
            this.pdoc.docId,
            this.user,
            'files-rename',
            async (claim) => {
                for (let index = 0; index < files.length; index++) {
                    const file = files[index];
                    const newName = newNames[index];
                    if (type === 'testdata') {
                        await problem.renameTestdataWithClaim(claim, file, newName, this.user._id);
                    } else {
                        await problem.renameAdditionalFileWithClaim(claim, file, newName, this.user._id);
                    }
                }
            },
            { activeContainerConfirmation: await resolveDataWriteConfirmation(this, this.pdoc, 'files-rename', activeContainerConfirmation) },
        );
        this.back();
    }

    @post('files', Types.ArrayOf(Types.Filename))
    @post('type', Types.Range(['testdata', 'additional_file']), true)
    @post('activeContainerConfirmation', Types.String, true)
    async postDeleteFiles(_domainId: string, files: string[], type = 'testdata', activeContainerConfirmation?: string) {
        const domainId = this.pdoc.domainId;
        if (type === 'testdata' && !allowsStructuredTestdata(this.pdoc)) {
            throw new ValidationError('type', null, localizedErrorText`此结构化题不接受 testdata 文件写入`);
        }
        if (
            type === 'testdata' &&
            this.pdoc.problemKind !== undefined &&
            this.pdoc.problemKind !== 'programming' &&
            files.some(isProblemConfigFilename)
        ) {
            throw new ValidationError('files');
        }
        const runDeleteClaim =
            type === 'additional_file' && typeof problem.withAuthorizedAdditionalFileWriteClaim === 'function'
                ? problem.withAuthorizedAdditionalFileWriteClaim.bind(problem)
                : problem.withAuthorizedDataWriteClaim.bind(problem);
        await runDeleteClaim(
            domainId,
            this.pdoc.docId,
            this.user,
            'files-delete',
            (claim) =>
                type === 'testdata'
                    ? problem.delTestdataWithClaim(claim, files, this.user._id)
                    : problem.delAdditionalFileWithClaim(claim, files, this.user._id),
            { activeContainerConfirmation: await resolveDataWriteConfirmation(this, this.pdoc, 'files-delete', activeContainerConfirmation) },
        );
        this.back();
    }

    @post('std', Types.Filename)
    @post('gen', Types.Filename)
    @post('activeContainerConfirmation', Types.String, true)
    async postGenerateTestdata(_domainId: string, std: string, gen: string, activeContainerConfirmation?: string) {
        const domainId = this.pdoc.domainId;
        const confirmation = await resolveDataWriteConfirmation(this, this.pdoc, 'generate-testdata-request', activeContainerConfirmation);
        let enqueueError: unknown;
        const rid = await problem.withAuthorizedDataWriteClaim(
            domainId,
            this.pdoc.docId,
            this.user,
            'generate-testdata-request',
            async () => {
                try {
                    // `this.pdoc` predates claim acquisition. A concurrent
                    // reference conversion or file rename/delete may have won
                    // first, so validate the current claimed state before
                    // enqueueing a generation Record.
                    const current = await problem.get(domainId, this.pdoc.docId);
                    if (!current) throw new ProblemNotFoundError(domainId, this.pdoc.docId);
                    if (current.reference) throw new ProblemIsReferencedError(localizedErrorText`edit files`);
                    if (!current.data?.find((i) => i.name === std)) throw new BadRequestError();
                    if (!current.data?.find((i) => i.name === gen)) throw new BadRequestError();
                    return await record.add(domainId, this.pdoc.docId, this.user._id, '_', `${gen}\n${std}`, true, {
                        type: 'generate',
                        dataWriteActiveContainerConfirmation: confirmation,
                    });
                } catch (error) {
                    // No ProblemDoc/storage mutation has started. Release the
                    // claim cleanly, then propagate validation/read/queue
                    // failures below without converting them into a write
                    // repair marker.
                    enqueueError = error;
                    return null;
                }
            },
            { activeContainerConfirmation: confirmation, bumpStructureRevision: false },
        );
        if (enqueueError) throw enqueueError;
        this.response.redirect = this.url('record_detail', { rid });
    }
}

const SELF_CHECK_ALLOWED_OPERATIONS = new Set(['save_reference_solution', 'load_from_testdata', 'run_self_check']);

export class ProblemSelfCheckHandler extends ProblemDetailHandler {
    protected selfCheckPdoc: ProblemDoc;

    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    async prepare() {
        if (this.tdoc) throw new ContestNotEndedError();
        this.selfCheckPdoc = await requireStableSelfCheckProblem(this.user, this.pdoc);
    }

    async post() {
        const rawOperation =
            this.request?.body && typeof this.request.body === 'object'
                ? (this.request.body as Record<string, unknown>).operation
                : undefined;
        if (typeof rawOperation !== 'string' || !SELF_CHECK_ALLOWED_OPERATIONS.has(rawOperation)) {
            throw new InvalidOperationError(typeof rawOperation === 'string' && rawOperation ? rawOperation : 'post');
        }
    }

    async get() {
        const capabilities = problemAuthoringCapabilities(this.user, this.selfCheckPdoc);
        const safePdoc: ProblemDoc = {
            ...this.selfCheckPdoc,
            config: this.pdoc.config,
        };
        delete safePdoc.referenceSolution;
        delete safePdoc.authorSelfCheck;
        delete safePdoc.antiAiMarkers;

        const selfCheck = await buildProblemSelfCheckPageView(this.selfCheckPdoc, this.domain, {
            translate: handlerTranslator(this),
            includeTestdataCodeFiles: capabilities.canViewData,
        });

        this.response.body.pdoc = safePdoc;
        this.response.body.problemAuthoringCapabilities = capabilities;
        this.response.body.selfCheckSummary = selfCheck.summary;
        this.response.body.selfCheck = selfCheck;
        this.response.template = 'problem_self_check.html';
    }

    @post('lang', Types.Any, true)
    @post('code', Types.Any, true)
    @post('clear', Types.Boolean, true)
    async postSaveReferenceSolution(_domainId: string, lang?: unknown, code?: unknown, clear = false) {
        const body = (this.request?.body && typeof this.request.body === 'object' ? this.request.body : {}) as Record<string, unknown>;
        const effectiveLang = lang !== undefined ? lang : Object.hasOwn(body, 'lang') ? body.lang : undefined;
        const effectiveCode = code !== undefined ? code : Object.hasOwn(body, 'code') ? body.code : undefined;
        const result = await saveProblemReferenceSolution({
            pdoc: this.selfCheckPdoc,
            ddoc: this.domain,
            actor: this.user,
            lang: effectiveLang,
            code: effectiveCode,
            clear,
            translate: handlerTranslator(this),
        });
        this.response.body = result;
    }

    @post('filename', Types.Any, true)
    async postLoadFromTestdata(_domainId: string, filename?: unknown) {
        const body = (this.request?.body && typeof this.request.body === 'object' ? this.request.body : {}) as Record<string, unknown>;
        const effectiveFilename = filename !== undefined ? filename : Object.hasOwn(body, 'filename') ? body.filename : undefined;
        const result = await loadReferenceSolutionFromTestdata({
            pdoc: this.selfCheckPdoc,
            ddoc: this.domain,
            actor: this.user,
            filename: effectiveFilename,
        });
        this.response.body = result;
    }

    @post('scope', Types.Any, true)
    @post('lang', Types.Any, true)
    @post('code', Types.Any, true)
    async postRunSelfCheck(_domainId: string, scope?: unknown, lang?: unknown, code?: unknown) {
        const body = (this.request?.body && typeof this.request.body === 'object' ? this.request.body : {}) as Record<string, unknown>;
        const effectiveScope = scope !== undefined ? scope : Object.hasOwn(body, 'scope') ? body.scope : undefined;
        const effectiveLang = lang !== undefined ? lang : Object.hasOwn(body, 'lang') ? body.lang : undefined;
        const effectiveCode = code !== undefined ? code : Object.hasOwn(body, 'code') ? body.code : undefined;
        await this.limitRate('add_record', 60, system.get('limit.submission_user'), '{{user}}');
        const result = await runProblemSelfCheck({
            pdoc: this.selfCheckPdoc,
            ddoc: this.domain,
            actor: this.user,
            scope: effectiveScope,
            lang: effectiveLang,
            code: effectiveCode,
            translate: handlerTranslator(this),
        });
        this.response.body = result;
    }
}

export class ProblemSelfCheckStatusHandler extends ProblemDetailHandler {
    protected selfCheckPdoc: ProblemDoc;

    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    async prepare() {
        if (this.tdoc) throw new ContestNotEndedError();
        this.selfCheckPdoc = await requireStableSelfCheckProblem(this.user, this.pdoc);
    }

    async get() {
        this.response.body = await buildProblemSelfCheckStatusView(this.selfCheckPdoc, this.domain, {
            translate: handlerTranslator(this),
        });
    }

    async post() {
        throw localizeError(new MethodNotAllowedError('post'), 'Method {0} is not allowed.', 'post');
    }
}

export class ProblemFileDownloadHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    @query('type', Types.Range(['additional_file', 'testdata']), true)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean)
    @query('tid', Types.ObjectId, true)
    @query('issued', Types.Boolean, true)
    @query('paperVersion', Types.String, true)
    async get({}, type = 'additional_file', filename: string, noDisposition = false, tid: ObjectId, issued = false, paperVersion?: string) {
        // During correction the ordinary question uses today's files. An original workspace URL can only require a stricter read.
        const original = issued || paperVersion !== undefined;
        if (original && (!this.tdoc || this.tsdoc?.attend !== 1 || this.virtualAttempt || type !== 'additional_file')) {
            throw new ValidationError('issued');
        }
        const paper = original ? this.tdoc : this.studentPaper;
        if (type === 'additional_file' && paper) {
            const { domainId, docId: pid, reference } = this.pdoc;
            if (paper.domainId !== domainId || !paper.docId.equals(tid) || !paper.pids.includes(pid)) {
                throw new ContestNotFoundError(domainId, tid);
            }
            const { workspaceFileEdition } = require('../lib/issued-workspace') as typeof import('../lib/issued-workspace');
            const edition = await workspaceFileEdition(paper, this.user._id, this.tsdoc, pid, filename, paperVersion);
            if (issued && !edition) throw attachmentVersionConflict(pid);
            const source = reference
                ? await problem.get(reference.domainId, reference.pid, ['domainId', 'docId', 'additional_file'], true)
                : this.pdoc;
            if (!source || source.domainId !== (reference?.domainId ?? domainId) || source.docId !== (reference?.pid ?? pid)) {
                throw localizeError(new NotFoundError(filename), 'File {0} not found.', filename);
            }
            await sendPaperAttachment(this, source, pid, filename, edition, noDisposition);
            return;
        }
        if (this.pdoc.reference) {
            if (type === 'testdata') throw new ProblemIsReferencedError(localizedErrorText`download testdata`);
            const reference = this.pdoc.reference;
            this.pdoc = await problem.get(reference.domainId, reference.pid);
            if (!this.pdoc) throw localizeError(new ProblemNotFoundError(), 'Problem {0} not found.', reference.pid);
        }
        if (type === 'testdata') {
            const dataAuthorized = await getViewDataAuthorizedForProblem(this.pdoc.domainId, this.pdoc.docId, this.user);
            if (dataAuthorized) this.pdoc = dataAuthorized;
            else {
                if (!this.user.hasPriv(PRIV.PRIV_READ_PROBLEM_DATA)) this.checkPerm(PERM.PERM_READ_PROBLEM_DATA);
                if (this.tdoc && !contest.isDone(this.tdoc)) throw new ContestNotEndedError(this.tdoc.domainId, this.tdoc.docId);
            }
        }
        const target = `problem/${this.pdoc.domainId}/${this.pdoc.docId}/${type}/${filename}`;
        if (type === 'additional_file') {
            // Statement images use this URL. A signed /storage redirect is a second
            // request, and a Vigil-bound exam session is not allowed to leave the
            // exam for /storage, so the picture never loads. Serve the listed
            // attachment here. Testdata keeps the signed redirect below.
            if (!this.pdoc.additional_file?.some((file) => file.name === filename)) {
                throw localizeError(new NotFoundError(filename), 'File {0} not found.', filename);
            }
            await sendProblemAttachment(this, target, filename, noDisposition);
            return;
        }
        const file = await storage.getMeta(target);
        await oplog.log(this, 'download.problem.single', {
            target,
            size: file?.size || 0,
        });
        this.response.redirect = await storage.signDownloadLink(target, noDisposition ? undefined : filename, false, 'user');
    }
}

function requireProblemSolutionView(handler: { user: any; checkPerm(perm: bigint): void }, accepted: boolean) {
    if (
        handler.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ||
        handler.user.hasPerm(PERM.PERM_EDIT_PROBLEM) ||
        (accepted && handler.user.hasPerm(PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT))
    ) {
        return;
    }
    handler.checkPerm(PERM.PERM_VIEW_PROBLEM_SOLUTION);
}

export class ProblemSolutionHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    protected get shouldLoadProblemStatus(): boolean {
        return true;
    }

    private assertSolutionPostAllowed(tid?: ObjectId) {
        const bodyTid =
            this.request?.body && typeof this.request.body === 'object' && !Array.isArray(this.request.body)
                ? (this.request.body as Record<string, unknown>).tid
                : undefined;
        if (tid || this.tdoc || this.args?.tid || this.request?.query?.tid || bodyTid) {
            throw new PermissionError(PERM.PERM_VIEW_PROBLEM_SOLUTION);
        }
        const accepted = this.psdoc?.status === STATUS.STATUS_ACCEPTED;
        requireProblemSolutionView(this, accepted);
    }

    async post() {
        this.assertSolutionPostAllowed();
    }

    @param('page', Types.PositiveInt, true)
    @param('tid', Types.ObjectId, true)
    @param('sid', Types.ObjectId, true)
    async get(_domainId: string, page = 1, tid?: ObjectId, sid?: ObjectId) {
        const domainId = this.pdoc.domainId;
        if (tid || this.tdoc) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_SOLUTION);
        this.response.template = 'problem_solution.html';
        const accepted = this.psdoc?.status === STATUS.STATUS_ACCEPTED;
        requireProblemSolutionView(this, accepted);

        let [psdocs, pcount, pscount] = await this.paginate(solution.getMulti(domainId, this.pdoc.docId), page, 'solution');
        if (sid) {
            const target = await solution.get(domainId, sid);
            if (!target || target.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, sid);
            psdocs = [target];
        }
        const uids = [this.pdoc.owner];
        const docids = [];
        for (const psdoc of psdocs) {
            docids.push(psdoc.docId);
            uids.push(psdoc.owner);
            if (psdoc.reply.length) {
                for (const psrdoc of psdoc.reply) uids.push(psrdoc.owner);
            }
        }
        const udict = await user.getList(domainId, uids);
        const status = await solution.getListStatus(domainId, docids, this.user._id);
        const pssdict: Record<string, { vote: number }> = {};
        for (const [id, row] of Object.entries(status)) {
            pssdict[String(id)] = { vote: row.vote === 1 || row.vote === -1 ? row.vote : 0 };
        }
        const safePdoc = await this.buildClientSafeResponsePdoc();
        this.response.body = {
            psdocs: psdocs.map((psdoc) => ({
                ...psdoc,
                canEdit: this.user.own(psdoc)
                    ? this.user.hasPerm(PERM.PERM_EDIT_PROBLEM_SOLUTION_SELF)
                    : this.user.hasPerm(PERM.PERM_EDIT_PROBLEM_SOLUTION),
                canDelete: this.user.own(psdoc)
                    ? this.user.hasPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION_SELF)
                    : this.user.hasPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION),
            })),
            page,
            pcount,
            pscount,
            udict,
            pssdict,
            pdoc: safePdoc,
            sid,
            canCreateSolution: this.user.hasPerm(PERM.PERM_CREATE_PROBLEM_SOLUTION),
            canVoteSolution: this.user.hasPerm(PERM.PERM_VOTE_PROBLEM_SOLUTION),
        };
    }

    @param('content', Types.Content)
    async postSubmit(_domainId: string, content: string) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        this.checkPerm(PERM.PERM_CREATE_PROBLEM_SOLUTION);
        const psid = await solution.add(domainId, this.pdoc.docId, this.user._id, content);
        this.back({ psid });
    }

    @param('content', Types.Content)
    @param('psid', Types.ObjectId)
    async postEditSolution(_domainId: string, content: string, psid: ObjectId) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        let psdoc = await solution.get(domainId, psid);
        if (!psdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        if (!this.user.own(psdoc)) this.checkPerm(PERM.PERM_EDIT_PROBLEM_SOLUTION);
        else this.checkPerm(PERM.PERM_EDIT_PROBLEM_SOLUTION_SELF);
        psdoc = await solution.edit(domainId, psdoc.docId, content, this.pdoc.docId);
        this.back({ psdoc });
    }

    @param('psid', Types.ObjectId)
    async postDeleteSolution(_domainId: string, psid: ObjectId) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        const psdoc = await solution.get(domainId, psid);
        if (!psdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        if (!this.user.own(psdoc)) this.checkPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION);
        else this.checkPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION_SELF);
        await solution.del(domainId, psdoc.docId, this.pdoc.docId);
        this.back();
    }

    @param('psid', Types.ObjectId)
    @param('content', Types.Content)
    async postReply(_domainId: string, psid: ObjectId, content: string) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        this.checkPerm(PERM.PERM_REPLY_PROBLEM_SOLUTION);
        const psdoc = await solution.get(domainId, psid);
        if (!psdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        await solution.reply(domainId, psdoc.docId, this.user._id, content, this.pdoc.docId);
        this.back();
    }

    @param('psid', Types.ObjectId)
    @param('psrid', Types.ObjectId)
    @param('content', Types.Content)
    async postEditReply(_domainId: string, psid: ObjectId, psrid: ObjectId, content: string) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        const [psdoc, psrdoc] = await solution.getReply(domainId, psid, psrid);
        if (!psdoc || !psrdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        if (!this.user.own(psrdoc) || !this.user.hasPerm(PERM.PERM_EDIT_PROBLEM_SOLUTION_REPLY_SELF)) {
            throw new PermissionError(PERM.PERM_EDIT_PROBLEM_SOLUTION_REPLY_SELF);
        }
        await solution.editReply(domainId, psid, psrid, content, this.pdoc.docId);
        this.back();
    }

    @param('psid', Types.ObjectId)
    @param('psrid', Types.ObjectId)
    async postDeleteReply(_domainId: string, psid: ObjectId, psrid: ObjectId) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        const [psdoc, psrdoc] = await solution.getReply(domainId, psid, psrid);
        if (!psdoc || !psrdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        if (!this.user.own(psrdoc) || !this.user.hasPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION_REPLY_SELF)) {
            this.checkPerm(PERM.PERM_DELETE_PROBLEM_SOLUTION_REPLY);
        }
        await solution.delReply(domainId, psid, psrid, this.pdoc.docId);
        this.back();
    }

    @param('psid', Types.ObjectId)
    async postUpvote(_domainId: string, psid: ObjectId) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        this.checkPerm(PERM.PERM_VOTE_PROBLEM_SOLUTION);
        const existing = await solution.get(domainId, psid);
        if (!existing || existing.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        const psdoc = await solution.vote(domainId, psid, this.user._id, 1, this.pdoc.docId);
        this.back({ vote: psdoc.vote, user_vote: psdoc.userVote });
    }

    @param('psid', Types.ObjectId)
    async postDownvote(_domainId: string, psid: ObjectId) {
        this.assertSolutionPostAllowed();
        const domainId = this.pdoc.domainId;
        this.checkPerm(PERM.PERM_VOTE_PROBLEM_SOLUTION);
        const existing = await solution.get(domainId, psid);
        if (!existing || existing.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
        const psdoc = await solution.vote(domainId, psid, this.user._id, -1, this.pdoc.docId);
        this.back({ vote: psdoc.vote, user_vote: psdoc.userVote });
    }
}

export class ProblemSolutionRawHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    protected get shouldLoadProblemStatus(): boolean {
        return true;
    }

    @param('psid', Types.ObjectId)
    @route('psrid', Types.ObjectId, true)
    @param('tid', Types.ObjectId, true)
    async get(_domainId: string, psid: ObjectId, psrid?: ObjectId, tid?: ObjectId) {
        const domainId = this.pdoc.domainId;
        if (tid || this.tdoc) throw new PermissionError(PERM.PERM_VIEW_PROBLEM_SOLUTION);
        const accepted = this.psdoc?.status === STATUS.STATUS_ACCEPTED;
        requireProblemSolutionView(this, accepted);
        if (psrid) {
            const [psdoc, psrdoc] = await solution.getReply(domainId, psid, psrid);
            if (!psdoc || !psrdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(psid, psrid);
            this.response.body = psrdoc.content;
        } else {
            const psdoc = await solution.get(domainId, psid);
            if (!psdoc || psdoc.parentId !== this.pdoc.docId) throw new SolutionNotFoundError(domainId, psid);
            this.response.body = psdoc.content;
        }
        this.response.type = 'text/markdown';
    }
}

export class ProblemStatisticsHandler extends ProblemDetailHandler {
    protected get shouldHydrateProblemDetail(): boolean {
        return false;
    }

    @param('sort', Types.Range(Object.keys(record.STAT_QUERY)), true)
    @param('direction', Types.Range([-1, 1]), true)
    @param('lang', Types.String, true)
    @param('page', Types.PositiveInt, true)
    async get(_domainId: string, sort = 'time', direction: 1 | -1 = 1, lang?: string, page = 1) {
        const domainId = this.pdoc.domainId;
        if (this.tdoc) throw new ContestNotEndedError();
        const [rsdocs, pcount, rscount] = await this.paginate(
            record.getMultiStat(
                domainId,
                {
                    pid: this.pdoc.docId,
                    ...(lang ? { lang } : {}),
                },
                record.STAT_QUERY[sort][Math.max(direction, 0)],
            ),
            page,
            'record',
        );
        const [udict, udoc, safePdoc] = await Promise.all([
            user.getListForRender(
                domainId,
                rsdocs.map((i) => i.uid),
                this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO),
            ),
            user.getById(domainId, this.pdoc.owner),
            this.buildClientSafeResponsePdoc(),
        ]);
        this.response.template = 'problem_statistics.html';
        this.response.body = {
            rsdocs,
            page,
            pcount,
            rscount,
            sort,
            direction,
            lang,
            langs: setting.langs,
            pdoc: safePdoc,
            udict,
            types: Object.keys(record.STAT_QUERY),
            udoc,
        };
    }
}

function isProblemToggleableForSchoolBank(
    actor: ProblemAclUser,
    pdoc: Pick<ProblemDoc, 'owner' | 'authoringMode' | 'archivedAt' | 'codeEvaluationStatus' | 'managedAuthoring'>,
): boolean {
    if (!actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) && !actor.hasPerm(PERM.PERM_CREATE_PROBLEM)) return false;
    if (pdoc.archivedAt != null) return false;
    if (pdoc.codeEvaluationStatus === 'draft') return false;
    if (pdoc.authoringMode === 'managed' && pdoc.managedAuthoring?.metadataStatus !== 'confirmed') return false;
    return canToggleProblemSchoolBank(actor, pdoc);
}

async function filterDocIdsWithPublishedPublicNodes(
    entries: ReadonlyArray<{ id: string; knowledgeNodeIds: ReadonlyArray<unknown> }>,
): Promise<Set<string>> {
    const nonEmpty = entries.filter((entry) => entry.knowledgeNodeIds.length > 0);
    if (!nonEmpty.length) return new Set();
    const hydro = globalThis as typeof globalThis & {
        Hydro?: {
            model?: {
                mindmap?: {
                    filterHasPublishedPublicMindmapNodes?: (
                        items: ReadonlyArray<{ id: string; knowledgeNodeIds?: ReadonlyArray<unknown> }>,
                    ) => Promise<Set<string>>;
                };
            };
        };
    };
    const batchChecker = hydro.Hydro?.model?.mindmap?.filterHasPublishedPublicMindmapNodes;
    if (typeof batchChecker === 'function') {
        return await batchChecker(nonEmpty);
    }
    const flags = await Promise.all(nonEmpty.map((entry) => hasProblemPublishedPublicMindmapNode(entry.knowledgeNodeIds)));
    const matched = new Set<string>();
    nonEmpty.forEach((entry, index) => {
        if (flags[index]) matched.add(entry.id);
    });
    return matched;
}

/** Author-scoped problem workbench; it shares the canonical bank scope. */
export class ProblemMineHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    async get(_domainId: string, page = 1) {
        const domainId = String(this.domain?._id);
        if (!problem.canBrowseProblemBank(this.user)) {
            this.response.redirect = this.url('training_main');
            return;
        }
        await problem.refreshProblemAcl(this.user, domainId, { includeManagedContainers: false, preserveLoadedManagedContainers: true });
        problem.assertProblemAclDomain(this.user, domainId);
        if (!problem.canBrowseProblemBank(this.user)) {
            this.response.redirect = this.url('training_main');
            return;
        }
        const limit = this.ctx.setting.get('pagination.problem');
        const bankScope = problem.buildProblemBankScope(this.user);
        const [pdocs, pcount] = await Promise.all([
            problem
                .getMulti(domainId, bankScope, problem.PROJECTION_MANAGED_BANK)
                .sort({ docId: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray(),
            problem.getMulti(domainId, bankScope).count(),
        ]);
        this.response.template = 'problem_mine.html';
        const canCreate = problem.canCreateManagedProgrammingDraft(this.user);
        const publishedNodeEntries = pdocs.map((pdoc) => ({
            id: String(pdoc.docId),
            knowledgeNodeIds: resolveProblemKnowledgeNodeIds(pdoc, `problem ${domainId}/${pdoc.docId}`),
        }));
        const [schoolBankDocIds, publishedDocIdSet, pageVirtualOwnerMap] = await Promise.all([
            listSchoolBankDocIds(
                domainId,
                pdocs.map((pdoc) => pdoc.docId),
            ),
            filterDocIdsWithPublishedPublicNodes(publishedNodeEntries),
            getVirtualAccountsByUids(pdocs.map((pdoc) => pdoc.owner)),
        ]);
        const publishedPublicNodeDocIds = pdocs
            .filter((pdoc) => publishedDocIdSet.has(String(pdoc.docId)))
            .map((pdoc) => pdoc.docId);
        const canToggleSchoolBankDocIds = pdocs
            .filter((pdoc) => isProblemToggleableForSchoolBank(this.user, pdoc))
            .map((pdoc) => pdoc.docId);
        const virtualOwnersByUid = Object.fromEntries(
            [...pageVirtualOwnerMap.entries()].map(([uid, view]) => [uid, toVirtualAccountSummary(view)]),
        );
        this.response.body = {
            pdocs,
            page,
            pcount,
            ppcount: Math.ceil(pcount / limit),
            canCreate,
            schoolBankDocIds,
            canToggleSchoolBankDocIds,
            publishedPublicNodeDocIds,
            virtualOwnersByUid,
        };
    }
}

export class ProblemCreateHubHandler extends Handler {
    async get() {
        const canCreateAllKinds = problem.canCreateAllProblemKinds(this.user);
        const canCreateManagedDraft = problem.canCreateManagedProgrammingDraft(this.user);
        if (!canCreateManagedDraft) throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
        const availableKinds = canCreateAllKinds ? PROBLEM_KINDS : (['programming'] as const);
        this.response.template = 'problem_create_hub.html';
        this.response.body = {
            problemKinds: availableKinds.map((kind) => ({
                kind,
                slug: problemKindToSlug(kind),
            })),
        };
    }
}

export class ProblemCreateProgrammingHandler extends Handler {
    async get() {
        const domainId = String(this.domain?._id);
        const canAssignManagedAuthor = problem.canAssignManagedAuthor(this.user);
        if (!problem.canCreateManagedProgrammingDraft(this.user)) throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        const pidNamespaces = await listCreatablePidNamespaces(domainId, this.user);
        if (!pidNamespaces.length) throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
        const allowedSourceTemplates = new Set(pidNamespaces.flatMap((namespace) => namespace.sourceTemplates));
        const [knowledgeMaps, managedMindmapOptions, managedTrainingOptions] = await Promise.all([
            listKnowledgeMapsForProblemSelection(),
            listManagedMindmapOptions({ actor: this.user }),
            canAssignManagedAuthor ? listManagedTrainingOptions(domainId) : Promise.resolve([]),
        ]);
        this.response.template = 'problem_edit.html';
        this.response.body = {
            page_name: 'problem_create_programming',
            additional_file: [],
            statementLangs: this.ctx.i18n.langs(false),
            pdoc: {
                hidden: true,
                problemKind: 'programming',
                authoringMode: 'managed',
                statementFormat: 'structured-v1',
                programmingStatement: emptyProgrammingStatement(),
                knowledgeMapId: knowledgeMaps.length === 1 ? knowledgeMaps[0].id : '',
                managedAuthoring: { workingTitle: '', selectedMindmapNodeIds: [], metadataStatus: 'draft' },
            },
            canCreateManagedProblem: true,
            canAssignManagedAuthor,
            canAssignManagedTraining: canAssignManagedAuthor,
            managedCreateDefault: true,
            sourceTemplateUrl: problem.isProblemBankAdmin(this.user) ? this.url('problem_source_template') : '',
            managedSourceTemplates: (await listManagedSourceTemplates(domainId)).filter(
                (template) => template.enabled && allowedSourceTemplates.has(template.id),
            ),
            pidNamespaces: pidNamespaces.map(pidNamespaceClientOption),
            defaultPidNamespaceId:
                pidNamespaces.find((namespace) => namespace.namespaceId === DEFAULT_PID_NAMESPACE_ID)?.namespaceId || pidNamespaces[0].namespaceId,
            managedMindmapOptions,
            knowledgeMaps,
            managedTrainingOptions,
            problemAuthoringCapabilities: {
                managed: true,
                canEditContent: true,
                canEditDraftMetadata: false,
                canManageCollaborators: false,
                canManageMaintainers: false,
                canPublish: false,
                canArchive: false,
                canDelete: false,
                canClone: false,
                canViewSelfCheck: false,
                canEditReferenceSolution: false,
                canRunSelfCheck: false,
            },
        };
    }

    @post('title', Types.Title)
    @post('content', Types.Content, true)
    @post('pid', Types.ProblemId, true, (i) => /^(?:[a-z0-9]{1,10}-)?[a-z][a-z0-9]*$/i.test(i))
    @post('hidden', Types.Boolean)
    @post('difficulty', Types.PositiveInt, (i) => +i <= 10, true)
    @post('tag', Types.Content, true, null, parseCategory)
    @post('managed', Types.Boolean, true)
    @post('template', Types.String, true)
    @post('pidNamespaceId', Types.String)
    @post('year', Types.String, true)
    @post('season', Types.String, true)
    @post('level', Types.String, true)
    @post('round', Types.String, true)
    @post('knowledgeMapId', Types.String, true)
    @post('mindmapNodeIds', Types.CommaSeperatedArray, true)
    @post('trainingId', Types.String, true)
    @post('chapterId', Types.String, true)
    @post('authorUid', Types.PositiveInt, true)
    async post(
        _domainId: string,
        title: string,
        _content: string | undefined,
        _pid: string | number = '',
        _hidden = false,
        difficulty = 0,
        _tag: string[] = [],
        managed = false,
        template = '',
        pidNamespaceId = '',
        year: string | number = '',
        season = '',
        level = '',
        round: string | number = '',
        knowledgeMapId = '',
        mindmapNodeIds: string[] = [],
        trainingId = '',
        chapterId: string | number = '',
        authorUid = 0,
    ) {
        const domainId = String(this.domain?._id);
        const isBankAdmin = problem.canAssignManagedAuthor(this.user);
        if (!problem.canCreateManagedProgrammingDraft(this.user)) throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
        await problem.refreshProblemAcl(this.user, domainId);
        problem.assertProblemAclDomain(this.user, domainId);
        if (
            !isBankAdmin &&
            (Object.hasOwn(this.request.body || {}, 'authorUid') ||
                Object.hasOwn(this.request.body || {}, 'trainingId') ||
                Object.hasOwn(this.request.body || {}, 'chapterId'))
        ) {
            const restrictedFields = [
                ...(Object.hasOwn(this.request.body || {}, 'authorUid') ? ['authorUid'] : []),
                ...(Object.hasOwn(this.request.body || {}, 'trainingId') ? ['trainingId'] : []),
                ...(Object.hasOwn(this.request.body || {}, 'chapterId') ? ['chapterId'] : []),
            ];
            logger.warn(
                'Managed draft authority rejected domain=%s actor=%d template=%s fields=%o stage=create-authority result=denied',
                domainId,
                this.user._id,
                template,
                restrictedFields,
            );
            await oplog.log(this, 'problem.managed.write.denied', {
                action: 'create',
                fields: restrictedFields,
                stage: 'create-authority',
                result: 'denied',
            });
            throw new PermissionError(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
        }
        const allowed = new Set([
            'title',
            'managed',
            'template',
            'pidNamespaceId',
            'year',
            'season',
            'level',
            'round',
            'difficulty',
            'knowledgeMapId',
            'mindmapNodeIds',
            'trainingId',
            'chapterId',
            ...(isBankAdmin ? ['authorUid'] : []),
        ]);
        const unknownFields = Object.keys(this.request.body || {}).filter((field) => !allowed.has(field));
        if (unknownFields.length || managed !== true) {
            const fields = [...unknownFields, ...(managed === true ? [] : ['managed'])];
            logger.warn('Managed draft create rejected domain=%s actor=%d fields=%o result=denied', domainId, this.user._id, fields);
            await oplog.log(this, 'problem.managed.write.denied', {
                action: 'create',
                fields,
                result: 'denied',
            });
            throw new ValidationError('fields', null, localizedErrorText`托管草稿不接受字段或创建模式：${fields.join(', ')}`);
        }
        const resolvedAuthorUid = isBankAdmin ? authorUid || this.user._id : this.user._id;
        const resolvedDifficulty = difficulty || 1;
        if (isBankAdmin && resolvedAuthorUid !== this.user._id) {
            const author = await user.getById(domainId, authorUid);
            if (!author || author._id !== authorUid || isVirtualAccountDoc(author)) throw new ValidationError('authorUid');
        }
        const sourceMeta = {
            template,
            ...(year ? { year } : {}),
            ...(season ? { season } : {}),
            ...(level ? { level } : {}),
            ...(round ? { round } : {}),
        };
        const created = await problem.createManagedProgrammingDraft(
            domainId,
            {
                workingTitle: title,
                difficulty: resolvedDifficulty,
                pidNamespaceId,
                sourceMeta,
                knowledgeMapId,
                mindmapNodeIds,
                ...(trainingId || chapterId ? { pendingTrainingPlacement: { trainingId, chapterId } } : {}),
                ...(resolvedAuthorUid ? { authorUid: resolvedAuthorUid } : {}),
            },
            this.user._id,
            this.user,
        );
        this.response.body = {
            ok: true,
            pid: created.pid,
            docId: created.docId,
            hidden: true,
            problemKind: 'programming',
            authoringMode: 'managed',
            structureRevision: 1,
        };
        this.response.redirect = this.url('problem_edit', { pid: created.pid });
    }
}

const MAX_PROBLEM_API_IDS = 100;

async function sanitizeProblemApiDoc(
    pdoc: ProblemDoc,
    actor: ProblemAclUser,
): Promise<ProblemDoc & { programmingStatementView?: ReturnType<typeof programmingStatementClientView> }> {
    const out: ProblemDoc & { programmingStatementView?: ReturnType<typeof programmingStatementClientView> } = { ...pdoc };
    delete out.antiAiMarkers;
    delete out.referenceSolution;
    delete out.authorSelfCheck;
    delete out.managedAuthoring;
    if (out.config !== undefined) {
        try {
            const configInput = typeof out.config === 'string' ? out.config : structuredClone(out.config);
            out.config = await parseConfig(configInput as string | ProblemConfigFile, Array.isArray(out.data) ? out.data.map((item) => item.name) : []);
        } catch (error) {
            out.config = `Cannot parse: ${(error as Error).message}` as any;
        }
    }
    if (out.statementFormat === 'structured-v1' && out.programmingStatement !== undefined) {
        try {
            out.programmingStatementView = programmingStatementClientView(out.programmingStatement, out.config);
        } catch {
            delete out.programmingStatementView;
        }
    }
    delete out.programmingStatement;
    const nodeIds = resolveProblemKnowledgeNodeIds(out, `problem ${out.domainId}/${out.docId}`);
    if (nodeIds.length) {
        try {
            const materialized = await materializeKnowledgeMindmapTags(nodeIds, {
                required: false,
                actor,
                filterUnauthorized: true,
            });
            if (materialized.nodeIds.length) {
                out.knowledgeNodeIds = materialized.nodeIds as any;
            } else {
                delete out.knowledgeMapId;
                delete out.knowledgeNodeIds;
            }
        } catch (error) {
            if (!isStaleKnowledgeMapError(error)) throw error;
            delete out.knowledgeMapId;
            delete out.knowledgeNodeIds;
        }
    }
    return out;
}

export const ProblemApi = {
    problem: Query(
        Schema.object({
            id: Schema.union([Schema.number().step(1), Schema.string()]).required(),
            domainId: Schema.string().required(),
        }),
        async (ctx, args) => {
            const domainId = String(ctx.domain?._id);
            await problem.refreshProblemAcl(ctx.user, domainId);
            problem.assertProblemAclDomain(ctx.user, domainId);
            if (domainId !== args.domainId) {
                throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
            }
            if (!problem.canBrowseProblemBank(ctx.user)) {
                throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
            }
            const [pdoc] = await problem
                .getMulti(
                    domainId,
                    {
                        $and: [problem.buildProblemBankScope(ctx.user), exactProblemFilter(args.id)],
                    },
                    problem.PROJECTION_PUBLIC,
                )
                .limit(1)
                .toArray();
            return pdoc ? await sanitizeProblemApiDoc(pdoc, ctx.user) : null;
        },
    ),
    problems: Query(
        Schema.object({
            ids: Schema.array(Schema.number().step(1)).max(MAX_PROBLEM_API_IDS).required(),
            domainId: Schema.string().required(),
        }),
        async (ctx, args) => {
            const domainId = String(ctx.domain?._id);
            await problem.refreshProblemAcl(ctx.user, domainId);
            problem.assertProblemAclDomain(ctx.user, domainId);
            if (domainId !== args.domainId) {
                throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
            }
            if (!problem.canBrowseProblemBank(ctx.user)) {
                throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
            }
            if (args.ids.length > MAX_PROBLEM_API_IDS) {
                throw new ValidationError('ids');
            }
            const ids = Array.from(new Set(args.ids));
            if (!ids.length) return [];
            const pdocs = await problem
                .getMulti(
                    domainId,
                    {
                        $and: [problem.buildProblemBankScope(ctx.user), { docId: { $in: ids } }],
                    },
                    problem.PROJECTION_PUBLIC,
                )
                .toArray();
            const sanitized = await Promise.all(pdocs.map((pdoc) => sanitizeProblemApiDoc(pdoc, ctx.user)));
            const pdict = Object.fromEntries(sanitized.map((pdoc) => [pdoc.docId, pdoc]));
            return args.ids.map((id) => pdict[id]).filter((pdoc) => pdoc);
        },
    ),
} as const;

declare module '@hydrooj/framework' {
    interface Apis {
        problem: typeof ProblemApi;
    }
}

export async function apply(ctx: Context) {
    ctx.Route('problem_main', '/p', ProblemMainHandler);
    ctx.Route('problem_review', '/p/review', ProblemReviewHandler);
    ctx.Route('problem_source_template', '/p/source-templates', ProblemSourceTemplateHandler);
    ctx.Route('problem_pid_namespace', '/p/namespaces', ProblemPidNamespaceHandler);
    ctx.Route('problem_random', '/problem/random', ProblemRandomHandler);
    ctx.Route('problem_detail', '/p/:pid', ProblemDetailHandler);
    ctx.Route('problem_submit', '/p/:pid/submit', ProblemSubmitHandler);
    ctx.Route('problem_hack', '/p/:pid/hack/:rid', ProblemHackHandler, PERM.PERM_SUBMIT_PROBLEM);
    ctx.Route('problem_edit', '/p/:pid/edit', ProblemEditHandler);
    ctx.Route('problem_virtual_owner', '/p/:pid/virtual-owner', ProblemVirtualOwnerHandler);
    ctx.Route('problem_programming_tags_preview', '/p/:pid/tags/preview', ProblemProgrammingTagPreviewHandler);
    ctx.Route('problem_programming_tags_apply', '/p/:pid/tags/apply', ProblemProgrammingTagApplyHandler);
    ctx.Route('problem_config', '/p/:pid/config', ProblemConfigHandler);
    ctx.Route('problem_files', '/p/:pid/files', ProblemFilesHandler);
    ctx.Route('problem_self_check', '/p/:pid/self-check', ProblemSelfCheckHandler);
    ctx.Route('problem_self_check_status', '/p/:pid/self-check/status', ProblemSelfCheckStatusHandler);
    ctx.Route('problem_file_download', '/p/:pid/file/:filename', ProblemFileDownloadHandler);
    ctx.Route('problem_solution', '/p/:pid/solution', ProblemSolutionHandler);
    ctx.Route('problem_solution_detail', '/p/:pid/solution/:sid', ProblemSolutionHandler);
    ctx.Route('problem_solution_raw', '/p/:pid/solution/:psid/raw', ProblemSolutionRawHandler);
    ctx.Route('problem_solution_reply_raw', '/p/:pid/solution/:psid/:psrid/raw', ProblemSolutionRawHandler);
    ctx.Route('problem_statistics', '/p/:pid/stat', ProblemStatisticsHandler);
    ctx.Route('problem_mine', '/problem/mine', ProblemMineHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('problem_create', '/problem/create', ProblemCreateHubHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route(
        'problem_create_programming',
        `/problem/create/${problemKindToSlug('programming')}`,
        ProblemCreateProgrammingHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_single',
        `/problem/create/${problemKindToSlug(BASIC_OBJECTIVE_KIND.single)}`,
        ProblemCreateSingleHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_multi',
        `/problem/create/${problemKindToSlug(BASIC_OBJECTIVE_KIND.multi)}`,
        ProblemCreateMultiHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_true_false',
        `/problem/create/${problemKindToSlug(BASIC_OBJECTIVE_KIND.trueFalse)}`,
        ProblemCreateTrueFalseHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_blank',
        `/problem/create/${problemKindToSlug(BASIC_OBJECTIVE_KIND.blank)}`,
        ProblemCreateBlankHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_subjective',
        `/problem/create/${problemKindToSlug(SUBJECTIVE_KIND)}`,
        ProblemCreateSubjectiveHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'problem_create_program_fill',
        `/problem/create/${problemKindToSlug(PROGRAM_FILL_KIND)}`,
        ProblemCreateProgramFillHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route('problem_create_function', `/problem/create/${problemKindToSlug(FUNCTION_KIND)}`, ProblemCreateFunctionHandler, PRIV.PRIV_USER_PROFILE);
    await ctx.inject(['api'], ({ api }) => {
        api.provide(ProblemApi);
    });
}
