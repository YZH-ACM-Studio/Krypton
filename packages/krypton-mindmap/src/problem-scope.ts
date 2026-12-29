import { Logger } from '@hydrooj/utils';
import { db, localizedErrorText, ObjectId, PERM, ProblemModel } from 'hydrooj';
import type { Filter } from 'mongodb';
import { isSystemAdmin } from './access';
import { MindmapRequestError } from './error';
import type { MindmapActor, MindmapVirtualAccountSummary, MindmapVirtualAccountView } from './types';

const logger = new Logger('krypton-mindmap.problem-scope');

export const HYDRO_PROBLEM_DOCTYPE = 10;
export const HYDRO_TRAINING_DOCTYPE = 40;
export const documentColl = db.collection<any>('document');

export const DENY_ALL_PROBLEMS: Filter<any> = { docId: { $in: [] } };

export interface VirtualAccountServiceClient {
    requireAssignableVirtualAccount(uid: unknown, field?: string): Promise<MindmapVirtualAccountView>;
    getVirtualAccountByUid(uid: unknown): Promise<MindmapVirtualAccountView | null>;
    getVirtualAccountsByUids(
        uids: ReadonlyArray<number | string | null | undefined>,
    ): Promise<Map<number, MindmapVirtualAccountView>>;
    listVirtualAccounts(options?: { includeInactive?: boolean }): Promise<MindmapVirtualAccountView[]>;
    parseVirtualAccountUid?(raw: unknown, field?: string): number | null;
    toVirtualAccountSummary?(view: MindmapVirtualAccountView): MindmapVirtualAccountSummary;
}

export function virtualAccountClient(): Partial<VirtualAccountServiceClient> | undefined {
    return (global as any).Hydro?.model?.virtualAccount as Partial<VirtualAccountServiceClient> | undefined;
}

export function toVirtualAccountSummary(view: MindmapVirtualAccountView): MindmapVirtualAccountSummary {
    return {
        uid: view.uid,
        uname: view.uname,
        bio: view.bio || '',
        active: view.active === true,
    };
}

export async function requireAssignableVirtualAccountUid(uid: number, field = 'ownerUid'): Promise<MindmapVirtualAccountView> {
    const client = virtualAccountClient();
    if (typeof client?.requireAssignableVirtualAccount !== 'function') {
        throw new TypeError('virtualAccount service is unavailable');
    }
    return await client.requireAssignableVirtualAccount(uid, field);
}

export async function resolveVirtualAccountsByUids(uids: ReadonlyArray<number>): Promise<Map<number, MindmapVirtualAccountSummary>> {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    if (!unique.length) return new Map();
    const client = virtualAccountClient();
    if (typeof client?.getVirtualAccountsByUids !== 'function') {
        throw new TypeError('virtualAccount service is unavailable');
    }
    const resolved = await client.getVirtualAccountsByUids(unique);
    const out = new Map<number, MindmapVirtualAccountSummary>();
    for (const [uid, view] of resolved.entries()) {
        out.set(uid, toVirtualAccountSummary(view));
    }
    return out;
}

export async function listCatalogVirtualAccounts(options: { includeInactive?: boolean } = {}): Promise<MindmapVirtualAccountSummary[]> {
    const client = virtualAccountClient();
    if (typeof client?.listVirtualAccounts !== 'function') return [];
    const list = await client.listVirtualAccounts(options);
    return list.map(toVirtualAccountSummary);
}

export function parseOptionalVirtualOwnerUid(raw: unknown, field = 'ownerUid'): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'number') {
        if (!Number.isSafeInteger(raw) || raw < 1) {
            throw new MindmapRequestError(localizedErrorText`${field} 必须是正整数`);
        }
        return raw;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (!/^[1-9]\d*$/.test(trimmed)) {
            throw new MindmapRequestError(localizedErrorText`${field} 必须是正整数`);
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
            throw new MindmapRequestError(localizedErrorText`${field} 必须是正整数`);
        }
        return parsed;
    }
    throw new MindmapRequestError(localizedErrorText`${field} 必须是正整数`);
}

let cachedScopeBuilder: ((user: any) => Filter<any>) | null | undefined;

function loadHydroContainerSelectionScopeBuilder(): ((user: any) => Filter<any>) | null {
    if (cachedScopeBuilder !== undefined) return cachedScopeBuilder;
    try {
        const scopeMod = require('hydrooj/src/lib/problem-access-scope') as {
            buildProblemContainerSelectionScope?: (user: any) => Filter<any>;
        };
        cachedScopeBuilder = typeof scopeMod?.buildProblemContainerSelectionScope === 'function'
            ? scopeMod.buildProblemContainerSelectionScope
            : null;
    } catch {
        cachedScopeBuilder = null;
    }
    return cachedScopeBuilder;
}

function sortedNumbers(values?: Set<number>): number[] {
    return Array.from(values || []).sort((left, right) => left - right);
}

/**
 * Fallback pure implementation mirroring packages/hydrooj/src/lib/problem-access-scope.ts
 * used only when running isolated unit tests without loading hydrooj internals.
 */
