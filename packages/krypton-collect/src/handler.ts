/**
 * HTTP handlers for krypton-collect.
 *
 * Templates are consumed by ui-next PAGE_MAP.
 */
import {
    Context,
    Handler,
    MessageModel,
    ObjectId,
    OplogModel,
    PERM,
    PRIV,
    parseGroupIdList,
    PermissionError,
    StorageModel,
    TrainingModel,
    TrainingNotFoundError,
    Types,
    param,
} from 'hydrooj';
import { canCreateCollect, canEditCollect, canViewCollect } from './auth';
import {
    assertCanEnableRequireCourseExamComplete,
    assertCollectExamCompleteForStudent,
    resolveCollectExamGate,
    type CollectExamGateCache,
} from './course-exam-complete';
import { filesColl, submissionsColl } from './db';
import { CollectFileRejectedError, CollectForbiddenError, CollectNotFoundError } from './errors';
import {
    ADMIN_COLLECT_DEFAULT_PAGE_SIZE,
    archiveRequest,
    assertCourseRefAttachable,
    assignedNameForFile,
    canActorManageCourse,
    nextAssignedNameForSlot,
    closeRequest,
    confirmSubmit,
    createRequest,
    deleteCurrentFile,
    deleteRequestIfEmpty,
    fileIndexInSlot,
    getFileForDownload,
    getRequest,
    isAudienceMember,
    isCollectSubmissionComplete,
    listCollectEditorGroups,
    listPackEntries,
    listPendingForUser,
    listProgress,
    listRequestsAndSubmissionsForStudent,
    listRequestsForTeacherPage,
    listSubmittedCsvRows,
    nudgeUnsubmitted,
    parseCollectDueAt,
    parseCollectListStatusFilter,
    parseRequireCourseExamComplete,
    publishRequest,
    putStudentFile,
    reopenRequest,
    replaceFile,
    resolveAudience,
    summarizeRequestsForAdminList,
    updateRequest,
    userbindOrThrow,
    type CreateCollectRequestInput,
    type UpdateCollectRequestPatch,
} from './model';
import { requestFileNameTemplate, requestPackLayout } from './name-format';
import { buildManifest, buildMissingCsv, buildSubmittedCsv } from './pack-format';
import { collectKind, requiredSlotsFilled } from './types';
import type { CollectFileDoc, CollectRequestDoc } from './types';

function domainIdOf(handler: Handler): string {
    return String(handler.domain?._id || '');
}

function actorOf(handler: Handler) {
    const user = handler.user as Handler['user'] & {
        parentSchoolId?: ObjectId[];
        _udoc?: { _id?: number; parentSchoolId?: unknown };
    };
    const actor: {
        _id: number;
        hasPerm(perm: bigint): boolean;
        hasPriv(priv: number): boolean;
        parentSchoolId?: ObjectId[];
        _udoc?: { _id?: number; parentSchoolId?: unknown };
    } = {
        _id: user._id,
        hasPerm: (perm: bigint) => user.hasPerm(perm),
        hasPriv: (priv: number) => user.hasPriv(priv),
    };
    if (Array.isArray(user.parentSchoolId)) actor.parentSchoolId = user.parentSchoolId;
    else if (user._udoc && typeof user._udoc === 'object' && 'parentSchoolId' in user._udoc) {
        actor._udoc = { parentSchoolId: user._udoc.parentSchoolId };
    }
    return actor;
}

async function assertCanViewCollectOrHide(
    user: { _id: number; hasPerm(perm: bigint): boolean; hasPriv(priv: number): boolean },
    request: CollectRequestDoc,
    domainId: string,
    forbiddenMessage: string,
) {
    if (canViewCollect(user, request)) return;
    const member = await isAudienceMember(domainId, user._id, request);
    if (request.status === 'draft' || request.status === 'archived' || !member) {
        throw new CollectNotFoundError();
    }
    throw new CollectForbiddenError(forbiddenMessage);
}

export async function assertNotBoundClient(handler: Handler): Promise<void> {
    const session = handler.session as { sessionId?: string; _id?: string; sid?: string } | undefined;
    const sid = String(session?.sessionId || session?._id || session?.sid || '');
    let vigil: {
        clientSessionKeyFromSession?: (value: unknown) => string;
        currentClientSession?: (id: string) => Promise<unknown>;
    };
    try {
        vigil = require('@hydrooj/krypton-vigilguard');
    } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
        if (code === 'MODULE_NOT_FOUND') {
            throw new CollectForbiddenError('无法确认考试会话，拒绝访问文件收集');
        }
        throw error;
    }
    const key = typeof vigil.clientSessionKeyFromSession === 'function'
        ? String(vigil.clientSessionKeyFromSession(handler.session) || sid)
        : sid;
    if (!key) return;
    if (typeof vigil.currentClientSession !== 'function') {
        throw new CollectForbiddenError('无法确认考试会话，拒绝访问文件收集');
    }
    const bound = await vigil.currentClientSession(key);
    if (bound) throw new CollectForbiddenError('考试会话中不能使用文件收集');
}

function parseObjectIdList(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
    if (typeof raw === 'string') {
        return raw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
    }
    return [];
}

