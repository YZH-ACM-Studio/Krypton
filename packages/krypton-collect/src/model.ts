/**
 * Canonical write path for file collections.
 *
 * Handlers own oplog and messaging. This module does not log filenames
 * and does not send 站内信.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    nanoid,
    ObjectId,
    PERM,
    PRIV,
    StorageModel,
    studentDirectory,
    TrainingModel,
    TrainingNotFoundError,
    UserModel,
} from 'hydrooj';
import type { Filter } from 'mongodb';
import { canCreateCollect, canEditCollect, canManageAllCollect, canViewCollect } from './auth';
import { filesColl, requestsColl, submissionsColl } from './db';
import {
    CollectAudienceEmptyError,
    CollectClosedError,
    CollectFileRejectedError,
    CollectForbiddenError,
    CollectNotFoundError,
    CollectNudgeRateError,
    CollectRevisionConflictError,
    CollectSlotLockedError,
} from './errors';
import { assertUploadAllowed } from './file-validate';
import { collectRequestLockKey, collectUserLockKey, withCollectLock } from './lock';
import {
    dedupePackNames,
    missingOriginalName,
    parseFileNameTemplate,
    parsePackLayout,
    renderAssignedFileName,
    renderPackEntryName,
    requestFileNameTemplate,
    requestPackLayout,
    slotPreviewExt,
} from './name-format';
import { zipStudentFolder } from './pack-format';
import { assertSigningDocumentReady, signingRoundOpen } from './signing-protocol';
import type { SigningStudent } from './signing-types';
import {
    COLLECT_ALLOWED_EXTS,
    COLLECT_HARD_MAX_FILE_BYTES,
    COLLECT_HARD_MAX_FILES,
    COLLECT_HARD_MAX_TOTAL_BYTES,
    COLLECT_NUDGE_COOLDOWN_MS,
    collectKind,
    requiredSlotsFilled,
    storagePath,
    type CollectAllowedExt,
    type CollectCourseRef,
    type CollectCurrentFileRef,
    type CollectFileDoc,
    type CollectKind,
    type CollectRequestDoc,
    type CollectRequestStatus,
    type CollectSlot,
    type CollectSubmissionDoc,
} from './types';

export interface CollectActor {
    _id: number;
    hasPerm(perm: bigint): boolean;
    hasPriv(priv: number): boolean;
    /** This request's user. Missing means no parent schools, not every school. */
    parentSchoolId?: ObjectId[];
    _udoc?: { _id?: number; parentSchoolId?: unknown };
}

/** Editor checkbox row. Live groups copy directory fields; deleted rows omit schoolId. */
export interface CollectEditorGroupOption {
    _id: string;
    name: string;
    schoolId?: string;
    archivedAt?: string;
}

export interface CollectBoundStudent {
    schoolId: ObjectId;
    groupIds: ObjectId[];
    boundUserId: number;
    studentId: string;
    realName: string;
}

interface UserbindStudentRecord {
    _id?: ObjectId;
    schoolId?: ObjectId;
    groupIds?: ObjectId[];
    boundUserId?: number | null;
    studentId?: string;
    realName?: string;
}

interface UserbindGroupRecord {
    _id: ObjectId;
    schoolId: ObjectId;
    name?: string;
    archivedAt?: Date | null;
}

export interface CollectUserbind {
    findStudentByUserId(domainId: string, userId: number): Promise<UserbindStudentRecord | null>;
    findBoundStudentsByGroupIds(domainId: string, groupIds: ObjectId[]): Promise<UserbindStudentRecord[]>;
    findStudentsByGroupIds?(domainId: string, groupIds: ObjectId[]): Promise<UserbindStudentRecord[]>;
    listSchools?(domainId: string): Promise<Array<{ _id: ObjectId; name: string }>>;
    listUserGroups?(domainId: string, schoolId?: ObjectId): Promise<UserbindGroupRecord[]>;
    getUserGroup?(domainId: string, id: ObjectId): Promise<UserbindGroupRecord | null>;
    findStudentsByUserIds?(domainId: string, userIds: number[]): Promise<Record<string, { studentId?: string; realName?: string }>>;
}

export interface CreateCollectRequestInput {
    kind?: CollectKind;
    collaboratorUids?: unknown;
    schoolId: ObjectId | string;
    groupIds?: Array<ObjectId | string>;
    title: string;
    description?: string;
    slots?: unknown;
    dueAt: Date | string;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxFiles?: number;
    fileNameTemplate?: string;
    packLayout?: 'nested' | 'flat';
    courseRef?: { courseId: ObjectId | string; chapterId?: number } | null;
    requireCourseExamComplete?: unknown;
}

export interface UpdateCollectRequestPatch {
    collaboratorUids?: unknown;
    title?: string;
    description?: string;
    dueAt?: Date | string;
    slots?: unknown;
    schoolId?: ObjectId | string;
    groupIds?: Array<ObjectId | string>;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxFiles?: number;
    fileNameTemplate?: string;
    packLayout?: 'nested' | 'flat';
    courseRef?: { courseId: ObjectId | string; chapterId?: number } | null;
    requireCourseExamComplete?: unknown;
}

export interface PutStudentFileInput {
    request: CollectRequestDoc;
    uid: number;
    slotId: string;
    originalName: string;
    size: number;
    bytes?: Buffer | Uint8Array;
    tempPath?: string;
    sha256?: string;
}

export interface AddFileMetaInput extends PutStudentFileInput {
    fileId: string;
    storagePath: string;
}

export interface ReplaceFileInput extends PutStudentFileInput {
    fileId: string;
}

export interface CollectProgressFile extends CollectCurrentFileRef {
    duplicateCount: number;
    duplicateStudentIds: string[];
}

export interface CollectProgressRow {
    uid: number;
    studentId: string;
    realName: string;
    status: CollectSubmissionDoc['status'] | 'missing';
    submittedAt: Date | null;
    currentFiles: CollectProgressFile[];
    leftGroup: boolean;
}

export interface CollectPackFileEntry {
    name: string;
    assignedName: string;
    storagePath: string;
    uid: number;
    studentId: string;
    realName: string;
    slotId: string;
    slotTitle: string;
    fileId: string;
    originalName: string;
    size: number;
    sha256: string;
    ext: CollectAllowedExt;
    leftGroup: boolean;
}

export interface CollectExpectedMissingRow {
    studentId: string;
    realName: string;
    uid: number;
    slotTitle: string;
    assignedName: string;
}

export interface CollectSubmittedCsvRow {
    studentId: string;
    realName: string;
    uid: number;
    slotTitle: string;
    assignedName: string;
    originalName: string;
    sha256: string;
    size: number;
}

export interface CollectNameIdentity {
    uid: number;
    studentId?: string;
    realName?: string;
}

interface HydroGlobal {
    Hydro?: {
        model?: {
            userbind?: unknown;
        };
    };
}

const SLOT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const FILE_ID_RE = /^[A-Za-z0-9_-]{8,32}$/;
const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 20000;
const COLLABORATOR_MAX = 50;

function rejectFile(message: string): never {
    throw new CollectFileRejectedError(message);
}

function hydroModels(): { userbind?: unknown } {
    const model = (globalThis as HydroGlobal).Hydro?.model;
    if (!model) throw new TypeError('Hydro.model is unavailable');
    return model;
}

export async function userbindOrThrow(): Promise<CollectUserbind> {
    const userbind = hydroModels().userbind;
    if (!userbind || typeof userbind !== 'object') {
        throw new TypeError('userbind.findStudentByUserId or findBoundStudentsByGroupIds is unavailable');
    }
    const bridge = userbind as CollectUserbind;
    if (typeof bridge.findStudentByUserId !== 'function' || typeof bridge.findBoundStudentsByGroupIds !== 'function') {
        throw new TypeError('userbind.findStudentByUserId or findBoundStudentsByGroupIds is unavailable');
    }
    return bridge;
}

function assertDomainId(domainId: string): void {
    if (typeof domainId !== 'string' || !domainId) throw new TypeError('domainId must be a non-empty string');
}

function oidEquals(left: ObjectId | string, right: ObjectId | string): boolean {
    return String(left) === String(right);
}

function asObjectId(value: unknown, field: string): ObjectId {
    if (value instanceof ObjectId) return value;
    if (typeof value === 'string' && OBJECT_ID_RE.test(value)) return new ObjectId(value);
    throw new CollectFileRejectedError(`${field} 不合法`);
}

function asObjectIdList(value: unknown, field: string): ObjectId[] {
    if (value == null) return [];
    if (!Array.isArray(value)) throw new CollectFileRejectedError(`${field} 不合法`);
    const out: ObjectId[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        const id = asObjectId(item, field);
        const key = String(id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(id);
    }
    return out;
}

function asTitle(value: unknown): string {
    if (typeof value !== 'string') rejectFile('标题不合法');
    const title = value.trim();
    if (!title) rejectFile('标题不能为空');
    if (title.length > TITLE_MAX) rejectFile('标题过长');
    return title;
}

function asDescription(value: unknown): string {
    if (value == null) return '';
    if (typeof value !== 'string') rejectFile('说明不合法');
    if (value.length > DESCRIPTION_MAX) rejectFile('说明过长');
    return value;
}

export function parseCollectDueAt(value: unknown): Date {
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) rejectFile('截止时间不合法');
        return value;
    }
    if (typeof value === 'string' || typeof value === 'number') {
        const dueAt = new Date(value);
        if (Number.isNaN(dueAt.getTime())) rejectFile('截止时间不合法');
        return dueAt;
    }
    rejectFile('截止时间不合法');
}

function asQuota(value: unknown, field: string, min: number, max: number, fallback: number): number {
    if (value == null) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        rejectFile(`${field} 超出允许范围`);
    }
    return value;
}

export function normalizeCollectQuotas(input: {
    maxFileBytes?: unknown;
    maxTotalBytes?: unknown;
    maxFiles?: unknown;
}): { maxFileBytes: number; maxTotalBytes: number; maxFiles: number } {
    const maxFileBytes = asQuota(input.maxFileBytes, 'maxFileBytes', 1, COLLECT_HARD_MAX_FILE_BYTES, COLLECT_HARD_MAX_FILE_BYTES);
    const maxTotalBytes = asQuota(input.maxTotalBytes, 'maxTotalBytes', 1, COLLECT_HARD_MAX_TOTAL_BYTES, COLLECT_HARD_MAX_TOTAL_BYTES);
    const maxFiles = asQuota(input.maxFiles, 'maxFiles', 1, COLLECT_HARD_MAX_FILES, COLLECT_HARD_MAX_FILES);
    if (maxTotalBytes < maxFileBytes) rejectFile('合计大小不能小于单文件上限');
    return { maxFileBytes, maxTotalBytes, maxFiles };
}

function newSlotId(used: Set<string>): string {
    for (let i = 0; i < 8; i += 1) {
        const id = randomBytes(4).toString('hex');
        if (!used.has(id)) return id;
    }
    throw new TypeError('failed to allocate a unique slot id');
}

