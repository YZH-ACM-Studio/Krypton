import { isRecord, letterLabel, paperLinkAt, type TeachType } from '@hydrooj/common';
import type { ProblemConfig } from '../interface';

export interface TeachPaperScope {
    type: TeachType;
    id: string;
    domainId?: string;
    displayPid?: string;
    attachments?: readonly { name: string }[];
    pathDomain?: string;
    origins?: readonly string[];
}

// HTML print links include their path domain. The Word renderer adds it to domain-neutral stored statements.
export function paperFileBase(scope: TeachPaperScope, pid: number) {
    const root = scope.pathDomain ? `/d/${encodeURIComponent(scope.pathDomain)}` : '';
    return `${root}/teach/${scope.type}/${scope.id}/paper/${pid}/`;
}

/** Only configured site and domain origins can identify absolute links to a bank problem. */
export async function paperFileOrigins(domainId: string): Promise<string[]> {
    // The statement formatter is also loaded by the problem model. Resolve domain services only for absolute links.
    const { default: system } = require('../model/system') as typeof import('../model/system');
    const { default: domain } = require('../model/domain') as typeof import('../model/domain');
    const address = system.get('server.url');
    const site = /^https?:\/\//i.test(address) ? new URL(address) : null;
    const origins = new Set<string>();
    if (site) origins.add(site.origin);
    const host = (await domain.get(domainId))?.host;
    for (const item of (typeof host === 'string' ? [host] : host ?? [])) {
        const bound = new URL(/^https?:\/\//i.test(item) ? item : `${site?.protocol ?? 'https:'}//${item}`);
        origins.add(bound.origin);
    }
    return [...origins];
}

export function hasAbsolutePaperLink(value: unknown): boolean {
    if (typeof value === 'string') return /(?<!:)(?:https?:)?\/\/[^/\s]+\/(?:d\/[^/\s]+\/)?p\/[^/\s]+\/file\//i.test(value);
    if (Array.isArray(value)) return value.some(hasAbsolutePaperLink);
    return isRecord(value) && Object.values(value).some(hasAbsolutePaperLink);
}

/** Only unarchived statements need a fresh lookup of the site's configured address and domain hosts. */
export async function statementFileOrigins(domainId: string, docs: readonly { content?: unknown; config?: unknown }[]) {
    return docs.some(({ content, config }) => hasAbsolutePaperLink(content) || hasAbsolutePaperLink(config))
        ? paperFileOrigins(domainId) : undefined;
}

/** Encode a decoded filename once, including Markdown delimiters and HTML quotes. */
export function encodeStatementFilename(filename: string) {
    return encodeURIComponent(filename).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
}

/** Keep display parameters and fragments. The current page supplies the download route and paper identity. */
export function statementFileSearch(url: string) {
    const fragment = url.indexOf('#');
    const beforeHash = fragment === -1 ? url : url.slice(0, fragment);
    const question = beforeHash.indexOf('?');
    const query = new URLSearchParams(question === -1 ? '' : beforeHash.slice(question + 1));
    for (const key of ['domainId', 'pid', 'filename', 'type', 'virtual', 'tid', 'issued', 'paperVersion', 'examAttempt']) query.delete(key);
    return { query, hash: fragment === -1 ? '' : url.slice(fragment) };
}

/** Decode only the filename and do it once, as the download route does. */
export function paperAttachmentName(url: string, prefix: string): string | null {
    try {
        return decodeURIComponent(url.slice(prefix.length).split(/[?#]/, 1)[0]);
    } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return null;
    }
}

function bareUrl(text: string, start: number) {
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
        const c = text[end];
        if (/[\s"'<>]/.test(c)) break;
        if (c === '(') depth++;
        if (c === ')') {
            if (!depth) break;
            depth--;
        }
    }
    return text.slice(start, end);
}

/** Visit actual destinations, including legacy bare file references, without rewriting title text or code. */
export function mapPaperLinks(text: string, change: (url: string, offset: number, bare: boolean) => string) {
    const token = /^[ \t]*(`{3,}(?!`)|~{3,}(?!~))[^\r\n]*|(`+).*?\2|\$[^$\n]+\$|!?\[|<\w|\bfile:\/\/|\/teach\//gim;
    let fence = '';
    let cursor = 0;
    let output = '';
    for (let match = token.exec(text); match; match = token.exec(text)) {
        const [full, mark, code] = match;
        if (mark) {
            if (!fence) fence = mark;
            else if (mark.startsWith(fence) && full.trim() === mark) fence = '';
            continue;
        }
        if (fence || code || full.startsWith('$')) continue;
        const link = paperLinkAt(text, match.index);
        if (!link && full !== 'file://' && full !== '/teach/') continue;
        const start = link?.start ?? match.index;
        const url = link?.url ?? bareUrl(text, start);
        if (!url) continue;
        token.lastIndex = link?.next ?? start + url.length;
        const changed = change(url, start, !link);
        if (changed === url) continue;
        output += text.slice(cursor, start) + changed;
        cursor = start + url.length;
    }
    return output + text.slice(cursor);
}

interface ProblemFileSource extends Pick<TeachPaperScope, 'domainId' | 'displayPid' | 'attachments' | 'origins'> {
    docId: number;
}

function fileLinkPrefix(url: string, source: ProblemFileSource) {
    if (/^file:\/\/[^/\\\s]/.test(url)) return 'file://';
    const bank = /^(?:((?:https?:)?\/\/[^/\\\s?#]+)?(?:\/d\/([^/\s]+))?\/p\/|\.\/)([^/\s]+)\/file\//i.exec(url);
    if (!bank) return null;
    const [prefix, authority, domain, pid] = bank;
    if (authority) {
        if (authority.includes('@') || !source.origins?.some((origin) =>
            URL.canParse(authority, origin) && new URL(authority, origin).origin === origin)) return null;
    }
    const matches = (raw: string, expected?: string) => !!expected && (raw === expected || raw === encodeURIComponent(expected));
    if (domain && !matches(domain, source.domainId)) return null;
    return pid === String(source.docId) || matches(pid, source.displayPid) ? prefix : null;
}

export function rewriteProblemFileLinks(
    text: string, source: ProblemFileSource, prefix: string | ((url: string, filename: string, offset: number) => string),
) {
    return mapPaperLinks(text, (url, offset, bare) => {
        const before = fileLinkPrefix(url, source);
        if (!before) return url;
        const name = paperAttachmentName(url, before);
        if (bare && !source.attachments?.some((item) => item.name === name)) return url;
        if (typeof prefix === 'string') return prefix + url.slice(before.length);
        return name === null ? url : prefix(url, name, offset);
    });
}

/** A question can be shared by multiple views. Rewrite only its student-facing fields on the response copy. */
export function rewriteStatementDescriptors(pdoc: Record<string, unknown>, rewrite: (text: string) => string) {
    const fields = (item: Record<string, unknown>, keys: string[]) => {
        const next = { ...item };
        for (const key of keys) if (typeof item[key] === 'string') next[key] = rewrite(item[key]);
        return next;
    };
    if (isRecord(pdoc.programmingStatementView)) {
        const view = { ...pdoc.programmingStatementView };
        for (const key of ['background', 'description', 'input', 'output', 'hints']) {
            if (isRecord(view[key])) view[key] = fields(view[key], ['content']);
        }
        if (isRecord(view.examples) && Array.isArray(view.examples.items)) {
            view.examples = { ...view.examples, items: view.examples.items.map((item) => fields(item, ['note'])) };
        }
        pdoc.programmingStatementView = view;
    }
    if (isRecord(pdoc.config)) {
        const config = { ...pdoc.config };
        if (Array.isArray(config.questions)) {
            config.questions = config.questions.map((question) => ({
                ...fields(question, ['prompt']),
                ...(question.choices ? { choices: question.choices.map(rewrite) } : {}),
            }));
        }
        if (isRecord(config.options)) {
            config.options = Object.fromEntries(Object.entries(config.options).map(([key, choices]) =>
                [key, Array.isArray(choices) ? choices.map(rewrite) : choices]));
        }
        if (isRecord(config.template) && Array.isArray(config.template.surface)) {
            config.template = { ...config.template, surface: config.template.surface.map((item) =>
                item.type === 'region' ? fields(item, ['title', 'description', 'prompt']) : item) };
        }
        pdoc.config = config;
    }
}

export function paperStatementFiles(scope: TeachPaperScope, pid: number) {
    const prefix = `${paperFileBase(scope, pid)}file/`;
    return (text: string) => rewriteProblemFileLinks(text, { ...scope, docId: pid }, prefix);
}

/** Render only student-visible descriptors. Keep code literals intact when resolving statement attachments. */
export function publicStatement(
    pid: number, content: string, config: Pick<ProblemConfig, 'questions' | 'template'>, scope: TeachPaperScope, showRegionIds = true,
    legacyFiles?: (text: string) => string,
) {
    if (typeof content !== 'string') throw new TypeError(`teach_export_statement_invalid:${pid}`);
    const files = legacyFiles ?? paperStatementFiles(scope, pid);
    const sections: string[] = [];
    const questions = config.questions ?? [];
    const options = questions.length === 1 ? questions[0].choices?.map(files) ?? null : null;
    for (const question of questions) {
        if (question.prompt) sections.push(files(questions.length === 1 ? question.prompt : `${question.key}  ${question.prompt}`));
        if (questions.length > 1 && question.choices) {
            if (!question.prompt) sections.push(question.key);
            sections.push(...question.choices.map((choice, i) => files(`${letterLabel(i)}. ${choice}`)));
        }
    }
    let index = 0;
    for (const block of config.template?.surface ?? []) {
        if (block.type === 'code') sections.push(`\u0060\u0060\u0060\n${block.code}\n\u0060\u0060\u0060`);
        else {
            index++;
            const label = showRegionIds ? block.id : `作答区 ${index}`;
            sections.push(files([`【${label}】`, block.title, block.description, block.prompt].filter(Boolean).join(' ')));
        }
    }
    // Content can be a language map. Keep the language selector in the Word renderer.
    const append = (text: string) => [files(text), ...sections].filter(Boolean).join('\n\n');
    const statement = legacyFiles && !sections.length ? files(content) : mapStatementLanguages(content, append);
    return { statement, options };
}

/** Resolve links inside the original language string, before JSON escapes quotes and line breaks. */
export function mapStatementLanguages(content: string, transform: (text: string) => string): string {
    if (content.trim().startsWith('{') && content.trim().endsWith('}')) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(content);
        } catch (error) {
            // A brace-delimited Markdown statement can also be plain text.
            if (!(error instanceof SyntaxError)) throw error;
        }
        if (isRecord(parsed) && Object.keys(parsed).length && Object.values(parsed).every((value) => typeof value === 'string')) {
            return JSON.stringify(Object.fromEntries(Object.entries(parsed).map(([lang, text]) => [lang, transform(String(text))])));
        }
    }
    return transform(content);
}
