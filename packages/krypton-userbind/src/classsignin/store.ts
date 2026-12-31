import { localizedErrorText, ObjectId, ValidationError } from 'hydrooj';
import {
    classSigninConflictsColl,
    classSigninMirrorsColl,
    classSigninPushTombstonesColl,
    classSigninSchoolMappingsColl,
    classSigninSyncStateColl,
    schoolsColl,
    studentsColl,
    userGroupsColl,
} from '../db';
import type {
    ClassSigninConfig,
    ClassSigninConflict,
    ClassSigninConflictKind,
    ClassSigninGroupPushTombstone,
    ClassSigninMirrorDoc,
    ClassSigninMirrorKind,
    ClassSigninMode,
    ClassSigninPublicConfig,
    ClassSigninSchoolMapping,
    ClassSigninSyncErrorInfo,
    ClassSigninSyncState,
    ClassSigninSyncSummary,
    UserGroup,
} from '../types';

export const CLASSSIGNIN_SETTING_KEYS = {
    mode: 'userbind.classsignin.mode',
    pushEnabled: 'userbind.classsignin.pushEnabled',
    baseUrl: 'userbind.classsignin.baseUrl',
    pullToken: 'userbind.classsignin.pullToken',
    pushToken: 'userbind.classsignin.pushToken',
    sourceInstanceId: 'userbind.classsignin.sourceInstanceId',
    epoch: 'userbind.classsignin.epoch',
    tlsSpkiSha256: 'userbind.classsignin.tlsSpkiSha256',
    pollIntervalSeconds: 'userbind.classsignin.pollIntervalSeconds',
} as const;

export const CLASSSIGNIN_DEFAULT_CONFIG: ClassSigninConfig = {
    mode: 'disabled',
    pushEnabled: false,
    baseUrl: '',
    pullToken: '',
    pushToken: '',
    sourceInstanceId: '',
    epoch: '',
    tlsSpkiSha256: '',
    pollIntervalSeconds: 60,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function readSystemSetting(key: string): unknown {
    return (global as any).Hydro?.model?.system?.get?.(key);
}

function normalizeMode(raw: unknown): ClassSigninMode {
    if (raw === 'shadow' || raw === 'enabled' || raw === 'disabled') return raw;
    return 'disabled';
}

function normalizePollInterval(raw: unknown): number {
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 60;
    return Math.max(10, Math.min(3600, Math.floor(n)));
}

export function getClassSigninConfig(): ClassSigninConfig {
    const mode = normalizeMode(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.mode));
    const pushEnabled = readSystemSetting(CLASSSIGNIN_SETTING_KEYS.pushEnabled) === true;
    const baseUrl = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.baseUrl) ?? '')
        .trim()
        .replace(/\/+$/, '');
    const pullToken = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.pullToken) ?? '').trim();
    const pushToken = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.pushToken) ?? '').trim();
    const sourceInstanceId = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.sourceInstanceId) ?? '').trim();
    const epoch = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.epoch) ?? '').trim();
    const tlsSpkiSha256 = String(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.tlsSpkiSha256) ?? '').trim();
    const pollIntervalSeconds = normalizePollInterval(readSystemSetting(CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds));

    return {
        mode,
        pushEnabled,
        baseUrl,
        pullToken,
        pushToken,
        sourceInstanceId,
        epoch,
        tlsSpkiSha256,
        pollIntervalSeconds,
    };
}

export function getClassSigninPublicConfig(config = getClassSigninConfig()): ClassSigninPublicConfig {
    return {
        mode: config.mode,
        pushEnabled: config.pushEnabled,
        baseUrl: config.baseUrl,
        hasPullToken: config.pullToken.length > 0,
        hasPushToken: config.pushToken.length > 0,
        sourceInstanceId: config.sourceInstanceId,
        epoch: config.epoch,
        tlsSpkiSha256: config.tlsSpkiSha256,
        pollIntervalSeconds: config.pollIntervalSeconds,
    };
}

