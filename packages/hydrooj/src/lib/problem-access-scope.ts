import type { Filter } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';
import type { ProblemDoc } from '../model/problem';

/**
 * Pure request-local ACL surface needed to construct problem-bank and container
 * selection Mongo filters without booting the database or Hydro model loader.
 */
export interface ProblemAccessScopeUser {
    _id: number;
    hasPerm: (...perm: bigint[]) => boolean;
    hasPriv: (...priv: number[]) => boolean;
    _problemAclLoaded?: boolean;
    _pidNamespaceAclLoaded?: boolean;
    _problemAclDomainId?: string;
    _pidNamespaceAclDomainId?: string;
    _ownsLegacyProblems?: boolean;
    _authoredPids?: Set<number>;
    _maintainedPids?: Set<number>;
    _dataContributionPids?: Set<number>;
    _tagContributionPids?: Set<number>;
    _shareGrantPids?: Set<number>;
    _aclFencedPids?: Set<number>;
    _pidNamespaceManagerIds?: Set<string>;
    _pidNamespaceEditAllIds?: Set<string>;
}

export const DENY_ALL_PROBLEMS: Filter<ProblemDoc> = { docId: { $in: [] } };

function sorted(values?: Set<number>): number[] {
    return Array.from(values || []).sort((a, b) => a - b);
}

/** Site-wide problem-bank administrator capability. Role names are irrelevant. */
export function isProblemBankAdmin(user: ProblemAccessScopeUser): boolean {
    return user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
}

/** Whether this request may enumerate the problem bank. */
export function canBrowseProblemBank(user: ProblemAccessScopeUser): boolean {
    if (user._problemAclLoaded !== true || user._pidNamespaceAclLoaded !== true || user._problemAclDomainId !== user._pidNamespaceAclDomainId) {
        return false;
    }
    return (
        isProblemBankAdmin(user) ||
        user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) ||
        user.hasPerm(PERM.PERM_CREATE_PROBLEM) ||
        user.hasPerm(PERM.PERM_CREATE_PROGRAMMING_DRAFT) ||
        user._ownsLegacyProblems === true ||
        (user._authoredPids?.size || 0) > 0 ||
        (user._maintainedPids?.size || 0) > 0 ||
        (user._dataContributionPids?.size || 0) > 0 ||
        (user._tagContributionPids?.size || 0) > 0 ||
        (user._pidNamespaceManagerIds?.size || 0) > 0 ||
        (user._pidNamespaceEditAllIds?.size || 0) > 0
    );
}

/**
 * Mongo filter for every problem-bank list, count, exact-id lookup and search.
 * The caller supplies the domain to ProblemModel.getMulti/count; permits are
 * likewise preloaded for that current domain.
 */