function asAllowedExts(value: unknown): CollectAllowedExt[] {
    if (!Array.isArray(value) || !value.length) rejectFile('槽位扩展名不合法');
    const out: CollectAllowedExt[] = [];
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string') rejectFile('槽位扩展名不合法');
        const ext = item.trim().toLowerCase() === 'jpeg' ? 'jpg' : item.trim().toLowerCase();
        if (!(COLLECT_ALLOWED_EXTS as readonly string[]).includes(ext)) rejectFile('槽位扩展名不合法');
        if (seen.has(ext)) continue;
        seen.add(ext);
        out.push(ext as CollectAllowedExt);
    }
    if (!out.length) rejectFile('槽位扩展名不合法');
    return out;
}

export function normalizeCollectSlots(slots: unknown): CollectSlot[] {
    if (slots == null) return [];
    if (!Array.isArray(slots)) rejectFile('槽位不合法');
    const used = new Set<string>();
    const out: CollectSlot[] = [];
    for (const raw of slots) {
        if (!raw || typeof raw !== 'object') rejectFile('槽位不合法');
        const rec = raw as {
            id?: unknown;
            title?: unknown;
            required?: unknown;
            allowedExt?: unknown;
            maxFiles?: unknown;
        };
        if (typeof rec.title !== 'string') rejectFile('槽位标题不合法');
        const title = rec.title.trim();
        if (!title) rejectFile('槽位标题不能为空');
        let id: string;
        if (rec.id == null || rec.id === '') {
            id = newSlotId(used);
        } else if (typeof rec.id === 'string' && SLOT_ID_RE.test(rec.id)) {
            id = rec.id;
        } else {
            rejectFile('槽位编号不合法');
        }
        if (used.has(id)) rejectFile('槽位编号重复');
        used.add(id);
        if (rec.required != null && typeof rec.required !== 'boolean') rejectFile('槽位必填标记不合法');
        out.push({
            id,
            title,
            required: rec.required !== false,
            allowedExt: asAllowedExts(rec.allowedExt),
            maxFiles: asQuota(rec.maxFiles, 'slot.maxFiles', 1, COLLECT_HARD_MAX_FILES, 1),
        });
    }
    return out;
}

function parseCourseRef(value: unknown): CollectCourseRef | null {
    if (value == null) return null;
    if (typeof value !== 'object') rejectFile('课程引用不合法');
    const rec = value as { courseId?: unknown; chapterId?: unknown };
    const courseId = asObjectId(rec.courseId, 'courseId');
    if (rec.chapterId === undefined || rec.chapterId === null || rec.chapterId === '') {
        return { courseId };
    }
    if (!Number.isSafeInteger(rec.chapterId) || (rec.chapterId as number) < 1) rejectFile('课程章节不合法');
    return { courseId, chapterId: rec.chapterId as number };
}

export function parseRequireCourseExamComplete(value: unknown): boolean {
    if (value === undefined || value === null || value === '') return false;
    if (value === true || value === 1 || value === '1' || value === 'true' || value === 'on') return true;
    if (value === false || value === 0 || value === '0' || value === 'false' || value === 'off') return false;
    throw new CollectForbiddenError('结业考试门槛标记不合法');
}

function assertRequireCourseExamCompleteAllowed(
    courseRef: CollectCourseRef | null,
    enabled: boolean,
): void {
    if (enabled && !courseRef) {
        throw new CollectForbiddenError('须先关联课程才能要求先完成结业考试');
    }
}

function parseRequestId(id: ObjectId | string): ObjectId {
    if (id instanceof ObjectId) return id;
    if (typeof id === 'string' && OBJECT_ID_RE.test(id)) return new ObjectId(id);
    throw new CollectNotFoundError();
}

function sameSlotRules(left: CollectSlot[], right: CollectSlot[]): boolean {
    if (left.length !== right.length) return false;
    return left.every((slot, index) => {
        const other = right[index];
        return (
            slot.id === other.id
            && slot.title === other.title
            && slot.required === other.required
            && slot.maxFiles === other.maxFiles
            && slot.allowedExt.length === other.allowedExt.length
            && slot.allowedExt.every((ext, i) => ext === other.allowedExt[i])
        );
    });
}

function assertCanEdit(actor: CollectActor, request: CollectRequestDoc): void {
    if (!canEditCollect(actor, request)) throw new CollectForbiddenError('无权编辑此收集');
}

function assertCanView(actor: CollectActor, request: CollectRequestDoc): void {
    if (!canViewCollect(actor, request)) throw new CollectForbiddenError('无权查看此收集');
}

function assertMutable(request: CollectRequestDoc): void {
    if (request.status === 'archived') throw new CollectForbiddenError('已归档的收集不能修改');
}

function assertOpenWindow(request: CollectRequestDoc): void {
    if (collectKind(request) === 'signing') throw new CollectForbiddenError('请通过文档签署入口完成签署');
    if (request.status !== 'published' || Date.now() >= request.dueAt.getTime()) {
        throw new CollectClosedError();
    }
}

function assertSafeUid(uid: number): void {
    if (!Number.isSafeInteger(uid) || uid < 2) throw new CollectForbiddenError('不在收集名单中');
}

export function studentMatchesAudience(
    student: UserbindStudentRecord | null | undefined,
    request: Pick<CollectRequestDoc, 'schoolId' | 'groupIds'>,
): boolean {
    if (!student || student.schoolId == null) return false;
    if (student.boundUserId != null && student.boundUserId < 2) return false;
    if (!oidEquals(student.schoolId, request.schoolId)) return false;
    const want = new Set(request.groupIds.map(String));
    return (student.groupIds || []).some((id) => want.has(String(id)));
}

function boundUid(student: UserbindStudentRecord): number | null {
    if (!Number.isSafeInteger(student.boundUserId) || (student.boundUserId as number) < 2) return null;
    return student.boundUserId as number;
}

export async function resolveAudience(
    domainId: string,
    schoolId: ObjectId,
    groupIds: ObjectId[],
): Promise<CollectBoundStudent[]> {
    assertDomainId(domainId);
    const ub = await userbindOrThrow();
    if (!groupIds.length) return [];
    const bound = await ub.findBoundStudentsByGroupIds(domainId, groupIds);
    const seen = new Set<number>();
    const out: CollectBoundStudent[] = [];
    for (const student of bound) {
        const uid = boundUid(student);
        if (uid == null) continue;
        if (student.schoolId == null) {
            throw new TypeError('userbind student record is missing schoolId');
        }
        if (!oidEquals(student.schoolId, schoolId)) continue;
        if (seen.has(uid)) continue;
        seen.add(uid);
        out.push({
            schoolId: student.schoolId,
            groupIds: student.groupIds || [],
            boundUserId: uid,
            studentId: student.studentId || '',
            realName: student.realName || '',
        });
    }
    return out;
}

export async function resolveSigningAudience(
    domainId: string,
    schoolId: ObjectId,
    groupIds: ObjectId[],
): Promise<SigningStudent[]> {
    assertDomainId(domainId);
    if (!groupIds.length) return [];
    const ub = await userbindOrThrow();
    if (typeof ub.findStudentsByGroupIds !== 'function') throw new TypeError('userbind.findStudentsByGroupIds is unavailable');
    const rows = await ub.findStudentsByGroupIds(domainId, groupIds);
    const students = new Map<string, SigningStudent>();
    for (const row of rows) {
        if (!(row._id instanceof ObjectId) || !(row.schoolId instanceof ObjectId) || !Array.isArray(row.groupIds)
            || row.groupIds.some((id) => !(id instanceof ObjectId))) throw new TypeError('签署花名册的记录、学校或分组不正确');
        if (row.boundUserId != null && boundUid(row) === null) throw new TypeError('签署花名册的账号绑定不正确');
        if (!studentMatchesAudience(row, { schoolId, groupIds })) continue;
        if (!row.studentId?.trim() || !row.realName?.trim()) {
            throw new TypeError('签署花名册缺少学号或姓名');
        }
        students.set(String(row._id), {
            _id: row._id,
            schoolId: row.schoolId,
            groupIds: row.groupIds,
            boundUserId: row.boundUserId ?? null,
            studentId: row.studentId,
            realName: row.realName,
        });
    }
    return [...students.values()];
}

export async function isAudienceMember(
    domainId: string,
    uid: number,
    request: Pick<CollectRequestDoc, 'schoolId' | 'groupIds'>,
): Promise<boolean> {
    assertDomainId(domainId);
    if (!Number.isSafeInteger(uid) || uid < 2) return false;
    const ub = await userbindOrThrow();
    const student = await ub.findStudentByUserId(domainId, uid);
    return studentMatchesAudience(student, request);
}

const DELETED_COLLECT_GROUP_NAME = '已删除的组';

function assertCreateActor(actorUid: number, actor: CollectActor): void {
    if (!actor || actor._id !== actorUid || typeof actor.hasPerm !== 'function' || typeof actor.hasPriv !== 'function') {
        throw new TypeError('collect create actor must be the requesting user');
    }
}

/** New ids only. `previous` is the stored list from before this write. */
async function assertCollectGroupsAttachable(
    domainId: string,
    actor: CollectActor,
    previous: readonly ObjectId[],
    next: readonly ObjectId[],
): Promise<void> {
    await assertGroupsAttachable(domainId, actor, {
        field: 'groupIds',
        previous,
        next,
        unrestricted: canManageAllCollect(actor),
    });
}

function editorGroupOption(id: string, doc: { _id: ObjectId; schoolId: ObjectId; name: string; archivedAt?: Date | null } | undefined): CollectEditorGroupOption {
    if (!doc) return { _id: id, name: DELETED_COLLECT_GROUP_NAME };
    if (!(doc.schoolId instanceof ObjectId)) throw new TypeError(`user group ${id} is missing schoolId`);
    const row: CollectEditorGroupOption = {
        _id: doc._id.toHexString(),
        name: doc.name,
        schoolId: doc.schoolId.toHexString(),
    };
    if (doc.archivedAt) row.archivedAt = doc.archivedAt.toISOString();
    return row;
}

/** Attachable groups plus this collect's saved ids. Not the admin-wide catalog. */
export async function listCollectEditorGroups(
    domainId: string,
    actor: CollectActor,
    savedGroupIds: readonly ObjectId[],
): Promise<CollectEditorGroupOption[]> {
    assertDomainId(domainId);
    for (const id of savedGroupIds) {
        if (!(id instanceof ObjectId)) throw new TypeError('collect groupIds must be ObjectId');
    }
    const unrestricted = canManageAllCollect(actor);
    const [attachable, described, docs] = await Promise.all([
        listAttachableGroups(domainId, actor, { unrestricted }),
        describeGroupRefs(domainId, actor, savedGroupIds, { unrestricted }),
        studentDirectory().listUserGroups(domainId),
    ]);
    const byId = new Map(docs.map((group) => [group._id.toHexString(), group]));
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const view of [...attachable, ...described]) {
        if (seen.has(view._id)) continue;
        seen.add(view._id);
        ordered.push(view._id);
    }
    return ordered.map((id) => editorGroupOption(id, byId.get(id)));
}

