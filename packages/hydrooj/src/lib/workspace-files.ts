import type { ObjectId } from 'mongodb';
import type { WorkspaceEdition } from './issued-workspace';
import { projectStudentPdict } from './student-pdict';
import {
    encodeStatementFilename, mapStatementLanguages, rewriteProblemFileLinks, rewriteStatementDescriptors, statementFileOrigins, statementFileSearch,
} from './teach-paper-statement';

interface FileHost {
    url(name: string, params: Record<string, unknown>): string;
    domain: { _id: string };
}

type FileEdition = Pick<WorkspaceEdition, 'views' | 'paperVersion'>;

/** The URL names the question on this paper. Only the download handler may resolve the underlying source and version. */
export function projectWorkspaceFileUrls(
    host: FileHost, pdoc: Record<string, unknown>, tid: ObjectId | string | null, practice = false, edition?: FileEdition, origins?: readonly string[],
) {
    const docId = Number(pdoc.docId);
    const issued = edition?.views?.get(docId);
    if (issued && !edition?.paperVersion) throw new TypeError('workspace_file_version_missing');
    if (tid === null && (practice || edition?.paperVersion)) throw new TypeError('workspace_file_scope_invalid');
    const source = {
        docId,
        domainId: host.domain._id,
        displayPid: issued ? issued.displayPid : typeof pdoc.pid === 'string' ? pdoc.pid : undefined,
        attachments: issued?.fileEditions
            ? Array.from(issued.fileEditions.keys(), (name) => ({ name }))
            : Array.isArray(pdoc.additional_file) ? pdoc.additional_file : [],
        origins: issued?.origins ?? origins,
    };
    let base: string | undefined;
    const rewrite = (text: string) => rewriteProblemFileLinks(text, source, (url, filename) => {
        if (!base) {
            const placeholder = 'KRYPTONFILEPH';
            const path = practice
                ? host.url('set_practice_file', { tid, pid: docId, filename: placeholder })
                : host.url('problem_file_download', { pid: docId, filename: placeholder });
            if (!path.endsWith(placeholder)) throw new TypeError('workspace_file_route_invalid');
            base = path.slice(0, -placeholder.length);
        }
        const file = base + encodeStatementFilename(filename);
        const { query, hash } = statementFileSearch(url);
        if (!practice && tid !== null) query.set('tid', String(tid));
        // After a contest, the original workspace and the correction page can coexist under the same tid.
        if (issued) query.set('issued', '1');
        if (edition?.paperVersion) query.set('paperVersion', edition.paperVersion);
        return file + (query.size ? `?${query}` : '') + hash;
    });

    // Issued descriptors may be shared by multiple views. Only change the response copy.
    if (typeof pdoc.content === 'string') pdoc.content = mapStatementLanguages(pdoc.content, rewrite);
    rewriteStatementDescriptors(pdoc, rewrite);
    if (issued) {
        delete pdoc.reference;
        delete pdoc.additional_file;
        delete pdoc.data;
    }
}

export async function projectAndAbsolutizeStudentPdict(
    handler: FileHost, pdict: Record<string | number, Record<string, unknown>>, tid: ObjectId | string | null, practice = false, edition?: FileEdition,
) {
    const projected = projectStudentPdict(pdict, edition?.views);
    const problems = Object.values(projected);
    const origins = edition?.views ? undefined : await statementFileOrigins(handler.domain._id, problems);
    for (const pdoc of problems) projectWorkspaceFileUrls(handler, pdoc, tid, practice, edition, origins);
    return projected;
}
