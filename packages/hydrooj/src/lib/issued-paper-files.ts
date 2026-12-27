import { createHash } from 'node:crypto';
import { Logger } from '@hydrooj/utils';
import type { ProblemDict } from '../interface';
import problem from '../model/problem';
import { paperFileBase, type TeachPaperScope } from './teach-paper-statement';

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

/** The issuer's URL contains only an opaque version, never a reference's source domain or storage key. */
export function paperFileEdition(source: Pick<FileSource, 'domainId' | 'docId'>, name: string, etag: string): string {
    return createHash('sha256').update(JSON.stringify([source.domainId, source.docId, name, etag])).digest('hex');
}

function bindContent(content: PaperContent, base: string, source: FileSource | undefined) {
    const files = Array.isArray(source?.additional_file)
        ? source.additional_file.filter((file) => typeof file?.name === 'string' && file.name)
            .sort((a, b) => b.name.length - a.name.length) : [];
    let unverified = false;
    const prefix = `${base}file/`;
    const bind = (text: string) => text.replaceAll(prefix, (_, offset: number) => {
        const start = offset + prefix.length;
        const file = files.find(({ name }) => text.startsWith(name, start) || text.startsWith(encodeURIComponent(name), start));
        if (!source || typeof file?.etag !== 'string' || !file.etag.trim()) {
            // A legacy attachment without a version must not block the student from opening a paper.
            unverified = true;
            return `${base}edition/unverified/file/`;
        }
        return `${base}edition/${paperFileEdition(source, file.name, file.etag)}/file/`;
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
    for (const [pid, base] of used) {
        const ref = docs[pid].reference;
        const source = ref ? sources.get(ref.domainId)?.[ref.pid] : docs[pid];
        const verified = source && source.domainId === (ref?.domainId ?? domainId) && source.docId === (ref?.pid ?? pid);
        if (bindContent(contents.get(pid)!, base, verified ? source : undefined)) {
            logger.warn('missing attachment version domain=%s tid=%s pid=%d stage=issue', domainId, scope.id, pid);
        }
    }
}