async function assertGroupsBelongToSchool(domainId: string, schoolId: ObjectId, groupIds: ObjectId[]): Promise<void> {
    if (!groupIds.length) rejectFile('必须选择用户组');
    const ub = await userbindOrThrow();
    if (typeof ub.listUserGroups === 'function') {
        const groups = await ub.listUserGroups(domainId, schoolId);
        const allowed = new Set(groups.map((group) => String(group._id)));
        for (const id of groupIds) {
            if (!allowed.has(String(id))) rejectFile('所选用户组不属于该学校');
        }
        return;
    }
    if (typeof ub.getUserGroup !== 'function') {
        throw new TypeError('userbind.listUserGroups is unavailable');
    }
    for (const id of groupIds) {
        const group = await ub.getUserGroup(domainId, id);
        if (!group || !oidEquals(group.schoolId, schoolId)) rejectFile('所选用户组不属于该学校');
    }
}

async function loadRequest(domainId: string, id: ObjectId | string): Promise<CollectRequestDoc> {
    assertDomainId(domainId);
    const _id = parseRequestId(id);
    const doc = await requestsColl.findOne({ domainId, _id });
    if (!doc) throw new CollectNotFoundError();
    collectKind(doc);
    return doc;
}

async function withLockedRequest<T>(
    domainId: string,
    id: ObjectId | string,
    fn: (current: CollectRequestDoc) => Promise<T>,
): Promise<T> {
    const currentId = parseRequestId(id);
    return withCollectLock(collectRequestLockKey(domainId, String(currentId)), async () => {
        const current = await loadRequest(domainId, currentId);
        return fn(current);
    });
}

async function casRequest(
    domainId: string,
    id: ObjectId,
    expectedRevision: number,
    set: Partial<CollectRequestDoc>,
    expectedStatus?: CollectRequestDoc['status'] | CollectRequestDoc['status'][],
): Promise<CollectRequestDoc> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new CollectRevisionConflictError();
    }
    const filter: Filter<CollectRequestDoc> = { domainId, _id: id, revision: expectedRevision };
    if (typeof expectedStatus === 'string') filter.status = expectedStatus;
    else if (Array.isArray(expectedStatus)) filter.status = { $in: expectedStatus };
    const result = await requestsColl.updateOne(
        filter,
        { $set: { ...set, revision: expectedRevision + 1, updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
        const existing = await requestsColl.findOne({ domainId, _id: id });
        if (!existing) throw new CollectNotFoundError();
        throw new CollectRevisionConflictError();
    }
    return loadRequest(domainId, id);
}

async function hasSubmittedRow(domainId: string, requestId: ObjectId): Promise<boolean> {
    const row = await submissionsColl.findOne({ domainId, requestId, status: 'submitted' });
    return !!row;
}

function isDuplicateKey(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === 11000;
}

async function resolveCollaborators(domainId: string, kind: CollectKind, ownerUid: number, raw: unknown = []): Promise<number[]> {
    const values = typeof raw === 'string' ? raw.split(/[,，\s]+/).filter(Boolean) : raw;
    if (!Array.isArray(values)) rejectFile('协作者不合法');
    const uids = new Set<number>();
    for (const value of values) {
        const uid = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
        if (!Number.isSafeInteger(uid) || uid < 2) throw new CollectForbiddenError('协作者必须是正式用户');
        if (kind === 'files' && uid === ownerUid) continue;
        uids.add(uid);
    }
    if (uids.size > COLLABORATOR_MAX) rejectFile('协作者人数超过上限');
    for (const uid of uids) {
        const user = await UserModel.getById(domainId, uid);
        if (!user) rejectFile('协作者不存在');
        if (!canCreateCollect(user)) throw new CollectForbiddenError('协作者必须具有创建收集权限');
    }
    return [...uids];
}

export async function createRequest(
    domainId: string,
    actorUid: number,
    input: CreateCollectRequestInput,
    actor: CollectActor,
): Promise<CollectRequestDoc> {
    assertDomainId(domainId);
    if (!Number.isSafeInteger(actorUid) || actorUid < 2) throw new CollectForbiddenError('无权创建收集');
    assertCreateActor(actorUid, actor);
    const kind = collectKind(input);
    if (!canCreateCollect(actor, kind)) throw new CollectForbiddenError('无权创建此类收集');
    if (kind === 'signing' && (input.slots !== undefined || input.courseRef || input.requireCourseExamComplete
        || input.fileNameTemplate !== undefined || input.packLayout !== undefined)) {
        rejectFile('文档签署不使用上传槽位、文件命名或课程考试规则');
    }
    const now = new Date();
    const quotas = normalizeCollectQuotas(input);
    const doc: CollectRequestDoc = {
        kind,
        _id: new ObjectId(),
        domainId,
        ownerUid: actorUid,
        collaboratorUids: await resolveCollaborators(domainId, kind, actorUid, input.collaboratorUids),
        schoolId: asObjectId(input.schoolId, 'schoolId'),
        groupIds: asObjectIdList(input.groupIds, 'groupIds'),
        title: asTitle(input.title),
        description: asDescription(input.description),
        slots: kind === 'signing' ? [] : normalizeCollectSlots(input.slots),
        dueAt: parseCollectDueAt(input.dueAt),
        status: 'draft',
        revision: 1,
        maxFileBytes: quotas.maxFileBytes,
        maxTotalBytes: quotas.maxTotalBytes,
        maxFiles: quotas.maxFiles,
        fileNameTemplate: parseFileNameTemplate(input.fileNameTemplate),
        packLayout: parsePackLayout(input.packLayout),
        courseRef: parseCourseRef(input.courseRef),
        requireCourseExamComplete: parseRequireCourseExamComplete(input.requireCourseExamComplete),
        createdAt: now,
        updatedAt: now,
        publishedAt: null,
        closedAt: null,
        archivedAt: null,
        lastNudgeAt: null,
        lastNudgeBy: 0,
    };
    await assertCourseRefAttachable(domainId, actor, null, doc.courseRef);
    assertRequireCourseExamCompleteAllowed(doc.courseRef, doc.requireCourseExamComplete === true);
    // Drafts skip the same-school check. New ids must still be attachable before insert.
    await assertCollectGroupsAttachable(domainId, actor, [], doc.groupIds);
    await requestsColl.insertOne(doc);
    return doc;
}

export async function getRequest(domainId: string, id: ObjectId | string): Promise<CollectRequestDoc> {
    return loadRequest(domainId, id);
}

export async function getSigningBindingContext(domainId: string, id: string) {
    const request = await loadRequest(domainId, id);
    if (collectKind(request) !== 'signing') throw new CollectNotFoundError();
    if (request.status !== 'published' || request.dueAt.getTime() <= Date.now()) throw new CollectClosedError();
    return { requestId: String(request._id), title: request.title, schoolId: request.schoolId, groupIds: request.groupIds };
}

function patchTouchesLockedRules(patch: UpdateCollectRequestPatch): boolean {
    return patch.slots !== undefined
        || patch.maxFileBytes !== undefined
        || patch.maxTotalBytes !== undefined
        || patch.maxFiles !== undefined
        || patch.fileNameTemplate !== undefined
        || patch.packLayout !== undefined;
}

async function applyRequestUpdate(
    domainId: string,
    actor: CollectActor,
    expectedRevision: number,
    patch: UpdateCollectRequestPatch,
    current: CollectRequestDoc,
): Promise<CollectRequestDoc> {
    assertCanEdit(actor, current);
    assertMutable(current);
    const kind = collectKind(current);
    if (kind === 'signing') {
        if (patchTouchesLockedRules(patch) || patch.courseRef !== undefined || patch.requireCourseExamComplete !== undefined) {
            rejectFile('文档签署不使用上传槽位、文件命名或课程考试规则');
        }
        if (current.publishedAt && (patch.description !== undefined || patch.schoolId !== undefined)) {
            throw new CollectSlotLockedError();
        }
    }
    const set: Partial<CollectRequestDoc> = {};
    if (patch.title !== undefined) set.title = asTitle(patch.title);
    if (patch.description !== undefined) set.description = asDescription(patch.description);
    if (patch.dueAt !== undefined) set.dueAt = parseCollectDueAt(patch.dueAt);
    if (patch.schoolId !== undefined) set.schoolId = asObjectId(patch.schoolId, 'schoolId');
    if (patch.groupIds !== undefined) set.groupIds = asObjectIdList(patch.groupIds, 'groupIds');
    if (patch.courseRef !== undefined) set.courseRef = parseCourseRef(patch.courseRef);
    if (patch.requireCourseExamComplete !== undefined) {
        set.requireCourseExamComplete = parseRequireCourseExamComplete(patch.requireCourseExamComplete);
    }

    const nextSlots = patch.slots !== undefined ? normalizeCollectSlots(patch.slots) : current.slots;
    const nextQuotas = normalizeCollectQuotas({
        maxFileBytes: patch.maxFileBytes !== undefined ? patch.maxFileBytes : current.maxFileBytes,
        maxTotalBytes: patch.maxTotalBytes !== undefined ? patch.maxTotalBytes : current.maxTotalBytes,
        maxFiles: patch.maxFiles !== undefined ? patch.maxFiles : current.maxFiles,
    });
    const nextFileNameTemplate = patch.fileNameTemplate !== undefined
        ? parseFileNameTemplate(patch.fileNameTemplate)
        : undefined;
    const nextPackLayout = patch.packLayout !== undefined
        ? parsePackLayout(patch.packLayout)
        : undefined;
    const currentFileNameTemplate = requestFileNameTemplate(current.fileNameTemplate);
    const currentPackLayout = requestPackLayout(current.packLayout);
    const rulesChanged =
        (patch.slots !== undefined && !sameSlotRules(current.slots, nextSlots))
        || (patch.maxFileBytes !== undefined && nextQuotas.maxFileBytes !== current.maxFileBytes)
        || (patch.maxTotalBytes !== undefined && nextQuotas.maxTotalBytes !== current.maxTotalBytes)
        || (patch.maxFiles !== undefined && nextQuotas.maxFiles !== current.maxFiles)
        || (nextFileNameTemplate !== undefined && nextFileNameTemplate !== currentFileNameTemplate)
        || (nextPackLayout !== undefined && nextPackLayout !== currentPackLayout);
    if (rulesChanged) {
        if (await hasSubmittedRow(domainId, current._id)) throw new CollectSlotLockedError();
        if (patch.slots !== undefined) set.slots = nextSlots;
        if (patch.maxFileBytes !== undefined) set.maxFileBytes = nextQuotas.maxFileBytes;
        if (patch.maxTotalBytes !== undefined) set.maxTotalBytes = nextQuotas.maxTotalBytes;
        if (patch.maxFiles !== undefined) set.maxFiles = nextQuotas.maxFiles;
        if (nextFileNameTemplate !== undefined) set.fileNameTemplate = nextFileNameTemplate;
        if (nextPackLayout !== undefined) set.packLayout = nextPackLayout;
    }

    if (current.status !== 'draft') {
        const schoolId = set.schoolId || current.schoolId;
        const groupIds = set.groupIds || current.groupIds;
        await assertGroupsBelongToSchool(domainId, schoolId, groupIds);
    }
    // [] is an explicit clear. Only an omitted patch keeps the stored ids.
    const nextGroupIds = patch.groupIds !== undefined ? set.groupIds ?? [] : current.groupIds;
    await assertCollectGroupsAttachable(domainId, actor, current.groupIds, nextGroupIds);

    const nextCourseRef = patch.courseRef !== undefined ? set.courseRef ?? null : current.courseRef;
    await assertCourseRefAttachable(domainId, actor, current.courseRef, nextCourseRef);
    const nextRequire = patch.requireCourseExamComplete !== undefined
        ? set.requireCourseExamComplete === true
        : current.requireCourseExamComplete === true;
    assertRequireCourseExamCompleteAllowed(nextCourseRef, nextRequire);
    if (patch.collaboratorUids !== undefined) {
        set.collaboratorUids = await resolveCollaborators(domainId, kind, current.ownerUid, patch.collaboratorUids);
    }

    return casRequest(domainId, current._id, expectedRevision, set, current.status);
}

export async function updateRequest(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
    patch: UpdateCollectRequestPatch,
): Promise<CollectRequestDoc> {
    if (patchTouchesLockedRules(patch) || patch.groupIds !== undefined || patch.dueAt !== undefined) {
        return withLockedRequest(domainId, id, (current) => applyRequestUpdate(domainId, actor, expectedRevision, patch, current));
    }
    const current = await loadRequest(domainId, id);
    return applyRequestUpdate(domainId, actor, expectedRevision, patch, current);
}

export async function publishRequest(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
): Promise<CollectRequestDoc> {
    return withLockedRequest(domainId, id, async (current) => {
        assertCanEdit(actor, current);
        if (current.status !== 'draft') throw new CollectForbiddenError('只有草稿可以发布');
        if (current.dueAt.getTime() <= Date.now()) rejectFile('截止时间必须晚于当前时间');
        const signing = collectKind(current) === 'signing';
        if (signing) assertSigningDocumentReady(current.signing);
        else {
            if (!current.slots.some((slot) => slot.required)) rejectFile('至少需要一个必填槽位');
            const ids = new Set(current.slots.map((slot) => slot.id));
            if (ids.size !== current.slots.length) rejectFile('槽位编号重复');
        }
        await assertGroupsBelongToSchool(domainId, current.schoolId, current.groupIds);
        await assertCollectGroupsAttachable(domainId, actor, current.groupIds, current.groupIds);
        const audience = await (signing ? resolveSigningAudience : resolveAudience)(domainId, current.schoolId, current.groupIds);
        if (!audience.length) {
            if (signing) rejectFile('所选用户组没有在册学生，不能发布');
            throw new CollectAudienceEmptyError();
        }
        if (signing) {
            const { validateSigningDocumentForAudience } = require('./signing-model') as typeof import('./signing-model');
            await validateSigningDocumentForAudience(current.signing!, audience);
        }
        const now = new Date();
        return casRequest(domainId, current._id, expectedRevision, {
            status: 'published',
            publishedAt: current.publishedAt || now,
            closedAt: null,
        }, 'draft');
    });
}

export async function closeRequest(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
): Promise<CollectRequestDoc> {
    return withLockedRequest(domainId, id, async (current) => {
        assertCanEdit(actor, current);
        if (current.status !== 'published') throw new CollectForbiddenError('只有已发布的收集可以关闭');
        return casRequest(domainId, current._id, expectedRevision, {
            status: 'closed',
            closedAt: new Date(),
        }, 'published');
    });
}

export async function reopenRequest(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
    dueAt?: Date | string,
): Promise<CollectRequestDoc> {
    return withLockedRequest(domainId, id, async (current) => {
        assertCanEdit(actor, current);
        if (current.status !== 'closed') throw new CollectForbiddenError('只有已关闭的收集可以重新开放');
        const nextDue = dueAt !== undefined ? parseCollectDueAt(dueAt) : current.dueAt;
        if (nextDue.getTime() <= Date.now()) rejectFile('截止时间必须晚于当前时间');
        return casRequest(domainId, current._id, expectedRevision, {
            status: 'published',
            dueAt: nextDue,
            closedAt: null,
        }, 'closed');
    });
}

export async function archiveRequest(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
): Promise<CollectRequestDoc> {
    return withLockedRequest(domainId, id, async (current) => {
        assertCanEdit(actor, current);
        if (current.status === 'archived') throw new CollectForbiddenError('收集已归档');
        return casRequest(domainId, current._id, expectedRevision, {
            status: 'archived',
            archivedAt: new Date(),
        }, current.status);
    });
}

export async function deleteRequestIfEmpty(
    domainId: string,
    id: ObjectId | string,
    actor: CollectActor,
    expectedRevision: number,
): Promise<void> {
    return withLockedRequest(domainId, id, async (current) => {
        assertCanEdit(actor, current);
        if (current.revision !== expectedRevision) throw new CollectRevisionConflictError();
        const file = await filesColl.findOne({ domainId, requestId: current._id });
        if (file) throw new CollectForbiddenError('已有文件，只能归档');
        if (await hasSubmittedRow(domainId, current._id)) throw new CollectForbiddenError('已有提交，只能归档');
        const deleted = await requestsColl.deleteOne({ domainId, _id: current._id, revision: expectedRevision });
        if (deleted.deletedCount !== 1) throw new CollectRevisionConflictError();
        await submissionsColl.deleteMany({ domainId, requestId: current._id });
    });
}

export const ADMIN_COLLECT_DEFAULT_PAGE_SIZE = 50;
export const ADMIN_COLLECT_MAX_PAGE_SIZE = 100;
export const COLLECT_DUPLICATE_STUDENT_IDS_LIMIT = 20;
const UPLOAD_STREAM_HIGH_WATER_MARK = 64 * 1024;

export type CollectListStatusFilter = CollectRequestStatus | 'active' | 'all';

export interface ListRequestsForTeacherPageOptions {
    page?: number;
    limit?: number;
    status?: CollectListStatusFilter;
}

export interface ListRequestsForTeacherPageResult {
    docs: CollectRequestDoc[];
    total: number;
    page: number;
    limit: number;
    pageCount: number;
    status: CollectListStatusFilter;
}

export interface CollectAdminListSummary {
    id: string;
    submitted: number;
    total: number;
    hasSubmissions: boolean;
    hasFiles: boolean;
}

export function parseCollectListStatusFilter(raw: unknown): CollectListStatusFilter {
    if (raw === undefined || raw === null || raw === '') return 'all';
    if (
        raw === 'all'
        || raw === 'active'
        || raw === 'draft'
        || raw === 'published'
        || raw === 'closed'
        || raw === 'archived'
    ) {
        return raw;
    }
    rejectFile('状态筛选不合法');
}

function buildTeacherRequestFilter(
    domainId: string,
    actor: CollectActor,
    status: CollectListStatusFilter = 'all',
): Filter<CollectRequestDoc> {
    const filter: Filter<CollectRequestDoc> = { domainId };
    if (status === 'active') {
        filter.status = { $in: ['draft', 'published', 'closed'] };
    } else if (status !== 'all') {
        filter.status = status;
    }
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
        return filter;
    }
    if (canManageAllCollect(actor)) {
        filter.$or = [
            { kind: 'files' },
            { kind: null as unknown as CollectKind },
            { collaboratorUids: actor._id },
        ];
        return filter;
    }
    if (canCreateCollect(actor)) {
        filter.$or = [
            { ownerUid: actor._id, kind: 'files' },
            { ownerUid: actor._id, kind: null as unknown as CollectKind },
            { collaboratorUids: actor._id },
        ];
        return filter;
    }
    filter.$or = [
        { ownerUid: actor._id, kind: 'files' },
        { ownerUid: actor._id, kind: null as unknown as CollectKind },
    ];
    return filter;
}