function fallbackContainerSelectionScope(user: MindmapActor): Filter<any> {
    if (user._problemAclLoaded !== true) return { ...DENY_ALL_PROBLEMS };
    const fenced = sortedNumbers(user._aclFencedPids);
    const liveLockExclusion: Filter<any> = { 'aclMutationLocks.uid': { $ne: user._id } };
    if (isSystemAdmin(user)) {
        return fenced.length ? { $and: [{ docId: { $nin: fenced } }, liveLockExclusion] } : liveLockExclusion;
    }
    const hasPerm = (perm: bigint) => typeof user.hasPerm === 'function' && user.hasPerm(perm) === true;
    const canBrowse =
        user._pidNamespaceAclLoaded === true &&
        user._problemAclDomainId === user._pidNamespaceAclDomainId &&
        (hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) ||
            hasPerm(PERM.PERM_CREATE_PROBLEM) ||
            hasPerm(PERM.PERM_CREATE_PROGRAMMING_DRAFT) ||
            user._ownsLegacyProblems === true ||
            (user._authoredPids?.size || 0) > 0 ||
            (user._maintainedPids?.size || 0) > 0 ||
            (user._dataContributionPids?.size || 0) > 0 ||
            (user._tagContributionPids?.size || 0) > 0 ||
            (user._pidNamespaceManagerIds?.size || 0) > 0 ||
            (user._pidNamespaceEditAllIds?.size || 0) > 0);
    if (!canBrowse) return { ...DENY_ALL_PROBLEMS };

    const maintained = sortedNumbers(new Set(sortedNumbers(user._maintainedPids).filter((pid) => !user._aclFencedPids?.has(pid))));
    const authored = sortedNumbers(new Set(sortedNumbers(user._authoredPids).filter((pid) => !user._aclFencedPids?.has(pid))));
    const managerNamespaceIds = Array.from(user._pidNamespaceManagerIds || []).sort();
    const editAllNamespaceIds = Array.from(user._pidNamespaceEditAllIds || []).sort();
    const scopes: Filter<any>[] = [];
    if (hasPerm(PERM.PERM_CREATE_PROBLEM) || user._ownsLegacyProblems === true) {
        scopes.push({ $and: [{ owner: user._id }, { authoringMode: { $ne: 'managed' } }] });
    }
    if (maintained.length) {
        const maintainedScope: Filter<any>[] = [{ docId: { $in: maintained } }, { maintainer: user._id }];
        if (!hasPerm(PERM.PERM_CREATE_PROBLEM)) maintainedScope.push({ authoringMode: 'managed' });
        scopes.push({ $and: maintainedScope });
    }
    if (authored.length) scopes.push({ $and: [{ docId: { $in: authored } }, { authoringMode: 'managed' }] });
    if (editAllNamespaceIds.length) scopes.push({ pidNamespaceId: { $in: editAllNamespaceIds } });
    if (managerNamespaceIds.length) {
        scopes.push({
            pidNamespaceId: { $in: managerNamespaceIds },
            authoringMode: 'managed',
            hidden: true,
            archivedAt: { $exists: false },
            'managedAuthoring.metadataStatus': { $in: ['draft', 'confirmed'] },
        });
    }
    if (hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) && hasPerm(PERM.PERM_CREATE_PROBLEM)) {
        scopes.push({ hidden: { $ne: true } });
        scopes.push({ 'schoolBank.sharedAt': { $exists: true } });
        const shareGranted = sortedNumbers(new Set(sortedNumbers(user._shareGrantPids).filter((pid) => !user._aclFencedPids?.has(pid))));
        if (shareGranted.length) {
            scopes.push({ docId: { $in: shareGranted }, authoringMode: { $ne: 'managed' } });
        }
    }
    if (!scopes.length) {
        if (!hasPerm(PERM.PERM_VIEW_PROBLEM_BANK)) return { ...DENY_ALL_PROBLEMS };
        const publicCatalog: Filter<any> = { hidden: { $ne: true } };
        return fenced.length ? { $and: [publicCatalog, { docId: { $nin: fenced } }, liveLockExclusion] } : { $and: [publicCatalog, liveLockExclusion] };
    }
    const merged: Filter<any> = scopes.length === 1 ? scopes[0] : { $or: scopes };
    return fenced.length ? { $and: [merged, { docId: { $nin: fenced } }, liveLockExclusion] } : { $and: [merged, liveLockExclusion] };
}

/**
 * Resolve the caller's container problem selection Mongo filter (fail closed).
 * Uses ProblemModel.assertProblemAclDomain and Hydro's buildProblemContainerSelectionScope.
 */
