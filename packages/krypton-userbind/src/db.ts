/**
 * MongoDB collection references and index setup for krypton-userbind.
 *
 * Collection naming convention: `userbind.<entity>` — `.` separator marks
 * the package namespace; same convention used by other Hydro plugins
 * (e.g., `vjudge.account`).
 */
import { db } from 'hydrooj';
import type { Collection, CreateIndexesOptions, IndexDescription, IndexSpecification } from 'mongodb';
import type {
    BindingRequest,
    BindToken,
    ClassSigninConflict,
    ClassSigninGroupPushTombstone,
    ClassSigninMirrorDoc,
    ClassSigninSchoolMapping,
    ClassSigninSyncState,
    School,
    StudentRecord,
    UserGroup,
} from './types';

export const schoolsColl = db.collection<School>('userbind.schools');
export const userGroupsColl = db.collection<UserGroup>('userbind.user_groups');
export const studentsColl = db.collection<StudentRecord>('userbind.students');
export const bindTokensColl = db.collection<BindToken>('userbind.bind_tokens');
export const bindingRequestsColl = db.collection<BindingRequest>('userbind.binding_requests');

export const classSigninSchoolMappingsColl = db.collection<ClassSigninSchoolMapping>('userbind.classsignin_school_mappings');
export const classSigninSyncStateColl = db.collection<ClassSigninSyncState>('userbind.classsignin_sync_state');
export const classSigninMirrorsColl = db.collection<ClassSigninMirrorDoc>('userbind.classsignin_mirrors');
export const classSigninConflictsColl = db.collection<ClassSigninConflict>('userbind.classsignin_conflicts');
export const classSigninPushTombstonesColl = db.collection<ClassSigninGroupPushTombstone>('userbind.classsignin_push_tombstones');

export const LEGACY_GROUP_NAME_INDEX = 'domainId_1_schoolId_1_name_1';
export const LOCAL_GROUP_NAME_INDEX = 'userbind_user_groups_local_name_uidx';
export const CLASSSIGNIN_GROUP_SOURCE_INDEX = 'userbind_user_groups_classsignin_source_uidx';
export const CLASSSIGNIN_STUDENT_SOURCE_INDEX = 'userbind_students_classsignin_source_uidx';

export const LOCAL_GROUP_NAME_KEY: IndexSpecification = { domainId: 1, schoolId: 1, name: 1 };
export const CLASSSIGNIN_GROUP_SOURCE_KEY: IndexSpecification = {
    domainId: 1,
    schoolId: 1,
    'sourceBinding.sourceInstanceId': 1,
    'sourceBinding.sourceKind': 1,
    'sourceBinding.sourceId': 1,
};
export const CLASSSIGNIN_STUDENT_SOURCE_KEY: IndexSpecification = {
    domainId: 1,
    'sourceBinding.sourceInstanceId': 1,
    'sourceBinding.sourceStudentId': 1,
};

function stableSerialize(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(record[k])}`).join(',')}}`;
}