function parseSlotsJson(raw: unknown): unknown {
    if (raw == null || raw === '') return undefined;
    if (typeof raw !== 'string') return raw;
    try {
        return JSON.parse(raw);
    } catch {
        throw new CollectForbiddenError('槽位格式不正确');
    }
}

function collectUrl(handler: Handler, id: ObjectId | string): string {
    return handler.url('collect_detail', { id });
}

function notifyContent(title: string, path: string): string {
    return `老师发布了文件收集：${title}\n请在截止前交文件：${path}`;
}

async function notifyUids(uids: number[], title: string, path: string): Promise<void> {
    if (!uids.length) return;
    try {
        await MessageModel.send(1, uids, notifyContent(title, path), MessageModel.FLAG_UNREAD);
    } catch (error) {
        console.error('[krypton-collect] notify failed', error);
    }
}

async function loadSchoolsCatalog(domainId: string) {
    const ub = await userbindOrThrow();
    const schools = typeof ub.listSchools === 'function' ? await ub.listSchools(domainId) : [];
    return {
        schools: (schools as Array<{ _id: ObjectId; name: string }>).map((row) => ({ _id: String(row._id), name: row.name })),
    };
}

function parseOptionalPositiveInt(raw: unknown, fallback: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new CollectFileRejectedError('分页参数不合法');
    }
    return value;
}

async function loadCatalog(
    domainId: string,
    actor: ReturnType<typeof actorOf>,
    attachedCourseId?: ObjectId | null,
) {
    const ub = await userbindOrThrow();
    const canSeeAllCourses = actor.hasPerm(PERM.PERM_EDIT_COURSE) || actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    const courseFilter: Record<string, unknown> = canSeeAllCourses
        ? { kind: 'course' }
        : {
              kind: 'course',
              $or: [
                  { owner: actor._id },
                  { maintainer: actor._id },
                  ...(attachedCourseId ? [{ docId: attachedCourseId }] : []),
              ],
          };
    const [schools, groups, rawCourseDocs] = await Promise.all([
        typeof ub.listSchools === 'function' ? ub.listSchools(domainId) : Promise.resolve([]),
        typeof ub.listUserGroups === 'function' ? ub.listUserGroups(domainId) : Promise.resolve([]),
        TrainingModel.getMulti(domainId, courseFilter).limit(100).toArray(),
    ]);
    const courseDocs = rawCourseDocs.filter(
        (doc) =>
            canActorManageCourse(actor, doc)
            || (attachedCourseId != null && String(doc.docId || doc._id) === String(attachedCourseId)),
    );
    return {
        schools: (schools as Array<{ _id: ObjectId; name: string }>).map((row) => ({ _id: String(row._id), name: row.name })),
        groups: (groups as Array<{ _id: ObjectId; schoolId: ObjectId; name: string; archivedAt?: Date | null }>).map((row) => ({
            _id: String(row._id),
            schoolId: String(row.schoolId),
            name: row.name,
            ...(row.archivedAt ? { archivedAt: row.archivedAt.toISOString() } : {}),
        })),
        courses: courseDocs.map((doc) => {
            const exam = doc.courseExam;
            const hasExam = Boolean(
                exam
                && typeof exam === 'object'
                && !Array.isArray(exam)
                && (exam as { contestId?: unknown }).contestId,
            );
            return {
                _id: String(doc.docId || doc._id),
                title: String(doc.title || '未命名课程'),
                hasExam,
                chapters: Array.isArray(doc.dag)
                    ? doc.dag.map((node) => ({ _id: String(node._id), title: String(node.title || '未命名章节') }))
                    : [],
            };
        }),
    };
}

async function coursePrefill(
    domainId: string,
    actor: ReturnType<typeof actorOf>,
    courseId: string,
    chapter: string,
) {
    if (!courseId) return { prefillGroupIds: [] as string[], prefillSchoolId: '', fromCourse: '', chapter: '' };
    let tdoc: Awaited<ReturnType<typeof TrainingModel.get>> | null = null;
    try {
        tdoc = await TrainingModel.get(domainId, new ObjectId(courseId));
    } catch (error) {
        if ((error as { name?: string })?.name !== 'TrainingNotFoundError' && !(error instanceof TrainingNotFoundError)) {
            throw error;
        }
    }
    if (!tdoc || tdoc.kind !== 'course' || !canActorManageCourse(actor, tdoc)) {
        return { prefillGroupIds: [] as string[], prefillSchoolId: '', fromCourse: '', chapter: '' };
    }
    const groupIds = Array.isArray(tdoc.courseGroupIds) ? tdoc.courseGroupIds.map((id: ObjectId) => String(id)) : [];
    const ub = await userbindOrThrow();
    let prefillSchoolId = '';
    if (groupIds[0] && typeof ub.getUserGroup === 'function') {
        const group = await ub.getUserGroup(domainId, new ObjectId(groupIds[0]));
        if (group?.schoolId) prefillSchoolId = String(group.schoolId);
    }
    return {
        prefillGroupIds: groupIds,
        prefillSchoolId,
        fromCourse: courseId,
        chapter,
    };
}