export async function listRequestsForTeacher(domainId: string, actor: CollectActor): Promise<CollectRequestDoc[]> {
    assertDomainId(domainId);
    const filter = buildTeacherRequestFilter(domainId, actor, 'all');
    const docs = await requestsColl.find(filter).sort({ updatedAt: -1, _id: -1 }).toArray();
    return docs.filter((doc) => canViewCollect(actor, doc));
}

export async function listRequestsForTeacherPage(
    domainId: string,
    actor: CollectActor,
    options: ListRequestsForTeacherPageOptions = {},
): Promise<ListRequestsForTeacherPageResult> {
    assertDomainId(domainId);
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) rejectFile('分页参数不合法');
    const rawLimit = options.limit ?? ADMIN_COLLECT_DEFAULT_PAGE_SIZE;
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) rejectFile('分页参数不合法');
    const limit = Math.min(ADMIN_COLLECT_MAX_PAGE_SIZE, rawLimit);
    const status = parseCollectListStatusFilter(options.status);
    const filter = buildTeacherRequestFilter(domainId, actor, status);
    const skip = (page - 1) * limit;
    const [total, rawDocs] = await Promise.all([
        requestsColl.countDocuments(filter),
        requestsColl.find(filter).sort({ updatedAt: -1, _id: -1 }).skip(skip).limit(limit).toArray(),
    ]);
    const docs = rawDocs.filter((doc) => canViewCollect(actor, doc));
    const pageCount = Math.max(1, Math.ceil(total / limit));
    return { docs, total, page, limit, pageCount, status };
}

function uniqueObjectIds(lists: ReadonlyArray<readonly ObjectId[]>): ObjectId[] {
    const out: ObjectId[] = [];
    const seen = new Set<string>();
    for (const list of lists) {
        for (const id of list) {
            const key = String(id);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(id);
        }
    }
    return out;
}

