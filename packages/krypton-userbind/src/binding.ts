/**
 * The three binding paths and the lookup / claim contracts.
 *
 * Path ① — invite tokens. Three flavors (BindTokenKind):
 *   - student     : one-shot, points at a StudentRecord, direct bind
 *   - school      : shared, points at a School, "fill studentId+realName → match roster"
 *   - user_group  : shared, points at a UserGroup, same as school + auto-join group
 *
 * Path ② — request + approval: `submitBindingRequest` + `approveBindingRequest`
 *           When triggered from a school/user_group token's "no_match" branch,
 *           BindingRequest.sourceTokenId + .targetUserGroupId are populated
 *           so the approval handler can auto-join after creating the record.
 *
 * Path ③ — Vigil proctor approval (lives outside this module — Vigil calls
 *           the OJ-side `/api/vigil/temporary-user` endpoint).
 *
 * `lookupStudent` is the read contract Phase 3 (Vigil integration) depends on.
 * `claimTemporaryAccount` lets a real account "absorb" a temp account's records.
 */
import type { Filter } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { DocumentModel, localizedErrorText, ObjectId, ValidationError, UserModel, NotFoundError } from 'hydrooj';
import RecordModel from 'hydrooj/src/model/record';
import { randomBytes } from 'node:crypto';
import { bindingRequestsColl, bindTokensColl, schoolsColl, studentsColl, userGroupsColl } from './db';
import { notifyBindingRequest } from './binding-notification';
import { isSchoolSynced } from './classsignin/store';
import { deriveEnrollmentYear, bumpLocalGroupRevision, userBindModel, writeBoundProfile } from './model';
import { invalidateUserCacheByUids } from './user-cache';
import { withStudentWrites } from './student-writes';
import { withUserMirrorWrites } from './user-mirror-writes';
import { resolveVigilTeamEligibility } from './vigil-team-eligibility';
import type {
    BindToken,
    BindTokenKind,
    BindingRequest,
    LookupStudentResult,
    RosterLookupOutcome,
    School,
    SchoolBindToken,
    StudentBindToken,
    StudentRecord,
    UserGroupBindToken,
} from './types';

const logger = new Logger('userbind.vigil-eligibility');
const rosterLogger = new Logger('userbind');

function randomTokenId(): string {
    return randomBytes(32).toString('hex');
}

function nowDate(): Date {
    return new Date();
}

// ─── Path ① — invite tokens: generation ───────────────────────────────────

export async function generateStudentInviteToken(
    domainId: string,
    studentRecordId: ObjectId,
    createdBy: number,
    ttlMs?: number,
): Promise<StudentBindToken> {
    const student = await studentsColl.findOne({ domainId, _id: studentRecordId });
    if (!student) throw new NotFoundError(localizedErrorText`Student record`);
    if (student.boundUserId) {
        throw new ValidationError('studentRecord', null, localizedErrorText`This student is already bound; cannot generate a new invite token`);
    }
    const doc: StudentBindToken = {
        _id: randomTokenId(),
        domainId,
        kind: 'student',
        studentRecordId,
        createdAt: nowDate(),
        createdBy,
        expiresAt: ttlMs ? new Date(Date.now() + ttlMs) : null,
        used: false,
        usedBy: null,
        usedAt: null,
    };
    await bindTokensColl.insertOne(doc);
    return doc;
}

export async function generateSchoolInviteToken(domainId: string, schoolId: ObjectId, createdBy: number, ttlMs?: number): Promise<SchoolBindToken> {
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new NotFoundError(localizedErrorText`School`);
    const doc: SchoolBindToken = {
        _id: randomTokenId(),
        domainId,
        kind: 'school',
        schoolId,
        createdAt: nowDate(),
        createdBy,
        expiresAt: ttlMs ? new Date(Date.now() + ttlMs) : null,
        used: false,
        usedBy: null,
        usedAt: null,
    };
    await bindTokensColl.insertOne(doc);
    return doc;
}

export async function generateUserGroupInviteToken(
    domainId: string,
    userGroupId: ObjectId,
    createdBy: number,
    ttlMs?: number,
): Promise<UserGroupBindToken> {
    const group = await userGroupsColl.findOne({ domainId, _id: userGroupId });
    if (!group) throw new NotFoundError(localizedErrorText`UserGroup`);
    if (group.archivedAt) throw new ValidationError('userGroupId', null, localizedErrorText`该用户组已归档，无法生成邀请`);
    if (group.origin === 'classsignin') {
        throw new ValidationError('userGroupId', null, localizedErrorText`来自签到系统的用户组为只读，无法生成邀请链接`);
    }
    const doc: UserGroupBindToken = {
        _id: randomTokenId(),
        domainId,
        kind: 'user_group',
        userGroupId,
        createdAt: nowDate(),
        createdBy,
        expiresAt: ttlMs ? new Date(Date.now() + ttlMs) : null,
        used: false,
        usedBy: null,
        usedAt: null,
    };
    await bindTokensColl.insertOne(doc);
    return doc;
}

// ─── Path ① — invite tokens: inspection ───────────────────────────────────

/** Fetch a token by id without consuming. Throws if invalid/expired. */
export async function getInviteToken(tokenId: string): Promise<BindToken> {
    const token = await bindTokensColl.findOne({ _id: tokenId });
    if (!token) throw new NotFoundError(localizedErrorText`Bind token`);
    if (token.expiresAt && token.expiresAt < nowDate()) {
        throw new ValidationError('token', null, localizedErrorText`Token expired`);
    }
    if (token.kind === 'student' && token.used) {
        throw new ValidationError('token', null, localizedErrorText`Token already used`);
    }
    // 归档组的既有邀请链接（多次可用、可能永不过期）在落地页即拒绝，
    // 防止归档后继续扩员（PLAN §9）。
    if (token.kind === 'user_group') {
        const group = await userGroupsColl.findOne({ domainId: token.domainId, _id: token.userGroupId });
        if (group?.archivedAt) throw new ValidationError('token', null, localizedErrorText`该邀请对应的用户组已归档`);
        if (group?.origin === 'classsignin') {
            throw new ValidationError('token', null, localizedErrorText`该邀请对应的用户组来自签到系统（只读），无法通过邀请加入`);
        }
    }
    return token as BindToken;
}

