/**
 * Task system model — CRUD, assignment lifecycle, graph-based completion check.
 *
 * Most write methods do NOT check permissions — that's the caller's
 * responsibility (handlers use `canModifyTask` from ./auth).
 *
 * Key behaviors:
 *   - Automatic checks and teacher decisions both use `saveProgress` to
 *      store results and advance the assignment state machine.
 *      Honors admin manual overrides (`result.overridden=true`).
 *   - `evaluateGraph` walks the task graph DFS — task complete iff *any*
 *      path from START to END has every internal task-node `done`.
 *   - Admission state machine (admissionMode='quota' only):
 *        pending → qualified → admitted → completed
 *      `admitAssignment` / `unadmitAssignment` toggle the middle hop;
 *      `confirmAssignment` makes it terminal and triggers stay events.
 *   - Qualified is monotone: once qualifiedAt is set, subsequent re-evals
 *      don't clear it. Admin must explicitly cancel the assignment to undo.
 *   - `assignTask` upgrades an existing self-claim to admin-locked when called
 *      with assignedBy !== 0 (admin assign); it does NOT downgrade.
 *   - Cancellation only CASes active, transition-free assignments; it cannot
 *      overwrite a concurrent admission or terminal confirmation.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { localizeError, localizedErrorText, ForbiddenError, NotFoundError, ObjectId, PermissionError, ValidationError } from 'hydrooj';
import type { LocalizedErrorText } from 'hydrooj';
import { userBindModel } from '@hydrooj/krypton-userbind';
import { assignGroupOpsColl, assignmentsColl, auditColl, gpltScoreColl, settingsColl, stayEventsColl, tasksColl } from './db';
import { createTaskBatchCache, isLivePreset, runChecker, taskPointPresets, type TaskBatchCache } from './presets';
import type {
    AssignmentStatus,
    AuditEventType,
    AuditLogDoc,
    DomainSettingsDoc,
    GpltLevel,
    GpltScoreDoc,
    StayEventDoc,
    StoredTask,
    TaskAssignCommitExpectation,
    TaskAssignGroupErrorCode,
    TaskAssignGroupOpDoc,
    TaskAssignGroupOpSummary,
    TaskAssignMode,
    TaskAssignParticipantAction,
    TaskAssignmentTransition,
    TaskAssignmentTransitionOperation,
    TaskAssignmentDoc,
    TaskCheckerContext,
    TaskDoc,
    TaskGraph,
    TaskPointResult,
} from './types';
import { DEFAULT_DOMAIN_SETTINGS, emptyTaskGraph } from './types';

function taskNotFound() {
    return localizeError(new NotFoundError('任务不存在'), '任务不存在');
}

function assignmentNotFound() {
    return localizeError(new NotFoundError('任务分配不存在'), '任务分配不存在');
}

function taskPointNotFound() {
    return localizeError(new NotFoundError('任务点不存在'), '任务点不存在');
}

export type TaskAssignmentTransitionFailureReason = 'assignment_not_found' | 'task_not_found' | 'admission_mode_invalid' | 'assignment_state_changed';

export class TaskAssignmentTransitionError extends Error {
    readonly name = 'TaskAssignmentTransitionError';

    constructor(
        readonly reason: TaskAssignmentTransitionFailureReason,
        message: string,
    ) {
        super(message);
    }
}

function assignmentTransitionError(reason: TaskAssignmentTransitionFailureReason, message: string) {
    return new TaskAssignmentTransitionError(reason, message);
}

export function assertValidTaskAssignMode(value: unknown, field = 'assignMode'): TaskAssignMode {
    if (value === 'self_or_admin' || value === 'admin_only') return value;
    throw new ValidationError(field, null, localizedErrorText`任务参与方式无效，请选择允许自行认领或仅管理员指定`);
}

export function resolveTaskAssignMode(task: Pick<StoredTask, 'assignMode'> | null | undefined): TaskAssignMode {
    if (task?.assignMode === undefined) return 'self_or_admin';
    return assertValidTaskAssignMode(task.assignMode, 'assignMode');
}

export type TaskAssignConflictCode = 'task_inactive' | 'capacity_exceeded' | 'preview_stale';

export interface TaskAssignLiveSnapshot {
    taskIsActive: boolean;
    currentAssignments: number;
    maxAssignments: number | null;
    selectedCount: number;
    newClaimCount: number;
    upgradeFromSelfClaimCount: number;
    alreadyAdminCount: number;
    previewFingerprint: string;
}

export class TaskAssignConflictError extends Error {
    readonly name = 'TaskAssignConflictError';

    constructor(
        readonly code: TaskAssignConflictCode,
        readonly reasons: string[],
        readonly snapshot: TaskAssignLiveSnapshot,
        message?: string,
    ) {
        super(message || reasons[0] || '确认前任务状态或名单已变化，请重新预检并核对后再确认分配。');
    }
}

export interface TaskAssignFingerprintInput {
    domainId: string;
    taskId: string;
    taskIsActive: boolean;
    maxAssignments: number | null;
    currentAssignments: number;
    selectedUids: readonly number[];
    newClaimCount: number;
    upgradeFromSelfClaimCount: number;
    alreadyAdminCount: number;
    skippedSignature?: readonly string[];
}

export function computeTaskAssignPreviewFingerprint(input: TaskAssignFingerprintInput): string {
    const canonical = {
        v: 1,
        domainId: input.domainId,
        taskId: input.taskId,
        taskIsActive: input.taskIsActive,
        maxAssignments: input.maxAssignments,
        currentAssignments: input.currentAssignments,
        selectedUids: [...input.selectedUids].sort((a, b) => a - b),
        newClaimCount: input.newClaimCount,
        upgradeFromSelfClaimCount: input.upgradeFromSelfClaimCount,
        alreadyAdminCount: input.alreadyAdminCount,
        skippedSignature: [...(input.skippedSignature || [])].sort(),
    };
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface AssignTasksBatchBeforeWritePlan {
    task: StoredTask;
    selectedUids: number[];
    currentAssignments: number;
    newClaimCount: number;
    upgradeFromSelfClaimCount: number;
    alreadyAdminCount: number;
}

export interface AssignTasksBatchOptions {
    requireActive?: boolean;
    expectation?: TaskAssignCommitExpectation;
    skippedSignature?: readonly string[];
    beforeWrite?: (plan: AssignTasksBatchBeforeWritePlan) => Promise<void>;
}

export function computeAssignGroupRequestFingerprint(input: {
    domainId: string;
    taskId: string;
    selectedUids: readonly number[];
    groupName: string;
}): string {
    const uniqueSorted = Array.from(new Set(input.selectedUids.filter((u) => Number.isSafeInteger(u) && u > 0))).sort((a, b) => a - b);
    const canonical = {
        v: 1,
        domainId: input.domainId,
        taskId: input.taskId,
        selectedUids: uniqueSorted,
        groupName: input.groupName.trim(),
    };
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export class TaskAssignGroupOpConflictError extends Error {
    readonly name = 'TaskAssignGroupOpConflictError';
    readonly code = 'operation_conflict' as const;

    constructor(
        readonly reasons: string[],
        message?: string,
    ) {
        super(message || reasons[0] || '该操作标识已绑定其他任务、名单或用户组名称，无法复用，请重新预检后再发起新操作。');
    }
}

export interface TaskAssignModelPreview {
    task: StoredTask;
    selectedUids: number[];
    currentAssignments: number;
    maxAssignments: number | null;
    alreadyAdminCount: number;
    upgradeFromSelfClaimCount: number;
    newClaimCount: number;
    completedInSelectionCount: number;
    actionByUid: Map<number, TaskAssignParticipantAction>;
    statusByUid: Map<number, AssignmentStatus>;
    previewFingerprint: string;
}

// ============ Tasks CRUD ============

// The single Hydro process orders claims, rule edits and progress writes per task.
const taskWrites = new Map<string, Promise<void>>();
const assignGroupOpLocks = new Map<string, Promise<void>>();
const staleProgress = { $set: { progressUpdatedAt: null }, $inc: { progressRevision: 1 } };
const progressRules = ['graph', 'isActive', 'countsAsStay', 'admissionMode', 'startDate', 'endDate'] as const;

async function withTaskWrite<T>(domainId: string, taskId: ObjectId, write: () => Promise<T>): Promise<T> {
    const key = `${domainId}:${taskId}`;
    const previous = taskWrites.get(key);
    const current = Promise.withResolvers<void>();
    taskWrites.set(key, current.promise);
    if (previous) await previous;
    try {
        return await write();
    } finally {
        current.resolve();
        if (taskWrites.get(key) === current.promise) taskWrites.delete(key);
    }
}

async function withAssignGroupOpLock<T>(domainId: string, operationId: string, run: () => Promise<T>): Promise<T> {
    const key = `${domainId}:${operationId}`;
    const previous = assignGroupOpLocks.get(key);
    const current = Promise.withResolvers<void>();
    assignGroupOpLocks.set(key, current.promise);
    if (previous) await previous;
    try {
        return await run();
    } finally {
        current.resolve();
        if (assignGroupOpLocks.get(key) === current.promise) assignGroupOpLocks.delete(key);
    }
}

async function getAssignGroupOp(domainId: string, operationId: string): Promise<TaskAssignGroupOpDoc | null> {
    return assignGroupOpsColl.findOne({ domainId, operationId });
}

async function listAssignGroupOpsForTask(
    domainId: string,
    taskId: ObjectId,
    filter: { actorUid?: number; stages?: readonly TaskAssignGroupOpDoc['stage'][] } = {},
    limit = 10,
): Promise<TaskAssignGroupOpDoc[]> {
    const query: Record<string, unknown> = { domainId, taskId };
    if (typeof filter.actorUid === 'number') query.actorUid = filter.actorUid;
    if (filter.stages?.length) query.stage = { $in: [...filter.stages] };
    return assignGroupOpsColl.find(query as any).sort({ updatedAt: -1, createdAt: -1 }).limit(limit).toArray();
}

async function createPendingAssignGroupOp(
    input: Omit<TaskAssignGroupOpDoc, '_id' | 'createdAt' | 'updatedAt'>,
): Promise<TaskAssignGroupOpDoc> {
    const now = new Date();
    const doc: TaskAssignGroupOpDoc = {
        ...input,
        _id: new ObjectId(),
        createdAt: now,
        updatedAt: now,
    };
    try {
        await assignGroupOpsColl.insertOne(doc);
        return doc;
    } catch (error: unknown) {
        if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 11000) {
            throw new TaskAssignGroupOpConflictError(['操作标识已存在，请刷新页面核对已有分配与建组状态。']);
        }
        throw error;
    }
}

async function markAssignGroupOpAssigned(
    domainId: string,
    operationId: string,
    assignedSummary: TaskAssignGroupOpSummary,
): Promise<TaskAssignGroupOpDoc> {
    const updatedAt = new Date();
    const updated = await assignGroupOpsColl.findOneAndUpdate(
        { domainId, operationId },
        {
            $set: {
                stage: 'assigned',
                assignedSummary,
                updatedAt,
            },
        },
        { returnDocument: 'after' },
    );
    if (!updated) throw new Error(`Missing assignGroupOp domain=${domainId} operationId=${operationId}`);
    return updated;
}

async function markAssignGroupOpCreated(
    domainId: string,
    operationId: string,
    createdGroupId: ObjectId,
    memberCount: number,
): Promise<TaskAssignGroupOpDoc> {
    const updatedAt = new Date();
    const updated = await assignGroupOpsColl.findOneAndUpdate(
        { domainId, operationId },
        {
            $set: {
                stage: 'group_created',
                createdGroupId,
                createdGroupMemberCount: memberCount,
                errorCode: null,
                errorReason: null,
                updatedAt,
            },
        },
        { returnDocument: 'after' },
    );
    if (!updated) throw new Error(`Missing assignGroupOp domain=${domainId} operationId=${operationId}`);
    return updated;
}

async function markAssignGroupOpFailed(
    domainId: string,
    operationId: string,
    errorCode: TaskAssignGroupErrorCode,
    errorReason: string,
): Promise<TaskAssignGroupOpDoc> {
    const updatedAt = new Date();
    const updated = await assignGroupOpsColl.findOneAndUpdate(
        { domainId, operationId },
        {
            $set: {
                stage: 'group_failed',
                errorCode,
                errorReason,
                updatedAt,
            },
        },
        { returnDocument: 'after' },
    );
    if (!updated) throw new Error(`Missing assignGroupOp domain=${domainId} operationId=${operationId}`);
    return updated;
}

async function createTask(domainId: string, createdBy: number, task: Partial<TaskDoc>): Promise<ObjectId> {
    const now = new Date();
    const assignMode = task.assignMode === undefined ? 'self_or_admin' : assertValidTaskAssignMode(task.assignMode);
    const doc: StoredTask = {
        _id: new ObjectId(),
        domainId,
        title: task.title || '',
        description: task.description || '',
        tags: task.tags || [],
        graph: task.graph || emptyTaskGraph(),
        access: task.access || { type: 'public' },
        assignMode,
        isActive: task.isActive ?? true,
        startDate: task.startDate || null,
        endDate: task.endDate || null,
        claimStartAt: task.claimStartAt || null,
        claimEndAt: task.claimEndAt || null,
        maxAssignments: task.maxAssignments || null,
        countsAsStay: !!task.countsAsStay,
        admissionMode: task.admissionMode || 'auto',
        quota: typeof task.quota === 'number' ? task.quota : null,
        createdAt: now,
        updatedAt: now,
        createdBy,
    };
    await tasksColl.insertOne(doc);
    return doc._id;
}

function readTask(domainId: string, taskId: ObjectId) {
    return tasksColl.findOne({ domainId, _id: taskId });
}

function countAssignments(domainId: string, taskId: ObjectId) {
    return assignmentsColl.countDocuments({ domainId, taskId, status: { $ne: 'cancelled' } });
}

async function getTask(domainId: string, taskId: ObjectId): Promise<TaskDoc | null> {
    const task = await readTask(domainId, taskId);
    if (!task) return null;
    const currentAssignments = await countAssignments(domainId, taskId);
    return { ...task, currentAssignments };
}

async function listTasks(
    domainId: string,
    filter: any = {},
    page = 1,
    pageSize = 30,
): Promise<{ docs: TaskDoc[]; count: number; page: number; pageSize: number }> {
    const query = { domainId, ...filter };
    const [docs, count] = await Promise.all([
        tasksColl
            .find(query)
            .sort({ _id: -1 })
            .skip((page - 1) * pageSize)
            .limit(pageSize)
            .toArray(),
        tasksColl.countDocuments(query),
    ]);
    const totals = docs.length ? await assignmentsColl.aggregate<{ _id: ObjectId; count: number }>([
        { $match: { domainId, taskId: { $in: docs.map((task) => task._id) }, status: { $ne: 'cancelled' } } },
        { $group: { _id: '$taskId', count: { $sum: 1 } } },
    ]).toArray() : [];
    const byTask = new Map(totals.map(({ _id, count: n }) => [_id.toHexString(), n]));
    return {
        docs: docs.map((task) => ({ ...task, currentAssignments: byTask.get(task._id.toHexString()) ?? 0 })),
        count, page, pageSize,
    };
}

async function updateTask(domainId: string, taskId: ObjectId, update: Partial<TaskDoc>): Promise<void> {
    const { _id: _, currentAssignments: _count, ...rest } = update;
    await withTaskWrite(domainId, taskId, async () => {
        const task = await readTask(domainId, taskId);
        if (!task) throw taskNotFound();
        if (progressRules.some((key) => Object.hasOwn(rest, key) && !isDeepStrictEqual(task[key], rest[key]))) {
            // Invalidate first so an interrupted edit cannot leave new rules with a valid old cache.
            await assignmentsColl.updateMany({ domainId, taskId, status: 'pending' }, staleProgress);
        }
        await tasksColl.updateOne({ domainId, _id: taskId }, { $set: { ...rest, updatedAt: new Date() } });
    });
}

async function deleteTask(domainId: string, taskId: ObjectId): Promise<void> {
    await withTaskWrite(domainId, taskId, async () => {
        await tasksColl.deleteOne({ domainId, _id: taskId });
        await assignmentsColl.deleteMany({ domainId, taskId });
        await auditColl.deleteMany({ domainId, taskId });
    });
}

async function cloneTask(domainId: string, sourceId: ObjectId, actorUid: number, graph: TaskGraph): Promise<ObjectId | null> {
    if (graph == null) throw new TypeError('cloneTask requires a normalized graph');
    const src = await readTask(domainId, sourceId);
    if (!src) return null;
    return createTask(domainId, actorUid, {
        title: `${src.title} (副本)`,
        description: src.description,
        tags: src.tags,
        graph,
        access: src.access,
        assignMode: resolveTaskAssignMode(src),
        isActive: false,
        startDate: null,
        endDate: null,
        claimStartAt: null,
        claimEndAt: null,
        maxAssignments: src.maxAssignments,
        countsAsStay: src.countsAsStay,
        admissionMode: src.admissionMode,
        quota: src.quota,
    });
}

// ============ Assignment lifecycle ============

const BATCH_CHECK_CONCURRENCY = 8;
const BATCH_IN_CHUNK_SIZE = 5000;
const BATCH_WRITE_CHUNK_SIZE = 1000;
const STUDENT_LOOKUP_PRESETS = new Set([
    'group_membership',
    'enrollment_year',
    'bound_to_userbind',
    'pat_specific_exam',
    'pat_any_score',
    'gplt_specific_year',
    'gplt_any_score',
    'csp_specific_round',
    'csp_any_score',
    'cacc_specific_year',
    'cacc_any_year',
]);

function createBatchCacheIfAvailable(): TaskBatchCache | undefined {
    return typeof createTaskBatchCache === 'function' ? createTaskBatchCache() : undefined;
}

function taskUsesStudentLookup(task: StoredTask): boolean {
    return (task.graph?.nodes || []).some(
        (node) => node.type === 'task' && !!node.presetId && STUDENT_LOOKUP_PRESETS.has(node.presetId),
    );
}

async function assignTask(
    domainId: string, taskId: ObjectId, userId: number, assignedBy: number, note = '',
    authorize?: (task: StoredTask) => void | Promise<void>,
): Promise<ObjectId> {
    return withTaskWrite(domainId, taskId, async () => {
        const task = await readTask(domainId, taskId);
        if (!task) throw taskNotFound();
        await authorize?.(task);
        return assignInsideTask(task, userId, assignedBy, note);
    });
}

function formatCapacityLabel(value: number | null): string {
    return value === null ? '不限' : `${value} 人`;
}

function describeAssignPreviewDrift(
    expectation: TaskAssignCommitExpectation,
    live: TaskAssignLiveSnapshot,
): string[] {
    const reasons: string[] = [];
    if (expectation.expectedCurrentAssignments !== undefined && expectation.expectedCurrentAssignments !== live.currentAssignments) {
        reasons.push(`当前任务有效认领数已由 ${expectation.expectedCurrentAssignments} 人变为 ${live.currentAssignments} 人。`);
    }
    if (expectation.expectedMaxAssignments !== undefined && expectation.expectedMaxAssignments !== live.maxAssignments) {
        reasons.push(`任务认领上限已由 ${formatCapacityLabel(expectation.expectedMaxAssignments)}变为 ${formatCapacityLabel(live.maxAssignments)}。`);
    }
    if (expectation.expectedSelectedCount !== undefined && expectation.expectedSelectedCount !== live.selectedCount) {
        reasons.push(`本次选中去重名单已由 ${expectation.expectedSelectedCount} 人变为 ${live.selectedCount} 人。`);
    }
    if (expectation.expectedNewClaimCount !== undefined && expectation.expectedNewClaimCount !== live.newClaimCount) {
        reasons.push(`实际新增认领人数已由 ${expectation.expectedNewClaimCount} 人变为 ${live.newClaimCount} 人。`);
    }
    if (expectation.expectedUpgradeCount !== undefined && expectation.expectedUpgradeCount !== live.upgradeFromSelfClaimCount) {
        reasons.push(`自领转管理员分配人数已由 ${expectation.expectedUpgradeCount} 人变为 ${live.upgradeFromSelfClaimCount} 人。`);
    }
    if (expectation.expectedAlreadyAdminCount !== undefined && expectation.expectedAlreadyAdminCount !== live.alreadyAdminCount) {
        reasons.push(`已是管理员分配人数已由 ${expectation.expectedAlreadyAdminCount} 人变为 ${live.alreadyAdminCount} 人。`);
    }
    if (!reasons.length) {
        reasons.push('确认前目标名单成员或任务参与状态已发生变化，请重新预检并核对名单后再确认分配。');
    }
    return reasons;
}

async function previewTaskAssignments(
    domainId: string,
    taskId: ObjectId,
    userIds: readonly number[],
    skippedSignature: readonly string[] = [],
): Promise<TaskAssignModelPreview> {
    const task = await readTask(domainId, taskId);
    if (!task) throw taskNotFound();
    const seen = new Set<number>();
    const selectedUids: number[] = [];
    for (const uid of userIds) {
        if (!Number.isSafeInteger(uid) || uid <= 0 || seen.has(uid)) continue;
        seen.add(uid);
        selectedUids.push(uid);
    }
    selectedUids.sort((a, b) => a - b);

    const [currentAssignments, existingByUid] = await Promise.all([
        countAssignments(domainId, taskId),
        (async () => {
            const map = new Map<number, Pick<TaskAssignmentDoc, '_id' | 'userId' | 'canCancel' | 'status'>>();
            for (let offset = 0; offset < selectedUids.length; offset += BATCH_IN_CHUNK_SIZE) {
                const slice = selectedUids.slice(offset, offset + BATCH_IN_CHUNK_SIZE);
                const found = await assignmentsColl
                    .find(
                        { domainId, taskId, userId: { $in: slice }, status: { $ne: 'cancelled' } },
                        { projection: { _id: 1, userId: 1, canCancel: 1, status: 1 } },
                    )
                    .toArray();
                for (const doc of found) map.set(doc.userId, doc);
            }
            return map;
        })(),
    ]);

    let alreadyAdminCount = 0;
    let upgradeFromSelfClaimCount = 0;
    let newClaimCount = 0;
    let completedInSelectionCount = 0;
    const actionByUid = new Map<number, TaskAssignParticipantAction>();
    const statusByUid = new Map<number, AssignmentStatus>();

    for (const uid of selectedUids) {
        const existing = existingByUid.get(uid);
        if (!existing) {
            newClaimCount += 1;
            actionByUid.set(uid, 'new');
            continue;
        }
        statusByUid.set(uid, existing.status);
        if (existing.status === 'completed') completedInSelectionCount += 1;
        if (existing.canCancel) {
            upgradeFromSelfClaimCount += 1;
            actionByUid.set(uid, 'upgrade_self_claim');
        } else {
            alreadyAdminCount += 1;
            actionByUid.set(uid, 'already_admin');
        }
    }

    const previewFingerprint = computeTaskAssignPreviewFingerprint({
        domainId,
        taskId: taskId.toHexString(),
        taskIsActive: task.isActive !== false,
        maxAssignments: task.maxAssignments ?? null,
        currentAssignments,
        selectedUids,
        newClaimCount,
        upgradeFromSelfClaimCount,
        alreadyAdminCount,
        skippedSignature,
    });

    return {
        task,
        selectedUids,
        currentAssignments,
        maxAssignments: task.maxAssignments ?? null,
        alreadyAdminCount,
        upgradeFromSelfClaimCount,
        newClaimCount,
        completedInSelectionCount,
        actionByUid,
        statusByUid,
        previewFingerprint,
    };
}

async function assignTasksBatch(
    domainId: string,
    taskId: ObjectId,
    userIds: readonly number[],
    assignedBy: number,
    note = '',
    authorize?: (task: StoredTask) => void | Promise<void>,
    options?: AssignTasksBatchOptions,
): Promise<{
    total: number;
    created: number;
    upgraded: number;
    unchanged: number;
    assignmentIds: ObjectId[];
    currentAssignments?: number;
}> {
    const uniqueUids: number[] = [];
    const seen = new Set<number>();
    for (const uid of userIds) {
        if (!Number.isSafeInteger(uid) || uid <= 0 || seen.has(uid)) continue;
        seen.add(uid);
        uniqueUids.push(uid);
    }
    const expectation = options?.expectation;
    if (!uniqueUids.length && !authorize && !expectation && !options?.requireActive) {
        return { total: 0, created: 0, upgraded: 0, unchanged: 0, assignmentIds: [] };
    }
    return withTaskWrite(domainId, taskId, async () => {
        const task = await readTask(domainId, taskId);
        if (!task) throw taskNotFound();
        await authorize?.(task);
        if (assignedBy === 0 && resolveTaskAssignMode(task) === 'admin_only') {
            throw new ValidationError('tid', null, localizedErrorText`该任务仅允许管理员指定参与，不支持自行认领`);
        }

        const existingByUid = new Map<number, Pick<TaskAssignmentDoc, '_id' | 'userId' | 'canCancel' | 'note'>>();
        for (let offset = 0; offset < uniqueUids.length; offset += BATCH_IN_CHUNK_SIZE) {
            const slice = uniqueUids.slice(offset, offset + BATCH_IN_CHUNK_SIZE);
            const found = await assignmentsColl
                .find(
                    { domainId, taskId, userId: { $in: slice }, status: { $ne: 'cancelled' } },
                    { projection: { _id: 1, userId: 1, canCancel: 1, note: 1 } },
                )
                .toArray();
            for (const doc of found) existingByUid.set(doc.userId, doc);
        }

        const toUpgrade: Array<Pick<TaskAssignmentDoc, '_id' | 'userId' | 'canCancel' | 'note'>> = [];
        const toInsertUids: number[] = [];
        for (const uid of uniqueUids) {
            const existing = existingByUid.get(uid);
            if (existing) {
                if (assignedBy !== 0 && existing.canCancel) toUpgrade.push(existing);
            } else {
                toInsertUids.push(uid);
            }
        }
        const alreadyAdminCount = existingByUid.size - toUpgrade.length;

        const mustCheckActive = assignedBy !== 0 || !!options?.requireActive || !!expectation;
        const isTaskInactive = task.isActive === false;
        const needCurrentCount = !!expectation || (!!task.maxAssignments && toInsertUids.length > 0);
        const currentCount = needCurrentCount ? await countAssignments(domainId, taskId) : null;

        if (expectation) {
            const liveCurrentAssignments = currentCount!;
            const liveFingerprint = computeTaskAssignPreviewFingerprint({
                domainId,
                taskId: taskId.toHexString(),
                taskIsActive: !isTaskInactive,
                maxAssignments: task.maxAssignments ?? null,
                currentAssignments: liveCurrentAssignments,
                selectedUids: uniqueUids,
                newClaimCount: toInsertUids.length,
                upgradeFromSelfClaimCount: toUpgrade.length,
                alreadyAdminCount,
                skippedSignature: options?.skippedSignature ?? expectation.skippedSignature ?? [],
            });
            const liveSnapshot: TaskAssignLiveSnapshot = {
                taskIsActive: !isTaskInactive,
                currentAssignments: liveCurrentAssignments,
                maxAssignments: task.maxAssignments ?? null,
                selectedCount: uniqueUids.length,
                newClaimCount: toInsertUids.length,
                upgradeFromSelfClaimCount: toUpgrade.length,
                alreadyAdminCount,
                previewFingerprint: liveFingerprint,
            };
            if (isTaskInactive) {
                const message = '该任务已停用，无法继续分配参与人，请先启用任务后再操作。';
                throw new TaskAssignConflictError('task_inactive', [message], liveSnapshot, message);
            }
            if (task.maxAssignments && toInsertUids.length > 0 && liveCurrentAssignments + toInsertUids.length > task.maxAssignments) {
                const remaining = Math.max(0, task.maxAssignments - liveCurrentAssignments);
                const driftReasons = liveFingerprint !== expectation.previewFingerprint ? describeAssignPreviewDrift(expectation, liveSnapshot) : [];
                const capMessage = `本次实际新增 ${toInsertUids.length} 人，分配后有效认领数将达到 ${liveCurrentAssignments + toInsertUids.length} 人，超过任务认领上限 ${task.maxAssignments} 人（当前剩余 ${remaining} 个名额）。系统未执行截断分配，请重新预检并核对名单。`;
                const reasons = [...driftReasons, capMessage];
                const summary =
                    driftReasons.length > 0
                        ? `确认前任务人数或上限已变化，且本次新增超出认领上限（剩余 ${remaining} 个名额）。系统未执行截断分配，请重新核对名单。`
                        : capMessage;
                throw new TaskAssignConflictError('capacity_exceeded', reasons, liveSnapshot, summary);
            }
            if (liveFingerprint !== expectation.previewFingerprint) {
                const reasons = describeAssignPreviewDrift(expectation, liveSnapshot);
                throw new TaskAssignConflictError(
                    'preview_stale',
                    reasons,
                    liveSnapshot,
                    `确认前任务状态或名单已变化，请核对最新预检结果后再确认分配：${reasons.join(' ')}`,
                );
            }
        } else {
            if (mustCheckActive && isTaskInactive) {
                throw new ValidationError('tid', null, localizedErrorText`该任务已停用，无法继续分配参与人，请先启用任务后再操作。`);
            }
            if (task.maxAssignments && toInsertUids.length > 0 && currentCount! + toInsertUids.length > task.maxAssignments) {
                throw new ValidationError('tid', null, localizedErrorText`该任务认领数已满`);
            }
        }

        if (!uniqueUids.length) {
            return {
                total: 0,
                created: 0,
                upgraded: 0,
                unchanged: 0,
                assignmentIds: [],
                ...(currentCount !== null ? { currentAssignments: currentCount } : {}),
            };
        }

        if (options?.beforeWrite) {
            await options.beforeWrite({
                task,
                selectedUids: uniqueUids,
                currentAssignments: currentCount ?? (await countAssignments(domainId, taskId)),
                newClaimCount: toInsertUids.length,
                upgradeFromSelfClaimCount: toUpgrade.length,
                alreadyAdminCount,
            });
        }

        for (let offset = 0; offset < toUpgrade.length; offset += BATCH_WRITE_CHUNK_SIZE) {
            const slice = toUpgrade.slice(offset, offset + BATCH_WRITE_CHUNK_SIZE);
            await assignmentsColl.bulkWrite(
                slice.map((existing) => ({
                    updateOne: {
                        filter: { _id: existing._id },
                        update: { $set: { canCancel: false, assignedBy, note: note || existing.note } },
                    },
                })),
                { ordered: false },
            );
        }

        const now = new Date();
        const insertedByUid = new Map<number, ObjectId>();
        const newDocs: TaskAssignmentDoc[] = toInsertUids.map((userId) => {
            const _id = new ObjectId();
            insertedByUid.set(userId, _id);
            return {
                _id,
                domainId,
                taskId,
                userId,
                assignedBy,
                assignedAt: now,
                canCancel: assignedBy === 0,
                status: 'pending',
                completedAt: null,
                progress: {},
                progressUpdatedAt: null,
                note,
                qualifiedAt: null,
                admittedAt: null,
                admittedBy: 0,
                admissionNote: '',
                confirmedAt: null,
                confirmedBy: 0,
            };
        });
        for (let offset = 0; offset < newDocs.length; offset += BATCH_WRITE_CHUNK_SIZE) {
            const slice = newDocs.slice(offset, offset + BATCH_WRITE_CHUNK_SIZE);
            await assignmentsColl.insertMany(slice, { ordered: true });
        }

        const assignmentIds = uniqueUids.map((uid) => existingByUid.get(uid)?._id ?? insertedByUid.get(uid)!);
        return {
            total: uniqueUids.length,
            created: newDocs.length,
            upgraded: toUpgrade.length,
            unchanged: alreadyAdminCount,
            assignmentIds,
            ...(currentCount !== null ? { currentAssignments: currentCount + newDocs.length } : {}),
        };
    });
}

async function assignInsideTask(task: StoredTask, userId: number, assignedBy: number, note: string): Promise<ObjectId> {
    const { domainId, _id: taskId } = task;
    if (assignedBy === 0 && resolveTaskAssignMode(task) === 'admin_only') {
        throw new ValidationError('tid', null, localizedErrorText`该任务仅允许管理员指定参与，不支持自行认领`);
    }
    const existing = await assignmentsColl.findOne({
        domainId,
        taskId,
        userId,
        status: { $ne: 'cancelled' },
    });
    if (existing) {
        // Admin re-assign locks an existing self-claim, but doesn't downgrade.
        if (assignedBy !== 0 && existing.canCancel) {
            await assignmentsColl.updateOne({ _id: existing._id }, { $set: { canCancel: false, assignedBy, note: note || existing.note } });
        }
        return existing._id;
    }
    if (task.maxAssignments && await countAssignments(domainId, taskId) >= task.maxAssignments) {
        throw new ValidationError('tid', null, localizedErrorText`该任务认领数已满`);
    }
    const doc: TaskAssignmentDoc = {
        _id: new ObjectId(),
        domainId,
        taskId,
        userId,
        assignedBy,
        assignedAt: new Date(),
        canCancel: assignedBy === 0,
        status: 'pending',
        completedAt: null,
        progress: {},
        progressUpdatedAt: null,
        note,
        qualifiedAt: null,
        admittedAt: null,
        admittedBy: 0,
        admissionNote: '',
        confirmedAt: null,
        confirmedBy: 0,
    };
    await assignmentsColl.insertOne(doc);
    return doc._id;
}

async function cancelAssignment(domainId: string, assignmentId: ObjectId, actorUid: number): Promise<void> {
    const a = await assignmentsColl.findOne({ _id: assignmentId, domainId });
    if (!a) throw assignmentNotFound();
    if (a.userId !== actorUid) throw new PermissionError(localizedErrorText`无权操作`);
    if (!a.canCancel) throw new ForbiddenError(localizedErrorText`该任务由管理员分配，无法取消`);
    if (!['pending', 'qualified', 'admitted'].includes(a.status)) {
        throw new ValidationError('aid', null, localizedErrorText`该状态的任务无法取消`);
    }
    const result = await withTaskWrite(domainId, a.taskId, () => assignmentsColl.updateOne(
        {
            _id: assignmentId,
            domainId,
            taskId: a.taskId,
            userId: actorUid,
            canCancel: true,
            status: a.status,
            $or: [{ admissionTransition: null }, { 'admissionTransition.state': 'complete' }],
        },
        { $set: { status: 'cancelled' } },
    ));
    if (result.matchedCount !== 1) throw new ValidationError('aid', null, localizedErrorText`任务状态已变化，请刷新后重试`);
}

async function getUserAssignments(domainId: string, userId: number, filter: any = {}): Promise<TaskAssignmentDoc[]> {
    return assignmentsColl
        .find({ domainId, userId, ...filter })
        .sort({ _id: -1 })
        .toArray();
}

async function getTaskAssignments(domainId: string, taskId: ObjectId, filter: any = {}): Promise<TaskAssignmentDoc[]> {
    return assignmentsColl.find({ domainId, taskId, ...filter }).toArray();
}

async function getAssignment(domainId: string, assignmentId: ObjectId): Promise<TaskAssignmentDoc | null> {
    return assignmentsColl.findOne({ domainId, _id: assignmentId });
}

// ============ Graph evaluator ============

/**
 * Returns true iff there exists a path from START to END such that every
 * internal `task` node on the path has `progress[node.id].completed === true`.
 *
 * Start/end sentinels are always traversable. Cycles (which shouldn't exist
 * in a valid DAG) are broken by a visited-set; the evaluator runs in O(V+E).
 */
