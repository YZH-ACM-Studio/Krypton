import { expect } from 'chai';
import type { Context } from 'hydrooj';
import { describe, it } from 'node:test';
import { emptyUserExternalRatingState } from '../src/types';
import { refreshExternalRatingBatch } from '../src/schedule';
import { applyExternalRatingSchedule } from '../src/schedule-run';

function stateWithHandle(handle: string) {
    const state = emptyUserExternalRatingState();
    state.codeforces = { ...state.codeforces, handle };
    return state;
}

describe('scheduled external rating refresh', () => {
    it('continues after one user fails and waits between users', async () => {
        const saved: number[] = [];
        const slept: number[] = [];
        const now = new Date('2026-10-07T03:00:00+08:00');
        const result = await refreshExternalRatingBatch([
            { _id: 7, externalRating: stateWithHandle('tourist') },
            { _id: 8, externalRating: stateWithHandle('jiangly') },
        ], now, {
            gapMs: 25,
            sleep: async (ms) => {
                slept.push(ms);
            },
            async refresh(uid, state, at) {
                expect(at).to.equal(now);
                if (uid === 7) throw new Error('codeforces down');
                saved.push(uid);
                return { ...state, codeforces: { ...state.codeforces, rating: 1800, fetchedAt: at, lastError: null } };
            },
        });
        expect(result).to.deep.equal({ users: 2, saved: 1, failed: 1 });
        expect(saved).to.deep.equal([8]);
        expect(slept).to.deep.equal([25]);
    });

    it('does not sleep when there is nobody to refresh', async () => {
        let slept = 0;
        const result = await refreshExternalRatingBatch([], new Date(), {
            sleep: async () => {
                slept += 1;
            },
            async refresh() {
                throw new Error('refresh should not run');
            },
        });
        expect(result).to.deep.equal({ users: 0, saved: 0, failed: 0 });
        expect(slept).to.equal(0);
    });

    it('rejects an invalid timestamp before fetching', async () => {
        let called = 0;
        try {
            await refreshExternalRatingBatch([], new Date('not-a-date'), {
                async refresh() {
                    called += 1;
                    return emptyUserExternalRatingState();
                },
            });
            expect.fail('invalid timestamp should throw');
        } catch (error) {
            expect(error).to.be.instanceOf(TypeError);
            expect((error as Error).message).to.match(/valid timestamp/);
        }
        expect(called).to.equal(0);
    });

    it('counts malformed rows without skipping subsequent users or fetching unset accounts', async () => {
        const refreshed: number[] = [];
        const result = await refreshExternalRatingBatch([
            { _id: 0, externalRating: stateWithHandle('invalid-id') },
            { _id: 2, externalRating: { codeforces: 3 } },
            { _id: 3, externalRating: emptyUserExternalRatingState() },
            { _id: 4, externalRating: stateWithHandle('tourist') },
        ], new Date(), {
            gapMs: 0,
            async refresh(uid, state) {
                refreshed.push(uid);
                return state;
            },
        });
        expect(result).to.deep.equal({ users: 3, saved: 1, failed: 2 });
        expect(refreshed).to.deep.equal([4]);
    });

    it('evaluates a fresh timestamp per user when given a clock function (ARCH-080)', async () => {
        let tick = Date.parse('2026-10-07T03:00:00.000Z');
        const seenAt: Array<{ uid: number; ms: number }> = [];
        const result = await refreshExternalRatingBatch(
            [
                { _id: 11, externalRating: stateWithHandle('alice') },
                { _id: 12, externalRating: stateWithHandle('bob') },
                { _id: 13, externalRating: stateWithHandle('carol') },
            ],
            () => new Date(tick),
            {
                gapMs: 1000,
                sleep: async (ms) => {
                    tick += ms;
                },
                async refresh(uid, state, at) {
                    seenAt.push({ uid, ms: at.getTime() });
                    tick += 250;
                    return state;
                },
            },
        );
        expect(result).to.deep.equal({ users: 3, saved: 3, failed: 0 });
        expect(seenAt.map((item) => item.uid)).to.deep.equal([11, 12, 13]);
        expect(seenAt[1].ms).to.equal(seenAt[0].ms + 1250);
        expect(seenAt[2].ms).to.equal(seenAt[1].ms + 1250);
    });
});