/**
 * Look up the (signed-in) user against a school's student roster, given studentId + realName.
 * Used by `school` and `user_group` token landing flows.
 */
export async function rosterLookup(
    domainId: string,
    schoolId: ObjectId,
    studentIdInput: string,
    realNameInput: string,
    callerUid: number,
): Promise<RosterLookupOutcome> {
    const record = await studentsColl.findOne({
        domainId,
        schoolId,
        studentId: studentIdInput.trim(),
        realName: realNameInput.trim(),
    });
    if (!record) return { kind: 'no_match' };
    if (!record.boundUserId) return { kind: 'matched_unbound', studentRecord: record };
    if (record.boundUserId === callerUid) return { kind: 'matched_self', studentRecord: record };
    return { kind: 'matched_other', boundToUid: record.boundUserId };
}

// ─── Path ① — invite tokens: consumption ──────────────────────────────────

export async function consumeStudentInviteToken(tokenId: string, userId: number): Promise<{ studentRecord: StudentRecord; school: School }> {
    const token = await bindTokensColl.findOne({ _id: tokenId, kind: 'student' });
    if (!token) throw new NotFoundError(localizedErrorText`Bind token`);
    if (token.used) throw new ValidationError('token', null, localizedErrorText`Token already used`);
    if (token.expiresAt && token.expiresAt < nowDate()) {
        throw new ValidationError('token', null, localizedErrorText`Token expired`);
    }
    const studentRecordId = (token as StudentBindToken).studentRecordId;
    const student = await studentsColl.findOne({ _id: studentRecordId });
    if (!student) throw new NotFoundError(localizedErrorText`Student record`);
    if (student.boundUserId) {
        await bindTokensColl.updateOne({ _id: tokenId }, { $set: { used: true, usedAt: nowDate() } });
        throw new ValidationError('studentRecord', null, localizedErrorText`This student is already bound`);
    }
    const { studentRecord, school } = await bindMatchedStudent(student, userId);
    await bindTokensColl.updateOne(
        { _id: tokenId },
        {
            $set: { used: true, usedBy: userId, usedAt: nowDate() },
        },
    );
    return { studentRecord, school };
}

/** Consume a school-kind token after a successful roster match. Binds + sets school. */
export async function bindMatchedStudent(
    record: StudentRecord,
    userId: number,
    extraGroupId?: ObjectId,
): Promise<{ studentRecord: StudentRecord; school: School }> {
    return withStudentWrites([record._id], () => bindStudentRecord(record, userId, extraGroupId));
}

async function bindStudentRecord(record: StudentRecord, userId: number, extraGroupId?: ObjectId) {
    if (record.boundUserId && record.boundUserId !== userId) {
        throw new ValidationError('studentRecord', null, localizedErrorText`Already bound to another user`);
    }
    if (typeof (UserModel as any).coll?.findOne === 'function') {
        const targetUser = await UserModel.coll.findOne({ _id: userId } as any, { projection: { _id: 1, isVirtual: 1 } });
        if ((targetUser as any)?.isVirtual === true) {
            throw new ValidationError('userId', null, localizedErrorText`虚拟账号不能绑定学生信息`);
        }
    }
    const school = await schoolsColl.findOne({ _id: record.schoolId });
    if (!school) throw new NotFoundError(localizedErrorText`School`);

    // 归档组拦截必须在这里（任何写入之前）——落地页 POST 的 matched_unbound
    // 分支和管理员审批 approveBindingRequest 都汇聚到本函数，是归档后继续
    // 扩员的主干路径（第二轮对抗审查发现 #1）。
    let extraGroup: import('./types').UserGroup | null = null;
    if (extraGroupId) {
        extraGroup = await userGroupsColl.findOne({ _id: extraGroupId });
        if (extraGroup?.archivedAt) {
            throw new ValidationError('userGroupId', null, localizedErrorText`该邀请对应的用户组已归档，无法加入`);
        }
        if (extraGroup?.origin === 'classsignin') {
            throw new ValidationError('userGroupId', null, localizedErrorText`来自签到系统的用户组为只读，无法通过邀请加入`);
        }
    }

    const existingBinding = await studentsColl.findOne({ domainId: record.domainId, boundUserId: userId });
    if (existingBinding && !existingBinding._id.equals(record._id)) {
        throw new ValidationError(
            'studentRecord',
            null,
            localizedErrorText`Your account is already bound to studentId "${existingBinding.studentId}"`,
        );
    }

    const now = nowDate();
    // CAS: only claim an unbound record or re-apply the same uid (idempotent self-bind).
    const casResult = await studentsColl.updateOne(
        { _id: record._id, $or: [{ boundUserId: null }, { boundUserId: userId }] },
        {
            $set: { boundUserId: userId, boundAt: now },
            $addToSet: extraGroupId ? { groupIds: extraGroupId as any } : ({} as any),
        },
    );
    const refreshed = await studentsColl.findOne({ _id: record._id });
    if (!refreshed) throw new NotFoundError(localizedErrorText`Student record`);
    if (casResult.matchedCount === 0 || refreshed.boundUserId !== userId) {
        throw new ValidationError('studentRecord', null, localizedErrorText`Already bound to another user`);
    }
    await writeBoundProfile(refreshed, userId);
    if (extraGroup && !record.groupIds.some((id) => id.equals(extraGroup._id))) {
        await bumpLocalGroupRevision(record.domainId, extraGroup);
    }
    return { studentRecord: refreshed, school };
}

export interface UnbindStudentResult {
    studentRecordId: ObjectId;
    unboundUserId: number;
}

/**
 * Admin-only inverse of `bindMatchedStudent`. CAS-refuses if the current
 * `boundUserId` is not the expected uid. Clears the Hydro user fields that
 * bind wrote (`studentId`, `realName`, and the school/group mirrors).
 */
export async function unbindStudent(
    domainId: string,
    studentRecordId: ObjectId,
    expectedBoundUserId: number,
): Promise<UnbindStudentResult> {
    return withStudentWrites([studentRecordId], () => unbindStudentRecord(domainId, studentRecordId, expectedBoundUserId));
}

