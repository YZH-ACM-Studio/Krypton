import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import {
    commitLockoutCache,
    getLockoutCacheGeneration,
    invalidateLockoutCache,
    readLockoutCache,
    type LockoutCacheEntry,
} from '../src/lockout-cache';

function liveEntry(decision: LockoutCacheEntry['decision'] = null): LockoutCacheEntry {
    return { decision, expiresAt: Date.now() + 60_000 };
}

function lockedEntry(contestId: string): LockoutCacheEntry {
    return liveEntry({ contestId, blockEnd: Date.now() + 60_000, title: contestId });
}

describe('lockout cache invalidate API', () => {
    beforeEach(() => {
        invalidateLockoutCache();
    });

    it('exports invalidate and generation from the plugin model without replacing the existing mount', () => {
        const pluginSource = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
        expect(pluginSource).to.include("import { getLockoutCacheGeneration, invalidateLockoutCache } from './src/lockout-cache';");
        expect(pluginSource).to.include('getLockoutCacheGeneration,');
        expect(pluginSource).to.match(/export const vigilGuardModel = \{[\s\S]*invalidateLockoutCache,/);
        expect(pluginSource).to.include('(global as any).Hydro.model.vigilguard = vigilGuardModel');
        expect(pluginSource).to.not.include('contest/team-role-change');
        expect(pluginSource).to.not.include('postAttend');
    });

    it('advances generation on every invalidate, including an empty flush', () => {
        const generation = getLockoutCacheGeneration();
        invalidateLockoutCache();
        expect(getLockoutCacheGeneration()).to.equal(generation + 1);
        invalidateLockoutCache('system');
        expect(getLockoutCacheGeneration()).to.equal(generation + 2);
        invalidateLockoutCache('system', 1);
        expect(getLockoutCacheGeneration()).to.equal(generation + 3);
    });

    it('drops only the exact (domainId, uid) entry', () => {
        const generation = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 1, lockedEntry('a'), generation)).to.equal(true);
        expect(commitLockoutCache('system', 2, lockedEntry('b'), generation)).to.equal(true);
        expect(commitLockoutCache('other', 1, lockedEntry('c'), generation)).to.equal(true);

        invalidateLockoutCache('system', 1);
        expect(readLockoutCache('system', 1)).to.equal(null);
        expect(readLockoutCache('system', 2)?.decision).to.include({ contestId: 'b' });
        expect(readLockoutCache('other', 1)?.decision).to.include({ contestId: 'c' });
        expect(getLockoutCacheGeneration()).to.equal(generation + 1);
    });

    it('drops every entry in a domain and leaves other domains intact', () => {
        const generation = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 1, lockedEntry('a'), generation)).to.equal(true);
        expect(commitLockoutCache('system', 2, lockedEntry('b'), generation)).to.equal(true);
        expect(commitLockoutCache('system2', 1, lockedEntry('c'), generation)).to.equal(true);

        invalidateLockoutCache('system');
        expect(readLockoutCache('system', 1)).to.equal(null);
        expect(readLockoutCache('system', 2)).to.equal(null);
        expect(readLockoutCache('system2', 1)?.decision).to.include({ contestId: 'c' });
        expect(getLockoutCacheGeneration()).to.equal(generation + 1);
    });

    it('flushes every domain when called without arguments', () => {
        const generation = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 1, liveEntry(), generation)).to.equal(true);
        expect(commitLockoutCache('other', 2, liveEntry(), generation)).to.equal(true);

        invalidateLockoutCache();
        expect(readLockoutCache('system', 1)).to.equal(null);
        expect(readLockoutCache('other', 2)).to.equal(null);
        expect(getLockoutCacheGeneration()).to.equal(generation + 1);
    });

    it('rejects a commit that still holds a pre-invalidate generation', () => {
        const staleGeneration = getLockoutCacheGeneration();
        invalidateLockoutCache('system', 8);
        expect(commitLockoutCache('system', 8, lockedEntry('stale'), staleGeneration)).to.equal(false);
        expect(readLockoutCache('system', 8)).to.equal(null);

        const current = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 8, lockedEntry('fresh'), current)).to.equal(true);
        expect(readLockoutCache('system', 8)?.decision).to.include({ contestId: 'fresh' });
    });

    it('does not cache an already-expired decision even on the current generation', () => {
        const generation = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 9, { decision: null, expiresAt: Date.now() }, generation)).to.equal(false);
        expect(readLockoutCache('system', 9)).to.equal(null);
        expect(getLockoutCacheGeneration()).to.equal(generation);
    });

    it('treats a missing uid as a domain flush, matching the existing public signature', () => {
        const generation = getLockoutCacheGeneration();
        expect(commitLockoutCache('system', 1, liveEntry(), generation)).to.equal(true);
        expect(commitLockoutCache('system', 2, liveEntry(), generation)).to.equal(true);

        invalidateLockoutCache('system', 0);
        expect(readLockoutCache('system', 1)).to.equal(null);
        expect(readLockoutCache('system', 2)).to.equal(null);
        expect(getLockoutCacheGeneration()).to.equal(generation + 1);
    });

    it('uses scoped generations so unrelated user or domain invalidations do not reject commits (PERF-189)', () => {
        const genStart = getLockoutCacheGeneration();

        // Invalidate an unrelated user in the same domain and an unrelated domain.
        invalidateLockoutCache('system', 200);
        invalidateLockoutCache('other-domain');
        expect(getLockoutCacheGeneration()).to.equal(genStart + 2);

        // In-flight computation for ('system', 100) started at genStart must still commit.
        expect(commitLockoutCache('system', 100, lockedEntry('contest-a'), genStart)).to.equal(true);
        expect(readLockoutCache('system', 100)?.decision).to.include({ contestId: 'contest-a' });

        // Same-key invalidation rejects a stale commit holding genStart.
        expect(commitLockoutCache('system', 200, lockedEntry('stale-200'), genStart)).to.equal(false);
        expect(readLockoutCache('system', 200)).to.equal(null);

        // Domain flush rejects stale commits in that domain but allows other domains.
        const beforeDomainFlush = getLockoutCacheGeneration();
        invalidateLockoutCache('system');
        expect(commitLockoutCache('system', 300, lockedEntry('stale-domain'), beforeDomainFlush)).to.equal(false);
        expect(commitLockoutCache('other-domain', 300, lockedEntry('ok-other'), beforeDomainFlush)).to.equal(true);
        expect(readLockoutCache('other-domain', 300)?.decision).to.include({ contestId: 'ok-other' });

        // Global flush rejects stale commits in every domain.
        const beforeGlobal = getLockoutCacheGeneration();
        invalidateLockoutCache();
        expect(commitLockoutCache('other-domain', 301, lockedEntry('stale-global'), beforeGlobal)).to.equal(false);
    });

    it('evicts old key invalidation records cleanly when bounded limit is exceeded without losing monotonicity (PERF-189)', () => {
        const ancientGen = getLockoutCacheGeneration();
        // Exceed KEY_INVALIDATED_MAX (10_000) to trigger bounded eviction.
        for (let uid = 1; uid <= 10_050; uid += 1) {
            invalidateLockoutCache('stress-domain', uid);
        }
        // Ancient commit for evicted key must still be rejected.
        expect(commitLockoutCache('stress-domain', 1, lockedEntry('ancient'), ancientGen)).to.equal(false);
        // Fresh commit on current generation still succeeds even after unrelated invalidations.
        const recentGen = getLockoutCacheGeneration();
        invalidateLockoutCache('stress-domain', 99_999);
        expect(commitLockoutCache('system', 42, lockedEntry('fresh-after-evict'), recentGen)).to.equal(true);
        expect(readLockoutCache('system', 42)?.decision).to.include({ contestId: 'fresh-after-evict' });
    });

    it('blocks stale in-flight cache repopulation after personal deadline invalidation while keeping peers cached (LINK.1 X14)', () => {
        const beforeMutationGen = getLockoutCacheGeneration();
        expect(commitLockoutCache('exam-domain', 101, lockedEntry('contest-x'), beforeMutationGen)).to.equal(true);
        expect(commitLockoutCache('exam-domain', 102, lockedEntry('contest-x'), beforeMutationGen)).to.equal(true);

        // Simulate an in-flight read for student 101 that started at beforeMutationGen,
        // followed by a personal deadline extension/reduction/reopen invalidating ONLY (exam-domain, 101).
        const nextGen = getLockoutCacheGeneration();
        invalidateLockoutCache('exam-domain', 101);
        expect(getLockoutCacheGeneration()).to.equal(nextGen + 1);

        // Stale read for student 101 MUST be rejected from repopulating cache.
        expect(commitLockoutCache('exam-domain', 101, liveEntry(null), beforeMutationGen)).to.equal(false);
        expect(readLockoutCache('exam-domain', 101)).to.equal(null);

        // Unrelated peer student 102 in the same domain stays intact and valid.
        expect(readLockoutCache('exam-domain', 102)?.decision).to.include({ contestId: 'contest-x' });
    });
});
