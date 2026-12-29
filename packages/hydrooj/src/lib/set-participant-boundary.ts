import { AsyncLocalStorage } from 'node:async_hooks';
import type { ObjectId } from 'mongodb';

const tails = new Map<string, Promise<void>>();
interface Ownership {
    active: boolean;
    nested: number;
    idle?: () => void;
}
const owned = new AsyncLocalStorage<ReadonlyMap<string, Ownership>>();

export function participantKey(uid: number, contestTeamId?: ObjectId | null): string {
    return contestTeamId ? `t:${contestTeamId.toHexString()}` : `u:${uid}`;
}

/** Serialize answer, score and correction writes for one formal participant. */
export async function withSetParticipantBoundary<T>(
    domainId: string,
    tid: ObjectId | string,
    participant: string,
    work: () => Promise<T>,
): Promise<T> {
    const key = JSON.stringify([domainId, tid.toString(), participant]);
    const inherited = owned.getStore()?.get(key);
    if (inherited?.active) {
        inherited.nested++;
        try {
            return await work();
        } finally {
            inherited.nested--;
            if (!inherited.nested) inherited.idle?.();
        }
    }
    const previous = tails.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    tails.set(key, current);
    if (previous) await previous;
    const ownership: Ownership = { active: true, nested: 0 };
    try {
        return await owned.run(new Map([...(owned.getStore() ?? []), [key, ownership]]), work);
    } finally {
        while (ownership.nested) await new Promise<void>((resolve) => { ownership.idle = resolve; });
        ownership.active = false;
        release();
        if (tails.get(key) === current) tails.delete(key);
    }
}

/**
 * Session changes and recovery writes share one student key across contests and teams.
 * Acquire this after any contest and participant boundaries. Never wait on Vigil while holding it.
 */
export function withVigilIdentity<T>(domainId: string, uid: number, work: () => Promise<T>) {
    return withSetParticipantBoundary(domainId, 'vigil:identity', participantKey(uid), work);
}