function keyMatches(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function indexMatchesSpec(existing: IndexDescription, key: IndexSpecification, options: CreateIndexesOptions): boolean {
    if (!keyMatches(existing.key, key)) return false;
    if (Boolean(existing.unique) !== Boolean(options.unique)) return false;
    const existingPartial = existing.partialFilterExpression ?? null;
    const wantedPartial = options.partialFilterExpression ?? null;
    return stableSerialize(existingPartial) === stableSerialize(wantedPartial);
}

function isMongoCode(err: unknown, ...codes: number[]): boolean {
    const code = (err as { code?: unknown } | null)?.code;
    return typeof code === 'number' && codes.includes(code);
}

async function listIndexesSafe(coll: Collection<any>): Promise<IndexDescription[] | null> {
    if (typeof coll.indexes !== 'function') return null;
    try {
        return await coll.indexes();
    } catch (err) {
        if (isMongoCode(err, 26)) return [];
        throw err;
    }
}

export async function dropLegacyUnconditionalGroupNameIndex(
    targetUserGroupsColl: Collection<UserGroup> = userGroupsColl,
): Promise<boolean> {
    const existing = await listIndexesSafe(targetUserGroupsColl);
    if (!existing) return false;
    let dropped = false;
    for (const idx of existing) {
        if (!idx.name || idx.name === '_id_') continue;
        const isLegacyName = idx.name === LEGACY_GROUP_NAME_INDEX && !idx.partialFilterExpression;
        const isLegacyUnconditionalKey = keyMatches(idx.key, LOCAL_GROUP_NAME_KEY) && !idx.partialFilterExpression;
        if (!isLegacyName && !isLegacyUnconditionalKey) continue;
        try {
            await targetUserGroupsColl.dropIndex(idx.name);
            dropped = true;
        } catch (err) {
            if (!isMongoCode(err, 26, 27)) throw err;
        }
    }
    return dropped;
}

export async function ensureIndexSafe(
    coll: Collection<any>,
    key: IndexSpecification,
    options: CreateIndexesOptions = {},
): Promise<void> {
    const existing = await listIndexesSafe(coll);
    if (!existing) {
        try {
            await coll.createIndex(key, options);
        } catch (err) {
            if (!isMongoCode(err, 85, 86)) throw err;
        }
        return;
    }

    if (existing.some((idx) => indexMatchesSpec(idx, key, options) && (!options.name || idx.name === options.name))) {
        return;
    }

    const conflicts = existing.filter(
        (idx) =>
            idx.name &&
            idx.name !== '_id_' &&
            ((options.name && idx.name === options.name) || keyMatches(idx.key, key)),
    );
    for (const idx of conflicts) {
        if (idx.name && !indexMatchesSpec(idx, key, options)) {
            try {
                await coll.dropIndex(idx.name);
            } catch (err) {
                if (!isMongoCode(err, 26, 27)) throw err;
            }
        }
    }
    try {
        await coll.createIndex(key, options);
    } catch (err) {
        if (!isMongoCode(err, 85, 86)) throw err;
    }
}

export async function ensureClassSigninPartialIndexes(
    targetUserGroupsColl: Collection<UserGroup> = userGroupsColl,
    targetStudentsColl: Collection<StudentRecord> = studentsColl,
): Promise<void> {
    await Promise.all([
        ensureIndexSafe(targetUserGroupsColl, LOCAL_GROUP_NAME_KEY, {
            unique: true,
            name: LOCAL_GROUP_NAME_INDEX,
            partialFilterExpression: { origin: 'local' },
        }),
        ensureIndexSafe(targetUserGroupsColl, CLASSSIGNIN_GROUP_SOURCE_KEY, {
            unique: true,
            name: CLASSSIGNIN_GROUP_SOURCE_INDEX,
            partialFilterExpression: { origin: 'classsignin' },
        }),
        ensureIndexSafe(targetStudentsColl, CLASSSIGNIN_STUDENT_SOURCE_KEY, {
            unique: true,
            name: CLASSSIGNIN_STUDENT_SOURCE_INDEX,
            partialFilterExpression: { 'sourceBinding.sourceStudentId': { $exists: true } },
        }),
    ]);
}

async function ensureLocalGroupIndexDeferringLegacy(
    targetUserGroupsColl: Collection<UserGroup>,
): Promise<void> {
    const existing = await listIndexesSafe(targetUserGroupsColl);
    if (existing) {
        const legacyUnconditional = existing.find(
            (idx) =>
                idx.name !== '_id_' &&
                !idx.partialFilterExpression &&
                (idx.name === LEGACY_GROUP_NAME_INDEX || keyMatches(idx.key, LOCAL_GROUP_NAME_KEY)),
        );
        if (legacyUnconditional) {
            const missingOrigin = await targetUserGroupsColl.findOne(
                { $or: [{ origin: { $exists: false } }, { origin: null }] } as any,
                { projection: { _id: 1 } },
            );
            if (missingOrigin) {
                // Defer replacing the legacy unconditional index until migrateV5 backfills origin='local'.
                return;
            }
            await dropLegacyUnconditionalGroupNameIndex(targetUserGroupsColl);
        }
    }
    await ensureIndexSafe(targetUserGroupsColl, LOCAL_GROUP_NAME_KEY, {
        unique: true,
        name: LOCAL_GROUP_NAME_INDEX,
        partialFilterExpression: { origin: 'local' },
    });
}

let indexesEnsured = false;

export async function ensureIndexes(force = false): Promise<void> {
    if (indexesEnsured && !force) return;
    indexesEnsured = true;

    await Promise.all([
        ensureIndexSafe(schoolsColl, { domainId: 1, name: 1 }, { unique: true }),

        ensureLocalGroupIndexDeferringLegacy(userGroupsColl),
        ensureIndexSafe(userGroupsColl, CLASSSIGNIN_GROUP_SOURCE_KEY, {
            unique: true,
            name: CLASSSIGNIN_GROUP_SOURCE_INDEX,
            partialFilterExpression: { origin: 'classsignin' },
        }),
        ensureIndexSafe(userGroupsColl, { domainId: 1, schoolId: 1 }),
        ensureIndexSafe(userGroupsColl, { domainId: 1, ownerUid: 1 }),

        ensureIndexSafe(studentsColl, { domainId: 1, schoolId: 1, studentId: 1 }, { unique: true }),
        ensureIndexSafe(studentsColl, CLASSSIGNIN_STUDENT_SOURCE_KEY, {
            unique: true,
            name: CLASSSIGNIN_STUDENT_SOURCE_INDEX,
            partialFilterExpression: { 'sourceBinding.sourceStudentId': { $exists: true } },
        }),
        ensureIndexSafe(studentsColl, { domainId: 1, boundUserId: 1 }),
        ensureIndexSafe(studentsColl, { studentId: 1 }),
        ensureIndexSafe(
            studentsColl,
            { boundUserId: 1 },
            { partialFilterExpression: { boundUserId: { $gt: 0 } } },
        ),
        ensureIndexSafe(studentsColl, { domainId: 1, groupIds: 1 }),
        ensureIndexSafe(studentsColl, { domainId: 1, studentId: 1, _id: 1 }),
        ensureIndexSafe(studentsColl, { domainId: 1, schoolId: 1, studentId: 1, _id: 1 }),
        ensureIndexSafe(studentsColl, { domainId: 1, groupIds: 1, studentId: 1, _id: 1 }),
        ensureIndexSafe(studentsColl, { domainId: 1, studentId: 1, realName: 1 }),
        ensureIndexSafe(studentsColl, {
            domainId: 1,
            schoolId: 1,
            enrollmentYear: 1,
            boundUserId: 1,
            createdAt: -1,
        }),
        ensureIndexSafe(studentsColl, {
            domainId: 1,
            schoolId: 1,
            enrollmentYear: 1,
            boundUserId: 1,
            boundAt: -1,
        }),
        ensureIndexSafe(studentsColl, {
            domainId: 1,
            enrollmentYear: 1,
            boundUserId: 1,
            createdAt: -1,
        }),
        ensureIndexSafe(studentsColl, {
            domainId: 1,
            enrollmentYear: 1,
            boundUserId: 1,
            boundAt: -1,
        }),

        ensureIndexSafe(bindTokensColl, { domainId: 1, studentRecordId: 1 }),
        ensureIndexSafe(bindTokensColl, { domainId: 1, createdAt: -1 }, { name: 'domainId_1_createdAt_-1' }),
        ensureIndexSafe(bindTokensColl, { used: 1, expiresAt: 1 }),

        ensureIndexSafe(bindingRequestsColl, { domainId: 1, status: 1, createdAt: -1 }),
        ensureIndexSafe(bindingRequestsColl, { domainId: 1, userId: 1 }),
        ensureIndexSafe(
            bindingRequestsColl,
            { status: 1, notifiedAt: 1, createdAt: 1 },
            { partialFilterExpression: { status: 'pending' } },
        ),

        ensureIndexSafe(
            classSigninSchoolMappingsColl,
            { domainId: 1, sourceInstanceId: 1, sourceSchoolId: 1 },
            { unique: true },
        ),
        ensureIndexSafe(classSigninSchoolMappingsColl, { domainId: 1, localSchoolId: 1 }, { unique: true }),

        ensureIndexSafe(classSigninSyncStateColl, { domainId: 1 }, { unique: true }),

        ensureIndexSafe(
            classSigninMirrorsColl,
            { domainId: 1, sourceInstanceId: 1, kind: 1, sourceId: 1 },
            { unique: true },
        ),
        ensureIndexSafe(classSigninMirrorsColl, { domainId: 1, sourceInstanceId: 1, sourceSchoolId: 1, kind: 1 }),
        ensureIndexSafe(classSigninMirrorsColl, { domainId: 1, projectionStatus: 1 }),

        ensureIndexSafe(classSigninConflictsColl, { domainId: 1, status: 1, createdAt: -1 }),
        ensureIndexSafe(classSigninConflictsColl, {
            domainId: 1,
            sourceInstanceId: 1,
            sourceStudentId: 1,
            status: 1,
        }),

        ensureIndexSafe(classSigninPushTombstonesColl, { domainId: 1, externalGroupId: 1 }, { unique: true }),
        ensureIndexSafe(classSigninPushTombstonesColl, { domainId: 1, status: 1, createdAt: 1 }),
    ]);
}