export async function saveClassSigninConfig(
    patch: Partial<ClassSigninConfig> & { clearPullToken?: boolean; clearPushToken?: boolean },
): Promise<ClassSigninPublicConfig> {
    const system = (global as any).Hydro?.model?.system;
    if (!system || typeof system.set !== 'function') {
        throw new Error('Hydro.model.system.set is unavailable');
    }

    const writes: Array<[string, unknown]> = [];
    if (patch.mode !== undefined) {
        if (patch.mode !== 'disabled' && patch.mode !== 'shadow' && patch.mode !== 'enabled') {
            throw new ValidationError('mode', null, localizedErrorText`无效的同步模式`);
        }
        writes.push([CLASSSIGNIN_SETTING_KEYS.mode, patch.mode]);
    }
    if (patch.pushEnabled !== undefined) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pushEnabled, Boolean(patch.pushEnabled)]);
    }
    if (patch.baseUrl !== undefined) {
        if (typeof patch.baseUrl !== 'string') {
            throw new ValidationError('baseUrl', null, localizedErrorText`签到系统地址必须以 http:// 或 https:// 开头`);
        }
        const url = patch.baseUrl.trim().replace(/\/+$/, '');
        if (url && !/^https?:\/\//i.test(url)) {
            throw new ValidationError('baseUrl', null, localizedErrorText`签到系统地址必须以 http:// 或 https:// 开头`);
        }
        writes.push([CLASSSIGNIN_SETTING_KEYS.baseUrl, url]);
    }
    if (patch.clearPullToken) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pullToken, '']);
    } else if (typeof patch.pullToken === 'string' && patch.pullToken.trim()) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pullToken, patch.pullToken.trim()]);
    }
    if (patch.clearPushToken) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pushToken, '']);
    } else if (typeof patch.pushToken === 'string' && patch.pushToken.trim()) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pushToken, patch.pushToken.trim()]);
    }
    if (patch.sourceInstanceId !== undefined) {
        if (typeof patch.sourceInstanceId !== 'string') {
            throw new ValidationError('sourceInstanceId', null, localizedErrorText`sourceInstanceId 必须是有效 UUID`);
        }
        const val = patch.sourceInstanceId.trim();
        if (val && !UUID_RE.test(val)) {
            throw new ValidationError('sourceInstanceId', null, localizedErrorText`sourceInstanceId 必须是有效 UUID`);
        }
        writes.push([CLASSSIGNIN_SETTING_KEYS.sourceInstanceId, val]);
    }
    if (patch.epoch !== undefined) {
        if (typeof patch.epoch !== 'string') {
            throw new ValidationError('epoch', null, localizedErrorText`epoch 必须是有效 UUID`);
        }
        const val = patch.epoch.trim();
        if (val && !UUID_RE.test(val)) {
            throw new ValidationError('epoch', null, localizedErrorText`epoch 必须是有效 UUID`);
        }
        writes.push([CLASSSIGNIN_SETTING_KEYS.epoch, val]);
    }
    if (patch.tlsSpkiSha256 !== undefined) {
        if (typeof patch.tlsSpkiSha256 !== 'string') {
            throw new ValidationError('tlsSpkiSha256');
        }
        writes.push([CLASSSIGNIN_SETTING_KEYS.tlsSpkiSha256, patch.tlsSpkiSha256.trim()]);
    }
    if (patch.pollIntervalSeconds !== undefined) {
        writes.push([CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds, normalizePollInterval(patch.pollIntervalSeconds)]);
    }

    for (const [key, value] of writes) {
        await system.set(key, value);
    }
    return getClassSigninPublicConfig();
}

export async function isSchoolSynced(domainId: string, schoolId: ObjectId): Promise<boolean> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled') return false;
    const mapping = await classSigninSchoolMappingsColl.findOne(
        { domainId, localSchoolId: schoolId, enabled: true },
        { projection: { _id: 1 } },
    );
    return Boolean(mapping);
}

export async function listSyncedSchoolIds(domainId: string): Promise<ObjectId[]> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled') return [];
    const mappings = await classSigninSchoolMappingsColl.find({ domainId, enabled: true }).toArray();
    return mappings.map((m) => m.localSchoolId);
}

export async function listSchoolMappings(domainId: string): Promise<ClassSigninSchoolMapping[]> {
    return await classSigninSchoolMappingsColl.find({ domainId }).sort({ createdAt: -1 }).toArray();
}