export async function summarizeRequestsForAdminList(
    domainId: string,
    docs: readonly CollectRequestDoc[],
): Promise<Map<string, CollectAdminListSummary>> {
    assertDomainId(domainId);
    const out = new Map<string, CollectAdminListSummary>();
    if (!docs.length) return out;

    const fileDocs: CollectRequestDoc[] = [];
    const signingDocs: CollectRequestDoc[] = [];
    for (const doc of docs) {
        if (collectKind(doc) === 'signing') signingDocs.push(doc);
        else fileDocs.push(doc);
    }

    const ub = await userbindOrThrow();

    if (fileDocs.length) {
        const fileRequestIds = fileDocs.map((doc) => doc._id);
        const fileGroupIds = uniqueObjectIds(fileDocs.map((doc) => doc.groupIds));
        const [boundStudents, submittedAgg, fileAgg] = await Promise.all([
            fileGroupIds.length ? ub.findBoundStudentsByGroupIds(domainId, fileGroupIds) : Promise.resolve([]),
            submissionsColl.aggregate<{ _id: ObjectId; submittedUids: number[] }>([
                { $match: { domainId, requestId: { $in: fileRequestIds }, status: 'submitted' } },
                { $group: { _id: '$requestId', submittedUids: { $addToSet: '$uid' } } },
            ]).toArray(),
            filesColl.aggregate<{ _id: ObjectId }>([
                { $match: { domainId, requestId: { $in: fileRequestIds } } },
                { $group: { _id: '$requestId' } },
            ]).toArray(),
        ]);

        const boundBySchoolGroup = new Map<string, Set<number>>();
        for (const student of boundStudents) {
            const uid = boundUid(student);
            if (uid == null) continue;
            if (student.schoolId == null) {
                throw new TypeError('userbind student record is missing schoolId');
            }
            const schoolKey = String(student.schoolId);
            for (const gid of student.groupIds || []) {
                const key = `${schoolKey}:${String(gid)}`;
                let set = boundBySchoolGroup.get(key);
                if (!set) {
                    set = new Set();
                    boundBySchoolGroup.set(key, set);
                }
                set.add(uid);
            }
        }

        const submittedUidsByReq = new Map<string, number[]>(
            submittedAgg.map((row) => [String(row._id), Array.isArray(row.submittedUids) ? row.submittedUids : []]),
        );
        const hasFileReqIds = new Set<string>(fileAgg.map((row) => String(row._id)));

        for (const doc of fileDocs) {
            const id = String(doc._id);
            const dueUids = new Set<number>();
            const schoolKey = String(doc.schoolId);
            for (const gid of doc.groupIds) {
                const groupUids = boundBySchoolGroup.get(`${schoolKey}:${String(gid)}`);
                if (!groupUids) continue;
                for (const uid of groupUids) dueUids.add(uid);
            }
            const submittedUids = submittedUidsByReq.get(id) || [];
            let submitted = 0;
            for (const uid of submittedUids) {
                if (dueUids.has(uid)) submitted += 1;
            }
            const hasSubmissions = submittedUids.length > 0;
            out.set(id, {
                id,
                submitted,
                total: dueUids.size,
                hasSubmissions,
                hasFiles: hasFileReqIds.has(id) || hasSubmissions,
            });
        }
    }

    if (signingDocs.length) {
        const signingRequestIds = signingDocs.map((doc) => doc._id);
        const signingGroupIds = uniqueObjectIds(signingDocs.map((doc) => doc.groupIds));
        if (signingGroupIds.length && typeof ub.findStudentsByGroupIds !== 'function') {
            throw new TypeError('userbind.findStudentsByGroupIds is unavailable');
        }
        const [signingStudents, signingSubs] = await Promise.all([
            signingGroupIds.length ? ub.findStudentsByGroupIds!(domainId, signingGroupIds) : Promise.resolve([]),
            submissionsColl.find(
                { domainId, requestId: { $in: signingRequestIds }, kind: 'signing' },
                { projection: { requestId: 1, studentRecordId: 1, currentFiles: 1, 'signing.acceptedFileIds': 1 } },
            ).toArray(),
        ]);

        const signingKeys = new Set<string>();
        for (const doc of signingDocs) {
            const schoolKey = String(doc.schoolId);
            for (const gid of doc.groupIds) signingKeys.add(`${schoolKey}:${String(gid)}`);
        }

        const signingStudentsBySchoolGroup = new Map<string, Set<string>>();
        for (const row of signingStudents) {
            if (
                !(row._id instanceof ObjectId)
                || !(row.schoolId instanceof ObjectId)
                || !Array.isArray(row.groupIds)
                || row.groupIds.some((id) => !(id instanceof ObjectId))
            ) {
                throw new TypeError('签署花名册的记录、学校或分组不正确');
            }
            if (row.boundUserId != null && boundUid(row) === null) {
                throw new TypeError('签署花名册的账号绑定不正确');
            }
            const schoolKey = String(row.schoolId);
            const matchedKeys: string[] = [];
            for (const gid of row.groupIds) {
                const key = `${schoolKey}:${String(gid)}`;
                if (signingKeys.has(key)) matchedKeys.push(key);
            }
            if (!matchedKeys.length) continue;
            if (!row.studentId?.trim() || !row.realName?.trim()) {
                throw new TypeError('签署花名册缺少学号或姓名');
            }
            const recordId = String(row._id);
            for (const key of matchedKeys) {
                let set = signingStudentsBySchoolGroup.get(key);
                if (!set) {
                    set = new Set();
                    signingStudentsBySchoolGroup.set(key, set);
                }
                set.add(recordId);
            }
        }

        const signedStudentsByReq = new Map<string, Set<string>>();
        const acceptedFileIdsByReq = new Map<string, Set<string>>();
        const allAcceptedFileIds = new Set<string>();
        for (const sub of signingSubs) {
            const reqKey = String(sub.requestId);
            const accepted = sub.signing?.acceptedFileIds || [];
            if (accepted.length) {
                let reqAccepted = acceptedFileIdsByReq.get(reqKey);
                if (!reqAccepted) {
                    reqAccepted = new Set();
                    acceptedFileIdsByReq.set(reqKey, reqAccepted);
                }
                for (const fileId of accepted) {
                    reqAccepted.add(fileId);
                    allAcceptedFileIds.add(fileId);
                }
            }
            const currentFileId = sub.currentFiles?.[0]?.fileId;
            if (currentFileId && accepted.includes(currentFileId) && sub.studentRecordId) {
                let signed = signedStudentsByReq.get(reqKey);
                if (!signed) {
                    signed = new Set();
                    signedStudentsByReq.set(reqKey, signed);
                }
                signed.add(String(sub.studentRecordId));
            }
        }

        const existingFilesByReq = new Map<string, Set<string>>();
        if (allAcceptedFileIds.size) {
            const fileAgg = await filesColl.aggregate<{ _id: ObjectId; fileIds: string[] }>([
                {
                    $match: {
                        domainId,
                        requestId: { $in: signingRequestIds },
                        fileId: { $in: [...allAcceptedFileIds] },
                    },
                },
                { $group: { _id: '$requestId', fileIds: { $addToSet: '$fileId' } } },
            ]).toArray();
            for (const row of fileAgg) {
                existingFilesByReq.set(String(row._id), new Set(row.fileIds || []));
            }
        }

        for (const doc of signingDocs) {
            const id = String(doc._id);
            const audienceIds = new Set<string>();
            const schoolKey = String(doc.schoolId);
            for (const gid of doc.groupIds) {
                const set = signingStudentsBySchoolGroup.get(`${schoolKey}:${String(gid)}`);
                if (!set) continue;
                for (const recordId of set) audienceIds.add(recordId);
            }
            const signed = signedStudentsByReq.get(id);
            let submitted = 0;
            if (signed) {
                for (const recordId of audienceIds) {
                    if (signed.has(recordId)) submitted += 1;
                }
            }
            const accepted = acceptedFileIdsByReq.get(id);
            const existing = existingFilesByReq.get(id);
            let hasAcceptedFiles = false;
            if (accepted && existing) {
                for (const fileId of accepted) {
                    if (existing.has(fileId)) {
                        hasAcceptedFiles = true;
                        break;
                    }
                }
            }
            out.set(id, {
                id,
                submitted,
                total: audienceIds.size,
                hasSubmissions: hasAcceptedFiles,
                hasFiles: hasAcceptedFiles,
            });
        }
    }

    return out;
}

function studentAudienceFilter(
    student: UserbindStudentRecord | null | undefined,
): Pick<Filter<CollectRequestDoc>, 'schoolId' | 'groupIds'> | null {
    if (!student || student.schoolId == null) return null;
    if (student.boundUserId != null && student.boundUserId < 2) return null;
    const schoolId = student.schoolId instanceof ObjectId
        ? student.schoolId
        : typeof student.schoolId === 'string' && OBJECT_ID_RE.test(student.schoolId)
            ? new ObjectId(student.schoolId)
            : null;
    if (!schoolId) return null;
    const seen = new Set<string>();
    const groupIds: ObjectId[] = [];
    for (const raw of student.groupIds || []) {
        const id = raw instanceof ObjectId
            ? raw
            : typeof raw === 'string' && OBJECT_ID_RE.test(raw)
                ? new ObjectId(raw)
                : null;
        if (!id) continue;
        const key = id.toHexString();
        if (seen.has(key)) continue;
        seen.add(key);
        groupIds.push(id);
    }
    if (!groupIds.length) return null;
    return {
        schoolId,
        groupIds: { $in: groupIds },
    };
}

