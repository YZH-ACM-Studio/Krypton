import { createHash } from 'node:crypto';
import { Logger } from '@hydrooj/utils';
import type { ProblemDict } from '../interface';
import problem from '../model/problem';
import db from '../service/db';
import {
    mapPaperLinks, mapStatementLanguages, paperAttachmentName, paperFileBase, paperStatementFiles, type TeachPaperScope,
} from './teach-paper-statement';

const logger = new Logger('issued-paper-files');

export interface FileSource {
    domainId: string;
    docId: number;
    additional_file?: { name: string; etag?: string }[];
}

interface PaperContent {
    statement: string;
    options: string[] | null;
}

export function paperFilePath(source: FileSource, name: string) {
    return `problem/${source.domainId}/${source.docId}/additional_file/${name}`;
}

/** Earlier physical clones kept the source ETag. Bind both versions in that case and preserve existing matching editions. */
export function paperFileEdition(source: FileSource, name: string, etag: string, stored = etag): string {
    const identity = [source.domainId, source.docId, name, etag];
    if (stored !== etag) identity.push(stored);
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function projectEditions(
    content: PaperContent, base: string, edition: (name: string | null) => string, normalize?: (text: string) => string,
): PaperContent {
    const prefix = `${base}file/`;
    const bind = (text: string) => {
        const normalized = normalize ? normalize(text) : text;
        if (!normalized.includes(prefix)) return normalized;
        return mapPaperLinks(normalized, (url) => {
            if (!url.startsWith(prefix)) return url;
            return `${base}edition/${edition(paperAttachmentName(url, prefix))}/file/${url.slice(prefix.length)}`;
        });
    };
    let changed = false;
    const statement = mapStatementLanguages(content.statement, (text) => {
        const result = bind(text);
        if (result !== text) changed = true;
        return result;
    });
    return { statement: changed ? statement : content.statement, options: content.options?.map(bind) ?? null };
}

function bindContent(content: PaperContent, base: string, source: FileSource | undefined, versions: Map<string, string | undefined>) {
    let unverified = false;
    const bound = projectEditions(content, base, (name) => {
        const file = source?.additional_file?.find((entry) => entry.name === name);
        const stored = source && file && versions.get(paperFilePath(source, file.name));
        if (!source || typeof file?.etag !== 'string' || !file.etag.trim() || !stored?.trim()) {
            // A legacy attachment without a version must not block the student from opening a paper.
            unverified = true;
            return 'unverified';
        }
        return paperFileEdition(source, file.name, file.etag, stored);
    });
    Object.assign(content, bound);
    return unverified;
}

/** A previously unbound link can use only evidence from the same question on this issued paper. */
export function restorePaperFileLinks(scope: TeachPaperScope, pid: number, content: PaperContent): PaperContent {
    const base = paperFileBase(scope, pid);
    let versions: Map<string, string> | undefined;
    let unverified = false;
    const projected = projectEditions(content, base, (name) => {
        versions ??= readPaperFileEditions(content.statement, content.options, base);
        const version = name && versions.get(name);
        if (!version || version === 'unverified') unverified = true;
        return version || 'unverified';
    }, paperStatementFiles(scope, pid));
    if (unverified) logger.warn('missing attachment version domain=%s tid=%s pid=%d stage=restore', scope.domainId, scope.id, pid);
    return projected;
}

/** Project the same filename/version pairs for student attachment reads as for Word. */
export function readPaperFileEditions(statement: string, options: string[] | null, base: string) {
    const editions = new Map<string, string>();
    const read = (text: string) => mapPaperLinks(text, (url) => {
        if (!url.startsWith(base)) return url;
        const match = /^edition\/([a-f0-9]{64}|unverified)\/file\//.exec(url.slice(base.length));
        if (!match) return url;
        const name = paperAttachmentName(url, base + match[0]);
        if (!name) return url;
        const prior = editions.get(name);
        editions.set(name, prior && prior !== match[1] ? 'unverified' : match[1]);
        return url;
    });
    mapStatementLanguages(statement, read);
    options?.forEach(read);
    return editions;
}

/** Read references through the authorized problem list and group lookups by source domain. */
export async function resolvePaperFileSources(
    domainId: string, docs: ProblemDict, pids: number[],
) {
    const references = new Map<string, Set<number>>();
    for (const pid of pids) {
        const ref = docs[pid].reference;
        if (!ref) continue;
        const ids = references.get(ref.domainId) ?? new Set<number>();
        ids.add(ref.pid);
        references.set(ref.domainId, ids);
    }
    const sources = new Map<string, ProblemDict>();
    await Promise.all(Array.from(references, async ([domain, ids]) => {
        sources.set(domain, await problem.getList(domain, [...ids], true, false, ['domainId', 'docId', 'additional_file'], true));
    }));
    const resolved = new Map<number, FileSource>();
    for (const pid of pids) {
        const ref = docs[pid].reference;
        const source = ref ? sources.get(ref.domainId)?.[ref.pid] : docs[pid];
        const verified = source && source.domainId === (ref?.domainId ?? domainId) && source.docId === (ref?.pid ?? pid);
        if (!verified) continue;
        resolved.set(pid, source);
    }
    return resolved;
}

/** Bind only attachments actually used by the public statement. */
export async function bindIssuedPaperFiles(
    domainId: string, scope: TeachPaperScope, docs: ProblemDict, contents: Map<number, PaperContent>,
) {
    const used = new Map<number, string>();
    for (const [pid, content] of contents) {
        const base = paperFileBase(scope, pid);
        const prefix = `${base}file/`;
        if (content.statement.includes(prefix) || content.options?.some((option) => option.includes(prefix))) used.set(pid, base);
    }
    const resolved = await resolvePaperFileSources(domainId, docs, [...used.keys()]);
    const paths = new Set<string>();
    for (const source of resolved.values()) {
        for (const file of source.additional_file ?? []) paths.add(paperFilePath(source, file.name));
    }
    const versions = new Map<string, string | undefined>();
    if (paths.size) {
        const files = await db.collection('storage').find({ path: { $in: [...paths] }, autoDelete: null },
            { projection: { path: 1, etag: 1 } }).toArray();
        for (const { path, etag } of files) versions.set(path, versions.has(path) ? undefined : etag);
    }
    for (const [pid, base] of used) {
        if (bindContent(contents.get(pid)!, base, resolved.get(pid), versions)) {
            logger.warn('missing attachment version domain=%s tid=%s pid=%d stage=issue', domainId, scope.id, pid);
        }
    }
}
