import type { ObjectId } from 'mongodb';

// StudentRecord._id is unique across domains. Reserve an overlapping batch in one
// turn so opposite selection orders cannot deadlock while updating user mirrors.
const pending = new Map<string, Promise<void>>();

export async function acquireStudentWrites(ids: ObjectId[]) {
    const keys = new Set(ids.map((id) => id.toHexString()));
    const previous = new Set<Promise<void>>();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    for (const key of keys) {
        const tail = pending.get(key);
        if (tail) previous.add(tail);
        pending.set(key, current);
    }
    if (previous.size) await Promise.all(previous);
    return () => {
        for (const key of keys) if (pending.get(key) === current) pending.delete(key);
        release();
    };
}

export async function withStudentWrites<T>(ids: ObjectId[], write: () => Promise<T>): Promise<T> {
    const release = await acquireStudentWrites(ids);
    try {
        return await write();
    } finally {
        release();
    }
}