export function canActorManageCourse(
    actor: CollectActor,
    courseDoc: { owner?: number; maintainer?: number[]; kind?: unknown },
): boolean {
    const maybeOwn = (actor as unknown as { own?: (doc: unknown) => boolean }).own;
    const owns =
        typeof maybeOwn === 'function'
            ? maybeOwn.call(actor, courseDoc)
            : courseDoc.owner === actor._id
              || (Array.isArray(courseDoc.maintainer) && courseDoc.maintainer.includes(actor._id));
    return owns || actor.hasPerm(PERM.PERM_EDIT_COURSE) || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

export async function assertCourseRefAttachable(
    domainId: string,
    actor: CollectActor,
    previousCourseRef: CollectCourseRef | null,
    nextCourseRef: CollectCourseRef | null,
): Promise<void> {
    if (!nextCourseRef) return;
    if (
        previousCourseRef
        && String(previousCourseRef.courseId) === String(nextCourseRef.courseId)
        && previousCourseRef.chapterId === nextCourseRef.chapterId
    ) {
        return;
    }
    let course: { kind?: unknown; owner?: number; maintainer?: number[]; dag?: Array<{ _id?: unknown }> } | null = null;
    try {
        course = await TrainingModel.get(domainId, nextCourseRef.courseId);
    } catch (error) {
        if ((error as { name?: string })?.name !== 'TrainingNotFoundError' && !(error instanceof TrainingNotFoundError)) {
            throw error;
        }
    }
    if (!course || course.kind !== 'course') {
        throw new CollectForbiddenError('关联课程不存在');
    }
    if (!canActorManageCourse(actor, course)) {
        throw new CollectForbiddenError('无权关联该课程');
    }
    if (nextCourseRef.chapterId !== undefined) {
        const hasChapter = Array.isArray(course.dag)
            && course.dag.some((node) => Number(node?._id) === nextCourseRef.chapterId);
        if (!hasChapter) {
            throw new CollectForbiddenError('课程章节不存在');
        }
    }
}

export function isCollectSubmissionComplete(
    row: Pick<CollectSubmissionDoc, 'kind' | 'status' | 'signing' | 'currentFiles'> | null | undefined,
): boolean {
    if (!row || row.status !== 'submitted') return false;
    if (collectKind(row) !== 'signing') return true;
    const fileId = row.currentFiles?.[0]?.fileId;
    if (!fileId || !row.signing) return false;
    if (Array.isArray(row.signing.acceptedFileIds) && !row.signing.acceptedFileIds.includes(fileId)) {
        return false;
    }
    return !signingRoundOpen(row.signing);
}

export async function listRequestsAndSubmissionsForStudent(
    domainId: string,
    uid: number,
): Promise<{ requests: CollectRequestDoc[]; submissions: CollectSubmissionDoc[] }> {
    assertDomainId(domainId);
    if (!Number.isSafeInteger(uid) || uid < 2) return { requests: [], submissions: [] };
    const student = await userbindOrThrow().then((ub) => ub.findStudentByUserId(domainId, uid));
    const subFilter: Filter<CollectSubmissionDoc> = student?._id
        ? { domainId, $or: [{ uid, kind: { $ne: 'signing' } }, { kind: 'signing', studentRecordId: student._id }] }
        : { domainId, uid, kind: { $ne: 'signing' } };
    const submissions = await submissionsColl.find(subFilter).toArray();
    const submittedRequestIds = submissions
        .filter((row) => row.status === 'submitted')
        .map((row) => row.requestId);
    const audienceFilter = studentAudienceFilter(student);
    const orClauses: Filter<CollectRequestDoc>[] = [];
    if (submittedRequestIds.length) {
        orClauses.push({ _id: { $in: submittedRequestIds } });
    }
    if (audienceFilter) {
        orClauses.push(audienceFilter);
    }
    if (!orClauses.length) return { requests: [], submissions };
    const filter: Filter<CollectRequestDoc> = {
        domainId,
        status: { $in: ['published', 'closed'] },
        ...(orClauses.length === 1 ? orClauses[0] : { $or: orClauses }),
    };
    const requests = await requestsColl
        .find(filter)
        .sort({ dueAt: 1, _id: 1 })
        .toArray();
    if (!requests.length) return { requests: [], submissions };
    requests.forEach(collectKind);
    const submittedIds = new Set(submittedRequestIds.map(String));
    return {
        requests: requests.filter(
            (request) => submittedIds.has(String(request._id)) || studentMatchesAudience(student, request),
        ),
        submissions,
    };
}

export async function listRequestsForStudent(domainId: string, uid: number): Promise<CollectRequestDoc[]> {
    const { requests } = await listRequestsAndSubmissionsForStudent(domainId, uid);
    return requests;
}

export async function listPendingForUser(domainId: string, uid: number): Promise<CollectRequestDoc[]> {
    assertDomainId(domainId);
    if (!Number.isSafeInteger(uid) || uid < 2) return [];
    const now = new Date();
    const ub = await userbindOrThrow();
    const student = await ub.findStudentByUserId(domainId, uid);
    const audienceFilter = studentAudienceFilter(student);
    if (!audienceFilter) return [];
    const requests = await requestsColl
        .find(
            { domainId, status: 'published', dueAt: { $gt: now }, ...audienceFilter },
            { projection: { _id: 1, kind: 1, title: 1, dueAt: 1, status: 1, schoolId: 1, groupIds: 1 } },
        )
        .sort({ dueAt: 1, _id: 1 })
        .toArray();
    requests.forEach(collectKind);
    const open = requests.filter((request) => studentMatchesAudience(student, request));
    if (!open.length) return [];
    const hasSigning = open.some((request) => collectKind(request) === 'signing');
    const submissions = await submissionsColl
        .find(
            hasSigning
                ? {
                      domainId,
                      requestId: { $in: open.map((request) => request._id) },
                      status: 'submitted',
                      $or: student?._id
                          ? [{ uid, kind: { $ne: 'signing' } }, { kind: 'signing', studentRecordId: student._id }]
                          : [{ uid, kind: { $ne: 'signing' } }],
                  }
                : { domainId, uid, requestId: { $in: open.map((request) => request._id) }, status: 'submitted' },
            hasSigning
                ? { projection: { requestId: 1, kind: 1, status: 1, signing: 1, currentFiles: 1, studentRecordId: 1 } }
                : { projection: { requestId: 1, status: 1 } },
        )
        .toArray();
    const submitted = new Set(submissions.filter((row) => isCollectSubmissionComplete(row)).map((row) => String(row.requestId)));
    return open.filter((request) => !submitted.has(String(request._id)));
}

function displayName(originalName: string): string {
    const trimmed = originalName.trim();
    const base = trimmed.replace(/\\/g, '/').split('/').pop() || '';
    if (!base || base === '.' || base === '..') rejectFile('文件名无效');
    return base;
}

function asFileId(value: unknown): string {
    if (typeof value !== 'string' || !FILE_ID_RE.test(value)) rejectFile('文件编号不合法');
    return value;
}

function toCurrentRef(file: CollectFileDoc): CollectCurrentFileRef {
    return {
        slotId: file.slotId,
        fileId: file.fileId,
        originalName: file.originalName,
        size: file.size,
        sha256: file.sha256,
        ext: file.ext,
    };
}

async function loadCurrentFiles(domainId: string, requestId: ObjectId, uid: number): Promise<CollectFileDoc[]> {
    return filesColl
        .find({ domainId, requestId, uid, current: true })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
}

async function loadCurrentFilesByUids(
    domainId: string,
    requestId: ObjectId,
    uids: number[],
): Promise<Map<number, CollectFileDoc[]>> {
    const out = new Map<number, CollectFileDoc[]>();
    if (!uids.length) return out;
    const docs = await filesColl
        .find({ domainId, requestId, uid: { $in: uids }, current: true })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
    for (const file of docs) {
        const list = out.get(file.uid) || [];
        list.push(file);
        out.set(file.uid, list);
    }
    return out;
}

async function nextFileVersion(domainId: string, requestId: ObjectId, uid: number, slotId: string): Promise<number> {
    const latest = await filesColl
        .find({ domainId, requestId, uid, slotId })
        .sort({ version: -1 })
        .limit(1)
        .toArray();
    return (latest[0]?.version || 0) + 1;
}

async function syncSubmissionFiles(
    request: CollectRequestDoc,
    submission: CollectSubmissionDoc,
): Promise<CollectSubmissionDoc> {
    const currentFiles = (await loadCurrentFiles(submission.domainId, submission.requestId, submission.uid)).map(toCurrentRef);
    const now = new Date();
    const set: Partial<CollectSubmissionDoc> = { currentFiles, updatedAt: now };
    if (submission.status === 'submitted' && !requiredSlotsFilled(request.slots, currentFiles)) {
        set.status = 'draft';
        set.submittedAt = null;
    }
    await submissionsColl.updateOne({ _id: submission._id, domainId: submission.domainId }, { $set: set });
    return { ...submission, ...set };
}

export async function ensureSubmission(
    domainId: string,
    request: CollectRequestDoc,
    uid: number,
): Promise<CollectSubmissionDoc> {
    assertDomainId(domainId);
    if (request.domainId !== domainId) throw new CollectNotFoundError();
    assertSafeUid(uid);
    assertOpenWindow(request);
    if (!(await isAudienceMember(domainId, uid, request))) throw new CollectForbiddenError('不在收集名单中');
    const existing = await submissionsColl.findOne({ domainId, requestId: request._id, uid });
    if (existing) return existing;
    const now = new Date();
    const doc: CollectSubmissionDoc = {
        _id: new ObjectId(),
        domainId,
        requestId: request._id,
        uid,
        status: 'draft',
        submittedAt: null,
        currentFiles: [],
        createdAt: now,
        updatedAt: now,
    };
    try {
        await submissionsColl.insertOne(doc);
        return doc;
    } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        const raced = await submissionsColl.findOne({ domainId, requestId: request._id, uid });
        if (!raced) throw error;
        return raced;
    }
}

export async function loadUploadBody(
    bytes: Buffer | Uint8Array | undefined,
    tempPath: string | undefined,
): Promise<{ header: Uint8Array; sha256: string; size: number; body: Buffer | string }> {
    if (bytes) {
        const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
        return {
            header: buf.subarray(0, Math.min(8, buf.length)),
            sha256: createHash('sha256').update(buf).digest('hex'),
            size: buf.length,
            body: buf,
        };
    }
    if (typeof tempPath === 'string' && tempPath) {
        const hash = createHash('sha256');
        const headerBuf = Buffer.allocUnsafeSlow(8);
        let headerLen = 0;
        let size = 0;
        const stream = createReadStream(tempPath, { highWaterMark: UPLOAD_STREAM_HIGH_WATER_MARK });
        try {
            for await (const rawChunk of stream) {
                const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                if (headerLen < 8 && chunk.length > 0) {
                    const toCopy = Math.min(8 - headerLen, chunk.length);
                    chunk.copy(headerBuf, headerLen, 0, toCopy);
                    headerLen += toCopy;
                }
                hash.update(chunk);
                size += chunk.length;
            }
        } catch (error) {
            stream.destroy();
            throw error;
        }
        return {
            header: headerLen === 8 ? headerBuf : headerBuf.subarray(0, headerLen),
            sha256: hash.digest('hex'),
            size,
            body: tempPath,
        };
    }
    rejectFile('缺少文件内容');
}

type FileUsage = Pick<CollectCurrentFileRef, 'slotId' | 'size'>;

interface PreparedUpload {
    uid: number;
    slotId: string;
    originalName: string;
    ext: CollectAllowedExt;
    size: number;
    sha256: string;
    fileId: string;
    storagePath: string;
    body: Buffer | string;
    replacingFileId?: string;
    planned: FileUsage[];
}

interface UploadOptions {
    existing?: Pick<AddFileMetaInput, 'fileId' | 'storagePath'>;
    replacingFileId?: string;
}

async function prepareUpload(
    input: PutStudentFileInput,
    opts: UploadOptions,
): Promise<PreparedUpload> {
    const request = await loadRequest(input.request.domainId, input.request._id);
    assertOpenWindow(request);
    assertSafeUid(input.uid);
    if (!(await isAudienceMember(request.domainId, input.uid, request))) {
        throw new CollectForbiddenError('不在收集名单中');
    }
    const slot = request.slots.find((item) => item.id === input.slotId);
    if (!slot) rejectFile('槽位不存在');
    const originalName = displayName(input.originalName);
    if (!Number.isFinite(input.size) || input.size <= 0) rejectFile('空文件');
    const currentFiles = await loadCurrentFiles(request.domainId, request._id, input.uid);
    if (opts.replacingFileId !== undefined && !currentFiles.some((file) => file.fileId === opts.replacingFileId && file.slotId === slot.id)) {
        rejectFile('只能替换当前槽位中的文件');
    }
    const planned = [
        ...currentFiles.filter((file) => file.fileId !== opts.replacingFileId),
        { slotId: slot.id, size: input.size },
    ];
    assertFileCapacity(request, planned);
    if (typeof input.tempPath === 'string' && input.tempPath) {
        const info = await stat(input.tempPath);
        if (info.size !== input.size) rejectFile('文件大小不一致');
    }
    const loaded = await loadUploadBody(input.bytes, input.tempPath);
    assertOpenWindow(request);
    if (input.size !== loaded.size) rejectFile('文件大小不一致');
    if (input.sha256 && input.sha256 !== loaded.sha256) rejectFile('文件校验失败');
    const validated = assertUploadAllowed({
        filename: originalName,
        size: loaded.size,
        slot,
        header: loaded.header,
    });
    const fileId = opts.existing ? asFileId(opts.existing.fileId) : nanoid(16);
    const path = storagePath(request.domainId, request._id, input.uid, fileId);
    if (opts.existing && path !== opts.existing.storagePath) rejectFile('存储路径不合法');
    return {
        uid: input.uid,
        slotId: slot.id,
        originalName: validated.originalName,
        ext: validated.ext,
        size: loaded.size,
        sha256: loaded.sha256,
        fileId,
        storagePath: path,
        body: loaded.body,
        replacingFileId: opts.replacingFileId,
        planned,
    };
}

function assertFileCapacity(request: CollectRequestDoc, files: readonly FileUsage[]): void {
    if (files.length > COLLECT_HARD_MAX_FILES || files.length > request.maxFiles) rejectFile('文件数量超限');
    let total = 0;
    for (const file of files) {
        if (file.size > COLLECT_HARD_MAX_FILE_BYTES || file.size > request.maxFileBytes) rejectFile('文件过大');
        total += file.size;
    }
    if (total > COLLECT_HARD_MAX_TOTAL_BYTES || total > request.maxTotalBytes) rejectFile('合计大小超限');
    for (const slot of request.slots) {
        if (files.filter((file) => file.slotId === slot.id).length > slot.maxFiles) rejectFile('该槽位文件数量超限');
    }
}

