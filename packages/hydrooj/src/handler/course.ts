/**
 * 课程模块（PLAN 2026-07-02 §10）。
 *
 * 课程与题集共用 docType 40（TrainingDoc），靠 `kind: 'course'` 区分；
 * 复用 training model 的报名 / 进度 / 章节题目跟踪。课程额外有：
 *   - `courseGroupIds`：可见范围（userbind 班级；空 = 全域可见）
 *   - `courseHidden`：对学生隐藏（缺省可见）
 *   - `courseExam`：可选结业考试绑定（一门课一场 exam；复制不带绑定）
 *   - 章节 `tids`：引用制挂已有比赛/作业（比赛在比赛模块独立创建）
 *   - `term`：学期等元信息
 *
 * 章节结构是线性目录（DAG requireNids 始终为空，前端编辑器只做线性）。
 * 每章可再挂线性小节；题目可落在章或小节，练习范围仍是章。
 * 权限：查看 PERM_VIEW_TRAINING；建/改 PERM_CREATE_COURSE / PERM_EDIT_COURSE。
 */
import assert from 'assert';
import { escapeRegExp, pick } from 'lodash';
import { Filter, ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { readStoredSetConfig } from '@hydrooj/common';
import { sortFiles } from '@hydrooj/utils/lib/utils';
import {
    ContestNotFoundError,
    localizeErrorParameter,
    localizedErrorText,
    FileUploadError,
    HydroError,
    NotFoundError,
    PermissionError,
    TrainingNotFoundError,
    ValidationError,
} from '../error';
import { TrainingDoc, TrainingNode } from '../interface';
import { PERM, PRIV, STATUS } from '../model/builtin';
import { contextualCompletionService } from '../model/contextual-completion';
import { deleteCoursePortrait, isCoursePortraitPublished } from '../model/course-portrait';
import { deleteCourseVideoProgress, loadUserCourseProgress } from '../model/course-video-progress';
import * as contest from '../model/contest';
import * as oplog from '../model/oplog';
import { practiceIntegrityService } from '../model/practice-integrity';
import problem from '../model/problem';
import { assertProblemBankSelection } from '../model/problem-access';
import storage from '../model/storage';
import system from '../model/system';
import * as training from '../model/training';
import user from '../model/user';
import { Handler, param, post, Types } from '../service/server';
import { studentDirectory } from '../service/student-directory';
import { assertCourseAccessible, canManageCourse, courseAssignsUserGroups, courseUserGroupIds, isCourseHidden } from '../lib/course-access';
import { canCreateTeachType, canManageTeachContainer, type TeachActor } from '../lib/teach-access';
import { assertGroupsAttachable, describeGroupRefs, listAttachableGroups, parseGroupIdList } from '../lib/user-group-attach';
import { isCourseExamCompleteFromStatus } from '../lib/course-exam-complete';
import { courseExamRosterFact, courseExamRosterFactsByUid, courseExamRosterMeta } from '../lib/course-exam-roster';
import {
    canRetakeExamPaper,
    examAttemptScore,
    examAttemptsUsed,
    isExamAttemptJudgePending,
    isExamAttemptPassed,
    readExamAttemptLimit,
    readExamPassScore,
} from '../lib/exam-paper';
import { isCourseExamDuplicateKey, loadCourseExamOptions, parseCourseExamForm, resolveCourseExamForSave, supportsCourseExam } from '../lib/course-exam';
import { courseNodePids, parseCourseSections } from '../lib/course-chapter';
import {
    applyMindmapToChapters,
    assertUniqueCourseMindmapSources,
    CourseChapterGenerateError,
    projectAuthorizedCourseMindmapSubtree,
    readStoredMindmapChapterSource,
    stripCourseMindmapChapterSources,
    type MindmapChapterSourceNode,
} from '../lib/course-mindmap-chapters';
import { copiedCourseTitle } from '../lib/course-copy';
import {
    parseCourseVideos,
    reconcileCourseDagVideos,
    rewriteCourseVideosForCopy,
    courseVideoStoragePath,
    studentVisibleVideos,
    courseUnitProgress,
    isCourseVideoComplete,
} from '../lib/course-video';
import { liveReferencedPids } from '../lib/course-live-ref';
import { courseKindClause, isCourseKind, isProblemSetKind } from '../lib/training-kind';
import {
    assertCourseFileRoom,
    chapterFileCount,
    isPptxFilename,
    reconcileChapterFiles,
    removedChapterFilePaths,
} from '../lib/course-chapter-file';
import { registerCourseChapterFileRoutes, sendInlineFile } from './course-chapter-file';
import {
    assertCanManage,
    loadCourse,
    updateCourseFieldWithoutUpsertLocked,
    withCourseVideoMutationBoundary,
} from './course-video';
import { computePrerequisiteClosure, ProblemSetStageGraphError } from '../lib/problem-set-stage';
import { canManageProblemSet, problemSetAccessService } from '../model/problem-set-access';
import { getVisibleReferencedProblems, normalizeProblemDocIds } from './problem-reference';
import { loadCompletedPidsByUid } from '../lib/practice-roster-load';
import {
    assemblePracticeRosterMembers,
    PRACTICE_ROSTER_ENROLL_LIMIT,
    serializePracticeRosterProblems,
    uniqueBoundUserIds,
} from '../lib/practice-roster';

const logger = new Logger('course');

const isVirtualUserDoc = (udoc: unknown): boolean =>
    Boolean(udoc && typeof udoc === 'object' && ((udoc as { isVirtual?: unknown }).isVirtual === true || (udoc as { _udoc?: { isVirtual?: unknown } })._udoc?.isVirtual === true));

function canAssignCourse(actor: { hasPerm: (...perm: bigint[]) => boolean; hasPriv: (priv: number) => boolean }) {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_EDIT_COURSE);
}

function canCreateCourse(actor: { hasPerm: (...perm: bigint[]) => boolean; hasPriv: (priv: number) => boolean }) {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_CREATE_COURSE);
}

function canCreateCourseQuiz(actor: { hasPerm: (...perm: bigint[]) => boolean; hasPriv: (priv: number) => boolean }) {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_CREATE_HOMEWORK);
}

/** 库存的 courseGroupIds 只能是 ObjectId。其它值直接报错，不能丢弃，也不能交给只收字符串的 parseGroupIdList。 */
function storedCourseGroupIds(raw: unknown): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('courseGroupIds', null, localizedErrorText`课程可见范围无效`);
    return raw.map((groupId) => {
        if (groupId instanceof ObjectId) return groupId;
        throw new ValidationError('courseGroupIds', null, localizedErrorText`课程可见范围无效`);
    });
}

async function hydrateCourseExamContest(
    domainId: string,
    tdoc?: Pick<TrainingDoc, 'courseExam'>,
    uid?: number,
): Promise<
    | {
          docId: string;
          title: string;
          endAt?: string;
          beginAt?: string;
          startAt?: string;
          paperFinalizedAt?: string;
          duration?: number;
          attend?: boolean;
          complete?: boolean;
          missing?: boolean;
          examPassScore?: number;
          examAttemptLimit?: number;
          examAttemptsUsed?: number;
          examScore?: number;
          examJudging?: boolean;
          examPassed?: boolean;
          canRetake?: boolean;
          formalRoundEntry?: { canEnter: boolean; closesAt: string | null; nextStartUntil: string | null; windowClosed: boolean };
      }
    | undefined
> {
    const contestId = tdoc?.courseExam?.contestId;
    if (!contestId) return undefined;
    const docId = contestId instanceof ObjectId ? contestId.toHexString() : String(contestId);
    let oid: ObjectId;
    try {
        oid = contestId instanceof ObjectId ? contestId : new ObjectId(docId);
    } catch {
        return { docId, title: '', missing: true };
    }
    try {
        const cdoc = await contest.get(domainId, oid);
        if (cdoc.setConfig !== undefined) {
            const config = readStoredSetConfig(cdoc);
            if (config.publication !== 'published') return { docId, title: '', missing: true };
            const { loadFormalCourseExamState, canShowFormalCourseScore } = require('../lib/course-exam-set') as typeof import('../lib/course-exam-set');
            const now = new Date();
            const state = typeof uid === 'number' && uid > 0 ? await loadFormalCourseExamState(domainId, oid, uid, now) : null;
            const scoreVisible = state && typeof uid === 'number' ? await canShowFormalCourseScore(cdoc, config, state.chosen, uid, now) : false;
            const score = state?.projection.score;
            return {
                docId,
                title: typeof cdoc.title === 'string' ? cdoc.title : '',
                beginAt: cdoc.beginAt.toISOString(),
                endAt: cdoc.endAt.toISOString(),
                ...(state?.current ? { attend: true, startAt: state.current.startedAt.toISOString() } : {}),
                ...(state?.current?.closedAt ? { paperFinalizedAt: state.current.closedAt.toISOString() } : {}),
                ...(state?.complete ? { complete: true } : {}),
                ...(config.settings.personalLimit.hours !== null ? { duration: config.settings.personalLimit.hours } : {}),
                ...(config.settings.retake.passScore !== null ? { examPassScore: config.settings.retake.passScore } : {}),
                examAttemptLimit: config.settings.retake.extra + 1,
                examAttemptsUsed: state?.attemptsUsed ?? 0,
                ...(scoreVisible && typeof score === 'number' ? { examScore: score } : {}),
                ...(state?.projection.setJudgePending ? { examJudging: true } : {}),
                ...(scoreVisible && typeof score === 'number' && config.settings.retake.passScore !== null
                    && !state?.projection.setJudgePending && score >= config.settings.retake.passScore ? { examPassed: true } : {}),
                ...(state?.canRetake ? { canRetake: true } : {}),
                ...(state ? { formalRoundEntry: state.entry } : {}),
            };
        }
        const endAt = cdoc.endAt instanceof Date && !Number.isNaN(cdoc.endAt.getTime()) ? cdoc.endAt.toISOString() : undefined;
        const beginAt = cdoc.beginAt instanceof Date && !Number.isNaN(cdoc.beginAt.getTime()) ? cdoc.beginAt.toISOString() : undefined;
        const duration = typeof cdoc.duration === 'number' && cdoc.duration > 0 ? cdoc.duration : undefined;
        let attend = false;
        let startAt: string | undefined;
        let paperFinalizedAt: string | undefined;
        let complete = false;
        let tsdoc: Awaited<ReturnType<typeof contest.getStatus>> | null = null;
        if (typeof uid === 'number' && uid > 0) {
            tsdoc = await contest.getStatus(domainId, oid, uid);
            attend = Boolean(tsdoc?.attend);
            if (tsdoc?.startAt instanceof Date && !Number.isNaN(tsdoc.startAt.getTime())) {
                startAt = tsdoc.startAt.toISOString();
            }
            if (tsdoc?.paperFinalizedAt instanceof Date && !Number.isNaN(tsdoc.paperFinalizedAt.getTime())) {
                paperFinalizedAt = tsdoc.paperFinalizedAt.toISOString();
            }
            complete = isCourseExamCompleteFromStatus(cdoc, tsdoc);
        }
        const passScore = readExamPassScore(cdoc);
        const attemptLimit = readExamAttemptLimit(cdoc);
        const attemptsUsed = tsdoc ? examAttemptsUsed(tsdoc) : 0;
        const judging = Boolean(paperFinalizedAt) && isExamAttemptJudgePending(tsdoc);
        const passed = isExamAttemptPassed(cdoc, tsdoc);
        const canRetake = typeof uid === 'number' && uid > 0 && canRetakeExamPaper(cdoc, tsdoc, new Date());
        return {
            docId,
            title: typeof cdoc.title === 'string' ? cdoc.title : '',
            ...(endAt ? { endAt } : {}),
            ...(beginAt ? { beginAt } : {}),
            ...(startAt ? { startAt } : {}),
            ...(paperFinalizedAt ? { paperFinalizedAt } : {}),
            ...(complete ? { complete: true } : {}),
            ...(duration ? { duration } : {}),
            ...(attend ? { attend: true } : {}),
            ...(passScore !== null ? { examPassScore: passScore } : {}),
            ...(attemptLimit > 1 ? { examAttemptLimit: attemptLimit } : {}),
            ...(attemptsUsed > 0 ? { examAttemptsUsed: attemptsUsed } : {}),
            ...(paperFinalizedAt ? { examScore: examAttemptScore(tsdoc) } : {}),
            ...(judging ? { examJudging: true } : {}),
            ...(passed ? { examPassed: true } : {}),
            ...(canRetake ? { canRetake: true } : {}),
        };
    } catch (error) {
        if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
            return { docId, title: '', missing: true };
        }
        throw error;
    }
}

async function loadCourseExamRoster(
    domainId: string,
    contestId: ObjectId,
    memberUids: readonly number[],
): Promise<{
    meta?: ReturnType<typeof courseExamRosterMeta>;
    facts?: ReturnType<typeof courseExamRosterFactsByUid>;
    warning?: string;
}> {
    let examDoc: Awaited<ReturnType<typeof contest.get>>;
    try {
        examDoc = await contest.get(domainId, contestId);
    } catch (error) {
        if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
            logger.error(
                'Course roster found missing courseExam contest domain=%s contest=%s error=%s',
                domainId,
                contestId,
                error instanceof Error ? error.message : error,
            );
            return { warning: '结业考试已不存在，名单不显示考试分数。' };
        }
        throw error;
    }
    if (!supportsCourseExam(examDoc)) {
        logger.error('Course roster found non-exam courseExam binding domain=%s contest=%s rule=%s', domainId, contestId, examDoc.rule);
        return { warning: '结业考试绑定已损坏，名单不显示考试分数。' };
    }
    if (examDoc.setConfig !== undefined) {
        const config = readStoredSetConfig(examDoc);
        const facts: ReturnType<typeof courseExamRosterFactsByUid> = new Map();
        const uids = [...new Set(memberUids)];
        if (uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 1)) throw new TypeError('invalid course exam roster member uid');
        const { loadFormalCourseExamState } = require('../lib/course-exam-set') as typeof import('../lib/course-exam-set');
        let index = 0;
        await Promise.all(Array.from({ length: Math.min(4, uids.length) }, async () => {
            for (;;) {
                const uid = uids[index++];
                if (uid === undefined) return;
                if (config.publication !== 'published') {
                    facts.set(uid, courseExamRosterFact(examDoc, null));
                    continue;
                }
                const state = await loadFormalCourseExamState(domainId, contestId, uid);
                facts.set(uid, courseExamRosterFact(examDoc, {
                    ...state.projection,
                    setAttemptsUsed: state.attemptsUsed,
                    setCurrentRoundStartedAt: state.current?.startedAt,
                    setCurrentRoundClosedAt: state.current?.closedAt,
                }));
            }
        }));
        return { meta: courseExamRosterMeta(examDoc), facts };
    }
    const examStatuses = memberUids.length
        ? await contest.getMultiStatus(domainId, { docId: examDoc.docId, uid: { $in: [...memberUids] } }).toArray()
        : [];
    return {
        meta: courseExamRosterMeta(examDoc),
        facts: courseExamRosterFactsByUid(examDoc, memberUids, examStatuses),
    };
}

