// UserModel.coll student-mirror writes serialize per UID as the innermost leaf lock.
// Lock order invariant across krypton-userbind:
//   withConflictGate (optional) -> withStudentWrites -> withUserMirrorWrites
// Never acquire withStudentWrites or withConflictGate inside withUserMirrorWrites.
const pending = new Map<number, Promise<void>>();

export async function acquireUserMirrorWrites(uids: readonly number[]) {
    const keys = Array.from(new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))).sort((a, b) => a - b);
    if (keys.length === 0) return () => undefined;
    const previous = new Set<Promise<void>>();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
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

export async function withUserMirrorWrites<T>(uids: readonly number[], write: () => Promise<T>): Promise<T> {
    const release = await acquireUserMirrorWrites(uids);
    try {
        return await write();
    } finally {
        release();
    }
}