async function insertPreparedFile(request: CollectRequestDoc, prepared: PreparedUpload) {
    assertOpenWindow(request);
    const slot = request.slots.find((item) => item.id === prepared.slotId);
    if (!slot) rejectFile('槽位不存在');
    if (!slot.allowedExt.includes(prepared.ext)) rejectFile('不允许的文件类型');
    // The student lock protects retained files. The teacher may have edited the rules during storage I/O.
    assertFileCapacity(request, prepared.planned);
    const submission = await ensureSubmission(request.domainId, request, prepared.uid);
    const now = new Date();
    const file: CollectFileDoc = {
        _id: new ObjectId(),
        domainId: request.domainId,
        requestId: request._id,
        submissionId: submission._id,
        uid: prepared.uid,
        slotId: slot.id,
        fileId: prepared.fileId,
        storagePath: prepared.storagePath,
        originalName: prepared.originalName,
        size: prepared.size,
        sha256: prepared.sha256,
        ext: prepared.ext,
        version: await nextFileVersion(request.domainId, request._id, prepared.uid, prepared.slotId),
        current: true,
        createdAt: now,
    };
    try {
        await filesColl.insertOne(file);
    } catch (error) {
        // Match the full write, including the generated _id. A duplicate fileId alone is a conflict.
        if (!(await filesColl.findOne(file))) throw error;
        console.warn(`[krypton-collect] recovered file insertion request=${request._id} file=${file.fileId}`);
    }
    if (prepared.replacingFileId !== undefined) {
        const previous = {
            domainId: request.domainId,
            requestId: request._id,
            uid: prepared.uid,
            slotId: slot.id,
            fileId: prepared.replacingFileId,
        };
        try {
            const unmarked = await filesColl.updateOne({ ...previous, current: true }, { $set: { current: false } });
            if (unmarked.matchedCount !== 1) throw new CollectFileRejectedError('原文件已不是当前版本');
        } catch (error) {
            if (error instanceof CollectFileRejectedError || !(await filesColl.findOne({ ...previous, current: false }))) {
                const reverted = await filesColl.deleteOne(file);
                if (reverted.deletedCount !== 1) throw new Error(`Collect replacement rollback failed file=${file.fileId}`, { cause: error });
                throw error;
            }
            console.warn(`[krypton-collect] recovered file replacement request=${request._id} file=${file.fileId}`);
        }
    }
    return { file, submission: await syncSubmissionFiles(request, submission) };
}

async function saveStudentFile(input: PutStudentFileInput, opts: UploadOptions) {
    const { domainId, _id } = input.request;
    return withCollectLock(collectUserLockKey(domainId, String(_id), input.uid), async () => {
        const prepared = await prepareUpload(input, opts);
        const commit = () => withLockedRequest(domainId, _id, (request) => insertPreparedFile(request, prepared));
        if (opts.existing) return commit();
        const path = prepared.storagePath;
        await StorageModel.put(path, prepared.body, input.uid);
        try {
            return await commit();
        } catch (error) {
            // A lost insert acknowledgement can leave a valid file reference.
            try {
                if (!(await filesColl.findOne({ storagePath: path }))) await StorageModel.del([path], input.uid);
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], `Collect upload cleanup failed request=${_id} file=${prepared.fileId}`);
            }
            throw error;
        }
    });
}

export function putStudentFile(input: PutStudentFileInput) {
    return saveStudentFile(input, {});
}

export const addFile = putStudentFile;

export function addFileMeta(input: AddFileMetaInput) {
    return saveStudentFile(input, { existing: input });
}

export function replaceFile(input: ReplaceFileInput) {
    return saveStudentFile(input, { replacingFileId: input.fileId });
}

export async function deleteCurrentFile(
    requestInput: CollectRequestDoc,
    uid: number,
    fileId: string,
): Promise<CollectSubmissionDoc> {
    const { domainId, _id } = requestInput;
    return withCollectLock(collectUserLockKey(domainId, String(_id), uid), () =>
        withLockedRequest(domainId, _id, async (request) => {
            assertOpenWindow(request);
            assertSafeUid(uid);
            if (!(await isAudienceMember(request.domainId, uid, request))) throw new CollectForbiddenError('不在收集名单中');
            const unmarked = await filesColl.updateOne(
                { domainId: request.domainId, requestId: request._id, uid, fileId, current: true },
                { $set: { current: false } },
            );
            if (unmarked.matchedCount !== 1) rejectFile('文件不是当前版本');
            const submission = await submissionsColl.findOne({ domainId: request.domainId, requestId: request._id, uid });
            if (!submission) throw new CollectNotFoundError();
            return syncSubmissionFiles(request, submission);
        }),
    );
}

export async function confirmSubmit(requestInput: CollectRequestDoc, uid: number): Promise<CollectSubmissionDoc> {
    const { domainId, _id } = requestInput;
    return withCollectLock(collectUserLockKey(domainId, String(_id), uid), () =>
        withLockedRequest(domainId, _id, (request) => confirmCurrentFiles(request, uid)));
}

async function confirmCurrentFiles(request: CollectRequestDoc, uid: number): Promise<CollectSubmissionDoc> {
    assertOpenWindow(request);
    assertSafeUid(uid);
    if (!(await isAudienceMember(request.domainId, uid, request))) throw new CollectForbiddenError('不在收集名单中');
    const submission = await submissionsColl.findOne({ domainId: request.domainId, requestId: request._id, uid });
    if (!submission) rejectFile('尚未上传文件');
    const currentFiles = (await loadCurrentFiles(request.domainId, request._id, uid)).map(toCurrentRef);
    assertFileCapacity(request, currentFiles);
    if (!requiredSlotsFilled(request.slots, currentFiles)) rejectFile('必填槽位尚未交齐');
    if (submission.status === 'submitted') {
        await submissionsColl.updateOne(
            { _id: submission._id, domainId: request.domainId },
            { $set: { currentFiles, updatedAt: new Date() } },
        );
        return { ...submission, currentFiles, updatedAt: new Date() };
    }
    const now = new Date();
    const result = await submissionsColl.updateOne(
        { _id: submission._id, domainId: request.domainId, status: 'draft' },
        { $set: { status: 'submitted', submittedAt: now, currentFiles, updatedAt: now } },
    );
    if (result.matchedCount !== 1) {
        const raced = await submissionsColl.findOne({ domainId: request.domainId, requestId: request._id, uid });
        if (raced?.status === 'submitted') return raced;
        throw new CollectRevisionConflictError();
    }
    return { ...submission, status: 'submitted', submittedAt: now, currentFiles, updatedAt: now };
}

export async function getFileForDownload(
    request: CollectRequestDoc,
    actor: CollectActor,
    fileId: string,
): Promise<CollectFileDoc> {
    const file = await filesColl.findOne({ domainId: request.domainId, requestId: request._id, fileId });
    if (!file) throw new CollectNotFoundError();
    if (collectKind(request) === 'files' && file.uid === actor._id) return file;
    if (!canViewCollect(actor, request)) throw new CollectForbiddenError('无权下载该文件');
    if (collectKind(request) === 'signing') {
        const submission = await submissionsColl.findOne({ domainId: request.domainId, requestId: request._id, _id: file.submissionId });
        if (!submission?.signing?.acceptedFileIds?.includes(fileId)) throw new CollectNotFoundError();
    }
    return file;
}

async function studentNames(
    domainId: string,
    uids: number[],
): Promise<Map<number, { studentId: string; realName: string }>> {
    const out = new Map<number, { studentId: string; realName: string }>();
    if (!uids.length) return out;
    const ub = await userbindOrThrow();
    if (typeof ub.findStudentsByUserIds === 'function') {
        const docs = await ub.findStudentsByUserIds(domainId, uids);
        for (const uid of uids) {
            const row = docs[String(uid)];
            if (row) out.set(uid, { studentId: row.studentId || '', realName: row.realName || '' });
        }
        return out;
    }
    await Promise.all(uids.map(async (uid) => {
        const student = await ub.findStudentByUserId(domainId, uid);
        if (student) out.set(uid, { studentId: student.studentId || '', realName: student.realName || '' });
    }));
    return out;
}

function identityOf(uid: number, names: Map<number, { studentId: string; realName: string }>): { studentId: string; realName: string } {
    const named = names.get(uid);
    if (named?.studentId) return { studentId: named.studentId, realName: named.realName };
    return { studentId: `unbound-UID${uid}`, realName: named?.realName || '' };
}

function packIdentity(uid: number, names: Map<number, { studentId: string; realName: string }>): {
    studentId: string;
    realName: string;
    folder: string;
} {
    const named = names.get(uid);
    const folder = zipStudentFolder({ uid, studentId: named?.studentId, realName: named?.realName });
    return {
        studentId: named?.studentId || `unbound-UID${uid}`,
        realName: named?.realName || '',
        folder,
    };
}

interface CollectSlotFileIndexRef {
    fileId: string;
    slotId: string;
    createdAt?: Date;
    _id?: ObjectId | string;
}

function hasFileCreatedAt(file: CollectSlotFileIndexRef): file is CollectSlotFileIndexRef & { createdAt: Date } {
    return file.createdAt instanceof Date && !Number.isNaN(file.createdAt.getTime());
}

/** Same order as loadCurrentFiles: createdAt, then _id. */
function compareLoadCurrentFilesOrder(left: CollectSlotFileIndexRef, right: CollectSlotFileIndexRef): number {
    const leftAt = hasFileCreatedAt(left) ? left.createdAt.getTime() : 0;
    const rightAt = hasFileCreatedAt(right) ? right.createdAt.getTime() : 0;
    if (leftAt !== rightAt) return leftAt - rightAt;
    return String(left._id ?? left.fileId).localeCompare(String(right._id ?? right.fileId));
}

/**
 * 1-based index among that slot's current files.
 * File docs (pack) sort like loadCurrentFiles (createdAt, _id).
 * CollectCurrentFileRef has no createdAt; keep that array order so {index}
 * matches pack. Do not re-sort by fileId.
 */
export function fileIndexInSlot(
    currentFilesForUid: ReadonlyArray<CollectSlotFileIndexRef>,
    slotId: string,
    fileId: string,
): number {
    const inSlot = currentFilesForUid.filter((file) => file.slotId === slotId);
    const useCreatedAt = inSlot.length > 0 && inSlot.every(hasFileCreatedAt);
    const ordered = useCreatedAt ? inSlot.slice().sort(compareLoadCurrentFilesOrder) : inSlot;
    const index = ordered.findIndex((file) => file.fileId === fileId);
    if (index < 0) throw new TypeError(`file ${fileId} is not among current files for slot ${slotId}`);
    return index + 1;
}

export function assignedNameForFile(
    request: { fileNameTemplate?: string | null },
    identity: CollectNameIdentity,
    slot: Pick<CollectSlot, 'title'>,
    file: { fileId: string; originalName: string; ext: string; slotId: string },
    index: number,
): string {
    return renderAssignedFileName(requestFileNameTemplate(request.fileNameTemplate), {
        uid: identity.uid,
        studentId: identity.studentId,
        realName: identity.realName,
        slotTitle: slot.title,
        index,
        ext: file.ext,
        originalName: file.originalName,
    });
}

