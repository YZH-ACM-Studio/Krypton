import { ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, PermissionError, TrainingNotFoundError, ValidationError } from '../error';
import type { TrainingDoc, TrainingNode, User } from '../interface';
import { assertCourseAccessible, courseAccessibleTo, courseUserGroupIds, isCourseHidden } from '../lib/course-access';
import { courseNodePids } from '../lib/course-chapter';
import { liveReferencedPids } from '../lib/course-live-ref';
import {
    combineInheritedPracticeEnforcement,
    emptyInheritedPracticeEnforcement,
    type InheritedPracticeEnforcement,
} from '../lib/practice-enforcement';
import { selectPracticeIssueTargets, type PracticeIssueSelection } from '../lib/practice-issue-targets';
import { isCourseKind, isProblemSetKind } from '../lib/training-kind';
import { PERM, PRIV, STATUS } from './builtin';
import * as document from './document';
import { problemSetAccessService } from './problem-set-access';
import {
    canonicalPracticePolicy,
    practiceIntegrityService,
    type PracticeContainerKind,
    type PracticeContextDoc,
    type PracticeContextMode,
    type PracticeIntegrityRevisionDoc,
    type PracticeScopeKind,
} from './practice-integrity';
import problem from './problem';
import * as training from './training';
import { studentDirectory } from '../service/student-directory';

const logger = new Logger('practice-integrity-access');

interface PracticeAccessHandler {
    ctx: { parallel(name: string, document: unknown, handler: unknown): Promise<unknown> };
}

export interface PracticeAccessTarget {
    containerKind: PracticeContainerKind;
    containerId: ObjectId;
    scopeKind: PracticeScopeKind;
    scopeId: number;
}

