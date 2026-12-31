import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ObjectId, UserModel, ValidationError } from 'hydrooj';
import {
    classSigninConflictsColl,
    classSigninMirrorsColl,
    classSigninPushTombstonesColl,
    schoolsColl,
    studentsColl,
    userGroupsColl,
} from '../db';
import { deriveEnrollmentYear } from '../student-number';
import { invalidateUserCacheByUids } from '../user-cache';
import { withStudentWrites } from '../student-writes';
import { withUserMirrorWrites } from '../user-mirror-writes';
import type {
    ClassSigninConflict,
    ClassSigninMirrorDoc,
    ClassSigninMode,
    ClassSigninSchoolMapping,
    ClassSigninShadowReport,
    ClassSigninSyncErrorInfo,
    StudentRecord,
    StudentSourceBinding,
    UserGroup,
    UserGroupSourceBinding,
} from '../types';
import { ClassSigninClient, ClassSigninClientError } from './client';
import {
    ClassSigninProtocolError,
    compareRevision,
    DEFAULT_CHANGE_LIMIT,
    type ClassSigninCourseEntity,
    type ClassSigninGroupEntity,
    type ClassSigninParsedEntity,
    type ClassSigninRosterEntity,
    type ClassSigninStudentEntity,
} from './protocol';
import {
    closeOpenConflictsForStudent,
    getClassSigninConfig,
    getOrInitSyncState,
    listEnabledSchoolMappings,
    listPendingGroupPushTombstones,
    mirrorDocId,
    recordSyncFailure,
    updateSyncState,
    upsertOpenConflict,
    withConflictGate,
} from './store';

const logger = new Logger('userbind.classsignin.sync');

const STUDENT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const REAL_NAME_MAX = 32;
const MAX_CHANGE_PAGES_PER_RUN = 50;
const AUTO_BIND_CANDIDATE_BATCH_SIZE = 500;
export const SHADOW_REPORT_SAMPLE_LIMIT = 200;

export type SyncRunStatus = 'disabled' | 'busy' | 'completed' | 'failed' | 'unconfigured' | 'no_mappings';

export interface SyncRunResult {
    status: SyncRunStatus;
    mode: ClassSigninMode;
    pullKind: 'snapshot' | 'changes' | 'none';
    pulledEntities: number;
    appliedStudents: number;
    autoBoundStudents: number;
    conflictsCreated: number;
    appliedGroups: number;
    archivedGroups: number;
    pushedGroups: number;
    pushFailedGroups: number;
    shadowReport: ClassSigninShadowReport | null;
    error: ClassSigninSyncErrorInfo | null;
}

export interface PushRunResult {
    status: 'disabled' | 'unconfigured' | 'completed';
    scanned: number;
    pushed: number;
    failed: number;
    skipped: number;
}

export type ResolveConflictAction =
    | 'accept_classsignin'
    | 'bind_uid'
    | 'keep_unbound'
    | 'keep_local'
    | 'dismiss';

export interface ResolveConflictInput {
    domainId: string;
    conflictId: ObjectId;
    action: ResolveConflictAction;
    actorUid: number;
    targetUid?: number;
}

function normalizeStudentId(raw: string): string {
    return (raw || '').trim().normalize('NFC');
}

function normalizeRealName(raw: string): string {
    return (raw || '').trim().normalize('NFC');
}

function isValidStudentId(studentId: string): boolean {
    return STUDENT_ID_RE.test(studentId);
}

function isValidRealName(realName: string): boolean {
    return realName.length > 0 && realName.length <= REAL_NAME_MAX;
}

function sanitizeErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 240);
}

function toSyncErrorInfo(err: unknown, stage: string): ClassSigninSyncErrorInfo {
    if (err instanceof ClassSigninClientError) {
        return {
            code: err.code,
            message: sanitizeErrorMessage(err),
            stage,
            at: new Date(),
            retryable: err.retryable,
        };
    }
    if (err instanceof ClassSigninProtocolError) {
        return {
            code: err.code,
            message: sanitizeErrorMessage(err),
            stage,
            at: new Date(),
            retryable: err.retryable,
        };
    }
    return {
        code: 'upstream_unavailable',
        message: sanitizeErrorMessage(err),
        stage,
        at: new Date(),
        retryable: true,
    };
}

function getOjExternalSourceInstance(domainId: string): string {
    return `krypton:${domainId}`;
}

function formatCohortGroupName(courseName: string, semester: string): string {
    const cleanName = courseName.trim();
    const cleanSemester = semester.trim();
    const combined =
        cleanSemester && !cleanName.includes(cleanSemester) ? `${cleanName} (${cleanSemester})` : cleanName;
    return combined.slice(0, 120);
}

function isUserCompatibleWithSchool(user: { parentSchoolId?: unknown }, schoolId: ObjectId): boolean {
    if (!Array.isArray(user.parentSchoolId) || user.parentSchoolId.length === 0) return true;
    return user.parentSchoolId.some((id: unknown) => {
        if (id && typeof (id as { equals?: unknown }).equals === 'function') {
            return (id as ObjectId).equals(schoolId);
        }
        return String(id) === schoolId.toHexString();
    });
}

interface AutoBindCandidateUserDoc {
    _id: unknown;
    studentId?: unknown;
    realName?: unknown;
    isTemporary?: unknown;
    isVirtual?: unknown;
    parentSchoolId?: unknown;
    boundStudentRecordId?: unknown;
}

interface AutoBindPrefetchCache {
    usersByIdentity: Map<string, AutoBindCandidateUserDoc[]>;
    boundRecordsByUid?: Map<number, Array<{ _id: ObjectId; studentId: string }>>;
    boundRecordsById?: Map<string, { _id: ObjectId; studentId: string; boundUserId: number | null }>;
}

function autoBindIdentityKey(studentId: string, realName: string): string {
    return `${studentId}\0${realName}`;
}

function removeUidFromPrefetch(prefetch: AutoBindPrefetchCache, studentId: string, realName: string, uid: number): void {
    const key = autoBindIdentityKey(studentId, realName);
    const bucket = prefetch.usersByIdentity.get(key);
    if (!bucket) return;
    const filtered = bucket.filter((u) => Number(u._id) !== uid);
    if (filtered.length > 0) prefetch.usersByIdentity.set(key, filtered);
    else prefetch.usersByIdentity.delete(key);
}

async function prefetchAutoBindCandidates(
    domainId: string,
    studentIds: Iterable<string>,
    options: { includeOccupiedBindings?: boolean } = {},
): Promise<AutoBindPrefetchCache> {
    const uniqueStudentIds = Array.from(new Set(studentIds)).filter((id) => id.length > 0);
    const usersByIdentity = new Map<string, AutoBindCandidateUserDoc[]>();
    const candidateUids = new Set<number>();
    const boundRefIds: ObjectId[] = [];
    const seenBoundRefHex = new Set<string>();

    for (let i = 0; i < uniqueStudentIds.length; i += AUTO_BIND_CANDIDATE_BATCH_SIZE) {
        const chunk = uniqueStudentIds.slice(i, i + AUTO_BIND_CANDIDATE_BATCH_SIZE);
        const docs = await UserModel.coll
            .find(
                { studentId: { $in: chunk, $type: 'string' }, realName: { $type: 'string' }, isVirtual: { $ne: true } } as any,
                { projection: { _id: 1, studentId: 1, realName: 1, isTemporary: 1, isVirtual: 1, parentSchoolId: 1, boundStudentRecordId: 1 } },
            )
            .toArray();
        for (const doc of docs as AutoBindCandidateUserDoc[]) {
            if (doc.isVirtual === true) continue;
            if (typeof doc.studentId !== 'string' || typeof doc.realName !== 'string') continue;
            const key = autoBindIdentityKey(doc.studentId, doc.realName);
            const bucket = usersByIdentity.get(key);
            if (bucket) bucket.push(doc);
            else usersByIdentity.set(key, [doc]);

            if (options.includeOccupiedBindings && Number.isSafeInteger(doc._id) && Number(doc._id) > 1 && doc.isTemporary !== true && doc.isVirtual !== true) {
                candidateUids.add(Number(doc._id));
                const boundRef = doc.boundStudentRecordId;
                if (boundRef) {
                    const hex =
                        typeof (boundRef as { toHexString?: unknown }).toHexString === 'function'
                            ? (boundRef as ObjectId).toHexString()
                            : String(boundRef);
                    if (!seenBoundRefHex.has(hex)) {
                        seenBoundRefHex.add(hex);
                        boundRefIds.push(boundRef as ObjectId);
                    }
                }
            }
        }
    }

    if (!options.includeOccupiedBindings) {
        return { usersByIdentity };
    }

    const boundRecordsByUid = new Map<number, Array<{ _id: ObjectId; studentId: string }>>();
    const uidList = Array.from(candidateUids);
    for (let i = 0; i < uidList.length; i += AUTO_BIND_CANDIDATE_BATCH_SIZE) {
        const chunk = uidList.slice(i, i + AUTO_BIND_CANDIDATE_BATCH_SIZE);
        const bindings = await studentsColl
            .find({ domainId, boundUserId: { $in: chunk } } as any, { projection: { _id: 1, studentId: 1, boundUserId: 1 } })
            .toArray();
        for (const rec of bindings) {
            if (typeof rec.boundUserId !== 'number') continue;
            const entry = { _id: rec._id, studentId: rec.studentId };
            const bucket = boundRecordsByUid.get(rec.boundUserId);
            if (bucket) bucket.push(entry);
            else boundRecordsByUid.set(rec.boundUserId, [entry]);
        }
    }

    const boundRecordsById = new Map<string, { _id: ObjectId; studentId: string; boundUserId: number | null }>();
    for (let i = 0; i < boundRefIds.length; i += AUTO_BIND_CANDIDATE_BATCH_SIZE) {
        const chunk = boundRefIds.slice(i, i + AUTO_BIND_CANDIDATE_BATCH_SIZE);
        const refs = await studentsColl
            .find({ domainId, _id: { $in: chunk } } as any, { projection: { _id: 1, studentId: 1, boundUserId: 1 } })
            .toArray();
        for (const ref of refs) {
            boundRecordsById.set(ref._id.toHexString(), {
                _id: ref._id,
                studentId: ref.studentId,
                boundUserId: ref.boundUserId,
            });
        }
    }

    return { usersByIdentity, boundRecordsByUid, boundRecordsById };
}

async function findAutoBindCandidateUsers(
    domainId: string,
    schoolId: ObjectId,
    studentId: string,
    realName: string,
    excludeRecordId?: ObjectId,
    prefetchCache?: AutoBindPrefetchCache,
): Promise<
    | { kind: 'none' }
    | { kind: 'unique'; uid: number }
    | { kind: 'ambiguous'; candidateUserIds: number[] }
    | { kind: 'occupied'; uid: number; conflictStudentId: string }
> {
    // Strictly match studentId + realName only; never inspect uname / nickname.
    const rawUsers = prefetchCache
        ? prefetchCache.usersByIdentity.get(autoBindIdentityKey(studentId, realName)) ?? []
        : await UserModel.coll
              .find(
                  { studentId, realName, isVirtual: { $ne: true } } as any,
                  { projection: { _id: 1, studentId: 1, realName: 1, isTemporary: 1, isVirtual: 1, parentSchoolId: 1, boundStudentRecordId: 1 } },
              )
              .toArray();

    const matched = rawUsers.filter((u: any) => {
        if (!Number.isSafeInteger(u._id) || u._id <= 1) return false;
        if (u.isTemporary === true || u.isVirtual === true) return false;
        if (normalizeStudentId(String(u.studentId || '')) !== studentId) return false;
        if (normalizeRealName(String(u.realName || '')) !== realName) return false;
        return isUserCompatibleWithSchool(u, schoolId);
    });

    if (matched.length === 0) return { kind: 'none' };
    if (matched.length > 1) {
        return { kind: 'ambiguous', candidateUserIds: matched.map((u: any) => Number(u._id)) };
    }

    const uid = Number(matched[0]._id);
    if (prefetchCache?.boundRecordsByUid) {
        const existingBinding = prefetchCache.boundRecordsByUid
            .get(uid)
            ?.find((b) => !excludeRecordId || !b._id.equals(excludeRecordId));
        if (existingBinding) {
            return { kind: 'occupied', uid, conflictStudentId: existingBinding.studentId };
        }
    } else {
        const existingFilter: Record<string, unknown> = { domainId, boundUserId: uid };
        if (excludeRecordId) existingFilter._id = { $ne: excludeRecordId };
        const existingBinding = await studentsColl.findOne(existingFilter as any, { projection: { _id: 1, studentId: 1 } });
        if (existingBinding) {
            return { kind: 'occupied', uid, conflictStudentId: existingBinding.studentId };
        }
    }

    const boundRef = (matched[0] as any).boundStudentRecordId;
    if (boundRef && (!excludeRecordId || String(boundRef) !== excludeRecordId.toHexString())) {
        const refHex =
            typeof (boundRef as { toHexString?: unknown }).toHexString === 'function'
                ? (boundRef as ObjectId).toHexString()
                : String(boundRef);
        const refRecord = prefetchCache?.boundRecordsById
            ? prefetchCache.boundRecordsById.get(refHex) ?? null
            : await studentsColl.findOne({ domainId, _id: boundRef }, { projection: { _id: 1, studentId: 1, boundUserId: 1 } });
        if (refRecord && refRecord.boundUserId === uid) {
            return { kind: 'occupied', uid, conflictStudentId: refRecord.studentId };
        }
    }

    return { kind: 'unique', uid };
}

interface UserMirrorSnapshot {
    studentId?: unknown;
    realName?: unknown;
    boundStudentRecordId?: unknown;
    parentSchoolId?: unknown[];
    parentUserGroupId?: unknown[];
}

function mirrorIdsContain(list: unknown[] | undefined, target: unknown): boolean {
    if (!Array.isArray(list)) return false;
    const targetStr = String(target);
    return list.some((item) => String(item) === targetStr);
}

