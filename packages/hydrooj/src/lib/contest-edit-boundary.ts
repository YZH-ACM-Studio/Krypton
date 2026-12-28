import type { ObjectId } from 'mongodb';

type BoundaryMode = 'read' | 'write';

interface BoundaryWaiter {
    kind: BoundaryMode;
    start: (waited: boolean) => void;
}

interface BoundaryState {
    activeReaders: number;
    activeWriter: boolean;
    queue: BoundaryWaiter[];
}

const contestEditBoundaryStates = new Map<string, BoundaryState>();
const visibilityWrites = new Map<string, Promise<void>>();

/** Reserve the whole set synchronously after the contest and team gates. Overlapping edits wait in arrival order. */
export async function withContestVisibilityBoundary<T>(
    domainId: string, pids: readonly number[], work: () => Promise<T>,
): Promise<T> {
    if (!pids.length) return work();
    const keys = new Set(pids.map((pid) => `${domainId}:${pid}`));
    const earlier = new Set<Promise<void>>();
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    for (const key of keys) {
        const previous = visibilityWrites.get(key);
        if (previous) earlier.add(previous);
        visibilityWrites.set(key, done);
    }
    try {
        if (earlier.size) await Promise.all(earlier);
        return await work();
    } finally {
        for (const key of keys) {
            if (visibilityWrites.get(key) === done) visibilityWrites.delete(key);
        }
        release();
    }
}

function drainContestEditBoundary(key: string, state: BoundaryState) {
    if (state.activeWriter) return;
    if (!state.queue.length) {
        if (state.activeReaders === 0) contestEditBoundaryStates.delete(key);
        return;
    }
    const next = state.queue[0];
    if (next.kind === 'write') {
        if (state.activeReaders > 0) return;
        state.queue.shift();
        state.activeWriter = true;
        next.start(true);
        return;
    }
    while (state.queue.length && state.queue[0].kind === 'read') {
        const reader = state.queue.shift()!;
        state.activeReaders += 1;
        reader.start(true);
    }
}

async function runContestEditBoundary<T>(
    mode: BoundaryMode,
    domainId: string,
    contestId: ObjectId | string,
    work: (waited: boolean) => Promise<T>,
): Promise<T> {
    const key = `${domainId}:${contestId.toString()}`;
    let state = contestEditBoundaryStates.get(key);
    if (!state) {
        state = { activeReaders: 0, activeWriter: false, queue: [] };
        contestEditBoundaryStates.set(key, state);
    }

    let waited = false;
    const canEnterImmediately =
        mode === 'read'
            ? !state.activeWriter && state.queue.length === 0
            : !state.activeWriter && state.activeReaders === 0 && state.queue.length === 0;

    if (canEnterImmediately) {
        if (mode === 'read') state.activeReaders += 1;
        else state.activeWriter = true;
    } else {
        waited = await new Promise<boolean>((resolve) => {
            state!.queue.push({ kind: mode, start: resolve });
        });
    }

    try {
        return await work(waited);
    } finally {
        if (mode === 'read') state.activeReaders -= 1;
        else state.activeWriter = false;
        drainContestEditBoundary(key, state);
    }
}

export async function withContestEditBoundary<T>(
    domainId: string,
    contestId: ObjectId | string,
    work: (waited: boolean) => Promise<T>,
    mode: BoundaryMode = 'write',
): Promise<T> {
    return runContestEditBoundary(mode, domainId, contestId, work);
}

export async function withContestEditReadBoundary<T>(
    domainId: string,
    contestId: ObjectId | string,
    work: (waited: boolean) => Promise<T>,
): Promise<T> {
    return runContestEditBoundary('read', domainId, contestId, work);
}