interface CollectIdentity {
    studentId: string;
    realName: string;
}

function slotTitleOf(request: CollectRequestDoc, slotId: string): string {
    return request.slots.find((slot) => slot.id === slotId)?.title || slotId;
}

async function lookupStudentIdentity(domainId: string, uid: number): Promise<CollectIdentity> {
    const ub = await userbindOrThrow();
    const student = await ub.findStudentByUserId(domainId, uid);
    return {
        studentId: student?.studentId?.trim() || '',
        realName: student?.realName?.trim() || '',
    };
}

async function assignedDownloadName(
    request: CollectRequestDoc,
    file: CollectFileDoc,
    identity: CollectIdentity,
): Promise<string> {
    if (!file.current) return file.originalName;
    const submission = await submissionsColl.findOne({
        domainId: request.domainId,
        requestId: request._id,
        uid: file.uid,
    });
    const currentFiles = submission?.currentFiles || [];
    return assignedNameForFile(
        request,
        { uid: file.uid, ...identity },
        { title: slotTitleOf(request, file.slotId) },
        file,
        fileIndexInSlot(currentFiles, file.slotId, file.fileId),
    );
}

function serializeRequest(doc: CollectRequestDoc, extras: {
    hasSubmissions?: boolean;
    hasFiles?: boolean;
    canEdit?: boolean;
    schoolName?: string;
} = {}) {
    return {
        _id: String(doc._id),
        title: doc.title,
        description: doc.description,
        dueAt: doc.dueAt.toISOString(),
        status: doc.status,
        revision: doc.revision,
        schoolId: String(doc.schoolId),
        groupIds: doc.groupIds.map((id) => String(id)),
        slots: doc.slots,
        ownerUid: doc.ownerUid,
        collaboratorUids: doc.collaboratorUids,
        maxFileBytes: doc.maxFileBytes,
        maxTotalBytes: doc.maxTotalBytes,
        maxFiles: doc.maxFiles,
        fileNameTemplate: requestFileNameTemplate(doc.fileNameTemplate),
        packLayout: requestPackLayout(doc.packLayout),
        courseRef: doc.courseRef
            ? {
                courseId: String(doc.courseRef.courseId),
                ...(doc.courseRef.chapterId !== undefined ? { chapterId: doc.courseRef.chapterId } : {}),
            }
            : null,
        requireCourseExamComplete: doc.requireCourseExamComplete === true,
        hasSubmissions: extras.hasSubmissions === true,
        hasFiles: extras.hasFiles === true,
        canEdit: extras.canEdit === true,
        ...(extras.schoolName ? { schoolName: extras.schoolName } : {}),
    };
}

class CollectBaseHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        await assertNotBoundClient(this);
    }
}

class CollectListHandler extends CollectBaseHandler {
    async get() {
        const domainId = domainIdOf(this);
        const { requests: docs, submissions: mine } = await listRequestsAndSubmissionsForStudent(domainId, this.user._id);
        const byId = new Map(mine.map((row) => [String(row.requestId), row]));
        const examCache: CollectExamGateCache = {
            completedByContest: new Map(),
            courseBindingByCourse: new Map(),
        };
        const buildExamHref = (tid: { toHexString(): string }) => this.url('exam_mode_entry', { tid: tid.toHexString() });
        const examGates = await Promise.all(
            docs.map((doc) => resolveCollectExamGate(domainId, this.user._id, doc, examCache, buildExamHref)),
        );
        this.response.template = 'collect_main.html';
        this.response.body = {
            requests: docs.map((doc, index) => {
                const submission = byId.get(String(doc._id));
                const filled = requiredSlotsFilled(doc.slots, submission?.currentFiles || []);
                const examGate = examGates[index];
                return {
                    _id: String(doc._id),
                    title: doc.title,
                    dueAt: doc.dueAt.toISOString(),
                    status: doc.status,
                    submitted: isCollectSubmissionComplete(submission),
                    filled,
                    examLocked: examGate.locked,
                };
            }),
        };
    }
}