export function evaluateGraph(graph: TaskGraph, progress: Record<string, TaskPointResult>): boolean {
    if (!graph || !graph.nodes?.length) return false;
    const start = graph.nodes.find((n) => n.type === 'start');
    const end = graph.nodes.find((n) => n.type === 'end');
    if (!start || !end) return false;
    if (start.id === end.id) return false; // pathological

    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const adj = new Map<string, string[]>();
    for (const e of graph.edges || []) {
        if (!adj.has(e.from)) adj.set(e.from, []);
        adj.get(e.from)!.push(e.to);
    }

    const visited = new Set<string>();
    function dfs(nodeId: string): boolean {
        if (nodeId === end.id) return true;
        if (visited.has(nodeId)) return false;
        visited.add(nodeId);
        const nexts = adj.get(nodeId) || [];
        for (const nextId of nexts) {
            const nextNode = nodeById.get(nextId);
            if (!nextNode) continue;
            if (nextNode.type === 'task') {
                // Gate: must be done to step through.
                const r = progress[nextNode.id];
                if (!r?.completed) continue;
            }
            if (dfs(nextId)) return true;
        }
        return false;
    }
    return dfs(start.id);
}

// ============ Completion check ============

// Read the rules after the assignment revision and outside any half-applied edit.
// A later edit advances the same revision checked by saveProgress.
async function readProgressTask({ domainId, taskId }: TaskAssignmentDoc) {
    const task = await withTaskWrite(domainId, taskId, () => readTask(domainId, taskId));
    if (!task) throw taskNotFound();
    return task;
}