function isStaleReferencedProblemSetError(error: unknown): boolean {
    if (error instanceof TrainingNotFoundError || error instanceof ValidationError) return true;
    return error instanceof Error && (error.name === 'TrainingNotFoundError' || error.name === 'ValidationError');
}

async function liveReferencedPidsForCourseGet(domainId: string, tid: ObjectId, node: TrainingNode): Promise<{ pids: number[]; stale: boolean }> {
    if (!node.problemSetId) return { pids: [], stale: false };
    try {
        return { pids: await liveReferencedPids(domainId, node), stale: false };
    } catch (error) {
        if (isStaleReferencedProblemSetError(error)) {
            logger.error(
                'Course detail found unavailable problem-set reference domain=%s tid=%s chapter=%s problemSetId=%s error=%s',
                domainId,
                tid,
                node._id,
                String(node.problemSetId),
                error instanceof Error ? error.message : error,
            );
            return { pids: [], stale: true };
        }
        throw error;
    }
}

function courseChapterEditorPayload(tdoc: TrainingDoc) {
    return (tdoc.dag || []).map((node) => ({
        _id: node._id,
        title: node.title,
        content: node.content || '',
        pids: node.pids,
        sections: node.sections || [],
        tids: (node.tids || []).map((item) => String(item)),
        problemSetId: node.problemSetId ? String(node.problemSetId) : '',
        stageIds: node.stageIds || [],
        ...(node.videos?.length ? { videos: node.videos } : {}),
        ...(node.files?.length ? { files: node.files.map((file) => ({ name: file.name, size: file.size })) } : {}),
        ...(node.sourceMindmapNodeId ? { sourceMindmapNodeId: node.sourceMindmapNodeId } : {}),
        ...(node.sourceMindmapBody ? { sourceMindmapBody: node.sourceMindmapBody } : {}),
    }));
}

function serializeCourseAssignUser(udoc: {
    _id?: unknown;
    uname?: unknown;
    displayName?: unknown;
    mail?: unknown;
    avatarUrl?: unknown;
    studentId?: unknown;
    realName?: unknown;
}) {
    const uid = Number(udoc._id);
    if (!Number.isSafeInteger(uid) || uid < 1) throw new TypeError('course assign user uid must be a positive integer');
    return {
        _id: uid,
        ...(typeof udoc.uname === 'string' && udoc.uname ? { uname: udoc.uname } : {}),
        ...(typeof udoc.displayName === 'string' && udoc.displayName ? { displayName: udoc.displayName } : {}),
        ...(typeof udoc.mail === 'string' && udoc.mail ? { mail: udoc.mail } : {}),
        ...(typeof udoc.avatarUrl === 'string' && udoc.avatarUrl ? { avatarUrl: udoc.avatarUrl } : {}),
        ...(typeof udoc.studentId === 'string' && udoc.studentId ? { studentId: udoc.studentId } : {}),
        ...(typeof udoc.realName === 'string' && udoc.realName ? { realName: udoc.realName } : {}),
    };
}

function courseAssignUserView(udict: Record<string, { _id?: unknown }>, uid: number) {
    const loaded = udict[uid];
    if (loaded && Number(loaded._id) === uid) return serializeCourseAssignUser(loaded);
    return { _id: uid, uname: `UID ${uid}` };
}

async function loadCourseAssignUsers(domainId: string, uids: number[]) {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid >= 1))];
    if (!unique.length) return {};
    const udict = await user.getList(domainId, unique);
    const views: Record<string, ReturnType<typeof serializeCourseAssignUser>> = {};
    for (const uid of unique) views[String(uid)] = courseAssignUserView(udict, uid);
    return views;
}

const MINDMAP_ID_RE = /^[a-f0-9]{24}$/;
const COURSE_MINDMAP_COPY_MODES = ['keep_public', 'reuse_own', 'clone_own', 'none'] as const;
type CourseMindmapCopyMode = (typeof COURSE_MINDMAP_COPY_MODES)[number];
type CourseMindmapBindingState = 'unbound' | 'public_readonly' | 'teacher_owned' | 'teacher_readonly_other';

interface MindmapVirtualOwnerSummary {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
}

interface CourseMindmapActor {
    _id: number;
    own?(doc: Pick<TrainingDoc, 'owner' | 'maintainer'>): boolean;
    hasPriv(...privs: number[]): boolean;
    hasPerm?(...perms: bigint[]): boolean;
}

interface CourseMindmapDocRecord {
    _id: ObjectId;
    kind: 'public' | 'teacher';
    title: string;
    description?: string;
    rootNodeId: ObjectId;
    layoutDirection: 'RIGHT' | 'DOWN';
    order: number;
    publicVisibility?: 'draft' | 'teachers_only' | 'public';
    ownerUid?: number | null;
    domainId?: string;
    sourcePublicMapId?: ObjectId | null;
    sourcePublicMapSyncedAt?: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

interface CourseMindmapNodeRecord {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    color?: string;
    layoutSide?: 'left' | 'right';
    order: number;
    tags: string[];
    sourcePublicNodeId?: ObjectId | null;
    problemDocIds?: number[];
    createdAt: Date;
    updatedAt: Date;
}

interface CourseMindmapSourceNode {
    id: string;
    parentId: string | null;
    title: string;
    description?: string;
    order: number;
    tags: string[];
    problemDocIds: number[];
    sourcePublicNodeId?: string | null;
}

interface CourseMindmapSource {
    kind: 'public' | 'teacher';
    mapId: string;
    title: string;
    description?: string;
    rootNodeId: string;
    order: number;
    publicVisibility?: 'draft' | 'teachers_only' | 'public';
    ownerUid?: number | null;
    domainId?: string;
    rootProblemDocIds?: number[];
    nodes: CourseMindmapSourceNode[];
}

interface CourseMindmapService {
    getMindmapById(mapId: ObjectId | string): Promise<CourseMindmapDocRecord | null>;
    getPublicMindmap(mapId: ObjectId | string): Promise<CourseMindmapDocRecord | null>;
    listAllNodes(mapId: ObjectId | string, loadedMap?: CourseMindmapDocRecord): Promise<CourseMindmapNodeRecord[]>;
    listPublicMindmaps(options?: {
        actor?: CourseMindmapActor | null;
        visibilities?: ReadonlyArray<'draft' | 'teachers_only' | 'public'>;
    }): Promise<CourseMindmapDocRecord[]>;
    listTeacherMindmaps(input: { domainId: string; actor: CourseMindmapActor }): Promise<CourseMindmapDocRecord[]>;
    canBindMindmapToCourse(
        actor: CourseMindmapActor,
        map: CourseMindmapDocRecord | null | undefined,
        domainId: string,
        options?: { currentBoundMapId?: string | null },
    ): boolean;
    canEditTeacherMindmap(
        actor: CourseMindmapActor,
        map: CourseMindmapDocRecord | null | undefined,
        domainId: string,
    ): boolean;
    canForkPublicMindmap(
        actor: CourseMindmapActor,
        map: CourseMindmapDocRecord | null | undefined,
        options?: { allowCourseManager?: boolean },
    ): boolean;
    canCloneTeacherMindmap(
        actor: CourseMindmapActor,
        map: CourseMindmapDocRecord | null | undefined,
        domainId: string,
        options?: { boundToManagedCourse?: boolean },
    ): boolean;
    canGenerateCourseChaptersFromMindmap(
        actor: CourseMindmapActor,
        map: CourseMindmapDocRecord | null | undefined,
        domainId: string,
        options?: { isCourseManager?: boolean },
    ): boolean;
    getMindmapSourceForCourse(input: {
        domainId: string;
        mapId: ObjectId | string;
        actor?: CourseMindmapActor | null;
        allowBoundCourseRead?: boolean;
    }): Promise<CourseMindmapSource | null>;
    createTeacherMindmap(input: {
        domainId: string;
        actor: CourseMindmapActor;
        title: unknown;
        description?: unknown;
        layoutDirection?: unknown;
        courseId?: ObjectId | string;
    }): Promise<{ map: CourseMindmapDocRecord; root: CourseMindmapNodeRecord }>;
    forkPublicMindmapForTeacher(input: {
        domainId: string;
        actor: CourseMindmapActor;
        publicMapId: ObjectId | string;
        title?: unknown;
        description?: unknown;
        courseId?: ObjectId | string;
    }): Promise<{
        map: CourseMindmapDocRecord;
        nodes: CourseMindmapNodeRecord[];
        nodeIdMap: Record<string, string>;
        remappedChapters: number;
        truncatedNodeIds: string[];
    }>;
    cloneTeacherMindmap(input: {
        domainId: string;
        actor: CourseMindmapActor;
        sourceMapId: ObjectId | string;
        title?: unknown;
        description?: unknown;
        courseId?: ObjectId | string;
    }): Promise<{
        map: CourseMindmapDocRecord;
        nodes: CourseMindmapNodeRecord[];
        nodeIdMap: Record<string, string>;
        remappedChapters: number;
        skippedProblemCount: number;
    }>;
    deleteTeacherMindmap(input: {
        domainId: string;
        actor: CourseMindmapActor;
        mapId: ObjectId | string;
        expectedUpdatedAt: Date;
    }): Promise<void>;
    remapCourseDagMindmapNodeIds(
        dag: unknown,
        nodeIdMap: ReadonlyMap<string, ObjectId>,
        options?: { stripUnmapped?: boolean },
    ): { dag: TrainingNode[]; remappedCount: number };
}

interface CourseMindmapProblemView {
    domainId: string;
    docId: number;
    pid: string;
    title: string;
    nodeIds: string[];
    chapters: Array<{ id: number; title: string }>;
}

function courseMindmapService(): CourseMindmapService {
    const service = (global as any).Hydro?.model?.mindmap as Partial<CourseMindmapService> | undefined;
    if (
        typeof service?.getMindmapById !== 'function' ||
        typeof service?.listAllNodes !== 'function' ||
        typeof service?.listPublicMindmaps !== 'function' ||
        typeof service?.listTeacherMindmaps !== 'function' ||
        typeof service?.canBindMindmapToCourse !== 'function' ||
        typeof service?.getMindmapSourceForCourse !== 'function'
    ) {
        logger.error('Course mindmap service unavailable');
        throw new TypeError('mindmap model service is unavailable');
    }
    return service as CourseMindmapService;
}

async function resolveVirtualOwnersForCourse(uids: readonly number[]): Promise<Map<number, MindmapVirtualOwnerSummary>> {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    const out = new Map<number, MindmapVirtualOwnerSummary>();
    if (!unique.length) return out;
    const va = (global as any).Hydro?.model?.virtualAccount as
        | { getVirtualAccountsByUids?: (ids: readonly number[]) => Promise<Map<number, MindmapVirtualOwnerSummary>> }
        | undefined;
    if (typeof va?.getVirtualAccountsByUids !== 'function') return out;
    const loaded = await va.getVirtualAccountsByUids(unique);
    if (!(loaded instanceof Map)) return out;
    for (const [uid, value] of loaded.entries()) {
        if (value && typeof value.uname === 'string') {
            out.set(uid, {
                uid: value.uid,
                uname: value.uname,
                bio: typeof value.bio === 'string' ? value.bio : '',
                active: Boolean(value.active),
            });
        }
    }
    return out;
}

function storedMindmapId(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    return storedObjectIdString(value, 'course.mindmapId');
}

function serializeCourseMindmapNode(
    node: CourseMindmapNodeRecord,
    options: { omitProblemDocIds?: boolean } = {},
) {
    return {
        _id: node._id.toHexString(),
        mapId: node.mapId.toHexString(),
        parentId: node.parentId ? node.parentId.toHexString() : null,
        topic: node.topic,
        ...(node.description !== undefined ? { description: node.description } : {}),
        ...(node.color !== undefined ? { color: node.color } : {}),
        ...(node.layoutSide !== undefined ? { layoutSide: node.layoutSide } : {}),
        order: node.order,
        tags: [...node.tags],
        ...(node.sourcePublicNodeId !== undefined
            ? { sourcePublicNodeId: node.sourcePublicNodeId ? node.sourcePublicNodeId.toHexString() : null }
            : {}),
        ...(!options.omitProblemDocIds && node.problemDocIds !== undefined ? { problemDocIds: [...node.problemDocIds] } : {}),
        createdAt: new Date(node.createdAt).toISOString(),
        updatedAt: new Date(node.updatedAt).toISOString(),
    };
}

function canActorManageBoundCourse(
    actor: CourseMindmapActor,
    course: Pick<TrainingDoc, 'owner' | 'maintainer'>,
): boolean {
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (typeof actor.hasPerm === 'function' && actor.hasPerm(PERM.PERM_EDIT_COURSE)) return true;
    if (typeof actor.own === 'function') return actor.own(course);
    return course.owner === actor._id || (Array.isArray(course.maintainer) && course.maintainer.includes(actor._id));
}

function serializeCourseMindmapDoc(
    map: CourseMindmapDocRecord,
    virtualOwners: ReadonlyMap<number, MindmapVirtualOwnerSummary>,
    ownerName?: string,
) {
    const base = {
        _id: map._id.toHexString(),
        kind: map.kind,
        title: map.title,
        ...(map.description !== undefined ? { description: map.description } : {}),
        rootNodeId: map.rootNodeId.toHexString(),
        layoutDirection: map.layoutDirection,
        order: map.order,
        createdAt: new Date(map.createdAt).toISOString(),
        updatedAt: new Date(map.updatedAt).toISOString(),
    };
    if (map.kind === 'public') {
        const ownerUid = map.ownerUid ?? null;
        const virtualOwner = ownerUid !== null ? virtualOwners.get(ownerUid) : undefined;
        return {
            ...base,
            kind: 'public' as const,
            publicVisibility: map.publicVisibility ?? 'public',
            ownerUid,
            ...(virtualOwner ? { virtualOwner } : {}),
        };
    }
    return {
        ...base,
        kind: 'teacher' as const,
        domainId: map.domainId || '',
        ownerUid: map.ownerUid ?? 0,
        ...(ownerName ? { ownerName } : {}),
        sourcePublicMapId: map.sourcePublicMapId ? map.sourcePublicMapId.toHexString() : null,
        sourcePublicMapSyncedAt: map.sourcePublicMapSyncedAt ? new Date(map.sourcePublicMapSyncedAt).toISOString() : null,
    };
}

async function resolveBindableMindmapId(
    domainId: string,
    tid: ObjectId | null,
    actor: CourseMindmapActor,
    raw: string,
    previousBoundMapId: string | null = null,
): Promise<ObjectId | null> {
    const requested = raw.trim();
    if (!requested) return null;
    const canonical = requested.toLowerCase();
    if (!MINDMAP_ID_RE.test(canonical) || new ObjectId(canonical).toHexString() !== canonical) {
        throw new ValidationError('mindmapId', null, localizedErrorText`导图编号无效`);
    }
    const oid = new ObjectId(canonical);
    const service = courseMindmapService();
    const map = await service.getMindmapById(oid);
    if (!map || !service.canBindMindmapToCourse(actor, map, domainId, { currentBoundMapId: previousBoundMapId })) {
        logger.warn(
            'Course mindmap binding rejected domain=%s tid=%s actor=%d requested=%s reason=%s',
            domainId,
            tid || 'new',
            actor._id,
            requested,
            map ? 'bind-permission-denied' : 'mindmap-missing',
        );
        throw new ValidationError('mindmapId', null, localizedErrorText`只能绑定已发布的公共导图或本人的教师导图`);
    }
    return oid;
}

async function buildCourseMindmapWorkspace(
    domainId: string,
    actor: CourseMindmapActor,
    tdoc: TrainingDoc | null,
) {
    const service = courseMindmapService();
    const boundId = tdoc ? storedMindmapId(tdoc.mindmapId) : null;
    const [availablePublicRaw, availableTeacherRaw, boundMap] = await Promise.all([
        service.listPublicMindmaps({ actor, visibilities: ['public', 'teachers_only'] }),
        service.listTeacherMindmaps({ domainId, actor }),
        boundId ? service.getMindmapById(boundId) : Promise.resolve(null),
    ]);
    if (boundId && (!boundMap || (boundMap.kind === 'teacher' && boundMap.domainId !== domainId))) {
        throw new ValidationError('mindmapId', null, localizedErrorText`绑定的导图不存在`);
    }

    const publicOwnerUids: number[] = [];
    for (const m of availablePublicRaw) {
        if (typeof m.ownerUid === 'number' && m.ownerUid > 0) publicOwnerUids.push(m.ownerUid);
    }
    if (boundMap?.kind === 'public' && typeof boundMap.ownerUid === 'number' && boundMap.ownerUid > 0) {
        publicOwnerUids.push(boundMap.ownerUid);
    }

    let bindingState: CourseMindmapBindingState = 'unbound';
    if (boundMap) {
        if (boundMap.kind === 'public') bindingState = 'public_readonly';
        else if (boundMap.domainId === domainId && boundMap.ownerUid === actor._id) bindingState = 'teacher_owned';
        else bindingState = 'teacher_readonly_other';
    }

    const [virtualOwners, boundNodes, boundCoursesRaw, upstreamRaw, teacherOwnerDoc] = await Promise.all([
        resolveVirtualOwnersForCourse(publicOwnerUids),
        boundMap ? service.listAllNodes(boundMap._id, boundMap) : Promise.resolve([] as CourseMindmapNodeRecord[]),
        boundMap?.kind === 'teacher'
            ? training
                  .getMulti(domainId, { ...courseKindClause(), mindmapId: boundMap._id })
                  .project<Pick<TrainingDoc, 'docId' | 'title' | 'owner' | 'maintainer'>>({ docId: 1, title: 1, owner: 1, maintainer: 1 })
                  .toArray()
            : Promise.resolve([] as Array<Pick<TrainingDoc, 'docId' | 'title' | 'owner' | 'maintainer'>>),
        boundMap?.kind === 'teacher' && boundMap.sourcePublicMapId
            ? service.getPublicMindmap(boundMap.sourcePublicMapId)
            : Promise.resolve(null),
        boundMap?.kind === 'teacher' && typeof boundMap.ownerUid === 'number' && boundMap.ownerUid > 0
            ? user.getById(domainId, boundMap.ownerUid)
            : Promise.resolve(null),
    ]);

    const canEditStructure =
        bindingState === 'teacher_owned' &&
        Boolean(boundMap && service.canEditTeacherMindmap(actor, boundMap, domainId));
    const canForkPublic = Boolean(
        boundMap && boundMap.kind === 'public' && service.canForkPublicMindmap(actor, boundMap, { allowCourseManager: true }),
    );
    const canCloneToOwn = Boolean(
        boundMap &&
            boundMap.kind === 'teacher' &&
            service.canCloneTeacherMindmap(actor, boundMap, domainId, { boundToManagedCourse: true }),
    );
    const canGenerateChapters = Boolean(
        boundMap && service.canGenerateCourseChaptersFromMindmap(actor, boundMap, domainId, { isCourseManager: true }),
    );

    const canSeeDraftUpstream = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM, PRIV.PRIV_MANAGE_PUBLIC_MINDMAP);
    const visibleUpstreamRaw =
        upstreamRaw && (upstreamRaw.publicVisibility !== 'draft' || canSeeDraftUpstream) ? upstreamRaw : null;
    const upstreamPublicMap =
        visibleUpstreamRaw && boundMap?.kind === 'teacher'
            ? {
                  _id: visibleUpstreamRaw._id.toHexString(),
                  title: visibleUpstreamRaw.title,
                  publicVisibility: visibleUpstreamRaw.publicVisibility ?? 'public',
                  updatedAt: new Date(visibleUpstreamRaw.updatedAt).toISOString(),
                  hasUpdates:
                      !boundMap.sourcePublicMapSyncedAt ||
                      new Date(visibleUpstreamRaw.updatedAt).getTime() > new Date(boundMap.sourcePublicMapSyncedAt).getTime(),
              }
            : null;