async function applyBoundUserProfileWrites(record: StudentRecord, uid: number, oldSchoolId?: ObjectId): Promise<void> {
    const update: Record<string, unknown> = {
        $set: {
            studentId: record.studentId,
            realName: record.realName,
            boundStudentRecordId: record._id,
        },
        $addToSet: {
            parentSchoolId: record.schoolId,
            ...(record.groupIds.length > 0 ? { parentUserGroupId: { $each: record.groupIds } } : {}),
        },
    };
    await UserModel.coll.updateOne({ _id: uid } as any, update as any);
    if (oldSchoolId && !oldSchoolId.equals(record.schoolId)) {
        await UserModel.coll.updateOne({ _id: uid } as any, { $pull: { parentSchoolId: oldSchoolId } } as any);
    }
    await invalidateUserCacheByUids([uid], record.domainId);
}

async function writeBoundUserProfileWithSnapshot(
    record: StudentRecord,
    uid: number,
    oldSchoolId?: ObjectId,
): Promise<UserMirrorSnapshot | null> {
    return withUserMirrorWrites([uid], async () => {
        const prevUser = (await UserModel.coll.findOne(
            { _id: uid } as any,
            { projection: { studentId: 1, realName: 1, boundStudentRecordId: 1, parentSchoolId: 1, parentUserGroupId: 1 } },
        )) as UserMirrorSnapshot | null;
        await applyBoundUserProfileWrites(record, uid, oldSchoolId);
        return prevUser;
    });
}

async function revertUserMirrorSnapshot(
    written: StudentRecord,
    uid: number,
    prevUser: UserMirrorSnapshot | null,
    restoredOldSchoolId?: ObjectId,
): Promise<void> {
    await withUserMirrorWrites([uid], async () => {
        const current = await UserModel.coll.findOne(
            { _id: uid, boundStudentRecordId: written._id, studentId: written.studentId, realName: written.realName } as any,
            { projection: { _id: 1 } },
        );
        if (!current) return;

        const $set: Record<string, unknown> = {};
        const $unset: Record<string, unknown> = {};
        if (prevUser?.studentId !== undefined) $set.studentId = prevUser.studentId;
        else $unset.studentId = '';
        if (prevUser?.realName !== undefined) $set.realName = prevUser.realName;
        else $unset.realName = '';
        if (prevUser?.boundStudentRecordId !== undefined) $set.boundStudentRecordId = prevUser.boundStudentRecordId;
        else $unset.boundStudentRecordId = '';

        const $pull: Record<string, unknown> = {};
        if (!mirrorIdsContain(prevUser?.parentSchoolId, written.schoolId)) {
            $pull.parentSchoolId = written.schoolId;
        }
        const addedGroups = (written.groupIds || []).filter((gid) => !mirrorIdsContain(prevUser?.parentUserGroupId, gid));
        if (addedGroups.length > 0) {
            $pull.parentUserGroupId = { $in: addedGroups };
        }

        const revertOps: Record<string, unknown> = {};
        if (Object.keys($set).length > 0) revertOps.$set = $set;
        if (Object.keys($unset).length > 0) revertOps.$unset = $unset;
        if (Object.keys($pull).length > 0) revertOps.$pull = $pull;
        if (Object.keys(revertOps).length > 0) {
            await UserModel.coll.updateOne(
                { _id: uid, boundStudentRecordId: written._id, studentId: written.studentId, realName: written.realName } as any,
                revertOps as any,
            );
        }
        if (
            restoredOldSchoolId &&
            !restoredOldSchoolId.equals(written.schoolId) &&
            mirrorIdsContain(prevUser?.parentSchoolId, restoredOldSchoolId)
        ) {
            await UserModel.coll.updateOne({ _id: uid } as any, { $addToSet: { parentSchoolId: restoredOldSchoolId } } as any);
        }
        await invalidateUserCacheByUids([uid], written.domainId);
    });
}

async function writeBoundUserProfile(record: StudentRecord, uid: number, oldSchoolId?: ObjectId): Promise<void> {
    await withUserMirrorWrites([uid], () => applyBoundUserProfileWrites(record, uid, oldSchoolId));
}

async function tryAutoBindRecord(
    domainId: string,
    record: StudentRecord,
    sourceStudent: {
        sourceInstanceId: string;
        sourceSchoolId: string;
        sourceStudentId: string;
        sourceStudentNumber: string;
        sourceRealName: string;
        sourceRevision: string;
    },
    prefetchCache?: AutoBindPrefetchCache,
): Promise<{ status: 'bound'; uid: number } | { status: 'none' } | { status: 'conflict' }> {
    if (record.boundUserId !== null) return { status: 'none' };

    const candidate = await findAutoBindCandidateUsers(
        domainId,
        record.schoolId,
        record.studentId,
        record.realName,
        record._id,
        prefetchCache,
    );
    if (candidate.kind === 'none') return { status: 'none' };

    if (candidate.kind === 'ambiguous') {
        await upsertOpenConflict({
            domainId,
            sourceInstanceId: sourceStudent.sourceInstanceId,
            sourceSchoolId: sourceStudent.sourceSchoolId,
            localSchoolId: record.schoolId,
            sourceStudentId: sourceStudent.sourceStudentId,
            sourceStudentNumber: sourceStudent.sourceStudentNumber,
            sourceRealName: sourceStudent.sourceRealName,
            sourceRevision: sourceStudent.sourceRevision,
            kind: 'ambiguous_oj_users',
            reason: `存在 ${candidate.candidateUserIds.length} 个学号与姓名完全一致的 OJ 账号（UID: ${candidate.candidateUserIds.join(', ')}）`,
            existingStudentRecordId: record._id,
            existingStudentId: record.studentId,
            existingRealName: record.realName,
            existingBoundUserId: null,
            candidateUserIds: candidate.candidateUserIds,
        });
        return { status: 'conflict' };
    }

    if (candidate.kind === 'occupied') {
        await upsertOpenConflict({
            domainId,
            sourceInstanceId: sourceStudent.sourceInstanceId,
            sourceSchoolId: sourceStudent.sourceSchoolId,
            localSchoolId: record.schoolId,
            sourceStudentId: sourceStudent.sourceStudentId,
            sourceStudentNumber: sourceStudent.sourceStudentNumber,
            sourceRealName: sourceStudent.sourceRealName,
            sourceRevision: sourceStudent.sourceRevision,
            kind: 'oj_user_already_bound',
            reason: `匹配的 OJ 账号 UID ${candidate.uid} 已绑定到另一名学生（学号 ${candidate.conflictStudentId}）`,
            existingStudentRecordId: record._id,
            existingStudentId: record.studentId,
            existingRealName: record.realName,
            existingBoundUserId: null,
            candidateUserIds: [candidate.uid],
        });
        return { status: 'conflict' };
    }

    let boundUid: number | null = null;
    await withStudentWrites([record._id], async () => {
        const now = new Date();
        const updated = await studentsColl.findOneAndUpdate(
            {
                domainId,
                _id: record._id,
                schoolId: record.schoolId,
                studentId: record.studentId,
                realName: record.realName,
                boundUserId: null,
            },
            { $set: { boundUserId: candidate.uid, boundAt: now } },
            { returnDocument: 'after' },
        );
        if (!updated) return;
        await writeBoundUserProfile(updated, candidate.uid);
        boundUid = candidate.uid;
    });

    if (boundUid === null) return { status: 'none' };
    return { status: 'bound', uid: boundUid };
}

async function removeStudentFromSyncedGroups(domainId: string, record: StudentRecord, syncedGroupIds: ObjectId[]): Promise<void> {
    if (syncedGroupIds.length === 0) return;
    const syncedSet = new Set(syncedGroupIds.map((id) => id.toHexString()));
    const toRemove = record.groupIds.filter((id) => syncedSet.has(id.toHexString()));
    if (toRemove.length === 0) return;

    await withStudentWrites([record._id], async () => {
        await studentsColl.updateOne(
            { domainId, _id: record._id },
            { $pull: { groupIds: { $in: toRemove } } as any },
        );
        const latest = await studentsColl.findOne({ domainId, _id: record._id }, { projection: { boundUserId: 1 } });
        const boundUid = latest ? latest.boundUserId : record.boundUserId;
        if (typeof boundUid === 'number' && boundUid > 0) {
            await withUserMirrorWrites([boundUid], async () => {
                await UserModel.coll.updateOne(
                    { _id: boundUid } as any,
                    { $pull: { parentUserGroupId: { $in: toRemove } } } as any,
                );
                await invalidateUserCacheByUids([boundUid], domainId);
            });
        }
    });
}

async function reconcileGroupMembership(
    domainId: string,
    groupId: ObjectId,
    schoolId: ObjectId,
    targetRecordIds: ObjectId[],
    options: { forceFullReconcile?: boolean } = {},
): Promise<void> {
    const forceFullReconcile = options.forceFullReconcile === true;
    const uniqueTargetMap = new Map<string, ObjectId>();
    for (const id of targetRecordIds) {
        uniqueTargetMap.set(id.toHexString(), id);
    }
    const uniqueTargetIds = Array.from(uniqueTargetMap.values());
    const targetHexes = new Set(uniqueTargetMap.keys());
    const currentMembers = await studentsColl
        .find({ domainId, schoolId, groupIds: groupId }, { projection: { _id: 1, boundUserId: 1 } })
        .toArray();
    const currentHexes = new Set(currentMembers.map((m) => m._id.toHexString()));

    const toAdd = uniqueTargetIds.filter((id) => !currentHexes.has(id.toHexString()));
    const toRemove = currentMembers.filter((m) => !targetHexes.has(m._id.toHexString())).map((m) => m._id);

    if (toAdd.length === 0 && toRemove.length === 0 && !forceFullReconcile) {
        return;
    }

    const lockedIds = forceFullReconcile
        ? Array.from(
              new Map(
                  [...toAdd, ...toRemove, ...currentMembers.map((m) => m._id)].map((id) => [id.toHexString(), id]),
              ).values(),
          )
        : Array.from(new Map([...toAdd, ...toRemove].map((id) => [id.toHexString(), id])).values());
    if (lockedIds.length === 0) return;

    await withStudentWrites(lockedIds, async () => {
        let removedUsers: number[] = [];
        if (toAdd.length > 0) {
            await studentsColl.updateMany(
                { domainId, schoolId, _id: { $in: toAdd } },
                { $addToSet: { groupIds: groupId } as any },
            );
        }
        if (toRemove.length > 0) {
            await studentsColl.updateMany(
                { domainId, schoolId, _id: { $in: toRemove } },
                { $pull: { groupIds: groupId } as any },
            );
            removedUsers = currentMembers
                .filter((m) => toRemove.some((id) => id.equals(m._id)) && typeof m.boundUserId === 'number')
                .map((m) => m.boundUserId as number);
        }
        let addedUsers: number[] = [];
        const userSyncIds = forceFullReconcile ? uniqueTargetIds : toAdd;
        if (userSyncIds.length > 0) {
            const memberDocs = await studentsColl
                .find(
                    { domainId, schoolId, _id: { $in: userSyncIds }, boundUserId: { $ne: null } },
                    { projection: { boundUserId: 1 } },
                )
                .toArray();
            addedUsers = memberDocs.map((m) => m.boundUserId).filter((u): u is number => typeof u === 'number');
        }
        const affectedUids = Array.from(new Set([...removedUsers, ...addedUsers]));
        if (affectedUids.length > 0) {
            await withUserMirrorWrites(affectedUids, async () => {
                if (removedUsers.length > 0) {
                    await UserModel.coll.updateMany(
                        { _id: { $in: removedUsers } } as any,
                        { $pull: { parentUserGroupId: groupId } } as any,
                    );
                }
                if (addedUsers.length > 0) {
                    await UserModel.coll.updateMany(
                        { _id: { $in: addedUsers } } as any,
                        { $addToSet: { parentUserGroupId: groupId, parentSchoolId: schoolId } } as any,
                    );
                }
                await invalidateUserCacheByUids(affectedUids, domainId);
            });
        }
    });
}