export function nextAssignedNameForSlot(
    request: { fileNameTemplate?: string | null },
    identity: CollectNameIdentity,
    slot: Pick<CollectSlot, 'id' | 'title' | 'allowedExt'>,
    nextIndex: number,
): string {
    const ext = slotPreviewExt(slot);
    return assignedNameForFile(
        request,
        identity,
        slot,
        {
            fileId: slot.id,
            originalName: missingOriginalName(ext),
            ext,
            slotId: slot.id,
        },
        nextIndex,
    );
}

export function annotateProgressDuplicates(
    rows: ReadonlyArray<Omit<CollectProgressRow, 'currentFiles'> & { currentFiles: readonly CollectCurrentFileRef[] }>,
    maxDuplicateStudentIds = COLLECT_DUPLICATE_STUDENT_IDS_LIMIT,
): CollectProgressRow[] {
    const sampleLimit = Math.max(0, Math.floor(maxDuplicateStudentIds));
    const peopleByHash = new Map<string, Map<number, string>>();
    for (const row of rows) {
        for (const file of row.currentFiles) {
            let people = peopleByHash.get(file.sha256);
            if (!people) {
                people = new Map();
                peopleByHash.set(file.sha256, people);
            }
            people.set(row.uid, row.studentId);
        }
    }
    // Sort each sha256 bucket once (O(K log K)) and retain at most sampleLimit + 1 entries
    // so every row can exclude itself and take up to sampleLimit deterministic sorted peers.
    const sortedBuckets = new Map<string, { count: number; top: Array<[number, string]> }>();
    for (const [sha256, people] of peopleByHash) {
        if (people.size <= 1 || sampleLimit === 0) {
            sortedBuckets.set(sha256, { count: people.size, top: [] });
            continue;
        }
        const sorted = [...people.entries()].sort(
            ([leftUid, leftId], [rightUid, rightId]) => leftId.localeCompare(rightId) || leftUid - rightUid,
        );
        sortedBuckets.set(sha256, {
            count: people.size,
            top: sorted.slice(0, sampleLimit + 1),
        });
    }
    return rows.map((row) => ({
        ...row,
        currentFiles: row.currentFiles.map((file) => {
            const bucket = sortedBuckets.get(file.sha256);
            if (!bucket || bucket.count <= 1) {
                return {
                    ...file,
                    duplicateCount: bucket?.count ?? 0,
                    duplicateStudentIds: [],
                };
            }
            const duplicateStudentIds: string[] = [];
            for (const [uid, studentId] of bucket.top) {
                if (uid === row.uid) continue;
                duplicateStudentIds.push(studentId);
                if (duplicateStudentIds.length >= sampleLimit) break;
            }
            return {
                ...file,
                duplicateCount: bucket.count,
                duplicateStudentIds,
            };
        }),
    }));
}

export async function listProgress(request: CollectRequestDoc): Promise<CollectProgressRow[]> {
    const audience = await resolveAudience(request.domainId, request.schoolId, request.groupIds);
    const submissions = await submissionsColl.find({ domainId: request.domainId, requestId: request._id }).toArray();
    const byUid = new Map(submissions.map((row) => [row.uid, row]));
    const audienceUids = new Set(audience.map((student) => student.boundUserId));
    const rows: Array<Omit<CollectProgressRow, 'currentFiles'> & { currentFiles: CollectCurrentFileRef[] }> = audience.map((student) => {
        const submission = byUid.get(student.boundUserId);
        return {
            uid: student.boundUserId,
            studentId: student.studentId,
            realName: student.realName,
            status: submission ? submission.status : 'missing',
            submittedAt: submission?.submittedAt ?? null,
            currentFiles: submission?.currentFiles ?? [],
            leftGroup: false,
        };
    });
    const extra = submissions.filter((row) => row.status === 'submitted' && !audienceUids.has(row.uid));
    const names = await studentNames(request.domainId, extra.map((row) => row.uid));
    for (const submission of extra) {
        const ident = identityOf(submission.uid, names);
        rows.push({
            uid: submission.uid,
            studentId: ident.studentId,
            realName: ident.realName,
            status: 'submitted',
            submittedAt: submission.submittedAt,
            currentFiles: submission.currentFiles,
            leftGroup: true,
        });
    }
    return annotateProgressDuplicates(rows);
}

function slotForFile(request: CollectRequestDoc, slotId: string): Pick<CollectSlot, 'title'> {
    return request.slots.find((slot) => slot.id === slotId) || { title: slotId };
}

export async function listPackEntries(
    request: CollectRequestDoc,
): Promise<{ entries: CollectPackFileEntry[]; missing: CollectExpectedMissingRow[] }> {
    if (collectKind(request) === 'signing') throw new CollectForbiddenError('请从文档签署管理页下载签署归档');
    const [audience, submissions] = await Promise.all([
        resolveAudience(request.domainId, request.schoolId, request.groupIds),
        submissionsColl.find({ domainId: request.domainId, requestId: request._id, status: 'submitted' }).toArray(),
    ]);
    const audienceByUid = new Map(audience.map((student) => [student.boundUserId, student]));
    const uids = submissions.map((row) => row.uid);
    const [names, currentByUid] = await Promise.all([
        studentNames(request.domainId, uids.filter((uid) => !audienceByUid.has(uid))),
        loadCurrentFilesByUids(request.domainId, request._id, uids),
    ]);
    const layout = requestPackLayout(request.packLayout);
    const entries: CollectPackFileEntry[] = [];
    for (const submission of submissions) {
        const member = audienceByUid.get(submission.uid);
        if (member) names.set(submission.uid, { studentId: member.studentId, realName: member.realName });
        const ident = packIdentity(submission.uid, names);
        const identity = { uid: submission.uid, studentId: ident.studentId, realName: ident.realName };
        const currentFiles = currentByUid.get(submission.uid) || [];
        // A replacement or withdrawal between reads must not produce a partial archive.
        if (currentFiles.length !== submission.currentFiles.length
            || !requiredSlotsFilled(request.slots, currentFiles)
            || currentFiles.some((file) => !submission.currentFiles.some((ref) => ref.fileId === file.fileId))) {
            throw new CollectRevisionConflictError();
        }
        for (const file of currentFiles) {
            if (!oidEquals(file.submissionId, submission._id)
                || file.storagePath !== storagePath(request.domainId, request._id, submission.uid, file.fileId)) {
                throw new TypeError(`Invalid collect file reference request=${request._id} file=${file.fileId}`);
            }
            const slot = slotForFile(request, file.slotId);
            const assignedName = assignedNameForFile(
                request,
                identity,
                slot,
                file,
                fileIndexInSlot(currentFiles, file.slotId, file.fileId),
            );
            entries.push({
                name: renderPackEntryName(layout, ident.folder, slot.title, assignedName),
                assignedName,
                storagePath: file.storagePath,
                uid: submission.uid,
                studentId: ident.studentId,
                realName: ident.realName,
                slotId: file.slotId,
                slotTitle: slot.title,
                fileId: file.fileId,
                originalName: file.originalName,
                size: file.size,
                sha256: file.sha256,
                ext: file.ext,
                leftGroup: !member,
            });
        }
    }
    entries.sort((left, right) => left.name.localeCompare(right.name) || left.fileId.localeCompare(right.fileId));
    const deduped = dedupePackNames(entries);
    deduped.sort((left, right) => left.name.localeCompare(right.name) || left.fileId.localeCompare(right.fileId));
    const submitted = new Set(uids);
    const requiredSlots = request.slots.filter((slot) => slot.required);
    const missing: CollectExpectedMissingRow[] = [];
    for (const student of audience) {
        if (submitted.has(student.boundUserId)) continue;
        const identity = { uid: student.boundUserId, studentId: student.studentId, realName: student.realName };
        for (const slot of requiredSlots) {
            missing.push({
                ...identity,
                slotTitle: slot.title,
                assignedName: nextAssignedNameForSlot(request, identity, slot, 1),
            });
        }
    }
    return { entries: deduped, missing };
}

export function listSubmittedCsvRows(entries: CollectPackFileEntry[]): CollectSubmittedCsvRow[] {
    return entries.map((entry) => ({
        studentId: entry.studentId,
        realName: entry.realName,
        uid: entry.uid,
        slotTitle: entry.slotTitle,
        assignedName: entry.assignedName,
        originalName: entry.originalName,
        sha256: entry.sha256,
        size: entry.size,
    }));
}

async function nudgeRecipients(request: CollectRequestDoc): Promise<number[]> {
    if (collectKind(request) === 'signing') {
        const { signingProgress } = require('./signing-model') as typeof import('./signing-model');
        const progress = await signingProgress(request);
        return progress.rows.filter((row) => (row.status !== 'signed' || row.resignAllowed) && row.uid).map((row) => row.uid);
    }
    const audience = await resolveAudience(request.domainId, request.schoolId, request.groupIds);
    if (!audience.length) return [];
    const submissions = await submissionsColl
        .find({
            domainId: request.domainId,
            requestId: request._id,
            uid: { $in: audience.map((student) => student.boundUserId) },
            status: 'submitted',
        })
        .toArray();
    const submitted = new Set(submissions.map((row) => row.uid));
    return audience.map((student) => student.boundUserId).filter((uid) => !submitted.has(uid));
}

export async function nudgeUnsubmitted(
    requestInput: CollectRequestDoc,
    actor: CollectActor,
    send: (uids: number[], request: CollectRequestDoc) => Promise<void>,
): Promise<number> {
    return withLockedRequest(requestInput.domainId, requestInput._id, async (request) => {
        assertCanView(actor, request);
        if (request.status !== 'published' && request.status !== 'closed') {
            throw new CollectForbiddenError('只有已发布或已关闭的收集可以催交');
        }
        if (request.lastNudgeAt && Date.now() - request.lastNudgeAt.getTime() < COLLECT_NUDGE_COOLDOWN_MS) {
            throw new CollectNudgeRateError();
        }
        const uids = await nudgeRecipients(request);
        if (!uids.length) return 0;
        // Reserve before sending so a later database failure cannot trigger a second broadcast.
        const key = { domainId: request.domainId, _id: request._id };
        const previous = { lastNudgeAt: request.lastNudgeAt, lastNudgeBy: request.lastNudgeBy };
        const reservation = { lastNudgeAt: new Date(), lastNudgeBy: actor._id };
        try {
            const result = await requestsColl.updateOne({ ...key, ...previous }, { $set: reservation });
            if (result.matchedCount !== 1) throw new CollectNudgeRateError();
        } catch (error) {
            if (error instanceof CollectNudgeRateError || !(await requestsColl.findOne({ ...key, ...reservation }))) throw error;
            console.warn(`[krypton-collect] recovered nudge reservation request=${request._id} actor=${actor._id}`);
        }
        try {
            await send(uids, request);
        } catch (error) {
            console.error(`[krypton-collect] nudge failed request=${request._id} actor=${actor._id} count=${uids.length}`, error);
            try {
                const reverted = await requestsColl.updateOne({ ...key, ...reservation }, { $set: previous });
                if (reverted.matchedCount !== 1) throw new CollectRevisionConflictError();
            } catch (rollbackError) {
                throw new AggregateError([error, rollbackError], `Collect nudge rollback failed request=${request._id}`);
            }
            throw error;
        }
        return uids.length;
    });
}
