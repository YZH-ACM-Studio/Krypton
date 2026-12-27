import { createHash } from 'node:crypto';
import { Logger } from '@hydrooj/utils';
import type { ProblemDict } from '../interface';
import problem from '../model/problem';
import db from '../service/db';
import { paperAttachmentName, paperFileBase, type TeachPaperScope } from './teach-paper-statement';

const logger = new Logger('issued-paper-files');

interface FileSource {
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

function bindContent(content: PaperContent, base: string, source: FileSource | undefined, versions: Map<string, string | undefined>) {
    let unverified = false;
    const prefix = `${base}file/`;
    const bind = (text: string) => text.replaceAll(prefix, (_, offset: number) => {
        const name = paperAttachmentName(text, offset, prefix);
        const file = source?.additional_file?.find((entry) => entry.name === name);
        const stored = source && file && versions.get(paperFilePath(source, file.name));
        if (!source || typeof file?.etag !== 'string' || !file.etag.trim() || !stored?.trim()) {
            // A legacy attachment without a version must not block the student from opening a paper.
            unverified = true;
            return `${base}edition/unverified/file/`;
        }
        return `${base}edition/${paperFileEdition(source, file.name, file.etag, stored)}/file/`;
    });
    content.statement = bind(content.statement);
    content.options = content.options?.map(bind) ?? null;
    return unverified;
}

/** Bind only attachments actually used by the public statement. Group reference reads by source domain. */
export async function bindIssuedPaperFiles(
    domainId: string, scope: TeachPaperScope, docs: ProblemDict, contents: Map<number, PaperContent>,
) {
    const used = new Map<number, string>();
    const references = new Map<string, Set<number>>();
    for (const [pid, content] of contents) {
        const base = paperFileBase(scope, pid);
        const prefix = `${base}file/`;
        if (!content.statement.includes(prefix) && !content.options?.some((option) => option.includes(prefix))) continue;
        used.set(pid, base);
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
    const paths = new Set<string>();
    for (const pid of used.keys()) {
        const ref = docs[pid].reference;
        const source = ref ? sources.get(ref.domainId)?.[ref.pid] : docs[pid];
        const verified = source && source.domainId === (ref?.domainId ?? domainId) && source.docId === (ref?.pid ?? pid);
        if (!verified) continue;
        resolved.set(pid, source);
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