class CollectDetailHandler extends CollectBaseHandler {
    @param('id', Types.ObjectId)
    async get(_domainId: string, id: ObjectId) {
        const domainId = domainIdOf(this);
        const request = await getRequest(domainId, id);
        if (collectKind(request) === 'signing') {
            this.response.redirect = this.url('collect_sign', { id });
            return;
        }
        if (request.status === 'draft' || request.status === 'archived') throw new CollectNotFoundError();
        const member = await isAudienceMember(domainId, this.user._id, request);
        const submission = await submissionsColl.findOne({ domainId, requestId: request._id, uid: this.user._id });
        if (!member && !submission) throw new CollectForbiddenError('不在收集名单中');
        const history = await filesColl
            .find({ domainId, requestId: request._id, uid: this.user._id })
            .sort({ createdAt: -1 })
            .toArray();
        const identity = await lookupStudentIdentity(domainId, this.user._id);
        const files = submission?.currentFiles || [];
        const studentIdentity = { uid: this.user._id, ...identity };
        const currentFiles = files.map((file) => ({
            ...file,
            assignedName: assignedNameForFile(
                request,
                studentIdentity,
                { title: slotTitleOf(request, file.slotId) },
                file,
                fileIndexInSlot(files, file.slotId, file.fileId),
            ),
            url: this.url('collect_file', { id: request._id, fileId: file.fileId }),
        }));
        const examGate = await resolveCollectExamGate(
            domainId,
            this.user._id,
            request,
            undefined,
            (tid) => this.url('exam_mode_entry', { tid: tid.toHexString() }),
        );
        this.response.template = 'collect_detail.html';
        this.response.body = {
            _id: String(request._id),
            title: request.title,
            description: request.description,
            dueAt: request.dueAt.toISOString(),
            status: request.status,
            member,
            maxFileBytes: request.maxFileBytes,
            maxTotalBytes: request.maxTotalBytes,
            maxFiles: request.maxFiles,
            submitted: submission?.status === 'submitted',
            filled: requiredSlotsFilled(request.slots, files),
            examGate,
            slots: request.slots.map((slot) => ({
                ...slot,
                nextAssignedName: nextAssignedNameForSlot(
                    request,
                    studentIdentity,
                    slot,
                    files.filter((file) => file.slotId === slot.id).length + 1,
                ),
            })),
            currentFiles,
            history: history.map((file) => ({
                slotId: file.slotId,
                fileId: file.fileId,
                originalName: file.originalName,
                size: file.size,
                version: file.version,
                current: file.current,
                createdAt: file.createdAt.toISOString(),
                ext: file.ext,
                url: this.url('collect_file', { id: request._id, fileId: file.fileId }),
            })),
        };
    }

    @param('id', Types.ObjectId)
    async postUploadFile(domainId: string, id: ObjectId) {
        return this.applyStudentPost(domainId, id, 'upload_file');
    }

    @param('id', Types.ObjectId)
    async postReplaceFile(domainId: string, id: ObjectId) {
        return this.applyStudentPost(domainId, id, 'replace_file');
    }

    @param('id', Types.ObjectId)
    async postDeleteFile(domainId: string, id: ObjectId) {
        return this.applyStudentPost(domainId, id, 'delete_file');
    }

    @param('id', Types.ObjectId)
    async postConfirm(domainId: string, id: ObjectId) {
        return this.applyStudentPost(domainId, id, 'confirm');
    }

    async applyStudentPost(domainId: string, id: ObjectId, operation: string) {
        const authoritativeDomainId = domainIdOf(this);
        if (domainId && String(domainId) !== authoritativeDomainId) {
            throw new CollectForbiddenError('域不匹配');
        }
        const request = await getRequest(authoritativeDomainId, id);
        if (request.status === 'draft' || request.status === 'archived') throw new CollectNotFoundError();
        await assertCollectExamCompleteForStudent(authoritativeDomainId, this.user._id, request);
        if (operation === 'upload_file' || operation === 'replace_file') {
            await this.limitRate('collect_upload', 60, 20);
            const uploaded = this.request.files?.file as { filepath?: string; size?: number; originalFilename?: string; name?: string } | undefined;
            if (!uploaded?.filepath) throw new CollectForbiddenError('缺少文件');
            const slotId = String(this.args.slotId || this.request.body?.slotId || '');
            const filename = String(this.args.filename || this.request.body?.filename || uploaded.originalFilename || uploaded.name || 'file');
            const input = {
                request,
                uid: this.user._id,
                slotId,
                originalName: filename,
                size: Number(uploaded.size || 0),
                tempPath: uploaded.filepath,
            };
            const result = operation === 'replace_file'
                ? await replaceFile({ ...input, fileId: String(this.args.fileId || this.request.body?.fileId || '') })
                : await putStudentFile(input);
            await OplogModel.log(this, operation === 'replace_file' ? 'collect.replace' : 'collect.upload', {
                requestId: String(request._id),
                fileId: result.file.fileId,
                size: result.file.size,
                sha256: result.file.sha256,
            });
            this.response.body = { ok: true, fileId: result.file.fileId, size: result.file.size };
            return;
        }
        if (operation === 'delete_file') {
            const fileId = String(this.args.fileId || this.request.body?.fileId || '');
            await deleteCurrentFile(request, this.user._id, fileId);
            await OplogModel.log(this, 'collect.delete_file', { requestId: String(request._id), fileId });
            this.response.body = { ok: true, fileId };
            return;
        }
        if (operation === 'confirm') {
            const submission = await confirmSubmit(request, this.user._id);
            await OplogModel.log(this, 'collect.confirm', {
                requestId: String(request._id),
                fileCount: submission.currentFiles.length,
            });
            this.response.body = { ok: true, submitted: true };
            return;
        }
        throw new CollectForbiddenError('未知操作');
    }
}

class CollectFileDownloadHandler extends CollectBaseHandler {
    @param('id', Types.ObjectId)
    @param('fileId', Types.String)
    async get(_domainId: string, id: ObjectId, fileId: string) {
        const request = await getRequest(domainIdOf(this), id);
        if (request.status === 'draft' || request.status === 'archived') throw new CollectNotFoundError();
        const file = await getFileForDownload(request, actorOf(this), fileId);
        const identity = await lookupStudentIdentity(request.domainId, file.uid);
        const assignedName = await assignedDownloadName(request, file, identity);
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        await OplogModel.log(this, 'collect.view_file', {
            requestId: String(request._id),
            fileId: file.fileId,
            size: file.size,
            ownerUid: file.uid,
        });
        this.response.redirect = await StorageModel.signDownloadLink(file.storagePath, assignedName, false, 'user');
    }
}

