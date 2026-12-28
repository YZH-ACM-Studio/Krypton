/** Raw URL offsets let the issuer change only the link, preserving titles, HTML and author text. */
interface PaperLink {
    url: string;
    start: number;
    next: number;
    alt: string;
    image: boolean;
}

function titleEnd(source: string, start: number) {
    const quote = source[start];
    for (let i = start + 1; i < source.length; i++) {
        if (source[i] === '\n' || source[i] === '\r') break;
        if (source[i] === quote) return i;
        // An escaped backslash leaves a subsequent quote free to close the title.
        if (source[i] === '\\' && (source[i + 1] === quote || source[i + 1] === '\\')) i++;
    }
    return -1;
}

function markdownLink(source: string, index: number): PaperLink | null {
    const image = source[index] === '!';
    const label = index + (image ? 2 : 1);
    const close = source.indexOf(']', label);
    if (close < 0 || source[close + 1] !== '(') return null;
    let start = close + 2;
    while (source[start] === ' ' || source[start] === '\t') start++;
    let depth = 0;
    let end = start;
    let title = -1;
    // A final, whitespace-separated pair is a title. Parentheses in e.g. "图 (1).png" belong to the URL.
    for (; end < source.length; end++) {
        const char = source[end];
        if (char === '\n' || char === '\r') return null;
        if (!depth && (source[end - 1] === ' ' || source[end - 1] === '\t')) {
            if (char === '"' || char === "'") {
                const quoted = titleEnd(source, end);
                if (quoted > end && /^[ \t]*\)/.test(source.slice(quoted + 1))) {
                    title = end;
                    end = quoted;
                    continue;
                }
            }
            if (char === '(') title = end;
        }
        if (char === '(') depth++;
        else if (char === ')') {
            if (!depth) break;
            depth--;
        } else if (!depth && char !== ' ' && char !== '\t') title = -1;
    }
    if (end === source.length) return null;
    let url = source.slice(start, title < 0 ? end : title).trimEnd();
    if (url.startsWith('<') && url.endsWith('>')) {
        url = url.slice(1, -1);
        start++;
    }
    return { url, start, next: end + 1, alt: source.slice(label, close), image };
}

function htmlLink(source: string, index: number): PaperLink | null {
    const tag = /<(img|a|audio|video|source)(?=\s)/iy;
    tag.lastIndex = index;
    const name = tag.exec(source)?.[1]?.toLowerCase();
    if (!name) return null;
    // Walk attributes instead of matching src inside data-src, alt or another quoted value.
    const attr = /\s+([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>\x60]+)))?/y;
    let cursor = tag.lastIndex;
    let start = -1;
    let url = '';
    let alt = '';
    while (cursor < source.length) {
        attr.lastIndex = cursor;
        const match = attr.exec(source);
        if (!match) break;
        cursor = attr.lastIndex;
        const key = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        if (key === 'alt') alt = value;
        if (key === (name === 'a' ? 'href' : 'src') && start < 0) {
            start = cursor - value.length - (match[4] === undefined ? 1 : 0);
            url = value;
        }
    }
    const close = /\s*\/?>/y;
    close.lastIndex = cursor;
    if (!url || !close.test(source)) return null;
    return { url, start, next: close.lastIndex, alt, image: name === 'img' };
}

/** The Word renderer and issuer must agree on which characters make up the attachment name. */
export function paperLinkAt(source: string, index: number): PaperLink | null {
    if (source[index] === '<') return htmlLink(source, index);
    if (source[index] === '[' || source.startsWith('![', index)) return markdownLink(source, index);
    return null;
}
