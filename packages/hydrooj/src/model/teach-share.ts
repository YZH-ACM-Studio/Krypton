import { isRecord, teachDocKind, type TeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    CreateError as Err,
    localizeError,
    localizedErrorText,
    type LocalizedErrorText,
    PermissionError,
    ValidationError,
} from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { resolveStaffSchoolScope, type StaffScopeActor } from '../lib/staff-school-scope';
import { assertTeachView, loadTeachContainer, type TeachActor, type TeachDoc } from '../lib/teach-access';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import {
    canAutoShareProblemInContainer,
    hasProblemPublishedPublicMindmapNode,
    normalizeSchoolShareIds,
    parseTeachSchoolShared,
    PublicMindmapNodeRequiredError,
    readProblemSchoolBank,
    type TeachSchoolShared,
} from '../lib/teach-fields';
import { Logger } from '../logger';
import { studentDirectory, type StudentDirectorySchool } from '../service/student-directory';
import { PRIV } from './builtin';
import * as document from './document';
import { isProblemInSchoolBank, setProblemSchoolBank } from './problem-school-bank';
import user from './user';

const logger = new Logger('teach-share');
const DELETED_USER_NAME = '已删除的用户';
const DELETED_SCHOOL_NAME = '已删除的学校';
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

export const NO_STAFF_SCHOOL_FOR_SHARE = 'NO_STAFF_SCHOOL_FOR_SHARE' as const;
export const NO_STAFF_SCHOOL_FOR_SHARE_MESSAGE = '您尚未绑定所属学校，请改用『手动分享码』发给指定老师';

export const NoStaffSchoolForShareError = Err(
    NO_STAFF_SCHOOL_FOR_SHARE,
    ValidationError,
    NO_STAFF_SCHOOL_FOR_SHARE_MESSAGE,
);

export interface TeachShareSchoolOption {
    id: string;
    name: string;
}

export interface TeachShareState {
    shared: {
        sharedAt: string;
        sharedByName: string;
        schoolIds: string[];
        schoolNames: string[];
        legacyUnscoped: boolean;
    } | null;
    canShare: boolean;
    actorHasSchool: boolean;
    isSystemAdmin: boolean;
    availableSchools: TeachShareSchoolOption[];
    ownHiddenUnshared: Array<{ docId: number; pid: string; title: string; hasPublishedPublicNode: boolean }>;
    othersHiddenUnshared: Array<{ docId: number; pid: string; title: string; ownerName: string }>;
    missingPublicNodeDocIds: number[];
    missingPublicNodePids: string[];
}

export interface ShareProblem {
    docId: number;
    pid: string;
    title: string;
    owner: number;
    hidden: boolean;
    authoringMode: 'managed' | undefined;
    archivedAt: unknown;
    schoolBank: unknown;
    knowledgeNodeIds?: unknown;
    managedAuthoring?: unknown;
}

export interface ShareCodeUnshareableProblem extends ShareProblem {
    reason: 'managed' | 'other_owner' | 'archived';
}

export interface ClassifiedShareCodeProblems {
    pids: number[];
    found: Map<number, ShareProblem>;
    ownGrantable: ShareProblem[];
    unshareable: ShareCodeUnshareableProblem[];
    missing: number[];
}

interface ClassifiedProblems {
    own: ShareProblem[];
    others: ShareProblem[];
    missing: number[];
}

interface ShareCommand {
    shared: boolean;
    shareOwnProblems: boolean | undefined;
    expectedOwnDocIds: number[] | undefined;
    schoolIds: ObjectId[] | undefined;
}

type ScopedTeachActor = TeachActor & { parentSchoolId?: ObjectId[]; _udoc?: { parentSchoolId?: unknown } };

function staffActorOf(actor: TeachActor): StaffScopeActor {
    const scoped = actor as ScopedTeachActor;
    return {
        _id: actor._id,
        ...(Array.isArray(scoped.parentSchoolId)
            ? { parentSchoolId: scoped.parentSchoolId }
            : scoped._udoc
              ? { _udoc: scoped._udoc }
              : {}),
    };
}