async function unbindStudentRecord(domainId: string, studentRecordId: ObjectId, expectedBoundUserId: number) {
    if (!Number.isSafeInteger(expectedBoundUserId) || expectedBoundUserId <= 0) {
        throw new ValidationError('expectedBoundUserId', null, localizedErrorText`解绑时必须指定当前绑定的账号 UID`);
    }

    const record = await studentsColl.findOne({ domainId, _id: studentRecordId });
    if (!record) throw new NotFoundError(localizedErrorText`Student record`);
    if (record.boundUserId && record.boundUserId !== expectedBoundUserId) {
        throw new ValidationError('expectedBoundUserId', null, localizedErrorText`该学生记录当前绑定的账号已变化，请刷新后再解绑`);
    }

    if (record.boundUserId) {
        const casResult = await studentsColl.updateOne(
            { domainId, _id: studentRecordId, boundUserId: expectedBoundUserId },
            { $set: { boundUserId: null, boundAt: null } },
        );
        if (casResult.matchedCount === 0) {
            throw new ValidationError('expectedBoundUserId', null, localizedErrorText`该学生记录当前绑定的账号已变化，请刷新后再解绑`);
        }
    }

    return withUserMirrorWrites([expectedBoundUserId], async () => {
        const liveBindings = await studentsColl
            .find({ boundUserId: expectedBoundUserId }, { projection: { _id: 1, schoolId: 1, groupIds: 1, studentId: 1, realName: 1 } })
            .toArray();
        if (liveBindings.length > 0) {
            const liveSchoolIds = new Set(liveBindings.map((item) => item.schoolId.toHexString()));
            const liveGroupIds = new Set(liveBindings.flatMap((item) => (item.groupIds || []).map((id) => id.toHexString())));
            const partialPull: Record<string, unknown> = {};
            if (!liveSchoolIds.has(record.schoolId.toHexString())) {
                partialPull.parentSchoolId = record.schoolId;
            }
            const unusedGroupIds = (record.groupIds || []).filter((id) => !liveGroupIds.has(id.toHexString()));
            if (unusedGroupIds.length > 0) {
                partialPull.parentUserGroupId = { $in: unusedGroupIds };
            }
            if (Object.keys(partialPull).length > 0) {
                await UserModel.coll.updateOne(
                    { _id: expectedBoundUserId } as any,
                    { $pull: partialPull } as any,
                );
            }
            const fallbackBinding = liveBindings[0];
            const currentUser = await UserModel.coll.findOne(
                { _id: expectedBoundUserId } as any,
                { projection: { boundStudentRecordId: 1, studentId: 1 } },
            );
            const liveIdHexes = new Set(liveBindings.map((item) => item._id.toHexString()));
            const currentBoundHex =
                currentUser?.boundStudentRecordId && typeof (currentUser.boundStudentRecordId as { toHexString?: unknown }).toHexString === 'function'
                    ? (currentUser.boundStudentRecordId as ObjectId).toHexString()
                    : typeof currentUser?.boundStudentRecordId === 'string'
                        ? currentUser.boundStudentRecordId
                        : null;
            const shouldRepoint = Boolean(
                currentUser &&
                    (currentBoundHex === studentRecordId.toHexString() ||
                        (currentUser.boundStudentRecordId == null && currentUser.studentId === record.studentId) ||
                        (currentBoundHex !== null && !liveIdHexes.has(currentBoundHex))),
            );
            if (shouldRepoint) {
                await UserModel.coll.updateOne(
                    { _id: expectedBoundUserId } as any,
                    {
                        $set: {
                            boundStudentRecordId: fallbackBinding._id,
                            studentId: fallbackBinding.studentId,
                            realName: fallbackBinding.realName,
                        },
                    } as any,
                );
            }
            await invalidateUserCacheByUids([expectedBoundUserId], domainId);
            rosterLogger.info(
                'Skipped full profile clear after unbind because uid=%d still owns studentRecordId=%s (liveBindings=%d)',
                expectedBoundUserId,
                liveBindings[0]._id.toHexString(),
                liveBindings.length,
            );
            return { studentRecordId, unboundUserId: expectedBoundUserId };
        }

        const pull: Record<string, unknown> = { parentSchoolId: record.schoolId };
        if (record.groupIds.length > 0) {
            pull.parentUserGroupId = { $in: record.groupIds };
        }
        const clearResult = await UserModel.coll.updateOne(
            {
                _id: expectedBoundUserId,
                $or: [{ boundStudentRecordId: studentRecordId }, { boundStudentRecordId: null, studentId: record.studentId }],
            } as any,
            {
                $unset: { studentId: '', realName: '', boundStudentRecordId: '' },
                $pull: pull,
            } as any,
        );
        if (clearResult.matchedCount === 0) {
            // Still pull this unbound record's school/group mirrors when liveBindings is empty
            // (e.g. a concurrent unbind for another domain has not yet run or already cleared identity).
            const pullOnly = await UserModel.coll.updateOne(
                { _id: expectedBoundUserId } as any,
                { $pull: pull } as any,
            );
            if (pullOnly.matchedCount > 0) {
                await invalidateUserCacheByUids([expectedBoundUserId], domainId);
            }
            return { studentRecordId, unboundUserId: expectedBoundUserId };
        }
        await invalidateUserCacheByUids([expectedBoundUserId], domainId);
        rosterLogger.info(
            'Unbound student record domain=%s studentRecordId=%s uid=%d',
            domainId,
            studentRecordId.toHexString(),
            expectedBoundUserId,
        );

        return { studentRecordId, unboundUserId: expectedBoundUserId };
    });
}

export type BindingRequestApprovalIssue =
    | { kind: 'name_mismatch'; studentRecordId: ObjectId; rosterRealName: string; boundUserId: number | null }
    | { kind: 'occupied'; studentRecordId: ObjectId; rosterRealName: string; boundUserId: number };