async function evaluatePoints(
    task: StoredTask,
    assignment: TaskAssignmentDoc,
    liveOnly = false,
    override?: { pointId: string; result: TaskPointResult },
    batchCache?: TaskBatchCache,
) {
    const progress: Record<string, TaskPointResult> = {};
    const reuseCache = liveOnly && !!assignment.progressUpdatedAt;
    const resolvedBatchCache = batchCache ?? createBatchCacheIfAvailable();
    const context: TaskCheckerContext = {
        userId: assignment.userId,
        domainId: assignment.domainId,
        startDate: task.startDate || undefined,
        endDate: task.endDate || undefined,
        ...(resolvedBatchCache ? { batchCache: resolvedBatchCache } : {}),
    };
    for (const node of task.graph.nodes) {
        if (node.type !== 'task') continue;
        const stored = assignment.progress[node.id];
        if (override?.pointId === node.id) progress[node.id] = override.result;
        else if (stored?.overridden) progress[node.id] = stored;
        else if (node.presetId) {
            progress[node.id] = reuseCache && stored && !isLivePreset(node.presetId)
                ? stored : await runChecker(node.presetId, context, node.params || {});
        }
    }
    return progress;
}

// Slow checkers run outside the write boundary. Cancellation changes status,
// while a rule edit, another check, teacher decision or score change advances the revision.
async function saveProgress(
    task: StoredTask,
    assignment: TaskAssignmentDoc,
    progress: Record<string, TaskPointResult>,
    override?: { pointId: string; adminUid: number; reason: string },
): Promise<{ conditionMet: boolean; progress: Record<string, TaskPointResult>; assignment: TaskAssignmentDoc }> {
    const { _id, domainId, taskId, status } = assignment;
    const conditionMet = evaluateGraph(task.graph, progress);
    if (!override && assignment.progressUpdatedAt && (status !== 'pending' || !conditionMet) && isDeepStrictEqual(progress, assignment.progress)) {
        return { conditionMet, progress, assignment };
    }
    const now = new Date();
    const update: Partial<TaskAssignmentDoc> = { progress, progressUpdatedAt: now };
    if (status === 'pending' && conditionMet) {
        if (task.admissionMode === 'auto') {
            update.status = 'completed';
            update.completedAt = now;
            update.confirmedAt = now;
            update.confirmedBy = 0;
            if (task.countsAsStay) update.pendingStayAward = true;
        } else {
            update.status = 'qualified';
            update.qualifiedAt = now;
        }
    }
    const result = await withTaskWrite(domainId, taskId, () => assignmentsColl.updateOne(
        { _id, domainId, taskId, status, progressRevision: assignment.progressRevision ?? null },
        { $set: update, $inc: { progressRevision: 1 } },
    ));
    if (result.matchedCount !== 1) {
        if (override) throw new ValidationError('aid', null, localizedErrorText`任务状态已变化，请刷新后重试`);
        const current = await getAssignment(domainId, _id);
        if (!current) throw assignmentNotFound();
        return {
            conditionMet: current.status === 'completed'
                || (current.status !== 'cancelled' && !!current.progressUpdatedAt && evaluateGraph(task.graph, current.progress)),
            progress: current.progress,
            assignment: current,
        };
    }
    if (override) {
        await writeAudit({
            ...override, domainId, assignmentId: _id, taskId, eventType: 'override',
            before: assignment.progress[override.pointId] ?? null,
            after: progress[override.pointId],
        });
    }
    const saved: TaskAssignmentDoc = {
        ...assignment,
        ...update,
        progressRevision: (assignment.progressRevision ?? 0) + 1,
    };
    if (update.pendingStayAward) {
        await finishStayAward(saved);
        delete saved.pendingStayAward;
    }
    return { conditionMet, progress, assignment: saved };
}