    const ownerName =
        teacherOwnerDoc && typeof teacherOwnerDoc.uname === 'string' && teacherOwnerDoc.uname
            ? teacherOwnerDoc.uname
            : undefined;

    const omitNodeProblemDocIds = bindingState === 'teacher_readonly_other';
    const visibleBoundCourses = boundCoursesRaw
        .filter((c) => canActorManageBoundCourse(actor, c))
        .map((c) => ({ tid: c.docId.toHexString(), title: c.title || '' }));

    return {
        bindingState,
        boundMindmapId: boundMap ? boundMap._id.toHexString() : null,
        mindmap: boundMap ? serializeCourseMindmapDoc(boundMap, virtualOwners, ownerName) : null,
        nodes: boundNodes.map((node) => serializeCourseMindmapNode(node, { omitProblemDocIds: omitNodeProblemDocIds })),
        canEditStructure,
        canForkPublic,
        canCloneToOwn,
        canGenerateChapters,
        boundCourses: visibleBoundCourses,
        upstreamPublicMap,
        availablePublicMaps: availablePublicRaw.map((map) => {
            const ownerUid = map.ownerUid ?? null;
            const virtualOwner = ownerUid !== null ? virtualOwners.get(ownerUid) : undefined;
            return {
                _id: map._id.toHexString(),
                kind: 'public' as const,
                title: map.title,
                ...(map.description !== undefined ? { description: map.description } : {}),
                publicVisibility: (map.publicVisibility ?? 'public') as 'public' | 'teachers_only',
                ownerUid,
                ...(virtualOwner ? { virtualOwner } : {}),
                order: map.order,
                updatedAt: new Date(map.updatedAt).toISOString(),
            };
        }),
        availableTeacherMaps: availableTeacherRaw.map((map) => ({
            _id: map._id.toHexString(),
            kind: 'teacher' as const,
            title: map.title,
            ...(map.description !== undefined ? { description: map.description } : {}),
            sourcePublicMapId: map.sourcePublicMapId ? map.sourcePublicMapId.toHexString() : null,
            sourcePublicMapSyncedAt: map.sourcePublicMapSyncedAt ? new Date(map.sourcePublicMapSyncedAt).toISOString() : null,
            updatedAt: new Date(map.updatedAt).toISOString(),
        })),
    };
}

function denseSiblingOrders(nodes: Array<{ id: string; parentId: string | null; order: number }>): Map<string, number> {
    const groups = new Map<string, Array<{ id: string; order: number }>>();
    for (const node of nodes) {
        const key = node.parentId === null ? '' : node.parentId;
        const group = groups.get(key) || [];
        group.push({ id: node.id, order: node.order });
        groups.set(key, group);
    }
    const orders = new Map<string, number>();
    for (const group of groups.values()) {
        group.sort((left, right) => {
            if (left.order !== right.order) return left.order < right.order ? -1 : 1;
            return left.id.localeCompare(right.id);
        });
        group.forEach((node, index) => orders.set(node.id, index));
    }
    return orders;
}

function mindmapChapterSources(rootTitle: string, source: CourseMindmapSource): MindmapChapterSourceNode[] {
    const drafted = [
        { id: source.rootNodeId, parentId: null as string | null, topic: rootTitle, order: 0 },
        ...source.nodes.map((node) => ({
            id: node.id,
            parentId: node.parentId === null ? source.rootNodeId : node.parentId,
            topic: node.title,
            order: node.order,
            ...(node.description !== undefined ? { description: node.description } : {}),
        })),
    ];
    const orders = denseSiblingOrders(drafted);
    return drafted.map((node) => {
        const order = orders.get(node.id);
        if (order === undefined) throw new TypeError(`chapter source order missing node=${node.id}`);
        return { ...node, order };
    });
}

function appendMatchingNodeIds(target: Set<string>, value: unknown, field: string, allowed: Set<string>): void {
    if (value === undefined || value === null) return;
    if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
    for (const [index, item] of value.entries()) {
        const id = storedObjectIdString(item, `${field}[${index}]`);
        if (allowed.has(id)) target.add(id);
    }
}

function matchedPublicNodeIds(pdoc: Record<string, unknown>, docId: number, allowed: Set<string>): string[] {
    const selected = new Set<string>();
    appendMatchingNodeIds(selected, pdoc.knowledgeNodeIds, `problem.${docId}.knowledgeNodeIds`, allowed);
    if (pdoc.managedAuthoring !== undefined && pdoc.managedAuthoring !== null) {
        if (typeof pdoc.managedAuthoring !== 'object') throw new TypeError(`problem.${docId}.managedAuthoring must be an object`);
        appendMatchingNodeIds(
            selected,
            (pdoc.managedAuthoring as { selectedMindmapNodeIds?: unknown }).selectedMindmapNodeIds,
            `problem.${docId}.managedAuthoring.selectedMindmapNodeIds`,
            allowed,
        );
    }
    return [...selected];
}

function indexTeacherPointerNodes(source: CourseMindmapSource): Map<number, string[]> {
    const byDoc = new Map<number, string[]>();
    const add = (docId: number, nodeId: string) => {
        const list = byDoc.get(docId);
        if (list) {
            if (!list.includes(nodeId)) list.push(nodeId);
        } else {
            byDoc.set(docId, [nodeId]);
        }
    };
    for (const docId of source.rootProblemDocIds ?? []) add(docId, source.rootNodeId);
    for (const node of source.nodes) {
        for (const docId of node.problemDocIds ?? []) add(docId, node.id);
    }
    return byDoc;
}

/**
 * Unified student/manager course mindmap projection (Q12):
 * Works identically for bound public mindmaps, forked teacher mindmaps, and custom teacher mindmaps.
 * - Non-managers (students and non-manager teachers) see ONLY student-visible (`hidden !== true`)
 *   problems in this course's chapters/referenced problem sets, and ONLY the pruned ancestor branches
 *   of matched nodes — never leaking unreferenced private nodes, hidden `schoolBank` problems,
 *   pointer arrays, or upstream internal metadata.
 */
async function courseMindmapForView(
    domainId: string,
    tdoc: TrainingDoc,
    pids: number[],
    currentUser: any,
    referencedPidsByChapter: Map<number, number[]>,
    canManage: boolean,
) {
    const mapIdHex = storedMindmapId(tdoc.mindmapId);
    if (!mapIdHex) return null;
    const service = courseMindmapService();
    const [mapDoc, source] = await Promise.all([
        service.getMindmapById(mapIdHex),
        service.getMindmapSourceForCourse({
            domainId,
            mapId: mapIdHex,
            actor: currentUser,
            allowBoundCourseRead: true,
        }),
    ]);
    if (!mapDoc || !source || (mapDoc.kind === 'teacher' && mapDoc.domainId !== domainId)) {
        throw new ValidationError('mindmapId', null, localizedErrorText`绑定的导图不存在`);
    }

    const allowed = new Set<string>([source.rootNodeId, ...source.nodes.map((node) => node.id)]);
    const teacherPointerByDoc = source.kind === 'teacher' ? indexTeacherPointerNodes(source) : null;
    const projection = [...problem.PROJECTION_LIST, 'knowledgeNodeIds', 'managedAuthoring'] as any;
    const visible = await problem.getListViewableAuthorized(domainId, pids, currentUser, projection, false, true);
    const problems: CourseMindmapProblemView[] = [];
    const usedNodeIds = new Set<string>();

    for (const docId of pids) {
        const pdoc = visible[docId] as unknown as Record<string, unknown> | undefined;
        if (!pdoc) continue;
        // Security gate (Plan §5.4): non-managers never expand hidden (including schoolBank) problem branches!
        if (!canManage && pdoc.hidden === true) continue;
        const selected = new Set<string>(
            source.kind === 'public'
                ? matchedPublicNodeIds(pdoc, docId, allowed)
                : (teacherPointerByDoc?.get(docId) ?? []).filter((id) => allowed.has(id)),
        );
        if (!selected.size) continue;
        const chapters = tdoc.dag
            .filter((chapter) => courseNodePids(chapter).includes(docId) || (referencedPidsByChapter.get(chapter._id) || []).includes(docId))
            .map((chapter) => ({ id: chapter._id, title: chapter.title }));
        if (!chapters.length) continue;
        for (const selectedId of selected) usedNodeIds.add(selectedId);
        problems.push({
            domainId: String(pdoc.domainId || domainId),
            docId,
            pid: String(pdoc.pid || docId),
            title: String(pdoc.title || pdoc.pid || docId),
            nodeIds: [...selected],
            chapters,
        });
    }

    const visibleSubtreeNodes = canManage
        ? source.nodes
        : projectAuthorizedCourseMindmapSubtree(source.nodes, usedNodeIds);

    return {
        map: {
            id: source.mapId,
            kind: source.kind,
            title: source.title,
            rootNodeId: source.rootNodeId,
            layoutDirection: mapDoc.layoutDirection,
            ...(canManage && source.kind === 'public' && source.publicVisibility ? { publicVisibility: source.publicVisibility } : {}),
        },
        courseNode: {
            id: source.rootNodeId,
            title: source.title,
            kind: source.kind,
        },
        nodes: visibleSubtreeNodes.map((node) => ({
            id: node.id,
            parentId: node.parentId,
            title: node.title,
            order: node.order,
            ...(node.description ? { description: node.description } : {}),
        })),
        problems,
        usedNodeIds: [...usedNodeIds],
    };
}

function parseCourseMindmapCopyMode(raw: unknown): CourseMindmapCopyMode | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string') throw new ValidationError('mindmapCopyMode', null, localizedErrorText`导图复制策略无效`);
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!(COURSE_MINDMAP_COPY_MODES as readonly string[]).includes(trimmed)) {
        throw new ValidationError('mindmapCopyMode', null, localizedErrorText`导图复制策略无效`);
    }
    return trimmed as CourseMindmapCopyMode;
}

function storedObjectIdString(value: unknown, field: string): string {
    let id: string;
    if (typeof value === 'string') id = value;
    else if (value && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
        id = String((value as { toHexString(): string }).toHexString());
    } else {
        throw new TypeError(`${field} must be an ObjectId`);
    }
    if (!ObjectId.isValid(id) || new ObjectId(id).toHexString() !== id.toLowerCase()) {
        throw new TypeError(`${field} must be a canonical ObjectId`);
    }
    return id.toLowerCase();
}

function storedOptionalObjectIdString(value: unknown, field: string): string | null {
    return value === undefined || value === null ? null : storedObjectIdString(value, field);
}

/** 当前用户所属的 userbind 班级 id 集合；查询失败必须向上抛出。 */
function parseCourseVideoDueAt(raw: string): Date | null {
    const value = String(raw || '').trim();
    if (!value) return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new ValidationError('courseVideoDueAt', null, localizedErrorText`视频观看截止时间无效`);
    return at;
}

