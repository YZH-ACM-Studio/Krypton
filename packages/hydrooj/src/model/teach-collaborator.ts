import {
    detectTeachCollaboratorPreset,
    normalizeTeachCollaboratorCapabilities,
    teachDocKind,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
    type TeachCollaboratorSource,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { type Collection, ObjectId } from 'mongodb';
import type { Context } from '../context';
import { localizedErrorText, TeachCollaboratorConflictError, ValidationError } from '../error';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';

const logger = new Logger('teach-collaborator');

export const TEACH_COLLAB_DOC_TYPE_CONTEST = 30 as const;
export const TEACH_COLLAB_DOC_TYPE_TRAINING = 40 as const;
export type TeachCollaboratorDocType = typeof TEACH_COLLAB_DOC_TYPE_CONTEST | typeof TEACH_COLLAB_DOC_TYPE_TRAINING;

export interface TeachCollaboratorDoc {
    _id: ObjectId;
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: ObjectId;
    uid: number;
    active: boolean;
    preset: TeachCollaboratorPreset;
    capabilities: TeachCollaboratorCapability[];
    syncProblemVerify: boolean;
    source: TeachCollaboratorSource;
    sourceShareCodeId?: ObjectId | null;
    note?: string;
    revision: number;
    grantedBy: number;
    grantedAt: Date;
    updatedBy: number;
    updatedAt: Date;
    revokedBy?: number;
    revokedAt?: Date;
}

export { TeachCollaboratorConflictError };

export function teachCollaboratorDocTypeFor(type: TeachType): TeachCollaboratorDocType {
    return teachDocKind(type) === 'training' ? TEACH_COLLAB_DOC_TYPE_TRAINING : TEACH_COLLAB_DOC_TYPE_CONTEST;
}

let overrideColl: Collection<TeachCollaboratorDoc> | null = null;
let boundDb: { collection(name: 'teach.collaborators'): Collection<TeachCollaboratorDoc> } | null = null;

export function setTeachCollaboratorCollectionForTest(coll: Collection<TeachCollaboratorDoc> | null): void {
    overrideColl = coll;
}

function getRuntimeDb(): { collection(name: 'teach.collaborators'): Collection<TeachCollaboratorDoc> } | null {
    if (boundDb) return boundDb;
    const globalApp = (globalThis as {
        app?: {
            get?: (name: string) => { collection?: (collName: 'teach.collaborators') => Collection<TeachCollaboratorDoc> } | undefined;
        };
    }).app;
    const dbService = globalApp?.get?.('db');
    if (dbService && typeof dbService.collection === 'function') {
        return dbService as { collection(name: 'teach.collaborators'): Collection<TeachCollaboratorDoc> };
    }
    return null;
}

function getOptionalColl(): Collection<TeachCollaboratorDoc> | null {
    if (overrideColl) return overrideColl;
    const dbService = getRuntimeDb();
    if (!dbService) return null;
    try {
        const coll = dbService.collection('teach.collaborators');
        if (!coll || typeof coll.find !== 'function' || typeof coll.findOne !== 'function') {
            return null;
        }
        return coll;
    } catch (error) {
        if (error instanceof ReferenceError) return null;
        throw error;
    }
}

export function requireColl(): Collection<TeachCollaboratorDoc> {
    if (overrideColl) return overrideColl;
    const dbService = getRuntimeDb();
    if (!dbService) {
        throw new Error('teach.collaborators collection is unavailable because db service is not booted');
    }
    return dbService.collection('teach.collaborators');
}

export async function ensureIndexes(): Promise<void> {
    const coll = requireColl();
    await Promise.all([
        coll.createIndex(
            { domainId: 1, docType: 1, docId: 1, uid: 1 },
            { unique: true, name: 'teach_collab_domain_doc_uid_unique' },
        ),
        coll.createIndex(
            { domainId: 1, uid: 1, active: 1, docType: 1 },
            { name: 'teach_collab_domain_uid_active_type' },
        ),
        coll.createIndex(
            { domainId: 1, docType: 1, docId: 1, active: 1 },
            { name: 'teach_collab_domain_doc_active' },
        ),
    ]);
}

function normalizePositiveUid(uid: unknown): number | null {
    return typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0 ? uid : null;
}

function normalizeCollaboratorCapabilitiesSafe(raw: unknown): TeachCollaboratorCapability[] {
    try {
        return normalizeTeachCollaboratorCapabilities(raw);
    } catch (error) {
        logger.error('Invalid teach collaborator capabilities encountered error=%o', error);
        throw error;
    }
}

export async function getRawForUser(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
    uid: number,
): Promise<TeachCollaboratorDoc | null> {
    if (!domainId || !normalizePositiveUid(uid)) return null;
    const coll = getOptionalColl();
    if (!coll) return null;
    return coll.findOne({ domainId, docType, docId, uid });
}

export async function getForUser(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
    uid: number,
): Promise<TeachCollaboratorDoc | null> {
    if (!domainId || !normalizePositiveUid(uid)) return null;
    const coll = getOptionalColl();
    if (!coll) return null;
    return coll.findOne({ domainId, docType, docId, uid, active: true });
}

export async function isActiveCollaborator(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
    uid: number,
): Promise<boolean> {
    if (!domainId || !normalizePositiveUid(uid)) return false;
    const coll = getOptionalColl();
    if (!coll) return false;
    const row = await coll.findOne({ domainId, docType, docId, uid, active: true }, { projection: { _id: 1 } });
    return row !== null;
}

export async function getCollaboratorStateForUser(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
    uid: number,
): Promise<'active' | 'revoked' | 'none'> {
    if (!domainId || !normalizePositiveUid(uid)) return 'none';
    const coll = getOptionalColl();
    if (!coll) return 'none';
    const row = await coll.findOne({ domainId, docType, docId, uid }, { projection: { active: 1 } });
    if (!row) return 'none';
    return row.active === true ? 'active' : 'revoked';
}

export async function listActiveForContainer(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
): Promise<TeachCollaboratorDoc[]> {
    const coll = getOptionalColl();
    if (!coll) return [];
    return coll.find({ domainId, docType, docId, active: true }).sort({ grantedAt: 1, uid: 1 }).toArray();
}

export async function hasAnyRowForContainer(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
): Promise<boolean> {
    const coll = getOptionalColl();
    if (!coll) return false;
    const row = await coll.findOne({ domainId, docType, docId }, { projection: { _id: 1 } });
    return row !== null;
}

export async function listActiveForUser(
    domainId: string,
    uid: number,
    docType?: TeachCollaboratorDocType,
): Promise<TeachCollaboratorDoc[]> {
    if (!domainId || !normalizePositiveUid(uid)) return [];
    const coll = getOptionalColl();
    if (!coll) return [];
    const filter: Record<string, unknown> = { domainId, uid, active: true };
    if (docType !== undefined) filter.docType = docType;
    return coll.find(filter).sort({ updatedAt: -1, _id: -1 }).toArray();
}

export async function listActiveDocIdsForUser(
    domainId: string,
    uid: number,
    docType?: TeachCollaboratorDocType,
): Promise<ObjectId[]> {
    if (!domainId || !normalizePositiveUid(uid)) return [];
    const coll = getOptionalColl();
    if (!coll) return [];
    const filter: Record<string, unknown> = { domainId, uid, active: true };
    if (docType !== undefined) filter.docType = docType;
    const rows = await coll.find(filter, { projection: { docId: 1 } }).toArray();
    const seen = new Set<string>();
    const ids: ObjectId[] = [];
    for (const row of rows) {
        if (!(row.docId instanceof ObjectId)) continue;
        const hex = row.docId.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        ids.push(row.docId);
    }
    return ids;
}

export async function hasAnyActiveCollaboration(domainId: string, uid: number): Promise<boolean> {
    if (!domainId || !normalizePositiveUid(uid)) return false;
    const coll = getOptionalColl();
    if (!coll) return false;
    const row = await coll.findOne({ domainId, uid, active: true }, { projection: { _id: 1 } });
    return row !== null;
}

export async function listActiveForUserAndContainers(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docIds: readonly ObjectId[],
    uid: number,
): Promise<Map<string, TeachCollaboratorDoc>> {
    const map = new Map<string, TeachCollaboratorDoc>();
    if (!domainId || !normalizePositiveUid(uid) || !docIds.length) return map;
    const coll = getOptionalColl();
    if (!coll) return map;
    const rows = await coll
        .find({ domainId, docType, docId: { $in: [...docIds] }, uid, active: true })
        .toArray();
    for (const row of rows) {
        if (row.docId instanceof ObjectId) map.set(row.docId.toHexString(), row);
    }
    return map;
}

export async function listActiveSyncVerifyUids(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
): Promise<{ activeUids: number[]; managedUids: number[] }> {
    const coll = getOptionalColl();
    if (!coll) return { activeUids: [], managedUids: [] };
    const rows = await coll
        .find({ domainId, docType, docId }, { projection: { uid: 1, active: 1, syncProblemVerify: 1 } })
        .toArray();
    const activeSet = new Set<number>();
    const managedSet = new Set<number>();
    for (const row of rows) {
        if (!normalizePositiveUid(row.uid)) continue;
        managedSet.add(row.uid);
        if (row.active === true && row.syncProblemVerify === true) {
            activeSet.add(row.uid);
        }
    }
    return {
        activeUids: [...activeSet].sort((a, b) => a - b),
        managedUids: [...managedSet].sort((a, b) => a - b),
    };
}

export function invalidateVigilLockoutCacheForUsers(domainId: string, uids: readonly number[]): void {
    const vigil = (globalThis as { Hydro?: { model?: { vigilguard?: { invalidateLockoutCache?: (d: string, u: number) => void } } } })
        .Hydro?.model?.vigilguard;
    if (typeof vigil?.invalidateLockoutCache !== 'function') return;
    const unique = new Set<number>();
    for (const uid of uids) {
        if (normalizePositiveUid(uid)) unique.add(uid);
    }
    for (const uid of unique) {
        try {
            vigil.invalidateLockoutCache(domainId, uid);
        } catch (error) {
            logger.error('Failed to invalidate vigil lockout cache domain=%s uid=%d error=%o', domainId, uid, error);
        }
    }
}

interface PermitsContainerBridge {
    syncContainerVerifiers?: (
        domainId: string,
        containerId: ObjectId,
        pids: number[],
        verifiers: number[],
        grantedBy: number,
        opts?: { requestId?: string },
    ) => Promise<{ added: number; removed: number }>;
    revokeContainerAllVerifiers?: (
        domainId: string,
        containerId: ObjectId,
        opts?: { requestId?: string; actor?: number },
    ) => Promise<number>;
    revokeContainerUserVerifiers?: (
        domainId: string,
        containerId: ObjectId,
        uid: number,
        opts?: { requestId?: string; actor?: number },
    ) => Promise<number>;
}

function getPermitsBridge(): PermitsContainerBridge | null {
    const permits = (globalThis as { Hydro?: { model?: { permits?: PermitsContainerBridge } } }).Hydro?.model?.permits;
    return permits ?? null;
}

export async function syncContainerProblemVerifiers(
    domainId: string,
    containerId: ObjectId,
    pids: readonly number[],
    syncUids: readonly number[],
    actorUid: number,
    requestId?: string,
): Promise<{ added: number; removed: number }> {
    const bridge = getPermitsBridge();
    if (typeof bridge?.syncContainerVerifiers !== 'function') {
        return { added: 0, removed: 0 };
    }
    return bridge.syncContainerVerifiers(domainId, containerId, [...pids], [...syncUids], actorUid, { requestId });
}

export async function revokeContainerAllProblemVerifiers(
    domainId: string,
    containerId: ObjectId,
    actorUid = 0,
    requestId?: string,
): Promise<number> {
    const bridge = getPermitsBridge();
    if (typeof bridge?.revokeContainerAllVerifiers !== 'function') {
        return 0;
    }
    return bridge.revokeContainerAllVerifiers(domainId, containerId, { actor: actorUid, requestId });
}

export async function revokeContainerUserProblemVerifiers(
    domainId: string,
    containerId: ObjectId,
    uid: number,
    actorUid = 0,
    requestId?: string,
): Promise<number> {
    const bridge = getPermitsBridge();
    if (typeof bridge?.revokeContainerUserVerifiers !== 'function') {
        return 0;
    }
    return bridge.revokeContainerUserVerifiers(domainId, containerId, uid, { actor: actorUid, requestId });
}

export interface UpsertTeachCollaboratorInput {
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: ObjectId;
    uid: number;
    capabilities: readonly TeachCollaboratorCapability[];
    preset?: TeachCollaboratorPreset;
    syncProblemVerify: boolean;
    source: TeachCollaboratorSource;
    sourceShareCodeId?: ObjectId | null;
    note?: string;
    actorUid: number;
    expectedRevision?: number;
}

export async function upsertCollaborator(input: UpsertTeachCollaboratorInput): Promise<{
    doc: TeachCollaboratorDoc;
    previous: TeachCollaboratorDoc | null;
}> {
    const uid = normalizePositiveUid(input.uid);
    if (!uid) throw new ValidationError('uid', null, localizedErrorText`目标用户无效。`);
    const normalizedCapabilities = normalizeCollaboratorCapabilitiesSafe(input.capabilities);
    if (input.syncProblemVerify && !normalizedCapabilities.includes('verify_set')) {
        throw new ValidationError('syncProblemVerify', null, localizedErrorText`开启同步授予赛内题目验题权前必须勾选题目集验题能力。`);
    }
    const preset = detectTeachCollaboratorPreset(normalizedCapabilities);
    const coll = requireColl();
    const now = new Date();
    const trimmedNote = typeof input.note === 'string' ? input.note.trim().slice(0, 200) : '';
    const existing = await coll.findOne({
        domainId: input.domainId,
        docType: input.docType,
        docId: input.docId,
        uid,
    });

    if (input.expectedRevision !== undefined) {
        const expected = input.expectedRevision;
        if (!Number.isSafeInteger(expected) || expected < 0) {
            throw new ValidationError('expectedRevision', null, localizedErrorText`版本号无效。`);
        }
        const actual = existing?.revision ?? 0;
        if (actual !== expected) {
            throw new TeachCollaboratorConflictError();
        }
    }

    if (!existing) {
        const doc: TeachCollaboratorDoc = {
            _id: new ObjectId(),
            domainId: input.domainId,
            docType: input.docType,
            docId: input.docId,
            uid,
            active: true,
            preset,
            capabilities: normalizedCapabilities,
            syncProblemVerify: input.syncProblemVerify,
            source: input.source,
            ...(input.sourceShareCodeId !== undefined ? { sourceShareCodeId: input.sourceShareCodeId } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {}),
            revision: 1,
            grantedBy: input.actorUid,
            grantedAt: now,
            updatedBy: input.actorUid,
            updatedAt: now,
        };
        try {
            await coll.insertOne(doc);
        } catch (error: unknown) {
            if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000) {
                throw new TeachCollaboratorConflictError();
            }
            throw error;
        }
        invalidateVigilLockoutCacheForUsers(input.domainId, [uid]);
        logger.info(
            'Teach collaborator granted domain=%s docType=%d docId=%s uid=%d actor=%d preset=%s syncVerify=%s manageExamAnswers=%s adjustPerformance=%s approveException=%s rev=1',
            input.domainId,
            input.docType,
            input.docId.toHexString(),
            uid,
            input.actorUid,
            preset,
            String(input.syncProblemVerify),
            String(normalizedCapabilities.includes('manage_exam_answers')),
            String(normalizedCapabilities.includes('adjust_client_performance')),
            String(normalizedCapabilities.includes('approve_open_exception')),
        );
        return { doc, previous: null };
    }

    const $set: Record<string, unknown> = {
        active: true,
        preset,
        capabilities: normalizedCapabilities,
        syncProblemVerify: input.syncProblemVerify,
        source: input.source,
        updatedBy: input.actorUid,
        updatedAt: now,
    };
    const $unset: Record<string, 1> = {
        revokedBy: 1,
        revokedAt: 1,
    };
    if (!existing.active) {
        $set.grantedBy = input.actorUid;
        $set.grantedAt = now;
    }
    if (input.sourceShareCodeId !== undefined) {
        $set.sourceShareCodeId = input.sourceShareCodeId;
    }
    if (trimmedNote) {
        $set.note = trimmedNote;
    } else {
        $unset.note = 1;
    }

    const updated = await coll.findOneAndUpdate(
        {
            _id: existing._id,
            domainId: input.domainId,
            docType: input.docType,
            docId: input.docId,
            uid,
            revision: existing.revision,
        },
        {
            $set,
            $unset,
            $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
    );
    if (!updated) throw new TeachCollaboratorConflictError();

    invalidateVigilLockoutCacheForUsers(input.domainId, [uid]);
    logger.info(
        'Teach collaborator updated domain=%s docType=%d docId=%s uid=%d actor=%d preset=%s syncVerify=%s manageExamAnswers=%s adjustPerformance=%s approveException=%s rev=%d',
        input.domainId,
        input.docType,
        input.docId.toHexString(),
        uid,
        input.actorUid,
        preset,
        String(input.syncProblemVerify),
        String(normalizedCapabilities.includes('manage_exam_answers')),
        String(normalizedCapabilities.includes('adjust_client_performance')),
        String(normalizedCapabilities.includes('approve_open_exception')),
        updated.revision,
    );
    return { doc: updated, previous: existing };
}

export interface RevokeTeachCollaboratorInput {
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: ObjectId;
    uid: number;
    actorUid: number;
    expectedRevision?: number;
}

export async function revokeCollaborator(input: RevokeTeachCollaboratorInput): Promise<{
    revoked: boolean;
    doc: TeachCollaboratorDoc | null;
    previous: TeachCollaboratorDoc | null;
}> {
    const uid = normalizePositiveUid(input.uid);
    if (!uid) return { revoked: false, doc: null, previous: null };
    const coll = requireColl();
    const existing = await coll.findOne({
        domainId: input.domainId,
        docType: input.docType,
        docId: input.docId,
        uid,
        active: true,
    });
    if (!existing) return { revoked: false, doc: null, previous: null };

    if (input.expectedRevision !== undefined) {
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
            throw new ValidationError('expectedRevision', null, localizedErrorText`版本号无效。`);
        }
        if (existing.revision !== input.expectedRevision) {
            throw new TeachCollaboratorConflictError();
        }
    }

    const now = new Date();
    const updated = await coll.findOneAndUpdate(
        {
            _id: existing._id,
            domainId: input.domainId,
            docType: input.docType,
            docId: input.docId,
            uid,
            active: true,
            revision: existing.revision,
        },
        {
            $set: {
                active: false,
                syncProblemVerify: false,
                updatedBy: input.actorUid,
                updatedAt: now,
                revokedBy: input.actorUid,
                revokedAt: now,
            },
            $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
    );
    if (!updated) throw new TeachCollaboratorConflictError();

    invalidateVigilLockoutCacheForUsers(input.domainId, [uid]);
    logger.info(
        'Teach collaborator revoked domain=%s docType=%d docId=%s uid=%d actor=%d hadManageExamAnswers=%s hadAdjustPerformance=%s hadApproveException=%s rev=%d',
        input.domainId,
        input.docType,
        input.docId.toHexString(),
        uid,
        input.actorUid,
        String(Array.isArray(existing.capabilities) && existing.capabilities.includes('manage_exam_answers')),
        String(Array.isArray(existing.capabilities) && existing.capabilities.includes('adjust_client_performance')),
        String(Array.isArray(existing.capabilities) && existing.capabilities.includes('approve_open_exception')),
        updated.revision,
    );
    return { revoked: true, doc: updated, previous: existing };
}

export async function deleteForContainer(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
    opts: { revokeProblemVerifiers?: boolean; actorUid?: number; requestId?: string } = {},
): Promise<{ deletedCount: number; revokedPermits: number }> {
    const coll = getOptionalColl();
    let uids: number[] = [];
    let deletedCount = 0;
    if (coll) {
        const rows = await coll.find({ domainId, docType, docId }, { projection: { uid: 1 } }).toArray();
        uids = rows.map((row) => row.uid).filter((uid): uid is number => normalizePositiveUid(uid) !== null);
        const result = await coll.deleteMany({ domainId, docType, docId });
        deletedCount = result.deletedCount ?? 0;
        if (uids.length) invalidateVigilLockoutCacheForUsers(domainId, uids);
    }
    let revokedPermits = 0;
    if (opts.revokeProblemVerifiers !== false) {
        revokedPermits = await revokeContainerAllProblemVerifiers(
            domainId,
            docId,
            opts.actorUid ?? 0,
            opts.requestId ?? `teach-container-delete:${domainId}:${docType}:${docId.toHexString()}`,
        );
    }
    return { deletedCount, revokedPermits };
}

export async function deleteForDomain(domainId: string): Promise<number> {
    const coll = requireColl();
    const result = await coll.deleteMany({ domainId });
    return result.deletedCount ?? 0;
}

const SKIP_PRELOAD_EXACT_PATHS = new Set([
    '/api/announce/unread',
    '/api/collect/pending',
    '/home/messages',
    '/user/tfa',
    '/user/webauthn',
]);
const SKIP_PRELOAD_PREFIXES = ['/api/vigil/', '/paper/', '/api/scores/', '/teach-api/', '/api/', '/self-check/status'];
const SKIP_PRELOAD_PATTERNS = [
    /^\/(?:contest|homework)\/[^/]+\/round\//,
    /^\/p\/[^/]+\/self-check\/status(?:\/|$)/,
];

function shouldSkipPreload(rawPath: string | undefined): boolean {
    if (!rawPath) return false;
    const stripped = rawPath.split('?')[0] || '';
    const match = /^\/d\/[^/]+(\/.*)?$/.exec(stripped);
    const path = match ? match[1] || '/' : stripped;
    if (SKIP_PRELOAD_EXACT_PATHS.has(path)) return true;
    if (SKIP_PRELOAD_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
    return SKIP_PRELOAD_PATTERNS.some((pattern) => pattern.test(path));
}

const teachCollaboratorModel = {
    TEACH_COLLAB_DOC_TYPE_CONTEST,
    TEACH_COLLAB_DOC_TYPE_TRAINING,
    TeachCollaboratorConflictError,
    teachCollaboratorDocTypeFor,
    setTeachCollaboratorCollectionForTest,
    requireColl,
    ensureIndexes,
    getRawForUser,
    getForUser,
    isActiveCollaborator,
    getCollaboratorStateForUser,
    listActiveForContainer,
    hasAnyRowForContainer,
    listActiveForUser,
    listActiveDocIdsForUser,
    hasAnyActiveCollaboration,
    listActiveForUserAndContainers,
    listActiveSyncVerifyUids,
    invalidateVigilLockoutCacheForUsers,
    syncContainerProblemVerifiers,
    revokeContainerAllProblemVerifiers,
    revokeContainerUserProblemVerifiers,
    upsertCollaborator,
    revokeCollaborator,
    deleteForContainer,
    deleteForDomain,
};

export async function apply(ctx: Context): Promise<void> {
    boundDb = ctx.db;
    await ensureIndexes();
    if (global.Hydro?.model) {
        global.Hydro.model.teachCollaborator = teachCollaboratorModel;
    }

    ctx.on('contest/del', async (domainId, tid) => {
        await deleteForContainer(domainId, TEACH_COLLAB_DOC_TYPE_CONTEST, tid, {
            revokeProblemVerifiers: false,
        });
    });

    ctx.on('domain/delete', async (domainId: string) => {
        await settleDomainCleanupOperations(domainId, [
            async () => {
                const coll = requireColl();
                const containerIds = await coll.distinct('docId', {
                    domainId,
                    docType: { $in: [TEACH_COLLAB_DOC_TYPE_CONTEST, TEACH_COLLAB_DOC_TYPE_TRAINING] },
                });
                for (const containerId of containerIds) {
                    if (containerId instanceof ObjectId) {
                        await revokeContainerAllProblemVerifiers(
                            domainId,
                            containerId,
                            0,
                            `domain-delete-teach-collab:${domainId}:${containerId.toHexString()}`,
                        );
                    }
                }
                await coll.deleteMany({ domainId });
            },
        ]);
    });

    ctx.on('handler/create/http', async (h) => {
        const actor = h.user as (typeof h.user & { _hasTeachCollaboration?: boolean }) | undefined;
        if (!actor) return;
        actor._hasTeachCollaboration = false;
        const method = typeof h.request?.method === 'string' ? h.request.method.toLowerCase() : '';
        if (method !== 'get' || h.request?.json === true) return;
        if (shouldSkipPreload(h.request?.path)) return;
        const uid = normalizePositiveUid(actor._id);
        const domainId = h.domain?._id;
        if (!uid || typeof domainId !== 'string' || !domainId) return;
        try {
            actor._hasTeachCollaboration = await hasAnyActiveCollaboration(domainId, uid);
        } catch (error) {
            logger.error('Failed to preload teach collaboration flag domain=%s uid=%d error=%o', domainId, uid, error);
            actor._hasTeachCollaboration = false;
        }
    });
}

export default teachCollaboratorModel;