/** Read-only diagnosis for the approve UI. Does not rewrite the request. */
export async function diagnoseBindingRequestApproval(req: BindingRequest): Promise<BindingRequestApprovalIssue | null> {
    const record = await studentsColl.findOne({
        domainId: req.domainId,
        schoolId: req.schoolId,
        studentId: req.studentIdInput,
    });
    if (!record) return null;
    if (record.realName !== req.realNameInput) {
        return {
            kind: 'name_mismatch',
            studentRecordId: record._id,
            rosterRealName: record.realName,
            boundUserId: record.boundUserId,
        };
    }
    if (record.boundUserId && record.boundUserId !== req.userId) {
        return {
            kind: 'occupied',
            studentRecordId: record._id,
            rosterRealName: record.realName,
            boundUserId: record.boundUserId,
        };
    }
    return null;
}

export type BindByRosterResult =
    | { kind: 'bound'; studentRecord: StudentRecord; school: School }
    | { kind: 'already_bound'; studentRecord: StudentRecord; school: School | null }
    | { kind: 'queued'; request: BindingRequest };

export async function bindByRosterOrQueue(
    domainId: string,
    schoolId: ObjectId,
    userId: number,
    studentIdInput: string,
    realNameInput: string,
    signingGroupIds?: ObjectId[],
): Promise<BindByRosterResult> {
    const outcome = await rosterLookup(domainId, schoolId, studentIdInput, realNameInput, userId);
    if (signingGroupIds) {
        if (outcome.kind === 'no_match') {
            throw new ValidationError('studentRecord', null, localizedErrorText`学号或姓名与花名册不一致，请核对后重试，或联系管理员补录、更正。`);
        }
        if ((outcome.kind === 'matched_unbound' || outcome.kind === 'matched_self')
            && !outcome.studentRecord.groupIds.some((groupId) => signingGroupIds.some((id) => id.equals(groupId)))) {
            throw new ValidationError('studentRecord', null, localizedErrorText`你不在本次签署名单中，请联系管理员。`);
        }
    }
    if (outcome.kind === 'matched_unbound') {
        const { studentRecord, school } = await bindMatchedStudent(outcome.studentRecord, userId);
        await bindingRequestsColl.updateMany(
            { domainId, userId, status: 'pending', claimTempUserId: null },
            {
                $set: {
                    status: 'rejected',
                    rejectReason: '已通过花名册匹配完成绑定',
                    reviewedBy: null,
                    reviewedAt: nowDate(),
                },
            },
        );
        return { kind: 'bound', studentRecord, school };
    }
    if (outcome.kind === 'matched_self') {
        const school = await schoolsColl.findOne({ _id: outcome.studentRecord.schoolId });
        return { kind: 'already_bound', studentRecord: outcome.studentRecord, school };
    }
    if (outcome.kind === 'matched_other') {
        throw new ValidationError(
            'studentRecord',
            null,
            localizedErrorText`该学生身份已被其他账号绑定（UID ${outcome.boundToUid}）。如有错误请联系管理员。`,
        );
    }
    if (!signingGroupIds && (await isSchoolSynced(domainId, schoolId))) {
        throw new ValidationError(
            'studentRecord',
            null,
            localizedErrorText`未在签到系统名册中找到匹配学号和姓名，请核对或联系老师在签到系统录入后重试`,
        );
    }
    const request = await submitBindingRequest(domainId, userId, schoolId, studentIdInput, realNameInput);
    return { kind: 'queued', request };
}

export async function bindByRosterOnly(
    domainId: string, schoolId: ObjectId, userId: number, studentId: string, realName: string, groupIds: ObjectId[],
): Promise<Exclude<BindByRosterResult, { kind: 'queued' }>> {
    if (!Array.isArray(groupIds) || !groupIds.length || groupIds.some((id) => !(id instanceof ObjectId))) {
        throw new ValidationError('groupIds', null, localizedErrorText`签署活动缺少有效名单范围，请联系管理员。`);
    }
    const result = await bindByRosterOrQueue(domainId, schoolId, userId, studentId, realName, groupIds);
    if (result.kind === 'queued') throw new TypeError('roster-only binding must not create an application');
    if (!result.school) throw new NotFoundError(localizedErrorText`School`);
    return result;
}

/**
 * Consume a user_group-kind token for a user who already has a matching student record.
 * (i.e. roster matched 'matched_self'.) Just adds the group to user + student.
 */
export async function joinUserGroup(userId: number, studentRecord: StudentRecord, userGroupId: ObjectId): Promise<void> {
    await withStudentWrites([studentRecord._id], async () => {
        const { domainId, schoolId, _id } = studentRecord;
        const group = await userGroupsColl.findOne({ _id: userGroupId, domainId, schoolId });
        if (!group) throw new ValidationError('userGroupId', null, localizedErrorText`用户组不存在`);
        if (group.archivedAt) throw new ValidationError('userGroupId', null, localizedErrorText`该用户组已归档，无法加入`);
        if (group.origin === 'classsignin') {
            throw new ValidationError('userGroupId', null, localizedErrorText`来自签到系统的用户组为只读，无法加入`);
        }
        const before = await studentsColl.findOne(
            { _id, domainId, schoolId, boundUserId: userId },
            { projection: { groupIds: 1 } },
        );
        if (!before) throw new ValidationError('student', null, localizedErrorText`学生记录刚刚被修改，请刷新后重试`);
        const wasMember = before.groupIds.some((id) => id.equals(userGroupId));
        const result = await studentsColl.updateOne({ _id, domainId, schoolId, boundUserId: userId }, { $addToSet: { groupIds: userGroupId } });
        if (!result.matchedCount) throw new ValidationError('student', null, localizedErrorText`学生记录刚刚被修改，请刷新后重试`);
        await withUserMirrorWrites([userId], async () => {
            await UserModel.coll.updateOne({ _id: userId }, { $addToSet: { parentUserGroupId: userGroupId } });
            await invalidateUserCacheByUids([userId], domainId);
        });
        if (!wasMember) {
            await bumpLocalGroupRevision(domainId, group);
        }
    });
}

/**
 * Legacy entry point preserved for callers still on the old single-kind API.
 * Routes to `consumeStudentInviteToken` for kind='student' tokens; rejects others.
 */
export async function consumeInviteToken(tokenId: string, userId: number): Promise<{ studentRecord: StudentRecord; school: School }> {
    const token = await bindTokensColl.findOne({ _id: tokenId });
    if (!token) throw new NotFoundError(localizedErrorText`Bind token`);
    if (token.kind && token.kind !== 'student') {
        throw new ValidationError('token', null, localizedErrorText`This invite link requires the new landing flow; visit it in a browser instead.`);
    }
    return await consumeStudentInviteToken(tokenId, userId);
}