class CollectPendingApiHandler extends CollectBaseHandler {
    async get() {
        if (this.user._id <= 1) {
            this.response.body = { count: 0, docs: [] };
            return;
        }
        const docs = await listPendingForUser(domainIdOf(this), this.user._id);
        this.response.body = {
            count: docs.length,
            docs: docs.map((doc) => ({ _id: String(doc._id), title: doc.title, dueAt: doc.dueAt.toISOString() })),
        };
    }
}

class AdminCollectListHandler extends CollectBaseHandler {
    async prepare() {
        await super.prepare();
        if (!canCreateCollect(this.user)) throw new PermissionError(PERM.PERM_CREATE_COLLECT);
    }

    @param('page', Types.Int, true)
    @param('limit', Types.Int, true)
    @param('status', Types.String, true)
    async get(_domainId?: string, page?: number, limit?: number, status?: string) {
        const domainId = domainIdOf(this);
        const actor = actorOf(this);
        const rawQuery = this.request?.query as Record<string, unknown> | undefined;
        const resolvedPage = parseOptionalPositiveInt(page ?? rawQuery?.page, 1);
        const resolvedLimit = parseOptionalPositiveInt(limit ?? rawQuery?.limit, ADMIN_COLLECT_DEFAULT_PAGE_SIZE);
        const resolvedStatus = parseCollectListStatusFilter(status ?? rawQuery?.status);
        const [catalog, pageResult] = await Promise.all([
            loadSchoolsCatalog(domainId),
            listRequestsForTeacherPage(domainId, actor, {
                page: resolvedPage,
                limit: resolvedLimit,
                status: resolvedStatus,
            }),
        ]);
        const schoolName = new Map(catalog.schools.map((row) => [row._id, row.name]));
        const byId = await summarizeRequestsForAdminList(domainId, pageResult.docs);
        this.response.template = 'admin_collect.html';
        this.response.body = {
            schools: catalog.schools,
            canCreate: canCreateCollect(this.user),
            canCreateSigning: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
            page: pageResult.page,
            limit: pageResult.limit,
            total: pageResult.total,
            pageCount: pageResult.pageCount,
            status: pageResult.status,
            requests: pageResult.docs.map((doc) => {
                const extra = byId.get(String(doc._id));
                return {
                    ...serializeRequest(doc, {
                        hasSubmissions: extra?.hasSubmissions === true,
                        hasFiles: extra?.hasFiles === true,
                        canEdit: canEditCollect(actor, doc),
                        schoolName: schoolName.get(String(doc.schoolId)),
                    }),
                    submitted: extra?.submitted || 0,
                    total: extra?.total || 0,
                };
            }),
        };
    }

    @param('id', Types.ObjectId, true)
    async postPublish(_domainId: string, id?: ObjectId) {
        return this.applyListPost(id, 'publish');
    }

    @param('id', Types.ObjectId, true)
    async postClose(_domainId: string, id?: ObjectId) {
        return this.applyListPost(id, 'close');
    }

    @param('id', Types.ObjectId, true)
    async postReopen(_domainId: string, id?: ObjectId) {
        return this.applyListPost(id, 'reopen');
    }

    @param('id', Types.ObjectId, true)
    async postArchive(_domainId: string, id?: ObjectId) {
        return this.applyListPost(id, 'archive');
    }

    @param('id', Types.ObjectId, true)
    async postDelete(_domainId: string, id?: ObjectId) {
        return this.applyListPost(id, 'delete');
    }

    async applyListPost(id: ObjectId | undefined, operation: string) {
        const domainId = domainIdOf(this);
        const actor = actorOf(this);
        if (!id) throw new CollectNotFoundError();
        const current = await getRequest(domainId, id);
        await assertCanViewCollectOrHide(this.user, current, domainId, '无权查看该收集');
        if (operation === 'publish') {
            const published = await publishRequest(domainId, id, actor, current.revision);
            const audience = await resolveAudience(published.domainId, published.schoolId, published.groupIds);
            await notifyUids(audience.map((row) => row.boundUserId), published.title, collectUrl(this, published._id));
            await OplogModel.log(this, 'collect.publish', { requestId: String(id), assigneeCount: audience.length });
            this.back();
            return;
        }
        if (operation === 'close') {
            await closeRequest(domainId, id, actor, current.revision);
            await OplogModel.log(this, 'collect.close', { requestId: String(id) });
            this.back();
            return;
        }
        if (operation === 'reopen') {
            await reopenRequest(domainId, id, actor, current.revision);
            await OplogModel.log(this, 'collect.reopen', { requestId: String(id) });
            this.back();
            return;
        }
        if (operation === 'archive') {
            await archiveRequest(domainId, id, actor, current.revision);
            await OplogModel.log(this, 'collect.archive', { requestId: String(id) });
            this.back();
            return;
        }
        if (operation === 'delete') {
            await deleteRequestIfEmpty(domainId, id, actor, current.revision);
            await OplogModel.log(this, 'collect.delete', { requestId: String(id) });
            this.response.redirect = this.url('admin_collect');
            return;
        }
        throw new CollectForbiddenError('未知操作');
    }
}

