import type { ObjectId } from 'mongodb';

/**
 * School / 学校组. Top-level grouping inside a domain.
 * Unique by `(domainId, name)`.
 */
export interface School {
    _id: ObjectId;
    domainId: string;
    name: string;
    createdAt: Date;
    createdBy: number;
    /** 本校教师，只由管理员维护。 */
    staffUids?: number[];
}

export type UserGroupOrigin = 'local' | 'classsignin';

export interface UserGroupSourceBinding {
    sourceSystem: 'classsignin';
    sourceInstanceId: string;
    sourceKind: 'group' | 'cohort';
    sourceId: string;
    sourceRevision: string;
    courseName?: string;
    semester?: string;
}

export type UserGroupPushSyncStatus = 'idle' | 'pending' | 'synced' | 'failed';

/**
 * UserGroup / 用户组. A class or course-section, owned by a school.
 * Local groups are unique by `(domainId, schoolId, name)` where `origin === 'local'`.
 * Synced ClassSignin groups are unique by source identity where `origin === 'classsignin'`.
 */
export interface UserGroup {
    _id: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    name: string;
    createdAt: Date;
    createdBy: number;
    /** 老师组的所有者；缺字段表示学校组。 */
    ownerUid?: number;
    /** 只对学校组有意义；缺字段表示不开放。 */
    teacherAttachable?: boolean;
    /**
     * Soft-delete marker (PLAN 2026-07-02 §9). Archived groups keep student
     * membership intact and stay resolvable in历史筛选; pickers render them
     * grayed under "已归档". Only archived groups can be permanently deleted.
     */
    archivedAt?: Date;
    /** Group origin: 'local' (editable in OJ) or 'classsignin' (read-only mirror). */
    origin?: UserGroupOrigin;
    /** Source provenance when `origin === 'classsignin'`. */
    sourceBinding?: UserGroupSourceBinding;
    /** Opt-in flag for teacher-owned local groups to push membership to ClassSignin. */
    syncToClassSignin?: boolean;
    /** Monotonic revision incremented on local group edits/membership changes. */
    syncRevision?: number;
    /** Last `syncRevision` successfully acknowledged by ClassSignin. */
    lastSyncedRevision?: number;
    /** Push status for local groups. */
    lastSyncStatus?: UserGroupPushSyncStatus;
    /** Sanitized summary of last push error, or null when cleared. */
    lastSyncError?: string | null;
    /** Timestamp of last successful push to ClassSignin. */
    lastSyncedAt?: Date | null;
    /** Count of local members without ClassSignin sourceBinding skipped on last push. */
    lastSyncSkippedLocalCount?: number;
    /** Task operation ID that last bumped `syncRevision` via planned-group repair. */
    reconcileOperationId?: string;
    /** `syncRevision` produced by that task repair so retries match without conflict. */
    reconcileRevision?: number;
}

export interface StudentSourceBinding {
    sourceSystem: 'classsignin';
    sourceInstanceId: string;
    sourceStudentId: string;
    sourceSchoolId: string;
    sourceRevision: string;
    sourceDisabled?: boolean;
    sourceArchived?: boolean;
    syncedAt: Date;
}

/**
 * StudentRecord / 学生记录. Independent document; NOT inlined into school or group.
 * Unique by `(domainId, schoolId, studentId)`.
 *
 * `boundUserId` is null until a binding path (① invite, ② request, or operator
 * action) flips it to a real OJ user._id. A student can belong to multiple
 * user groups within the same school via `groupIds`.
 */
export interface StudentRecord {
    _id: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    studentId: string;
    realName: string;
    groupIds: ObjectId[];
    boundUserId: number | null;
    boundAt: Date | null;
    /**
     * Undergraduate IDs encode 20YY in nine digits; postgraduate IDs encode YYYY in ten.
     * Other formats may have an administrator-provided year or null.
     * Used by `TaskAccess.grade` and `TaskCondition.by_grade` (krypton-tasks).
     */
    enrollmentYear: number | null;
    createdAt: Date;
    createdBy: number;
    /** Source provenance when synchronized from ClassSignin. */
    sourceBinding?: StudentSourceBinding;
}

