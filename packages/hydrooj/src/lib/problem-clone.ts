import { isRecord } from '@hydrooj/common/object-guards';
import type { FileInfo } from '@hydrooj/common/types';
import { mapStatementLanguages, rewriteProblemFileLinks } from './teach-paper-statement';

interface SourceFiles {
    domainId: string;
    docId: number;
    displayPid?: string;
    origins: readonly string[];
    attachments: readonly { name: string }[];
}

/** The new problem number may differ. Address copied files relative to the new problem. */
export function cloneStatement(source: SourceFiles, content: string, editor: Record<string, unknown>) {
    if (!source.attachments.length) return { content, editor };
    const local = (text: string) => rewriteProblemFileLinks(text, source, 'file://');
    const body = mapStatementLanguages(content, local);
    // Rebuild derived choice descriptors from the editor input. Never rewrite code or answer strings.
    const { main } = editor;
    if (!isRecord(main)) return { content: body, editor };
    let changed = false;
    const publicText = (value: unknown) => {
        if (typeof value !== 'string') return value;
        const next = local(value);
        changed ||= next !== value;
        return next;
    };
    const next = { ...main };
    if (Array.isArray(main.options)) next.options = main.options.map(publicText);
    if (Array.isArray(main.regions)) {
        next.regions = main.regions.map((region) => {
            if (!isRecord(region)) return region;
            const copy = { ...region };
            for (const key of ['title', 'description', 'prompt']) {
                if (Object.hasOwn(copy, key)) copy[key] = publicText(copy[key]);
            }
            return copy;
        });
    }
    return { content: body, editor: changed ? { ...editor, main: next } : editor };
}

export interface ProblemCloneFile {
    name: string;
    path: string;
}

export interface ProblemCloneFileFailure {
    sourceDomainId: string;
    sourceProblemId: number;
    targetDomainId: string;
    targetProblemId: number;
    filename: string;
    error: unknown;
}

export async function copyProblemStorageFiles(input: {
    files: ProblemCloneFile[];
    sourceDomainId: string;
    sourceProblemId: number;
    targetDomainId: string;
    targetProblemId: number;
    targetPrefix: string;
    copy: (sourcePath: string, targetPath: string) => Promise<void>;
    attachments?: {
        files: FileInfo[];
        getMeta: (path: string) => Promise<Partial<Pick<FileInfo, 'etag' | 'size' | 'lastModified'>> | null>;
    };
    onFailure: (failure: ProblemCloneFileFailure) => void;
}): Promise<FileInfo[]> {
    for (const file of input.files) {
        try {
            // Deliberately sequential: stop at the first exact failed file.
            await input.copy(file.path, `${input.targetPrefix}${file.name}`);
        } catch (error) {
            const failure = {
                sourceDomainId: input.sourceDomainId,
                sourceProblemId: input.sourceProblemId,
                targetDomainId: input.targetDomainId,
                targetProblemId: input.targetProblemId,
                filename: file.name,
                error,
            };
            input.onFailure(failure);
            throw new Error(`Problem clone failed while copying ${file.name}`, { cause: error });
        }
    }
    // The local storage version depends on the physical path. Only publish the target's metadata.
    const attachments: FileInfo[] = [];
    if (!input.attachments) return attachments;
    for (const { name } of input.attachments.files) {
        const path = `${input.targetPrefix}additional_file/${name}`;
        const meta = await input.attachments.getMeta(path);
        if (!meta?.etag?.trim() || typeof meta.size !== 'number' || !(meta.lastModified instanceof Date)) {
            throw new Error(`Problem clone missing attachment metadata for ${path}`);
        }
        attachments.push({ _id: name, name, size: meta.size, etag: meta.etag, lastModified: meta.lastModified });
    }
    return attachments;
}
