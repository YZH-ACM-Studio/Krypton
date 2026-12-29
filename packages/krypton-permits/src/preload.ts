import type { ProblemCapability } from '@hydrooj/common';

export interface LoadedProblemAcl {
    permitPids: Set<number>;
    authoredPids: Set<number>;
    maintainedPids: Set<number>;
    dataContributionPids: Set<number>;
    tagContributionPids: Set<number>;
    fencedPids: Set<number>;
    ownsLegacyProblems: boolean;
    problemCapabilitiesByPid?: Map<number, ReadonlySet<ProblemCapability>>;
    shareGrantPids?: Set<number>;
}

export interface LoadedPidNamespaceAcl {
    authorNamespaceIds: Set<string>;
    managerNamespaceIds: Set<string>;
    editAllNamespaceIds: Set<string>;
}

const SKIP_PRELOAD_EXACT_PATHS = new Set([
    '/api/announce/unread',
    '/api/collect/pending',
    '/home/messages',
    '/user/tfa',
    '/user/webauthn',
]);

const SKIP_PRELOAD_PREFIXES = ['/api/vigil/', '/paper/', '/api/scores/'];

const LOAD_MANAGED_CONTAINER_EXACT_PATHS = new Set([
    '/p',
    '/problem',
    '/problem-contributions',
    '/api/problem',
    '/api/mindmap',
    '/discuss',
    '/teach',
    '/permits',
]);

const LOAD_MANAGED_CONTAINER_PREFIXES = [
    '/p/',
    '/problem/',
    '/problem-contributions/',
    '/api/problem/',
    '/api/mindmap/',
    '/discuss/',
    '/teach/',
    '/teach-api/',
    '/permits/',
];

function stripDomainPrefix(path: string): string {
    const match = /^\/d\/[^/]+(\/.*)?$/.exec(path);
    return match ? match[1] || '/' : path;
}

/**
 * Explicit allowlist of zero-problem-dependency polling, Vigil callback,
 * standalone paper-exam, token-gated score API, and auth-probe routes
 * that may skip synchronous request-scoped problem ACL preloading.
 *
 * Problem-facing routes (`/api/problem`, `/api/mindmap/problems`, `/p/:pid`,
 * `/teach/*`, `/user/:uid`, etc.) and normal AppShell HTML pages (`/ranking`,
 * `/rankboard`, `/userbind`) are excluded because `ui-next` SSR reads
 * `ProblemModel.canBrowseProblemBank(user)` for the sidebar navigation link.
 */