function courseFilePrefix(domainId: string, tid: ObjectId): string {
    return `course/${domainId}/${tid}/`;
}

function listedCourseFile(tdoc: TrainingDoc, filename: string) {
    const file = (tdoc.files || []).find((item) => item.name === filename);
    if (!file) throw new NotFoundError(localizedErrorText`file`);
    return file;
}

function chapterGenerateError(error: CourseChapterGenerateError) {
    switch (error.code) {
        case 'empty':
            return new ValidationError('chapters', null, localizedErrorText`导图根节点下还没有节点，请先添加后再生成章节`);
        case 'broken':
            return new ValidationError('chapters', null, localizedErrorText`导图结构不完整，无法生成章节`);
        case 'topic':
            return new ValidationError('chapters', null, localizedErrorText`导图节点缺少标题，无法生成章节`);
        case 'newline':
            return new ValidationError('chapters', null, localizedErrorText`导图节点标题含有换行，无法生成章节`);
        case 'body':
            return new ValidationError('chapters', null, localizedErrorText`导图内容太长，无法写入章节正文`);
        case 'duplicate':
            return new ValidationError('chapters', null, localizedErrorText`课程里有重复的导图节点关联，无法生成章节`);
        default: {
            const unexpected: never = error.code;
            throw new TypeError(`unknown course chapter generate error ${unexpected}`);
        }
    }
}

function parseChapterStructure(raw: string, previous: TrainingNode[]): TrainingNode[] {
    const parsed: TrainingNode[] = [];
    try {
        const chapters = JSON.parse(raw);
        assert(chapters instanceof Array, 'chapters must be an array');
        assert(chapters.length, 'must have at least one chapter');
        const ids = new Set(chapters.map((s) => +s._id));
        assert(chapters.length === ids.size, '_id must be unique');
        for (const node of chapters) {
            assert(node._id, 'each chapter needs an _id');
            assert(node.title, 'each chapter needs a title');
            if (node.content !== undefined && typeof node.content !== 'string') {
                throw new ValidationError('chapters', null, localizedErrorText`章节 ${node._id} 的讲义必须是字符串`);
            }
            if (node.pids !== undefined && node.pids !== null && !Array.isArray(node.pids)) {
                throw new Error(`章节 ${node._id} 的题目必须是数组`);
            }
            const pids = normalizeProblemDocIds(Array.isArray(node.pids) ? node.pids : []);
            const sections = parseCourseSections(+node._id, node.sections, normalizeProblemDocIds);
            const videos = parseCourseVideos(`章节 ${node._id}`, node.videos);
            const sectionPidSet = new Set(sections.flatMap((section) => section.pids));
            for (const pid of pids) {
                if (sectionPidSet.has(pid)) {
                    throw new ValidationError('chapters', null, localizedErrorText`章节 ${node._id} 的题目不能同时属于小节`);
                }
            }
            let problemSetId: ObjectId | undefined;
            let stageIds: number[] | undefined;
            if (node.problemSetId) {
                if (typeof node.problemSetId !== 'string' || !ObjectId.isValid(node.problemSetId)) {
                    throw new ValidationError('problemSetId', null, localizedErrorText`无效的题集 id`);
                }
                problemSetId = new ObjectId(node.problemSetId);
                if (node.stageIds != null && !Array.isArray(node.stageIds)) {
                    throw new ValidationError('stageIds', null, localizedErrorText`练习阶段数据无效。`);
                }
                if (node.stageIds?.length) stageIds = Array.from(new Set(node.stageIds.map(Number)));
            }
            if (node.tids != null && !Array.isArray(node.tids)) {
                const field = `chapters[${node._id}].tids`;
                throw new ValidationError('tids', null, localizedErrorText`${field} 必须是数组`);
            }
            const tids: ObjectId[] = [];
            for (const id of node.tids ?? []) {
                if (typeof id !== 'string' || !ObjectId.isValid(id)) {
                    throw new ValidationError('tids', null, localizedErrorText`无效的比赛 id: ${id}`);
                }
                tids.push(new ObjectId(id));
            }
            const source = readStoredMindmapChapterSource(node, `章节 ${node._id}`);
            parsed.push({
                _id: +node._id,
                title: node.title,
                ...(node.content ? { content: node.content } : {}),
                requireNids: [], // 线性目录：无先修依赖
                pids,
                ...(sections.length ? { sections } : {}),
                ...(tids.length ? { tids } : {}),
                ...(problemSetId ? { problemSetId } : {}),
                ...(stageIds?.length ? { stageIds } : {}),
                ...(videos.length ? { videos } : {}),
                ...(source.sourceMindmapNodeId ? { sourceMindmapNodeId: source.sourceMindmapNodeId } : {}),
                ...(source.sourceMindmapBody ? { sourceMindmapBody: source.sourceMindmapBody } : {}),
            });
        }
        try {
            assertUniqueCourseMindmapSources(parsed);
        } catch (error) {
            if (error instanceof CourseChapterGenerateError) throw chapterGenerateError(error);
            throw error;
        }
        return reconcileChapterFiles(reconcileCourseDagVideos(parsed, previous), previous);
    } catch (error: unknown) {
        // HydroError.message is the uninterpolated template; wrapping it as {0} leaves residual placeholders.
        if (error instanceof HydroError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const detail = /\{\d+\}/.test(message) ? '无法解析该课程结构。' : message;
        throw localizeErrorParameter(new ValidationError('chapters', null, detail), 2, 'The course structure is invalid: {0}', detail);
    }
}

function assertChapterProblemSetStagesValid(
    domainId: string,
    chapterId: number,
    problemSetId: ObjectId,
    dag: readonly TrainingNode[],
    stageIds: readonly number[],
): void {
    for (const stage of stageIds) {
        try {
            computePrerequisiteClosure(dag, stage);
        } catch (error) {
            if (!(error instanceof ProblemSetStageGraphError)) throw error;
            logger.warn(
                'Course chapter reference invalid domain=%s chapter=%s set=%s stage=%s reason=%s error=%o',
                domainId,
                chapterId,
                problemSetId,
                stage,
                error.reason,
                error,
            );
            if (error.reason === 'cycle') throw new ValidationError('stageIds', null, localizedErrorText`练习阶段数据无效。`);
            throw new ValidationError('stageIds', null, localizedErrorText`选择的阶段不在这个题目集里。`);
        }
    }
}

function chapterProblemSetStageKey(stageIds?: readonly number[]): string {
    if (!stageIds?.length) return '*';
    return Array.from(new Set(stageIds.map((id) => Number(id))))
        .sort((left, right) => left - right)
        .join(',');
}

async function parseChaptersJson(domainId: string, raw: string, previous: TrainingNode[] = [], actor?: TeachActor): Promise<TrainingNode[]> {
    const chapters = parseChapterStructure(raw, previous);
    const setIds = new Map<string, ObjectId>();
    const contestIds = new Map<string, ObjectId>();
    for (const { problemSetId, tids } of chapters) {
        if (problemSetId) setIds.set(problemSetId.toHexString(), problemSetId);
        for (const tid of tids || []) contestIds.set(tid.toHexString(), tid);
    }
    if (!setIds.size && !contestIds.size) return chapters;

    const previousSetStages = new Map<string, Set<string>>();
    const previousTids = new Set<string>();
    for (const node of previous || []) {
        if (node.problemSetId) {
            const key = String(node.problemSetId);
            const stages = previousSetStages.get(key) || new Set<string>();
            stages.add(chapterProblemSetStageKey(node.stageIds));
            previousSetStages.set(key, stages);
        }
        for (const tid of node.tids || []) previousTids.add(String(tid));
    }

    type ReferencedSet = Pick<TrainingDoc, 'docId' | 'kind' | 'dag' | 'owner' | 'maintainer'>;
    interface ReferencedContest {
        docId: ObjectId;
        owner: number;
        maintainer?: number[];
        rule?: string;
        setConfig?: { purpose?: unknown };
    }
    let sets: ReferencedSet[];
    let contests: ReferencedContest[];
    try {
        [sets, contests] = await Promise.all([
            setIds.size
                ? training.getMulti(domainId, { docId: { $in: [...setIds.values()] } })
                      .project<ReferencedSet>({ docId: 1, kind: 1, dag: 1, owner: 1, maintainer: 1 }).toArray()
                : [],
            contestIds.size
                ? contest.getMulti(domainId, { docId: { $in: [...contestIds.values()] } })
                      .project<ReferencedContest>({ docId: 1, owner: 1, maintainer: 1, rule: 1, setConfig: 1 }).toArray()
                : [],
        ]);
    } catch (error) {
        logger.error('Course chapter reference lookup failed domain=%s stage=loadReferences sets=%o contests=%o error=%o',
            domainId, [...setIds.keys()], [...contestIds.keys()], error);
        throw error;
    }

    const byId = new Map(sets.map((doc) => [doc.docId.toHexString(), doc]));
    const contestsById = new Map(contests.map((doc) => [doc.docId.toHexString(), doc]));
    for (const { _id, problemSetId, stageIds, tids } of chapters) {
        if (problemSetId) {
            const setKey = problemSetId.toHexString();
            const set = byId.get(setKey);
            if (!set) throw new TrainingNotFoundError(domainId, problemSetId);
            if (!isProblemSetKind(set.kind)) throw new ValidationError('problemSetId', null, localizedErrorText`引用的不是题集`);
            assertChapterProblemSetStagesValid(domainId, _id, problemSetId, set.dag || [], stageIds || []);
            const unchangedBinding = previousSetStages.get(setKey)?.has(chapterProblemSetStageKey(stageIds)) === true;
            if (actor && !unchangedBinding && !canManageTeachContainer(actor, 'practice', set)) {
                logger.warn(
                    'Course chapter problem set binding rejected domain=%s chapter=%d problemSet=%s actor=%d reason=permission-denied',
                    domainId,
                    _id,
                    setKey,
                    actor._id,
                );
                throw new PermissionError(PERM.PERM_EDIT_TRAINING);
            }
        }
        for (const tid of tids || []) {
            const tidKey = tid.toHexString();
            const cdoc = contestsById.get(tidKey);
            if (!cdoc) throw new ValidationError('tids', null, localizedErrorText`比赛不存在: ${tid}`);
            if (actor && !previousTids.has(tidKey)) {
                const contestType = cdoc.setConfig?.purpose === 'homework' || cdoc.rule === 'homework' ? 'homework' : 'exam';
                if (!canManageTeachContainer(actor, contestType, cdoc)) {
                    logger.warn(
                        'Course chapter contest binding rejected domain=%s chapter=%d tid=%s actor=%d reason=permission-denied',
                        domainId,
                        _id,
                        tidKey,
                        actor._id,
                    );
                    throw new PermissionError(contestType === 'homework' ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST);
                }
            }
        }
    }
    return chapters;
}

class CourseExamOptionsHandler extends Handler {
    @param('q', Types.String, true)
    @param('courseGroupIds', Types.CommaSeperatedArray, true)
    async get(_domainId: string, q = '', courseGroupIds: string[] = []) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.template = null;
        const groupIds = parseGroupIdList('courseGroupIds', courseGroupIds);
        this.response.body = { tdocs: await loadCourseExamOptions(this.domain._id, this.user, q, groupIds) };
    }
}

class CourseMainHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    async get(_domainId: string, page = 1, q = '') {
        const domainId = String(this.domain?._id);
        const query: Filter<TrainingDoc> = { ...courseKindClause() };
        if (q) query.title = { $regex: new RegExp(escapeRegExp(q), 'i') };
        const isAdmin = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        const canCreate = this.user.hasPerm(PERM.PERM_CREATE_COURSE) || isAdmin;
        const canManageAll = this.user.hasPerm(PERM.PERM_EDIT_COURSE) || isAdmin;
        // 可见性下推进 mongo query，使分页计数准确（对抗性审查 #5）：全域
        // 课程(空/无 courseGroupIds)或用户所属班级的课程。管理者看全部。
        if (!canManageAll) {
            const myGroups = await courseUserGroupIds(domainId, this.user._id);
            // 列表查询跳过畸形 id，避免整个列表页 500。保存路径不能静默丢弃。
            const groupOids = Array.from(myGroups)
                .map((s) => {
                    try {
                        return new ObjectId(s);
                    } catch {
                        return null;
                    }
                })
                .filter((x): x is ObjectId => !!x);
            const entitledIds = await problemSetAccessService.listActiveTargetIds(domainId, this.user._id, 'course');
            query.$or = [
                { owner: this.user._id },
                { maintainer: this.user._id },
                { courseHidden: { $ne: true }, courseGroupIds: { $exists: false } },
                { courseHidden: { $ne: true }, courseGroupIds: { $size: 0 } },
                ...(groupOids.length ? [{ courseHidden: { $ne: true }, courseGroupIds: { $in: groupOids } }] : []),
                ...(entitledIds.length ? [{ courseHidden: { $ne: true }, docId: { $in: entitledIds } }] : []),
            ];
        }
        const [tdocs, tpcount, tcount] = await this.paginate(training.getMulti(domainId, query), page, 'training');
        const managedIds = tdocs.filter((tdoc) => canManageAll || this.user.own(tdoc)).map((tdoc) => String(tdoc.docId));
        const tids = tdocs.map((t) => t.docId);
        const tsdict = {};
        if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            const tsdocs = await training
                .getMultiStatus(domainId, {
                    uid: this.user._id,
                    docId: { $in: tids },
                })
                .toArray();
            for (const tsdoc of tsdocs) tsdict[tsdoc.docId.toHexString()] = tsdoc;
        }
        this.response.template = 'course_main.html';
        const canAssign = canAssignCourse(this.user);
        const assignUsers = canAssign
            ? await loadCourseAssignUsers(
                  domainId,
                  tdocs.flatMap((tdoc) => [tdoc.owner, ...(tdoc.maintainer || [])]),
              )
            : {};
        this.response.body = {
            tdocs,
            page,
            tpcount,
            tcount,
            tsdict,
            q,
            canCreate,
            canAssign,
            managedIds,
            assignUsers,
        };
    }
}

type CourseCollectRequestStatus = 'draft' | 'published' | 'closed' | 'archived';

interface CourseCollectRequestView {
    _id: string;
    title: string;
    dueAt: string;
    status: CourseCollectRequestStatus;
    chapterId: number | null;
}

interface CollectCourseQueryModule {
    listByCourse?: (
        domainId: string,
        courseId: ObjectId,
        options?: {
            includeDraft?: boolean;
            viewer?: { _id: number; hasPerm(p: bigint): boolean; hasPriv(p: number): boolean };
        },
    ) => Promise<unknown>;
    listByCourseChapter?: (
        domainId: string,
        courseId: ObjectId,
        chapterId: number,
        options?: {
            includeDraft?: boolean;
            viewer?: { _id: number; hasPerm(p: bigint): boolean; hasPriv(p: number): boolean };
        },
    ) => Promise<unknown>;
    existsByCourse?: (domainId: string, courseId: ObjectId) => Promise<boolean>;
    existsRequiringCourseExam?: (domainId: string, courseId: ObjectId) => Promise<boolean>;
    listReferencedChapterIdsByCourse?: (domainId: string, courseId: ObjectId | string) => Promise<unknown>;
}