class AdminCollectEditHandler extends CollectBaseHandler {
    async prepare() {
        await super.prepare();
        if (!canCreateCollect(this.user)) throw new PermissionError(PERM.PERM_CREATE_COLLECT);
    }

    @param('id', Types.ObjectId, true)
    @param('fromCourse', Types.ObjectId, true)
    @param('chapter', Types.Int, true)
    async get(_domainId: string, id?: ObjectId, fromCourse?: ObjectId, chapter?: number) {
        const domainId = domainIdOf(this);
        const actor = actorOf(this);
        let requestView = null as ReturnType<typeof serializeRequest> | null;
        let hasSubmissions = false;
        let hasFiles = false;
        let savedGroupIds: ObjectId[] = [];
        let attachedCourseId: ObjectId | null = null;
        if (id) {
            const request = await getRequest(domainId, id);
            if (collectKind(request) === 'signing') {
                this.response.redirect = this.url('admin_collect_sign', { id });
                return;
            }
            await assertCanViewCollectOrHide(this.user, request, domainId, '无权查看该收集');
            savedGroupIds = request.groupIds;
            attachedCourseId = request.courseRef?.courseId ?? null;
            const [submitted, file] = await Promise.all([
                submissionsColl.findOne({ domainId, requestId: request._id, status: 'submitted' }),
                filesColl.findOne({ domainId, requestId: request._id }),
            ]);
            hasSubmissions = !!submitted;
            hasFiles = !!file || !!submitted;
            requestView = serializeRequest(request, {
                hasSubmissions,
                hasFiles,
                canEdit: canEditCollect(actor, request),
            });
        }
        const [catalog, prefill] = await Promise.all([
            loadCatalog(domainId, actor, attachedCourseId),
            coursePrefill(domainId, actor, fromCourse ? String(fromCourse) : '', chapter != null ? String(chapter) : ''),
        ]);
        // Create has no saved ids, so course prefill must be in the selector to be unchecked.
        // Edit ignores fromCourse and only unions this collect's saved ids.
        const editorGroupIds = id
            ? savedGroupIds
            : parseGroupIdList('groupIds', prefill.prefillGroupIds);
        // Selector only. Schools stay the full catalog. Missing ids have no schoolId.
        const groups = await listCollectEditorGroups(domainId, actor, editorGroupIds);
        this.response.template = 'admin_collect_edit.html';
        this.response.body = {
            ...catalog,
            groups,
            request: requestView,
            hasSubmissions,
            hasFiles,
            canEdit: requestView ? requestView.canEdit : canCreateCollect(this.user),
            ...prefill,
        };
    }