export async function listEnabledSchoolMappings(
    domainId: string,
    sourceInstanceId?: string,
): Promise<ClassSigninSchoolMapping[]> {
    const filter: Record<string, unknown> = { domainId, enabled: true };
    if (sourceInstanceId) filter.sourceInstanceId = sourceInstanceId;
    return await classSigninSchoolMappingsColl.find(filter as any).sort({ createdAt: 1 }).toArray();
}

export async function getSchoolMappingByLocalSchoolId(
    domainId: string,
    localSchoolId: ObjectId,
): Promise<ClassSigninSchoolMapping | null> {
    return await classSigninSchoolMappingsColl.findOne({ domainId, localSchoolId, enabled: true });
}

export interface UpsertSchoolMappingInput {
    sourceInstanceId: string;
    sourceSchoolId: string;
    sourceSchoolName?: string;
    localSchoolId: ObjectId;
    enabled: boolean;
    actorUid?: number;
}

export async function clearCachedShadowReport(domainId: string): Promise<void> {
    await classSigninSyncStateColl.updateOne(
        { _id: domainId },
        { $set: { shadowReport: null, updatedAt: new Date() } },
    );
}

export async function upsertSchoolMapping(
    domainId: string,
    input: UpsertSchoolMappingInput,
): Promise<ClassSigninSchoolMapping> {
    const sourceInstanceId = input.sourceInstanceId.trim();
    const sourceSchoolId = input.sourceSchoolId.trim();
    if (!UUID_RE.test(sourceInstanceId)) {
        throw new ValidationError('sourceInstanceId', null, localizedErrorText`sourceInstanceId 必须是有效 UUID`);
    }
    if (!UUID_RE.test(sourceSchoolId)) {
        throw new ValidationError('sourceSchoolId', null, localizedErrorText`sourceSchoolId 必须是有效 UUID`);
    }

    const school = await schoolsColl.findOne({ domainId, _id: input.localSchoolId });
    if (!school) {
        throw new ValidationError('localSchoolId', null, localizedErrorText`目标学校不存在`);
    }

    const [bySource, byLocal] = await Promise.all([
        classSigninSchoolMappingsColl.findOne({ domainId, sourceInstanceId, sourceSchoolId }),
        classSigninSchoolMappingsColl.findOne({ domainId, localSchoolId: input.localSchoolId }),
    ]);

    if (bySource && !bySource.localSchoolId.equals(input.localSchoolId)) {
        throw new ValidationError('sourceSchoolId', null, localizedErrorText`该签到学校已映射到另一所 OJ 学校`);
    }
    if (byLocal && (byLocal.sourceSchoolId !== sourceSchoolId || byLocal.sourceInstanceId !== sourceInstanceId)) {
        throw new ValidationError('localSchoolId', null, localizedErrorText`该 OJ 学校已映射到另一所签到学校`);
    }

    const existing = bySource || byLocal;
    const now = new Date();
    const sourceSchoolName = input.sourceSchoolName?.trim() || undefined;

    if (existing) {
        await classSigninSchoolMappingsColl.updateOne(
            { _id: existing._id, domainId },
            {
                $set: {
                    enabled: Boolean(input.enabled),
                    updatedAt: now,
                    ...(sourceSchoolName !== undefined ? { sourceSchoolName } : {}),
                },
            },
        );
        await clearCachedShadowReport(domainId);
        return (await classSigninSchoolMappingsColl.findOne({ _id: existing._id }))!;
    }

    const doc: ClassSigninSchoolMapping = {
        _id: new ObjectId(),
        domainId,
        sourceInstanceId,
        sourceSchoolId,
        ...(sourceSchoolName ? { sourceSchoolName } : {}),
        localSchoolId: input.localSchoolId,
        enabled: Boolean(input.enabled),
        createdAt: now,
        updatedAt: now,
        ...(input.actorUid !== undefined ? { createdBy: input.actorUid } : {}),
    };
    await classSigninSchoolMappingsColl.insertOne(doc);
    await clearCachedShadowReport(domainId);
    return doc;
}

export async function setSchoolMappingEnabled(
    domainId: string,
    mappingId: ObjectId,
    enabled: boolean,
): Promise<ClassSigninSchoolMapping | null> {
    const res = await classSigninSchoolMappingsColl.findOneAndUpdate(
        { _id: mappingId, domainId },
        { $set: { enabled: Boolean(enabled), updatedAt: new Date() } },
        { returnDocument: 'after' },
    );
    if (res) {
        await clearCachedShadowReport(domainId);
    }
    return res ?? null;
}

