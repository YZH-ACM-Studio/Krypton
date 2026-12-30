import { Logger } from '@hydrooj/utils';
import {
    localizedErrorText,
    ObjectId,
    OplogModel,
    Handler,
    param,
    PRIV,
    Types,
    UserModel,
    ValidationError,
    type Context,
} from 'hydrooj';
import { userBindModel } from '../model';
import type { ClassSigninConflict, ClassSigninMode } from '../types';
import {
    isSyncRunning,
    runPushPassNow,
    runSyncNow,
} from './scheduler';
import {
    deleteSchoolMapping,
    getClassSigninConfig,
    getClassSigninPublicConfig,
    getSyncState,
    getSyncSummary,
    listConflicts,
    listPendingGroupPushTombstones,
    listSchoolMappings,
    saveClassSigninConfig,
    setSchoolMappingEnabled,
    upsertSchoolMapping,
} from './store';
import { resolveStudentConflict, type ResolveConflictAction } from './sync-engine';

const logger = new Logger('userbind.classsignin.admin');

const RESOLVE_ACTIONS = new Set<ResolveConflictAction>([
    'accept_classsignin',
    'bind_uid',
    'keep_unbound',
    'keep_local',
    'dismiss',
]);

function parseOptionalBoolean(raw: unknown, field: string): boolean | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw === true || raw === 'true' || raw === '1' || raw === 'on') return true;
    if (raw === false || raw === 'false' || raw === '0' || raw === 'off') return false;
    throw new ValidationError(field, null, localizedErrorText`布尔参数无效`);
}

function parseOptionalInt(raw: unknown, field: string): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new ValidationError(field, null, localizedErrorText`参数必须为正整数`);
    }
    return n;
}

function parseMode(raw: unknown): ClassSigninMode | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw === 'disabled' || raw === 'shadow' || raw === 'enabled') return raw;
    throw new ValidationError('mode', null, localizedErrorText`无效的同步模式`);
}

function parseStringField(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    return String(raw).trim();
}

function parseConflictStatus(raw: unknown): ClassSigninConflict['status'] | undefined {
    if (raw === 'open' || raw === 'resolved' || raw === 'dismissed') return raw;
    return undefined;
}

function parseResolveAction(raw: unknown): ResolveConflictAction {
    if (typeof raw === 'string' && RESOLVE_ACTIONS.has(raw as ResolveConflictAction)) {
        return raw as ResolveConflictAction;
    }
    throw new ValidationError('action', null, localizedErrorText`无效的冲突处理动作`);
}

function sanitizeSyncState(state: Awaited<ReturnType<typeof getSyncState>>) {
    if (!state) return null;
    return {
        domainId: state.domainId,
        mode: state.mode,
        sourceInstanceId: state.sourceInstanceId,
        epoch: state.epoch,
        snapshotId: state.snapshotId,
        cursor: state.cursor,
        highWatermark: state.highWatermark,
        lastPulledAt: state.lastPulledAt,
        lastFullyAppliedAt: state.lastFullyAppliedAt,
        lastPushedAt: state.lastPushedAt,
        consecutiveFailures: state.consecutiveFailures,
        lastError: state.lastError,
        shadowReport: state.shadowReport,
        updatedAt: state.updatedAt,
    };
}

