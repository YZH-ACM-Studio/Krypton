import type { ObjectId } from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';

export type ContestTeamBoundaryMode = 'read' | 'write';

interface BoundaryWaiter {
    mode: ContestTeamBoundaryMode;
    start: () => void;
}

interface BoundaryState {
    activeReaders: number;
    activeWriter: boolean;
    queue: BoundaryWaiter[];
}

interface Ownership {
    active: boolean;
    mode: ContestTeamBoundaryMode;
    nested: number;
    idle?: () => void;
}

const contestTeamBoundaryStates = new Map<string, BoundaryState>();
const owned = new AsyncLocalStorage<ReadonlyMap<string, Ownership>>();

function drainContestTeamBoundary(key: string, state: BoundaryState) {
    if (state.activeWriter) return;
    if (!state.queue.length) {
        if (state.activeReaders === 0) contestTeamBoundaryStates.delete(key);
        return;
    }
    const next = state.queue[0];
    if (next.mode === 'write') {
        if (state.activeReaders > 0) return;
        state.queue.shift();
        state.activeWriter = true;
        next.start();
        return;
    }
    while (state.queue.length && state.queue[0].mode === 'read') {
        const reader = state.queue.shift()!;
        state.activeReaders += 1;
        reader.start();
    }
}

/**
 * Coordinates the ContestTeam read/write boundary for one contest using a fair
 * FIFO reentrant read/write lock.
 *
 * This site runs one Hydro application process. Keeping the gate in-process
 * avoids a transaction or lock service while allowing concurrent readers and
 * participant-scoped operations to proceed in parallel without interleaving
 * with exclusive team mutations, mode transitions, or recalculations.
 */
export async function withContestTeamBoundary<T>(
    domainId: string,
    contestId: ObjectId,
    work: () => Promise<T>,
    mode: ContestTeamBoundaryMode = 'write',
): Promise<T> {
    const key = `${domainId}:${contestId.toHexString()}`;
    const inherited = owned.getStore()?.get(key);
    if (inherited?.active) {
        if (mode === 'write' && inherited.mode === 'read') {
            throw new Error('contest_team_boundary_upgrade_forbidden');
        }
        inherited.nested += 1;
        try {
            return await work();
        } finally {
            inherited.nested -= 1;
            if (!inherited.nested) {
                const notify = inherited.idle;
                inherited.idle = undefined;
                notify?.();
            }
        }
    }

    let state = contestTeamBoundaryStates.get(key);
    if (!state) {
        state = { activeReaders: 0, activeWriter: false, queue: [] };
        contestTeamBoundaryStates.set(key, state);
    }

    const canEnterImmediately =
        mode === 'read'
            ? !state.activeWriter && state.queue.length === 0
            : !state.activeWriter && state.activeReaders === 0 && state.queue.length === 0;

    if (canEnterImmediately) {
        if (mode === 'read') state.activeReaders += 1;
        else state.activeWriter = true;
    } else {
        await new Promise<void>((resolve) => {
            state!.queue.push({ mode, start: resolve });
        });
    }

    const ownership: Ownership = { active: true, mode, nested: 0 };
    try {
        return await owned.run(new Map([...(owned.getStore() ?? []), [key, ownership]]), work);
    } finally {
        while (ownership.nested > 0) {
            await new Promise<void>((resolve) => {
                ownership.idle = resolve;
            });
        }
        ownership.active = false;
        if (mode === 'read') state.activeReaders -= 1;
        else state.activeWriter = false;
        drainContestTeamBoundary(key, state);
    }
}

export function withContestTeamReadBoundary<T>(domainId: string, contestId: ObjectId, work: () => Promise<T>): Promise<T> {
    return withContestTeamBoundary(domainId, contestId, work, 'read');
}