export interface ListInviteTokensFilter {
    studentRecordId?: ObjectId;
    schoolId?: ObjectId;
    userGroupId?: ObjectId;
    kind?: BindTokenKind;
    usedOnly?: boolean;
    unusedOnly?: boolean;
}

export interface ListInviteTokensPageOptions {
    page?: number;
    limit?: number;
}

export interface ListInviteTokensPageResult {
    tokens: BindToken[];
    total: number;
    page: number;
    pageCount: number;
}

function buildInviteTokensFilter(domainId: string, filter: ListInviteTokensFilter = {}): Filter<BindToken> {
    const mongo: Filter<BindToken> = { domainId } as any;
    if (filter.studentRecordId) (mongo as any).studentRecordId = filter.studentRecordId;
    if (filter.schoolId) (mongo as any).schoolId = filter.schoolId;
    if (filter.userGroupId) (mongo as any).userGroupId = filter.userGroupId;
    if (filter.kind) (mongo as any).kind = filter.kind;
    if (filter.usedOnly) (mongo as any).used = true;
    if (filter.unusedOnly) (mongo as any).used = false;
    return mongo;
}

export async function listInviteTokens(domainId: string, filter: ListInviteTokensFilter = {}): Promise<BindToken[]> {
    const mongo = buildInviteTokensFilter(domainId, filter);
    return (await bindTokensColl.find(mongo).sort({ createdAt: -1 }).toArray()) as BindToken[];
}

export async function listInviteTokensPaginated(
    domainId: string,
    filter: ListInviteTokensFilter = {},
    options: ListInviteTokensPageOptions = {},
): Promise<ListInviteTokensPageResult> {
    const mongo = buildInviteTokensFilter(domainId, filter);
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 50)));
    const page = Math.max(1, Math.floor(options.page || 1));
    const [total, tokens] = await Promise.all([
        bindTokensColl.countDocuments(mongo),
        bindTokensColl
            .find(mongo)
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray() as Promise<BindToken[]>,
    ]);
    const pageCount = Math.max(1, Math.ceil(total / limit));
    return { tokens, total, page, pageCount };
}

export async function revokeInviteToken(tokenId: string): Promise<void> {
    const token = await bindTokensColl.findOne({ _id: tokenId });
    if (!token) return;
    await bindTokensColl.deleteOne({ _id: tokenId });
}

// ─── Path ② — binding requests ────────────────────────────────────────────

export interface SubmitBindingRequestOpts {
    sourceTokenId?: string;
    targetUserGroupId?: ObjectId;
    claimTempUserId?: number;
}

export async function submitBindingRequest(
    domainId: string,
    userId: number,
    schoolId: ObjectId,
    studentIdInput: string,
    realNameInput: string,
    opts: SubmitBindingRequestOpts = {},
): Promise<BindingRequest> {
    studentIdInput = (studentIdInput || '').trim();
    realNameInput = (realNameInput || '').trim();
    if (!studentIdInput || !realNameInput) {
        throw new ValidationError('input', null, localizedErrorText`studentId and realName are required`);
    }
    const school = await schoolsColl.findOne({ domainId, _id: schoolId });
    if (!school) throw new NotFoundError(localizedErrorText`School`);
    if (opts.claimTempUserId == null && (await isSchoolSynced(domainId, schoolId))) {
        throw new ValidationError(
            'studentRecord',
            null,
            localizedErrorText`未在签到系统名册中找到匹配学号和姓名，请核对或联系老师在签到系统录入后重试`,
        );
    }

    // Reject if the same user already has a *pending* request.
    const pending = await bindingRequestsColl.findOne({
        domainId,
        userId,
        status: 'pending',
    });
    if (pending) {
        throw new ValidationError(
            'request',
            null,
            localizedErrorText`You already have a pending binding application. Please wait for the admin review.`,
        );
    }

    if (opts.claimTempUserId != null) {
        await requireClaimCandidate(domainId, studentIdInput, realNameInput, opts.claimTempUserId);
    }
    const doc: BindingRequest = {
        _id: new ObjectId(),
        domainId,
        userId,
        studentIdInput,
        realNameInput,
        schoolId,
        status: 'pending',
        createdAt: nowDate(),
        reviewedBy: null,
        reviewedAt: null,
        rejectReason: null,
        sourceTokenId: opts.sourceTokenId || null,
        targetUserGroupId: opts.targetUserGroupId || null,
        claimTempUserId: opts.claimTempUserId ?? null,
    };
    await bindingRequestsColl.insertOne(doc);
    await notifyBindingRequest(doc._id);
    return doc;
}

export interface ListBindingRequestsFilter {
    status?: BindingRequest['status'];
    userId?: number;
    schoolId?: ObjectId;
    limit?: number;
    skip?: number;
}

export async function listBindingRequests(
    domainId: string,
    filter: ListBindingRequestsFilter = {},
): Promise<{ docs: BindingRequest[]; total: number }> {
    const mongo: Filter<BindingRequest> = { domainId };
    if (filter.status) mongo.status = filter.status;
    if (filter.userId !== undefined) mongo.userId = filter.userId;
    if (filter.schoolId) mongo.schoolId = filter.schoolId;
    const total = await bindingRequestsColl.countDocuments(mongo);
    const docs = await bindingRequestsColl
        .find(mongo)
        .sort({ createdAt: -1 })
        .skip(filter.skip || 0)
        .limit(filter.limit || 30)
        .toArray();
    return { docs, total };
}

export async function getBindingRequest(id: ObjectId): Promise<BindingRequest | null> {
    return await bindingRequestsColl.findOne({ _id: id });
}