async function pullFromUpstream(
    domainId: string,
    client: ClassSigninClient,
    configSourceInstanceId: string,
    configEpoch: string,
    forceFullSnapshot: boolean,
): Promise<{
    pullKind: 'snapshot' | 'changes';
    sourceInstanceId: string;
    epoch: string;
    pulledEntities: number;
    fullSnapshotCompleted: boolean;
}> {
    const state = await getOrInitSyncState(domainId, getClassSigninConfig().mode);

    const runSnapshot = async (): Promise<{
        pullKind: 'snapshot';
        sourceInstanceId: string;
        epoch: string;
        pulledEntities: number;
        fullSnapshotCompleted: true;
    }> => {
        const manifest = await client.getSnapshotManifest();
        if (configSourceInstanceId && manifest.sourceInstanceId !== configSourceInstanceId) {
            throw new ClassSigninProtocolError('source_generation_changed', 'source_instance_mismatch');
        }
        if (configEpoch && manifest.epoch !== configEpoch) {
            throw new ClassSigninProtocolError('source_generation_changed', 'epoch_mismatch');
        }

        const downloaded: Array<{ entity: ClassSigninParsedEntity; payloadHash: string }> = [];
        const seenKeys = new Map<string, string>();
        const totalCountsByKind: Record<string, number> = {};

        for (const pageRef of manifest.pages) {
            const page = await client.getSnapshotPage(manifest.snapshotId, pageRef);
            for (const [k, cnt] of Object.entries(page.countsByKind)) {
                totalCountsByKind[k] = (totalCountsByKind[k] || 0) + cnt;
            }
            for (const item of page.entities) {
                const key = `${item.entity.kind}:${item.entity.id}`;
                const prevHash = seenKeys.get(key);
                if (prevHash !== undefined) {
                    if (prevHash !== item.payloadHash) {
                        throw new ClassSigninProtocolError('source_generation_changed', 'revision_hash_mismatch');
                    }
                    throw new ClassSigninProtocolError('unsupported_schema', 'duplicate_entity');
                }
                seenKeys.set(key, item.payloadHash);
                downloaded.push(item);
            }
        }

        for (const [kind, expectedCount] of Object.entries(manifest.counts)) {
            if ((totalCountsByKind[kind] || 0) !== expectedCount) {
                throw new ClassSigninProtocolError('unsupported_schema', 'count_mismatch');
            }
        }

        // All snapshot pages passed SHA-256 + count verification; now commit mirrors atomically per generation.
        const now = new Date();
        const newIds: string[] = [];
        for (const item of downloaded) {
            const { entity, payloadHash } = item;
            const docId = mirrorDocId(domainId, manifest.sourceInstanceId, entity.kind, entity.id);
            newIds.push(docId);
            const archived = 'archived' in entity ? Boolean(entity.archived) : false;
            await classSigninMirrorsColl.updateOne(
                { _id: docId },
                {
                    $set: {
                        domainId,
                        sourceInstanceId: manifest.sourceInstanceId,
                        epoch: manifest.epoch,
                        kind: entity.kind,
                        sourceId: entity.id,
                        sourceSchoolId: entity.schoolId,
                        revision: entity.revision,
                        updatedAt: entity.updatedAt,
                        archived,
                        payload: entity as unknown as Record<string, unknown>,
                        payloadHash,
                        pulledAt: now,
                        projectionStatus: 'pending',
                        projectionError: null,
                    },
                },
                { upsert: true },
            );
        }

        await classSigninMirrorsColl.deleteMany({
            domainId,
            ...(newIds.length > 0 ? { _id: { $nin: newIds } } : {}),
        } as any);

        await updateSyncState(domainId, {
            sourceInstanceId: manifest.sourceInstanceId,
            epoch: manifest.epoch,
            snapshotId: manifest.snapshotId,
            cursor: manifest.resumeCursor,
            highWatermark: null,
            lastPulledAt: now,
            lastError: null,
        });

        return {
            pullKind: 'snapshot',
            sourceInstanceId: manifest.sourceInstanceId,
            epoch: manifest.epoch,
            pulledEntities: downloaded.length,
            fullSnapshotCompleted: true,
        };
    };

    const needsSnapshot =
        forceFullSnapshot ||
        !state.cursor ||
        !state.sourceInstanceId ||
        !state.epoch ||
        (Boolean(configSourceInstanceId) && state.sourceInstanceId !== configSourceInstanceId) ||
        (Boolean(configEpoch) && state.epoch !== configEpoch);

    if (needsSnapshot) {
        return await runSnapshot();
    }

    let cursor = state.cursor!;
    let currentInstanceId = state.sourceInstanceId!;
    let currentEpoch = state.epoch!;
    let pulledEntities = 0;

    for (let pageIdx = 0; pageIdx < MAX_CHANGE_PAGES_PER_RUN; pageIdx++) {
        let feedPage;
        try {
            feedPage = await client.getChanges(cursor, DEFAULT_CHANGE_LIMIT);
        } catch (err) {
            if (err instanceof ClassSigninClientError && err.code === 'source_generation_changed') {
                await updateSyncState(domainId, { cursor: null });
                return await runSnapshot();
            }
            throw err;
        }

        if (configSourceInstanceId && feedPage.sourceInstanceId !== configSourceInstanceId) {
            throw new ClassSigninProtocolError('source_generation_changed', 'source_instance_mismatch');
        }
        if (configEpoch && feedPage.epoch !== configEpoch) {
            throw new ClassSigninProtocolError('source_generation_changed', 'epoch_mismatch');
        }
        if (feedPage.sourceInstanceId !== currentInstanceId || feedPage.epoch !== currentEpoch) {
            await updateSyncState(domainId, { cursor: null });
            return await runSnapshot();
        }

        const now = new Date();
        for (const change of feedPage.changes) {
            if (change.op === 'ignored') continue;

            const sourceId = change.op === 'upsert' ? change.entity.id : change.id;
            const sourceSchoolId = change.op === 'upsert' ? change.entity.schoolId : change.schoolId;
            const incomingRevision = change.op === 'upsert' ? change.entity.revision : change.revision;
            const incomingUpdatedAt = change.op === 'upsert' ? change.entity.updatedAt : change.updatedAt;
            const docId = mirrorDocId(domainId, feedPage.sourceInstanceId, change.kind, sourceId);

            const held = await classSigninMirrorsColl.findOne({ _id: docId });
            if (held) {
                const cmp = compareRevision(incomingRevision, held.revision);
                if (cmp < 0) continue;
                if (cmp === 0) {
                    if (change.payloadHash !== held.payloadHash) {
                        throw new ClassSigninProtocolError('source_generation_changed', 'revision_hash_mismatch');
                    }
                    continue;
                }
            }

            if (change.op === 'upsert') {
                const archived = 'archived' in change.entity ? Boolean(change.entity.archived) : false;
                await classSigninMirrorsColl.updateOne(
                    { _id: docId },
                    {
                        $set: {
                            domainId,
                            sourceInstanceId: feedPage.sourceInstanceId,
                            epoch: feedPage.epoch,
                            kind: change.kind,
                            sourceId,
                            sourceSchoolId,
                            revision: incomingRevision,
                            updatedAt: incomingUpdatedAt,
                            archived,
                            payload: change.entity as unknown as Record<string, unknown>,
                            payloadHash: change.payloadHash,
                            pulledAt: now,
                            projectionStatus: 'pending',
                            projectionError: null,
                        },
                    },
                    { upsert: true },
                );
            } else {
                const existingPayload = held?.payload ?? {
                    kind: change.kind,
                    id: sourceId,
                    schoolId: sourceSchoolId,
                    archived: true,
                };
                await classSigninMirrorsColl.updateOne(
                    { _id: docId },
                    {
                        $set: {
                            domainId,
                            sourceInstanceId: feedPage.sourceInstanceId,
                            epoch: feedPage.epoch,
                            kind: change.kind,
                            sourceId,
                            sourceSchoolId,
                            revision: incomingRevision,
                            updatedAt: incomingUpdatedAt,
                            archived: true,
                            payload: { ...existingPayload, archived: true },
                            payloadHash: change.payloadHash,
                            pulledAt: now,
                            projectionStatus: 'pending',
                            projectionError: null,
                        },
                    },
                    { upsert: true },
                );
            }
            pulledEntities += 1;
        }

        cursor = feedPage.nextCursor;
        currentInstanceId = feedPage.sourceInstanceId;
        currentEpoch = feedPage.epoch;
        await updateSyncState(domainId, {
            cursor,
            highWatermark: feedPage.highWatermark,
            lastPulledAt: now,
            lastError: null,
        });

        if (!feedPage.hasMore || feedPage.nextCursor === feedPage.previousCursor) {
            break;
        }
    }

    return {
        pullKind: 'changes',
        sourceInstanceId: currentInstanceId,
        epoch: currentEpoch,
        pulledEntities,
        fullSnapshotCompleted: false,
    };
}

type ShadowReportWithMeta = ClassSigninShadowReport & { mappingSignature?: string };

function buildActiveMappingSignature(mappings: ClassSigninSchoolMapping[]): string {
    return mappings
        .map((m) => `${m.sourceSchoolId}:${m.localSchoolId.toHexString()}`)
        .sort()
        .join(',');
}

async function buildShadowReport(
    domainId: string,
    sourceInstanceId: string,
    epoch: string,
    mappings: ClassSigninSchoolMapping[],
    fullSnapshotCompleted: boolean,
    sampleLimit = SHADOW_REPORT_SAMPLE_LIMIT,
): Promise<ShadowReportWithMeta> {
    const counts = {
        willCreateStudents: 0,
        willAutoBind: 0,
        willUpdateProfiles: 0,
        conflicts: 0,
        willUpsertGroups: 0,
        willArchiveGroups: 0,
    };
    let truncated = false;
    const report: ShadowReportWithMeta = {
        generatedAt: new Date(),
        sourceInstanceId,
        epoch,
        schoolCount: mappings.length,
        willCreateStudents: [],
        willAutoBind: [],
        willUpdateProfiles: [],
        conflicts: [],
        unmatchedLegacyCount: 0,
        willUpsertGroups: [],
        willArchiveGroups: [],
        counts,
        truncated: false,
        sampleLimit,
        mappingSignature: buildActiveMappingSignature(mappings),
    };
    const pushBounded = <K extends keyof typeof counts>(
        key: K,
        item: ClassSigninShadowReport[K][number],
    ): void => {
        counts[key] += 1;
        const arr = report[key] as Array<ClassSigninShadowReport[K][number]>;
        if (arr.length < sampleLimit) {
            arr.push(item);
        } else {
            truncated = true;
        }
    };

    for (const mapping of mappings) {
        const localSchool = await schoolsColl.findOne({ domainId, _id: mapping.localSchoolId });
        if (!localSchool) continue;

        const [mirrors, localStudents, localSyncedGroups] = await Promise.all([
            classSigninMirrorsColl
                .find({ domainId, sourceInstanceId, sourceSchoolId: mapping.sourceSchoolId })
                .toArray(),
            studentsColl.find({ domainId, schoolId: mapping.localSchoolId }).toArray(),
            userGroupsColl.find({ domainId, schoolId: mapping.localSchoolId, origin: 'classsignin' }).toArray(),
        ]);

        const bySourceStudentId = new Map<string, StudentRecord>();
        const byStudentId = new Map<string, StudentRecord>();
        for (const rec of localStudents) {
            byStudentId.set(rec.studentId, rec);
            if (rec.sourceBinding?.sourceInstanceId === sourceInstanceId && rec.sourceBinding?.sourceStudentId) {
                bySourceStudentId.set(rec.sourceBinding.sourceStudentId, rec);
            }
        }

        const matchedLocalIds = new Set<string>();
        const studentMirrors = mirrors.filter((m) => m.kind === 'student');
        const activeSourceStudentIds = new Set<string>();

        const candidateStudentIdsForPrefetch: string[] = [];
        for (const mirror of studentMirrors) {
            const payload = mirror.payload as unknown as ClassSigninStudentEntity;
            if (mirror.archived || payload.state === 'disabled') continue;
            const studentNumber = normalizeStudentId(payload.studentNumber || '');
            const realName = normalizeRealName(payload.realName || '');
            if (!isValidStudentId(studentNumber) || !isValidRealName(realName)) continue;
            const localRecord = bySourceStudentId.get(mirror.sourceId) ?? byStudentId.get(studentNumber);
            if (!localRecord || localRecord.boundUserId === null) {
                candidateStudentIdsForPrefetch.push(studentNumber);
            }
        }
        const autoBindPrefetch = await prefetchAutoBindCandidates(domainId, candidateStudentIdsForPrefetch, {
            includeOccupiedBindings: true,
        });

        for (const mirror of studentMirrors) {
            const payload = mirror.payload as unknown as ClassSigninStudentEntity;
            const studentNumber = normalizeStudentId(payload.studentNumber || '');
            const realName = normalizeRealName(payload.realName || '');
            const isDisabledOrArchived = mirror.archived || payload.state === 'disabled';

            if (!mirror.archived && (!isValidStudentId(studentNumber) || !isValidRealName(realName))) {
                pushBounded('conflicts', {
                    kind: 'invalid_student_fields',
                    schoolId: mapping.localSchoolId.toHexString(),
                    sourceSchoolId: mapping.sourceSchoolId,
                    sourceStudentId: mirror.sourceId,
                    studentId: studentNumber,
                    realName,
                    reason: '学号或姓名不符合 OJ 校验规则',
                    candidateUids: [],
                });
                continue;
            }

            const matchedSource = bySourceStudentId.get(mirror.sourceId);
            if (matchedSource) {
                matchedLocalIds.add(matchedSource._id.toHexString());
                if (mirror.archived) continue;
                if (!isDisabledOrArchived) activeSourceStudentIds.add(mirror.sourceId);

                if (matchedSource.studentId !== studentNumber) {
                    const collider = byStudentId.get(studentNumber);
                    if (collider && !collider._id.equals(matchedSource._id)) {
                        pushBounded('conflicts', {
                            kind: 'student_id_collision',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `学号变更为 ${studentNumber} 时与本校现有学生记录冲突`,
                            candidateUids: [],
                        });
                        continue;
                    }
                }
                if (matchedSource.studentId !== studentNumber || matchedSource.realName !== realName) {
                    pushBounded('willUpdateProfiles', {
                        schoolId: mapping.localSchoolId.toHexString(),
                        studentRecordId: matchedSource._id.toHexString(),
                        sourceStudentId: mirror.sourceId,
                        fromStudentId: matchedSource.studentId,
                        toStudentId: studentNumber,
                        fromRealName: matchedSource.realName,
                        toRealName: realName,
                        boundUserId: matchedSource.boundUserId,
                    });
                }
                if (matchedSource.boundUserId === null && !isDisabledOrArchived) {
                    const cand = await findAutoBindCandidateUsers(
                        domainId,
                        mapping.localSchoolId,
                        studentNumber,
                        realName,
                        matchedSource._id,
                        autoBindPrefetch,
                    );
                    if (cand.kind === 'unique') {
                        pushBounded('willAutoBind', {
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            uid: cand.uid,
                        });
                    } else if (cand.kind === 'ambiguous') {
                        pushBounded('conflicts', {
                            kind: 'ambiguous_oj_users',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `存在多个同姓名同学号的 OJ 账号 (${cand.candidateUserIds.join(', ')})`,
                            candidateUids: cand.candidateUserIds,
                        });
                    } else if (cand.kind === 'occupied') {
                        pushBounded('conflicts', {
                            kind: 'oj_user_already_bound',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `匹配的 OJ 账号 UID ${cand.uid} 已绑定其他学生`,
                            candidateUids: [cand.uid],
                        });
                    }
                }
                continue;
            }

            const existingLocal = byStudentId.get(studentNumber);
            if (existingLocal) {
                matchedLocalIds.add(existingLocal._id.toHexString());
                if (existingLocal.sourceBinding?.sourceStudentId && existingLocal.sourceBinding.sourceStudentId !== mirror.sourceId) {
                    pushBounded('conflicts', {
                        kind: 'student_id_collision',
                        schoolId: mapping.localSchoolId.toHexString(),
                        sourceSchoolId: mapping.sourceSchoolId,
                        sourceStudentId: mirror.sourceId,
                        studentId: studentNumber,
                        realName,
                        reason: '同校已有另一条已关联签到学生使用相同学号',
                        candidateUids: [],
                    });
                    continue;
                }
                if (existingLocal.realName !== realName) {
                    if (existingLocal.boundUserId !== null) {
                        pushBounded('conflicts', {
                            kind: 'name_mismatch_bound',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `同学号已绑定学生姓名为 "${existingLocal.realName}"，与签到 "${realName}" 不符`,
                            candidateUids: [],
                        });
                        continue;
                    }
                    pushBounded('willUpdateProfiles', {
                        schoolId: mapping.localSchoolId.toHexString(),
                        studentRecordId: existingLocal._id.toHexString(),
                        sourceStudentId: mirror.sourceId,
                        fromStudentId: existingLocal.studentId,
                        toStudentId: studentNumber,
                        fromRealName: existingLocal.realName,
                        toRealName: realName,
                        boundUserId: null,
                    });
                }
                if (!isDisabledOrArchived) activeSourceStudentIds.add(mirror.sourceId);
                if (existingLocal.boundUserId === null && !isDisabledOrArchived) {
                    const cand = await findAutoBindCandidateUsers(
                        domainId,
                        mapping.localSchoolId,
                        studentNumber,
                        realName,
                        existingLocal._id,
                        autoBindPrefetch,
                    );
                    if (cand.kind === 'unique') {
                        pushBounded('willAutoBind', {
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            uid: cand.uid,
                        });
                    } else if (cand.kind === 'ambiguous') {
                        pushBounded('conflicts', {
                            kind: 'ambiguous_oj_users',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `存在多个同姓名同学号的 OJ 账号 (${cand.candidateUserIds.join(', ')})`,
                            candidateUids: cand.candidateUserIds,
                        });
                    } else if (cand.kind === 'occupied') {
                        pushBounded('conflicts', {
                            kind: 'oj_user_already_bound',
                            schoolId: mapping.localSchoolId.toHexString(),
                            sourceSchoolId: mapping.sourceSchoolId,
                            sourceStudentId: mirror.sourceId,
                            studentId: studentNumber,
                            realName,
                            reason: `匹配的 OJ 账号 UID ${cand.uid} 已绑定其他学生`,
                            candidateUids: [cand.uid],
                        });
                    }
                }
                continue;
            }

            if (mirror.archived) continue;
            if (!isDisabledOrArchived) activeSourceStudentIds.add(mirror.sourceId);
            pushBounded('willCreateStudents', {
                schoolId: mapping.localSchoolId.toHexString(),
                sourceSchoolId: mapping.sourceSchoolId,
                sourceStudentId: mirror.sourceId,
                studentId: studentNumber,
                realName,
            });
            if (!isDisabledOrArchived) {
                const cand = await findAutoBindCandidateUsers(
                    domainId,
                    mapping.localSchoolId,
                    studentNumber,
                    realName,
                    undefined,
                    autoBindPrefetch,
                );
                if (cand.kind === 'unique') {
                    pushBounded('willAutoBind', {
                        schoolId: mapping.localSchoolId.toHexString(),
                        sourceStudentId: mirror.sourceId,
                        studentId: studentNumber,
                        realName,
                        uid: cand.uid,
                    });
                } else if (cand.kind === 'ambiguous') {
                    pushBounded('conflicts', {
                        kind: 'ambiguous_oj_users',
                        schoolId: mapping.localSchoolId.toHexString(),
                        sourceSchoolId: mapping.sourceSchoolId,
                        sourceStudentId: mirror.sourceId,
                        studentId: studentNumber,
                        realName,
                        reason: `存在多个同姓名同学号的 OJ 账号 (${cand.candidateUserIds.join(', ')})`,
                        candidateUids: cand.candidateUserIds,
                    });
                } else if (cand.kind === 'occupied') {
                    pushBounded('conflicts', {
                        kind: 'oj_user_already_bound',
                        schoolId: mapping.localSchoolId.toHexString(),
                        sourceSchoolId: mapping.sourceSchoolId,
                        sourceStudentId: mirror.sourceId,
                        studentId: studentNumber,
                        realName,
                        reason: `匹配的 OJ 账号 UID ${cand.uid} 已绑定其他学生`,
                        candidateUids: [cand.uid],
                    });
                }
            }
        }

        for (const rec of localStudents) {
            if (!matchedLocalIds.has(rec._id.toHexString())) {
                report.unmatchedLegacyCount += 1;
            }
        }

        // Groups & cohorts preview
        const existingGroupByKey = new Map<string, UserGroup>();
        for (const g of localSyncedGroups) {
            if (g.sourceBinding?.sourceKind && g.sourceBinding?.sourceId) {
                existingGroupByKey.set(`${g.sourceBinding.sourceKind}:${g.sourceBinding.sourceId}`, g);
            }
        }

        const seenGroupKeys = new Set<string>();
        for (const mirror of mirrors.filter((m) => m.kind === 'group')) {
            const payload = mirror.payload as unknown as ClassSigninGroupEntity;
            const key = `group:${mirror.sourceId}`;
            seenGroupKeys.add(key);
            const existing = existingGroupByKey.get(key);
            const isArchived = mirror.archived || Boolean(payload.archived);
            if (isArchived) {
                if (existing && !existing.archivedAt) {
                    pushBounded('willArchiveGroups', {
                        schoolId: mapping.localSchoolId.toHexString(),
                        groupId: existing._id.toHexString(),
                        sourceKind: 'group',
                        sourceId: mirror.sourceId,
                        name: existing.name,
                    });
                }
                continue;
            }
            const name = String(payload.name || '').trim().slice(0, 120);
            const memberCount = (payload.studentIds || []).filter((id) => activeSourceStudentIds.has(id)).length;
            pushBounded('willUpsertGroups', {
                schoolId: mapping.localSchoolId.toHexString(),
                sourceKind: 'group',
                sourceId: mirror.sourceId,
                name,
                action: existing ? 'update' : 'create',
                memberCount,
            });
        }

        const courseMirrors = new Map<string, ClassSigninMirrorDoc>();
        const rosterMirrors = new Map<string, ClassSigninMirrorDoc>();
        for (const mirror of mirrors) {
            if (mirror.kind === 'course') courseMirrors.set(mirror.sourceId, mirror);
            if (mirror.kind === 'roster') rosterMirrors.set(mirror.sourceId, mirror);
        }

        for (const courseId of new Set([...courseMirrors.keys(), ...rosterMirrors.keys()])) {
            const courseMirror = courseMirrors.get(courseId);
            const rosterMirror = rosterMirrors.get(courseId);
            const key = `cohort:${courseId}`;
            seenGroupKeys.add(key);
            const existing = existingGroupByKey.get(key);
            const coursePayload = courseMirror?.payload as unknown as ClassSigninCourseEntity | undefined;
            const rosterPayload = rosterMirror?.payload as unknown as ClassSigninRosterEntity | undefined;
            const isArchived = Boolean(courseMirror?.archived || coursePayload?.archived);
            if (isArchived) {
                if (existing && !existing.archivedAt) {
                    pushBounded('willArchiveGroups', {
                        schoolId: mapping.localSchoolId.toHexString(),
                        groupId: existing._id.toHexString(),
                        sourceKind: 'cohort',
                        sourceId: courseId,
                        name: existing.name,
                    });
                }
                continue;
            }
            if (!courseMirror || !coursePayload) continue;
            const name = formatCohortGroupName(coursePayload.name || '', coursePayload.semester || '');
            const memberCount = (rosterPayload?.studentIds || []).filter((id) => activeSourceStudentIds.has(id)).length;
            pushBounded('willUpsertGroups', {
                schoolId: mapping.localSchoolId.toHexString(),
                sourceKind: 'cohort',
                sourceId: courseId,
                name,
                action: existing ? 'update' : 'create',
                memberCount,
                courseName: coursePayload.name,
                semester: coursePayload.semester,
            });
        }

        if (fullSnapshotCompleted) {
            for (const g of localSyncedGroups) {
                if (!g.archivedAt && g.sourceBinding?.sourceKind && g.sourceBinding?.sourceId) {
                    const key = `${g.sourceBinding.sourceKind}:${g.sourceBinding.sourceId}`;
                    if (!seenGroupKeys.has(key)) {
                        pushBounded('willArchiveGroups', {
                            schoolId: mapping.localSchoolId.toHexString(),
                            groupId: g._id.toHexString(),
                            sourceKind: g.sourceBinding.sourceKind,
                            sourceId: g.sourceBinding.sourceId,
                            name: g.name,
                        });
                    }
                }
            }
        }
    }

    report.truncated = truncated;
    return report;
}