function teacherValidation(field: string, detail: LocalizedErrorText): never {
    throw localizeError(new ValidationError(field, null, detail), detail.template, ...detail.params);
}

function positiveId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readContainerShare(raw: unknown): TeachSchoolShared | null {
    try {
        return parseTeachSchoolShared(raw);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'teach_school_shared_invalid') {
            teacherValidation('schoolShared', localizedErrorText`题目集的学校共享数据无效。`);
        }
        throw error;
    }
}

function readContestPids(raw: unknown): number[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) teacherValidation('pids', localizedErrorText`题目列表无效。`);
    const pids: number[] = [];
    for (const item of raw) {
        if (!positiveId(item)) teacherValidation('pids', localizedErrorText`题目列表无效。`);
        pids.push(item);
    }
    return pids;
}

function readPracticePids(raw: unknown): number[] {
    if (!Array.isArray(raw)) teacherValidation('dag', localizedErrorText`练习的阶段数据无效。`);
    const pids: number[] = [];
    for (const node of raw) {
        if (!isRecord(node) || !Array.isArray(node.pids)) teacherValidation('dag', localizedErrorText`练习的阶段数据无效。`);
        for (const item of node.pids) {
            if (!positiveId(item)) teacherValidation('dag', localizedErrorText`练习的阶段数据无效。`);
            pids.push(item);
        }
    }
    return pids;
}

function uniqueIds(ids: readonly number[]): number[] {
    const seen = new Set<number>();
    const unique: number[] = [];
    for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        unique.push(id);
    }
    return unique;
}

function containerPids(type: TeachType, doc: TeachDoc): number[] {
    if (type === 'practice') return uniqueIds(readPracticePids((doc as TrainingDoc).dag));
    return uniqueIds(readContestPids((doc as Tdoc).pids));
}

function displayedProblemPid(docId: number, raw: unknown): string {
    if (typeof raw === 'string' && raw !== '') return raw;
    if (raw == null || raw === '') return `P${docId}`;
    teacherValidation('pids', localizedErrorText`题目数据无效。`);
}

function readShareProblem(raw: unknown): ShareProblem {
    if (!isRecord(raw) || !positiveId(raw.docId)) teacherValidation('docId', localizedErrorText`题目编号无效。`);
    if (typeof raw.title !== 'string') teacherValidation('pids', localizedErrorText`题目数据无效。`);
    const pid = displayedProblemPid(raw.docId, raw.pid);
    if (!positiveId(raw.owner)) teacherValidation('owner', localizedErrorText`题目的所有者无效。`);
    if (raw.hidden !== undefined && typeof raw.hidden !== 'boolean') teacherValidation('hidden', localizedErrorText`题目的隐藏状态无效。`);
    if (raw.authoringMode !== undefined && raw.authoringMode !== 'managed' && typeof raw.authoringMode !== 'string') {
        teacherValidation('authoringMode', localizedErrorText`题目的出题方式无效。`);
    }
    return {
        docId: raw.docId,
        pid,
        title: raw.title,
        owner: raw.owner,
        hidden: raw.hidden === true,
        authoringMode: raw.authoringMode === 'managed' ? 'managed' : undefined,
        archivedAt: raw.archivedAt,
        schoolBank: raw.schoolBank,
        ...(Object.hasOwn(raw, 'knowledgeNodeIds') ? { knowledgeNodeIds: raw.knowledgeNodeIds } : {}),
        ...(Object.hasOwn(raw, 'managedAuthoring') ? { managedAuthoring: raw.managedAuthoring } : {}),
    };
}

