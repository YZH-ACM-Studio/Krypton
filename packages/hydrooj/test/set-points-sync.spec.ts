import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import type { SetPaperPoints } from '@hydrooj/common';
import { syncUnstartedSetRawMaxForProblem, type SetRawMaxSyncDeps } from '../src/lib/set-points-sync';

interface StoredSet {
    docId: ObjectId;
    domainId: string;
    title: string;
    setPoints: SetPaperPoints;
    setConfig?: { revision: number };
    rounds: number;
}

function makeDeps(initialRawMax: number | null, sets: StoredSet[], options: { casFail?: boolean } = {}) {
    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const boundaryCalls: string[] = [];
    const byId = new Map(sets.map((s) => [s.docId.toHexString(), s]));
    const deps: SetRawMaxSyncDeps = {
        loadProblemRawMax: async () => initialRawMax,
        listSetsWithPointEntry: async (_domainId, pid) => sets.filter((s) => Object.hasOwn(s.setPoints, pid)) as any,
        getSet: async (_domainId, tid) => (byId.get(tid.toHexString()) ?? null) as any,
        countRounds: async (_domainId, tid) => byId.get(tid.toHexString())?.rounds ?? 0,
        updateSetPointEntry: async (_domainId, tid, pid, expectedRawMax, expectedRevision, nextEntry) => {
            if (options.casFail) return false;
            const current = byId.get(tid.toHexString());
            if (!current || current.setPoints[pid]?.rawMax !== expectedRawMax) return false;
            if (expectedRevision !== undefined && current.setConfig?.revision !== expectedRevision) return false;
            current.setPoints[pid] = nextEntry;
            if (current.setConfig && expectedRevision !== undefined) current.setConfig.revision = expectedRevision + 1;
            return true;
        },
        withBoundary: async (_domainId, tid, work) => {
            boundaryCalls.push(tid.toHexString());
            return await work();
        },
        log: {
            info: (fmt: string, ...args: unknown[]) => { infoLogs.push([fmt, ...args].join(' ')); },
            warn: (fmt: string, ...args: unknown[]) => { warnLogs.push([fmt, ...args].join(' ')); },
        } as any,
    };
    return { deps, infoLogs, warnLogs, boundaryCalls };
}