export function buildProblemBankScopeFor(
    user: ProblemAccessScopeUser,
    includeContributions: boolean,
    includeSchoolBank: boolean,
): Filter<ProblemDoc> {
    const fenced = sorted(user._aclFencedPids);
    if (user._problemAclLoaded !== true) return { ...DENY_ALL_PROBLEMS };
    const liveLockExclusion: Filter<ProblemDoc> = {
        'aclMutationLocks.uid': { $ne: user._id },
    } as Filter<ProblemDoc>;
    if (isProblemBankAdmin(user)) {
        return fenced.length ? { $and: [{ docId: { $nin: fenced } }, liveLockExclusion] } : liveLockExclusion;
    }
    if (!canBrowseProblemBank(user)) return { ...DENY_ALL_PROBLEMS };

    const maintained = sorted(new Set(sorted(user._maintainedPids).filter((pid) => !user._aclFencedPids?.has(pid))));
    const authored = sorted(new Set(sorted(user._authoredPids).filter((pid) => !user._aclFencedPids?.has(pid))));
    const contributed = includeContributions
        ? sorted(
              new Set([...sorted(user._dataContributionPids), ...sorted(user._tagContributionPids)].filter((pid) => !user._aclFencedPids?.has(pid))),
          )
        : [];
    const managerNamespaceIds = Array.from(user._pidNamespaceManagerIds || []).sort();
    const editAllNamespaceIds = Array.from(user._pidNamespaceEditAllIds || []).sort();
    const authorScopes: Filter<ProblemDoc>[] = [];
    if (user.hasPerm(PERM.PERM_CREATE_PROBLEM) || user._ownsLegacyProblems === true) {
        authorScopes.push({ $and: [{ owner: user._id }, { authoringMode: { $ne: 'managed' } }] });
    }
    if (maintained.length) {
        const maintainedScope: Filter<ProblemDoc>[] = [{ docId: { $in: maintained } }, { maintainer: user._id }];
        // A managed maintainer may enter the bank without the broad create
        // permission. That role must not accidentally make legacy problems
        // enumerable to a user who could only reach them by direct URL before.
        if (!user.hasPerm(PERM.PERM_CREATE_PROBLEM)) maintainedScope.push({ authoringMode: 'managed' });
        authorScopes.push({ $and: maintainedScope });
    }
    if (authored.length) {
        authorScopes.push({ $and: [{ docId: { $in: authored } }, { authoringMode: 'managed' }] });
    }
    if (contributed.length) authorScopes.push({ docId: { $in: contributed } });
    if (editAllNamespaceIds.length) authorScopes.push({ pidNamespaceId: { $in: editAllNamespaceIds } });
    if (managerNamespaceIds.length) {
        authorScopes.push({
            pidNamespaceId: { $in: managerNamespaceIds },
            authoringMode: 'managed',
            hidden: true,
            archivedAt: { $exists: false },
            'managedAuthoring.metadataStatus': { $in: ['draft', 'confirmed'] },
        });
    }
    // PERM_CREATE_PROBLEM already makes canBrowseProblemBank true. The container
    // picker widens only for the explicit bank-browse permission, so a creator
    // without that permission keeps the previous own-problem scope.
    if (includeSchoolBank && user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) && user.hasPerm(PERM.PERM_CREATE_PROBLEM)) {
        authorScopes.push({ hidden: { $ne: true } });
        authorScopes.push({ 'schoolBank.sharedAt': { $exists: true } } as Filter<ProblemDoc>);
        const shareGranted = sorted(new Set(sorted(user._shareGrantPids).filter((pid) => !user._aclFencedPids?.has(pid))));
        if (shareGranted.length) {
            authorScopes.push({ docId: { $in: shareGranted }, authoringMode: { $ne: 'managed' } });
        }
    }
    if (!authorScopes.length) {
        if (!user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK)) return { ...DENY_ALL_PROBLEMS };
        const publicCatalog: Filter<ProblemDoc> = { hidden: { $ne: true } };
        return fenced.length
            ? { $and: [publicCatalog, { docId: { $nin: fenced } }, liveLockExclusion] }
            : { $and: [publicCatalog, liveLockExclusion] };
    }
    const authorScope: Filter<ProblemDoc> = authorScopes.length === 1 ? authorScopes[0] : { $or: authorScopes };
    return fenced.length ? { $and: [authorScope, { docId: { $nin: fenced } }, liveLockExclusion] } : { $and: [authorScope, liveLockExclusion] };
}

export function buildProblemBankScope(user: ProblemAccessScopeUser): Filter<ProblemDoc> {
    return buildProblemBankScopeFor(user, true, false);
}

/**
 * Scope for adding new references to contests, training, courses or tasks.
 * Contribution ranges make a problem visible in the bank but never grant the
 * separate authority to place it in another container. Callers with both
 * bank-browse and create permission also select public problems and shared
 * hidden problems. Administrators and browse-only viewers stay unchanged.
 */
export function buildProblemContainerSelectionScope(user: ProblemAccessScopeUser): Filter<ProblemDoc> {
    return buildProblemBankScopeFor(user, false, true);
}