async function buildAdminOverviewPayload(
    domainId: string,
    options: {
        conflictStatus?: string;
        conflictSchoolId?: ObjectId;
        page?: number;
    } = {},
) {
    const conflictPageSize = 30;
    const conflictPage = Math.max(1, options.page || 1);
    const conflictStatus = parseConflictStatus(options.conflictStatus);

    const [summary, mappings, schools, conflictPageResult, syncState, tombstones] = await Promise.all([
        getSyncSummary(domainId),
        listSchoolMappings(domainId),
        userBindModel.listSchools(domainId),
        listConflicts(domainId, {
            status: conflictStatus,
            localSchoolId: options.conflictSchoolId,
            limit: conflictPageSize,
            skip: (conflictPage - 1) * conflictPageSize,
        }),
        getSyncState(domainId),
        listPendingGroupPushTombstones(domainId),
    ]);

    const schoolNameById = new Map(schools.map((school) => [school._id.toHexString(), school.name]));
    const candidateUids = Array.from(
        new Set(
            conflictPageResult.docs.flatMap((c) => [
                ...c.candidateUserIds,
                ...(typeof c.existingBoundUserId === 'number' ? [c.existingBoundUserId] : []),
            ]),
        ),
    );
    const candidateUserDocs = candidateUids.length
        ? await UserModel.coll
              .find({ _id: { $in: candidateUids } } as any, { projection: { _id: 1, uname: 1, studentId: 1, realName: 1 } })
              .toArray()
        : [];
    const candidateUserMap: Record<string, { _id: number; uname?: string; studentId?: string; realName?: string }> = {};
    for (const u of candidateUserDocs as any[]) {
        candidateUserMap[String(u._id)] = {
            _id: u._id,
            uname: u.uname,
            studentId: u.studentId,
            realName: u.realName,
        };
    }

    return {
        config: getClassSigninPublicConfig(),
        summary,
        syncRunning: isSyncRunning(domainId),
        schools,
        mappings: mappings.map((m) => ({
            ...m,
            localSchoolName: schoolNameById.get(m.localSchoolId.toHexString()) ?? null,
        })),
        conflicts: conflictPageResult.docs.map((c) => ({
            ...c,
            localSchoolName: schoolNameById.get(c.localSchoolId.toHexString()) ?? null,
        })),
        conflictTotal: conflictPageResult.total,
        conflictPage,
        conflictPageSize,
        conflictStatus: conflictStatus ?? 'all',
        conflictSchoolId: options.conflictSchoolId ?? null,
        candidateUserMap,
        syncState: sanitizeSyncState(syncState),
        shadowReport: syncState?.shadowReport ?? null,
        tombstones,
    };
}

class ClassSigninAdminBaseHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }
}

async function handleSaveConfig(
    handler: Handler,
    domainId: string,
    input: {
        mode?: unknown;
        pushEnabled?: unknown;
        baseUrl?: unknown;
        pullToken?: unknown;
        pushToken?: unknown;
        clearPullToken?: unknown;
        clearPushToken?: unknown;
        sourceInstanceId?: unknown;
        epoch?: unknown;
        tlsSpkiSha256?: unknown;
        pollIntervalSeconds?: unknown;
    },
) {
    const mode = parseMode(input.mode);
    const pushEnabled = parseOptionalBoolean(input.pushEnabled, 'pushEnabled');
    const clearPullToken = parseOptionalBoolean(input.clearPullToken, 'clearPullToken');
    const clearPushToken = parseOptionalBoolean(input.clearPushToken, 'clearPushToken');
    const pollIntervalSeconds = parseOptionalInt(input.pollIntervalSeconds, 'pollIntervalSeconds');

    const pullToken = parseStringField(input.pullToken);
    const pushToken = parseStringField(input.pushToken);

    const saved = await saveClassSigninConfig({
        ...(mode !== undefined ? { mode } : {}),
        ...(pushEnabled !== undefined ? { pushEnabled } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: parseStringField(input.baseUrl) ?? '' } : {}),
        ...(pullToken ? { pullToken } : {}),
        ...(pushToken ? { pushToken } : {}),
        ...(clearPullToken ? { clearPullToken: true } : {}),
        ...(clearPushToken ? { clearPushToken: true } : {}),
        ...(input.sourceInstanceId !== undefined ? { sourceInstanceId: parseStringField(input.sourceInstanceId) ?? '' } : {}),
        ...(input.epoch !== undefined ? { epoch: parseStringField(input.epoch) ?? '' } : {}),
        ...(input.tlsSpkiSha256 !== undefined ? { tlsSpkiSha256: parseStringField(input.tlsSpkiSha256) ?? '' } : {}),
        ...(pollIntervalSeconds !== undefined ? { pollIntervalSeconds } : {}),
    });

    if (handler.args) {
        delete handler.args.pullToken;
        delete handler.args.pushToken;
    }

    await OplogModel.log(handler, 'userbind.classsignin.save_config', {
        domainId,
        mode: saved.mode,
        pushEnabled: saved.pushEnabled,
        baseUrl: saved.baseUrl,
        sourceInstanceId: saved.sourceInstanceId,
        epoch: saved.epoch,
        pollIntervalSeconds: saved.pollIntervalSeconds,
        updatedPullToken: Boolean(pullToken || clearPullToken),
        updatedPushToken: Boolean(pushToken || clearPushToken),
    });
    logger.info('domain=%s uid=%s stage=save_config mode=%s pushEnabled=%s', domainId, handler.user._id, saved.mode, saved.pushEnabled);
    return saved;
}