/**
 * BindToken / 邀请绑定令牌. Three kinds:
 *
 * - `student`     — points at a specific StudentRecord; one-shot (used=true → never again).
 *                   Landing page: shows student info + inviter, single "确认绑定" button.
 *
 * - `school`      — points at a School; **shared, reusable**. Multiple students can
 *                   click the same link. Landing page collects studentId + realName
 *                   and matches against the school's StudentRecord roster. Four outcomes:
 *                     ① matched + unbound → bind & set studentId/realName/school/groups
 *                     ② matched + bound to self → no-op
 *                     ③ matched + bound to other user → reject
 *                     ④ no match → redirect to /user/bind/apply with school pre-selected
 *
 * - `user_group`  — points at a UserGroup (and implicitly its school via the group).
 *                   Same flow as `school` but also adds the user to that UserGroup
 *                   on success. The "申请" fallback (case ④) records `targetUserGroupId`
 *                   so the admin approval can auto-join the group.
 */
export type BindTokenKind = 'student' | 'school' | 'user_group';

interface BindTokenBase {
    _id: string;
    domainId: string;
    kind: BindTokenKind;
    createdAt: Date;
    createdBy: number;
    expiresAt: Date | null;
    /** For `student` kind: flipped to true once consumed. For `school` / `user_group`: ALWAYS false (shared link). */
    used: boolean;
    /** For `student` kind only — the uid that consumed it. */
    usedBy: number | null;
    usedAt: Date | null;
}

export interface StudentBindToken extends BindTokenBase {
    kind: 'student';
    studentRecordId: ObjectId;
    schoolId?: undefined;
    userGroupId?: undefined;
}

export interface SchoolBindToken extends BindTokenBase {
    kind: 'school';
    schoolId: ObjectId;
    studentRecordId?: undefined;
    userGroupId?: undefined;
}

export interface UserGroupBindToken extends BindTokenBase {
    kind: 'user_group';
    userGroupId: ObjectId;
    studentRecordId?: undefined;
    schoolId?: undefined;
}

export type BindToken = StudentBindToken | SchoolBindToken | UserGroupBindToken;

/**
 * BindingRequest / 绑定申请. Used by:
 *   - the apply flow (when school/user_group token finds no roster match)
 *   - the temporary-account claim flow (`claimTempUserId !== null`)
 *
 * If `sourceTokenId` is set, the approval flow knows to auto-join `targetUserGroupId`
 * (when set) after creating + binding the student record.
 */
export interface BindingRequest {
    _id: ObjectId;
    domainId: string;
    userId: number;
    studentIdInput: string;
    realNameInput: string;
    schoolId: ObjectId;
    status: 'pending' | 'approved' | 'rejected';
    createdAt: Date;
    reviewedBy: number | null;
    reviewedAt: Date | null;
    rejectReason: string | null;
    /** Set when the request came from a school/user_group invite link. */
    sourceTokenId: string | null;
    /** If sourceTokenId points to a user_group token, this is that group. */
    targetUserGroupId: ObjectId | null;
    /** Set when the request is a claim of a temporary OJ user's records. */
    claimTempUserId: number | null;
    /** Short-lived delivery claim for the administrator notification. */
    notifyClaimedAt?: Date;
    /** Set only after the administrator notification was sent successfully. */
    notifiedAt?: Date;
}

/** Result of `lookupStudent(domainId, sid, realName)` — Phase 2 / 3 contract. */
export interface LookupStudentResult {
    found: boolean;
    userId?: number;
    /** Domain where the matched StudentRecord lives. */
    domainId?: string;
    /** Contest._id list of exam-rule contests the student is eligible to enter. */
    eligibleContestIds: ObjectId[];
    /** When `found` is false, the reason. */
    reason?: 'no_match' | 'not_bound' | 'name_mismatch' | 'school_not_specified' | 'ambiguous_match';
}

/** Used by the migration tool. */
export interface ImportStudentRow {
    studentId: string;
    realName: string;
}

export interface ImportStudentReport {
    inserted: number;
    duplicates: Array<{ studentId: string; reason: string }>;
    alreadyBound?: number;
    autoBound?: number;
    autoBindSkipped?: Array<{ studentId: string; reason: string }>;
}

/** Cross-domain export package — see PRD §3.8. */
export interface ExportPackage {
    version: 1;
    sourceDomainId: string;
    exportedAt: string;
    schools: School[];
    userGroups: UserGroup[];
    /** `boundUserId` is stripped; bindings are domain-specific and not migrated. */
    students: Array<Omit<StudentRecord, 'boundUserId' | 'boundAt'>>;
    bindTokens: BindToken[];
}

