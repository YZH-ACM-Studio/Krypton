import { isPlainObject } from './object-guards';

export function fail(reason = 'invalid_vigil_payload'): never {
    throw new TypeError(reason);
}

export function record(value: unknown, required: string, optional = '') {
    if (!isPlainObject(value)) return fail();
    const fields = required.split(' ');
    const allowed = new Set([...fields, ...optional.split(' ').filter(Boolean)]);
    if (fields.some((key) => !Object.hasOwn(value, key))
        || Object.keys(value).some((key) => !allowed.has(key) || value[key] === undefined)) return fail();
    return value;
}

export function choice<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
    if (typeof value !== 'string' || !allowed.includes(value)) return fail();
    return value;
}

export function int(value: unknown, max = Number.MAX_SAFE_INTEGER, min = 1) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fail();
}

export function bool(value: unknown) {
    return typeof value === 'boolean' ? value : fail();
}

export function id(value: unknown) {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value) ? value : fail();
}

export function label(value: unknown, max: number) {
    return typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0') ? value : fail();
}

export function utc(value: unknown, now?: number) {
    if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(Date.parse(value))
        || new Date(value).toISOString() !== value) return fail();
    if (now !== undefined && (!Number.isFinite(now) || Date.parse(value) <= now)) return fail('expired');
    return value;
}

export function list<T>(value: unknown, map: (v: unknown) => T, max: number, min = 1) {
    if (!Array.isArray(value) || value.length < min || value.length > max) return fail();
    return Array.from(value, map);
}

export function distinct<T>(items: T[], key: (item: T) => string): T[] {
    if (new Set(items.map(key)).size !== items.length) return fail('duplicate_vigil_item');
    return items;
}

export function dictionary<T>(value: unknown, parse: (raw: unknown) => T): Record<string, T> {
    if (!isPlainObject(value) || Object.keys(value).length > 32) return fail();
    return Object.fromEntries(Object.entries(value).map(([key, raw]) => {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)) return fail();
        return [key, parse(raw)];
    }));
}
