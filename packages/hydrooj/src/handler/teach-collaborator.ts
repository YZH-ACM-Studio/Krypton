import {
    isRecord,
    isSubsetTeachCapabilities,
    normalizeTeachCollaboratorGrant,
    PRIV,
    TEACH_COLLABORATOR_CAPABILITIES,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import type { Context } from '../context';
import { localizedErrorText, PermissionError, ValidationError } from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import {
    assertTeachAccess,
    assertTeachView,
    loadTeachContainer,
    resolveTeachCapabilities,
    type TeachDoc,
} from '../lib/teach-access';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import MessageModel from '../model/message';
import * as oplog from '../model/oplog';
import * as teachCollaborator from '../model/teach-collaborator';
import * as training from '../model/training';
import user from '../model/user';
import { Handler, param, Types } from '../service/server';

const logger = new Logger('teach-collaborator-handler');

function isVirtualUser(udoc: unknown): boolean {
    if (!udoc || typeof udoc !== 'object') return false;
    const candidate = udoc as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return candidate.isVirtual === true || candidate._udoc?.isVirtual === true;
}

const MAX_COLLABORATOR_BATCH_SIZE = 50;
const DELETED_USER_NAME = '已删除的用户';

const PRESET_LABEL_ZH: Record<TeachCollaboratorPreset, string> = {
    viewer: '只读查看',
    verifier: '验题人',
    ta: '助教',
    manager: '管理者',
    custom: '自定义协作者',
};

function parseTargetUids(body: Record<string, unknown>): number[] {
    const rawList: unknown[] = [];
    if (body.uid !== undefined && body.uid !== null && body.uid !== '') {
        rawList.push(body.uid);
    }
    if (Array.isArray(body.uids)) {
        rawList.push(...body.uids);
    } else if (typeof body.uids === 'string' && body.uids.trim()) {
        rawList.push(...body.uids.split(','));
    }
    const set = new Set<number>();
    for (const item of rawList) {
        const parsed = typeof item === 'number' ? item : typeof item === 'string' && /^\d+$/.test(item.trim()) ? Number(item.trim()) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new ValidationError('uid', null, localizedErrorText`目标用户 ID 无效。`);
        }
        set.add(parsed);
    }
    const uids = [...set].sort((a, b) => a - b);
    if (!uids.length) {
        throw new ValidationError('uid', null, localizedErrorText`请选择至少一个目标用户。`);
    }
    if (uids.length > MAX_COLLABORATOR_BATCH_SIZE) {
        throw new ValidationError('uids', null, localizedErrorText`每次最多添加 ${MAX_COLLABORATOR_BATCH_SIZE} 个协作者。`);
    }
    return uids;
}

function parseOptionalExpectedRevision(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`版本号参数无效。`);
    }
    return parsed;
}

function parseOptionalBoolean(raw: unknown, field: string): boolean {
    if (raw === undefined || raw === null) return false;
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true' || raw === '1' || raw === 1) return true;
    if (raw === 'false' || raw === '0' || raw === 0 || raw === '') return false;
    throw new ValidationError(field, null, localizedErrorText`布尔参数无效。`);
}

function parseOptionalNote(raw: unknown): string {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw new ValidationError('note', null, localizedErrorText`备注必须为文本。`);
    return raw.trim().slice(0, 200);
}

function containerPidsOf(type: TeachType, doc: TeachDoc): number[] {
    if (type === 'practice') {
        return training.getPids((doc as TrainingDoc).dag || []);
    }
    const pids = (doc as Tdoc).pids;
    return Array.isArray(pids) ? pids.filter((pid): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) : [];
}

function displayNameOf(udict: Record<number, { _id?: number; uname?: string } | undefined>, uid: number): string {
    const found = udict[uid];
    if (found && found._id === uid && typeof found.uname === 'string' && found.uname) {
        return found.uname;
    }
    return DELETED_USER_NAME;
}

