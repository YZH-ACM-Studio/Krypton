import { Logger } from '@hydrooj/utils';
import { type Collection, ObjectId } from 'mongodb';
import type { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';
import * as document from './document';
import type { ProblemDoc } from './problem';
import type { TeachCollaboratorDocType } from './teach-collaborator';

const logger = new Logger('problem-share-grant');

export interface ProblemShareGrantDoc {
    _id: ObjectId;
    domainId: string;
    pid: number;
    granteeUid: number;
    ownerUid: number;
    active: boolean;
    sourceShareCodeId: ObjectId;
    sourceSetDocType: TeachCollaboratorDocType;
    sourceSetId: ObjectId;
    grantedBy: number;
    grantedAt: Date;
}

export interface GrantProblemsFromShareCodeInput {
    domainId: string;
    pids: readonly number[];
    granteeUid: number;
    expectedOwnerUid: number;
    sourceShareCodeId: ObjectId;
    sourceSetDocType: TeachCollaboratorDocType;
    sourceSetId: ObjectId;
    grantedBy: number;
    now?: Date;
}

export interface GrantProblemsFromShareCodeResult {
    grantedPids: number[];
    skippedPids: number[];
}

let overrideColl: Collection<ProblemShareGrantDoc> | null = null;
let boundDb: { collection(name: 'problem.shareGrants'): Collection<ProblemShareGrantDoc> } | null = null;

export function setProblemShareGrantCollectionForTest(coll: Collection<ProblemShareGrantDoc> | null): void {
    overrideColl = coll;
}

export function isCollectionAvailable(): boolean {
    return overrideColl !== null || boundDb !== null;
}

function getRuntimeDb(): { collection(name: 'problem.shareGrants'): Collection<ProblemShareGrantDoc> } | null {
    if (boundDb) return boundDb;
    const globalApp = (globalThis as {
        app?: {
            get?: (name: string) => { collection?: (collName: 'problem.shareGrants') => Collection<ProblemShareGrantDoc> } | undefined;
        };
    }).app;
    const dbService = globalApp?.get?.('db');
    if (dbService && typeof dbService.collection === 'function') {
        return dbService as { collection(name: 'problem.shareGrants'): Collection<ProblemShareGrantDoc> };
    }
    return null;
}

export function requireColl(): Collection<ProblemShareGrantDoc> {
    if (overrideColl) return overrideColl;
    const dbService = getRuntimeDb();
    if (!dbService) {
        throw new Error('problem.shareGrants collection is unavailable because db service is not booted');
    }
    return dbService.collection('problem.shareGrants');
}

function getOptionalColl(): Collection<ProblemShareGrantDoc> | null {
    if (overrideColl) return overrideColl;
    const dbService = getRuntimeDb();
    if (!dbService) return null;
    try {
        const coll = dbService.collection('problem.shareGrants');
        if (!coll || typeof coll.find !== 'function' || typeof coll.findOne !== 'function') {
            return null;
        }
        return coll;
    } catch (error) {
        if (error instanceof ReferenceError) return null;
        throw error;
    }
}

export async function ensureIndexes(): Promise<void> {
    const coll = requireColl();
    await Promise.all([
        coll.createIndex(
            { domainId: 1, pid: 1, granteeUid: 1 },
            { unique: true, name: 'problem_share_grant_domain_pid_grantee_unique' },
        ),
        coll.createIndex(
            { domainId: 1, granteeUid: 1, active: 1 },
            { name: 'problem_share_grant_domain_grantee_active' },
        ),
        coll.createIndex(
            { domainId: 1, pid: 1, active: 1 },
            { name: 'problem_share_grant_domain_pid_active' },
        ),
    ]);
}

function normalizePositiveInt(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function uniquePositivePids(pids: readonly number[]): number[] {
    const seen = new Set<number>();
    const result: number[] = [];
    for (const raw of pids) {
        const pid = normalizePositiveInt(raw);
        if (!pid) throw new ValidationError('pids', null, localizedErrorText`题目编号无效。`);
        if (seen.has(pid)) continue;
        seen.add(pid);
        result.push(pid);
    }
    return result;
}

export function isEligibleForShareGrant(
    pdoc: Pick<ProblemDoc, 'domainId' | 'docId' | 'owner' | 'hidden' | 'authoringMode' | 'archivedAt'> | null | undefined,
    domainId: string,
    expectedOwnerUid: number,
    granteeUid: number,
): boolean {
    if (!pdoc || pdoc.domainId !== domainId) return false;
    if (!normalizePositiveInt(pdoc.docId)) return false;
    if (pdoc.hidden !== true) return false;
    if (pdoc.authoringMode === 'managed') return false;
    if (pdoc.archivedAt != null) return false;
    if (pdoc.owner !== expectedOwnerUid) return false;
    if (pdoc.owner === granteeUid) return false;
    return true;
}

/**
 * Loads all active share-granted problem docIds for a user in a domain.
 * Throws when database access fails so callers fail closed.
 */
export async function loadActiveGrantedPidsForUser(domainId: string, uid: number): Promise<Set<number>> {
    const normalizedUid = normalizePositiveInt(uid);
    if (!domainId || !normalizedUid) return new Set<number>();
    const coll = requireColl();
    const rows = await coll
        .find({ domainId, granteeUid: normalizedUid, active: true }, { projection: { pid: 1 } })
        .toArray();
    const pids = new Set<number>();
    for (const row of rows) {
        const pid = normalizePositiveInt(row.pid);
        if (pid) pids.add(pid);
    }
    return pids;
}

export async function listActiveForUser(domainId: string, granteeUid: number): Promise<ProblemShareGrantDoc[]> {
    const uid = normalizePositiveInt(granteeUid);
    if (!domainId || !uid) return [];
    const coll = getOptionalColl();
    if (!coll) return [];
    return coll.find({ domainId, granteeUid: uid, active: true }).toArray();
}

export async function listActiveForProblem(domainId: string, pid: number): Promise<ProblemShareGrantDoc[]> {
    const normalizedPid = normalizePositiveInt(pid);
    if (!domainId || !normalizedPid) return [];
    const coll = getOptionalColl();
    if (!coll) return [];
    return coll.find({ domainId, pid: normalizedPid, active: true }).toArray();
}

/**
 * Idempotently grants non-managed, non-archived hidden problems whose owner
 * still matches `expectedOwnerUid`. Never writes `ProblemDoc.schoolBank` or
 * `problem.permits`.
 */
export async function grantProblemsFromShareCode(
    input: GrantProblemsFromShareCodeInput,
): Promise<GrantProblemsFromShareCodeResult> {
    if (!input.domainId || typeof input.domainId !== 'string') {
        throw new ValidationError('domainId', null, localizedErrorText`域无效。`);
    }
    const granteeUid = normalizePositiveInt(input.granteeUid);
    const expectedOwnerUid = normalizePositiveInt(input.expectedOwnerUid);
    const grantedBy = normalizePositiveInt(input.grantedBy);
    if (!granteeUid || !expectedOwnerUid || !grantedBy) {
        throw new ValidationError('uid', null, localizedErrorText`用户参数无效。`);
    }
    const uniquePids = uniquePositivePids(input.pids);
    if (!uniquePids.length) {
        return { grantedPids: [], skippedPids: [] };
    }

    const docs = await document
        .getMulti(input.domainId, document.TYPE_PROBLEM, { docId: { $in: uniquePids } })
        .toArray();
    const byDocId = new Map<number, ProblemDoc>();
    for (const raw of docs) {
        const pid = normalizePositiveInt((raw as ProblemDoc | null | undefined)?.docId);
        if (pid) byDocId.set(pid, raw as ProblemDoc);
    }

    const coll = requireColl();
    const now = input.now ?? new Date();
    const grantedPids: number[] = [];
    const skippedPids: number[] = [];

    for (const pid of uniquePids) {
        const pdoc = byDocId.get(pid);
        if (!isEligibleForShareGrant(pdoc, input.domainId, expectedOwnerUid, granteeUid)) {
            skippedPids.push(pid);
            continue;
        }
        await coll.updateOne(
            { domainId: input.domainId, pid, granteeUid },
            {
                $set: {
                    ownerUid: pdoc!.owner,
                    active: true,
                    sourceShareCodeId: input.sourceShareCodeId,
                    sourceSetDocType: input.sourceSetDocType,
                    sourceSetId: input.sourceSetId,
                    grantedBy,
                    grantedAt: now,
                },
                $setOnInsert: {
                    _id: new ObjectId(),
                    domainId: input.domainId,
                    pid,
                    granteeUid,
                },
            },
            { upsert: true },
        );
        grantedPids.push(pid);
    }

    if (grantedPids.length) {
        logger.info(
            'Problem share grants written domain=%s grantee=%d codeId=%s granted=%d skipped=%d',
            input.domainId,
            granteeUid,
            input.sourceShareCodeId.toHexString(),
            grantedPids.length,
            skippedPids.length,
        );
    }
    return { grantedPids, skippedPids };
}

export async function deleteForProblem(domainId: string, pid: number): Promise<number> {
    const normalizedPid = normalizePositiveInt(pid);
    if (!domainId || !normalizedPid) return 0;
    const coll = getOptionalColl();
    if (!coll) return 0;
    const result = await coll.deleteMany({ domainId, pid: normalizedPid });
    return result.deletedCount ?? 0;
}

export async function deleteForDomain(domainId: string): Promise<number> {
    if (!domainId) return 0;
    const coll = requireColl();
    const result = await coll.deleteMany({ domainId });
    return result.deletedCount ?? 0;
}

const problemShareGrantModel = {
    setProblemShareGrantCollectionForTest,
    isCollectionAvailable,
    requireColl,
    ensureIndexes,
    isEligibleForShareGrant,
    loadActiveGrantedPidsForUser,
    listActiveForUser,
    listActiveForProblem,
    grantProblemsFromShareCode,
    deleteForProblem,
    deleteForDomain,
};

export async function apply(ctx: Context): Promise<void> {
    boundDb = ctx.db;
    await ensureIndexes();
    if (global.Hydro?.model) {
        global.Hydro.model.problemShareGrant = problemShareGrantModel;
    }

    ctx.on('problem/before-del', async (domainId, docId) => {
        await deleteForProblem(domainId, docId);
    });

    ctx.on('domain/delete', async (domainId: string) => {
        await settleDomainCleanupOperations(domainId, [
            async () => {
                await deleteForDomain(domainId);
            },
        ]);
    });
}

export default problemShareGrantModel;
