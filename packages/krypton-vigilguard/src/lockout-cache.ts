/**
 * In-process LRU for ordinary-browser lockout decisions.
 *
 * Public callers only need `invalidateLockoutCache` and
 * `getLockoutCacheGeneration`. Production uses this Map LRU (max 5000,
 * 120s TTL applied by the decision writer). Generation advances on every
 * invalidate so an in-flight miss cannot write a pre-mutation decision.
 */
export const LOCKOUT_CACHE_TTL_MS = 120 * 1000;
const CACHE_MAX = 5000;
const KEY_INVALIDATED_MAX = 10_000;
const DOMAIN_FLUSH_MAX = 2000;

export interface LockoutCacheDecision {
    contestId: string;
    blockEnd: number;
    title: string;
}

export interface LockoutCacheEntry {
    /** wall-clock cache expiry */
    expiresAt: number;
    /**
     * The lockout decision at cache time:
     *   - `null` ⇒ not locked
     *   - `{ contestId, blockEnd, title }` ⇒ locked; the picked contest
     *     is the one whose window the user is hitting (the one with the
     *     soonest `blockEnd` — that's the most relevant "ETA" for the
     *     notice page).
     */
    decision: LockoutCacheDecision | null;
}

const lockoutCache = new Map<string, LockoutCacheEntry>();
let lockoutCacheGeneration = 0;
let globalFlushGen = 0;
const domainFlushGen = new Map<string, number>();
const keyInvalidatedGen = new Map<string, number>();

function cacheKey(domainId: string, uid: number): string {
    return `${domainId}:${uid}`;
}

function recordGeneration(map: Map<string, number>, mapKey: string, gen: number, maxSize: number): void {
    // Re-insert so Map iteration order stays ascending by generation.
    map.delete(mapKey);
    if (map.size >= maxSize) {
        const toEvict = Math.max(1, Math.floor(maxSize * 0.2));
        let i = 0;
        let maxEvictedGen = 0;
        for (const [k, g] of map) {
            if (g > maxEvictedGen) maxEvictedGen = g;
            map.delete(k);
            if (++i >= toEvict) break;
        }
        // Preserve monotonicity for any ancient in-flight computation whose
        // key generation was evicted from the bounded table.
        if (maxEvictedGen > globalFlushGen) globalFlushGen = maxEvictedGen;
    }
    map.set(mapKey, gen);
}

function cacheSet(key: string, computed: LockoutCacheEntry): void {
    if (lockoutCache.size >= CACHE_MAX) {
        // Evict ~20% oldest entries. Cheap heuristic; we keep ordering by
        // insertion via Map's iteration order.
        const toEvict = Math.floor(CACHE_MAX * 0.2);
        let i = 0;
        for (const k of lockoutCache.keys()) {
            lockoutCache.delete(k);
            if (++i >= toEvict) break;
        }
    }
    lockoutCache.set(key, computed);
}

export function getLockoutCacheGeneration(): number {
    return lockoutCacheGeneration;
}

/**
 * Bust the lockout cache. Call this from contest save / scope edit
 * mutation paths so the next request sees the new state.
 *
 * If `domainId` and `uid` are both given, only that entry is dropped.
 * If only `domainId` is given, all entries in that domain are dropped.
 * No args ⇒ flush everything (e.g., system-wide policy change).
 */
export function invalidateLockoutCache(domainId?: string, uid?: number): void {
    // Advance before deleting entries so an in-flight cache miss cannot
    // repopulate a decision computed from state that predates this mutation.
    lockoutCacheGeneration += 1;
    if (domainId && uid) {
        const key = cacheKey(domainId, uid);
        recordGeneration(keyInvalidatedGen, key, lockoutCacheGeneration, KEY_INVALIDATED_MAX);
        lockoutCache.delete(key);
        return;
    }
    if (domainId) {
        recordGeneration(domainFlushGen, domainId, lockoutCacheGeneration, DOMAIN_FLUSH_MAX);
        const prefix = `${domainId}:`;
        for (const k of lockoutCache.keys()) {
            if (k.startsWith(prefix)) lockoutCache.delete(k);
        }
        for (const k of keyInvalidatedGen.keys()) {
            if (k.startsWith(prefix)) keyInvalidatedGen.delete(k);
        }
        return;
    }
    globalFlushGen = lockoutCacheGeneration;
    domainFlushGen.clear();
    keyInvalidatedGen.clear();
    lockoutCache.clear();
}

/**
 * Strictly invalidate a single student's ordinary-browser lockout cache entry
 * (e.g. after personal deadline extension, reduction, reopen, undo hand-in,
 * or client finish/reset) and return the new generation counter.
 */
export function invalidateStudentLockoutCache(domainId: string, uid: number): number {
    if (typeof domainId !== 'string' || !domainId.trim()) {
        throw new TypeError('invalidateStudentLockoutCache requires a non-empty domainId.');
    }
    if (!Number.isSafeInteger(uid) || uid <= 0) {
        throw new TypeError('invalidateStudentLockoutCache requires a positive integer uid.');
    }
    invalidateLockoutCache(domainId, uid);
    return lockoutCacheGeneration;
}

export function readLockoutCache(domainId: string, uid: number): LockoutCacheEntry | null {
    const key = cacheKey(domainId, uid);
    const e = lockoutCache.get(key);
    if (!e) return null;
    if (e.expiresAt <= Date.now()) {
        lockoutCache.delete(key);
        return null;
    }
    return e;
}

export function commitLockoutCache(
    domainId: string,
    uid: number,
    entry: LockoutCacheEntry,
    expectedGeneration: number,
): boolean {
    const key = cacheKey(domainId, uid);
    const minRequiredGen = Math.max(
        globalFlushGen,
        domainFlushGen.get(domainId) ?? 0,
        keyInvalidatedGen.get(key) ?? 0,
    );
    if (expectedGeneration < minRequiredGen) return false;
    if (entry.expiresAt <= Date.now()) return false;
    cacheSet(key, entry);
    return true;
}