export async function approveBindingRequest(requestId: ObjectId, reviewerUid: number): Promise<void> {
    const req = await bindingRequestsColl.findOne({ _id: requestId });
    if (!req) throw new NotFoundError(localizedErrorText`BindingRequest`);
    if (req.status !== 'pending') {
        throw new ValidationError('status', null, localizedErrorText`Request is already ${req.status}`);
    }

    if (req.claimTempUserId != null) {
        await requireClaimCandidate(req.domainId, req.studentIdInput, req.realNameInput, req.claimTempUserId, req.userId);
    }

    const schoolSynced = await isSchoolSynced(req.domainId, req.schoolId);

    // Locate or create the student record.
    let record = await studentsColl.findOne({
        domainId: req.domainId,
        schoolId: req.schoolId,
        studentId: req.studentIdInput,
    });
    if (!record) {
        if (schoolSynced) {
            if (req.claimTempUserId == null) {
                throw new ValidationError(
                    'studentRecord',
                    null,
                    localizedErrorText`该学校已开启签到系统同步，名册中不存在该学生记录，无法凭空新建；请等待签到系统同步或驳回该申请`,
                );
            }
        } else {
            // Create a fresh record under the named school.
            record = {
                _id: new ObjectId(),
                domainId: req.domainId,
                schoolId: req.schoolId,
                studentId: req.studentIdInput,
                realName: req.realNameInput,
                groupIds: [],
                boundUserId: null,
                boundAt: null,
                enrollmentYear: deriveEnrollmentYear(req.studentIdInput),
                createdAt: nowDate(),
                createdBy: reviewerUid,
            };
            await studentsColl.insertOne(record);
        }
    } else if (record.realName !== req.realNameInput) {
        throw new ValidationError(
            'realName',
            null,
            localizedErrorText`花名册中该学号的姓名与申请姓名不一致。请先编辑学生记录中的姓名，或驳回申请，不要直接改写申请内容。`,
        );
    } else if (record.boundUserId && record.boundUserId !== req.userId) {
        throw new ValidationError(
            'studentRecord',
            null,
            localizedErrorText`该学号已绑定其他账号。请先解绑该学生记录，或驳回申请，不要直接改写申请内容。`,
        );
    }

    // Special path: claim temp user — instead of binding the requester user,
    // we transfer ownership of the temp uid's data to the requester. We delegate
    // to userBindModel.claimTemporaryAccount.
    if (req.claimTempUserId != null) {
        await userBindModel.claimTemporaryAccount(req.claimTempUserId, req.userId);
    } else {
        if (!record) throw new NotFoundError(localizedErrorText`Student record`);
        // Bind record to the requesting user, auto-join targetUserGroupId if set.
        await bindMatchedStudent(record, req.userId, req.targetUserGroupId || undefined);
    }

    await bindingRequestsColl.updateOne({ _id: requestId }, { $set: { status: 'approved', reviewedBy: reviewerUid, reviewedAt: nowDate() } });
}

export async function rejectBindingRequest(requestId: ObjectId, reviewerUid: number, reason: string): Promise<void> {
    const trimmed = (reason || '').trim();
    if (!trimmed) {
        throw new ValidationError('reason', null, localizedErrorText`Reject reason is required`);
    }
    const req = await bindingRequestsColl.findOne({ _id: requestId });
    if (!req) throw new NotFoundError(localizedErrorText`BindingRequest`);
    if (req.status !== 'pending') {
        throw new ValidationError('status', null, localizedErrorText`Request is already ${req.status}`);
    }
    await bindingRequestsColl.updateOne(
        { _id: requestId },
        {
            $set: {
                status: 'rejected',
                reviewedBy: reviewerUid,
                reviewedAt: nowDate(),
                rejectReason: trimmed,
            },
        },
    );
}

// ─── Lookup contract (Phase 3 — Vigil integration) ────────────────────────

function normalizeLookupStudentId(input: string): string {
    return (input || '').trim().normalize('NFKC');
}

function normalizeLookupRealName(input: string): string {
    return (input || '')
        .trim()
        .normalize('NFKC')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\s+/g, '');
}

function objectIdEquals(a: ObjectId, b: ObjectId): boolean {
    return a.toString() === b.toString();
}

function uniqueObjectIds(ids: ObjectId[]): ObjectId[] {
    const seen = new Set<string>();
    const out: ObjectId[] = [];
    for (const id of ids) {
        const key = id.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(id);
    }
    return out;
}

async function buildLookupResultFromRecords(records: StudentRecord[], requestedContestId?: string): Promise<LookupStudentResult> {
    const boundRecords = records.filter((r) => !!r.boundUserId);
    if (boundRecords.length === 0) {
        return { found: false, eligibleContestIds: [], reason: 'not_bound' };
    }

    const requestedContestObjectId = requestedContestId && ObjectId.isValid(requestedContestId) ? new ObjectId(requestedContestId) : null;
    const candidates: Array<{
        record: StudentRecord;
        userId: number;
        eligibleContestIds: ObjectId[];
    }> = [];
    for (const record of boundRecords) {
        const userId = record.boundUserId!;
        const eligibleContestIds = await userBindModel.computeEligibleContests(record.domainId, userId);
        candidates.push({ record, userId, eligibleContestIds });
    }

    const contestHits = requestedContestObjectId
        ? candidates.filter((c) => c.eligibleContestIds.some((id) => objectIdEquals(id, requestedContestObjectId)))
        : [];
    if (requestedContestObjectId && contestHits.length === 0) {
        const userIds = Array.from(new Set(candidates.map((c) => c.userId)));
        if (userIds.length !== 1) {
            return { found: false, eligibleContestIds: [], reason: 'ambiguous_match' };
        }
        const matched = candidates.find((c) => c.userId === userIds[0])!;
        return {
            found: true,
            userId: matched.userId,
            domainId: matched.record.domainId,
            eligibleContestIds: [],
        };
    }
    const nonEmpty = candidates.filter((c) => c.eligibleContestIds.length > 0);
    const pool = contestHits.length > 0 ? contestHits : nonEmpty.length > 0 ? nonEmpty : candidates;
    const userIds = Array.from(new Set(pool.map((c) => c.userId)));
    if (userIds.length !== 1) {
        return { found: false, eligibleContestIds: [], reason: 'ambiguous_match' };
    }
    const userId = userIds[0];
    const matched = pool.filter((c) => c.userId === userId);
    const eligibleContestIds = uniqueObjectIds(matched.flatMap((c) => c.eligibleContestIds));
    return {
        found: true,
        userId,
        domainId: matched[0].record.domainId,
        eligibleContestIds,
    };
}