export function resolveContainerSelectionScope(actor: MindmapActor | null | undefined, domainId: string): Filter<any> {
    if (!actor || typeof actor._id !== 'number' || !Number.isSafeInteger(actor._id) || actor._id < 1) {
        return { ...DENY_ALL_PROBLEMS };
    }
    try {
        if (typeof (ProblemModel as any)?.assertProblemAclDomain === 'function') {
            (ProblemModel as any).assertProblemAclDomain(actor, domainId);
        }
    } catch (error) {
        logger.warn(
            'Mindmap problem ACL domain check failed domain=%s actor=%d error=%s',
            domainId,
            actor._id,
            error instanceof Error ? error.message : String(error),
        );
        return { ...DENY_ALL_PROBLEMS };
    }
    if (typeof (ProblemModel as any)?.buildProblemContainerSelectionScope === 'function') {
        return (ProblemModel as any).buildProblemContainerSelectionScope(actor);
    }
    const hydroBuilder = loadHydroContainerSelectionScopeBuilder();
    if (hydroBuilder && actor._problemAclLoaded === true) {
        return hydroBuilder(actor);
    }
    return fallbackContainerSelectionScope(actor);
}

/** Query which docIds from `docIds` the caller is allowed to select (unarchived, in domainId). */
export async function findSelectableProblemDocIds(
    domainId: string,
    actor: MindmapActor,
    docIds: readonly number[],
): Promise<Set<number>> {
    if (!docIds.length) return new Set();
    const scope = resolveContainerSelectionScope(actor, domainId);
    const docs = await documentColl
        .find({
            $and: [
                {
                    domainId,
                    docType: HYDRO_PROBLEM_DOCTYPE,
                    docId: { $in: [...new Set(docIds)] },
                    archivedAt: { $exists: false },
                },
                scope,
            ],
        })
        .project({ docId: 1 })
        .toArray();
    return new Set<number>(docs.map((doc: { docId: number }) => doc.docId));
}

/** Check whether `actor` can view a problem document for read-only views (public/student/course). */
export function canActorViewProblemDoc(actor: MindmapActor | null | undefined, pdoc: any, domainId: string): boolean {
    if (!pdoc || pdoc.archivedAt != null) return false;
    if (!actor) return false;
    if (actor._aclFencedPids?.has(pdoc.docId) === true) return false;
    const hasPerm = (perm: bigint) => typeof actor.hasPerm === 'function' && actor.hasPerm(perm) === true;
    if (!isSystemAdmin(actor) && !hasPerm(PERM.PERM_VIEW_PROBLEM)) return false;
    if (typeof (ProblemModel as any)?.canViewBy === 'function') {
        try {
            if (typeof (ProblemModel as any)?.assertProblemAclDomain === 'function') {
                (ProblemModel as any).assertProblemAclDomain(actor, domainId);
            }
            return (ProblemModel as any).canViewBy(pdoc, actor) === true;
        } catch {
            return false;
        }
    }
    if (pdoc.hidden !== true) return true;
    if (typeof actor._id !== 'number' || !Number.isSafeInteger(actor._id) || actor._id < 1) return false;
    if (isSystemAdmin(actor)) return true;
    if (pdoc.schoolBank?.sharedAt != null && hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) && hasPerm(PERM.PERM_CREATE_PROBLEM)) {
        return true;
    }
    if (pdoc.authoringMode !== 'managed' && pdoc.owner === actor._id) return true;
    if (actor._shareGrantPids?.has(pdoc.docId)) return true;
    return false;
}

/** Check if `actor` manages any same-domain course bound to `mapId`. */
export async function isTeacherMapBoundToManagedCourse(
    domainId: string,
    mapId: ObjectId,
    actor: MindmapActor | null | undefined,
): Promise<boolean> {
    if (!actor || typeof actor._id !== 'number' || !Number.isSafeInteger(actor._id) || actor._id < 1) return false;
    const isCourseAdmin = isSystemAdmin(actor) || (typeof actor.hasPerm === 'function' && actor.hasPerm(PERM.PERM_EDIT_COURSE) === true);
    const filter: Record<string, unknown> = {
        domainId,
        docType: HYDRO_TRAINING_DOCTYPE,
        kind: 'course',
        mindmapId: mapId,
        ...(isCourseAdmin ? {} : { $or: [{ owner: actor._id }, { maintainer: actor._id }] }),
    };
    const found = await documentColl.findOne(filter, { projection: { _id: 1 } });
    return Boolean(found);
}

/** List same-domain courses bound to a mindmap id. */
export async function listCoursesBoundToMindmap(
    domainId: string,
    mapIds: readonly ObjectId[],
): Promise<Array<{ docId: ObjectId; title: string; mindmapId: ObjectId; owner: number; maintainer: number[] }>> {
    if (!mapIds.length) return [];
    const rows = await documentColl
        .find({
            domainId,
            docType: HYDRO_TRAINING_DOCTYPE,
            kind: 'course',
            mindmapId: { $in: [...mapIds] },
        })
        .project({ docId: 1, title: 1, mindmapId: 1, owner: 1, maintainer: 1 })
        .toArray();
    return rows.map((row: any) => ({
        docId: row.docId,
        title: String(row.title || ''),
        mindmapId: row.mindmapId,
        owner: Number(row.owner || 0),
        maintainer: Array.isArray(row.maintainer) ? row.maintainer.map(Number) : [],
    }));
}

export async function recordOplog(entry: Record<string, unknown>): Promise<void> {
    const add = (global as any).Hydro?.model?.oplog?.add;
    if (typeof add === 'function') {
        await add(entry);
    }
}