export async function deleteSchoolMapping(domainId: string, mappingId: ObjectId): Promise<boolean> {
    const res = await classSigninSchoolMappingsColl.deleteOne({ _id: mappingId, domainId });
    if (res.deletedCount === 1) {
        await clearCachedShadowReport(domainId);
        return true;
    }
    return false;
}

export async function getSyncState(domainId: string): Promise<ClassSigninSyncState | null> {
    return await classSigninSyncStateColl.findOne({ _id: domainId });
}

export async function getOrInitSyncState(domainId: string, mode: ClassSigninMode): Promise<ClassSigninSyncState> {
    const existing = await classSigninSyncStateColl.findOne({ _id: domainId });
    if (existing) return existing;
    const now = new Date();
    const doc: ClassSigninSyncState = {
        _id: domainId,
        domainId,
        mode,
        sourceInstanceId: null,
        epoch: null,
        snapshotId: null,
        cursor: null,
        highWatermark: null,
        lastPulledAt: null,
        lastFullyAppliedAt: null,
        lastPushedAt: null,
        consecutiveFailures: 0,
        lastError: null,
        shadowReport: null,
        updatedAt: now,
    };
    try {
        await classSigninSyncStateColl.insertOne(doc);
        return doc;
    } catch {
        return (await classSigninSyncStateColl.findOne({ _id: domainId }))!;
    }
}

export async function updateSyncState(
    domainId: string,
    patch: Partial<Omit<ClassSigninSyncState, '_id' | 'domainId'>>,
): Promise<void> {
    await classSigninSyncStateColl.updateOne(
        { _id: domainId },
        {
            $set: {
                ...patch,
                domainId,
                updatedAt: new Date(),
            },
        },
        { upsert: true },
    );
}

export async function recordSyncFailure(domainId: string, mode: ClassSigninMode, error: ClassSigninSyncErrorInfo): Promise<void> {
    await getOrInitSyncState(domainId, mode);
    await classSigninSyncStateColl.updateOne(
        { _id: domainId },
        {
            $set: {
                mode,
                lastError: error,
                updatedAt: new Date(),
            },
            $inc: { consecutiveFailures: 1 },
        },
    );
}

export function mirrorDocId(
    domainId: string,
    sourceInstanceId: string,
    kind: ClassSigninMirrorKind,
    sourceId: string,
): string {
    return `${domainId}:${sourceInstanceId}:${kind}:${sourceId}`;
}

export async function listMirrors(
    domainId: string,
    filter: { kind?: ClassSigninMirrorKind; sourceInstanceId?: string; sourceSchoolId?: string } = {},
): Promise<ClassSigninMirrorDoc[]> {
    const mongo: Record<string, unknown> = { domainId };
    if (filter.kind) mongo.kind = filter.kind;
    if (filter.sourceInstanceId) mongo.sourceInstanceId = filter.sourceInstanceId;
    if (filter.sourceSchoolId) mongo.sourceSchoolId = filter.sourceSchoolId;
    return await classSigninMirrorsColl.find(mongo as any).toArray();
}

export async function listConflicts(
    domainId: string,
    filter: {
        status?: ClassSigninConflict['status'];
        localSchoolId?: ObjectId;
        limit?: number;
        skip?: number;
    } = {},
): Promise<{ docs: ClassSigninConflict[]; total: number }> {
    const mongo: Record<string, unknown> = { domainId };
    if (filter.status) mongo.status = filter.status;
    if (filter.localSchoolId) mongo.localSchoolId = filter.localSchoolId;
    const total = await classSigninConflictsColl.countDocuments(mongo as any);
    const docs = await classSigninConflictsColl
        .find(mongo as any)
        .sort({ createdAt: -1 })
        .skip(filter.skip ?? 0)
        .limit(filter.limit ?? 50)
        .toArray();
    return { docs, total };
}

const conflictGatePending = new Map<string, Promise<void>>();