async function handleUpsertMapping(
    handler: Handler,
    domainId: string,
    input: {
        sourceInstanceId?: unknown;
        sourceSchoolId?: unknown;
        sourceSchoolName?: unknown;
        localSchoolId: ObjectId;
        enabled?: unknown;
    },
) {
    const config = getClassSigninConfig();
    const sourceInstanceId = parseStringField(input.sourceInstanceId) || config.sourceInstanceId;
    const sourceSchoolId = parseStringField(input.sourceSchoolId) || '';
    const sourceSchoolName = parseStringField(input.sourceSchoolName);
    const enabled = parseOptionalBoolean(input.enabled, 'enabled') ?? true;

    const mapping = await upsertSchoolMapping(domainId, {
        sourceInstanceId,
        sourceSchoolId,
        ...(sourceSchoolName ? { sourceSchoolName } : {}),
        localSchoolId: input.localSchoolId,
        enabled,
        actorUid: handler.user._id,
    });
    await OplogModel.log(handler, 'userbind.classsignin.upsert_mapping', {
        domainId,
        mappingId: mapping._id.toHexString(),
        localSchoolId: mapping.localSchoolId.toHexString(),
        sourceSchoolId: mapping.sourceSchoolId,
        enabled: mapping.enabled,
    });
    return mapping;
}

export class AdminClassSigninHandler extends ClassSigninAdminBaseHandler {
    @param('status', Types.Any, true)
    @param('schoolId', Types.ObjectId, true)
    @param('page', Types.PositiveInt, true)
    async get({ domainId }: { domainId: string }, status?: unknown, schoolId?: ObjectId, page = 1) {
        this.response.template = 'admin_userbind_classsignin.html';
        this.response.body = await buildAdminOverviewPayload(domainId, {
            conflictStatus: typeof status === 'string' ? status : undefined,
            conflictSchoolId: schoolId,
            page,
        });
    }