export async function lookupStudent(
    domainId: string,
    studentIdInput: string,
    realNameInput: string,
    options: { contestId?: string } = {},
): Promise<LookupStudentResult> {
    const sid = normalizeLookupStudentId(studentIdInput);
    const name = normalizeLookupRealName(realNameInput);
    if (!sid || !name) return { found: false, eligibleContestIds: [], reason: 'no_match' };

    const sameDomainRecords = (await studentsColl.find({ domainId, studentId: sid }).toArray()).filter(
        (r) => normalizeLookupRealName(r.realName) === name,
    );
    if (sameDomainRecords.length > 0) {
        const sameDomainResult = await buildLookupResultFromRecords(sameDomainRecords, options.contestId);
        if (sameDomainResult.found) return sameDomainResult;
    }

    // Vigil may be configured with a default domain while the contest and
    // roster live in another domain. Treat the supplied domain as a hint, then
    // fall back to a global lookup only when it resolves to one unambiguous
    // bound OJ user. This keeps existing strict behavior for ambiguous data
    // while preventing valid client login requests from becoming "未知考生".
    const allDomainRecords = (await studentsColl.find({ studentId: sid }).toArray()).filter((r) => normalizeLookupRealName(r.realName) === name);
    if (allDomainRecords.length === 0) {
        return { found: false, eligibleContestIds: [], reason: 'no_match' };
    }
    return await buildLookupResultFromRecords(allDomainRecords, options.contestId);
}

// ─── Eligible contests for a user (Phase 3 — Vigil integration) ──────────

function scopeMatchesContest(tdoc: any, record: StudentRecord): boolean {
    if (tdoc.participantScopeMode === 'schools') {
        const wantIds = (tdoc.participantSchoolIds || []).map((id: ObjectId) => id.toString());
        return !!record.schoolId && wantIds.includes(record.schoolId.toString());
    }
    if (tdoc.participantScopeMode === 'groups') {
        const wantIds = (tdoc.participantGroupIds || []).map((id: ObjectId) => id.toString());
        return (record.groupIds || []).some((id) => wantIds.includes(id.toString()));
    }
    return true;
}

async function legacyHydroContestAccess(domainId: string, tdoc: any, uid: number): Promise<boolean> {
    if (tdoc.assign?.length) {
        const userModel = require('hydrooj/src/model/user').default;
        const groups = await userModel.listGroup(domainId, uid);
        const groupNames = groups.map((g: any) => g.name);
        if (!tdoc.assign.some((name: string) => groupNames.includes(name))) return false;
    }
    if (tdoc._code) {
        const contest = require('hydrooj/src/model/contest');
        const tsdoc = await (contest as any).getStatus(domainId, tdoc.docId, uid);
        if (!tsdoc?.attend) return false;
    }
    return true;
}

function isClientCandidateTime(contestModel: any, tdoc: any, now: number): boolean {
    const dayMs = 24 * 60 * 60 * 1000;
    const begin = tdoc.beginAt?.getTime?.();
    const end = tdoc.endAt?.getTime?.();
    if (!Number.isFinite(begin) || !Number.isFinite(end)) return false;
    if (end < now) return false;
    if (contestModel.isClientRequired(tdoc)) {
        const window = contestModel.effectiveLockoutWindow(tdoc);
        if (window && window.blockStart.getTime() <= now && now < window.blockEnd.getTime()) {
            return true;
        }
    }
    return begin <= now + dayMs;
}

/**
 * Compute the list of contests in `domainId` that this user could
 * choose from in the Qt Client right now.
 *
 * Filter (DESIGN §10.2):
 *   - Any rule (was hardcoded to `exam` before — that was wrong for
 *     ACM/XCPC test contests).
 *   - `vigilEnabled === true`.
 *   - Client-current window or upcoming within 24h; ended contests are
 *     excluded for new client sessions.
 *   - Krypton school/group scope must match when configured.
 *   - Legacy Hydro access is still respected: assign must match and
 *     invitation-code contests require the user to have attended already.
 *   - Team contests require membership in the finalized active ContestTeam.
 *
 * The legacy name `computeEligibleExamContests` is retained as an alias
 * for back-compat — Vigil server pinned to the old name still works.
 */
export async function computeEligibleContests(domainId: string, uid: number): Promise<ObjectId[]> {
    const contest = require('hydrooj/src/model/contest');
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const record = await studentsColl.findOne({ domainId, boundUserId: uid });
    if (!record) return [];
    // We can't filter by *effective* lockout window in the DB (per-contest
    // before/after offsets) — overfetch within ±1d and filter in JS.
    const cursor = (contest as any).getMulti(domainId, {
        vigilEnabled: true,
        endAt: { $gte: new Date(now) },
        beginAt: { $lte: new Date(now + dayMs) },
    });
    const tdocs = await cursor.toArray();
    const eligible: ObjectId[] = [];
    for (const tdoc of tdocs) {
        if (!isClientCandidateTime(contest, tdoc, now)) continue;
        if (!scopeMatchesContest(tdoc, record)) continue;
        if (!(await legacyHydroContestAccess(domainId, tdoc, uid))) continue;
        const contestTeam = require('hydrooj/src/model/contest-team');
        const teamEligibility = await resolveVigilTeamEligibility(domainId, tdoc, uid, (targetDomainId, contestId, targetUid) =>
            (contestTeam as any).getTeamByMember(targetDomainId, contestId, targetUid),
        );
        if (!teamEligibility.eligible) {
            logger.info(
                'Vigil candidate excluded domain=%s contest=%s uid=%d teamId=- stage=candidate_filter reason=%s',
                domainId,
                teamEligibility.contestId?.toHexString() || 'missing',
                uid,
                teamEligibility.reason,
            );
            continue;
        }
        eligible.push(tdoc.docId || tdoc._id);
    }
    return eligible;
}

/**
 * @deprecated use `computeEligibleContests`. Retained for callers
 *  pinned to the old API (Vigil Server pre-v2 lookup-student).
 */
export const computeEligibleExamContests = computeEligibleContests;

// ─── Claim temporary account (Task 2 / Phase 1.6) ─────────────────────────