export async function withConflictGate<T>(
    domainId: string,
    sourceInstanceId: string,
    sourceStudentId: string,
    fn: () => Promise<T>,
): Promise<T> {
    const key = `${domainId}\0${sourceInstanceId}\0${sourceStudentId}`;
    const tail = conflictGatePending.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    conflictGatePending.set(key, current);
    if (tail) await tail;
    try {
        return await fn();
    } finally {
        if (conflictGatePending.get(key) === current) conflictGatePending.delete(key);
        release();
    }
}

export async function upsertOpenConflict(input: {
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
    existingStudentRecordId: ObjectId | null;
    existingStudentId: string | null;
    existingRealName: string | null;
    existingBoundUserId: number | null;
    candidateUserIds: number[];
}): Promise<ClassSigninConflict> {
    return withConflictGate(input.domainId, input.sourceInstanceId, input.sourceStudentId, async () => {
        const now = new Date();
        const existing = await classSigninConflictsColl.findOne({
            domainId: input.domainId,
            sourceInstanceId: input.sourceInstanceId,
            sourceStudentId: input.sourceStudentId,
            status: 'open',
        });
        if (existing) {
            const updated = await classSigninConflictsColl.findOneAndUpdate(
                { _id: existing._id },
                {
                    $set: {
                        sourceSchoolId: input.sourceSchoolId,
                        localSchoolId: input.localSchoolId,
                        sourceStudentNumber: input.sourceStudentNumber,
                        sourceRealName: input.sourceRealName,
                        sourceRevision: input.sourceRevision,
                        kind: input.kind,
                        reason: input.reason,
                        existingStudentRecordId: input.existingStudentRecordId,
                        existingStudentId: input.existingStudentId,
                        existingRealName: input.existingRealName,
                        existingBoundUserId: input.existingBoundUserId,
                        candidateUserIds: input.candidateUserIds,
                        updatedAt: now,
                    },
                },
                { returnDocument: 'after' },
            );
            return updated!;
        }
        const doc: ClassSigninConflict = {
            _id: new ObjectId(),
            ...input,
            status: 'open',
            resolvedAction: null,
            resolvedBy: null,
            resolvedAt: null,
            createdAt: now,
            updatedAt: now,
        };
        await classSigninConflictsColl.insertOne(doc);
        return doc;
    });
}

export async function closeOpenConflictsForStudent(
    domainId: string,
    sourceInstanceId: string,
    sourceStudentId: string,
    resolvedAction = 'auto_resolved',
): Promise<void> {
    await withConflictGate(domainId, sourceInstanceId, sourceStudentId, async () => {
        await classSigninConflictsColl.updateMany(
            { domainId, sourceInstanceId, sourceStudentId, status: 'open' },
            {
                $set: {
                    status: 'resolved',
                    resolvedAction,
                    resolvedBy: null,
                    resolvedAt: new Date(),
                    updatedAt: new Date(),
                },
            },
        );
    });
}

export async function recordGroupDeletionTombstone(
    domainId: string,
    group: UserGroup,
): Promise<ClassSigninGroupPushTombstone | null> {
    if (group.origin === 'classsignin') return null;
    const lastSyncedRevision = group.lastSyncedRevision ?? 0;
    if (lastSyncedRevision <= 0) return null;

    const externalGroupId = group._id.toHexString();
    const revision = Math.max((group.syncRevision ?? lastSyncedRevision) + 1, lastSyncedRevision + 1);
    const now = new Date();

    const updated = await classSigninPushTombstonesColl.findOneAndUpdate(
        { domainId, externalGroupId },
        {
            $set: {
                schoolId: group.schoolId,
                name: group.name,
                revision,
                lastSyncedRevision,
                status: 'pending',
                lastError: null,
                syncedAt: null,
            },
            $setOnInsert: {
                _id: new ObjectId(),
                domainId,
                externalGroupId,
                createdAt: now,
            },
        },
        { upsert: true, returnDocument: 'after' },
    );
    return updated ?? null;
}

export async function listPendingGroupPushTombstones(domainId: string): Promise<ClassSigninGroupPushTombstone[]> {
    return await classSigninPushTombstonesColl
        .find({ domainId, status: { $in: ['pending', 'failed'] } })
        .sort({ createdAt: 1 })
        .toArray();
}

export interface ClassSigninStudentBindStatus {
    mode: ClassSigninMode;
    enabled: boolean;
    syncedSchoolIds: string[];
    schoolSynced: boolean;
    healthy: boolean;
    lastFullyAppliedAt: Date | null;
}

