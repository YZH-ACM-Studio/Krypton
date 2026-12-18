import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import type { Context } from 'hydrooj';
import { MongoClient } from 'mongodb';
import { parseNowcoderRatingIndexHtml } from '../src/nowcoder';
import { applyExternalRatingSchedule } from '../src/schedule-run';
import {
    emptyUserExternalRatingState,
    sameExternalRatingHandle,
    snapshotAfterHandleChange,
    type ExternalRatingSiteSnapshot,
} from '../src/types';

function stateWithHandle(site: 'codeforces' | 'nowcoder', handle: string) {
    const state = emptyUserExternalRatingState();
    state[site] = { ...state[site], handle };
    return state;
}

function planStages(plan: any): string {
    const stages: string[] = [];
    function walk(node: any) {
        if (!node || typeof node !== 'object') return;
        if (node.stage) stages.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) walk(node.inputStage);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
        if (node.queryPlan) walk(node.queryPlan);
    }
    walk(plan?.queryPlanner?.winningPlan);
    return stages.join(' <- ');
}

describe('ARCH-173: case-insensitive NFC Nowcoder handle equality', () => {
    it('treats case-only and NFC-equivalent Nowcoder handles as identical', () => {
        expect(sameExternalRatingHandle('nowcoder', 'Alice', 'alice')).to.equal(true);
        expect(sameExternalRatingHandle('nowcoder', '  NC_User  ', 'nc_user')).to.equal(true);
        expect(sameExternalRatingHandle('nowcoder', 'Cafe\u0301', 'caf\u00E9')).to.equal(true);
        expect(sameExternalRatingHandle('nowcoder', 'jiangly', 'jianglyly')).to.equal(false);
    });

    it('preserves existing Nowcoder rating and fetchedAt on a case-only handle update', () => {
        const fetchedAt = new Date('2026-10-01T00:00:00.000Z');
        const prev: ExternalRatingSiteSnapshot = {
            handle: 'Alice_ACM',
            rating: 2150,
            fetchedAt,
            lastError: null,
            publicShow: true,
        };
        const sameCaseChange = snapshotAfterHandleChange(prev, 'nowcoder', 'alice_acm');
        expect(sameCaseChange).to.deep.equal({
            handle: 'alice_acm',
            rating: 2150,
            fetchedAt,
            lastError: null,
            publicShow: true,
        });

        const differentHandle = snapshotAfterHandleChange(prev, 'nowcoder', 'bob_acm');
        expect(differentHandle).to.deep.equal({
            handle: 'bob_acm',
            rating: null,
            fetchedAt: null,
            lastError: null,
            publicShow: true,
        });
    });

    it('matches Nowcoder rating-index rows via sameExternalRatingHandle (case-insensitive + NFC)', () => {
        const html = [
            '<html><head><title>Rating排行榜</title></head><body>',
            '<input name="searchUserName" value="café">',
            '<table class="rating-data">',
            '<tr data-uid="123456">',
            '<td><span class="rate-num">1</span></td>',
            '<td><a href="/acm/contest/profile/123456"><span class="rate-score5">Cafe\u0301</span></a></td>',
            '<td>school</td><td>bio</td>',
            '<td><span class="rate-score5">2400</span></td>',
            '</tr></table></body></html>',
        ].join('');
        expect(parseNowcoderRatingIndexHtml(html, 'caf\u00E9')).to.deep.equal({ rating: 2400, uid: '123456' });
    });
});