export type ImportConflictPolicy = 'error' | 'skip' | 'overwrite';

export interface ImportReport {
    schoolsInserted: number;
    groupsInserted: number;
    studentsInserted: number;
    tokensInserted: number;
    conflicts: Array<{
        kind: 'school' | 'group' | 'student' | 'token';
        identifier: string;
        action: 'skipped' | 'overwritten' | 'errored';
    }>;
}

/** Outcome of resolving a school/user_group token against a (studentId, realName) input. */
export type RosterLookupOutcome =
    | { kind: 'matched_unbound'; studentRecord: StudentRecord }
    | { kind: 'matched_self'; studentRecord: StudentRecord }
    | { kind: 'matched_other'; boundToUid: number }
    | { kind: 'no_match' };

export type ClassSigninMode = 'disabled' | 'shadow' | 'enabled';

export interface ClassSigninConfig {
    mode: ClassSigninMode;
    pushEnabled: boolean;
    baseUrl: string;
    pullToken: string;
    pushToken: string;
    sourceInstanceId: string;
    epoch: string;
    tlsSpkiSha256: string;
    pollIntervalSeconds: number;
}

export interface ClassSigninPublicConfig {
    mode: ClassSigninMode;
    pushEnabled: boolean;
    baseUrl: string;
    hasPullToken: boolean;
    hasPushToken: boolean;
    sourceInstanceId: string;
    epoch: string;
    tlsSpkiSha256: string;
    pollIntervalSeconds: number;
}

export interface ClassSigninSchoolMapping {
    _id: ObjectId;
    domainId: string;
    sourceInstanceId: string;
    sourceSchoolId: string;
    sourceSchoolName?: string;
    localSchoolId: ObjectId;
    enabled: boolean;
    createdAt: Date;
    updatedAt: Date;
    createdBy?: number;
}

export type ClassSigninConflictKind =
    | 'ambiguous_oj_users'
    | 'oj_user_already_bound'
    | 'name_mismatch_bound'
    | 'student_id_collision'
    | 'invalid_student_fields';

export interface ClassSigninConflict {
    _id: ObjectId;
    domainId: string;
    sourceInstanceId: string;
    sourceSchoolId: string;
    localSchoolId: ObjectId;
    sourceStudentId: string;
    sourceStudentNumber: string;
    sourceRealName: string;
    sourceRevision: string;
    kind: ClassSigninConflictKind;
    reason: string;
    status: 'open' | 'resolved' | 'dismissed';
    existingStudentRecordId: ObjectId | null;
    existingStudentId: string | null;
    existingRealName: string | null;
    existingBoundUserId: number | null;
    candidateUserIds: number[];
    resolvedAction?: string | null;
    resolvedBy?: number | null;
    resolvedAt?: Date | null;
    /** Highest upstream sourceRevision suppressed by keep_local / dismiss / keep_unbound resolution. */
    suppressedRevision?: string | null;
    createdAt: Date;
    updatedAt: Date;
}

export type ClassSigninMirrorKind = 'student' | 'group' | 'course' | 'roster';

export interface ClassSigninMirrorDoc {
    _id: string;
    domainId: string;
    sourceInstanceId: string;
    epoch: string;
    kind: ClassSigninMirrorKind;
    sourceId: string;
    sourceSchoolId: string;
    revision: string;
    updatedAt: string;
    archived: boolean;
    payload: Record<string, unknown>;
    payloadHash: string;
    pulledAt: Date;
    projectionStatus: 'pending' | 'applied' | 'conflict';
    projectionError?: string | null;
    projectedAt?: Date | null;
    /** Upstream revision suppressed by manual conflict resolution (keep_local / dismiss / keep_unbound). */
    suppressedRevision?: string | null;
    suppressedAction?: 'keep_local' | 'dismiss' | 'keep_unbound' | null;
}

export interface ClassSigninShadowReportCounts {
    willCreateStudents: number;
    willAutoBind: number;
    willUpdateProfiles: number;
    conflicts: number;
    willUpsertGroups: number;
    willArchiveGroups: number;
}