async function applyMirrorsToDatabase(
    domainId: string,
    sourceInstanceId: string,
    mappings: ClassSigninSchoolMapping[],
    fullSnapshotCompleted: boolean,
): Promise<{
    appliedStudents: number;
    autoBoundStudents: number;
    conflictsCreated: number;
    appliedGroups: number;
    archivedGroups: number;
}> {
    let appliedStudents = 0;
    let autoBoundStudents = 0;
    let conflictsCreated = 0;
    let appliedGroups = 0;
    let archivedGroups = 0;

    const now = new Date();

    for (const mapping of mappings) {
        const localSchool = await schoolsColl.findOne({ domainId, _id: mapping.localSchoolId });
        if (!localSchool) {
            logger.warn('Skipping ClassSignin mapping %s: localSchool %s not found', mapping._id, mapping.localSchoolId);
            continue;
        }

        const mirrors = fullSnapshotCompleted
            ? await classSigninMirrorsColl
                  .find({ domainId, sourceInstanceId, sourceSchoolId: mapping.sourceSchoolId })
                  .toArray()
            : await classSigninMirrorsColl
                  .find({
                      domainId,
                      sourceInstanceId,
                      sourceSchoolId: mapping.sourceSchoolId,
                      projectionStatus: 'pending',
                  })
                  .toArray();

        if (!fullSnapshotCompleted && mirrors.length === 0) {
            continue;
        }

        const studentMirrors = mirrors.filter((m) => m.kind === 'student');
        const groupMirrors = mirrors.filter((m) => m.kind === 'group');
        const pendingCourseMirrors = mirrors.filter((m) => m.kind === 'course');
        const pendingRosterMirrors = mirrors.filter((m) => m.kind === 'roster');

        const needsSyncedGroups = fullSnapshotCompleted || studentMirrors.length > 0;
        const syncedGroups = needsSyncedGroups
            ? await userGroupsColl
                  .find({ domainId, schoolId: mapping.localSchoolId, origin: 'classsignin' })
                  .toArray()
            : [];
        const syncedGroupIds = syncedGroups.map((g) => g._id);

        const suppressedByStudentId = new Map<string, string>();
        if (studentMirrors.length > 0) {
            const suppressedFilter: Record<string, unknown> = {
                domainId,
                sourceInstanceId,
                localSchoolId: mapping.localSchoolId,
                suppressedRevision: { $type: 'string' },
            };
            if (!fullSnapshotCompleted) {
                suppressedFilter.sourceStudentId = { $in: studentMirrors.map((m) => m.sourceId) };
            }
            const suppressedDocs = await classSigninConflictsColl
                .find(suppressedFilter as any, { projection: { sourceStudentId: 1, suppressedRevision: 1 } })
                .toArray();
            for (const doc of suppressedDocs) {
                const rev = doc.suppressedRevision;
                if (!rev) continue;
                const prev = suppressedByStudentId.get(doc.sourceStudentId);
                if (!prev || compareRevision(rev, prev) > 0) {
                    suppressedByStudentId.set(doc.sourceStudentId, rev);
                }
            }
        }

        // 1) Student projection
        const activeRecordBySourceId = new Map<string, StudentRecord>();
        const seenSourceStudentIds = new Set<string>();
        const candidateStudentIdsForApply: string[] = [];
        for (const mirror of studentMirrors) {
            const payload = mirror.payload as unknown as ClassSigninStudentEntity;
            if (mirror.archived === true || payload.state === 'disabled') continue;
            const studentNumber = normalizeStudentId(payload.studentNumber || '');
            const realName = normalizeRealName(payload.realName || '');
            if (!isValidStudentId(studentNumber) || !isValidRealName(realName)) continue;
            candidateStudentIdsForApply.push(studentNumber);
        }
        const autoBindPrefetch = await prefetchAutoBindCandidates(domainId, candidateStudentIdsForApply);

        for (const mirror of studentMirrors) {
            seenSourceStudentIds.add(mirror.sourceId);
            const mirrorSuppressedRev =
                typeof mirror.suppressedRevision === 'string' && mirror.suppressedRevision.length > 0
                    ? mirror.suppressedRevision
                    : null;
            const conflictSuppressedRev = suppressedByStudentId.get(mirror.sourceId) ?? null;
            const effectiveSuppressedRev =
                mirrorSuppressedRev && conflictSuppressedRev
                    ? compareRevision(mirrorSuppressedRev, conflictSuppressedRev) >= 0
                        ? mirrorSuppressedRev
                        : conflictSuppressedRev
                    : mirrorSuppressedRev ?? conflictSuppressedRev;
            if (effectiveSuppressedRev && compareRevision(mirror.revision, effectiveSuppressedRev) <= 0) {
                if (mirror.projectionStatus !== 'applied' || mirror.projectionError !== null) {
                    await classSigninMirrorsColl.updateOne(
                        { _id: mirror._id },
                        { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                    );
                }
                continue;
            }
            const payload = mirror.payload as unknown as ClassSigninStudentEntity;
            const studentNumber = normalizeStudentId(payload.studentNumber || '');
            const realName = normalizeRealName(payload.realName || '');
            const isDisabled = payload.state === 'disabled';
            const isArchived = mirror.archived === true;

            if (!isArchived && (!isValidStudentId(studentNumber) || !isValidRealName(realName))) {
                await upsertOpenConflict({
                    domainId,
                    sourceInstanceId,
                    sourceSchoolId: mapping.sourceSchoolId,
                    localSchoolId: mapping.localSchoolId,
                    sourceStudentId: mirror.sourceId,
                    sourceStudentNumber: studentNumber,
                    sourceRealName: realName,
                    sourceRevision: mirror.revision,
                    kind: 'invalid_student_fields',
                    reason: '学号或姓名不符合 OJ 校验规则',
                    existingStudentRecordId: null,
                    existingStudentId: null,
                    existingRealName: null,
                    existingBoundUserId: null,
                    candidateUserIds: [],
                });
                await classSigninMirrorsColl.updateOne(
                    { _id: mirror._id },
                    { $set: { projectionStatus: 'conflict', projectionError: 'invalid_student_fields', projectedAt: now } },
                );
                conflictsCreated += 1;
                continue;
            }

            const sourceBinding: StudentSourceBinding = {
                sourceSystem: 'classsignin',
                sourceInstanceId,
                sourceStudentId: mirror.sourceId,
                sourceSchoolId: mapping.sourceSchoolId,
                sourceRevision: mirror.revision,
                sourceDisabled: isDisabled,
                sourceArchived: isArchived,
                syncedAt: now,
            };

            let record = await studentsColl.findOne({
                domainId,
                'sourceBinding.sourceInstanceId': sourceInstanceId,
                'sourceBinding.sourceStudentId': mirror.sourceId,
            });

            if (record) {
                if (isArchived) {
                    await withStudentWrites([record._id], async () => {
                        await studentsColl.updateOne(
                            { domainId, _id: record!._id },
                            {
                                $set: {
                                    'sourceBinding.sourceArchived': true,
                                    'sourceBinding.sourceDisabled': isDisabled,
                                    'sourceBinding.sourceRevision': mirror.revision,
                                    'sourceBinding.syncedAt': now,
                                },
                            },
                        );
                    });
                    const refreshed = (await studentsColl.findOne({ _id: record._id }))!;
                    await removeStudentFromSyncedGroups(domainId, refreshed, syncedGroupIds);
                    await closeOpenConflictsForStudent(domainId, sourceInstanceId, mirror.sourceId);
                    await classSigninMirrorsColl.updateOne(
                        { _id: mirror._id },
                        { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                    );
                    appliedStudents += 1;
                    continue;
                }

                // Check collision if studentNumber or schoolId changed
                if (record.studentId !== studentNumber || !record.schoolId.equals(mapping.localSchoolId)) {
                    const collider = await studentsColl.findOne({
                        domainId,
                        schoolId: mapping.localSchoolId,
                        studentId: studentNumber,
                        _id: { $ne: record._id },
                    });
                    if (collider) {
                        await upsertOpenConflict({
                            domainId,
                            sourceInstanceId,
                            sourceSchoolId: mapping.sourceSchoolId,
                            localSchoolId: mapping.localSchoolId,
                            sourceStudentId: mirror.sourceId,
                            sourceStudentNumber: studentNumber,
                            sourceRealName: realName,
                            sourceRevision: mirror.revision,
                            kind: 'student_id_collision',
                            reason: `签到学号变更为 ${studentNumber}，但同校已存在该学号记录`,
                            existingStudentRecordId: record._id,
                            existingStudentId: record.studentId,
                            existingRealName: record.realName,
                            existingBoundUserId: record.boundUserId,
                            candidateUserIds: [],
                        });
                        await classSigninMirrorsColl.updateOne(
                            { _id: mirror._id },
                            { $set: { projectionStatus: 'conflict', projectionError: 'student_id_collision', projectedAt: now } },
                        );
                        conflictsCreated += 1;
                        if (!isDisabled) activeRecordBySourceId.set(mirror.sourceId, record);
                        continue;
                    }
                }

                const oldSchoolId = record.schoolId;
                const prevStudentId = record.studentId;
                const prevRealName = record.realName;
                await withStudentWrites([record._id], async () => {
                    const updated = await studentsColl.findOneAndUpdate(
                        { domainId, _id: record!._id },
                        {
                            $set: {
                                schoolId: mapping.localSchoolId,
                                studentId: studentNumber,
                                realName,
                                enrollmentYear: deriveEnrollmentYear(studentNumber),
                                sourceBinding,
                            },
                        },
                        { returnDocument: 'after' },
                    );
                    if (updated) {
                        record = updated;
                        if (updated.boundUserId !== null) {
                            await writeBoundUserProfile(updated, updated.boundUserId, oldSchoolId);
                            if (prevStudentId !== updated.studentId || prevRealName !== updated.realName) {
                                removeUidFromPrefetch(autoBindPrefetch, prevStudentId, prevRealName, updated.boundUserId);
                            }
                        }
                    }
                });
            } else {
                const localByNumber = await studentsColl.findOne({
                    domainId,
                    schoolId: mapping.localSchoolId,
                    studentId: studentNumber,
                });

                if (localByNumber) {
                    if (
                        localByNumber.sourceBinding?.sourceStudentId &&
                        localByNumber.sourceBinding.sourceStudentId !== mirror.sourceId
                    ) {
                        await upsertOpenConflict({
                            domainId,
                            sourceInstanceId,
                            sourceSchoolId: mapping.sourceSchoolId,
                            localSchoolId: mapping.localSchoolId,
                            sourceStudentId: mirror.sourceId,
                            sourceStudentNumber: studentNumber,
                            sourceRealName: realName,
                            sourceRevision: mirror.revision,
                            kind: 'student_id_collision',
                            reason: `学号 ${studentNumber} 已被同校另一签到学生记录占用`,
                            existingStudentRecordId: localByNumber._id,
                            existingStudentId: localByNumber.studentId,
                            existingRealName: localByNumber.realName,
                            existingBoundUserId: localByNumber.boundUserId,
                            candidateUserIds: [],
                        });
                        await classSigninMirrorsColl.updateOne(
                            { _id: mirror._id },
                            { $set: { projectionStatus: 'conflict', projectionError: 'student_id_collision', projectedAt: now } },
                        );
                        conflictsCreated += 1;
                        continue;
                    }

                    if (localByNumber.realName !== realName) {
                        if (localByNumber.boundUserId !== null) {
                            await upsertOpenConflict({
                                domainId,
                                sourceInstanceId,
                                sourceSchoolId: mapping.sourceSchoolId,
                                localSchoolId: mapping.localSchoolId,
                                sourceStudentId: mirror.sourceId,
                                sourceStudentNumber: studentNumber,
                                sourceRealName: realName,
                                sourceRevision: mirror.revision,
                                kind: 'name_mismatch_bound',
                                reason: `同学号本地已绑定学生姓名为 "${localByNumber.realName}"，与签到姓名 "${realName}" 不一致`,
                                existingStudentRecordId: localByNumber._id,
                                existingStudentId: localByNumber.studentId,
                                existingRealName: localByNumber.realName,
                                existingBoundUserId: localByNumber.boundUserId,
                                candidateUserIds: [],
                            });
                            await classSigninMirrorsColl.updateOne(
                                { _id: mirror._id },
                                { $set: { projectionStatus: 'conflict', projectionError: 'name_mismatch_bound', projectedAt: now } },
                            );
                            conflictsCreated += 1;
                            continue;
                        }
                    }

                    await withStudentWrites([localByNumber._id], async () => {
                        const updated = await studentsColl.findOneAndUpdate(
                            { domainId, _id: localByNumber._id },
                            {
                                $set: {
                                    realName,
                                    enrollmentYear: deriveEnrollmentYear(studentNumber),
                                    sourceBinding,
                                },
                            },
                            { returnDocument: 'after' },
                        );
                        if (updated) {
                            record = updated;
                            if (updated.boundUserId !== null) {
                                await writeBoundUserProfile(updated, updated.boundUserId);
                            }
                        }
                    });
                } else {
                    if (isArchived) {
                        await classSigninMirrorsColl.updateOne(
                            { _id: mirror._id },
                            { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                        );
                        appliedStudents += 1;
                        continue;
                    }
                    const newRecord: StudentRecord = {
                        _id: new ObjectId(),
                        domainId,
                        schoolId: mapping.localSchoolId,
                        studentId: studentNumber,
                        realName,
                        groupIds: [],
                        boundUserId: null,
                        boundAt: null,
                        enrollmentYear: deriveEnrollmentYear(studentNumber),
                        createdAt: now,
                        createdBy: 1,
                        sourceBinding,
                    };
                    await studentsColl.insertOne(newRecord);
                    record = newRecord;
                }
            }

            if (!record) continue;

            if (isDisabled || isArchived) {
                await removeStudentFromSyncedGroups(domainId, record, syncedGroupIds);
                await closeOpenConflictsForStudent(domainId, sourceInstanceId, mirror.sourceId);
                await classSigninMirrorsColl.updateOne(
                    { _id: mirror._id },
                    { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                );
                appliedStudents += 1;
                continue;
            }

            let hadConflict = false;
            if (record.boundUserId === null) {
                const autoBindRes = await tryAutoBindRecord(
                    domainId,
                    record,
                    {
                        sourceInstanceId,
                        sourceSchoolId: mapping.sourceSchoolId,
                        sourceStudentId: mirror.sourceId,
                        sourceStudentNumber: studentNumber,
                        sourceRealName: realName,
                        sourceRevision: mirror.revision,
                    },
                    autoBindPrefetch,
                );
                if (autoBindRes.status === 'bound') {
                    autoBoundStudents += 1;
                    record = (await studentsColl.findOne({ _id: record._id })) || record;
                } else if (autoBindRes.status === 'conflict') {
                    conflictsCreated += 1;
                    hadConflict = true;
                }
            }

            if (!hadConflict) {
                await closeOpenConflictsForStudent(domainId, sourceInstanceId, mirror.sourceId);
            }
            await classSigninMirrorsColl.updateOne(
                { _id: mirror._id },
                {
                    $set: {
                        projectionStatus: hadConflict ? 'conflict' : 'applied',
                        projectionError: hadConflict ? 'auto_bind_conflict' : null,
                        projectedAt: now,
                    },
                },
            );
            activeRecordBySourceId.set(mirror.sourceId, record);
            appliedStudents += 1;
        }

        // If a full snapshot completed and a previously synced student in this school vanished from ClassSignin,
        // mark sourceArchived=true and remove from synced groups without banning their OJ account.
        if (fullSnapshotCompleted) {
            const vanished = await studentsColl
                .find({
                    domainId,
                    schoolId: mapping.localSchoolId,
                    'sourceBinding.sourceInstanceId': sourceInstanceId,
                    'sourceBinding.sourceStudentId': { $exists: true },
                } as any)
                .toArray();
            for (const rec of vanished) {
                const sid = rec.sourceBinding?.sourceStudentId;
                if (!sid || seenSourceStudentIds.has(sid)) continue;
                await withStudentWrites([rec._id], async () => {
                    await studentsColl.updateOne(
                        { domainId, _id: rec._id },
                        { $set: { 'sourceBinding.sourceArchived': true, 'sourceBinding.syncedAt': now } },
                    );
                });
                await removeStudentFromSyncedGroups(domainId, rec, syncedGroupIds);
            }
        }

        // Ensure all known disabled/archived students are out of synced groups on full snapshot.
        if (fullSnapshotCompleted && syncedGroupIds.length > 0) {
            const disabledRecords = await studentsColl
                .find({
                    domainId,
                    schoolId: mapping.localSchoolId,
                    groupIds: { $in: syncedGroupIds },
                    $or: [{ 'sourceBinding.sourceDisabled': true }, { 'sourceBinding.sourceArchived': true }],
                } as any)
                .toArray();
            for (const rec of disabledRecords) {
                await removeStudentFromSyncedGroups(domainId, rec, syncedGroupIds);
            }
        }

        // Course + Roster deduplication -> load companion mirrors on incremental runs so course/roster stay paired.
        const courseMirrors = new Map<string, ClassSigninMirrorDoc>();
        const rosterMirrors = new Map<string, ClassSigninMirrorDoc>();
        if (fullSnapshotCompleted) {
            for (const mirror of mirrors) {
                if (mirror.kind === 'course') courseMirrors.set(mirror.sourceId, mirror);
                if (mirror.kind === 'roster') rosterMirrors.set(mirror.sourceId, mirror);
            }
        } else {
            const affectedCourseIds = Array.from(
                new Set([
                    ...pendingCourseMirrors.map((m) => m.sourceId),
                    ...pendingRosterMirrors.map((m) => m.sourceId),
                ]),
            );
            if (affectedCourseIds.length > 0) {
                const companionMirrors = await classSigninMirrorsColl
                    .find({
                        domainId,
                        sourceInstanceId,
                        sourceSchoolId: mapping.sourceSchoolId,
                        kind: { $in: ['course', 'roster'] },
                        sourceId: { $in: affectedCourseIds },
                    })
                    .toArray();
                for (const mirror of companionMirrors) {
                    if (mirror.kind === 'course') courseMirrors.set(mirror.sourceId, mirror);
                    if (mirror.kind === 'roster') rosterMirrors.set(mirror.sourceId, mirror);
                }
            }
        }

        // 2) Upsert / archive synced groups (ordinary groups & course+roster cohorts)
        const hasGroupOrCohortWork = groupMirrors.length > 0 || courseMirrors.size > 0 || rosterMirrors.size > 0;
        if (hasGroupOrCohortWork) {
            const baseActiveQuery: Record<string, unknown> = {
                domainId,
                schoolId: mapping.localSchoolId,
                'sourceBinding.sourceInstanceId': sourceInstanceId,
                'sourceBinding.sourceStudentId': { $exists: true },
                'sourceBinding.sourceDisabled': { $ne: true },
                'sourceBinding.sourceArchived': { $ne: true },
            };
            if (fullSnapshotCompleted) {
                const activeRecordsAll = await studentsColl.find(baseActiveQuery as any).toArray();
                for (const rec of activeRecordsAll) {
                    if (rec.sourceBinding?.sourceStudentId) {
                        activeRecordBySourceId.set(rec.sourceBinding.sourceStudentId, rec);
                    }
                }
            } else {
                const neededStudentIds = new Set<string>();
                for (const mirror of groupMirrors) {
                    const payload = mirror.payload as unknown as ClassSigninGroupEntity;
                    if (Array.isArray(payload.studentIds)) {
                        for (const sid of payload.studentIds) {
                            if (!activeRecordBySourceId.has(sid)) neededStudentIds.add(sid);
                        }
                    }
                }
                for (const mirror of rosterMirrors.values()) {
                    const payload = mirror.payload as unknown as ClassSigninRosterEntity;
                    if (Array.isArray(payload.studentIds)) {
                        for (const sid of payload.studentIds) {
                            if (!activeRecordBySourceId.has(sid)) neededStudentIds.add(sid);
                        }
                    }
                }
                if (neededStudentIds.size > 0) {
                    const activeRecordsNeeded = await studentsColl
                        .find({
                            ...baseActiveQuery,
                            'sourceBinding.sourceStudentId': { $in: Array.from(neededStudentIds) },
                        } as any)
                        .toArray();
                    for (const rec of activeRecordsNeeded) {
                        if (rec.sourceBinding?.sourceStudentId) {
                            activeRecordBySourceId.set(rec.sourceBinding.sourceStudentId, rec);
                        }
                    }
                }
            }
        }

        const resolveTargetRecordIds = (sourceStudentIds: string[]): ObjectId[] => {
            const ids: ObjectId[] = [];
            for (const sid of sourceStudentIds) {
                const rec = activeRecordBySourceId.get(sid);
                if (rec) ids.push(rec._id);
            }
            return ids;
        };

        const seenGroupSourceKeys = new Set<string>();

        for (const mirror of groupMirrors) {
            const payload = mirror.payload as unknown as ClassSigninGroupEntity;
            seenGroupSourceKeys.add(`group:${mirror.sourceId}`);
            const isArchived = mirror.archived || Boolean(payload.archived);
            const existing = await userGroupsColl.findOne({
                domainId,
                schoolId: mapping.localSchoolId,
                origin: 'classsignin',
                'sourceBinding.sourceInstanceId': sourceInstanceId,
                'sourceBinding.sourceKind': 'group',
                'sourceBinding.sourceId': mirror.sourceId,
            });
            const sourceBinding: UserGroupSourceBinding = {
                sourceSystem: 'classsignin',
                sourceInstanceId,
                sourceKind: 'group',
                sourceId: mirror.sourceId,
                sourceRevision: mirror.revision,
            };

            if (isArchived) {
                if (existing) {
                    await userGroupsColl.updateOne(
                        { _id: existing._id, domainId },
                        {
                            $set: {
                                ...(payload.name ? { name: String(payload.name).trim().slice(0, 120) } : {}),
                                sourceBinding,
                                archivedAt: existing.archivedAt ?? now,
                            },
                        },
                    );
                    if (Array.isArray(payload.studentIds)) {
                        await reconcileGroupMembership(
                            domainId,
                            existing._id,
                            mapping.localSchoolId,
                            resolveTargetRecordIds(payload.studentIds),
                            { forceFullReconcile: fullSnapshotCompleted },
                        );
                    }
                    if (!existing.archivedAt) archivedGroups += 1;
                }
                await classSigninMirrorsColl.updateOne(
                    { _id: mirror._id },
                    { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                );
                continue;
            }

            const name = String(payload.name || '').trim().slice(0, 120) || `组-${mirror.sourceId.slice(0, 8)}`;
            let groupId: ObjectId;
            if (existing) {
                groupId = existing._id;
                await userGroupsColl.updateOne(
                    { _id: groupId, domainId },
                    {
                        $set: {
                            name,
                            origin: 'classsignin',
                            teacherAttachable: true,
                            sourceBinding,
                        },
                        $unset: { archivedAt: '' },
                    },
                );
            } else {
                groupId = new ObjectId();
                await userGroupsColl.insertOne({
                    _id: groupId,
                    domainId,
                    schoolId: mapping.localSchoolId,
                    name,
                    createdAt: now,
                    createdBy: 1,
                    origin: 'classsignin',
                    teacherAttachable: true,
                    sourceBinding,
                });
            }

            await reconcileGroupMembership(
                domainId,
                groupId,
                mapping.localSchoolId,
                resolveTargetRecordIds(payload.studentIds || []),
                { forceFullReconcile: fullSnapshotCompleted },
            );
            await classSigninMirrorsColl.updateOne(
                { _id: mirror._id },
                { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
            );
            appliedGroups += 1;
        }

        for (const courseId of new Set([...courseMirrors.keys(), ...rosterMirrors.keys()])) {
            const courseMirror = courseMirrors.get(courseId);
            const rosterMirror = rosterMirrors.get(courseId);
            seenGroupSourceKeys.add(`cohort:${courseId}`);

            const coursePayload = courseMirror?.payload as unknown as ClassSigninCourseEntity | undefined;
            const rosterPayload = rosterMirror?.payload as unknown as ClassSigninRosterEntity | undefined;
            const existing = await userGroupsColl.findOne({
                domainId,
                schoolId: mapping.localSchoolId,
                origin: 'classsignin',
                'sourceBinding.sourceInstanceId': sourceInstanceId,
                'sourceBinding.sourceKind': 'cohort',
                'sourceBinding.sourceId': courseId,
            });

            const isArchived = Boolean(courseMirror?.archived || coursePayload?.archived);
            if (isArchived) {
                if (existing) {
                    const sourceBinding: UserGroupSourceBinding = {
                        sourceSystem: 'classsignin',
                        sourceInstanceId,
                        sourceKind: 'cohort',
                        sourceId: courseId,
                        sourceRevision: `${courseMirror?.revision ?? '0'}:${rosterMirror?.revision ?? '0'}`,
                        ...(coursePayload?.name ? { courseName: coursePayload.name } : existing.sourceBinding?.courseName ? { courseName: existing.sourceBinding.courseName } : {}),
                        ...(coursePayload?.semester ? { semester: coursePayload.semester } : existing.sourceBinding?.semester ? { semester: existing.sourceBinding.semester } : {}),
                    };
                    await userGroupsColl.updateOne(
                        { _id: existing._id, domainId },
                        {
                            $set: {
                                sourceBinding,
                                archivedAt: existing.archivedAt ?? now,
                            },
                        },
                    );
                    if (!existing.archivedAt) archivedGroups += 1;
                }
                if (courseMirror && courseMirror.projectionStatus !== 'applied') {
                    await classSigninMirrorsColl.updateOne(
                        { _id: courseMirror._id },
                        { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                    );
                }
                if (rosterMirror && rosterMirror.projectionStatus !== 'applied') {
                    await classSigninMirrorsColl.updateOne(
                        { _id: rosterMirror._id },
                        { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                    );
                }
                continue;
            }

            if (!courseMirror || !coursePayload) {
                // Roster arrived before course metadata; wait for course entity unless existing cohort exists
                if (existing && rosterMirror && Array.isArray(rosterPayload?.studentIds)) {
                    await reconcileGroupMembership(
                        domainId,
                        existing._id,
                        mapping.localSchoolId,
                        resolveTargetRecordIds(rosterPayload.studentIds),
                        { forceFullReconcile: fullSnapshotCompleted },
                    );
                    await classSigninMirrorsColl.updateOne(
                        { _id: rosterMirror._id },
                        { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                    );
                    appliedGroups += 1;
                }
                continue;
            }

            const courseName = String(coursePayload.name || '').trim();
            const semester = String(coursePayload.semester || '').trim();
            const name = formatCohortGroupName(courseName, semester) || `课程-${courseId.slice(0, 8)}`;
            const sourceBinding: UserGroupSourceBinding = {
                sourceSystem: 'classsignin',
                sourceInstanceId,
                sourceKind: 'cohort',
                sourceId: courseId,
                sourceRevision: `${courseMirror.revision}:${rosterMirror?.revision ?? '0'}`,
                courseName,
                semester,
            };

            let groupId: ObjectId;
            if (existing) {
                groupId = existing._id;
                await userGroupsColl.updateOne(
                    { _id: groupId, domainId },
                    {
                        $set: {
                            name,
                            origin: 'classsignin',
                            teacherAttachable: true,
                            sourceBinding,
                        },
                        $unset: { archivedAt: '' },
                    },
                );
            } else {
                groupId = new ObjectId();
                await userGroupsColl.insertOne({
                    _id: groupId,
                    domainId,
                    schoolId: mapping.localSchoolId,
                    name,
                    createdAt: now,
                    createdBy: 1,
                    origin: 'classsignin',
                    teacherAttachable: true,
                    sourceBinding,
                });
            }

            await reconcileGroupMembership(
                domainId,
                groupId,
                mapping.localSchoolId,
                resolveTargetRecordIds(rosterPayload?.studentIds || []),
                { forceFullReconcile: fullSnapshotCompleted },
            );
            if (courseMirror.projectionStatus !== 'applied') {
                await classSigninMirrorsColl.updateOne(
                    { _id: courseMirror._id },
                    { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                );
            }
            if (rosterMirror && rosterMirror.projectionStatus !== 'applied') {
                await classSigninMirrorsColl.updateOne(
                    { _id: rosterMirror._id },
                    { $set: { projectionStatus: 'applied', projectionError: null, projectedAt: now } },
                );
            }
            appliedGroups += 1;
        }

        if (fullSnapshotCompleted) {
            for (const g of syncedGroups) {
                if (!g.archivedAt && g.sourceBinding?.sourceKind && g.sourceBinding?.sourceId) {
                    const key = `${g.sourceBinding.sourceKind}:${g.sourceBinding.sourceId}`;
                    if (!seenGroupSourceKeys.has(key)) {
                        await userGroupsColl.updateOne(
                            { _id: g._id, domainId },
                            { $set: { archivedAt: now } },
                        );
                        archivedGroups += 1;
                    }
                }
            }
        }
    }

    return {
        appliedStudents,
        autoBoundStudents,
        conflictsCreated,
        appliedGroups,
        archivedGroups,
    };
}

const activeDomainPushLocks = new Map<string, Promise<PushRunResult>>();

export async function pushChangedGroupsForDomain(
    domainId = 'system',
    options: { groupId?: ObjectId; client?: ClassSigninClient } = {},
): Promise<PushRunResult> {
    const previous = activeDomainPushLocks.get(domainId);
    const task = (async () => {
        if (previous) await previous.catch(() => undefined);
        return await executePushChangedGroupsForDomain(domainId, options);
    })();
    activeDomainPushLocks.set(domainId, task);
    try {
        return await task;
    } finally {
        if (activeDomainPushLocks.get(domainId) === task) {
            activeDomainPushLocks.delete(domainId);
        }
    }
}

async function executePushChangedGroupsForDomain(
    domainId = 'system',
    options: { groupId?: ObjectId; client?: ClassSigninClient } = {},
): Promise<PushRunResult> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled' || !config.pushEnabled) {
        return { status: 'disabled', scanned: 0, pushed: 0, failed: 0, skipped: 0 };
    }
    if (!options.client && (!config.baseUrl || !config.pushToken)) {
        return { status: 'unconfigured', scanned: 0, pushed: 0, failed: 0, skipped: 0 };
    }

    const client = options.client ?? ClassSigninClient.fromConfig(config);
    const mappings = await listEnabledSchoolMappings(domainId, config.sourceInstanceId || undefined);
    if (mappings.length === 0) {
        return { status: 'completed', scanned: 0, pushed: 0, failed: 0, skipped: 0 };
    }

    const mappingBySchool = new Map<string, ClassSigninSchoolMapping>();
    for (const m of mappings) {
        mappingBySchool.set(m.localSchoolId.toHexString(), m);
    }

    const mappedSchoolIds = mappings.map((m) => m.localSchoolId);
    const externalSourceInstance = getOjExternalSourceInstance(domainId);

    const groupFilter: Record<string, unknown> = {
        domainId,
        schoolId: { $in: mappedSchoolIds },
        origin: 'local',
        $or: [
            { ownerUid: { $exists: false } },
            { ownerUid: null },
            { syncToClassSignin: true },
            { lastSyncedRevision: { $gt: 0 } },
        ],
    };
    if (options.groupId) groupFilter._id = options.groupId;

    const candidates = await userGroupsColl.find(groupFilter as any).toArray();
    const groupsToPush = candidates.filter((g) => (g.syncRevision ?? 1) > (g.lastSyncedRevision ?? 0));

    const allTombstones = await listPendingGroupPushTombstones(domainId);
    const tombstones = options.groupId
        ? allTombstones.filter((t) => t.externalGroupId === options.groupId!.toHexString())
        : allTombstones;

    let pushed = 0;
    let failed = 0;
    let skipped = 0;

    for (const group of groupsToPush) {
        const mapping = mappingBySchool.get(group.schoolId.toHexString());
        if (!mapping) {
            skipped += 1;
            continue;
        }

        const revision = group.syncRevision ?? 1;
        const isTeacherGroup = group.ownerUid !== undefined && group.ownerUid !== null;
        const syncDisabled = isTeacherGroup && group.syncToClassSignin !== true;
        const archived = Boolean(group.archivedAt) || syncDisabled;

        let memberSourceStudentIds: string[] = [];
        let skippedLocalCount = 0;

        if (!syncDisabled) {
            const members = await studentsColl
                .find(
                    { domainId, schoolId: group.schoolId, groupIds: group._id },
                    { projection: { sourceBinding: 1 } },
                )
                .toArray();

            const idSet = new Set<string>();
            for (const member of members) {
                const sb = member.sourceBinding;
                if (
                    sb?.sourceSystem === 'classsignin' &&
                    sb.sourceInstanceId === mapping.sourceInstanceId &&
                    sb.sourceStudentId &&
                    !sb.sourceArchived
                ) {
                    idSet.add(sb.sourceStudentId);
                } else {
                    skippedLocalCount += 1;
                }
            }
            memberSourceStudentIds = Array.from(idSet).sort();
        }

        try {
            await client.pushOjGroup(group._id.toHexString(), {
                schemaVersion: 1,
                externalSourceInstance,
                externalGroupId: group._id.toHexString(),
                schoolId: mapping.sourceSchoolId,
                name: group.name.trim().slice(0, 200),
                archived,
                revision,
                memberSourceStudentIds,
                skippedLocalCount,
            });

            const now = new Date();
            const hadMissingSyncRevision = group.syncRevision === undefined;
            const casFilter = hadMissingSyncRevision
                ? {
                      _id: group._id,
                      domainId,
                      $or: [{ syncRevision: { $exists: false } }, { syncRevision: revision }],
                  }
                : { _id: group._id, domainId, syncRevision: revision };
            const cas = await userGroupsColl.updateOne(casFilter as any, {
                $set: {
                    ...(hadMissingSyncRevision ? { syncRevision: revision } : {}),
                    lastSyncedRevision: revision,
                    lastSyncStatus: 'synced',
                    lastSyncError: null,
                    lastSyncedAt: now,
                    lastSyncSkippedLocalCount: skippedLocalCount,
                },
            });
            if (cas.matchedCount === 0) {
                // Group was edited again while push was in flight; only advance lastSyncedRevision monotonically.
                await userGroupsColl.updateOne(
                    {
                        _id: group._id,
                        domainId,
                        $or: [
                            { lastSyncedRevision: { $exists: false } },
                            { lastSyncedRevision: null },
                            { lastSyncedRevision: { $lt: revision } },
                        ],
                    },
                    {
                        $set: {
                            lastSyncedRevision: revision,
                            lastSyncStatus: 'pending',
                            lastSyncError: null,
                            lastSyncedAt: now,
                            lastSyncSkippedLocalCount: skippedLocalCount,
                        },
                    },
                );
            }
            pushed += 1;
        } catch (err) {
            failed += 1;
            const summary = sanitizeErrorMessage(err);
            logger.warn(
                'domain=%s groupId=%s stage=push_group reason=%s',
                domainId,
                group._id.toHexString(),
                summary,
            );
            await userGroupsColl.updateOne(
                { _id: group._id, domainId },
                {
                    $set: {
                        lastSyncStatus: 'failed',
                        lastSyncError: summary,
                    },
                },
            );
        }
    }

    for (const tombstone of tombstones) {
        const mapping = mappingBySchool.get(tombstone.schoolId.toHexString());
        if (!mapping) {
            skipped += 1;
            continue;
        }
        try {
            await client.pushOjGroup(tombstone.externalGroupId, {
                schemaVersion: 1,
                externalSourceInstance,
                externalGroupId: tombstone.externalGroupId,
                schoolId: mapping.sourceSchoolId,
                name: tombstone.name.trim().slice(0, 200) || `deleted-${tombstone.externalGroupId.slice(0, 8)}`,
                archived: true,
                revision: tombstone.revision,
                memberSourceStudentIds: [],
                skippedLocalCount: 0,
            });
            await classSigninPushTombstonesColl.updateOne(
                { _id: tombstone._id, domainId },
                {
                    $set: {
                        status: 'synced',
                        lastError: null,
                        syncedAt: new Date(),
                    },
                },
            );
            pushed += 1;
        } catch (err) {
            failed += 1;
            const summary = sanitizeErrorMessage(err);
            await classSigninPushTombstonesColl.updateOne(
                { _id: tombstone._id, domainId },
                {
                    $set: {
                        status: 'failed',
                        lastError: summary,
                    },
                },
            );
        }
    }

    if (pushed > 0) {
        await updateSyncState(domainId, { lastPushedAt: new Date() });
    }

    return {
        status: 'completed',
        scanned: groupsToPush.length + tombstones.length,
        pushed,
        failed,
        skipped,
    };
}

export async function runClassSigninSync(
    domainId = 'system',
    options: { forceFullSnapshot?: boolean; forceShadowReport?: boolean; client?: ClassSigninClient } = {},
): Promise<SyncRunResult> {
    const config = getClassSigninConfig();
    if (config.mode === 'disabled') {
        return {
            status: 'disabled',
            mode: 'disabled',
            pullKind: 'none',
            pulledEntities: 0,
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
            pushedGroups: 0,
            pushFailedGroups: 0,
            shadowReport: null,
            error: null,
        };
    }

    if (!options.client && (!config.baseUrl || !config.pullToken)) {
        const error: ClassSigninSyncErrorInfo = {
            code: 'upstream_unavailable',
            message: 'ClassSignin baseUrl or pullToken is not configured',
            stage: 'config',
            at: new Date(),
            retryable: false,
        };
        await recordSyncFailure(domainId, config.mode, error);
        return {
            status: 'unconfigured',
            mode: config.mode,
            pullKind: 'none',
            pulledEntities: 0,
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
            pushedGroups: 0,
            pushFailedGroups: 0,
            shadowReport: null,
            error,
        };
    }

    const mappings = await listEnabledSchoolMappings(domainId, config.sourceInstanceId || undefined);
    if (mappings.length === 0) {
        const state = await getOrInitSyncState(domainId, config.mode);
        await updateSyncState(domainId, { mode: config.mode });
        return {
            status: 'no_mappings',
            mode: config.mode,
            pullKind: 'none',
            pulledEntities: 0,
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
            pushedGroups: 0,
            pushFailedGroups: 0,
            shadowReport: state.shadowReport ?? null,
            error: null,
        };
    }

    const client = options.client ?? ClassSigninClient.fromConfig(config);
    let stage = 'pull';
    try {
        const pullRes = await pullFromUpstream(
            domainId,
            client,
            config.sourceInstanceId,
            config.epoch,
            Boolean(options.forceFullSnapshot),
        );

        const activeMappings = mappings.filter((m) => m.sourceInstanceId === pullRes.sourceInstanceId);

        if (config.mode === 'shadow') {
            stage = 'shadow_report';
            const existingState = await getOrInitSyncState(domainId, 'shadow');
            const existingShadow = (existingState.shadowReport ?? null) as ShadowReportWithMeta | null;
            const currentMappingSignature = buildActiveMappingSignature(activeMappings);
            const canReuseShadowReport =
                !options.forceShadowReport &&
                !pullRes.fullSnapshotCompleted &&
                pullRes.pulledEntities === 0 &&
                existingState.mode === 'shadow' &&
                existingShadow !== null &&
                existingShadow.sourceInstanceId === pullRes.sourceInstanceId &&
                existingShadow.epoch === pullRes.epoch &&
                existingShadow.schoolCount === activeMappings.length &&
                typeof existingShadow.mappingSignature === 'string' &&
                existingShadow.mappingSignature === currentMappingSignature;

            const shadowReport = canReuseShadowReport
                ? existingShadow
                : await buildShadowReport(
                      domainId,
                      pullRes.sourceInstanceId,
                      pullRes.epoch,
                      activeMappings,
                      pullRes.fullSnapshotCompleted,
                  );
            await updateSyncState(domainId, {
                mode: 'shadow',
                ...(canReuseShadowReport ? {} : { shadowReport }),
                consecutiveFailures: 0,
                lastError: null,
            });
            return {
                status: 'completed',
                mode: 'shadow',
                pullKind: pullRes.pullKind,
                pulledEntities: pullRes.pulledEntities,
                appliedStudents: 0,
                autoBoundStudents: 0,
                conflictsCreated: shadowReport.counts?.conflicts ?? shadowReport.conflicts.length,
                appliedGroups: 0,
                archivedGroups: 0,
                pushedGroups: 0,
                pushFailedGroups: 0,
                shadowReport,
                error: null,
            };
        }

        stage = 'project';
        let projRes = {
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
        };
        let shouldProject = pullRes.fullSnapshotCompleted || pullRes.pulledEntities > 0;
        if (!shouldProject && pullRes.pullKind === 'changes') {
            const mappedSourceSchoolIds = activeMappings.map((m) => m.sourceSchoolId);
            const hasPendingMirror =
                mappedSourceSchoolIds.length > 0
                    ? Boolean(
                          await classSigninMirrorsColl.findOne(
                              {
                                  domainId,
                                  sourceInstanceId: pullRes.sourceInstanceId,
                                  sourceSchoolId: { $in: mappedSourceSchoolIds },
                                  projectionStatus: 'pending',
                              },
                              { projection: { _id: 1 } },
                          ),
                      )
                    : false;
            shouldProject = hasPendingMirror;
        }

        if (shouldProject) {
            projRes = await applyMirrorsToDatabase(
                domainId,
                pullRes.sourceInstanceId,
                activeMappings,
                pullRes.fullSnapshotCompleted,
            );
            await updateSyncState(domainId, {
                mode: 'enabled',
                lastFullyAppliedAt: new Date(),
                consecutiveFailures: 0,
                lastError: null,
            });
        } else {
            await updateSyncState(domainId, {
                mode: 'enabled',
                consecutiveFailures: 0,
                lastError: null,
            });
        }

        stage = 'push';
        const pushRes = config.pushEnabled
            ? await pushChangedGroupsForDomain(domainId, { client })
            : { status: 'disabled' as const, scanned: 0, pushed: 0, failed: 0, skipped: 0 };

        return {
            status: 'completed',
            mode: 'enabled',
            pullKind: pullRes.pullKind,
            pulledEntities: pullRes.pulledEntities,
            appliedStudents: projRes.appliedStudents,
            autoBoundStudents: projRes.autoBoundStudents,
            conflictsCreated: projRes.conflictsCreated,
            appliedGroups: projRes.appliedGroups,
            archivedGroups: projRes.archivedGroups,
            pushedGroups: pushRes.pushed,
            pushFailedGroups: pushRes.failed,
            shadowReport: null,
            error: null,
        };
    } catch (err) {
        const error = toSyncErrorInfo(err, stage);
        logger.warn('domain=%s stage=%s code=%s reason=%s', domainId, stage, error.code, error.message);
        await recordSyncFailure(domainId, config.mode, error);
        return {
            status: 'failed',
            mode: config.mode,
            pullKind: 'none',
            pulledEntities: 0,
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
            pushedGroups: 0,
            pushFailedGroups: 0,
            shadowReport: null,
            error,
        };
    }
}

export async function resolveStudentConflict(input: ResolveConflictInput): Promise<ClassSigninConflict> {
    const initialConflict = await classSigninConflictsColl.findOne({ _id: input.conflictId, domainId: input.domainId });
    if (!initialConflict) {
        throw new ValidationError('conflictId', null, localizedErrorText`同步冲突记录不存在`);
    }

    return withConflictGate(
        initialConflict.domainId,
        initialConflict.sourceInstanceId,
        initialConflict.sourceStudentId,
        async () => {
            const conflict = await classSigninConflictsColl.findOne({ _id: input.conflictId, domainId: input.domainId });
            if (!conflict) {
                throw new ValidationError('conflictId', null, localizedErrorText`同步冲突记录不存在`);
            }
            if (conflict.status !== 'open') {
                throw new ValidationError('conflictId', null, localizedErrorText`该同步冲突已被处理`);
            }

            const now = new Date();
            const mirrorId = mirrorDocId(input.domainId, conflict.sourceInstanceId, 'student', conflict.sourceStudentId);
            const sourceBinding: StudentSourceBinding = {
                sourceSystem: 'classsignin',
                sourceInstanceId: conflict.sourceInstanceId,
                sourceStudentId: conflict.sourceStudentId,
                sourceSchoolId: conflict.sourceSchoolId,
                sourceRevision: conflict.sourceRevision,
                sourceDisabled: false,
                sourceArchived: false,
                syncedAt: now,
            };
            const assertConflictOpen = async () => {
                const live = await classSigninConflictsColl.findOne(
                    { _id: conflict._id, domainId: input.domainId },
                    { projection: { status: 1 } },
                );
                if (!live || live.status !== 'open') {
                    throw new ValidationError('conflictId', null, localizedErrorText`冲突状态已变更`);
                }
            };

            if (input.action === 'dismiss' || input.action === 'keep_local') {
                const updated = await classSigninConflictsColl.findOneAndUpdate(
                    { _id: conflict._id, domainId: input.domainId, status: 'open' },
                    {
                        $set: {
                            status: input.action === 'dismiss' ? 'dismissed' : 'resolved',
                            resolvedAction: input.action,
                            resolvedBy: input.actorUid,
                            resolvedAt: now,
                            suppressedRevision: conflict.sourceRevision,
                            updatedAt: now,
                        },
                    },
                    { returnDocument: 'after' },
                );
                if (!updated) throw new ValidationError('conflictId', null, localizedErrorText`冲突状态已变更`);
                await classSigninMirrorsColl.updateOne(
                    { _id: mirrorId },
                    {
                        $set: {
                            projectionStatus: 'applied',
                            projectionError: null,
                            projectedAt: now,
                            suppressedRevision: conflict.sourceRevision,
                            suppressedAction: input.action,
                        },
                    },
                );
                return updated;
            }

            if (input.action === 'keep_unbound') {
                if (
                    conflict.kind === 'name_mismatch_bound' ||
                    conflict.kind === 'invalid_student_fields' ||
                    conflict.kind === 'student_id_collision'
                ) {
                    throw new ValidationError('action', null, localizedErrorText`当前冲突类型不允许执行「暂保持未绑定」`);
                }
                if (
                    !isValidStudentId(normalizeStudentId(conflict.sourceStudentNumber)) ||
                    !isValidRealName(normalizeRealName(conflict.sourceRealName))
                ) {
                    throw new ValidationError('action', null, localizedErrorText`学号或姓名不符合 OJ 校验规则，无法写入学生记录`);
                }
                let record = conflict.existingStudentRecordId
                    ? await studentsColl.findOne({ _id: conflict.existingStudentRecordId, domainId: input.domainId })
                    : await studentsColl.findOne({
                          domainId: input.domainId,
                          schoolId: conflict.localSchoolId,
                          studentId: conflict.sourceStudentNumber,
                      });
                let createdNewRecord = false;
                let prevRecordSnapshot: { realName: string; sourceBinding?: StudentSourceBinding } | null = null;
                if (!record) {
                    await assertConflictOpen();
                    record = {
                        _id: new ObjectId(),
                        domainId: input.domainId,
                        schoolId: conflict.localSchoolId,
                        studentId: conflict.sourceStudentNumber,
                        realName: conflict.sourceRealName,
                        groupIds: [],
                        boundUserId: null,
                        boundAt: null,
                        enrollmentYear: deriveEnrollmentYear(conflict.sourceStudentNumber),
                        createdAt: now,
                        createdBy: input.actorUid,
                        sourceBinding,
                    };
                    await studentsColl.insertOne(record);
                    createdNewRecord = true;
                } else {
                    if (record.boundUserId !== null) {
                        throw new ValidationError('action', null, localizedErrorText`已绑定学生记录不能直接「暂保持未绑定」`);
                    }
                    if (
                        record.studentId !== conflict.sourceStudentNumber ||
                        !record.schoolId.equals(conflict.localSchoolId) ||
                        (record.sourceBinding?.sourceStudentId && record.sourceBinding.sourceStudentId !== conflict.sourceStudentId)
                    ) {
                        throw new ValidationError('conflictId', null, localizedErrorText`目标学生记录学号、学校或同步来源不匹配`);
                    }
                    await withStudentWrites([record._id], async () => {
                        await assertConflictOpen();
                        const fresh = await studentsColl.findOne({ _id: record!._id, domainId: input.domainId });
                        if (!fresh || fresh.boundUserId !== null) {
                            throw new ValidationError('conflictId', null, localizedErrorText`该学生记录已被绑定，请刷新冲突列表`);
                        }
                        prevRecordSnapshot = { realName: fresh.realName, sourceBinding: fresh.sourceBinding };
                        const updatedRec = await studentsColl.updateOne(
                            { _id: record!._id, domainId: input.domainId, boundUserId: null },
                            { $set: { realName: conflict.sourceRealName, sourceBinding } },
                        );
                        if (updatedRec.matchedCount === 0) {
                            throw new ValidationError('conflictId', null, localizedErrorText`该学生记录已被绑定，请刷新冲突列表`);
                        }
                    });
                }
                const updated = await classSigninConflictsColl.findOneAndUpdate(
                    { _id: conflict._id, domainId: input.domainId, status: 'open' },
                    {
                        $set: {
                            status: 'resolved',
                            resolvedAction: 'keep_unbound',
                            resolvedBy: input.actorUid,
                            resolvedAt: now,
                            suppressedRevision: conflict.sourceRevision,
                            updatedAt: now,
                        },
                    },
                    { returnDocument: 'after' },
                );
                if (!updated) {
                    if (createdNewRecord) {
                        await studentsColl.deleteOne({
                            _id: record._id,
                            domainId: input.domainId,
                            boundUserId: null,
                            'sourceBinding.syncedAt': now,
                        });
                    } else if (prevRecordSnapshot) {
                        const snap = prevRecordSnapshot as { realName: string; sourceBinding?: StudentSourceBinding };
                        await withStudentWrites([record._id], async () => {
                            await studentsColl.updateOne(
                                { _id: record!._id, domainId: input.domainId, boundUserId: null, 'sourceBinding.syncedAt': now },
                                snap.sourceBinding
                                    ? { $set: { realName: snap.realName, sourceBinding: snap.sourceBinding } }
                                    : { $set: { realName: snap.realName }, $unset: { sourceBinding: '' } as any },
                            );
                        });
                    }
                    throw new ValidationError('conflictId', null, localizedErrorText`冲突状态已变更`);
                }
                await classSigninMirrorsColl.updateOne(
                    { _id: mirrorId },
                    {
                        $set: {
                            projectionStatus: 'applied',
                            projectionError: null,
                            projectedAt: now,
                            suppressedRevision: conflict.sourceRevision,
                            suppressedAction: 'keep_unbound',
                        },
                    },
                );
                return updated;
            }

            if (input.action === 'bind_uid') {
                if (conflict.kind === 'invalid_student_fields' || conflict.kind === 'student_id_collision') {
                    throw new ValidationError('action', null, localizedErrorText`当前冲突类型不允许直接绑定 UID`);
                }
                if (
                    !isValidStudentId(normalizeStudentId(conflict.sourceStudentNumber)) ||
                    !isValidRealName(normalizeRealName(conflict.sourceRealName))
                ) {
                    throw new ValidationError('action', null, localizedErrorText`学号或姓名不符合 OJ 校验规则，无法写入学生记录`);
                }
                const uid = input.targetUid;
                if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 1) {
                    throw new ValidationError('targetUid', null, localizedErrorText`必须指定有效的目标 OJ UID`);
                }
                const user = await UserModel.coll.findOne({ _id: uid } as any);
                if (!user || (user as any).isTemporary === true || (user as any).isVirtual === true) {
                    throw new ValidationError('targetUid', null, localizedErrorText`目标 OJ 用户不存在或不可绑定学生`);
                }

                let record = conflict.existingStudentRecordId
                    ? await studentsColl.findOne({ _id: conflict.existingStudentRecordId, domainId: input.domainId })
                    : await studentsColl.findOne({
                          domainId: input.domainId,
                          schoolId: conflict.localSchoolId,
                          studentId: conflict.sourceStudentNumber,
                      });
                if (
                    record &&
                    (record.studentId !== conflict.sourceStudentNumber ||
                        !record.schoolId.equals(conflict.localSchoolId) ||
                        (record.sourceBinding?.sourceStudentId && record.sourceBinding.sourceStudentId !== conflict.sourceStudentId))
                ) {
                    throw new ValidationError('conflictId', null, localizedErrorText`目标学生记录学号、学校或同步来源不匹配`);
                }

                const existingOccupation = await studentsColl.findOne({
                    domainId: input.domainId,
                    boundUserId: uid,
                    ...(record ? { _id: { $ne: record._id } } : {}),
                });
                if (existingOccupation) {
                    throw new ValidationError('targetUid', null, localizedErrorText`该 OJ 账号已绑定到学生 ${existingOccupation.studentId}`);
                }

                let createdNewRecord = false;
                let writtenRecord: StudentRecord | null = null;
                let prevRecordSnapshot: {
                    realName: string;
                    boundUserId: number | null;
                    boundAt: Date | null;
                    sourceBinding?: StudentSourceBinding;
                } | null = null;
                let prevUserSnapshot: UserMirrorSnapshot | null = null;

                if (!record) {
                    await assertConflictOpen();
                    record = {
                        _id: new ObjectId(),
                        domainId: input.domainId,
                        schoolId: conflict.localSchoolId,
                        studentId: conflict.sourceStudentNumber,
                        realName: conflict.sourceRealName,
                        groupIds: [],
                        boundUserId: uid,
                        boundAt: now,
                        enrollmentYear: deriveEnrollmentYear(conflict.sourceStudentNumber),
                        createdAt: now,
                        createdBy: input.actorUid,
                        sourceBinding,
                    };
                    await studentsColl.insertOne(record);
                    createdNewRecord = true;
                    writtenRecord = record;
                    prevUserSnapshot = await writeBoundUserProfileWithSnapshot(record, uid);
                } else {
                    await withStudentWrites([record._id], async () => {
                        await assertConflictOpen();
                        const fresh = await studentsColl.findOne({
                            _id: record!._id,
                            domainId: input.domainId,
                            $or: [{ boundUserId: null }, { boundUserId: uid }],
                        });
                        if (!fresh) {
                            throw new ValidationError('conflictId', null, localizedErrorText`该学生记录已被其他账号绑定`);
                        }
                        prevRecordSnapshot = {
                            realName: fresh.realName,
                            boundUserId: fresh.boundUserId,
                            boundAt: fresh.boundAt,
                            sourceBinding: fresh.sourceBinding,
                        };
                        const updatedRec = await studentsColl.findOneAndUpdate(
                            {
                                _id: record!._id,
                                domainId: input.domainId,
                                $or: [{ boundUserId: null }, { boundUserId: uid }],
                            },
                            {
                                $set: {
                                    realName: conflict.sourceRealName,
                                    boundUserId: uid,
                                    boundAt: now,
                                    sourceBinding,
                                },
                            },
                            { returnDocument: 'after' },
                        );
                        if (!updatedRec) {
                            throw new ValidationError('conflictId', null, localizedErrorText`该学生记录已被其他账号绑定`);
                        }
                        writtenRecord = updatedRec;
                        prevUserSnapshot = await writeBoundUserProfileWithSnapshot(updatedRec, uid);
                    });
                }

                const updated = await classSigninConflictsColl.findOneAndUpdate(
                    { _id: conflict._id, domainId: input.domainId, status: 'open' },
                    {
                        $set: {
                            status: 'resolved',
                            resolvedAction: `bind_uid:${uid}`,
                            resolvedBy: input.actorUid,
                            resolvedAt: now,
                            updatedAt: now,
                        },
                    },
                    { returnDocument: 'after' },
                );
                if (!updated) {
                    if (createdNewRecord && writtenRecord) {
                        await studentsColl.deleteOne({
                            _id: writtenRecord._id,
                            domainId: input.domainId,
                            boundUserId: uid,
                            boundAt: now,
                            'sourceBinding.syncedAt': now,
                        });
                        await revertUserMirrorSnapshot(writtenRecord, uid, prevUserSnapshot);
                    } else if (prevRecordSnapshot && writtenRecord) {
                        const snap = prevRecordSnapshot as {
                            realName: string;
                            boundUserId: number | null;
                            boundAt: Date | null;
                            sourceBinding?: StudentSourceBinding;
                        };
                        await withStudentWrites([writtenRecord._id], async () => {
                            await studentsColl.updateOne(
                                {
                                    _id: writtenRecord!._id,
                                    domainId: input.domainId,
                                    boundUserId: uid,
                                    boundAt: now,
                                    'sourceBinding.syncedAt': now,
                                },
                                snap.sourceBinding
                                    ? {
                                          $set: {
                                              realName: snap.realName,
                                              boundUserId: snap.boundUserId,
                                              boundAt: snap.boundAt,
                                              sourceBinding: snap.sourceBinding,
                                          },
                                      }
                                    : {
                                          $set: {
                                              realName: snap.realName,
                                              boundUserId: snap.boundUserId,
                                              boundAt: snap.boundAt,
                                          },
                                          $unset: { sourceBinding: '' } as any,
                                      },
                            );
                            await revertUserMirrorSnapshot(writtenRecord!, uid, prevUserSnapshot);
                        });
                    }
                    throw new ValidationError('conflictId', null, localizedErrorText`冲突状态已变更`);
                }
                await classSigninMirrorsColl.updateOne(
                    { _id: mirrorId },
                    {
                        $set: {
                            projectionStatus: 'applied',
                            projectionError: null,
                            projectedAt: now,
                            suppressedRevision: null,
                            suppressedAction: null,
                        },
                    },
                );
                return updated;
            }

            if (input.action === 'accept_classsignin') {
                if (
                    conflict.kind === 'invalid_student_fields' ||
                    !isValidStudentId(normalizeStudentId(conflict.sourceStudentNumber)) ||
                    !isValidRealName(normalizeRealName(conflict.sourceRealName))
                ) {
                    throw new ValidationError('action', null, localizedErrorText`学号或姓名不符合 OJ 校验规则，无法采用签到资料`);
                }
                const record = conflict.existingStudentRecordId
                    ? await studentsColl.findOne({ _id: conflict.existingStudentRecordId, domainId: input.domainId })
                    : await studentsColl.findOne({
                          domainId: input.domainId,
                          schoolId: conflict.localSchoolId,
                          studentId: conflict.sourceStudentNumber,
                      });
                if (!record) {
                    throw new ValidationError('conflictId', null, localizedErrorText`未找到对应的本地学生记录`);
                }
                if (record.sourceBinding?.sourceStudentId && record.sourceBinding.sourceStudentId !== conflict.sourceStudentId) {
                    throw new ValidationError('conflictId', null, localizedErrorText`目标本地学生记录已绑定另一签到学生`);
                }
                if (record.studentId !== conflict.sourceStudentNumber || !record.schoolId.equals(conflict.localSchoolId)) {
                    const collider = await studentsColl.findOne({
                        domainId: input.domainId,
                        schoolId: conflict.localSchoolId,
                        studentId: conflict.sourceStudentNumber,
                        _id: { $ne: record._id },
                    });
                    if (collider) {
                        throw new ValidationError('conflictId', null, localizedErrorText`目标学号仍被同校其他学生记录占用`);
                    }
                }
                let prevRecordSnapshot: {
                    schoolId: ObjectId;
                    studentId: string;
                    realName: string;
                    enrollmentYear: number | null;
                    sourceBinding?: StudentSourceBinding;
                } | null = null;
                let writtenRecord: StudentRecord | null = null;
                let prevUserSnapshot: UserMirrorSnapshot | null = null;
                let restoredOldSchoolId: ObjectId | undefined;
                await withStudentWrites([record._id], async () => {
                    await assertConflictOpen();
                    const fresh = await studentsColl.findOne({ _id: record._id, domainId: input.domainId });
                    if (!fresh) {
                        throw new ValidationError('conflictId', null, localizedErrorText`未找到对应的本地学生记录`);
                    }
                    restoredOldSchoolId = fresh.schoolId;
                    prevRecordSnapshot = {
                        schoolId: fresh.schoolId,
                        studentId: fresh.studentId,
                        realName: fresh.realName,
                        enrollmentYear: fresh.enrollmentYear,
                        sourceBinding: fresh.sourceBinding,
                    };
                    const updatedRec = await studentsColl.findOneAndUpdate(
                        { _id: record._id, domainId: input.domainId },
                        {
                            $set: {
                                schoolId: conflict.localSchoolId,
                                studentId: conflict.sourceStudentNumber,
                                realName: conflict.sourceRealName,
                                enrollmentYear: deriveEnrollmentYear(conflict.sourceStudentNumber),
                                sourceBinding,
                            },
                        },
                        { returnDocument: 'after' },
                    );
                    if (updatedRec) {
                        writtenRecord = updatedRec;
                        if (updatedRec.boundUserId !== null) {
                            prevUserSnapshot = await writeBoundUserProfileWithSnapshot(updatedRec, updatedRec.boundUserId, restoredOldSchoolId);
                        }
                    }
                });
                const updated = await classSigninConflictsColl.findOneAndUpdate(
                    { _id: conflict._id, domainId: input.domainId, status: 'open' },
                    {
                        $set: {
                            status: 'resolved',
                            resolvedAction: 'accept_classsignin',
                            resolvedBy: input.actorUid,
                            resolvedAt: now,
                            updatedAt: now,
                        },
                    },
                    { returnDocument: 'after' },
                );
                if (!updated) {
                    if (prevRecordSnapshot && writtenRecord) {
                        const snap = prevRecordSnapshot as {
                            schoolId: ObjectId;
                            studentId: string;
                            realName: string;
                            enrollmentYear: number | null;
                            sourceBinding?: StudentSourceBinding;
                        };
                        await withStudentWrites([record._id], async () => {
                            await studentsColl.updateOne(
                                { _id: record._id, domainId: input.domainId, 'sourceBinding.syncedAt': now },
                                snap.sourceBinding
                                    ? {
                                          $set: {
                                              schoolId: snap.schoolId,
                                              studentId: snap.studentId,
                                              realName: snap.realName,
                                              enrollmentYear: snap.enrollmentYear,
                                              sourceBinding: snap.sourceBinding,
                                          },
                                      }
                                    : {
                                          $set: {
                                              schoolId: snap.schoolId,
                                              studentId: snap.studentId,
                                              realName: snap.realName,
                                              enrollmentYear: snap.enrollmentYear,
                                          },
                                          $unset: { sourceBinding: '' } as any,
                                      },
                            );
                            if (writtenRecord!.boundUserId !== null) {
                                await revertUserMirrorSnapshot(
                                    writtenRecord!,
                                    writtenRecord!.boundUserId,
                                    prevUserSnapshot,
                                    restoredOldSchoolId,
                                );
                            }
                        });
                    }
                    throw new ValidationError('conflictId', null, localizedErrorText`冲突状态已变更`);
                }
                await classSigninMirrorsColl.updateOne(
                    { _id: mirrorId },
                    {
                        $set: {
                            projectionStatus: 'applied',
                            projectionError: null,
                            projectedAt: now,
                            suppressedRevision: null,
                            suppressedAction: null,
                        },
                    },
                );
                return updated;
            }

            throw new ValidationError('action', null, localizedErrorText`无效的冲突处理动作`);
        },
    );
}