export async function claimTemporaryAccount(tempUid: number, realUid: number): Promise<{ recordsTransferred: number }> {
    if (tempUid === realUid) throw new ValidationError('user', null, localizedErrorText`不能认领自己的临时账号`);

    // updateMany can stop midway. Keep the recipient fixed until all remaining records have moved.
    const tempUser = await UserModel.coll.findOneAndUpdate(
        { _id: tempUid, isTemporary: true, claimedBy: { $in: [null, realUid] }, pendingClaimUid: { $in: [null, realUid] } },
        { $set: { pendingClaimUid: realUid } },
        { projection: { claimedAt: 1 } },
    );
    if (!tempUser) {
        if (!(await UserModel.coll.findOne({ _id: tempUid }, { projection: { _id: 1 } }))) throw new NotFoundError(localizedErrorText`Temp user`);
        throw new ValidationError('user', null, localizedErrorText`该账号不是临时账号或已有其他认领人`);
    }
    rosterLogger.info('Temporary account claim started source=%d target=%d', tempUid, realUid);
    const transfer = await RecordModel.coll.updateMany({ uid: tempUid }, { $set: { uid: realUid } });
    if (!transfer.acknowledged || transfer.modifiedCount !== transfer.matchedCount) {
        throw new Error(
            `Incomplete temporary account transfer source=${tempUid} target=${realUid} matched=${transfer.matchedCount} modified=${transfer.modifiedCount}`,
        );
    }
    const mark = await UserModel.coll.updateOne(
        { _id: tempUid, isTemporary: true, pendingClaimUid: realUid },
        { $set: { claimedBy: realUid, claimedAt: tempUser.claimedAt ?? nowDate() }, $unset: { pendingClaimUid: '' } },
    );
    if (mark.matchedCount !== 1) {
        await invalidateUserCacheByUids([tempUid]);
        throw new Error(`Could not mark temporary account source=${tempUid} target=${realUid} transferred=${transfer.modifiedCount}`);
    }
    await invalidateUserCacheByUids([tempUid]);
    rosterLogger.info('Temporary account claimed source=%d target=%d records=%d', tempUid, realUid, transfer.modifiedCount);
    return { recordsTransferred: transfer.modifiedCount };
}

// Vigil stores the approved identity on the temporary user and the domain on the contest.
async function matchingTemporaryUsers(domainId: string, studentId: string, realName: string, tempUid?: number, retryUid?: number) {
    const recipient = retryUid === undefined ? null : { $in: [null, retryUid] };
    const users = await UserModel.coll
        .find(
            {
                ...(tempUid === undefined ? {} : { _id: tempUid }),
                isTemporary: true,
                tempStudentIdInput: studentId,
                tempRealNameInput: realName,
                claimedBy: recipient,
                pendingClaimUid: recipient,
            },
            { projection: { uname: 1, regat: 1, tempContestId: 1, parentSchoolId: 1 } },
        )
        .toArray();
    if (!users.length) return [];
    const contestIds = users.map((user) => {
        if (typeof user.tempContestId !== 'string' || !ObjectId.isValid(user.tempContestId)) {
            throw new Error(`Invalid Vigil contest reference for temporary user ${user._id}`);
        }
        return new ObjectId(user.tempContestId);
    });
    const ids = await DocumentModel.coll.distinct('docId', { domainId, docType: DocumentModel.TYPE_CONTEST, docId: { $in: contestIds } });
    const inDomain = new Set(ids.map(String));
    return users.filter((user) => inDomain.has(user.tempContestId.toLowerCase()));
}

async function requireClaimCandidate(domainId: string, studentId: string, realName: string, tempUid: number, retryUid?: number) {
    const users = await matchingTemporaryUsers(domainId, studentId, realName, tempUid, retryUid);
    if (!users.length) throw new ValidationError('tempUserId', null, localizedErrorText`临时账号与申请信息不匹配或已被认领`);
}

export async function findClaimCandidates(domainId: string, studentIdInput: string, realNameInput: string) {
    const sid = studentIdInput.trim();
    const name = realNameInput.trim();
    if (!sid || !name) return [];
    const users = await matchingTemporaryUsers(domainId, sid, name);
    return users.slice(0, 20).map((user) => ({
        uid: user._id,
        uname: user.uname,
        createdAt: user.regat,
        schoolId: user.parentSchoolId?.[0] ?? null,
    }));
}

// ─── Wire into the facade ─────────────────────────────────────────────────

userBindModel.generateInviteToken = generateStudentInviteToken as any;
userBindModel.generateStudentInviteToken = generateStudentInviteToken;
userBindModel.generateSchoolInviteToken = generateSchoolInviteToken;
userBindModel.generateUserGroupInviteToken = generateUserGroupInviteToken;
userBindModel.consumeInviteToken = consumeInviteToken;
userBindModel.consumeStudentInviteToken = consumeStudentInviteToken;
userBindModel.bindMatchedStudent = bindMatchedStudent;
userBindModel.unbindStudent = unbindStudent;
userBindModel.diagnoseBindingRequestApproval = diagnoseBindingRequestApproval;
userBindModel.bindByRosterOrQueue = bindByRosterOrQueue;
userBindModel.bindByRosterOnly = bindByRosterOnly;
userBindModel.joinUserGroup = joinUserGroup;
userBindModel.getInviteToken = getInviteToken;
userBindModel.rosterLookup = rosterLookup;
userBindModel.listInviteTokens = listInviteTokens;
(userBindModel as typeof userBindModel & {
    listInviteTokensPaginated?: typeof listInviteTokensPaginated;
}).listInviteTokensPaginated = listInviteTokensPaginated;
userBindModel.revokeInviteToken = revokeInviteToken;
userBindModel.submitBindingRequest = submitBindingRequest;
userBindModel.listBindingRequests = listBindingRequests;
userBindModel.getBindingRequest = getBindingRequest;
userBindModel.approveBindingRequest = approveBindingRequest;
userBindModel.rejectBindingRequest = rejectBindingRequest;
userBindModel.lookupStudent = lookupStudent;
userBindModel.computeEligibleContests = computeEligibleContests;
userBindModel.computeEligibleExamContests = computeEligibleExamContests;
userBindModel.claimTemporaryAccount = claimTemporaryAccount;
userBindModel.findClaimCandidates = findClaimCandidates;