function serializeCollaboratorRow(
    row: teachCollaborator.TeachCollaboratorDoc,
    udict: Record<number, { _id?: number; uname?: string } | undefined>,
    actorUid: number,
    access: {
        role: 'owner' | 'admin' | 'collaborator' | 'none';
        canManageCollaborators: boolean;
        canVerify: boolean;
        capabilities: ReadonlySet<TeachCollaboratorCapability>;
    },
) {
    const isSelf = row.uid === actorUid;
    const isOwnerOrAdmin = access.role === 'owner' || access.role === 'admin';
    const actorCaps = [...access.capabilities];
    const targetWithinActorScope =
        isOwnerOrAdmin ||
        (isSubsetTeachCapabilities(row.capabilities, actorCaps) && (!row.syncProblemVerify || access.canVerify));
    const canManageRow = !isSelf && access.canManageCollaborators && targetWithinActorScope;
    return {
        _id: row._id.toHexString(),
        uid: row.uid,
        name: displayNameOf(udict, row.uid),
        preset: row.preset,
        capabilities: [...row.capabilities],
        syncProblemVerify: row.syncProblemVerify === true,
        source: row.source,
        note: row.note || '',
        revision: row.revision,
        grantedBy: row.grantedBy,
        grantedByName: displayNameOf(udict, row.grantedBy),
        grantedAt: row.grantedAt instanceof Date ? row.grantedAt.toISOString() : String(row.grantedAt),
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
        canEdit: canManageRow,
        canRevoke: canManageRow,
        canSelfRevoke: isSelf,
    };
}

async function syncEffectiveContainerVerifiers(
    domainId: string,
    type: TeachType,
    doc: TeachDoc,
    id: ObjectId,
    actorUid: number,
    requestId: string,
): Promise<void> {
    const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
    const { activeUids, managedUids } = await teachCollaborator.listActiveSyncVerifyUids(domainId, docType, id);
    const managedSet = new Set(managedUids);
    const legacyVerifiers = type === 'practice' ? [] : Array.isArray((doc as Tdoc).verifiers) ? (doc as Tdoc).verifiers! : [];
    const effectiveUids = Array.from(
        new Set([...legacyVerifiers.filter((uid) => !managedSet.has(uid)), ...activeUids]),
    );
    const pids = containerPidsOf(type, doc);
    await teachCollaborator.syncContainerProblemVerifiers(domainId, id, pids, effectiveUids, actorUid, requestId);
}

class TeachCollaboratorsHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const { doc, access } = await assertTeachView(domainId, this.user, type, id);
        const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
        const rows = await teachCollaborator.listActiveForContainer(domainId, docType, id);
        const uids = Array.from(
            new Set([doc.owner, ...rows.flatMap((row) => [row.uid, row.grantedBy, row.updatedBy])].filter((u) => Number.isSafeInteger(u) && u > 0)),
        );
        const udict = uids.length ? await user.getList(domainId, uids) : {};
        const isOwnerOrAdmin = access.role === 'owner' || access.role === 'admin';
        const grantableCapabilities: TeachCollaboratorCapability[] = isOwnerOrAdmin
            ? [...TEACH_COLLABORATOR_CAPABILITIES]
            : access.canManageCollaborators
                ? [...access.capabilities]
                : [];
        const canGrantSyncProblemVerify = isOwnerOrAdmin || (access.canManageCollaborators && access.canVerify);

        this.response.body = {
            type,
            id: id.toHexString(),
            title: doc.title || '',
            owner: {
                uid: doc.owner,
                name: displayNameOf(udict, doc.owner),
            },
            canManage: access.canManageCollaborators,
            grantableCapabilities,
            canGrantSyncProblemVerify,
            collaborators: rows.map((row) => serializeCollaboratorRow(row, udict, this.user._id, access)),
        };
    }

    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const body = isRecord(this.request.body) ? this.request.body : (isRecord(this.args) ? this.args : {});
        const targetUids = parseTargetUids(body);
        const expectedRevision = parseOptionalExpectedRevision(body.expectedRevision);
        if (expectedRevision !== undefined && targetUids.length !== 1) {
            throw new ValidationError('expectedRevision', null, localizedErrorText`带版本号更新仅支持单个目标用户。`);
        }
        let grant: { preset: TeachCollaboratorPreset; capabilities: TeachCollaboratorCapability[] };
        try {
            grant = normalizeTeachCollaboratorGrant({
                preset: body.preset,
                capabilities: body.capabilities,
            });
        } catch (error) {
            throw new ValidationError(
                'capabilities',
                null,
                localizedErrorText`协作权限配置无效（${error instanceof Error ? error.message : 'invalid'}）。`,
            );
        }
        const syncProblemVerify = parseOptionalBoolean(body.syncProblemVerify, 'syncProblemVerify');
        if (syncProblemVerify && !grant.capabilities.includes('verify_set')) {
            throw new ValidationError('syncProblemVerify', null, localizedErrorText`同步授予赛内题目验题权需要同时勾选「题目集验题」。`);
        }
        const note = parseOptionalNote(body.note);

        const result = await withContestEditBoundary(domainId, id, async () => {
            const { doc, access } = await assertTeachAccess(domainId, this.user, type, id, 'manage_collaborators', {
                message: '你没有管理此题目集协作者的权限。',
            });
            const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);

            if (access.role === 'collaborator') {
                if (targetUids.includes(this.user._id)) {
                    throw new PermissionError(localizedErrorText`协作者不能修改自己的协作权限。`);
                }
                const actorCaps = [...access.capabilities];
                if (!isSubsetTeachCapabilities(grant.capabilities, actorCaps)) {
                    throw new PermissionError(localizedErrorText`只能授予自身持有的能力子集，不能越权提权。`);
                }
                if (syncProblemVerify && !access.canVerify) {
                    throw new PermissionError(localizedErrorText`您不具备题目集验题能力，无法同步授予赛内题目验题权。`);
                }
            }

            const targets = await user.getList(domainId, targetUids);
            for (const targetUid of targetUids) {
                const found = targets[targetUid];
                if (!found || found._id !== targetUid) {
                    throw new ValidationError('uid', null, localizedErrorText`目标用户 ${targetUid} 不存在。`);
                }
                if (isVirtualUser(found)) {
                    throw new ValidationError('uid', null, localizedErrorText`不能将虚拟账号添加为协作者。`);
                }
                if (targetUid === doc.owner) {
                    throw new ValidationError('uid', null, localizedErrorText`不能将题目集所有者添加为协作者。`);
                }
            }

            if (access.role === 'collaborator') {
                const actorCaps = [...access.capabilities];
                for (const targetUid of targetUids) {
                    const existing = await teachCollaborator.getForUser(domainId, docType, id, targetUid);
                    if (
                        existing &&
                        (!isSubsetTeachCapabilities(existing.capabilities, actorCaps) ||
                            (existing.syncProblemVerify && !access.canVerify))
                    ) {
                        throw new PermissionError(localizedErrorText`不能修改持有超出自身权限范围的协作者。`);
                    }
                }
            }

            await oplog.log(this as any, 'teach.collaborator.grant', {
                type,
                docType,
                docId: id.toHexString(),
                targetUids,
                preset: grant.preset,
                capabilities: grant.capabilities,
                syncProblemVerify,
                note,
            });

            const saved: teachCollaborator.TeachCollaboratorDoc[] = [];
            let needSyncVerify = syncProblemVerify;
            for (const targetUid of targetUids) {
                const { doc: savedRow, previous } = await teachCollaborator.upsertCollaborator({
                    domainId,
                    docType,
                    docId: id,
                    uid: targetUid,
                    preset: grant.preset,
                    capabilities: grant.capabilities,
                    syncProblemVerify,
                    source: 'direct',
                    note,
                    actorUid: this.user._id,
                    expectedRevision,
                });
                saved.push(savedRow);
                if (previous?.syncProblemVerify) needSyncVerify = true;
            }

            if (needSyncVerify) {
                await syncEffectiveContainerVerifiers(
                    domainId,
                    type,
                    doc,
                    id,
                    this.user._id,
                    `teach-collab-grant:${domainId}:${docType}:${id.toHexString()}:${Date.now()}`,
                );
            }

            return { doc, access, saved };
        });

        const link = `/teach/${type}/${id.toHexString()}`;
        const presetLabel = PRESET_LABEL_ZH[grant.preset];
        for (const targetUid of targetUids) {
            const msg = `[krypton] 你被 ${this.user.uname} 邀请成为题目集「${result.doc.title || id.toHexString()}」的${presetLabel}：${link}${note ? `\n附言：${note}` : ''}`;
            try {
                await MessageModel.send(this.user._id, targetUid, msg, MessageModel.FLAG_UNREAD);
            } catch (error) {
                logger.error(
                    'Teach collaborator grant notification failed domain=%s type=%s id=%s uid=%d error=%o',
                    domainId,
                    type,
                    id.toHexString(),
                    targetUid,
                    error,
                );
            }
        }

        const udict = await user.getList(
            domainId,
            Array.from(new Set([...targetUids, this.user._id, result.doc.owner])),
        );
        this.response.body = {
            success: true,
            count: result.saved.length,
            collaborators: result.saved.map((row) => serializeCollaboratorRow(row, udict, this.user._id, result.access)),
        };
    }
}

class TeachCollaboratorsRevokeHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const body = isRecord(this.request.body) ? this.request.body : (isRecord(this.args) ? this.args : {});
        const selfRevoke = parseOptionalBoolean(body.selfRevoke, 'selfRevoke');
        const expectedRevision = parseOptionalExpectedRevision(body.expectedRevision);
        let targetUid: number;
        if (selfRevoke) {
            if (body.uid !== undefined && body.uid !== null && body.uid !== '') {
                const supplied = parseTargetUids({ uid: body.uid })[0];
                if (supplied !== this.user._id) {
                    throw new PermissionError(localizedErrorText`自愿退出只能移除本人协作关系。`);
                }
            }
            targetUid = this.user._id;
        } else {
            const uids = parseTargetUids({ uid: body.uid });
            targetUid = uids[0];
        }
        const isSelf = targetUid === this.user._id;

        const outcome = await withContestEditBoundary(domainId, id, async () => {
            const doc = await loadTeachContainer(domainId, type, id);
            const access = await resolveTeachCapabilities(domainId, this.user, type, doc);
            const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);

            if (isSelf) {
                if (doc.owner === this.user._id) {
                    throw new ValidationError('uid', null, localizedErrorText`题目集所有者不能退出自己的题目集。`);
                }
                const selfRow = await teachCollaborator.getForUser(domainId, docType, id, this.user._id);
                if (!selfRow) {
                    throw new PermissionError(localizedErrorText`你不是该题目集的活跃协作者。`);
                }
            } else {
                if (!access.canManageCollaborators) {
                    throw new PermissionError(localizedErrorText`你没有管理此题目集协作者的权限。`);
                }
                if (access.role === 'collaborator') {
                    const existing = await teachCollaborator.getForUser(domainId, docType, id, targetUid);
                    const actorCaps = [...access.capabilities];
                    if (
                        existing &&
                        (!isSubsetTeachCapabilities(existing.capabilities, actorCaps) ||
                            (existing.syncProblemVerify && !access.canVerify))
                    ) {
                        throw new PermissionError(localizedErrorText`不能移除持有超出自身权限范围的协作者。`);
                    }
                }
            }

            await oplog.log(this as any, 'teach.collaborator.revoke', {
                type,
                docType,
                docId: id.toHexString(),
                targetUid,
                selfRevoke: isSelf,
            });

            const revoked = await teachCollaborator.revokeCollaborator({
                domainId,
                docType,
                docId: id,
                uid: targetUid,
                actorUid: this.user._id,
                expectedRevision,
            });

            if (revoked.revoked) {
                await teachCollaborator.revokeContainerUserProblemVerifiers(
                    domainId,
                    id,
                    targetUid,
                    this.user._id,
                    `teach-collab-revoke:${domainId}:${docType}:${id.toHexString()}:${targetUid}:${Date.now()}`,
                );
            }

            return { doc, revoked: revoked.revoked };
        });

        if (outcome.revoked && !isSelf) {
            const msg = `[krypton] ${this.user.uname} 已将你从题目集「${outcome.doc.title || id.toHexString()}」的协作者列表中移除。`;
            try {
                await MessageModel.send(this.user._id, targetUid, msg, MessageModel.FLAG_UNREAD);
            } catch (error) {
                logger.error(
                    'Teach collaborator revoke notification failed domain=%s type=%s id=%s uid=%d error=%o',
                    domainId,
                    type,
                    id.toHexString(),
                    targetUid,
                    error,
                );
            }
        }

        this.response.body = {
            success: true,
            revoked: outcome.revoked,
            uid: targetUid,
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('teach_collaborators', '/teach/:type/:id/collaborators', TeachCollaboratorsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_collaborators_revoke', '/teach/:type/:id/collaborators/revoke', TeachCollaboratorsRevokeHandler, PRIV.PRIV_USER_PROFILE);
}

export { TeachCollaboratorsHandler, TeachCollaboratorsRevokeHandler };