function problemInSchoolBank(schoolBank: unknown): boolean {
    let parsed: ReturnType<typeof readProblemSchoolBank>;
    try {
        parsed = readProblemSchoolBank(schoolBank);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'problem_school_bank_invalid') {
            teacherValidation('schoolBank', localizedErrorText`题目的学校题库数据无效。`);
        }
        throw error;
    }
    return isProblemInSchoolBank({ schoolBank: parsed ?? undefined });
}

function canShareContainer(actor: TeachActor, doc: TeachDoc): boolean {
    return doc.owner === actor._id || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

async function loadProblems(domainId: string, docIds: readonly number[]): Promise<{ found: Map<number, ShareProblem>; missing: number[] }> {
    const found = new Map<number, ShareProblem>();
    if (!docIds.length) return { found, missing: [] };
    const rows = await document.getMulti(domainId, document.TYPE_PROBLEM, { docId: { $in: [...docIds] } }).toArray();
    for (const raw of rows) {
        const problem = readShareProblem(raw);
        if (found.has(problem.docId)) teacherValidation('pids', localizedErrorText`题目数据无效。`);
        found.set(problem.docId, problem);
    }
    const missing = docIds.filter((id) => !found.has(id));
    for (const docId of missing) logger.error('Teach share problem missing domain=%s docId=%d', domainId, docId);
    return { found, missing };
}

async function classifyProblems(domainId: string, actor: TeachActor, type: TeachType, doc: TeachDoc): Promise<ClassifiedProblems> {
    const pids = containerPids(type, doc);
    const { found, missing } = await loadProblems(domainId, pids);
    const own: ShareProblem[] = [];
    const others: ShareProblem[] = [];
    for (const docId of pids) {
        const problem = found.get(docId);
        if (!problem || !problem.hidden || problemInSchoolBank(problem.schoolBank)) continue;
        // Strict ownership boundary: even PRIV_EDIT_SYSTEM administrators MUST NOT
        // silently auto-share another teacher's hidden problem or a managed hidden problem.
        if (canAutoShareProblemInContainer(actor, problem)) own.push(problem);
        else others.push(problem);
    }
    return { own, others, missing };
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

async function checkOwnHiddenPublicNodes(
    domainId: string,
    problems: readonly ShareProblem[],
): Promise<{
    hasPublishedByDocId: Map<number, boolean>;
    missingPublicNodeDocIds: number[];
    missingPublicNodePids: string[];
}> {
    const hasPublishedByDocId = new Map<number, boolean>();
    const missingPublicNodeDocIds: number[] = [];
    const missingPublicNodePids: string[] = [];
    if (!problems.length) return { hasPublishedByDocId, missingPublicNodeDocIds, missingPublicNodePids };
    const entries = problems.map((problem) => ({
        id: String(problem.docId),
        knowledgeNodeIds: resolveProblemKnowledgeNodeIds(problem, `problem ${domainId}/${problem.docId}`),
    }));
    const publishedIds = await filterDocIdsWithPublishedPublicNodes(entries);
    for (const problem of problems) {
        const hasPublished = publishedIds.has(String(problem.docId));
        hasPublishedByDocId.set(problem.docId, hasPublished);
        if (!hasPublished) {
            missingPublicNodeDocIds.push(problem.docId);
            missingPublicNodePids.push(problem.pid);
        }
    }
    return { hasPublishedByDocId, missingPublicNodeDocIds, missingPublicNodePids };
}

/**
 * Classifies container hidden problems for copy-mode share codes.
 * Unlike school-bank sharing, only non-managed, non-archived hidden problems
 * strictly owned by `actor._id` may enter `grantOwnHiddenPids`. Managed hidden
 * problems and problems owned by others (including via `problem.shareGrants`)
 * are strictly classified as unshareable to block cascading re-shares.
 */
export async function classifyShareCodeProblems(
    domainId: string,
    actor: Pick<TeachActor, '_id'>,
    type: TeachType,
    doc: TeachDoc,
): Promise<ClassifiedShareCodeProblems> {
    const pids = containerPids(type, doc);
    const { found, missing } = await loadProblems(domainId, pids);
    const ownGrantable: ShareProblem[] = [];
    const unshareable: ShareCodeUnshareableProblem[] = [];
    for (const docId of pids) {
        const problem = found.get(docId);
        if (!problem || !problem.hidden || problemInSchoolBank(problem.schoolBank)) continue;
        if (problem.archivedAt != null) {
            unshareable.push({ ...problem, reason: 'archived' });
            continue;
        }
        if (problem.authoringMode === 'managed') {
            unshareable.push({ ...problem, reason: 'managed' });
            continue;
        }
        if (problem.owner === actor._id) {
            ownGrantable.push(problem);
        } else {
            unshareable.push({ ...problem, reason: 'other_owner' });
        }
    }
    return { pids, found, ownGrantable, unshareable, missing };
}

async function namesFor(domainId: string, uids: readonly number[]): Promise<Map<number, string>> {
    const unique = [...new Set(uids)];
    const names = new Map<number, string>();
    if (!unique.length) return names;
    const listed: unknown = await user.getList(domainId, unique);
    for (const uid of unique) {
        const row = isRecord(listed) ? listed[uid] : undefined;
        if (isRecord(row) && row._id === uid && typeof row.uname === 'string' && row.uname) {
            names.set(uid, row.uname);
            continue;
        }
        logger.error('Teach share user missing domain=%s uid=%d', domainId, uid);
        names.set(uid, DELETED_USER_NAME);
    }
    return names;
}

function sameIdSet(expected: readonly number[] | undefined, actual: readonly number[]): boolean {
    if (!expected || expected.length !== actual.length) return false;
    const left = [...expected].sort((one, other) => one - other);
    const right = [...actual].sort((one, other) => one - other);
    return left.every((id, index) => id === right[index]);
}

function sameObjectIdList(left: readonly ObjectId[] | undefined, right: readonly ObjectId[]): boolean {
    if (!left || left.length !== right.length) return false;
    return left.every((id, index) => id.equals(right[index]));
}

function readExpectedDocIds(raw: unknown): number[] {
    if (!Array.isArray(raw)) teacherValidation('expectedOwnDocIds', localizedErrorText`题目集里的题刚刚有变化，请重新打开共享`);
    const ids: number[] = [];
    for (const item of raw) {
        if (!positiveId(item)) teacherValidation('expectedOwnDocIds', localizedErrorText`题目集里的题刚刚有变化，请重新打开共享`);
        ids.push(item);
    }
    return ids;
}

function readRequestedSchoolIds(raw: unknown): ObjectId[] {
    if (!Array.isArray(raw)) teacherValidation('schoolIds', localizedErrorText`学校参数无效`);
    if (raw.length === 0) teacherValidation('schoolIds', localizedErrorText`请至少选择一个要共享到的学校。`);
    const ids: ObjectId[] = [];
    for (const item of raw) {
        if (item instanceof ObjectId) {
            ids.push(item);
            continue;
        }
        if (typeof item === 'string' && OBJECT_ID_HEX.test(item)) {
            ids.push(new ObjectId(item));
            continue;
        }
        teacherValidation('schoolIds', localizedErrorText`学校参数无效`);
    }
    return normalizeSchoolShareIds(ids, 'teach_school_shared_invalid');
}

function readCommand(body: unknown): ShareCommand {
    if (!isRecord(body) || typeof body.shared !== 'boolean') teacherValidation('shared', localizedErrorText`请选择开启或关闭学校共享。`);
    let shareOwnProblems: boolean | undefined;
    if (Object.hasOwn(body, 'shareOwnProblems') && body.shareOwnProblems !== undefined) {
        if (typeof body.shareOwnProblems !== 'boolean') teacherValidation('shareOwnProblems', localizedErrorText`请确认是否一并共享你的隐藏题。`);
        shareOwnProblems = body.shareOwnProblems;
    }
    let expectedOwnDocIds: number[] | undefined;
    if (Object.hasOwn(body, 'expectedOwnDocIds') && body.expectedOwnDocIds !== undefined) {
        expectedOwnDocIds = readExpectedDocIds(body.expectedOwnDocIds);
    }
    let schoolIds: ObjectId[] | undefined;
    if (Object.hasOwn(body, 'schoolIds') && body.schoolIds !== undefined) {
        schoolIds = readRequestedSchoolIds(body.schoolIds);
    }
    return { shared: body.shared, shareOwnProblems, expectedOwnDocIds, schoolIds };
}

function othersList(problems: readonly ShareProblem[]): string {
    return problems.map((problem) => `${problem.pid} ${problem.title}`).join('、');
}

async function writeSchoolShared(domainId: string, type: TeachType, id: ObjectId, value: TeachSchoolShared): Promise<void> {
    const update = { schoolShared: value };
    if (teachDocKind(type) === 'training') await document.set(domainId, document.TYPE_TRAINING, id, update);
    else await document.set(domainId, document.TYPE_CONTEST, id, update);
}

async function clearSchoolShared(domainId: string, type: TeachType, id: ObjectId): Promise<void> {
    const unset = { schoolShared: '' } as never;
    if (teachDocKind(type) === 'training') await document.set(domainId, document.TYPE_TRAINING, id, undefined, unset);
    else await document.set(domainId, document.TYPE_CONTEST, id, undefined, unset);
}

function logShare(
    domainId: string,
    actorId: number,
    id: ObjectId,
    shared: boolean,
    stage: string,
    bankCount: number,
    schoolCount = 0,
): void {
    logger.info(
        'Teach container school share domain=%s actor=%d id=%s shared=%s bankCount=%d schoolCount=%d stage=%s result=ok',
        domainId,
        actorId,
        id.toHexString(),
        shared,
        bankCount,
        schoolCount,
        stage,
    );
}

async function loadSchoolContext(
    domainId: string,
    actor: TeachActor,
): Promise<{
    schools: StudentDirectorySchool[];
    schoolNameByHex: Map<string, string>;
    actorScope: ObjectId[];
    isSystemAdmin: boolean;
}> {
    const listed = await studentDirectory().listSchools(domainId);
    if (!Array.isArray(listed)) teacherValidation('schoolIds', localizedErrorText`学校数据无效。`);
    const schools = listed
        .filter((school) => school.domainId === domainId && school._id instanceof ObjectId)
        .sort((left, right) => {
            const leftHex = left._id.toHexString();
            const rightHex = right._id.toHexString();
            if (leftHex < rightHex) return -1;
            if (leftHex > rightHex) return 1;
            return 0;
        });
    const schoolNameByHex = new Map<string, string>();
    for (const school of schools) schoolNameByHex.set(school._id.toHexString(), school.name);
    const actorScope = await resolveStaffSchoolScope(domainId, staffActorOf(actor), { schools });
    return {
        schools,
        schoolNameByHex,
        actorScope,
        isSystemAdmin: actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
    };
}

function resolveTargetSchoolIds(
    context: {
        schoolNameByHex: Map<string, string>;
        actorScope: ObjectId[];
        isSystemAdmin: boolean;
    },
    requested: ObjectId[] | undefined,
): ObjectId[] {
    if (!context.isSystemAdmin) {
        if (context.actorScope.length === 0) {
            throw new NoStaffSchoolForShareError('schoolIds');
        }
        if (requested === undefined) {
            return normalizeSchoolShareIds(context.actorScope, 'teach_school_shared_invalid');
        }
        const allowed = new Set(context.actorScope.map((id) => id.toHexString()));
        for (const id of requested) {
            if (!allowed.has(id.toHexString())) {
                teacherValidation('schoolIds', localizedErrorText`只能选择本人所属学校进行共享。`);
            }
        }
        return requested;
    }
    if (!requested || requested.length === 0) {
        teacherValidation('schoolIds', localizedErrorText`请至少选择一个要共享到的学校。`);
    }
    for (const id of requested) {
        if (!context.schoolNameByHex.has(id.toHexString())) {
            teacherValidation('schoolIds', localizedErrorText`学校不存在`);
        }
    }
    return requested;
}

async function stateFor(domainId: string, actor: TeachActor, type: TeachType, doc: TeachDoc): Promise<TeachShareState> {
    const shared = readContainerShare(doc.schoolShared);
    const [classified, schoolContext] = await Promise.all([
        classifyProblems(domainId, actor, type, doc),
        loadSchoolContext(domainId, actor),
    ]);
    const [names, publicNodeStatus] = await Promise.all([
        namesFor(domainId, [
            ...classified.others.map((problem) => problem.owner),
            ...(shared ? [shared.sharedBy] : []),
        ]),
        checkOwnHiddenPublicNodes(domainId, classified.own),
    ]);
    const sharedByName = shared ? names.get(shared.sharedBy) : undefined;
    if (shared && !sharedByName) teacherValidation('schoolShared', localizedErrorText`题目集的学校共享数据无效。`);
    const availableSchools: TeachShareSchoolOption[] = schoolContext.isSystemAdmin
        ? schoolContext.schools.map((school) => ({ id: school._id.toHexString(), name: school.name }))
        : schoolContext.actorScope
            .map((schoolId) => {
                const id = schoolId.toHexString();
                const name = schoolContext.schoolNameByHex.get(id);
                return name ? { id, name } : null;
            })
            .filter((item): item is TeachShareSchoolOption => item !== null);
    const sharedSchoolIds = shared?.schoolIds ? shared.schoolIds.map((schoolId) => schoolId.toHexString()) : [];
    const sharedSchoolNames = sharedSchoolIds.map((hex) => schoolContext.schoolNameByHex.get(hex) ?? DELETED_SCHOOL_NAME);
    return {
        shared: shared && sharedByName
            ? {
                sharedAt: shared.sharedAt.toISOString(),
                sharedByName,
                schoolIds: sharedSchoolIds,
                schoolNames: sharedSchoolNames,
                legacyUnscoped: shared.schoolIds === undefined,
            }
            : null,
        canShare: canShareContainer(actor, doc),
        actorHasSchool: schoolContext.actorScope.length > 0,
        isSystemAdmin: schoolContext.isSystemAdmin,
        availableSchools,
        ownHiddenUnshared: classified.own.map((problem) => ({
            docId: problem.docId,
            pid: problem.pid,
            title: problem.title,
            hasPublishedPublicNode: publicNodeStatus.hasPublishedByDocId.get(problem.docId) === true,
        })),
        othersHiddenUnshared: classified.others.map((problem) => ({
            docId: problem.docId,
            pid: problem.pid,
            title: problem.title,
            ownerName: names.get(problem.owner) ?? DELETED_USER_NAME,
        })),
        missingPublicNodeDocIds: publicNodeStatus.missingPublicNodeDocIds,
        missingPublicNodePids: publicNodeStatus.missingPublicNodePids,
    };
}

export async function loadTeachShareState(domainId: string, actor: TeachActor, type: TeachType, id: ObjectId): Promise<TeachShareState> {
    const { doc } = await assertTeachView(domainId, actor, type, id);
    return stateFor(domainId, actor, type, doc);
}

export async function updateTeachShare(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    body: unknown,
): Promise<TeachShareState> {
    const doc = await loadTeachContainer(domainId, type, id);
    if (!canShareContainer(actor, doc)) throw localizeError(new PermissionError(), '只有所有者能共享这个题目集。');
    const command = readCommand(body);
    const existing = readContainerShare(doc.schoolShared);
    if (!command.shared) {
        if (existing) {
            await clearSchoolShared(domainId, type, id);
            logShare(domainId, actor._id, id, false, 'unset', 0);
        }
        return loadTeachShareState(domainId, actor, type, id);
    }

    const schoolContext = await loadSchoolContext(domainId, actor);
    const targetSchoolIds = resolveTargetSchoolIds(schoolContext, command.schoolIds);

    const classified = await classifyProblems(domainId, actor, type, doc);
    if (classified.missing.length) teacherValidation('pids', localizedErrorText`题目不存在或已删除：${classified.missing.join('、')}`);
    if (classified.others.length) {
        teacherValidation('shared', localizedErrorText`题目集里有别人的隐藏题还没共享，不能共享：${othersList(classified.others)}`);
    }
    const ownPublicNodeStatus = await checkOwnHiddenPublicNodes(domainId, classified.own);
    if (ownPublicNodeStatus.missingPublicNodeDocIds.length) {
        logger.warn(
            'Teach container share rejected missing public mindmap node domain=%s actor=%d id=%s missing=%o stage=gate result=denied',
            domainId,
            actor._id,
            id.toHexString(),
            ownPublicNodeStatus.missingPublicNodePids,
        );
        throw new PublicMindmapNodeRequiredError(
            localizedErrorText`以下隐藏题尚未挂载已发布公共知识导图节点，请先挂载后再共享：${ownPublicNodeStatus.missingPublicNodePids.join('、')}`,
            {
                missingPublicNodeDocIds: ownPublicNodeStatus.missingPublicNodeDocIds,
                missingPublicNodePids: ownPublicNodeStatus.missingPublicNodePids,
            },
        );
    }
    if (classified.own.length && command.shareOwnProblems !== true) {
        teacherValidation('shareOwnProblems', localizedErrorText`需要先把你自己的 ${classified.own.length} 道隐藏题共享到学校题库`);
    }
    const ownDocIds = classified.own.map((problem) => problem.docId);
    const ownPids = classified.own.map((problem) => problem.pid);
    if (command.shareOwnProblems === true && !sameIdSet(command.expectedOwnDocIds, ownDocIds)) {
        teacherValidation('expectedOwnDocIds', localizedErrorText`题目集里的题刚刚有变化，请重新打开共享`);
    }
    let bankChanged: number[] = [];
    if (ownDocIds.length) {
        const bankResult = await setProblemSchoolBank(domainId, actor, ownDocIds, true);
        bankChanged = Array.isArray(bankResult?.changed) ? bankResult.changed : [];
    }
    const shouldWriteShare = !existing || !sameObjectIdList(existing.schoolIds, targetSchoolIds);
    if (shouldWriteShare) {
        try {
            await writeSchoolShared(domainId, type, id, {
                sharedBy: actor._id,
                sharedAt: new Date(),
                schoolIds: targetSchoolIds,
            });
        } catch (error) {
            if (bankChanged.length) {
                try {
                    await setProblemSchoolBank(domainId, actor, bankChanged, false);
                    logger.warn(
                        'Teach container school share rolled back schoolBank domain=%s actor=%d id=%s rolledBackDocIds=%s',
                        domainId,
                        actor._id,
                        id.toHexString(),
                        bankChanged.join(','),
                    );
                } catch (rollbackError) {
                    logger.error(
                        'Teach container school share rollback failed domain=%s actor=%d id=%s docIds=%s error=%o',
                        domainId,
                        actor._id,
                        id.toHexString(),
                        bankChanged.join(','),
                        rollbackError,
                    );
                }
            }
            logger.error(
                'Teach container school share write failed domain=%s actor=%d id=%s docIds=%s pids=%s',
                domainId,
                actor._id,
                id.toHexString(),
                ownDocIds.join(','),
                ownPids.join(','),
            );
            throw error;
        }
        logShare(domainId, actor._id, id, true, existing ? 'update_scope' : 'set', ownDocIds.length, targetSchoolIds.length);
    } else if (ownDocIds.length) {
        logShare(domainId, actor._id, id, true, 'bank', ownDocIds.length, targetSchoolIds.length);
    }
    return loadTeachShareState(domainId, actor, type, id);
}