function isNodeModuleNotFound(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const code = (error as { code?: unknown }).code;
    return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

function loadCollectCourseQuery(): CollectCourseQueryModule | null {
    try {
        return require('@hydrooj/krypton-collect') as CollectCourseQueryModule;
    } catch (error) {
        if (!isNodeModuleNotFound(error)) throw error;
    }
    try {
        return require('@hydrooj/krypton-collect/src/course-query') as CollectCourseQueryModule;
    } catch (error) {
        if (!isNodeModuleNotFound(error)) throw error;
    }
    const collect = global.Hydro?.model && (global.Hydro.model as { collect?: CollectCourseQueryModule }).collect;
    return collect || null;
}

function loadDirectCollectCourseQuery(): CollectCourseQueryModule | null {
    try {
        return require('@hydrooj/krypton-collect/src/course-query') as CollectCourseQueryModule;
    } catch (error) {
        if (!isNodeModuleNotFound(error)) throw error;
        return null;
    }
}

function asCourseCollectRequestView(value: unknown, index: number): CourseCollectRequestView {
    if (!value || typeof value !== 'object') throw new TypeError(`collectRequests[${index}] must be an object`);
    const row = value as Record<string, unknown>;
    const id = typeof row._id === 'string' ? row._id : '';
    const title = typeof row.title === 'string' ? row.title : '';
    const dueAt = typeof row.dueAt === 'string' ? row.dueAt : '';
    const status = row.status;
    const chapterId = row.chapterId;
    if (!id) throw new TypeError(`collectRequests[${index}]._id must be a string`);
    if (!title) throw new TypeError(`collectRequests[${index}].title must be a string`);
    if (!dueAt || Number.isNaN(new Date(dueAt).getTime())) throw new TypeError(`collectRequests[${index}].dueAt must be an ISO date`);
    if (status !== 'draft' && status !== 'published' && status !== 'closed' && status !== 'archived') {
        throw new TypeError(`collectRequests[${index}].status is invalid`);
    }
    if (chapterId !== undefined && chapterId !== null && (typeof chapterId !== 'number' || !Number.isSafeInteger(chapterId))) {
        throw new TypeError(`collectRequests[${index}].chapterId must be an integer or null`);
    }
    return { _id: id, title, dueAt, status, chapterId: typeof chapterId === 'number' ? chapterId : null };
}

async function loadCourseCollectRequests(
    domainId: string,
    courseId: ObjectId,
    chapterIds: number[],
    includeDraft: boolean,
    viewer: { _id: number; hasPerm(p: bigint): boolean; hasPriv(p: number): boolean },
): Promise<{ available: boolean; requests: CourseCollectRequestView[] }> {
    const mod = loadCollectCourseQuery();
    const listByCourse = mod?.listByCourse;
    if (typeof listByCourse === 'function') {
        const list = await listByCourse(domainId, courseId, { includeDraft, viewer });
        if (!Array.isArray(list)) throw new TypeError('listByCourse must return an array');
        return { available: true, requests: list.map((item, index) => asCourseCollectRequestView(item, index)) };
    }
    const listByCourseChapter = mod?.listByCourseChapter;
    if (typeof listByCourseChapter !== 'function') return { available: false, requests: [] };
    if (!chapterIds.length) return { available: true, requests: [] };
    const lists = await Promise.all(chapterIds.map((chapterId) => listByCourseChapter(domainId, courseId, chapterId, { includeDraft, viewer })));
    const requests: CourseCollectRequestView[] = [];
    for (const list of lists) {
        if (!Array.isArray(list)) throw new TypeError('listByCourseChapter must return an array');
        for (const item of list) requests.push(asCourseCollectRequestView(item, requests.length));
    }
    return { available: true, requests };
}

class CourseDetailHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('view', Types.String, true)
    async get(_domainId: string, tid: ObjectId, view = '') {
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const tdoc = await training.get(domainId, tid);
        if (!isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, tid);
        const canManage = canManageCourse(this.user, tdoc, PERM.PERM_EDIT_COURSE);
        const canViewRoster = this.user.hasPerm(PERM.PERM_USERBIND_MANAGE_STUDENTS);
        if (!canManage) {
            if (isCourseHidden(tdoc)) throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
            await assertCourseAccessible(domainId, this.user._id, tdoc);
        }
        const portraitPublished = await isCoursePortraitPublished(domainId, tid);
        const activeView = view === 'mindmap'
            ? 'mindmap'
            : view === 'roster'
              ? 'roster'
              : view === 'portrait' && portraitPublished
                ? 'portrait'
                : 'overview';
        if (activeView === 'roster' && !canViewRoster && !canManage) {
            throw new PermissionError(PERM.PERM_USERBIND_MANAGE_STUDENTS);
        }
        const referencedPidsByChapter = new Map<number, number[]>();
        const staleReferencedProblemSetIds: string[] = [];
        for (const node of tdoc.dag || []) {
            const live = await liveReferencedPidsForCourseGet(domainId, tid, node);
            referencedPidsByChapter.set(node._id, live.pids);
            if (live.stale) staleReferencedProblemSetIds.push(String(node.problemSetId));
        }
        const pids = Array.from(new Set([...training.getPids(tdoc.dag), ...Array.from(referencedPidsByChapter.values()).flat()]));
        const allTids = Array.from(new Set<string>((tdoc.dag || []).flatMap((n) => (n.tids || []).map((t) => String(t))))).map(
            (s) => new ObjectId(s),
        );
        const overviewData =
            activeView === 'overview' || activeView === 'roster'
                ? Promise.all([
                      getVisibleReferencedProblems(domainId, pids, this.user),
                      activeView === 'overview' && this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
                          ? problem.getListStatus(domainId, this.user._id, pids)
                          : {},
                      activeView === 'overview' && allTids.length
                          ? contest
                                .getMulti(domainId, { docId: { $in: allTids } })
                                .project({ docId: 1, title: 1, rule: 1, beginAt: 1, endAt: 1, hidden: 1, 'setConfig.purpose': 1 })
                                .toArray()
                          : [],
                  ])
                : Promise.resolve([{}, {}, []] as const);
        const collectQuery =
            activeView === 'overview'
                ? loadCourseCollectRequests(
                      domainId,
                      tid,
                      (tdoc.dag || []).map((node) => node._id),
                      canManage,
                      this.user,
                  )
                : Promise.resolve({ available: false, requests: [] as CourseCollectRequestView[] });
        const [udoc, tsdoc, courseMindmap, publishedIntegrity, [pdict, psdict, ctdocs], collectResult] = await Promise.all([
            user.getById(domainId, tdoc.owner),
            this.user.hasPriv(PRIV.PRIV_USER_PROFILE) ? training.getStatus(domainId, tdoc.docId, this.user._id) : null,
            activeView === 'mindmap' ? courseMindmapForView(domainId, tdoc, pids, this.user, referencedPidsByChapter, canManage) : null,
            practiceIntegrityService.getLatestPublished(domainId, 'course', tdoc.docId),
            overviewData,
            collectQuery,
        ]);
        const contextualDoneByScope =
            activeView === 'overview' && publishedIntegrity && this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
                ? await contextualCompletionService.getCompletedByScope(domainId, this.user._id, 'course', tdoc.docId)
                : null;
        const videoProgressDocs =
            activeView === 'overview' && this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
                ? await loadUserCourseProgress(domainId, tdoc.docId, this.user._id)
                : [];
        const videoProgressByKey = new Map(videoProgressDocs.map((doc) => [`${doc.videoId}:${doc.contentRevision}`, doc] as const));
        const canDownloadFiles = this.user.hasPriv(PRIV.PRIV_USER_PROFILE);
        const cdict: Record<string, any> = {};
        for (const c of ctdocs) {
            if (canManage || c.hidden !== true) cdict[String(c.docId)] = c;
        }
        // 逐章节进度（线性，无先修）。
        const donePids = new Set<number>();
        for (const pid in psdict) {
            if (!+pid) continue;
            if (psdict[pid].status === STATUS.STATUS_ACCEPTED) donePids.add(+pid);
        }
        const serializeVideos = (videos: (typeof tdoc.dag)[0]['videos']) =>
            studentVisibleVideos(videos).map((item) => {
                const progress = videoProgressByKey.get(`${item.id}:${item.contentRevision}`);
                const coverageMs = progress?.coverageMs || 0;
                return {
                    id: item.id,
                    title: item.title,
                    durationMs: item.durationMs,
                    contentRevision: item.contentRevision,
                    playUrl: `/course/${tid}/video/${item.id}/play`,
                    lastPosition: progress?.lastPosition || 0,
                    coverageRatio: item.durationMs ? Math.min(1, coverageMs / item.durationMs) : 0,
                    completed: Boolean(progress?.completedAt) || (progress ? isCourseVideoComplete(progress.ranges || [], item.durationMs) : false),
                    completedAt: progress?.completedAt ? progress.completedAt.toISOString() : null,
                };
            });
        const chapters =
            activeView === 'overview'
                ? tdoc.dag.map((node) => {
                      const livePids = Array.from(new Set([...courseNodePids(node), ...(referencedPidsByChapter.get(node._id) || [])]));
                      const completed = contextualDoneByScope ? contextualDoneByScope.get(node._id) || new Set<number>() : donePids;
                      // Per-problem marks and the chapter counter read the same
                      // scoped set, so the list can never disagree with the
                      // progress figure, and a published integrity policy never
                      // falls back to global ProblemStatus.
                      const donePidsInChapter = livePids.filter((p) => completed.has(p));
                      const sectionPidSet = new Set((node.sections || []).flatMap((section) => section.pids));
                      const liveRefPids = referencedPidsByChapter.get(node._id) || [];
                      const loosePids = Array.from(
                          new Set([...node.pids.filter((pid) => !sectionPidSet.has(pid)), ...liveRefPids.filter((pid) => !sectionPidSet.has(pid))]),
                      );
                      const chapterVideos = serializeVideos(node.videos);
                      const sections = (node.sections || []).map((section) => {
                          const donePidsInSection = section.pids.filter((pid) => completed.has(pid));
                          const sectionVideos = serializeVideos(section.videos);
                          const unit = courseUnitProgress(
                              sectionVideos.filter((item) => item.completed).length,
                              sectionVideos.length,
                              donePidsInSection.length,
                              section.pids.length,
                          );
                          return {
                              _id: section._id,
                              title: section.title,
                              content: section.content || '',
                              pids: section.pids,
                              completedPids: donePidsInSection,
                              videos: sectionVideos,
                              progress: unit.progress,
                              doneCount: unit.doneCount,
                              totalCount: unit.totalCount,
                          };
                      });
                      const allVideos = [...chapterVideos, ...sections.flatMap((section) => section.videos)];
                      const unit = courseUnitProgress(
                          allVideos.filter((item) => item.completed).length,
                          allVideos.length,
                          donePidsInChapter.length,
                          livePids.length,
                      );
                      return {
                          _id: node._id,
                          title: node.title,
                          content: node.content || '',
                          pids: livePids,
                          loosePids,
                          videos: chapterVideos,
                          sections,
                          completedPids: donePidsInChapter,
                          tids: (node.tids || [])
                              .map((t) => String(t))
                              .filter((id) => canManage || Boolean(cdict[id] && cdict[id].hidden !== true)),
                          files: canDownloadFiles
                              ? (node.files || []).map((file) => ({ name: file.name, size: file.size || 0 }))
                              : [],
                          problemSetId: node.problemSetId ? String(node.problemSetId) : '',
                          stageIds: node.stageIds || [],
                          progress: unit.progress,
                          doneCount: unit.doneCount,
                          totalCount: unit.totalCount,
                      };
                  })
                : [];
        this.response.template = 'course_detail.html';
        this.response.body = {
            tdoc:
                activeView === 'mindmap'
                    ? {
                          docId: tdoc.docId,
                          title: tdoc.title,
                          term: tdoc.term || '',
                          courseGroupIds: tdoc.courseGroupIds || [],
                      }
                    : canManage
                      ? tdoc
                      : {
                            _id: tdoc._id,
                            docId: tdoc.docId,
                            kind: tdoc.kind,
                            title: tdoc.title,
                            ...(tdoc.term !== undefined ? { term: tdoc.term } : {}),
                            ...(tdoc.content !== undefined ? { content: tdoc.content } : {}),
                            ...(tdoc.courseGroupIds ? { courseGroupIds: tdoc.courseGroupIds } : {}),
                            ...(tdoc.courseExam ? { courseExam: tdoc.courseExam } : {}),
                        },
            chapters,
            pdict,
            psdict,
            cdict,
            udoc,
            canManage,
            tsdoc,
            canCreate: canCreateCourse(this.user),
            canCreateQuiz: canManage && canCreateCourseQuiz(this.user),
            canCreateCollect:
                collectResult.available &&
                canManage &&
                (this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ||
                    this.user.hasPerm(PERM.PERM_CREATE_COLLECT) ||
                    this.user.hasPerm(PERM.PERM_MANAGE_COLLECT)),
            collectRequests: collectResult.requests,
            canEnroll: canDownloadFiles && !courseAssignsUserGroups(tdoc) && !tsdoc?.enroll,
            canDownloadFiles,
            files: activeView === 'overview' && canDownloadFiles ? sortFiles(tdoc.files || []) : [],
            view: activeView,
            courseMindmap,
            staleReferencedProblemSetIds,
            integrityControlled: !!publishedIntegrity,
            canViewRoster,
            portraitPublished,
        };
        const courseExamContest = await hydrateCourseExamContest(domainId, tdoc, this.user._id);
        if (courseExamContest) this.response.body.courseExamContest = courseExamContest;
        if (activeView === 'roster' && !canViewRoster && canManage) {
            this.response.body.rosterWarning = '花名册需要学生档案管理权限，已隐藏名单。';
            this.response.body.members = [];
        }
        if (activeView === 'roster' && canViewRoster) {
            const ub = studentDirectory();
            const courseGroups = tdoc.courseGroupIds || [];
            let memberUids: number[] = [];
            let membersTruncated = false;
            if (courseGroups.length) {
                const boundStudents = await ub.findBoundStudentsByGroupIds(
                    domainId,
                    courseGroups.map((groupId) => (groupId instanceof ObjectId ? groupId : new ObjectId(String(groupId)))),
                );
                memberUids = uniqueBoundUserIds(boundStudents);
            } else {
                const enrollDocs = await training
                    .getMultiStatus(domainId, { docId: tdoc.docId, uid: { $gt: 1 }, enroll: 1 })
                    .project({ uid: 1 })
                    .limit(PRACTICE_ROSTER_ENROLL_LIMIT)
                    .toArray();
                memberUids = enrollDocs.map((row) => +row.uid);
                membersTruncated = enrollDocs.length >= PRACTICE_ROSTER_ENROLL_LIMIT;
            }
            const rosterPids = pids.filter((pid) => pdict[pid]?.docId);
            const scopePids = new Map<number, Set<number>>();
            for (const node of tdoc.dag || []) {
                scopePids.set(node._id, new Set([...courseNodePids(node), ...(referencedPidsByChapter.get(node._id) || [])]));
            }
            const examContestId = tdoc.courseExam?.contestId;
            const [memberUdict, students, ubGroups, completedPidsByUid, examRoster] = await Promise.all([
                user.getListForRender(domainId, memberUids, false),
                memberUids.length ? ub.findStudentsByUserIds(domainId, memberUids) : {},
                ub.listUserGroups(domainId),
                loadCompletedPidsByUid({
                    domainId,
                    memberUids,
                    pids: rosterPids,
                    publishedIntegrity: !!publishedIntegrity,
                    containerKind: 'course',
                    containerId: tdoc.docId,
                    scopePids,
                }),
                examContestId ? loadCourseExamRoster(domainId, examContestId, memberUids) : Promise.resolve(null),
            ]);
            this.response.body.membersTruncated = membersTruncated;
            this.response.body.members = assemblePracticeRosterMembers({
                memberUids,
                udict: memberUdict,
                students,
                groupNameById: new Map(ubGroups.map((group) => [String(group._id), group.name])),
                completedPidsByUid,
                total: rosterPids.length,
                ...(examRoster?.facts ? { examFactsByUid: examRoster.facts } : {}),
                audienceGroupIds: courseGroups.length ? courseGroups.map((groupId) => String(groupId)) : undefined,
                groupCatalogById: new Map(
                    ubGroups
                        .filter((group) => group._id != null && typeof group.name === 'string' && group.name && group.schoolId != null)
                        .map((group) => [
                            String(group._id),
                            {
                                id: String(group._id),
                                name: group.name,
                                schoolId: String(group.schoolId),
                                archivedAt: group.archivedAt,
                            },
                        ]),
                ),
            });
            this.response.body.rosterProblems = serializePracticeRosterProblems(rosterPids, pdict);
            if (courseGroups.length) this.response.body.rosterGroupIds = courseGroups.map((groupId) => String(groupId));
            if (examRoster?.meta) this.response.body.rosterExam = examRoster.meta;
            if (examRoster?.warning) this.response.body.rosterExamWarning = examRoster.warning;
        }
    }

    @param('tid', Types.ObjectId)
    async postEnroll(domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const tdoc = await training.get(domainId, tid);
        if (!isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, tid);
        const canManage = canManageCourse(this.user, tdoc, PERM.PERM_EDIT_COURSE);
        if (courseAssignsUserGroups(tdoc)) {
            throw new ValidationError('tid', null, localizedErrorText`指定用户组的课程不需要报名`);
        }
        if (!canManage && isCourseHidden(tdoc)) throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
        await training.enroll(domainId, tdoc.docId, this.user._id);
        this.back();
    }
}

class CourseEditHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId, true)
    async prepare(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (tid) {
            this.tdoc = await training.get(authoritativeDomainId, tid);
            if (!isCourseKind(this.tdoc.kind)) throw new TrainingNotFoundError(authoritativeDomainId, tid);
            if (!canManageCourse(this.user, this.tdoc, PERM.PERM_EDIT_COURSE)) {
                await assertCourseAccessible(authoritativeDomainId, this.user._id, this.tdoc);
                throw new PermissionError(PERM.PERM_EDIT_COURSE);
            }
        } else if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            if (!this.user.hasPerm(PERM.PERM_CREATE_COURSE)) {
                logger.warn(
                    'Course creation denied domain=%s uid=%d stage=prepare reason=missing-create-permission',
                    authoritativeDomainId,
                    this.user._id,
                );
            }
            this.checkPerm(PERM.PERM_CREATE_COURSE);
        }
    }

    async get(_domainId: string) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        const unrestricted = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_COURSE);
        const storedGroupIds = this.tdoc ? storedCourseGroupIds(this.tdoc.courseGroupIds) : [];
        const [groupOptions, attachedGroups, mindmapWorkspace] = await Promise.all([
            listAttachableGroups(authoritativeDomainId, this.user, { unrestricted }),
            describeGroupRefs(authoritativeDomainId, this.user, storedGroupIds, { unrestricted }),
            buildCourseMindmapWorkspace(authoritativeDomainId, this.user, this.tdoc ?? null),
        ]);
        this.response.template = 'course_edit.html';
        this.response.body = {
            page_name: this.tdoc ? 'course_edit' : 'course_create',
            groupOptions,
            attachedGroups,
            canManageOwnGroups: this.user.hasPerm(PERM.PERM_MANAGE_OWN_USER_GROUP),
            canManageFiles: !!this.tdoc && canManageCourse(this.user, this.tdoc, PERM.PERM_EDIT_COURSE),
            canCreate: canCreateCourse(this.user),
            canCreateQuiz: !!this.tdoc && canCreateCourseQuiz(this.user),
            canCreatePractice: canCreateTeachType(this.user, 'practice'),
            canAssign: !!this.tdoc && canAssignCourse(this.user),
            files: sortFiles(this.tdoc?.files || []),
            mindmapWorkspace,
        };
        if (this.tdoc) {
            this.response.body.tdoc = this.tdoc;
            this.response.body.chapters = JSON.stringify(courseChapterEditorPayload(this.tdoc), null, 2);
            const courseExamContest = await hydrateCourseExamContest(authoritativeDomainId, this.tdoc);
            if (courseExamContest) this.response.body.courseExamContest = courseExamContest;
            if (this.response.body.canAssign) {
                const assignUsers = await loadCourseAssignUsers(authoritativeDomainId, [this.tdoc.owner, ...(this.tdoc.maintainer || [])]);
                this.response.body.expectedOwner = this.tdoc.owner;
                this.response.body.ownerUser = assignUsers[String(this.tdoc.owner)] || courseAssignUserView({}, this.tdoc.owner);
                this.response.body.maintainerUsers = (this.tdoc.maintainer || [])
                    .filter((uid) => uid !== this.tdoc.owner)
                    .map((uid) => assignUsers[String(uid)] || courseAssignUserView({}, uid));
            }
        }
    }

    @param('tid', Types.ObjectId, true)
    @param('title', Types.Title, true)
    @param('content', Types.Content, true)
    @param('chapters', Types.Content, true)
    @param('description', Types.Content, true)
    @param('term', Types.String, true)
    @param('courseGroupIds', Types.CommaSeperatedArray, true)
    @param('mindmapId', Types.String, true)
    @param('courseVideoDueAt', Types.String, true)
    @param('courseHidden', Types.Boolean, true)
    @param('courseExamContestId', Types.String, true)
    @param('courseExamGate', Types.String, true)
    @param('courseExamPercent', Types.Int, true)
    @param('courseExamChapterId', Types.Int, true)
    async post(
        _domainId: string,
        tid: ObjectId,
        title?: string,
        content?: string,
        chaptersJson?: string,
        description = '',
        term = '',
        courseGroupIds: string[] = [],
        mindmapId = '',
        courseVideoDueAtRaw = '',
        courseHidden = false,
        courseExamContestId?: string,
        courseExamGate?: string,
        courseExamPercent?: number,
        courseExamChapterId?: number,
    ) {
        // Framework runs `post` before `postAssign`/`postDelete`/mindmap operations; those POSTs omit the save payload.
        if (this.args?.operation || this.request.body?.operation) return;
        if (title === undefined) throw new ValidationError('title');
        content = content ?? '';
        if (chaptersJson === undefined) throw new ValidationError('chapters');
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        const previousDag = this.tdoc?.dag || [];
        let dag = await parseChaptersJson(authoritativeDomainId, chaptersJson, previousDag, this.user);
        const courseVideoDueAt = parseCourseVideoDueAt(courseVideoDueAtRaw);
        const previousBoundMindmapId = storedOptionalObjectIdString(this.tdoc?.mindmapId, 'course.mindmapId');
        const selectedMindmapId = await resolveBindableMindmapId(
            authoritativeDomainId,
            tid || null,
            this.user,
            String(mindmapId || ''),
            previousBoundMindmapId,
        );
        const selectedMindmapHex = selectedMindmapId ? selectedMindmapId.toHexString() : null;
        if (!selectedMindmapHex || (previousBoundMindmapId && selectedMindmapHex !== previousBoundMindmapId)) {
            dag = stripCourseMindmapChapterSources(dag);
        }
        const pids = training.getPids(dag);
        const existingPids = training.getPids(this.tdoc?.dag || []);
        await assertProblemBankSelection(authoritativeDomainId, pids, this.user, existingPids);
        const groupIds = parseGroupIdList('courseGroupIds', courseGroupIds);
        const unrestricted = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_COURSE);
        const previous = tid ? storedCourseGroupIds(this.tdoc.courseGroupIds) : [];
        await assertGroupsAttachable(authoritativeDomainId, this.user, {
            field: 'courseGroupIds',
            previous,
            next: groupIds,
            unrestricted,
        });
        const parsedExam = parseCourseExamForm({
            contestId: courseExamContestId,
            gate: courseExamGate,
            percent: courseExamPercent,
            chapterId: courseExamChapterId,
        });
        const courseExam = parsedExam
            ? await resolveCourseExamForSave({
                  domainId: authoritativeDomainId,
                  courseId: tid || null,
                  dag,
                  binding: parsedExam,
                  courseGroupIds: groupIds,
                  actor: this.user,
                  previousContestId: this.tdoc?.courseExam?.contestId ?? null,
              })
            : null;
        if (tid && !parsedExam && this.tdoc?.courseExam) {
            const collect = loadCollectCourseQuery();
            if (typeof collect?.existsRequiringCourseExam === 'function' && (await collect.existsRequiringCourseExam(authoritativeDomainId, tid))) {
                throw new ValidationError('courseExam', null, localizedErrorText`仍有收集要求先完成结业考试，不能解除绑定`);
            }
        }
        try {
            if (!tid) {
                tid = await training.add(authoritativeDomainId, title, content, this.user._id, dag, description, 0, {
                    kind: 'course',
                    courseGroupIds: groupIds,
                    term,
                    courseHidden: Boolean(courseHidden),
                    ...(selectedMindmapId ? { mindmapId: selectedMindmapId } : {}),
                    ...(courseVideoDueAt ? { courseVideoDueAt } : {}),
                    ...(courseExam ? { courseExam } : {}),
                });
                await oplog.log(this, 'course.create', {
                    tid,
                    title,
                    mindmapId: selectedMindmapHex,
                });
            } else {
                await training.edit(
                    authoritativeDomainId,
                    tid,
                    {
                        title,
                        content,
                        dag,
                        description,
                        term,
                        courseGroupIds: groupIds,
                        courseHidden: Boolean(courseHidden),
                        ...(selectedMindmapId ? { mindmapId: selectedMindmapId } : {}),
                        ...(courseVideoDueAt ? { courseVideoDueAt } : {}),
                        ...(courseExam ? { courseExam } : {}),
                    },
                    {
                        knowledgeCourseNodeId: 1,
                        ...(selectedMindmapId ? {} : { mindmapId: 1 }),
                        ...(courseVideoDueAt ? {} : { courseVideoDueAt: 1 }),
                        ...(courseExam ? {} : { courseExam: 1 }),
                    },
                );
                const removedFiles = removedChapterFilePaths(authoritativeDomainId, String(tid), previousDag, dag);
                if (removedFiles.length) await storage.del(removedFiles, this.user._id);
                await oplog.log(this, 'course.edit', {
                    tid,
                    title,
                    previousMindmapId: previousBoundMindmapId,
                    mindmapId: selectedMindmapHex,
                });
            }
        } catch (error) {
            if (isCourseExamDuplicateKey(error)) {
                throw new ValidationError('courseExamContestId', null, localizedErrorText`这场考试已绑定其它课程`);
            }
            throw error;
        }
        logger.info(
            'Course saved domain=%s tid=%s actor=%d mindmapId=%s bound=%s courseExam=%s result=success',
            authoritativeDomainId,
            tid,
            this.user._id,
            selectedMindmapHex || 'none',
            selectedMindmapHex ? 'true' : 'false',
            courseExam ? courseExam.contestId.toHexString() : 'none',
        );
        this.response.body = { tid };
        this.response.redirect = this.url('course_detail', { tid });
    }

    private async requireManagedCourseForMindmapOp(tid: ObjectId): Promise<{ domainId: string; course: TrainingDoc }> {
        if (!this.tdoc?.docId?.equals(tid)) throw new ValidationError('tid', null, localizedErrorText`请先保存课程，再管理知识导图`);
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const course = await training.get(domainId, tid);
        if (!course?.docId?.equals(tid) || !isCourseKind(course.kind)) throw new TrainingNotFoundError(domainId, tid);
        if (!canManageCourse(this.user, course, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(domainId, this.user._id, course);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
        return { domainId, course };
    }

    @param('tid', Types.ObjectId)
    @param('mindmapId', Types.String, true)
    @param('expectedMindmapId', Types.String, true)
    async postBindMindmap(_domainId: string, tid: ObjectId, mindmapId = '', expectedMindmapId?: string) {
        const { domainId, course } = await this.requireManagedCourseForMindmapOp(tid);
        const currentBoundHex = storedMindmapId(course.mindmapId);
        const expectedOid =
            expectedMindmapId !== undefined
                ? expectedMindmapId.trim()
                    ? (() => {
                          const normalized = expectedMindmapId.trim().toLowerCase();
                          if (!MINDMAP_ID_RE.test(normalized)) {
                              throw new ValidationError('expectedMindmapId', null, localizedErrorText`导图编号无效`);
                          }
                          return new ObjectId(normalized);
                      })()
                    : null
                : currentBoundHex
                  ? new ObjectId(currentBoundHex)
                  : null;
        const nextOid = await resolveBindableMindmapId(domainId, tid, this.user, String(mindmapId || ''), currentBoundHex);
        const nextHex = nextOid ? nextOid.toHexString() : null;
        const changedAway = Boolean(currentBoundHex && currentBoundHex !== nextHex);
        const nextDag = changedAway ? stripCourseMindmapChapterSources(course.dag || []) : undefined;
        const ok = await training.casCourseMindmap(domainId, tid, expectedOid, nextOid, nextDag ? { dag: nextDag } : undefined);
        if (!ok) {
            throw new ValidationError('mindmapId', null, localizedErrorText`课程导图绑定已变更，请刷新后重试`);
        }
        const saved = await training.get(domainId, tid);
        const mindmapWorkspace = await buildCourseMindmapWorkspace(domainId, this.user, saved);
        await oplog.log(this, nextOid ? 'course.mindmap.bind' : 'course.mindmap.unbind', {
            tid,
            previousMindmapId: currentBoundHex,
            mindmapId: nextHex,
            strippedChapterSources: changedAway,
        });
        this.response.body = {
            ok: true,
            mindmapId: nextHex,
            strippedChapterSources: changedAway,
            chapters: courseChapterEditorPayload(saved),
            mindmapWorkspace,
        };
    }

    @param('tid', Types.ObjectId)
    @param('expectedMindmapId', Types.String, true)
    async postUnbindMindmap(_domainId: string, tid: ObjectId, expectedMindmapId?: string) {
        await this.postBindMindmap(_domainId, tid, '', expectedMindmapId);
    }

    @param('tid', Types.ObjectId)
    @param('title', Types.String, true)
    @param('description', Types.String, true)
    @param('layoutDirection', Types.String, true)
    async postCreateTeacherMindmap(
        _domainId: string,
        tid: ObjectId,
        title = '',
        description = '',
        layoutDirection = 'RIGHT',
    ) {
        const { domainId, course } = await this.requireManagedCourseForMindmapOp(tid);
        const service = courseMindmapService();
        const effectiveTitle = title.trim() || `${course.title || '课程'} 导图`;
        const { map } = await service.createTeacherMindmap({
            domainId,
            actor: this.user,
            title: effectiveTitle,
            ...(description.trim() ? { description } : {}),
            layoutDirection,
            courseId: tid,
        });
        const saved = await training.get(domainId, tid);
        const mindmapWorkspace = await buildCourseMindmapWorkspace(domainId, this.user, saved);
        await oplog.log(this, 'course.mindmap.create_teacher', {
            tid,
            mindmapId: map._id.toHexString(),
        });
        this.response.body = {
            ok: true,
            mindmapId: map._id.toHexString(),
            chapters: courseChapterEditorPayload(saved),
            mindmapWorkspace,
        };
    }

    @param('tid', Types.ObjectId)
    @param('publicMapId', Types.String, true)
    @param('title', Types.String, true)
    @param('description', Types.String, true)
    async postForkPublicMindmap(
        _domainId: string,
        tid: ObjectId,
        publicMapId = '',
        title = '',
        description = '',
    ) {
        const { domainId, course } = await this.requireManagedCourseForMindmapOp(tid);
        const service = courseMindmapService();
        const targetId = publicMapId.trim() || storedMindmapId(course.mindmapId) || '';
        if (!targetId || !MINDMAP_ID_RE.test(targetId.toLowerCase())) {
            throw new ValidationError('publicMapId', null, localizedErrorText`当前课程未绑定公共知识导图`);
        }
        const targetMap = await service.getPublicMindmap(targetId);
        if (!targetMap) {
            throw new ValidationError('publicMapId', null, localizedErrorText`只能基于已发布的公共知识导图派生`);
        }
        const result = await service.forkPublicMindmapForTeacher({
            domainId,
            actor: this.user,
            publicMapId: targetMap._id,
            ...(title.trim() ? { title } : {}),
            ...(description.trim() ? { description } : {}),
            courseId: tid,
        });
        const saved = await training.get(domainId, tid);
        const mindmapWorkspace = await buildCourseMindmapWorkspace(domainId, this.user, saved);
        await oplog.log(this, 'course.mindmap.fork_public', {
            tid,
            sourcePublicMapId: targetMap._id.toHexString(),
            mindmapId: result.map._id.toHexString(),
            remappedChapters: result.remappedChapters,
        });
        this.response.body = {
            ok: true,
            mindmapId: result.map._id.toHexString(),
            nodeIdMap: result.nodeIdMap,
            remappedChapters: result.remappedChapters,
            truncatedNodeIds: result.truncatedNodeIds,
            chapters: courseChapterEditorPayload(saved),
            mindmapWorkspace,
        };
    }

    @param('tid', Types.ObjectId)
    @param('sourceMapId', Types.String, true)
    @param('title', Types.String, true)
    @param('description', Types.String, true)
    @param('bindToCourse', Types.Boolean, true)
    async postCloneTeacherMindmap(
        _domainId: string,
        tid: ObjectId,
        sourceMapId = '',
        title = '',
        description = '',
        bindToCourse = false,
    ) {
        const { domainId, course } = await this.requireManagedCourseForMindmapOp(tid);
        const service = courseMindmapService();
        const targetId = sourceMapId.trim() || storedMindmapId(course.mindmapId) || '';
        if (!targetId || !MINDMAP_ID_RE.test(targetId.toLowerCase())) {
            throw new ValidationError('sourceMapId', null, localizedErrorText`当前课程未绑定教师导图`);
        }
        const targetMap = await service.getMindmapById(targetId);
        if (!targetMap || targetMap.kind !== 'teacher' || targetMap.domainId !== domainId) {
            throw new ValidationError('sourceMapId', null, localizedErrorText`只能克隆本域的教师导图`);
        }
        const shouldBind = Boolean(bindToCourse);
        const result = await service.cloneTeacherMindmap({
            domainId,
            actor: this.user,
            sourceMapId: targetMap._id,
            ...(title.trim() ? { title } : {}),
            ...(description.trim() ? { description } : {}),
            ...(shouldBind ? { courseId: tid } : {}),
        });
        const saved = await training.get(domainId, tid);
        const mindmapWorkspace = await buildCourseMindmapWorkspace(domainId, this.user, saved);
        await oplog.log(this, 'course.mindmap.clone_teacher', {
            tid,
            sourceMapId: targetMap._id.toHexString(),
            mindmapId: result.map._id.toHexString(),
            boundToCourse: shouldBind,
            remappedChapters: result.remappedChapters,
        });
        this.response.body = {
            ok: true,
            mindmapId: result.map._id.toHexString(),
            boundToCourse: shouldBind,
            nodeIdMap: result.nodeIdMap,
            remappedChapters: result.remappedChapters,
            skippedProblemCount: result.skippedProblemCount,
            ...(shouldBind ? { chapters: courseChapterEditorPayload(saved) } : {}),
            mindmapWorkspace,
        };
    }

    @param('tid', Types.ObjectId)
    @param('mindmapCopyMode', Types.String, true)
    async postCopy(_domainId: string, tid: ObjectId, rawMindmapCopyMode = '') {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (!canCreateCourse(this.user)) this.checkPerm(PERM.PERM_CREATE_COURSE);
        if (!this.tdoc?.docId?.equals(tid) || !isCourseKind(this.tdoc.kind)) {
            throw new TrainingNotFoundError(authoritativeDomainId, tid);
        }
        const title = copiedCourseTitle(this.tdoc.title || '');
        if (!title) throw new ValidationError('title', null, localizedErrorText`课程名称无效`);
        const requestedMode = parseCourseMindmapCopyMode(rawMindmapCopyMode);
        const dag = await parseChaptersJson(authoritativeDomainId, JSON.stringify(courseChapterEditorPayload(this.tdoc)), this.tdoc.dag || []);
        const { dag: videoCopiedDag, copies } = rewriteCourseVideosForCopy(dag.map((node) => {
            if (!node.files?.length) return node;
            const next = { ...node };
            delete next.files;
            return next;
        }));
        const pids = training.getPids(videoCopiedDag);
        await assertProblemBankSelection(authoritativeDomainId, pids, this.user, training.getPids(this.tdoc.dag || []));
        const groupIds = storedCourseGroupIds(this.tdoc.courseGroupIds);
        const unrestricted = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.hasPerm(PERM.PERM_EDIT_COURSE);
        await assertGroupsAttachable(authoritativeDomainId, this.user, {
            field: 'courseGroupIds',
            previous: [],
            next: groupIds,
            unrestricted,
        });

        const sourceMapIdHex = storedMindmapId(this.tdoc.mindmapId);
        let effectiveMode: CourseMindmapCopyMode = 'none';
        let copiedMindmapId: ObjectId | undefined;
        let copiedDag: TrainingNode[] = videoCopiedDag;
        let clonedMapForRollback: CourseMindmapDocRecord | null = null;

        if (!sourceMapIdHex) {
            if (requestedMode && requestedMode !== 'none') {
                throw new ValidationError('mindmapCopyMode', null, localizedErrorText`原课程未绑定导图，不能复制导图绑定`);
            }
            effectiveMode = 'none';
            copiedDag = stripCourseMindmapChapterSources(videoCopiedDag);
        } else {
            const service = courseMindmapService();
            const sourceMap = await service.getMindmapById(sourceMapIdHex);
            if (!sourceMap) {
                throw new ValidationError('mindmapId', null, localizedErrorText`原课程绑定的导图不存在`);
            }
            if (sourceMap.kind === 'public') {
                const canKeep = service.canBindMindmapToCourse(this.user, sourceMap, authoritativeDomainId);
                effectiveMode = requestedMode ?? (canKeep ? 'keep_public' : 'none');
                if (effectiveMode !== 'keep_public' && effectiveMode !== 'none') {
                    throw new ValidationError('mindmapCopyMode', null, localizedErrorText`公共导图仅支持保持绑定或剥离绑定`);
                }
                if (effectiveMode === 'keep_public') {
                    if (!canKeep) {
                        throw new ValidationError('mindmapCopyMode', null, localizedErrorText`当前无权继续绑定该公共导图`);
                    }
                    copiedMindmapId = sourceMap._id;
                } else {
                    copiedDag = stripCourseMindmapChapterSources(videoCopiedDag);
                }
            } else {
                const isOwnTeacherMap = sourceMap.domainId === authoritativeDomainId && sourceMap.ownerUid === this.user._id;
                if (isOwnTeacherMap) {
                    effectiveMode = requestedMode ?? 'reuse_own';
                    if (effectiveMode !== 'reuse_own' && effectiveMode !== 'clone_own' && effectiveMode !== 'none') {
                        throw new ValidationError('mindmapCopyMode', null, localizedErrorText`本人教师导图仅支持复用、克隆副本或不绑定`);
                    }
                    if (effectiveMode === 'reuse_own') {
                        copiedMindmapId = sourceMap._id;
                    } else if (effectiveMode === 'clone_own') {
                        const cloned = await service.cloneTeacherMindmap({
                            domainId: authoritativeDomainId,
                            actor: this.user,
                            sourceMapId: sourceMap._id,
                            title: `${sourceMap.title} (副本)`,
                        });
                        clonedMapForRollback = cloned.map;
                        copiedMindmapId = cloned.map._id;
                        const oidMap = new Map<string, ObjectId>(
                            Object.entries(cloned.nodeIdMap).map(([oldHex, newHex]) => [oldHex, new ObjectId(newHex)]),
                        );
                        copiedDag = service.remapCourseDagMindmapNodeIds(videoCopiedDag, oidMap, { stripUnmapped: true }).dag;
                    } else {
                        copiedDag = stripCourseMindmapChapterSources(videoCopiedDag);
                    }
                } else {
                    // Cross-teacher copy: NEVER reuse or retain dangling links to another teacher's private mindmap!
                    if (requestedMode && requestedMode !== 'none') {
                        throw new ValidationError('mindmapCopyMode', null, localizedErrorText`跨教师复制不能沿用他人私有导图`);
                    }
                    effectiveMode = 'none';
                    copiedMindmapId = undefined;
                    copiedDag = stripCourseMindmapChapterSources(videoCopiedDag);
                }
            }
        }

        let newTid: ObjectId | null = null;
        const copiedPaths: string[] = [];
        try {
            newTid = await training.add(
                authoritativeDomainId,
                title,
                this.tdoc.content || '',
                this.user._id,
                copiedDag,
                this.tdoc.description || '',
                0,
                {
                    kind: 'course',
                    courseGroupIds: groupIds,
                    term: this.tdoc.term || '',
                    courseHidden: isCourseHidden(this.tdoc),
                    ...(copiedMindmapId ? { mindmapId: copiedMindmapId } : {}),
                    ...(this.tdoc.courseVideoDueAt ? { courseVideoDueAt: this.tdoc.courseVideoDueAt } : {}),
                    // Do not spread tdoc.courseExam: copied courses must start unbound.
                },
            );
            for (const { from, to } of copies) {
                const src = courseVideoStoragePath(authoritativeDomainId, String(tid), from.id, from.contentRevision, from.ext);
                const dst = courseVideoStoragePath(authoritativeDomainId, String(newTid), to.id, to.contentRevision, to.ext);
                await storage.copy(src, dst);
                copiedPaths.push(dst);
            }
        } catch (error) {
            logger.error(
                'Course copy failed domain=%s from=%s to=%s videos=%d copied=%d mindmapCopyMode=%s error=%o',
                authoritativeDomainId,
                tid,
                newTid,
                copies.length,
                copiedPaths.length,
                effectiveMode,
                error,
            );
            if (copiedPaths.length) await storage.del(copiedPaths, this.user._id);
            if (newTid) await training.del(authoritativeDomainId, newTid);
            if (clonedMapForRollback) {
                try {
                    await courseMindmapService().deleteTeacherMindmap({
                        domainId: authoritativeDomainId,
                        actor: this.user,
                        mapId: clonedMapForRollback._id,
                        expectedUpdatedAt: clonedMapForRollback.updatedAt,
                    });
                } catch (cleanupError) {
                    logger.error(
                        'Course copy cloned mindmap rollback failed domain=%s map=%s error=%o',
                        authoritativeDomainId,
                        clonedMapForRollback._id.toHexString(),
                        cleanupError,
                    );
                }
            }
            throw error;
        }
        const filesSkipped = (this.tdoc.files || []).length + chapterFileCount(this.tdoc.dag);
        await oplog.log(this, 'course.copy', {
            from: tid,
            to: newTid,
            title,
            filesSkipped,
            videosCopied: copies.length,
            mindmapCopyMode: effectiveMode,
            mindmapId: copiedMindmapId ? copiedMindmapId.toHexString() : null,
        });
        logger.info(
            'Course copied domain=%s from=%s to=%s actor=%d filesSkipped=%d videosCopied=%d mindmapCopyMode=%s mindmapId=%s result=success',
            authoritativeDomainId,
            tid,
            newTid,
            this.user._id,
            filesSkipped,
            copies.length,
            effectiveMode,
            copiedMindmapId ? copiedMindmapId.toHexString() : 'none',
        );
        this.response.body = { tid: newTid, mindmapCopyMode: effectiveMode, mindmapId: copiedMindmapId ? copiedMindmapId.toHexString() : null };
        this.response.redirect = this.url('course_edit', { tid: newTid });
    }

    @param('tid', Types.ObjectId)
    async postDelete(_domainId: string, tid: ObjectId) {
        const domainId = String(this.domain?._id);
        const tdoc = await training.get(domainId, tid);
        if (!isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, tid);
        if (!canManageCourse(this.user, tdoc, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(domainId, this.user._id, tdoc);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
        const collect = loadCollectCourseQuery();
        if (typeof collect?.existsByCourse === 'function' && (await collect.existsByCourse(domainId, tid))) {
            throw new ValidationError('tid', null, localizedErrorText`课程仍有文件收集，不能删除`);
        }
        const stored = await storage.list(courseFilePrefix(domainId, tid));
        await Promise.all([
            training.del(domainId, tid),
            storage.del(
                stored.map((file) => file.path),
                this.user._id,
            ),
            deleteCourseVideoProgress(domainId, tid),
            deleteCoursePortrait(domainId, tid),
        ]);
        await oplog.log(this, 'course.delete', { tid });
        this.response.redirect = this.url('course_main');
    }

    @param('tid', Types.ObjectId)
    @param('expectedOwner', Types.Int)
    @param('owner', Types.Int)
    @param('maintainer', Types.NumericArray, true)
    async postAssign(_domainId: string, tid: ObjectId, expectedOwner: number, owner: number, maintainer: number[] = []) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (!canAssignCourse(this.user)) throw new PermissionError(PERM.PERM_EDIT_COURSE);
        const requested = [...new Set([owner, ...maintainer])];
        const udict = await user.getList(authoritativeDomainId, requested);
        for (const uid of requested) {
            if (!Number.isSafeInteger(uid) || uid < 1 || Number(udict[uid]?._id) !== uid) {
                logger.warn(
                    'Course assign rejected missing user domain=%s tid=%s actor=%d uid=%s stage=assign result=user-missing',
                    authoritativeDomainId,
                    tid,
                    this.user._id,
                    uid,
                );
                throw new ValidationError('owner', null, localizedErrorText`课程分配对象不存在`);
            }
            if (isVirtualUserDoc(udict[uid])) {
                logger.warn(
                    'Course assign rejected virtual account domain=%s tid=%s actor=%d uid=%s stage=assign result=virtual-account',
                    authoritativeDomainId,
                    tid,
                    this.user._id,
                    uid,
                );
                throw new ValidationError(
                    uid === owner ? 'owner' : 'maintainer',
                    null,
                    localizedErrorText`不能将虚拟账号设为课程负责人或协作教师`,
                );
            }
        }
        const updated = await training.assignCourseOwnership(authoritativeDomainId, tid, { expectedOwner, owner, maintainer });
        await oplog.log(this, 'course.assign', {
            tid,
            expectedOwner,
            owner: updated.owner,
            maintainer: updated.maintainer || [],
        });
        this.response.body = {
            ok: true,
            expectedOwner: updated.owner,
            owner: serializeCourseAssignUser(udict[updated.owner]),
            maintainers: (updated.maintainer || []).map((uid) => serializeCourseAssignUser(udict[uid])),
        };
    }

    @param('tid', Types.ObjectId)
    async postGenerateChapters(_domainId: string, tid: ObjectId) {
        if (!this.tdoc?.docId?.equals(tid)) throw new ValidationError('tid', null, localizedErrorText`请先保存课程，再生成章节`);
        const domainId = String(this.domain?._id);
        const fresh = await training.get(domainId, tid);
        if (!fresh?.docId?.equals(tid) || !isCourseKind(fresh.kind)) throw new TrainingNotFoundError(domainId, tid);
        if (!canManageCourse(this.user, fresh, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(domainId, this.user._id, fresh);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
        const mapIdHex = storedMindmapId(fresh.mindmapId);
        if (!mapIdHex) throw new ValidationError('mindmapId', null, localizedErrorText`请先绑定知识导图，再生成章节`);
        const service = courseMindmapService();
        const boundMap = await service.getMindmapById(mapIdHex);
        if (!boundMap || !service.canGenerateCourseChaptersFromMindmap(this.user, boundMap, domainId, { isCourseManager: true })) {
            throw new ValidationError('mindmapId', null, localizedErrorText`当前绑定的知识导图不可用于生成章节`);
        }
        const source = await service.getMindmapSourceForCourse({
            domainId,
            mapId: mapIdHex,
            actor: this.user,
            allowBoundCourseRead: true,
        });
        if (!source) throw new ValidationError('mindmapId', null, localizedErrorText`绑定的导图不存在`);
        const protectedChapterIds = new Set<number>();
        if (fresh.courseExam?.gate === 'chapter' && Number.isSafeInteger(fresh.courseExam.chapterId)) {
            protectedChapterIds.add(fresh.courseExam.chapterId);
        }
        const collect = loadCollectCourseQuery();
        const directCollect =
            typeof collect?.listReferencedChapterIdsByCourse === 'function' ? collect : loadDirectCollectCourseQuery();
        if (typeof directCollect?.listReferencedChapterIdsByCourse === 'function') {
            const referenced = await directCollect.listReferencedChapterIdsByCourse(domainId, tid);
            if (!Array.isArray(referenced)) throw new TypeError('listReferencedChapterIdsByCourse must return an array');
            for (const chapterId of referenced) {
                if (typeof chapterId === 'number' && Number.isSafeInteger(chapterId)) {
                    protectedChapterIds.add(chapterId);
                }
            }
        } else {
            const listByCourse = collect?.listByCourse;
            if (typeof listByCourse !== 'function') {
                logger.error('Course chapter generate cannot read collect references domain=%s tid=%s', domainId, tid);
                throw new TypeError(`collect course query is unavailable domain=${domainId} tid=${tid}`);
            }
            const listed = await listByCourse(domainId, tid, { includeDraft: true, viewer: this.user });
            if (!Array.isArray(listed)) throw new TypeError('listByCourse must return an array');
            for (const [index, item] of listed.entries()) {
                const view = asCourseCollectRequestView(item, index);
                if (view.chapterId !== null) protectedChapterIds.add(view.chapterId);
            }
        }
        let result;
        try {
            result = applyMindmapToChapters({
                dag: fresh.dag || [],
                nodes: mindmapChapterSources(source.title, source),
                rootNodeId: source.rootNodeId,
                protectedChapterIds,
            });
        } catch (error) {
            if (error instanceof CourseChapterGenerateError) throw chapterGenerateError(error);
            throw error;
        }
        await training.edit(domainId, tid, { dag: result.dag });
        const saved = await training.get(domainId, tid);
        const wrote = (saved?.dag || []).map((chapter) => chapter._id).join(',');
        const expected = result.dag.map((chapter) => chapter._id).join(',');
        if (!saved || wrote !== expected) {
            throw new TypeError(`course chapter generate write mismatch domain=${domainId} tid=${tid} wrote=${wrote} expected=${expected}`);
        }
        await oplog.log(this, 'course.chapters.generate', {
            tid,
            mindmapId: mapIdHex,
            createdChapters: result.createdChapters,
            createdSections: result.createdSections,
            removedChapters: result.removedChapters,
            removedSections: result.removedSections,
            keptNotices: result.notices.length,
        });
        logger.info(
            'Course chapters generated domain=%s tid=%s actor=%d mindmapId=%s createdChapters=%d createdSections=%d removedChapters=%d removedSections=%d notices=%d result=success',
            domainId,
            tid,
            this.user._id,
            mapIdHex,
            result.createdChapters,
            result.createdSections,
            result.removedChapters,
            result.removedSections,
            result.notices.length,
        );
        this.response.body = {
            ok: true,
            createdChapters: result.createdChapters,
            createdSections: result.createdSections,
            removedChapters: result.removedChapters,
            removedSections: result.removedSections,
            notices: result.notices,
            chapters: courseChapterEditorPayload(saved),
        };
    }

    @param('tid', Types.ObjectId)
    @param('problemSetId', Types.ObjectId)
    @param('chapter', Types.PositiveInt)
    @param('stageIds', Types.NumericArray, true)
    async postAttachProblemSet(_domainId: string, tid: ObjectId, problemSetId: ObjectId, chapter: number, stageIds?: number[]) {
        if (!this.tdoc?.docId?.equals(tid)) throw new ValidationError('tid', null, localizedErrorText`请先保存课程，再挂题目集`);
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        const course = await training.get(authoritativeDomainId, tid);
        if (!course?.docId?.equals(tid) || !isCourseKind(course.kind)) throw new TrainingNotFoundError(authoritativeDomainId, tid);
        if (!canManageCourse(this.user, course, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(authoritativeDomainId, this.user._id, course);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
        const node = (course.dag || []).find((item) => Number(item._id) === chapter);
        if (!node) throw new ValidationError('chapter', null, localizedErrorText`这一章不存在。`);
        if (node.problemSetId) {
            throw new ValidationError('chapter', null, localizedErrorText`这一章已经引用了题集，先在课程里移除它`);
        }
        let setDoc: TrainingDoc;
        try {
            setDoc = await training.get(authoritativeDomainId, problemSetId);
        } catch (error) {
            if (error instanceof TrainingNotFoundError) throw new PermissionError(PERM.PERM_EDIT_TRAINING);
            throw error;
        }
        if (!isProblemSetKind(setDoc.kind) || !canManageProblemSet(this.user, setDoc)) {
            throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        }
        const requestedStageIds = stageIds?.length ? Array.from(new Set(stageIds.map((id) => Number(id)))) : [];
        if (requestedStageIds.length) {
            assertChapterProblemSetStagesValid(authoritativeDomainId, chapter, problemSetId, setDoc.dag || [], requestedStageIds);
        }
        const dag = (course.dag || []).map((item) => {
            if (Number(item._id) !== chapter) return item;
            const next: TrainingNode = { ...item, problemSetId };
            if (requestedStageIds.length) next.stageIds = requestedStageIds;
            else delete next.stageIds;
            return next;
        });
        await training.edit(authoritativeDomainId, tid, { dag });
        logger.info(
            'Course problem set attached domain=%s tid=%s actor=%d chapter=%d problemSet=%s stageCount=%d result=success',
            authoritativeDomainId,
            tid,
            this.user._id,
            chapter,
            problemSetId,
            requestedStageIds.length,
        );
        if (this.request.json) this.response.body = { ok: true };
        else this.back();
    }
}

class CourseFilesHandler extends Handler {
    tdoc: TrainingDoc;
    domainId: string;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        this.domainId = String(this.domain?._id);
        this.tdoc = await training.get(this.domainId, tid);
        if (!isCourseKind(this.tdoc.kind)) throw new NotFoundError(localizedErrorText`course`);
        if (!canManageCourse(this.user, this.tdoc, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(this.domainId, this.user._id, this.tdoc);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
    }

    async get() {
        this.response.body = { files: sortFiles(this.tdoc.files || []) };
    }

    @param('tid', Types.ObjectId)
    @post('filename', Types.Filename)
    async postUploadFile(_domainId: string, tid: ObjectId, filename: string) {
        const file = this.request.files?.file;
        if (!file) throw new ValidationError('file');
        const limits = {
            count: system.get('limit.contest_files'),
            size: system.get('limit.contest_files_size'),
        };
        const target = `${courseFilePrefix(this.domainId, tid)}${filename}`;
        const payload = await withCourseVideoMutationBoundary(this.domainId, tid, async () => {
            const initialTdoc = await loadCourse(this.domainId, tid);
            await assertCanManage(this, this.domainId, initialTdoc);
            const initialFiles = initialTdoc.files || [];
            const initialPrevious = initialFiles.find((item) => item.name === filename);
            const replacingExisting = Boolean(initialPrevious);
            assertCourseFileRoom(initialFiles, initialTdoc.dag, {
                size: file.size,
                replacing: replacingExisting,
                replacedSize: initialPrevious?.size || 0,
            }, limits);
            let uploaded = false;
            let filePayload!: Record<string, unknown> & { _id: string; name: string; size: number };
            try {
                await storage.put(target, file.filepath, this.user._id);
                uploaded = true;
                const meta = await storage.getMeta(target);
                if (!meta) throw new FileUploadError();
                filePayload = { _id: filename, name: filename, ...pick(meta, ['size', 'lastModified', 'etag']) } as Record<string, unknown> & {
                    _id: string;
                    name: string;
                    size: number;
                };
                await updateCourseFieldWithoutUpsertLocked(this, this.domainId, tid, 'files', (latestTdoc) => {
                    const current = latestTdoc.files || [];
                    const previous = current.find((item) => item.name === filename);
                    assertCourseFileRoom(current, latestTdoc.dag, {
                        size: file.size,
                        replacing: Boolean(previous),
                        replacedSize: previous?.size || 0,
                    }, limits);
                    return {
                        value: current.filter((item) => item.name !== filename).concat(filePayload as any),
                        result: undefined,
                    };
                });
            } catch (error) {
                // Only remove newly created targets; failed replacements must preserve the previous committed object.
                if (uploaded && !replacingExisting) {
                    try {
                        await storage.del([target], this.user._id);
                    } catch (cleanupError) {
                        logger.warn(
                            'Failed to clean up course file after failed upload domain=%s tid=%s target=%s err=%s',
                            this.domainId,
                            tid,
                            target,
                            (cleanupError as Error)?.message || String(cleanupError),
                        );
                    }
                }
                throw error;
            }
            return filePayload;
        });
        await oplog.log(this, 'course.file.upload', { tid, filename, size: payload.size });
        this.response.body = { file: payload };
    }

    @param('tid', Types.ObjectId)
    @post('files', Types.ArrayOf(Types.Filename))
    async postDeleteFiles(_domainId: string, tid: ObjectId, files: string[]) {
        await withCourseVideoMutationBoundary(this.domainId, tid, async () => {
            await updateCourseFieldWithoutUpsertLocked(this, this.domainId, tid, 'files', (latestTdoc) => {
                for (const filename of files) listedCourseFile(latestTdoc, filename);
                return {
                    value: (latestTdoc.files || []).filter((item) => !files.includes(item.name)),
                    result: undefined,
                };
            });
            await storage.del(
                files.map((filename) => `${courseFilePrefix(this.domainId, tid)}${filename}`),
                this.user._id,
            );
        });
        await oplog.log(this, 'course.file.delete', { tid, files });
        this.response.body = { deleted: files };
    }
}

class CourseFileDownloadHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean, true)
    @param('preview', Types.Boolean, true)
    async get(_domainId: string, tid: ObjectId, filename: string, noDisposition = false, preview = false) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = String(this.domain?._id);
        const tdoc = await training.get(domainId, tid);
        if (!isCourseKind(tdoc.kind)) throw new NotFoundError(localizedErrorText`course`);
        const canManage = canManageCourse(this.user, tdoc, PERM.PERM_EDIT_COURSE);
        if (!canManage) {
            if (isCourseHidden(tdoc)) throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
            await assertCourseAccessible(domainId, this.user._id, tdoc);
        }
        const file = listedCourseFile(tdoc, filename);
        const target = `${courseFilePrefix(domainId, tid)}${filename}`;
        await oplog.log(this, preview ? 'course.file.preview' : 'course.file.download', { tid, filename, size: file.size || 0 });
        if (preview) {
            if (!isPptxFilename(filename)) throw new ValidationError('filename', null, localizedErrorText`这种文件只能下载。`);
            await sendInlineFile(this, target, filename);
            return;
        }
        this.response.addHeader('Cache-Control', 'private');
        this.response.redirect = await storage.signDownloadLink(target, noDisposition ? undefined : filename, false, 'user');
    }
}

class CourseMindmapEditHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        this.tdoc = await training.get(domainId, tid);
        if (!isCourseKind(this.tdoc.kind)) throw new TrainingNotFoundError(domainId, tid);
        if (!canManageCourse(this.user, this.tdoc, PERM.PERM_EDIT_COURSE)) {
            await assertCourseAccessible(domainId, this.user._id, this.tdoc);
            throw new PermissionError(PERM.PERM_EDIT_COURSE);
        }
    }

    async get() {
        const domainId = String(this.domain?._id);
        const tdoc = this.tdoc;
        if (!tdoc?.docId || !isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, tdoc?.docId);
        // Legacy `/mindmap/:nodeId/edit` is retired (410); always open the course workbench mindmap tab.
        this.response.redirect = this.url('course_edit', { tid: tdoc.docId, query: { tab: 'mindmap' } });
    }
}

export async function apply(ctx) {
    ctx.Route('course_main', '/course', CourseMainHandler);
    ctx.Route('course_create', '/course/create', CourseEditHandler);
    ctx.Route('course_exam_options', '/course/exam-options', CourseExamOptionsHandler);
    ctx.Route('course_detail', '/course/:tid', CourseDetailHandler);
    ctx.Route('course_edit', '/course/:tid/edit', CourseEditHandler);
    ctx.Route('course_mindmap_edit', '/course/:tid/mindmap', CourseMindmapEditHandler);
    ctx.Route('course_files', '/course/:tid/file', CourseFilesHandler);
    ctx.Route('course_file_download', '/course/:tid/file/:filename', CourseFileDownloadHandler);
    registerCourseChapterFileRoutes(ctx);
}