    @param('mode', Types.Any, true)
    @param('pushEnabled', Types.Any, true)
    @param('baseUrl', Types.Any, true)
    @param('pullToken', Types.Any, true)
    @param('pushToken', Types.Any, true)
    @param('clearPullToken', Types.Any, true)
    @param('clearPushToken', Types.Any, true)
    @param('sourceInstanceId', Types.Any, true)
    @param('epoch', Types.Any, true)
    @param('tlsSpkiSha256', Types.Any, true)
    @param('pollIntervalSeconds', Types.Any, true)
    async postSaveConfig(
        { domainId }: { domainId: string },
        mode?: unknown,
        pushEnabled?: unknown,
        baseUrl?: unknown,
        pullToken?: unknown,
        pushToken?: unknown,
        clearPullToken?: unknown,
        clearPushToken?: unknown,
        sourceInstanceId?: unknown,
        epoch?: unknown,
        tlsSpkiSha256?: unknown,
        pollIntervalSeconds?: unknown,
    ) {
        const config = await handleSaveConfig(this, domainId, {
            mode,
            pushEnabled,
            baseUrl,
            pullToken,
            pushToken,
            clearPullToken,
            clearPushToken,
            sourceInstanceId,
            epoch,
            tlsSpkiSha256,
            pollIntervalSeconds,
        });
        this.response.body = { ok: true, config };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('sourceInstanceId', Types.Any, true)
    @param('sourceSchoolId', Types.Any)
    @param('sourceSchoolName', Types.Any, true)
    @param('localSchoolId', Types.ObjectId)
    @param('enabled', Types.Any, true)
    async postUpsertMapping(
        { domainId }: { domainId: string },
        sourceInstanceId: unknown,
        sourceSchoolId: unknown,
        sourceSchoolName: unknown,
        localSchoolId: ObjectId,
        enabled?: unknown,
    ) {
        const mapping = await handleUpsertMapping(this, domainId, {
            sourceInstanceId,
            sourceSchoolId,
            sourceSchoolName,
            localSchoolId,
            enabled,
        });
        this.response.body = { ok: true, mapping };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('mappingId', Types.ObjectId)
    @param('enabled', Types.Any)
    async postToggleMapping({ domainId }: { domainId: string }, mappingId: ObjectId, enabled: unknown) {
        const normalized = parseOptionalBoolean(enabled, 'enabled');
        if (normalized === undefined) {
            throw new ValidationError('enabled', null, localizedErrorText`布尔参数无效`);
        }
        const updated = await setSchoolMappingEnabled(domainId, mappingId, normalized);
        if (!updated) {
            throw new ValidationError('mappingId', null, localizedErrorText`学校映射不存在`);
        }
        await OplogModel.log(this, 'userbind.classsignin.toggle_mapping', {
            domainId,
            mappingId: mappingId.toHexString(),
            enabled: normalized,
        });
        this.response.body = { ok: true, mapping: updated };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('mappingId', Types.ObjectId)
    async postDeleteMapping({ domainId }: { domainId: string }, mappingId: ObjectId) {
        const deleted = await deleteSchoolMapping(domainId, mappingId);
        if (!deleted) {
            throw new ValidationError('mappingId', null, localizedErrorText`学校映射不存在`);
        }
        await OplogModel.log(this, 'userbind.classsignin.delete_mapping', {
            domainId,
            mappingId: mappingId.toHexString(),
        });
        this.response.body = { ok: true, deleted: true };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('forceFullSnapshot', Types.Any, true)
    async postSyncNow({ domainId }: { domainId: string }, forceFullSnapshot?: unknown) {
        const force = parseOptionalBoolean(forceFullSnapshot, 'forceFullSnapshot') ?? false;
        const result = await runSyncNow(domainId, { forceFullSnapshot: force, forceShadowReport: true });
        await OplogModel.log(this, 'userbind.classsignin.sync_now', {
            domainId,
            forceFullSnapshot: force,
            status: result.status,
            mode: result.mode,
            pulledEntities: result.pulledEntities,
        });
        this.response.body = { ok: true, result, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('groupId', Types.ObjectId, true)
    async postPushNow({ domainId }: { domainId: string }, groupId?: ObjectId) {
        const result = await runPushPassNow(domainId, groupId);
        await OplogModel.log(this, 'userbind.classsignin.push_now', {
            domainId,
            groupId: groupId?.toHexString() ?? null,
            status: result.status,
            pushed: result.pushed,
            failed: result.failed,
        });
        this.response.body = { ok: true, result, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }

    @param('conflictId', Types.ObjectId)
    @param('action', Types.String)
    @param('targetUid', Types.Any, true)
    async postResolveConflict(
        { domainId }: { domainId: string },
        conflictId: ObjectId,
        action: string,
        targetUid?: unknown,
    ) {
        const parsedAction = parseResolveAction(action);
        const parsedUid = parseOptionalInt(targetUid, 'targetUid');
        const conflict = await resolveStudentConflict({
            domainId,
            conflictId,
            action: parsedAction,
            actorUid: this.user._id,
            ...(parsedUid !== undefined ? { targetUid: parsedUid } : {}),
        });
        await OplogModel.log(this, 'userbind.classsignin.resolve_conflict', {
            domainId,
            conflictId: conflictId.toHexString(),
            action: parsedAction,
            targetUid: parsedUid ?? null,
        });
        this.response.body = { ok: true, conflict, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninSummaryHandler extends ClassSigninAdminBaseHandler {
    async get({ domainId }: { domainId: string }) {
        this.response.body = {
            config: getClassSigninPublicConfig(),
            summary: await getSyncSummary(domainId),
            syncRunning: isSyncRunning(domainId),
        };
    }
}

export class AdminClassSigninConfigHandler extends ClassSigninAdminBaseHandler {
    @param('mode', Types.Any, true)
    @param('pushEnabled', Types.Any, true)
    @param('baseUrl', Types.Any, true)
    @param('pullToken', Types.Any, true)
    @param('pushToken', Types.Any, true)
    @param('clearPullToken', Types.Any, true)
    @param('clearPushToken', Types.Any, true)
    @param('sourceInstanceId', Types.Any, true)
    @param('epoch', Types.Any, true)
    @param('tlsSpkiSha256', Types.Any, true)
    @param('pollIntervalSeconds', Types.Any, true)
    async post(
        { domainId }: { domainId: string },
        mode?: unknown,
        pushEnabled?: unknown,
        baseUrl?: unknown,
        pullToken?: unknown,
        pushToken?: unknown,
        clearPullToken?: unknown,
        clearPushToken?: unknown,
        sourceInstanceId?: unknown,
        epoch?: unknown,
        tlsSpkiSha256?: unknown,
        pollIntervalSeconds?: unknown,
    ) {
        const config = await handleSaveConfig(this, domainId, {
            mode,
            pushEnabled,
            baseUrl,
            pullToken,
            pushToken,
            clearPullToken,
            clearPushToken,
            sourceInstanceId,
            epoch,
            tlsSpkiSha256,
            pollIntervalSeconds,
        });
        this.response.body = { ok: true, config };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninMappingsHandler extends ClassSigninAdminBaseHandler {
    async get({ domainId }: { domainId: string }) {
        const [mappings, schools] = await Promise.all([listSchoolMappings(domainId), userBindModel.listSchools(domainId)]);
        const schoolNameById = new Map(schools.map((school) => [school._id.toHexString(), school.name]));
        this.response.body = {
            mappings: mappings.map((m) => ({
                ...m,
                localSchoolName: schoolNameById.get(m.localSchoolId.toHexString()) ?? null,
            })),
            schools,
        };
    }

    @param('sourceInstanceId', Types.Any, true)
    @param('sourceSchoolId', Types.Any)
    @param('sourceSchoolName', Types.Any, true)
    @param('localSchoolId', Types.ObjectId)
    @param('enabled', Types.Any, true)
    async post(
        { domainId }: { domainId: string },
        sourceInstanceId: unknown,
        sourceSchoolId: unknown,
        sourceSchoolName: unknown,
        localSchoolId: ObjectId,
        enabled?: unknown,
    ) {
        const mapping = await handleUpsertMapping(this, domainId, {
            sourceInstanceId,
            sourceSchoolId,
            sourceSchoolName,
            localSchoolId,
            enabled,
        });
        this.response.body = { ok: true, mapping };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninMappingToggleHandler extends ClassSigninAdminBaseHandler {
    @param('mappingId', Types.ObjectId)
    @param('enabled', Types.Any)
    async post({ domainId }: { domainId: string }, mappingId: ObjectId, enabled: unknown) {
        const normalized = parseOptionalBoolean(enabled, 'enabled');
        if (normalized === undefined) {
            throw new ValidationError('enabled', null, localizedErrorText`布尔参数无效`);
        }
        const updated = await setSchoolMappingEnabled(domainId, mappingId, normalized);
        if (!updated) {
            throw new ValidationError('mappingId', null, localizedErrorText`学校映射不存在`);
        }
        await OplogModel.log(this, 'userbind.classsignin.toggle_mapping', {
            domainId,
            mappingId: mappingId.toHexString(),
            enabled: normalized,
        });
        this.response.body = { ok: true, mapping: updated };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninMappingDeleteHandler extends ClassSigninAdminBaseHandler {
    @param('mappingId', Types.ObjectId)
    async post({ domainId }: { domainId: string }, mappingId: ObjectId) {
        const deleted = await deleteSchoolMapping(domainId, mappingId);
        if (!deleted) {
            throw new ValidationError('mappingId', null, localizedErrorText`学校映射不存在`);
        }
        await OplogModel.log(this, 'userbind.classsignin.delete_mapping', {
            domainId,
            mappingId: mappingId.toHexString(),
        });
        this.response.body = { ok: true, deleted: true };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninSyncNowHandler extends ClassSigninAdminBaseHandler {
    @param('forceFullSnapshot', Types.Any, true)
    async post({ domainId }: { domainId: string }, forceFullSnapshot?: unknown) {
        const force = parseOptionalBoolean(forceFullSnapshot, 'forceFullSnapshot') ?? false;
        const result = await runSyncNow(domainId, { forceFullSnapshot: force, forceShadowReport: true });
        await OplogModel.log(this, 'userbind.classsignin.sync_now', {
            domainId,
            forceFullSnapshot: force,
            status: result.status,
            mode: result.mode,
            pulledEntities: result.pulledEntities,
        });
        this.response.body = { ok: true, result, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninPushNowHandler extends ClassSigninAdminBaseHandler {
    @param('groupId', Types.ObjectId, true)
    async post({ domainId }: { domainId: string }, groupId?: ObjectId) {
        const result = await runPushPassNow(domainId, groupId);
        await OplogModel.log(this, 'userbind.classsignin.push_now', {
            domainId,
            groupId: groupId?.toHexString() ?? null,
            status: result.status,
            pushed: result.pushed,
            failed: result.failed,
        });
        this.response.body = { ok: true, result, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export class AdminClassSigninShadowReportHandler extends ClassSigninAdminBaseHandler {
    async get({ domainId }: { domainId: string }) {
        const [summary, syncState] = await Promise.all([getSyncSummary(domainId), getSyncState(domainId)]);
        this.response.body = {
            mode: summary.mode,
            summary,
            shadowReport: syncState?.shadowReport ?? null,
        };
    }
}

export class AdminClassSigninConflictsHandler extends ClassSigninAdminBaseHandler {
    @param('status', Types.Any, true)
    @param('schoolId', Types.ObjectId, true)
    @param('page', Types.PositiveInt, true)
    @param('limit', Types.PositiveInt, true)
    async get({ domainId }: { domainId: string }, status?: unknown, schoolId?: ObjectId, page = 1, limit = 50) {
        const pageSize = Math.min(100, Math.max(1, limit || 50));
        const pageNum = Math.max(1, page || 1);
        const conflictStatus = parseConflictStatus(typeof status === 'string' ? status : undefined);
        const [res, schools] = await Promise.all([
            listConflicts(domainId, {
                status: conflictStatus,
                localSchoolId: schoolId,
                limit: pageSize,
                skip: (pageNum - 1) * pageSize,
            }),
            userBindModel.listSchools(domainId),
        ]);
        const schoolNameById = new Map(schools.map((s) => [s._id.toHexString(), s.name]));
        this.response.body = {
            docs: res.docs.map((c) => ({
                ...c,
                localSchoolName: schoolNameById.get(c.localSchoolId.toHexString()) ?? null,
            })),
            total: res.total,
            page: pageNum,
            pageSize,
            status: conflictStatus ?? 'all',
            schoolId: schoolId ?? null,
        };
    }
}

export class AdminClassSigninConflictResolveHandler extends ClassSigninAdminBaseHandler {
    @param('conflictId', Types.ObjectId)
    @param('action', Types.String)
    @param('targetUid', Types.Any, true)
    async post({ domainId }: { domainId: string }, conflictId: ObjectId, action: string, targetUid?: unknown) {
        const parsedAction = parseResolveAction(action);
        const parsedUid = parseOptionalInt(targetUid, 'targetUid');
        const conflict = await resolveStudentConflict({
            domainId,
            conflictId,
            action: parsedAction,
            actorUid: this.user._id,
            ...(parsedUid !== undefined ? { targetUid: parsedUid } : {}),
        });
        await OplogModel.log(this, 'userbind.classsignin.resolve_conflict', {
            domainId,
            conflictId: conflictId.toHexString(),
            action: parsedAction,
            targetUid: parsedUid ?? null,
        });
        this.response.body = { ok: true, conflict, summary: await getSyncSummary(domainId) };
        this.response.redirect = this.url('admin_userbind_classsignin');
    }
}

export function applyClassSigninAdminHandlers(ctx: Context) {
    ctx.Route('admin_userbind_classsignin', '/admin/userbind/classsignin', AdminClassSigninHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_classsignin_summary', '/admin/userbind/classsignin/summary', AdminClassSigninSummaryHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_classsignin_config', '/admin/userbind/classsignin/config', AdminClassSigninConfigHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_classsignin_mappings', '/admin/userbind/classsignin/mappings', AdminClassSigninMappingsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route(
        'admin_userbind_classsignin_mapping_toggle',
        '/admin/userbind/classsignin/mappings/:mappingId/toggle',
        AdminClassSigninMappingToggleHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
    ctx.Route(
        'admin_userbind_classsignin_mapping_delete',
        '/admin/userbind/classsignin/mappings/:mappingId/delete',
        AdminClassSigninMappingDeleteHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
    ctx.Route('admin_userbind_classsignin_sync_now', '/admin/userbind/classsignin/sync-now', AdminClassSigninSyncNowHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_classsignin_push_now', '/admin/userbind/classsignin/push-now', AdminClassSigninPushNowHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route(
        'admin_userbind_classsignin_shadow_report',
        '/admin/userbind/classsignin/shadow-report',
        AdminClassSigninShadowReportHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
    ctx.Route('admin_userbind_classsignin_conflicts', '/admin/userbind/classsignin/conflicts', AdminClassSigninConflictsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route(
        'admin_userbind_classsignin_conflict_resolve',
        '/admin/userbind/classsignin/conflicts/:conflictId/resolve',
        AdminClassSigninConflictResolveHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
}