describe('PERF-345: keyset batching and partial user indexes for scheduled refresh', () => {
    it('paginates with _id > lastUid in batches of 10 without holding a long cursor', async () => {
        const allUsers = Array.from({ length: 25 }, (_, i) => ({
            _id: (i + 1) * 3,
            externalRating: stateWithHandle(i % 2 === 0 ? 'codeforces' : 'nowcoder', `u${i + 1}`),
        }));
        const queryLog: Array<{ gt: number | undefined; limit: number }> = [];
        let daily!: () => void;
        let dispose!: () => Promise<void>;

        const ctx = {
            on(event: string, cb: () => void) {
                if (event === 'task/daily') daily = cb;
            },
            effect(fn: () => typeof dispose) {
                dispose = fn();
            },
            db: {
                collection(name: string) {
                    expect(name).to.equal('user');
                    return {
                        find(filter: Record<string, unknown>) {
                            let lim = Infinity;
                            const cursor = {
                                sort(spec: Record<string, number>) {
                                    expect(spec).to.deep.equal({ _id: 1 });
                                    return cursor;
                                },
                                limit(n: number) {
                                    lim = n;
                                    return cursor;
                                },
                                async toArray() {
                                    const gt = (filter._id as { $gt?: number } | undefined)?.$gt;
                                    queryLog.push({ gt, limit: lim });
                                    return allUsers.filter((u) => gt === undefined || u._id > gt).slice(0, lim);
                                },
                            };
                            return cursor;
                        },
                    };
                },
            },
        } as unknown as Context;

        // Use fake timers so 1s gap between 25 users completes immediately.
        const refreshed: number[] = [];
        const realSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as unknown as typeof setTimeout;
        try {
            applyExternalRatingSchedule(ctx, async (uid, state) => {
                refreshed.push(uid);
                return state;
            });
            daily();
            // Wait until all 25 users finish.
            for (let i = 0; i < 200 && refreshed.length < 25; i++) {
                await new Promise((r) => realSetTimeout(r, 5));
            }
            await dispose();
        } finally {
            globalThis.setTimeout = realSetTimeout;
        }

        expect(refreshed).to.deep.equal(allUsers.map((u) => u._id));
        expect(queryLog).to.deep.equal([
            { gt: undefined, limit: 10 },
            { gt: 30, limit: 10 },
            { gt: 60, limit: 10 },
        ]);
    });

    it('creates partial indexes on user and uses IXSCAN for scheduled $or + keyset query in real MongoDB', async (t) => {
        const mongodBin = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'].find((p) => fs.existsSync(p));
        if (!mongodBin) {
            t.skip('local mongod binary not available');
            return;
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-b4-ext-idx-'));
        const port = 28120 + Math.floor(Math.random() * 500);
        const proc: ChildProcess = spawn(mongodBin, [
            '--dbpath', tmpDir,
            '--port', String(port),
            '--bind_ip', '127.0.0.1',
            '--quiet',
            '--logpath', path.join(tmpDir, 'mongod.log'),
        ]);
        const uri = `mongodb://127.0.0.1:${port}/ext_rating_b4`;
        let client: MongoClient | undefined;
        try {
            for (let i = 0; i < 50; i++) {
                const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
                try {
                    await probe.connect();
                    await probe.db().command({ ping: 1 });
                    await probe.close();
                    break;
                } catch {
                    await probe.close().catch(() => {});
                    await new Promise((r) => setTimeout(r, 100));
                }
            }
            client = new MongoClient(uri);
            await client.connect();
            const database = client.db('ext_rating_b4');

            const dbModPath = require.resolve('../src/db.ts');
            const mod = Module as typeof Module & {
                _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
            };
            const originalLoad = mod._load;
            const prevCache = require.cache[dbModPath];
            delete require.cache[dbModPath];
            mod._load = function mockLoad(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
                if (request === 'hydrooj' && parent?.filename === dbModPath) {
                    return { db: database };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            let extDb: typeof import('../src/db');
            try {
                extDb = require(dbModPath);
            } finally {
                mod._load = originalLoad;
                if (prevCache) require.cache[dbModPath] = prevCache;
                else delete require.cache[dbModPath];
            }

            await extDb.ensureIndexes();
            const userColl = database.collection<{ _id: number; externalRating?: unknown }>('user');
            const indexes = await userColl.indexes();
            const cfIdx = indexes.find((idx) => idx.name === 'external_rating_cf_handle_uid');
            const ncIdx = indexes.find((idx) => idx.name === 'external_rating_nc_handle_uid');
            expect(cfIdx?.key).to.deep.equal({ 'externalRating.codeforces.handle': 1, _id: 1 });
            expect(cfIdx?.partialFilterExpression).to.deep.equal({ 'externalRating.codeforces.handle': { $gt: '' } });
            expect(ncIdx?.key).to.deep.equal({ 'externalRating.nowcoder.handle': 1, _id: 1 });
            expect(ncIdx?.partialFilterExpression).to.deep.equal({ 'externalRating.nowcoder.handle': { $gt: '' } });

            // Seed 300 users where only 4 have external rating handles.
            await userColl.insertMany(
                Array.from({ length: 300 }, (_, i) => {
                    const id = i + 1;
                    if (id === 10 || id === 200) {
                        return { _id: id, externalRating: { codeforces: { handle: `cf${id}` }, nowcoder: { handle: '' } } };
                    }
                    if (id === 50 || id === 250) {
                        return { _id: id, externalRating: { codeforces: { handle: '' }, nowcoder: { handle: `nc${id}` } } };
                    }
                    return { _id: id, externalRating: { codeforces: { handle: '' }, nowcoder: { handle: '' } } };
                }) as any,
            );

            const firstExplain = await userColl
                .find(
                    {
                        $or: [
                            { 'externalRating.codeforces.handle': { $type: 'string', $gt: '' } },
                            { 'externalRating.nowcoder.handle': { $type: 'string', $gt: '' } },
                        ],
                    },
                    { projection: { _id: 1, externalRating: 1 } },
                )
                .sort({ _id: 1 })
                .limit(10)
                .explain('executionStats');
            const firstStages = planStages(firstExplain);
            expect(firstStages).to.not.include('COLLSCAN');
            expect(firstStages).to.include('IXSCAN(external_rating_cf_handle_uid)');
            expect(firstStages).to.include('IXSCAN(external_rating_nc_handle_uid)');
            expect(firstExplain.executionStats.totalDocsExamined).to.be.at.most(4);

            const nextExplain = await userColl
                .find(
                    {
                        _id: { $gt: 50 },
                        $or: [
                            { 'externalRating.codeforces.handle': { $type: 'string', $gt: '' } },
                            { 'externalRating.nowcoder.handle': { $type: 'string', $gt: '' } },
                        ],
                    },
                    { projection: { _id: 1, externalRating: 1 } },
                )
                .sort({ _id: 1 })
                .limit(10)
                .explain('executionStats');
            const nextStages = planStages(nextExplain);
            expect(nextStages).to.not.include('COLLSCAN');
            expect(nextExplain.executionStats.nReturned).to.equal(2);
            expect(nextExplain.executionStats.totalDocsExamined).to.be.at.most(4);
        } finally {
            if (client) await client.close().catch(() => {});
            proc.kill('SIGTERM');
            await new Promise((resolve) => proc.once('exit', resolve));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