export function shouldSkipProblemAclPreload(rawPath: string | undefined): boolean {
    if (!rawPath) return false;
    const path = stripDomainPrefix(rawPath.split('?')[0] || '');
    if (SKIP_PRELOAD_EXACT_PATHS.has(path)) return true;
    return SKIP_PRELOAD_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Opt-in gate for full-domain managed-container preloading.
 *
 * Only routes that directly read `user._managedContainerPids` via
 * `ProblemModel.canViewBy` (problem detail/bank, discussions, `/api/mindmap/*`,
 * teacher bank, permits) opt in to eager preloading. All other routes
 * (`/record`, `/contest`, `/announce`, `/ranking`, `/tasks`, `/collect`,
 * `/exam-mode`, `/mindmap`, `/admin/mindmap`, `/user/*`, `/`, etc.) either
 * never read `_managedContainerPids` or resolve individual problems lazily
 * through `getViewableAuthorized` / `getListViewableAuthorized`.
 */
export function shouldSkipManagedContainerPreload(rawPath: string | undefined): boolean {
    if (!rawPath) return false;
    const path = stripDomainPrefix(rawPath.split('?')[0] || '');
    if (!path) return false;
    if (LOAD_MANAGED_CONTAINER_EXACT_PATHS.has(path)) return false;
    if (LOAD_MANAGED_CONTAINER_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
    return true;
}

export function resetProblemAcl(user: any): void {
    user._permitPids = new Set<number>();
    user._authoredPids = new Set<number>();
    user._maintainedPids = new Set<number>();
    user._dataContributionPids = new Set<number>();
    user._tagContributionPids = new Set<number>();
    user._problemCapabilitiesByPid = new Map<number, ReadonlySet<ProblemCapability>>();
    user._aclFencedPids = new Set<number>();
    user._ownsLegacyProblems = false;
    user._shareGrantPids = new Set<number>();
    user._managedContainerPids = new Set<number>();
    user._managedContainerPidsLoaded = false;
    user._problemAclLoaded = false;
    user._problemAclDomainId = undefined;
    user._pidNamespaceAuthorIds = new Set<string>();
    user._pidNamespaceManagerIds = new Set<string>();
    user._pidNamespaceEditAllIds = new Set<string>();
    user._pidNamespaceAclLoaded = false;
    user._pidNamespaceAclDomainId = undefined;
}

/** Atomically replaces request-scoped ACL state; errors leave a deny state. */
export async function preloadProblemAcl(
    user: any,
    domainId: string | undefined,
    loadProblemAcl: (domainId: string, uid: number) => Promise<LoadedProblemAcl>,
    loadPidNamespaceAcl: (domainId: string, uid: number) => Promise<LoadedPidNamespaceAcl>,
    onError: (error: unknown) => void,
    loadManagedContainerPids: (domainId: string, uid: number) => Promise<Set<number>>,
    options: {
        includeManagedContainers?: boolean;
        loadShareGrantPids?: (domainId: string, uid: number) => Promise<Set<number>>;
    } = {},
): Promise<void> {
    const includeManagedContainers = options.includeManagedContainers !== false;
    resetProblemAcl(user);
    const uid = user?._id;
    if (!uid || uid <= 0) {
        user._managedContainerPidsLoaded = true;
        user._problemAclDomainId = domainId;
        user._problemAclLoaded = true;
        user._pidNamespaceAclDomainId = domainId;
        user._pidNamespaceAclLoaded = true;
        return;
    }
    if (!domainId) {
        onError(new Error(`ACL preload refused: missing domain uid=${uid}`));
        return;
    }
    try {
        const [loaded, namespaceAcl, managedContainerPids, explicitShareGrantPids] = await Promise.all([
            loadProblemAcl(domainId, uid),
            loadPidNamespaceAcl(domainId, uid),
            includeManagedContainers ? loadManagedContainerPids(domainId, uid) : Promise.resolve(new Set<number>()),
            options.loadShareGrantPids ? options.loadShareGrantPids(domainId, uid) : Promise.resolve(undefined),
        ]);
        if (
            !(loaded?.permitPids instanceof Set) ||
            !(loaded?.authoredPids instanceof Set) ||
            !(loaded?.maintainedPids instanceof Set) ||
            !(loaded?.dataContributionPids instanceof Set) ||
            !(loaded?.tagContributionPids instanceof Set) ||
            !(loaded?.fencedPids instanceof Set) ||
            typeof loaded?.ownsLegacyProblems !== 'boolean' ||
            (loaded?.problemCapabilitiesByPid !== undefined && !(loaded.problemCapabilitiesByPid instanceof Map)) ||
            (loaded?.shareGrantPids !== undefined && !(loaded.shareGrantPids instanceof Set))
        ) {
            throw new TypeError('ACL preload returned an invalid snapshot');
        }
        if (
            !(namespaceAcl?.authorNamespaceIds instanceof Set) ||
            !(namespaceAcl?.managerNamespaceIds instanceof Set) ||
            !(namespaceAcl?.editAllNamespaceIds instanceof Set)
        ) {
            throw new TypeError('PID namespace ACL preload returned an invalid snapshot');
        }
        if (!(managedContainerPids instanceof Set)) {
            throw new TypeError('managed container ACL preload returned an invalid snapshot');
        }
        const shareGrantPids = options.loadShareGrantPids ? explicitShareGrantPids : (loaded.shareGrantPids ?? new Set<number>());
        if (!(shareGrantPids instanceof Set)) {
            throw new TypeError('share grant ACL preload returned an invalid snapshot');
        }
        user._permitPids = loaded.permitPids;
        user._authoredPids = loaded.authoredPids;
        user._maintainedPids = loaded.maintainedPids;
        user._dataContributionPids = loaded.dataContributionPids;
        user._tagContributionPids = loaded.tagContributionPids;
        user._problemCapabilitiesByPid = loaded.problemCapabilitiesByPid ?? new Map<number, ReadonlySet<ProblemCapability>>();
        user._aclFencedPids = loaded.fencedPids;
        user._ownsLegacyProblems = loaded.ownsLegacyProblems;
        user._shareGrantPids = shareGrantPids;
        user._managedContainerPids = managedContainerPids;
        user._managedContainerPidsLoaded = includeManagedContainers;
        user._problemAclDomainId = domainId;
        user._problemAclLoaded = true;
        user._pidNamespaceAuthorIds = namespaceAcl.authorNamespaceIds;
        user._pidNamespaceManagerIds = namespaceAcl.managerNamespaceIds;
        user._pidNamespaceEditAllIds = namespaceAcl.editAllNamespaceIds;
        user._pidNamespaceAclDomainId = domainId;
        user._pidNamespaceAclLoaded = true;
    } catch (error) {
        onError(error);
    }
}
