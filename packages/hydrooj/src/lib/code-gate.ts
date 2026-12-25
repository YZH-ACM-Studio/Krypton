export type CodeGateKey = string | { toHexString(): string };

function normalizeGateKey(key: CodeGateKey): string {
    const resolved = typeof key === 'string' ? key : key.toHexString();
    if (!resolved) throw new TypeError('code_gate_key_invalid');
    return resolved;
}

/**
 * Creates an isolated per-key in-process async gate that serializes concurrent
 * operations sharing the same key while allowing distinct keys to run in parallel.
 */
export function createKeyedGate(): <T>(key: CodeGateKey, work: () => Promise<T>) => Promise<T> {
    const gates = new Map<string, Promise<unknown>>();
    return async function withKeyedGate<T>(key: CodeGateKey, work: () => Promise<T>): Promise<T> {
        const normalizedKey = normalizeGateKey(key);
        const previous = gates.get(normalizedKey) || Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        const chained = previous.then(
            () => current,
            () => current,
        );
        gates.set(normalizedKey, chained);
        await previous.catch(() => undefined);
        try {
            return await work();
        } finally {
            release();
            if (gates.get(normalizedKey) === chained) gates.delete(normalizedKey);
        }
    };
}

/** Shared per-code serialization gate for redemption codes and teach share codes. */
export const withCodeGate = createKeyedGate();