async function checkLoadedAssignment(
    a: TaskAssignmentDoc,
    task: StoredTask | undefined,
    opts: { force?: boolean; liveOnly?: boolean; batchCache?: TaskBatchCache } = {},
): Promise<{ conditionMet: boolean; progress: Record<string, TaskPointResult>; assignment: TaskAssignmentDoc }> {
    if (a.status === 'cancelled') return { conditionMet: false, progress: a.progress, assignment: a };
    if (a.status === 'completed') {
        if (a.pendingStayAward) {
            await finishStayAward(a);
            const settled: TaskAssignmentDoc = { ...a };
            delete settled.pendingStayAward;
            return { conditionMet: true, progress: settled.progress, assignment: settled };
        }
        return { conditionMet: true, progress: a.progress, assignment: a };
    }
    const resolvedTask = task ?? await readProgressTask(a);

    // If task is inactive, freeze: return cached, no recompute (unless force).
    if (!resolvedTask.isActive && !opts.force) {
        return {
            conditionMet: evaluateGraph(resolvedTask.graph, a.progress || {}),
            progress: a.progress || {},
            assignment: a,
        };
    }

    const progress = await evaluatePoints(resolvedTask, a, opts.liveOnly, undefined, opts.batchCache);
    return saveProgress(resolvedTask, a, progress);
}

