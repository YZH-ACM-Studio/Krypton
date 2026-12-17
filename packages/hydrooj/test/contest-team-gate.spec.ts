import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { withContestTeamBoundary, withContestTeamReadBoundary } from '../src/model/contest-team-gate';

describe('P1.17 contest team visibility boundary', () => {
    it('expires inherited ownership before a detached task re-enters after release', async () => {
        const tid = new ObjectId();
        const order: string[] = [];
        let startDetached!: () => void;
        const detachedStart = new Promise<void>((resolve) => { startDetached = resolve; });
        let detached!: Promise<void>;
        await withContestTeamBoundary('system', tid, async () => {
            detached = detachedStart.then(() => withContestTeamBoundary('system', tid, async () => { order.push('detached'); }));
        });
        let releaseOwner!: () => void;
        const ownerBlock = new Promise<void>((resolve) => { releaseOwner = resolve; });
        const owner = withContestTeamBoundary('system', tid, async () => {
            order.push('owner');
            await ownerBlock;
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        startDetached();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['owner']);
        releaseOwner();
        await Promise.all([owner, detached]);
        expect(order).to.deep.equal(['owner', 'detached']);
    });

    it('waits for reentrant work already entered before releasing the outer boundary', async () => {
        const tid = new ObjectId();
        let releaseNested!: () => void;
        const nestedBlock = new Promise<void>((resolve) => { releaseNested = resolve; });
        let nested!: Promise<void>;
        const order: string[] = [];
        const outer = withContestTeamBoundary('system', tid, async () => {
            nested = withContestTeamBoundary('system', tid, async () => {
                order.push('nested');
                await nestedBlock;
            });
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const competitor = withContestTeamBoundary('system', tid, async () => { order.push('competitor'); });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['nested']);
        releaseNested();
        await Promise.all([outer, nested, competitor]);
        expect(order).to.deep.equal(['nested', 'competitor']);
    });

    it('allows nested team reads while retaining the outer exclusion', async () => {
        const contestId = new ObjectId();
        const order: string[] = [];
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => { release = resolve; });
        const owner = withContestTeamBoundary('system', contestId, async () => {
            await withContestTeamBoundary('system', contestId, async () => { order.push('nested-read'); });
            await blocked;
            order.push('write');
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const competitor = withContestTeamBoundary('system', contestId, async () => { order.push('competitor'); });
        await Promise.resolve();
        expect(order).to.deep.equal(['nested-read']);
        release();
        await Promise.all([owner, competitor]);
        expect(order).to.deep.equal(['nested-read', 'write', 'competitor']);
    });

    it('serializes readers and writers for the same contest', async () => {
        const contestId = new ObjectId();
        const order: string[] = [];
        let releaseFirst!: () => void;
        const blocked = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const first = withContestTeamBoundary('system', contestId, async () => {
            order.push('write-start');
            await blocked;
            order.push('write-end');
        });
        await Promise.resolve();
        const reader = withContestTeamBoundary('system', contestId, async () => {
            order.push('read');
        });
        await Promise.resolve();
        expect(order).to.deep.equal(['write-start']);
        releaseFirst();
        await Promise.all([first, reader]);
        expect(order).to.deep.equal(['write-start', 'write-end', 'read']);
    });

    it('does not serialize independent contests', async () => {
        const firstContestId = new ObjectId();
        const secondContestId = new ObjectId();
        let releaseFirst!: () => void;
        const blocked = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const first = withContestTeamBoundary('system', firstContestId, () => blocked);
        let secondCompleted = false;
        await withContestTeamBoundary('system', secondContestId, async () => {
            secondCompleted = true;
        });
        expect(secondCompleted).to.equal(true);
        releaseFirst();
        await first;
    });

    it('runs concurrent readers in parallel without blocking each other', async () => {
        const contestId = new ObjectId();
        let active = 0;
        let maxActive = 0;
        let bothEntered!: () => void;
        const gate = new Promise<void>((resolve) => {
            bothEntered = resolve;
        });
        const runReader = () =>
            withContestTeamReadBoundary('system', contestId, async () => {
                active += 1;
                maxActive = Math.max(maxActive, active);
                if (active === 2) bothEntered();
                await gate;
                active -= 1;
            });
        await Promise.all([runReader(), runReader()]);
        expect(maxActive).to.equal(2);
    });

    it('enforces FIFO fairness between readers and writers and wakes queued readers together', async () => {
        const contestId = new ObjectId();
        const order: string[] = [];
        let releaseR1!: () => void;
        const r1Block = new Promise<void>((resolve) => { releaseR1 = resolve; });
        let releaseW1!: () => void;
        const w1Block = new Promise<void>((resolve) => { releaseW1 = resolve; });
        let releaseBatch!: () => void;
        const batchBlock = new Promise<void>((resolve) => { releaseBatch = resolve; });

        const r1 = withContestTeamReadBoundary('system', contestId, async () => {
            order.push('r1-start');
            await r1Block;
            order.push('r1-end');
        });
        await Promise.resolve();

        const w1 = withContestTeamBoundary('system', contestId, async () => {
            order.push('w1-start');
            await w1Block;
            order.push('w1-end');
        }, 'write');
        let batchActive = 0;
        let batchMaxActive = 0;
        const r2 = withContestTeamReadBoundary('system', contestId, async () => {
            order.push('r2-start');
            batchActive += 1;
            batchMaxActive = Math.max(batchMaxActive, batchActive);
            await batchBlock;
            batchActive -= 1;
        });
        const r3 = withContestTeamReadBoundary('system', contestId, async () => {
            order.push('r3-start');
            batchActive += 1;
            batchMaxActive = Math.max(batchMaxActive, batchActive);
            await batchBlock;
            batchActive -= 1;
        });

        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['r1-start']);

        releaseR1();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['r1-start', 'r1-end', 'w1-start']);

        releaseW1();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['r1-start', 'r1-end', 'w1-start', 'w1-end', 'r2-start', 'r3-start']);
        expect(batchMaxActive).to.equal(2);

        releaseBatch();
        await Promise.all([r1, w1, r2, r3]);
    });

    it('allows read-in-write and read-in-read reentrancy (even with queued writer) and rejects write-in-read upgrade', async () => {
        const contestId = new ObjectId();
        const events: string[] = [];

        // read inside write
        await withContestTeamBoundary('system', contestId, async () => {
            events.push('outer-write');
            await withContestTeamReadBoundary('system', contestId, async () => {
                events.push('nested-read-in-write');
            });
        }, 'write');
        expect(events).to.deep.equal(['outer-write', 'nested-read-in-write']);

        // read inside read while an external writer is queued behind the outer reader (must not deadlock)
        let enteredRead!: () => void;
        const readActive = new Promise<void>((resolve) => { enteredRead = resolve; });
        let allowNestedRead!: () => void;
        const nestedGate = new Promise<void>((resolve) => { allowNestedRead = resolve; });
        let writerRan = false;
        const outerRead = withContestTeamReadBoundary('system', contestId, async () => {
            enteredRead();
            await nestedGate;
            expect(writerRan).to.equal(false);
            await withContestTeamReadBoundary('system', contestId, async () => {
                events.push('nested-read-in-read');
            });
            expect(writerRan).to.equal(false);
        });
        await readActive;
        // Start writer outside the read boundary's AsyncLocalStorage context so it queues behind outerRead.
        const writerPromise = withContestTeamBoundary('system', contestId, async () => {
            writerRan = true;
        }, 'write');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(writerRan).to.equal(false);
        allowNestedRead();
        await Promise.all([outerRead, writerPromise]);
        expect(writerRan).to.equal(true);
        expect(events).to.include('nested-read-in-read');

        // write inside read throws contest_team_boundary_upgrade_forbidden and keeps lock usable
        let caught: Error | null = null;
        await withContestTeamReadBoundary('system', contestId, async () => {
            try {
                await withContestTeamBoundary('system', contestId, async () => {
                    events.push('must-not-run');
                }, 'write');
            } catch (error) {
                caught = error as Error;
            }
        });
        expect(caught?.message).to.equal('contest_team_boundary_upgrade_forbidden');
        expect(events).not.to.include('must-not-run');

        // Subsequent exclusive write must succeed cleanly after upgrade rejection
        let afterUpgrade = false;
        await withContestTeamBoundary('system', contestId, async () => {
            afterUpgrade = true;
        }, 'write');
        expect(afterUpgrade).to.equal(true);
    });

    it('waits for nested read tasks before releasing to a queued writer and expires detached read ownership', async () => {
        const contestId = new ObjectId();
        const order: string[] = [];
        let releaseNested!: () => void;
        const nestedBlock = new Promise<void>((resolve) => { releaseNested = resolve; });
        let startDetached!: () => void;
        const detachedStart = new Promise<void>((resolve) => { startDetached = resolve; });
        let nested!: Promise<void>;
        let detached!: Promise<void>;

        const outerRead = withContestTeamReadBoundary('system', contestId, async () => {
            nested = withContestTeamReadBoundary('system', contestId, async () => {
                order.push('nested-read');
                await nestedBlock;
            });
            detached = detachedStart.then(() => withContestTeamBoundary('system', contestId, async () => {
                order.push('detached-write');
            }, 'write'));
        });
        await new Promise<void>((resolve) => setImmediate(resolve));

        let releaseWriter!: () => void;
        const writerBlock = new Promise<void>((resolve) => { releaseWriter = resolve; });
        const writer = withContestTeamBoundary('system', contestId, async () => {
            order.push('writer');
            await writerBlock;
        }, 'write');

        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['nested-read']);

        releaseNested();
        await outerRead;
        await nested;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['nested-read', 'writer']);

        // Detached task spawned inside the expired read boundary may now request write without upgrade error,
        // and must wait behind the active writer.
        startDetached();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(order).to.deep.equal(['nested-read', 'writer']);

        releaseWriter();
        await Promise.all([writer, detached]);
        expect(order).to.deep.equal(['nested-read', 'writer', 'detached-write']);
    });
});