export function canPreviewPracticeIntegrity(user: User, pdoc: any, canManageContainer = false): boolean {
    if (canManageContainer || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (problem.canMaintainProblem(user, pdoc) || problem.canAuthorProblem(user, pdoc)) return true;
    return (user as User & { _permitPids?: Set<number> })._permitPids?.has(Number(pdoc?.docId)) === true;
}

export function assertPracticeContainerKind(tdoc: any, containerKind: PracticeContainerKind): void {
    const matches = containerKind === 'course' ? isCourseKind(tdoc?.kind) : isProblemSetKind(tdoc?.kind);
    if (!matches) throw new ValidationError('containerKind', null, localizedErrorText`真实性训练容器类型不匹配`);
}

export function canManagePracticeContainer(user: User, tdoc: any, containerKind: PracticeContainerKind): boolean {
    if (user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (containerKind === 'course') return user.own(tdoc) || user.hasPerm(PERM.PERM_EDIT_COURSE);
    return user.hasPerm(PERM.PERM_EDIT_TRAINING) || (user.own(tdoc) && user.hasPerm(PERM.PERM_EDIT_TRAINING_SELF));
}

export function requiredPracticeManagePermission(user: User, tdoc: any, containerKind: PracticeContainerKind) {
    if (containerKind === 'course') return PERM.PERM_EDIT_COURSE;
    return user.own(tdoc) ? PERM.PERM_EDIT_TRAINING_SELF : PERM.PERM_EDIT_TRAINING;
}

export async function assertCanManagePracticeOrHide(
    domainId: string,
    user: User,
    tdoc: any,
    containerKind: PracticeContainerKind,
) {
    if (canManagePracticeContainer(user, tdoc, containerKind)) return;
    if (containerKind === 'course') {
        await assertCourseAccessible(domainId, user._id, tdoc);
    } else {
        await problemSetAccessService.assertAccessible(domainId, user, tdoc);
    }
    throw new PermissionError(requiredPracticeManagePermission(user, tdoc, containerKind));
}

export async function loadPracticeContainer(domainId: string, containerKind: PracticeContainerKind, containerId: ObjectId) {
    const tdoc = await training.get(domainId, containerId);
    if (!tdoc || String(tdoc.docId) !== containerId.toHexString()) {
        throw new ValidationError('containerId', null, localizedErrorText`真实性训练容器不存在`);
    }
    assertPracticeContainerKind(tdoc, containerKind);
    return tdoc;
}

async function completedProblemSetNodeIds(domainId: string, uid: number, tdoc: any): Promise<Set<number>> {
    const integrity = global.Hydro?.model?.practiceIntegrity?.practiceIntegrityService;
    const completions = global.Hydro?.model?.contextualCompletion?.contextualCompletionService;
    if (typeof integrity?.getLatestPublished === 'function' && typeof completions?.getCompletedByScope === 'function') {
        const published = await integrity.getLatestPublished(domainId, 'problemSet', tdoc.docId);
        if (published) {
            const scoped = await completions.getCompletedByScope(domainId, uid, 'problemSet', tdoc.docId);
            return new Set(training.buildScopedTrainingProgress(tdoc, scoped).doneNids);
        }
    }
    const pids = training.getPids(tdoc.dag || []);
    const psdict = await problem.getListStatus(domainId, uid, pids);
    const donePids = new Set<number>();
    for (const [pid, psdoc] of Object.entries(psdict || {})) {
        if ((psdoc as { status?: number } | undefined)?.status === STATUS.STATUS_ACCEPTED) donePids.add(+pid);
    }
    const doneNids = new Set<number>();
    for (const node of tdoc.dag || []) {
        if (training.isDone(node, doneNids, donePids)) doneNids.add(node._id);
    }
    return doneNids;
}

async function assertCourseVisible(domainId: string, user: User, tdoc: any, canManage: boolean): Promise<void> {
    if (canManage) return;
    if (isCourseHidden(tdoc)) throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
    if (!(tdoc.courseGroupIds || []).length) return;
    const groups = await courseUserGroupIds(domainId, user._id);
    if (await courseAccessibleTo(domainId, user._id, tdoc, groups, false)) return;
    throw new TrainingNotFoundError(domainId, tdoc.docId);
}

export async function assertPracticeTargetAccess(input: {
    domainId: string;
    user: User;
    handler: PracticeAccessHandler;
    target: PracticeAccessTarget;
    pid: number;
    mode: PracticeContextMode;
    checkProblem?: boolean;
    setRejectionReason?: (reason: string) => void;
}) {
    const { domainId, user, handler, target, pid, mode } = input;
    const expectedScopeKind: PracticeScopeKind = target.containerKind === 'course' ? 'chapter' : 'stage';
    input.setRejectionReason?.('scope-container-mismatch');
    if (target.scopeKind !== expectedScopeKind) {
        throw new ValidationError('scopeKind', null, localizedErrorText`真实性训练范围与容器不匹配`);
    }
    input.setRejectionReason?.('container-unavailable');
    const tdoc = await loadPracticeContainer(domainId, target.containerKind, target.containerId);
    const canManage = canManagePracticeContainer(user, tdoc, target.containerKind);
    input.setRejectionReason?.('container-view-denied');
    if (!user.hasPerm(PERM.PERM_VIEW_TRAINING) && !canManage) throw new PermissionError(PERM.PERM_VIEW_TRAINING);
    if (target.containerKind === 'problemSet' && !canManage) {
        input.setRejectionReason?.('problem-set-access-denied');
        await problemSetAccessService.assertAccessible(domainId, user, tdoc);
        input.setRejectionReason?.('problem-set-stage-denied');
        await problemSetAccessService.assertStageEnterable(
            domainId,
            user,
            tdoc,
            target.scopeId,
            await completedProblemSetNodeIds(domainId, user._id, tdoc),
        );
    }
    input.setRejectionReason?.('container-extension-denied');
    if (target.containerKind === 'problemSet') await handler.ctx.parallel('training/get', tdoc, handler);
    input.setRejectionReason?.('course-group-denied');
    if (target.containerKind === 'course') await assertCourseVisible(domainId, user, tdoc, canManage);
    if (input.checkProblem !== false) {
        input.setRejectionReason?.('problem-view-denied');
        const visibleProblem = await problem.getViewableAuthorized(domainId, pid, user);
        if (!visibleProblem) throw new PermissionError(PERM.PERM_VIEW_PROBLEM);
        input.setRejectionReason?.('preview-denied');
        if (mode === 'preview' && !canPreviewPracticeIntegrity(user, visibleProblem, canManage)) {
            throw new PermissionError(requiredPracticeManagePermission(user, tdoc, target.containerKind));
        }
    } else if (mode === 'preview' && !canManage) {
        input.setRejectionReason?.('preview-denied');
        throw new PermissionError(requiredPracticeManagePermission(user, tdoc, target.containerKind));
    }
    input.setRejectionReason?.('pid-outside-scope');
    const scope = (tdoc.dag || []).find((node: any) => Number(node._id) === target.scopeId);
    if (!scope) {
        throw new ValidationError('pid', null, localizedErrorText`题目不属于请求的真实性训练范围`);
    }
    const direct = courseNodePids(scope).map(Number).includes(pid);
    if (!direct) {
        if (target.containerKind !== 'course' || !scope.problemSetId) {
            throw new ValidationError('pid', null, localizedErrorText`题目不属于请求的真实性训练范围`);
        }
        const livePids = await liveReferencedPids(domainId, scope);
        if (!livePids.map(Number).includes(pid)) {
            throw new ValidationError('pid', null, localizedErrorText`题目不属于请求的真实性训练范围`);
        }
    }
    return tdoc;
}

export interface PreparedPracticeIssue {
    primaryContainer: Awaited<ReturnType<typeof loadPracticeContainer>>;
    extra?: PracticeAccessTarget;
}

export async function preparePracticeIssue(input: {
    domainId: string;
    user: User;
    handler: PracticeAccessHandler;
    target: PracticeAccessTarget;
    pid: number;
    mode: PracticeContextMode;
    setRejectionReason?: (reason: string) => void;
}): Promise<PreparedPracticeIssue> {
    const primaryContainer = await assertPracticeTargetAccess(input);
    if (input.target.containerKind !== 'course') return { primaryContainer };
    const chapter = (primaryContainer.dag || []).find((node: { _id: number }) => Number(node._id) === input.target.scopeId) as
        | { problemSetId?: ObjectId; stageIds?: number[]; pids?: number[]; sections?: { pids?: number[] }[] }
        | undefined;
    if (!chapter?.problemSetId || courseNodePids(chapter).map(Number).includes(input.pid)) return { primaryContainer };
    input.setRejectionReason?.('problem-set-stage-denied');
    const setDoc = await loadPracticeContainer(input.domainId, 'problemSet', chapter.problemSetId);
    const allowed = Array.isArray(chapter.stageIds) ? chapter.stageIds.map(Number) : [];
    const setStage = (setDoc.dag || []).find(
        (node: { _id: number; pids?: number[] }) =>
            (!allowed.length || allowed.includes(Number(node._id))) && (node.pids || []).map(Number).includes(input.pid),
    );
    if (!setStage) throw new ValidationError('pid', null, localizedErrorText`题目不属于请求的真实性训练范围`);
    const extra: PracticeAccessTarget = {
        containerKind: 'problemSet',
        containerId: setDoc.docId,
        scopeKind: 'stage',
        scopeId: Number(setStage._id),
    };
    await assertPracticeTargetAccess({
        ...input,
        target: extra,
        checkProblem: false,
    });
    return { primaryContainer, extra };
}

type PublishedIssueSelection = PracticeIssueSelection<ObjectId, PracticeIntegrityRevisionDoc>;

export type IssuePracticeContextResult =
    | {
          controlled: false;
          prepared: PreparedPracticeIssue;
          selected: Extract<PublishedIssueSelection, { controlled: false }>;
      }
    | {
          controlled: true;
          prepared: PreparedPracticeIssue;
          selected: Extract<PublishedIssueSelection, { controlled: true }>;
          context: PracticeContextDoc;
      };

function assertPublishedIssueIdentities(
    domainId: string,
    selected: Extract<PublishedIssueSelection, { controlled: true }>,
    extra: PracticeAccessTarget | undefined,
): void {
    const expectedIdentities = [selected.identity, ...(extra && selected.targets.length > 1 ? [extra] : [])];
    selected.targets.forEach((target, index) => {
        const expected = expectedIdentities[index];
        const revision = target.revision;
        if (
            !expected ||
            revision.domainId !== domainId ||
            revision.containerKind !== expected.containerKind ||
            !revision.containerId.equals(expected.containerId) ||
            revision.state !== 'published'
        ) {
            throw new TypeError(`practice integrity published revision identity mismatch: ${revision._id}`);
        }
    });
}

export async function issuePracticeContext(input: {
    domainId: string;
    user: User;
    handler: PracticeAccessHandler;
    target: PracticeAccessTarget;
    pid: number;
    mode: PracticeContextMode;
    setRejectionReason?: (reason: string) => void;
}): Promise<IssuePracticeContextResult> {
    const prepared = await preparePracticeIssue(input);
    input.setRejectionReason?.('policy-read-failed');
    const published = await practiceIntegrityService.getLatestPublished(input.domainId, input.target.containerKind, input.target.containerId);
    const extraPublished = prepared.extra
        ? await practiceIntegrityService.getLatestPublished(input.domainId, prepared.extra.containerKind, prepared.extra.containerId)
        : null;
    const selected = selectPracticeIssueTargets<ObjectId, PracticeIntegrityRevisionDoc>({
        primary: input.target,
        extra: prepared.extra,
        primaryPublished: published,
        extraPublished,
    });
    if (selected.controlled === false) return { controlled: false, prepared, selected };
    input.setRejectionReason?.('published-revision-invalid');
    assertPublishedIssueIdentities(input.domainId, selected, prepared.extra);
    input.setRejectionReason?.('context-issue-failed');
    const context = await practiceIntegrityService.issueContext({
        domainId: input.domainId,
        uid: input.user._id,
        containerKind: selected.identity.containerKind,
        containerId: selected.identity.containerId,
        scopeKind: selected.identity.scopeKind,
        scopeId: selected.identity.scopeId,
        pid: input.pid,
        mode: input.mode,
        targets: selected.targets,
    });
    return { controlled: true, prepared, selected, context };
}

export async function practiceContainerContainsPid(
    domainId: string,
    tdoc: { dag?: unknown[] },
    containerKind: PracticeContainerKind,
    pid: number,
): Promise<boolean> {
    if (containerKind === 'problemSet') {
        return training
            .getPids((tdoc.dag || []) as TrainingNode[])
            .map(Number)
            .includes(pid);
    }
    for (const node of tdoc.dag || []) {
        const chapter = node as { pids?: number[]; sections?: { pids?: number[] }[]; problemSetId?: ObjectId; stageIds?: number[] };
        if (courseNodePids(chapter).map(Number).includes(pid)) return true;
        if (!chapter.problemSetId) continue;
        try {
            const livePids = await liveReferencedPids(domainId, chapter);
            if (livePids.map(Number).includes(pid)) return true;
        } catch (error) {
            if (error instanceof TrainingNotFoundError || error instanceof ValidationError) continue;
            throw error;
        }
    }
    return false;
}

export async function resolveInheritedPracticeEnforcement(input: {
    domainId: string;
    user: User;
    pid: number;
}): Promise<InheritedPracticeEnforcement> {
    if (!input.user.hasPriv(PRIV.PRIV_USER_PROFILE) || !Number.isSafeInteger(input.user._id) || input.user._id <= 1) {
        return emptyInheritedPracticeEnforcement();
    }
    const published = await practiceIntegrityService.listLatestPublished(input.domainId);
    const activeCandidates: Array<{
        revision: PracticeIntegrityRevisionDoc;
        enforcement: InheritedPracticeEnforcement;
    }> = [];
    for (const revision of published) {
        const policy = canonicalPracticePolicy(revision.policy);
        if (!policy.prohibitExternalCodeInjection && !policy.removeIndependentSubmitForm) continue;
        activeCandidates.push({
            revision,
            enforcement: {
                prohibitExternalCodeInjection: policy.prohibitExternalCodeInjection,
                removeIndependentSubmitForm: policy.removeIndependentSubmitForm,
            },
        });
    }
    if (!activeCandidates.length) return emptyInheritedPracticeEnforcement();

    const uniqueContainerIdMap = new Map<string, ObjectId>();
    for (const candidate of activeCandidates) {
        uniqueContainerIdMap.set(candidate.revision.containerId.toHexString(), candidate.revision.containerId);
    }
    const containerDocs = (await document.coll
        .find({
            domainId: input.domainId,
            docType: document.TYPE_TRAINING,
            docId: { $in: Array.from(uniqueContainerIdMap.values()) },
        })
        .toArray()) as TrainingDoc[];
    const containersById = new Map<string, TrainingDoc>();
    for (const doc of containerDocs) {
        if (doc?.docId) containersById.set(String(doc.docId), doc);
    }

    interface LoadedCandidate {
        revision: PracticeIntegrityRevisionDoc;
        enforcement: InheritedPracticeEnforcement;
        tdoc: TrainingDoc;
    }

    const nonManaged: LoadedCandidate[] = [];
    for (const candidate of activeCandidates) {
        const { revision } = candidate;
        const tdoc = containersById.get(revision.containerId.toHexString());
        const matchesIdentity = Boolean(tdoc && String(tdoc.docId) === revision.containerId.toHexString());
        const matchesKind = Boolean(
            tdoc && (revision.containerKind === 'course' ? isCourseKind(tdoc.kind) : isProblemSetKind(tdoc.kind)),
        );
        if (!matchesIdentity || !matchesKind || !tdoc) {
            logger.warn(
                'Inherited practice enforcement skipped missing container domain=%s container=%s/%s pid=%d stage=inherit result=skipped error=%s',
                input.domainId,
                revision.containerKind,
                revision.containerId,
                input.pid,
                !matchesIdentity ? 'container_not_found' : 'container_kind_mismatch',
            );
            continue;
        }
        if (revision.containerKind === 'course' && isCourseHidden(tdoc)) continue;
        if (canManagePracticeContainer(input.user, tdoc, revision.containerKind)) continue;
        nonManaged.push({ ...candidate, tdoc });
    }
    if (!nonManaged.length) return emptyInheritedPracticeEnforcement();

    const containing: LoadedCandidate[] = [];
    const unmatchedCoursesWithRefs: Array<{
        candidate: LoadedCandidate;
        chapters: Array<{ problemSetId: ObjectId; stageIds?: number[] }>;
    }> = [];
    const missingRefIdMap = new Map<string, ObjectId>();

    for (const candidate of nonManaged) {
        const { revision, tdoc } = candidate;
        if (revision.containerKind === 'problemSet') {
            const pids = training.getPids((tdoc.dag || []) as TrainingNode[]).map(Number);
            if (pids.includes(input.pid)) containing.push(candidate);
            continue;
        }
        let directHit = false;
        const refChapters: Array<{ problemSetId: ObjectId; stageIds?: number[] }> = [];
        for (const node of tdoc.dag || []) {
            const chapter = node as { pids?: number[]; sections?: { pids?: number[] }[]; problemSetId?: ObjectId | string; stageIds?: number[] };
            if (courseNodePids(chapter).map(Number).includes(input.pid)) {
                directHit = true;
                break;
            }
            if (chapter.problemSetId) {
                const refId = chapter.problemSetId instanceof ObjectId ? chapter.problemSetId : new ObjectId(String(chapter.problemSetId));
                refChapters.push({ problemSetId: refId, stageIds: chapter.stageIds });
            }
        }
        if (directHit) {
            containing.push(candidate);
        } else if (refChapters.length) {
            unmatchedCoursesWithRefs.push({ candidate, chapters: refChapters });
            for (const chapter of refChapters) {
                const hex = chapter.problemSetId.toHexString();
                if (!containersById.has(hex)) missingRefIdMap.set(hex, chapter.problemSetId);
            }
        }
    }

    if (unmatchedCoursesWithRefs.length) {
        const refDocsById = new Map<string, TrainingDoc>(containersById);
        if (missingRefIdMap.size) {
            const refDocs = (await document.coll
                .find({
                    domainId: input.domainId,
                    docType: document.TYPE_TRAINING,
                    docId: { $in: Array.from(missingRefIdMap.values()) },
                })
                .toArray()) as TrainingDoc[];
            for (const doc of refDocs) {
                if (doc?.docId) refDocsById.set(String(doc.docId), doc);
            }
        }
        for (const { candidate, chapters } of unmatchedCoursesWithRefs) {
            let refHit = false;
            for (const chapter of chapters) {
                const setDoc = refDocsById.get(chapter.problemSetId.toHexString());
                if (!setDoc || !isProblemSetKind(setDoc.kind)) continue;
                const stages =
                    Array.isArray(chapter.stageIds) && chapter.stageIds.length
                        ? (setDoc.dag || []).filter((stage) => chapter.stageIds!.map(Number).includes(Number(stage._id)))
                        : setDoc.dag || [];
                if (training.getPids(stages as TrainingNode[]).map(Number).includes(input.pid)) {
                    refHit = true;
                    break;
                }
            }
            if (refHit) containing.push(candidate);
        }
    }

    if (!containing.length) return emptyInheritedPracticeEnforcement();

    const groupedCourses: LoadedCandidate[] = [];
    const openCourses: LoadedCandidate[] = [];
    const problemSets: LoadedCandidate[] = [];
    for (const candidate of containing) {
        if (candidate.revision.containerKind === 'course') {
            if ((candidate.tdoc.courseGroupIds || []).length) groupedCourses.push(candidate);
            else openCourses.push(candidate);
        } else {
            problemSets.push(candidate);
        }
    }

    const matched: InheritedPracticeEnforcement[] = [];
    let prohibit = false;
    let removeSubmit = false;
    const recordMatch = (enforcement: InheritedPracticeEnforcement): boolean => {
        matched.push(enforcement);
        prohibit = prohibit || enforcement.prohibitExternalCodeInjection;
        removeSubmit = removeSubmit || enforcement.removeIndependentSubmitForm;
        return prohibit && removeSubmit;
    };
    const canContribute = (enforcement: InheritedPracticeEnforcement): boolean =>
        (!prohibit && enforcement.prohibitExternalCodeInjection) || (!removeSubmit && enforcement.removeIndependentSubmitForm);

    if (groupedCourses.length) {
        const student = await studentDirectory().findStudentByUserId(input.domainId, input.user._id);
        const studentGroups = new Set((student?.groupIds || []).map((groupId: ObjectId) => String(groupId)));
        for (const candidate of groupedCourses) {
            if (!canContribute(candidate.enforcement)) continue;
            const groups = candidate.tdoc.courseGroupIds || [];
            if (groups.some((groupId: ObjectId) => studentGroups.has(String(groupId)))) {
                if (recordMatch(candidate.enforcement)) return combineInheritedPracticeEnforcement(matched);
            }
        }
    }

    const remainingOpenCourses = openCourses.filter((candidate) => canContribute(candidate.enforcement));
    if (remainingOpenCourses.length) {
        const statusDocs = await document.collStatus
            .find(
                {
                    domainId: input.domainId,
                    docType: document.TYPE_TRAINING,
                    uid: input.user._id,
                    docId: { $in: remainingOpenCourses.map((candidate) => candidate.tdoc.docId) },
                    enroll: 1,
                },
                { projection: { docId: 1, enroll: 1 } },
            )
            .toArray();
        const enrolledIds = new Set(statusDocs.filter((row) => Number(row.enroll) === 1).map((row) => String(row.docId)));
        for (const candidate of remainingOpenCourses) {
            if (!canContribute(candidate.enforcement)) continue;
            if (enrolledIds.has(String(candidate.tdoc.docId))) {
                if (recordMatch(candidate.enforcement)) return combineInheritedPracticeEnforcement(matched);
            }
        }
    }

    const remainingProblemSets = problemSets.filter((candidate) => canContribute(candidate.enforcement));
    if (remainingProblemSets.length) {
        const enrollments = new Map(remainingProblemSets.map((candidate) => [String(candidate.tdoc.docId), false]));
        const decisions = await problemSetAccessService.evaluateMany(
            input.domainId,
            input.user,
            remainingProblemSets.map((candidate) => candidate.tdoc),
            enrollments,
        );
        for (const candidate of remainingProblemSets) {
            if (!canContribute(candidate.enforcement)) continue;
            if (decisions.get(String(candidate.tdoc.docId))?.accessible === true) {
                if (recordMatch(candidate.enforcement)) return combineInheritedPracticeEnforcement(matched);
            }
        }
    }

    return combineInheritedPracticeEnforcement(matched);
}

export async function assertPracticeContextAccess(input: {
    domainId: string;
    user: User;
    handler: PracticeAccessHandler;
    targets: readonly PracticeAccessTarget[];
    pid: number;
    mode: PracticeContextMode;
    setRejectionReason?: (reason: string) => void;
}): Promise<void> {
    input.setRejectionReason?.('context-no-targets');
    if (!input.targets.length) throw new ValidationError('contextId', null, localizedErrorText`真实性训练上下文没有完成目标`);
    for (let index = 0; index < input.targets.length; index++) {
        await assertPracticeTargetAccess({
            ...input,
            target: input.targets[index],
            checkProblem: index === 0,
            setRejectionReason: input.setRejectionReason,
        });
    }
}