function scheduleContext(
    queryBatch: (filter: Record<string, unknown>, limit: number) => Promise<Array<{ _id: number; externalRating?: unknown }>>,
) {
    let daily: () => void;
    let dispose: () => Promise<void>;
    const find = (filter: Record<string, unknown>) => {
        let batchLimit = Infinity;
        const cursor = {
            sort() {
                return cursor;
            },
            limit(n: number) {
                batchLimit = n;
                return cursor;
            },
            toArray() {
                return queryBatch(filter, batchLimit);
            },
        };
        return cursor;
    };
    const ctx = {
        on(event: string, callback: () => void) {
            if (event === 'task/daily') daily = callback;
        },
        effect(register: () => typeof dispose) { dispose = register(); },
        db: { collection: () => ({ find }) },
    } as unknown as Context;
    return { ctx, daily: () => daily(), dispose: () => dispose() };
}

const drain = () => new Promise<void>((resolve) => { setImmediate(resolve); });

describe('daily rating job', () => {
    it('lets the worker run due contests during a long refresh and coalesces duplicate daily events', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
        const allUsers = Array.from({ length: 601 }, (_, idx) => ({
            _id: idx + 1,
            externalRating: stateWithHandle(`user${idx + 1}`),
        }));
        let batches = 0;
        let fetchedRows = 0;
        const schedule = scheduleContext(async (filter, limit) => {
            batches += 1;
            const gt = (filter._id as { $gt?: number } | undefined)?.$gt;
            const slice = allUsers.filter((u) => gt === undefined || u._id > gt).slice(0, limit);
            fetchedRows += slice.length;
            return slice;
        });
        const actions: string[] = [];
        const refreshTimes: number[] = [];
        applyExternalRatingSchedule(schedule.ctx, async (uid, state, at) => {
            refreshTimes.push(at.getTime());
            actions.push(`${Date.now()} rating ${uid} ${state.codeforces.handle}`);
            return state;
        });
        const worker = async () => {
            await schedule.daily();
            await new Promise((resolve) => { setTimeout(resolve, 1500); });
            actions.push(`${Date.now()} unhide`);
        };
        const consuming = worker();
        await drain();
        t.mock.timers.tick(1000);
        await drain();
        schedule.daily();
        t.mock.timers.tick(500);
        await drain();
        expect(actions).to.deep.equal(['0 rating 1 user1', '1000 rating 2 user2', '1500 unhide']);
        expect(refreshTimes).to.deep.equal([0, 1000]);
        expect(batches).to.equal(1);
        expect(fetchedRows).to.equal(10);
        const stopping = schedule.dispose();
        await Promise.all([stopping, consuming]);
        expect(actions).to.have.length(3);
    });

    it('reports a failed scan and allows the next daily job to start', async (t) => {
        const failed = t.mock.method(console, 'error', () => {});
        let scans = 0;
        const schedule = scheduleContext(async () => {
            scans += 1;
            if (scans === 1) throw new Error('scan failed');
            return [{ _id: 7, externalRating: stateWithHandle('tourist') }];
        });
        const refreshed: number[] = [];
        applyExternalRatingSchedule(schedule.ctx, async (uid, state) => {
            refreshed.push(uid);
            return state;
        });
        schedule.daily();
        await drain();
        expect(failed.mock.calls[0].arguments.join(' ')).to.contain('scan failed');
        schedule.daily();
        await drain();
        await schedule.dispose();
        expect(refreshed).to.deep.equal([7]);
    });
});
