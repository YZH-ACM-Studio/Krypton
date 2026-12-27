import type { FileInfo } from '@hydrooj/common/types';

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