export interface ClassSigninShadowReport {
    generatedAt: Date;
    sourceInstanceId: string;
    epoch: string;
    schoolCount: number;
    willCreateStudents: Array<{
        schoolId: string;
        sourceSchoolId: string;
        sourceStudentId: string;
        studentId: string;
        realName: string;
    }>;
    willAutoBind: Array<{
        schoolId: string;
        sourceStudentId: string;
        studentId: string;
        realName: string;
        uid: number;
    }>;
    willUpdateProfiles: Array<{
        schoolId: string;
        studentRecordId: string;
        sourceStudentId: string;
        fromStudentId: string;
        toStudentId: string;
        fromRealName: string;
        toRealName: string;
        boundUserId: number | null;
    }>;
    conflicts: Array<{
        kind: ClassSigninConflictKind;
        schoolId: string;
        sourceSchoolId: string;
        sourceStudentId: string;
        studentId: string;
        realName: string;
        reason: string;
        candidateUids: number[];
    }>;
    unmatchedLegacyCount: number;
    willUpsertGroups: Array<{
        schoolId: string;
        sourceKind: 'group' | 'cohort';
        sourceId: string;
        name: string;
        action: 'create' | 'update';
        memberCount: number;
        courseName?: string;
        semester?: string;
    }>;
    willArchiveGroups: Array<{
        schoolId: string;
        groupId: string;
        sourceKind: 'group' | 'cohort';
        sourceId: string;
        name: string;
    }>;
    counts?: ClassSigninShadowReportCounts;
    truncated?: boolean;
    sampleLimit?: number;
}

export interface ClassSigninSyncErrorInfo {
    code: string;
    message: string;
    stage: string;
    at: Date;
    retryable?: boolean;
}

export interface ClassSigninSyncState {
    _id: string;
    domainId: string;
    mode: ClassSigninMode;
    sourceInstanceId: string | null;
    epoch: string | null;
    snapshotId: string | null;
    cursor: string | null;
    highWatermark: string | null;
    lastPulledAt: Date | null;
    lastFullyAppliedAt: Date | null;
    lastPushedAt: Date | null;
    consecutiveFailures: number;
    lastError: ClassSigninSyncErrorInfo | null;
    shadowReport: ClassSigninShadowReport | null;
    updatedAt: Date;
}

export interface ClassSigninGroupPushTombstone {
    _id: ObjectId;
    domainId: string;
    schoolId: ObjectId;
    externalGroupId: string;
    name: string;
    revision: number;
    lastSyncedRevision: number;
    status: 'pending' | 'synced' | 'failed';
    lastError?: string | null;
    createdAt: Date;
    syncedAt?: Date | null;
}

export interface ClassSigninSyncSummary {
    mode: ClassSigninMode;
    pushEnabled: boolean;
    configured: boolean;
    sourceInstanceId: string | null;
    epoch: string | null;
    lastPulledAt: Date | null;
    lastFullyAppliedAt: Date | null;
    lastPushedAt: Date | null;
    consecutiveFailures: number;
    healthy: boolean;
    lastError: ClassSigninSyncErrorInfo | null;
    mappedSchoolCount: number;
    enabledSchoolCount: number;
    openConflictCount: number;
    syncedStudentCount: number;
    syncedGroupCount: number;
    pendingPushGroupCount: number;
    failedPushGroupCount: number;
    shadowReport: ClassSigninShadowReport | null;
}

// Module augmentation: extend hydrooj's UserDocument and Collections interfaces.
declare module 'hydrooj' {
    interface UserDocument {
        realName?: string;
        studentId?: string;
        boundStudentRecordId?: ObjectId;
        parentSchoolId?: ObjectId[];
        parentUserGroupId?: ObjectId[];
        /** Temporary OJ user created by Vigil proctor approval (Task 2). */
        isTemporary?: boolean;
    }

    interface Collections {
        'userbind.schools': School;
        'userbind.user_groups': UserGroup;
        'userbind.students': StudentRecord;
        'userbind.bind_tokens': BindToken;
        'userbind.binding_requests': BindingRequest;
        'userbind.classsignin_school_mappings': ClassSigninSchoolMapping;
        'userbind.classsignin_sync_state': ClassSigninSyncState;
        'userbind.classsignin_mirrors': ClassSigninMirrorDoc;
        'userbind.classsignin_conflicts': ClassSigninConflict;
        'userbind.classsignin_push_tombstones': ClassSigninGroupPushTombstone;
    }
}