    @param('id', Types.ObjectId, true)
    async postCreate(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'create');
    }

    @param('id', Types.ObjectId, true)
    async postUpdate(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'update');
    }

    @param('id', Types.ObjectId, true)
    async postPublish(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'publish');
    }

    @param('id', Types.ObjectId, true)
    async postClose(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'close');
    }

    @param('id', Types.ObjectId, true)
    async postReopen(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'reopen');
    }

    @param('id', Types.ObjectId, true)
    async postArchive(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'archive');
    }

    @param('id', Types.ObjectId, true)
    async postDelete(_domainId: string, id?: ObjectId) {
        return this.applyEditPost(id, 'delete');
    }

    async applyEditPost(id: ObjectId | undefined, operation: 'create' | 'update' | 'publish' | 'close' | 'reopen' | 'archive' | 'delete') {
        const domainId = domainIdOf(this);
        const body = this.request.body || {};
        if (operation === 'close' || operation === 'reopen' || operation === 'archive' || operation === 'delete') {
            if (!id) throw new CollectNotFoundError();
            const current = await getRequest(domainId, id);
            await assertCanViewCollectOrHide(this.user, current, domainId, '无权查看该收集');
            const revision = Number(body.revision || current.revision);
            if (operation === 'close') {
                await closeRequest(domainId, id, actorOf(this), revision);
                await OplogModel.log(this, 'collect.close', { requestId: String(id) });
                this.back();
                return;
            }
            if (operation === 'reopen') {
                await reopenRequest(domainId, id, actorOf(this), revision);
                await OplogModel.log(this, 'collect.reopen', { requestId: String(id) });
                this.back();
                return;
            }
            if (operation === 'archive') {
                await archiveRequest(domainId, id, actorOf(this), revision);
                await OplogModel.log(this, 'collect.archive', { requestId: String(id) });
                this.back();
                return;
            }
            await deleteRequestIfEmpty(domainId, id, actorOf(this), revision);
            await OplogModel.log(this, 'collect.delete', { requestId: String(id) });
            this.response.redirect = this.url('admin_collect');
            return;
        }
        const title = String(body.title || '');
        const description = String(body.description || '');
        const dueAt = parseCollectDueAt(body.dueAt);
        const schoolId = String(body.schoolId || '');
        const groupIds = parseObjectIdList(body.groupIds);
        const slots = parseSlotsJson(body.slots);
        const maxFileBytes = Number(body.maxFileBytes);
        const maxTotalBytes = Number(body.maxTotalBytes);
        const maxFiles = Number(body.maxFiles);
        const courseId = String(body.courseId || '').trim();
        const chapterToken = body.chapterId;
        let courseRef: { courseId: string; chapterId?: number } | null = null;
        if (courseId) {
            if (chapterToken === '' || chapterToken == null) {
                courseRef = { courseId };
            } else {
                const chapterId = Number(chapterToken);
                if (!Number.isInteger(chapterId) || chapterId < 1) throw new CollectForbiddenError('课程章节不合法');
                courseRef = { courseId, chapterId };
            }
        }
        const actor = actorOf(this);
        let current: CollectRequestDoc | null = null;
        if (id) {
            if (operation !== 'update' && operation !== 'publish') throw new CollectForbiddenError('未知操作');
            current = await getRequest(domainId, id);
            await assertCanViewCollectOrHide(this.user, current, domainId, '无权查看该收集');
        }
        const requireCourseExamComplete = parseRequireCourseExamComplete(body.requireCourseExamComplete);
        const parsedCourseRefObj = courseRef
            ? { courseId: new ObjectId(courseId), ...(courseRef.chapterId !== undefined ? { chapterId: courseRef.chapterId } : {}) }
            : null;
        await assertCourseRefAttachable(domainId, actor, current?.courseRef ?? null, parsedCourseRefObj);
        await assertCanEnableRequireCourseExamComplete(
            domainId,
            parsedCourseRefObj,
            requireCourseExamComplete,
        );
        const patch: CreateCollectRequestInput & UpdateCollectRequestPatch = {
            collaboratorUids: body.collaboratorUids ?? [],
            title,
            description,
            dueAt,
            schoolId,
            groupIds,
            slots,
            maxFileBytes,
            maxTotalBytes,
            maxFiles,
            courseRef,
            requireCourseExamComplete,
            fileNameTemplate: body.fileNameTemplate,
            packLayout: body.packLayout,
        };

        let saved: CollectRequestDoc;
        if (!id) {
            saved = await createRequest(domainId, this.user._id, patch, actorOf(this));
            await OplogModel.log(this, 'collect.create', { requestId: String(saved._id) });
            if (operation !== 'publish') {
                this.response.redirect = this.url('admin_collect_edit', { id: saved._id });
                return;
            }
        } else {
            saved = await updateRequest(domainId, id, actorOf(this), Number(body.revision), patch);
            if (operation === 'update') {
                await OplogModel.log(this, 'collect.update', { requestId: String(id), revision: saved.revision });
                this.back();
                return;
            }
        }
        const published = await publishRequest(domainId, saved._id, actorOf(this), saved.revision);
        const audience = await resolveAudience(published.domainId, published.schoolId, published.groupIds);
        await notifyUids(audience.map((row) => row.boundUserId), published.title, collectUrl(this, published._id));
        await OplogModel.log(this, 'collect.publish', { requestId: String(published._id), assigneeCount: audience.length });
        this.response.redirect = this.url('admin_collect_stats', { id: published._id });
    }
}

class AdminCollectStatsHandler extends CollectBaseHandler {
    async prepare() {
        await super.prepare();
        if (!canCreateCollect(this.user)) throw new PermissionError(PERM.PERM_CREATE_COLLECT);
    }

    @param('id', Types.ObjectId)
    async get(_domainId: string, id: ObjectId) {
        const request = await getRequest(domainIdOf(this), id);
        if (collectKind(request) === 'signing') {
                this.response.redirect = this.url('admin_collect_sign', { id });
                return;
            }
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权查看该收集');
        const [rows, file] = await Promise.all([
            listProgress(request),
            filesColl.findOne({ domainId: request.domainId, requestId: request._id }),
        ]);
        const canEdit = canEditCollect(this.user, request);
        const submitted = rows.some((row) => row.status === 'submitted');
        const hasFiles = !!file || submitted;
        const historyDocs = await filesColl
            .find({ domainId: request.domainId, requestId: request._id, current: false })
            .sort({ createdAt: -1, _id: -1 })
            .toArray();
        const historyByUid = new Map<number, typeof historyDocs>();
        for (const historyFile of historyDocs) {
            const list = historyByUid.get(historyFile.uid) || [];
            list.push(historyFile);
            historyByUid.set(historyFile.uid, list);
        }
        this.response.template = 'admin_collect_stats.html';
        this.response.body = {
            request: serializeRequest(request, { canEdit, hasFiles }),
            canEdit,
            hasFiles,
            canNudge: request.status === 'published' || request.status === 'closed',
            canPack: true,
            rows: rows.map((row) => ({
                uid: row.uid,
                studentId: row.studentId,
                realName: row.realName,
                status: row.status === 'submitted' ? 'submitted' : 'missing',
                submittedAt: row.submittedAt ? row.submittedAt.toISOString() : null,
                leftGroup: row.leftGroup,
                files: row.currentFiles.map((currentFile) => ({
                    ...currentFile,
                    originalName: currentFile.originalName,
                    assignedName: assignedNameForFile(
                        request,
                        { uid: row.uid, studentId: row.studentId, realName: row.realName },
                        { title: slotTitleOf(request, currentFile.slotId) },
                        currentFile,
                        fileIndexInSlot(row.currentFiles, currentFile.slotId, currentFile.fileId),
                    ),
                    duplicateCount: currentFile.duplicateCount,
                    duplicateStudentIds: currentFile.duplicateStudentIds,
                    url: this.url('admin_collect_file', { id: request._id, fileId: currentFile.fileId }),
                })),
                history: (historyByUid.get(row.uid) || []).map((historyFile) => ({
                    slotId: historyFile.slotId,
                    fileId: historyFile.fileId,
                    originalName: historyFile.originalName,
                    size: historyFile.size,
                    version: historyFile.version,
                    url: this.url('admin_collect_file', { id: request._id, fileId: historyFile.fileId }),
                })),
            })),
        };
    }