describe('syncUnstartedSetRawMaxForProblem', () => {
    it('auto-syncs unstarted sets under contest edit boundary and leaves started sets untouched with warnings', async () => {
        const unstarted: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '未开考模拟赛',
            setPoints: { 3661: { rawMax: 25, points: 20, fromLegacyWeight: true } },
            setConfig: { revision: 12 },
            rounds: 0,
        };
        const started: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '已开考正式赛',
            setPoints: { 3661: { rawMax: 25, points: 20 } },
            setConfig: { revision: 18 },
            rounds: 97,
        };
        const matching: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '已对齐试卷',
            setPoints: { 3661: { rawMax: 20, points: 20 } },
            setConfig: { revision: 3 },
            rounds: 0,
        };

        const { deps, infoLogs, warnLogs, boundaryCalls } = makeDeps(20, [unstarted, started, matching]);
        const result = await syncUnstartedSetRawMaxForProblem('system', 3661, deps);

        assert.equal(result.updatedSets.length, 1);
        assert.deepEqual(result.updatedSets[0], {
            tid: unstarted.docId.toHexString(),
            title: '未开考模拟赛',
            previousRawMax: 25,
            nextRawMax: 20,
            points: 20,
        });
        assert.deepEqual(unstarted.setPoints[3661], { rawMax: 20, points: 20 });
        assert.equal(unstarted.setConfig?.revision, 13);

        assert.equal(result.driftedActiveSets.length, 1);
        assert.deepEqual(result.driftedActiveSets[0], {
            tid: started.docId.toHexString(),
            title: '已开考正式赛',
            setRawMax: 25,
            currentRawMax: 20,
            points: 20,
            rounds: 97,
        });
        assert.deepEqual(started.setPoints[3661], { rawMax: 25, points: 20 });
        assert.equal(started.setConfig?.revision, 18);

        assert.deepEqual(boundaryCalls, [unstarted.docId.toHexString(), started.docId.toHexString()]);
        assert.equal(infoLogs.length, 1);
        assert.equal(warnLogs.length, 1);
    });

    it('preserves excluded flag during unstarted sync and skips zero rawMax when points are positive', async () => {
        const excludedSet: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '含剔除题试卷',
            setPoints: { 3664: { rawMax: 20, points: 25, excluded: true } },
            setConfig: { revision: 4 },
            rounds: 0,
        };
        const { deps } = makeDeps(25, [excludedSet]);
        const synced = await syncUnstartedSetRawMaxForProblem('system', 3664, deps);
        assert.equal(synced.updatedSets.length, 1);
        assert.deepEqual(excludedSet.setPoints[3664], { rawMax: 25, points: 25, excluded: true });

        const zeroCase: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '零满分保护',
            setPoints: { 3664: { rawMax: 25, points: 25 } },
            setConfig: { revision: 5 },
            rounds: 0,
        };
        const { deps: zeroDeps, warnLogs } = makeDeps(0, [zeroCase]);
        const skipped = await syncUnstartedSetRawMaxForProblem('system', 3664, zeroDeps);
        assert.equal(skipped.updatedSets.length, 0);
        assert.equal(skipped.skippedZeroSets.length, 1);
        assert.equal(zeroCase.setPoints[3664].rawMax, 25);
        assert.equal(warnLogs.length, 1);
    });

    it('returns empty safely on invalid config (null rawMax) and logs warning on CAS conflict', async () => {
        const unstarted: StoredSet = {
            docId: new ObjectId(),
            domainId: 'system',
            title: '并发更新试卷',
            setPoints: { 3661: { rawMax: 25, points: 20 } },
            setConfig: { revision: 7 },
            rounds: 0,
        };
        const { deps: nullDeps } = makeDeps(null, [unstarted]);
        const empty = await syncUnstartedSetRawMaxForProblem('system', 3661, nullDeps);
        assert.deepEqual(empty, { updatedSets: [], driftedActiveSets: [], skippedZeroSets: [] });

        const { deps: conflictDeps, warnLogs } = makeDeps(20, [unstarted], { casFail: true });
        const conflict = await syncUnstartedSetRawMaxForProblem('system', 3661, conflictDeps);
        assert.equal(conflict.updatedSets.length, 0);
        assert.equal(unstarted.setPoints[3661].rawMax, 25);
        assert.equal(warnLogs.length, 1);
    });

    it('includes pids: pid in default listSetsWithPointEntry filter so Mongo uses the contest pids index', async () => {
        const dbPath = require.resolve('../src/service/db.ts');
        const syncPath = require.resolve('../src/lib/set-points-sync.ts');
        const previousDbCache = require.cache[dbPath];
        const findFilters: Record<string, unknown>[] = [];
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: {
                __esModule: true,
                default: {
                    collection: () => ({
                        findOne: async () => ({ docId: 3661, problemKind: 'programming', config: { maxScore: 20 } }),
                        find: (filter: Record<string, unknown>) => {
                            findFilters.push(filter);
                            return { toArray: async () => [] };
                        },
                        countDocuments: async () => 0,
                        updateOne: async () => ({ matchedCount: 0 }),
                    }),
                },
            },
        } as NodeModule;
        try {
            delete require.cache[syncPath];
            const loaded = require(syncPath) as typeof import('../src/lib/set-points-sync');
            const result = await loaded.syncUnstartedSetRawMaxForProblem('system', 3661);
            assert.deepEqual(result, { updatedSets: [], driftedActiveSets: [], skippedZeroSets: [] });
            assert.deepEqual(findFilters, [
                { docType: 10, 'reference.domainId': 'system', 'reference.pid': 3661 },
                { domainId: 'system', docType: 30, pids: 3661, 'setPoints.3661': { $exists: true } },
            ]);
        } finally {
            if (previousDbCache) require.cache[dbPath] = previousDbCache;
            else delete require.cache[dbPath];
            delete require.cache[syncPath];
        }
    });

    it('resolves auto-discovered data files and reference chains in defaultLoadProblemRawMax', async () => {
        const dbPath = require.resolve('../src/service/db.ts');
        const syncPath = require.resolve('../src/lib/set-points-sync.ts');
        const previousDbCache = require.cache[dbPath];
        const setTid = new ObjectId();
        const storedProblems = new Map<string, Record<string, unknown>>([
            ['system:4001', {
                docId: 4001,
                problemKind: 'programming',
                config: 'type: default\nsubtasks:\n  - id: 1\n    score: 25\n  - id: 2\n    score: 25\n',
                data: [{ name: '1-1.in' }, { name: '1-1.out' }, { name: '2-1.in' }, { name: '2-1.out' }],
            }],
            ['system:4002', {
                docId: 4002,
                problemKind: 'programming',
                config: '',
                reference: { domainId: 'source', pid: 5001 },
            }],
            ['source:5001', {
                docId: 5001,
                problemKind: 'programming',
                config: 'type: default\nsubtasks:\n  - id: 1\n    score: 20\n    cases:\n      - input: 1.in\n        output: 1.out\n',
                data: [{ name: '1.in' }, { name: '1.out' }],
            }],
        ]);
        const updatedEntries: Array<{ pid: number; next: unknown }> = [];
        require.cache[dbPath] = {
            id: dbPath,
            filename: dbPath,
            loaded: true,
            exports: {
                __esModule: true,
                default: {
                    collection: (name: string) => ({
                        findOne: async (filter: Record<string, unknown>) => {
                            if (name === 'document' && filter.docType === 10) {
                                return storedProblems.get(`${filter.domainId}:${filter.docId}`) ?? null;
                            }
                            if (name === 'document' && filter.docType === 30) {
                                return {
                                    docId: setTid,
                                    domainId: 'system',
                                    title: '同步测试卷',
                                    setConfig: { revision: 1 },
                                    setPoints: { 4001: { rawMax: 100, points: 25 }, 4002: { rawMax: 100, points: 20 } },
                                };
                            }
                            return null;
                        },
                        find: (filter: Record<string, unknown>) => ({
                            toArray: async () => {
                                if (filter.docType === 10) {
                                    const refDomain = filter['reference.domainId'];
                                    const refPid = filter['reference.pid'];
                                    return [...storedProblems.entries()]
                                        .filter(([, doc]) => {
                                            const ref = doc.reference as { domainId?: string; pid?: number } | undefined;
                                            return ref?.domainId === refDomain && ref?.pid === refPid;
                                        })
                                        .map(([key, doc]) => ({ domainId: key.split(':')[0], docId: doc.docId }));
                                }
                                if (filter.domainId === 'system' && (filter.pids === 4001 || filter.pids === 4002)) {
                                    return [{
                                        docId: setTid,
                                        domainId: 'system',
                                        title: '同步测试卷',
                                        setConfig: { revision: 1 },
                                        setPoints: { 4001: { rawMax: 100, points: 25 }, 4002: { rawMax: 100, points: 20 } },
                                    }];
                                }
                                return [];
                            },
                        }),
                        countDocuments: async () => 0,
                        updateOne: async (_filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
                            for (const [k, v] of Object.entries(update.$set)) {
                                if (k.startsWith('setPoints.')) updatedEntries.push({ pid: Number(k.split('.')[1]), next: v });
                            }
                            return { matchedCount: 1 };
                        },
                    }),
                },
            },
        } as NodeModule;
        try {
            delete require.cache[syncPath];
            const loaded = require(syncPath) as typeof import('../src/lib/set-points-sync');
            const r1 = await loaded.syncUnstartedSetRawMaxForProblem('system', 4001);
            // Editing the cross-domain source problem source:5001 cascades through shell system:4002
            const r2 = await loaded.syncUnstartedSetRawMaxForProblem('source', 5001);
            assert.equal(r1.updatedSets[0]?.nextRawMax, 50);
            assert.equal(r2.updatedSets[0]?.nextRawMax, 20);
            assert.deepEqual(updatedEntries, [
                { pid: 4001, next: { rawMax: 50, points: 25 } },
                { pid: 4002, next: { rawMax: 20, points: 20 } },
            ]);
        } finally {
            if (previousDbCache) require.cache[dbPath] = previousDbCache;
            else delete require.cache[dbPath];
            delete require.cache[syncPath];
        }
    });

    it('terminates safely on cyclic problem references while cascading to referencing shells', async () => {
        const setA = {
            docId: new ObjectId(),
            domainId: 'd1',
            title: '壳题卷',
            setPoints: { 10: { rawMax: 100, points: 20 } },
            setConfig: { revision: 1 },
            rounds: 0,
        };
        const { deps } = makeDeps(20, [setA]);
        deps.listSetsWithPointEntry = async (domainId, pid) => (domainId === 'd1' && pid === 10 ? [setA as never] : []);
        deps.listReferencingProblems = async (domainId, pid) => {
            if (domainId === 'src' && pid === 1) return [{ domainId: 'd1', pid: 10 }];
            if (domainId === 'd1' && pid === 10) return [{ domainId: 'src', pid: 1 }]; // cycle!
            return [];
        };
        const res = await syncUnstartedSetRawMaxForProblem('src', 1, deps);
        assert.equal(res.updatedSets.length, 1);
        assert.equal(setA.setPoints[10].rawMax, 20);
    });
});