async function checkTaskCompletion(
    domainId: string,
    assignmentId: ObjectId,
    opts: { force?: boolean; liveOnly?: boolean; batchCache?: TaskBatchCache } = {},
): Promise<{ conditionMet: boolean; progress: Record<string, TaskPointResult>; assignment: TaskAssignmentDoc }> {
    const a = await assignmentsColl.findOne({ _id: assignmentId, domainId });
    if (!a) throw assignmentNotFound();
    return checkLoadedAssignment(a, undefined, opts);
}

export interface CheckAssignmentsBatchOptions {
    force?: boolean;
    liveOnly?: boolean;
    liveOnlyByAssignment?: boolean;
    concurrency?: number;
    batchCache?: TaskBatchCache;
    onSuccess?: (assignment: TaskAssignmentDoc) => void;
    onError?: (assignment: TaskAssignmentDoc, error: unknown) => void;
}

async function checkAssignmentsBatch(
    domainId: string,
    assignments: readonly TaskAssignmentDoc[],
    opts: CheckAssignmentsBatchOptions = {},
): Promise<{ updatedById: Map<string, TaskAssignmentDoc>; tasks: Record<string, StoredTask>; succeededCount: number }> {
    const updatedById = new Map<string, TaskAssignmentDoc>();
    const loadedTasks: Record<string, StoredTask> = {};
    if (!assignments.length) return { updatedById, tasks: loadedTasks, succeededCount: 0 };

    // Read each referenced task once through withTaskWrite after assignment revisions were snapshotted.
    const taskIds = new Map<string, ObjectId>();
    for (const a of assignments) {
        if (a.status === 'cancelled' || a.status === 'completed') continue;
        const hex = a.taskId.toHexString();
        if (!taskIds.has(hex)) taskIds.set(hex, a.taskId);
    }
    for (const [hex, taskId] of taskIds.entries()) {
        const task = await withTaskWrite(domainId, taskId, () => readTask(domainId, taskId));
        if (!task) throw taskNotFound();
        loadedTasks[hex] = task;
    }

    const batchCache = opts.batchCache ?? createBatchCacheIfAvailable();
    if (batchCache && typeof userBindModel.findStudentsByUserIds === 'function') {
        const studentUids = new Set<number>();
        for (const a of assignments) {
            if (a.status === 'cancelled' || a.status === 'completed') continue;
            const task = loadedTasks[a.taskId.toHexString()];
            if (!task || (!task.isActive && !opts.force)) continue;
            if (taskUsesStudentLookup(task)) studentUids.add(a.userId);
        }
        const uids = [...studentUids];
        for (let offset = 0; offset < uids.length; offset += BATCH_IN_CHUNK_SIZE) {
            const slice = uids.slice(offset, offset + BATCH_IN_CHUNK_SIZE);
            const studentMap = await userBindModel.findStudentsByUserIds(domainId, slice);
            for (const uid of slice) {
                const key = `${domainId}:${uid}`;
                if (!batchCache.studentsByUserId.has(key)) {
                    batchCache.studentsByUserId.set(key, Promise.resolve(studentMap[String(uid)] ?? null));
                }
            }
        }
    }

    const workerCount = Math.min(Math.max(1, opts.concurrency ?? BATCH_CHECK_CONCURRENCY), assignments.length);
    let nextIndex = 0;
    let firstError: unknown = null;
    let succeededCount = 0;

    const worker = async () => {
        while (firstError === null && nextIndex < assignments.length) {
            const assignment = assignments[nextIndex++];
            const liveOnly = opts.liveOnlyByAssignment ? assignment.progressUpdatedAt !== null : !!opts.liveOnly;
            const task = loadedTasks[assignment.taskId.toHexString()];
            try {
                const result = await checkLoadedAssignment(assignment, task, {
                    force: opts.force,
                    liveOnly,
                    batchCache,
                });
                updatedById.set(assignment._id.toHexString(), result.assignment);
                succeededCount++;
                opts.onSuccess?.(result.assignment);
            } catch (error) {
                opts.onError?.(assignment, error);
                if (firstError === null) firstError = error;
                break;
            }
        }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (firstError !== null) throw firstError;
    return { updatedById, tasks: loadedTasks, succeededCount };
}

// Retry only awards requested at completion. A later change to task settings
// or a deliberate removal of a delivered event cannot create a new award.
async function finishStayAward(assignment: TaskAssignmentDoc) {
    const { _id, domainId, completedAt } = assignment;
    if (!completedAt) throw new Error(`Missing completion time for stay award domain=${domainId} assignment=${_id}`);
    try {
        await awardStayEvent(assignment, completedAt);
        await assignmentsColl.updateOne(
            { _id, domainId, status: 'completed', pendingStayAward: true },
            { $unset: { pendingStayAward: '' } },
        );
    } catch (error) {
        console.error('[krypton-tasks] Stay award pending', { domainId, assignmentId: _id }, error);
        throw error;
    }
}

async function awardStayEvent(assignment: TaskAssignmentDoc, occurredAt: Date): Promise<void> {
    const source = `task:${assignment._id.toHexString()}`;
    const doc: StayEventDoc = {
        _id: new ObjectId(),
        domainId: assignment.domainId,
        userId: assignment.userId,
        year: occurredAt.getFullYear(),
        source,
        createdAt: occurredAt,
        createdBy: 0,
    };
    await stayEventsColl.updateOne(
        { domainId: doc.domainId, userId: doc.userId, source },
        { $setOnInsert: doc },
        { upsert: true },
    );
    await markStayTasksStale(doc.domainId, doc.userId);
}

// ============ Admission state machine (quota mode) ============

async function writeAudit(row: {
    id?: ObjectId;
    domainId: string;
    assignmentId: ObjectId | null;
    taskId: ObjectId;
    eventType: AuditEventType;
    adminUid: number;
    pointId?: string;
    before?: any;
    after?: any;
    reason?: string;
    createdAt?: Date;
}): Promise<void> {
    const audit: AuditLogDoc = {
        _id: row.id || new ObjectId(),
        domainId: row.domainId,
        assignmentId: row.assignmentId,
        taskId: row.taskId,
        eventType: row.eventType,
        adminUid: row.adminUid,
        ...(row.pointId ? { pointId: row.pointId } : {}),
        ...(row.before !== undefined ? { before: row.before } : {}),
        ...(row.after !== undefined ? { after: row.after } : {}),
        reason: row.reason || '',
        createdAt: row.createdAt || new Date(),
    };
    try {
        await auditColl.insertOne(audit);
    } catch (error: unknown) {
        if (!row.id || typeof error !== 'object' || error === null || !('code' in error) || error.code !== 11000) throw error;
        const existing = await auditColl.findOne({ _id: row.id });
        const sameAssignment =
            existing?.assignmentId === null
                ? audit.assignmentId === null
                : audit.assignmentId !== null && existing?.assignmentId instanceof ObjectId && existing.assignmentId.equals(audit.assignmentId);
        if (
            !existing ||
            existing.domainId !== audit.domainId ||
            !existing.taskId.equals(audit.taskId) ||
            !sameAssignment ||
            existing.eventType !== audit.eventType ||
            existing.adminUid !== audit.adminUid ||
            existing.reason !== audit.reason ||
            existing.createdAt.getTime() !== audit.createdAt.getTime() ||
            JSON.stringify(existing.before ?? null) !== JSON.stringify(audit.before ?? null) ||
            JSON.stringify(existing.after ?? null) !== JSON.stringify(audit.after ?? null)
        ) {
            throw error;
        }
    }
}

function storedAdmissionTransition(assignment: TaskAssignmentDoc): TaskAssignmentTransition | null {
    const transition = assignment.admissionTransition;
    if (transition == null) return null;
    if (
        !(transition.id instanceof ObjectId) ||
        !['admit', 'unadmit', 'confirm'].includes(transition.operation) ||
        !['pending', 'complete'].includes(transition.state) ||
        !Number.isSafeInteger(transition.actorUid) ||
        transition.actorUid < 0 ||
        typeof transition.note !== 'string' ||
        !(transition.startedAt instanceof Date) ||
        !Number.isFinite(transition.startedAt.getTime()) ||
        typeof transition.countsAsStay !== 'boolean'
    ) {
        throw new Error(`Invalid task admission transition: ${assignment._id.toHexString()}`);
    }
    return transition;
}

function admissionTransitionStatuses(operation: TaskAssignmentTransitionOperation) {
    if (operation === 'admit') return { from: 'qualified' as const, to: 'admitted' as const };
    if (operation === 'unadmit') return { from: 'admitted' as const, to: 'qualified' as const };
    return { from: 'admitted' as const, to: 'completed' as const };
}

function transitionFinalFields(transition: TaskAssignmentTransition): Partial<TaskAssignmentDoc> {
    if (transition.operation === 'admit') {
        return {
            status: 'admitted',
            admittedAt: transition.startedAt,
            admittedBy: transition.actorUid,
            admissionNote: transition.note,
        };
    }
    if (transition.operation === 'unadmit') {
        return { status: 'qualified', admittedAt: null, admittedBy: 0, admissionNote: '' };
    }
    return {
        status: 'completed',
        completedAt: transition.startedAt,
        confirmedAt: transition.startedAt,
        confirmedBy: transition.actorUid,
        ...(transition.countsAsStay ? { pendingStayAward: true } : {}),
    };
}

async function finishAdmissionTransition(assignment: TaskAssignmentDoc, transition: TaskAssignmentTransition): Promise<void> {
    const statuses = admissionTransitionStatuses(transition.operation);
    await writeAudit({
        id: transition.id,
        domainId: assignment.domainId,
        assignmentId: assignment._id,
        taskId: assignment.taskId,
        eventType: transition.operation,
        adminUid: transition.actorUid,
        reason: transition.note,
        before: transition.operation === 'unadmit' ? { status: statuses.from, admittedBy: assignment.admittedBy } : { status: statuses.from },
        after:
            transition.operation === 'admit'
                ? { status: statuses.to, admittedBy: transition.actorUid }
                : transition.operation === 'confirm'
                  ? { status: statuses.to, confirmedBy: transition.actorUid }
                  : { status: statuses.to },
        createdAt: transition.startedAt,
    });

    const claim = {
        _id: assignment._id,
        domainId: assignment.domainId,
        taskId: assignment.taskId,
        'admissionTransition.id': transition.id,
        'admissionTransition.operation': transition.operation,
    };
    const update: Partial<TaskAssignmentDoc> = {
        ...transitionFinalFields(transition),
        admissionTransition: { ...transition, state: 'complete' },
    };
    let saved: TaskAssignmentDoc;
    try {
        const result = await assignmentsColl.updateOne(
            { ...claim, status: statuses.from, 'admissionTransition.state': 'pending' },
            { $set: update },
        );
        if (result.matchedCount !== 1) throw assignmentTransitionError('assignment_state_changed', '候选状态已变化，请刷新候选池后重试');
        saved = { ...assignment, ...update };
    } catch (error) {
        // A concurrent retry or a lost acknowledgement can leave this exact transition committed.
        const current = await assignmentsColl.findOne({ ...claim, status: statuses.to, 'admissionTransition.state': 'complete' });
        if (!current) throw error;
        saved = current;
    }
    if (saved.pendingStayAward) await finishStayAward(saved);
}

async function runAdmissionTransition(
    domainId: string,
    taskId: ObjectId,
    assignmentId: ObjectId,
    operation: TaskAssignmentTransitionOperation,
    adminUid: number,
    note: string,
): Promise<void> {
    const assignment = await assignmentsColl.findOne({ _id: assignmentId, domainId, taskId });
    if (!assignment) throw assignmentTransitionError('assignment_not_found', '任务分配不存在或不属于当前任务');
    const statuses = admissionTransitionStatuses(operation);
    const existingTransition = storedAdmissionTransition(assignment);
    const verbs = { admit: '录取', unadmit: '撤销', confirm: '确认' };

    if (existingTransition?.state === 'pending') {
        if (existingTransition.operation !== operation) {
            throw assignmentTransitionError('assignment_state_changed', `上次${verbs[existingTransition.operation]}尚未完成，请先重试原操作`);
        }
        return finishAdmissionTransition(assignment, existingTransition);
    }
    if (
        operation === 'confirm' &&
        existingTransition?.state === 'complete' &&
        existingTransition.operation === operation &&
        assignment.status === statuses.to
    ) {
        if (assignment.pendingStayAward) await finishStayAward(assignment);
        return;
    }

    const task = await readTask(domainId, taskId);
    if (!task) throw assignmentTransitionError('task_not_found', '任务不存在');
    if (task.admissionMode !== 'quota') {
        const messages: Record<TaskAssignmentTransitionOperation, string> = {
            admit: '该任务非配额模式，无需录取',
            unadmit: '该任务非配额模式，无需撤销录取',
            confirm: '该任务非配额模式，无需确认录取',
        };
        throw assignmentTransitionError('admission_mode_invalid', messages[operation]);
    }
    if (assignment.status !== statuses.from) {
        throw assignmentTransitionError(
            'assignment_state_changed',
            `只能${verbs[operation]}状态为 ${statuses.from} 的分配（当前 ${assignment.status}）`,
        );
    }

    const transition: TaskAssignmentTransition = {
        id: new ObjectId(),
        operation,
        state: 'pending',
        actorUid: adminUid,
        note,
        startedAt: new Date(),
        countsAsStay: task.countsAsStay === true,
    };
    let claimResult;
    try {
        claimResult = await assignmentsColl.updateOne(
            {
                _id: assignmentId,
                domainId,
                taskId,
                status: statuses.from,
                $or: [{ admissionTransition: null }, { 'admissionTransition.state': 'complete' }],
            },
            { $set: { admissionTransition: transition } },
        );
    } catch (error) {
        const claimed = await assignmentsColl.findOne({ _id: assignmentId, domainId, taskId, 'admissionTransition.id': transition.id });
        if (!claimed) throw error;
        await finishAdmissionTransition(claimed, transition);
        return;
    }
    if (claimResult.matchedCount !== 1) {
        throw assignmentTransitionError('assignment_state_changed', '候选状态已变化，请刷新候选池后重试');
    }
    await finishAdmissionTransition({ ...assignment, admissionTransition: transition }, transition);
}

/** Admin admit (quota mode only). qualified → admitted with a durable audit claim. */
async function admitAssignment(domainId: string, taskId: ObjectId, assignmentId: ObjectId, adminUid: number, note = ''): Promise<void> {
    await runAdmissionTransition(domainId, taskId, assignmentId, 'admit', adminUid, note);
}

/** Admin unadmit (quota mode only). admitted → qualified with a durable audit claim. */
async function unadmitAssignment(domainId: string, taskId: ObjectId, assignmentId: ObjectId, adminUid: number, reason = ''): Promise<void> {
    await runAdmissionTransition(domainId, taskId, assignmentId, 'unadmit', adminUid, reason);
}

/** Confirm admission before issuing any stay award. */
async function confirmAssignment(domainId: string, taskId: ObjectId, assignmentId: ObjectId, adminUid: number, reason = ''): Promise<void> {
    await runAdmissionTransition(domainId, taskId, assignmentId, 'confirm', adminUid, reason);
}

// ============ Admin overrides ============

async function overridePointCompletion(
    domainId: string,
    assignmentId: ObjectId,
    pointId: string,
    adminUid: number,
    reason: string,
    completed: boolean,
    taskId: ObjectId,
): Promise<void> {
    const a = await assignmentsColl.findOne({ _id: assignmentId, domainId, taskId });
    if (!a) throw assignmentNotFound();
    if (a.status === 'cancelled' || a.status === 'completed') throw new ValidationError('aid', null, localizedErrorText`任务状态已变化，请刷新后重试`);
    const task = await readProgressTask(a);
    const node = task.graph.nodes.find((n) => n.id === pointId && n.type === 'task');
    if (!node) throw taskPointNotFound();

    const after: TaskPointResult = {
        completed,
        current: completed ? 1 : 0,
        target: 1,
        details: completed ? `管理员手动判定为完成${reason ? `（${reason}）` : ''}` : `管理员撤销完成判定${reason ? `（${reason}）` : ''}`,
        overridden: true,
    };

    const progress = await evaluatePoints(task, a, true, { pointId, result: after });
    await saveProgress(task, a, progress, { pointId, adminUid, reason });
}

async function listAuditForTask(domainId: string, taskId: ObjectId, limit = 100): Promise<AuditLogDoc[]> {
    return auditColl.find({ domainId, taskId }).sort({ createdAt: -1 }).limit(limit).toArray();
}

async function listAuditForAssignment(domainId: string, assignmentId: ObjectId, limit = 100): Promise<AuditLogDoc[]> {
    return auditColl.find({ domainId, assignmentId }).sort({ createdAt: -1 }).limit(limit).toArray();
}

// ============ Per-domain settings ============

async function getDomainSettings(domainId: string): Promise<DomainSettingsDoc> {
    const found = await settingsColl.findOne({ domainId });
    if (found) return found;
    return {
        _id: new ObjectId(),
        domainId,
        ...DEFAULT_DOMAIN_SETTINGS,
        updatedAt: new Date(0),
        updatedBy: 0,
    };
}

async function setDomainSettings(domainId: string, update: Partial<DomainSettingsDoc>, actorUid: number): Promise<void> {
    const safe: any = {};
    if (typeof update.maxPatScore === 'number') safe.maxPatScore = Math.max(0, update.maxPatScore);
    if (typeof update.maxGpltScore === 'number') safe.maxGpltScore = Math.max(0, update.maxGpltScore);
    if (typeof update.maxCspScore === 'number') safe.maxCspScore = Math.max(0, update.maxCspScore);
    safe.updatedAt = new Date();
    safe.updatedBy = actorUid;
    await settingsColl.updateOne({ domainId }, { $set: safe, $setOnInsert: { _id: new ObjectId(), domainId } }, { upsert: true });
}

// ============ Event hooks ============

/**
 * Mark all pending assignments of `userId` as stale — to be recomputed at
 * next view or by an explicit recompute call. Cheap (no checker runs here).
 *
 * Note: only 'pending' status is marked — qualified/admitted/completed are
 * past the auto-recompute fence and stay frozen.
 */
async function markUserAssignmentsStale(domainId: string, userId: number): Promise<void> {
    await assignmentsColl.updateMany({ domainId, userId, status: 'pending' }, staleProgress);
}

async function markStayTasksStale(domainId: string, userId: number): Promise<void> {
    const filter = { domainId, userId, status: 'pending' as const };
    const pending = await assignmentsColl.distinct('taskId', filter);
    if (!pending.length) return;
    const affected = await tasksColl.distinct('_id', { domainId, _id: { $in: pending }, 'graph.nodes.presetId': 'stay_count_total' });
    if (affected.length) await assignmentsColl.updateMany({ ...filter, taskId: { $in: affected } }, staleProgress);
}

// ============ Stay events (留校次数) ============

/**
 * Insert a manually-entered stay event for a user. Resolves the user via
 * (schoolId, studentId, realName) against userbind, then writes a row with
 * `source = 'manual:<random>'`.
 *
 * Repeated calls for the same user/year produce multiple events — each row
 * counts as +1. Bulk paste handlers should loop this function row by row;
 * the unique index on `source` only blocks duplicate `task:*` entries, not
 * manual entries (each `manual:*` insert generates a fresh source string).
 */
async function addManualStayEvent(
    domainId: string,
    schoolId: ObjectId,
    studentId: string,
    realName: string,
    year: number,
    adminUid: number,
): Promise<{ ok: true; userId: number } | { ok: false; reason: string; localizedReason: LocalizedErrorText }> {
    const student = await userBindModel.findStudentByStudentId(domainId, schoolId, studentId);
    if (!student) {
        return { ok: false, reason: '学生档案不存在', localizedReason: localizedErrorText`学生档案不存在` };
    }
    if (student.realName !== realName) {
        return {
            ok: false,
            reason: `姓名不匹配（档案内"${student.realName}"）`,
            localizedReason: localizedErrorText`姓名不匹配（档案内"${student.realName}"）`,
        };
    }
    if (!student.boundUserId) {
        return { ok: false, reason: '学生未绑定 OJ 账号', localizedReason: localizedErrorText`学生未绑定 OJ 账号` };
    }
    const source = `manual:${new ObjectId().toHexString()}`;
    await stayEventsColl.insertOne({
        _id: new ObjectId(),
        domainId,
        userId: student.boundUserId,
        year,
        source,
        createdAt: new Date(),
        createdBy: adminUid,
    });
    await markStayTasksStale(domainId, student.boundUserId);
    return { ok: true, userId: student.boundUserId };
}

async function listStayEvents(domainId: string, filter: { userId?: number; year?: number } = {}): Promise<StayEventDoc[]> {
    const q: any = { domainId };
    if (filter.userId) q.userId = filter.userId;
    if (filter.year) q.year = filter.year;
    return stayEventsColl.find(q).sort({ createdAt: -1 }).limit(500).toArray();
}

async function countStayEvents(domainId: string, userId: number): Promise<number> {
    return stayEventsColl.countDocuments({ domainId, userId });
}

async function deleteStayEvent(domainId: string, id: ObjectId): Promise<void> {
    const doc = await stayEventsColl.findOne({ domainId, _id: id });
    await stayEventsColl.deleteOne({ domainId, _id: id });
    if (doc?.userId) await markStayTasksStale(domainId, doc.userId);
}

// ============ exported model ============

/**
 * Read GPLT scores for a set of students — exposed for cross-plugin use by the
 * rankboard, which displays the 天梯赛 numeric score sourced from here (the
 * single source of truth after 2026-06-07). Pass `level` to narrow (rankboard
 * uses 'national'). Returns raw docs; caller indexes by (studentDocId, year).
 */
export async function listGpltScores(domainId: string, opts: { studentDocIds?: ObjectId[]; level?: GpltLevel } = {}): Promise<GpltScoreDoc[]> {
    const q: Record<string, any> = { domainId };
    if (opts.studentDocIds?.length) q.studentDocId = { $in: opts.studentDocIds };
    if (opts.level) q.level = opts.level;
    return gpltScoreColl.find(q).toArray();
}

export const taskModel = {
    presets: taskPointPresets,
    emptyTaskGraph,
    // CRUD
    createTask,
    getTask,
    listTasks,
    updateTask,
    deleteTask,
    cloneTask,
    // assignment
    assignTask,
    assignTasksBatch,
    previewTaskAssignments,
    withAssignGroupOpLock,
    getAssignGroupOp,
    listAssignGroupOpsForTask,
    createPendingAssignGroupOp,
    markAssignGroupOpAssigned,
    markAssignGroupOpCreated,
    markAssignGroupOpFailed,
    cancelAssignment,
    getUserAssignments,
    getTaskAssignments,
    getAssignment,
    // check
    checkTaskCompletion,
    checkAssignmentsBatch,
    evaluateGraph,
    // admission (quota mode)
    admitAssignment,
    unadmitAssignment,
    confirmAssignment,
    // override / audit
    overridePointCompletion,
    listAuditForTask,
    listAuditForAssignment,
    writeAudit,
    // settings
    getDomainSettings,
    setDomainSettings,
    // stay events
    addManualStayEvent,
    listStayEvents,
    countStayEvents,
    deleteStayEvent,
    // scores (read; cross-plugin — rankboard reads GPLT scores from here)
    listGpltScores,
    // hooks
    markUserAssignmentsStale,
};
