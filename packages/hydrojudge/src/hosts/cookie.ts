const COOKIE_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseCookieHeader(raw: string): Map<string, string> {
    const pairs = new Map<string, string>();
    for (const part of raw.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const name = trimmed.slice(0, eq).trim();
        if (!name) continue;
        pairs.set(name, trimmed.slice(eq + 1).trim());
    }
    return pairs;
}

/**
 * Split a comma-joined `Set-Cookie` header string into individual `Set-Cookie`
 * entries without breaking on commas inside `Expires=<Weekday>, DD Mon YYYY ...`
 * dates or cookie values.
 */
export function splitSetCookieHeader(header: string): string[] {
    const cookies: string[] = [];
    let pos = 0;
    let start = 0;

    const skipWhitespace = (idx: number): number => {
        while (idx < header.length && (header[idx] === ' ' || header[idx] === '\t')) idx += 1;
        return idx;
    };

    while (pos < header.length) {
        start = pos;
        let separatorFound = false;

        while (pos < header.length) {
            if (header[pos] === ',') {
                const lastComma = pos;
                pos = skipWhitespace(pos + 1);
                const nextStart = pos;

                while (pos < header.length && header[pos] !== '=' && header[pos] !== ';' && header[pos] !== ',') {
                    pos += 1;
                }

                if (pos < header.length && header[pos] === '=') {
                    const candidateName = header.slice(nextStart, pos).trim();
                    if (COOKIE_TOKEN_RE.test(candidateName)) {
                        separatorFound = true;
                        const segment = header.slice(start, lastComma).trim();
                        if (segment) cookies.push(segment);
                        pos = nextStart;
                        break;
                    }
                }
                pos = lastComma + 1;
            } else {
                pos += 1;
            }
        }

        if (!separatorFound) {
            const tail = header.slice(start).trim();
            if (tail) cookies.push(tail);
            break;
        }
    }

    return cookies;
}

function parseSetCookieEntry(entry: string, nowMs: number): { name: string; value: string; expired: boolean } | null {
    const segments = entry.split(';');
    const nameValue = segments[0]?.trim();
    if (!nameValue) return null;
    const eq = nameValue.indexOf('=');
    if (eq <= 0) return null;
    const name = nameValue.slice(0, eq).trim();
    if (!name || !COOKIE_TOKEN_RE.test(name)) return null;
    const value = nameValue.slice(eq + 1).trim();

    // Per RFC 6265 §5.2/§5.3, Max-Age takes precedence over Expires when both are valid.
    let maxAgeExpired: boolean | null = null;
    let expiresExpired: boolean | null = null;
    for (let i = 1; i < segments.length; i += 1) {
        const attr = segments[i].trim();
        if (!attr) continue;
        const attrEq = attr.indexOf('=');
        if (attrEq <= 0) continue;
        const attrName = attr.slice(0, attrEq).trim().toLowerCase();
        const attrVal = attr.slice(attrEq + 1).trim();
        if (attrName === 'max-age') {
            if (/^-?\d+$/.test(attrVal)) {
                const seconds = Number(attrVal);
                if (Number.isFinite(seconds)) {
                    maxAgeExpired = seconds <= 0;
                }
            }
        } else if (attrName === 'expires') {
            const parsedMs = Date.parse(attrVal);
            if (Number.isFinite(parsedMs)) {
                expiresExpired = parsedMs <= nowMs;
            }
        }
    }

    const expired = maxAgeExpired !== null ? maxAgeExpired : expiresExpired === true;
    return { name, value, expired };
}

export function mergeCookieHeader(
    existing: unknown,
    setCookie: string | string[] | undefined,
    nowMs = Date.now(),
): string {
    const pairs = typeof existing === 'string' && existing ? parseCookieHeader(existing) : new Map<string, string>();
    const entries = Array.isArray(setCookie)
        ? setCookie
        : typeof setCookie === 'string'
            ? splitSetCookieHeader(setCookie)
            : [];
    for (const entry of entries) {
        if (typeof entry !== 'string') continue;
        const parsed = parseSetCookieEntry(entry, nowMs);
        if (!parsed) continue;
        if (!parsed.value || parsed.expired) pairs.delete(parsed.name);
        else pairs.set(parsed.name, parsed.value);
    }
    return Array.from(pairs.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

export function extractSid(cookie: unknown): string | null {
    if (typeof cookie !== 'string' || !cookie) return null;
    const match = cookie.match(/(?:^|;\s*)sid=([^;\s]+)/);
    return match?.[1] || null;
}
