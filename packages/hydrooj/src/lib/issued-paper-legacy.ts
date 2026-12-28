import type { ProblemDict } from '../interface';
import { paperFileEdition, resolvePaperFileSources } from './issued-paper-files';
import { paperFileBase, type TeachPaperScope } from './teach-paper-statement';

/** Reproduce the original Word text for comparison only. Its literal replacements also applied inside code. */
export function wordOnlyStatementFiles(scope: TeachPaperScope, pid: number) {
    const prefix = `${paperFileBase(scope, pid)}file/`;
    return (text: string) => text.replaceAll('file://', prefix)
        .replaceAll(`](./${pid}/file/`, `](${prefix}`)
        .replaceAll(`](/p/${pid}/file/`, `](${prefix}`);
}

/** Word-only editions matched the longest catalog name and recorded only the catalog ETag, even for physical copies. */
export async function bindWordOnlyPaperFiles(
    domainId: string, scope: TeachPaperScope, docs: ProblemDict,
    contents: Map<number, { statement: string; options: string[] | null }>,
) {
    const used = new Map<number, string>();
    for (const [pid, { statement, options }] of contents) {
        const base = paperFileBase(scope, pid);
        const prefix = `${base}file/`;
        if (statement.includes(prefix) || options?.some((option) => option.includes(prefix))) used.set(pid, base);
    }
    const sources = await resolvePaperFileSources(domainId, docs, [...used.keys()]);
    for (const [pid, base] of used) {
        const source = sources.get(pid);
        const files = Array.isArray(source?.additional_file)
            ? source.additional_file.filter((file) => typeof file?.name === 'string' && file.name)
                .sort((a, b) => b.name.length - a.name.length) : [];
        const prefix = `${base}file/`;
        const bind = (text: string) => text.replaceAll(prefix, (_, offset: number) => {
            const start = offset + prefix.length;
            const file = files.find(({ name }) => text.startsWith(name, start) || text.startsWith(encodeURIComponent(name), start));
            const version = source && typeof file?.etag === 'string' && file.etag.trim()
                ? paperFileEdition(source, file.name, file.etag) : 'unverified';
            return `${base}edition/${version}/file/`;
        });
        const content = contents.get(pid)!;
        content.statement = bind(content.statement);
        content.options = content.options?.map(bind) ?? null;
    }
}