    @param('id', Types.ObjectId)
    async postNudge(_domainId: string, id: ObjectId) {
        const request = await getRequest(domainIdOf(this), id);
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权查看该收集');
        const count = await nudgeUnsubmitted(request, actorOf(this), async (uids, current) => {
            await MessageModel.send(1, uids, `请在截止前提交「${current.title}」的文件\n${this.url('collect_detail', { id })}`, MessageModel.FLAG_UNREAD);
        });
        await OplogModel.log(this, 'collect.nudge', { requestId: String(id), count });
        this.back();
    }

    @param('id', Types.ObjectId)
    async postArchive(_domainId: string, id: ObjectId) {
        const request = await getRequest(domainIdOf(this), id);
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权查看该收集');
        await archiveRequest(request.domainId, id, actorOf(this), request.revision);
        await OplogModel.log(this, 'collect.archive', { requestId: String(id) });
        this.back();
    }

    @param('id', Types.ObjectId)
    async postDelete(_domainId: string, id: ObjectId) {
        const request = await getRequest(domainIdOf(this), id);
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权查看该收集');
        await deleteRequestIfEmpty(request.domainId, id, actorOf(this), request.revision);
        await OplogModel.log(this, 'collect.delete', { requestId: String(id) });
        this.response.redirect = this.url('admin_collect');
    }
}

class AdminCollectPackHandler extends CollectBaseHandler {
    @param('id', Types.ObjectId)
    async get(_domainId: string, id: ObjectId) {
        const request = await getRequest(domainIdOf(this), id);
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权打包');
        const { entries, missing } = await listPackEntries(request);
        const signed = await Promise.all(entries.map(async (entry) => {
            const url = await StorageModel.signDownloadLink(entry.storagePath, entry.assignedName, false, 'user');
            return { name: entry.name, url };
        }));
        const submittedRows = listSubmittedCsvRows(entries);
        await OplogModel.log(this, 'collect.pack_download', {
            requestId: String(id),
            fileCount: signed.length,
            totalSize: entries.reduce((sum, row) => sum + row.size, 0),
        });
        this.response.body = {
            entries: signed,
            csv: buildMissingCsv(missing),
            submittedCsv: buildSubmittedCsv(submittedRows),
            manifest: buildManifest(entries),
        };
    }
}

class AdminCollectFileDownloadHandler extends CollectBaseHandler {
    @param('id', Types.ObjectId)
    @param('fileId', Types.String)
    async get(_domainId: string, id: ObjectId, fileId: string) {
        const request = await getRequest(domainIdOf(this), id);
        await assertCanViewCollectOrHide(this.user, request, domainIdOf(this), '无权下载');
        const file = await getFileForDownload(request, actorOf(this), fileId);
        const identity = await lookupStudentIdentity(request.domainId, file.uid);
        const assignedName = await assignedDownloadName(request, file, identity);
        this.response.addHeader('Cache-Control', 'private, no-store');
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
        await OplogModel.log(this, 'collect.view_file', {
            requestId: String(id),
            fileId: file.fileId,
            size: file.size,
            ownerUid: file.uid,
        });
        this.response.redirect = await StorageModel.signDownloadLink(file.storagePath, assignedName, false, 'user');
    }
}

export function applyHandlers(ctx: Context) {
    ctx.Route('collect_pending_api', '/api/collect/pending', CollectPendingApiHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('collect_main', '/collect', CollectListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('collect_create_admin', '/admin/collect/create', AdminCollectEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_collect', '/admin/collect', AdminCollectListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_collect_pack', '/admin/collect/:id/pack', AdminCollectPackHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_collect_file', '/admin/collect/:id/file/:fileId', AdminCollectFileDownloadHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_collect_edit', '/admin/collect/:id/edit', AdminCollectEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_collect_stats', '/admin/collect/:id', AdminCollectStatsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('collect_file', '/collect/:id/file/:fileId', CollectFileDownloadHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('collect_detail', '/collect/:id', CollectDetailHandler, PRIV.PRIV_USER_PROFILE);
}