export async function getStudentBindSyncStatus(
    domainId: string,
    schoolId?: ObjectId,
): Promise<ClassSigninStudentBindStatus> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled') {
        return {
            mode: config.mode,
            enabled: false,
            syncedSchoolIds: [],
            schoolSynced: false,
            healthy: true,
            lastFullyAppliedAt: null,
        };
    }

    const [mappings, state] = await Promise.all([
        listEnabledSchoolMappings(domainId),
        getSyncState(domainId),
    ]);
    const syncedSchoolIds = mappings.map((m) => m.localSchoolId.toHexString());
    const schoolSynced = schoolId ? mappings.some((m) => m.localSchoolId.equals(schoolId)) : false;
    const healthy = !state || (state.consecutiveFailures < 2 && state.lastError === null);

    return {
        mode: config.mode,
        enabled: true,
        syncedSchoolIds,
        schoolSynced,
        healthy,
        lastFullyAppliedAt: state?.lastFullyAppliedAt ?? null,
    };
}

export async function getSyncSummary(domainId = 'system'): Promise<ClassSigninSyncSummary> {
    const config = getClassSigninConfig();
    const configured = Boolean(config.baseUrl && config.pullToken);
    if (config.mode === 'disabled') {
        const [mappings, state] = await Promise.all([
            classSigninSchoolMappingsColl.find({ domainId }).toArray(),
            getSyncState(domainId),
        ]);
        return {
            mode: 'disabled',
            pushEnabled: false,
            configured,
            sourceInstanceId: state?.sourceInstanceId ?? (config.sourceInstanceId || null),
            epoch: state?.epoch ?? (config.epoch || null),
            lastPulledAt: state?.lastPulledAt ?? null,
            lastFullyAppliedAt: state?.lastFullyAppliedAt ?? null,
            lastPushedAt: state?.lastPushedAt ?? null,
            consecutiveFailures: 0,
            healthy: true,
            lastError: null,
            mappedSchoolCount: mappings.length,
            enabledSchoolCount: mappings.filter((m) => m.enabled).length,
            openConflictCount: 0,
            syncedStudentCount: 0,
            syncedGroupCount: 0,
            pendingPushGroupCount: 0,
            failedPushGroupCount: 0,
            shadowReport: state?.shadowReport ?? null,
        };
    }

    const [
        mappings,
        state,
        openConflictCount,
        syncedStudentCount,
        syncedGroupCount,
        pendingPushGroupCount,
        failedPushGroupCount,
    ] = await Promise.all([
        classSigninSchoolMappingsColl.find({ domainId }).toArray(),
        getSyncState(domainId),
        classSigninConflictsColl.countDocuments({ domainId, status: 'open' }),
        studentsColl.countDocuments({ domainId, 'sourceBinding.sourceStudentId': { $exists: true } } as any),
        userGroupsColl.countDocuments({ domainId, origin: 'classsignin' }),
        userGroupsColl.countDocuments({
            domainId,
            origin: 'local',
            lastSyncStatus: 'pending',
        }),
        userGroupsColl.countDocuments({
            domainId,
            origin: 'local',
            lastSyncStatus: 'failed',
        }),
    ]);

    const consecutiveFailures = state?.consecutiveFailures ?? 0;
    const healthy = consecutiveFailures < 2 && (state?.lastError ?? null) === null;

    return {
        mode: config.mode,
        pushEnabled: config.pushEnabled,
        configured,
        sourceInstanceId: state?.sourceInstanceId ?? (config.sourceInstanceId || null),
        epoch: state?.epoch ?? (config.epoch || null),
        lastPulledAt: state?.lastPulledAt ?? null,
        lastFullyAppliedAt: state?.lastFullyAppliedAt ?? null,
        lastPushedAt: state?.lastPushedAt ?? null,
        consecutiveFailures,
        healthy,
        lastError: state?.lastError ?? null,
        mappedSchoolCount: mappings.length,
        enabledSchoolCount: mappings.filter((m) => m.enabled).length,
        openConflictCount,
        syncedStudentCount,
        syncedGroupCount,
        pendingPushGroupCount,
        failedPushGroupCount,
        shadowReport: state?.shadowReport ?? null,
    };
}
