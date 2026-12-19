import type { Readable } from 'stream';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';

const logger = new Logger('storage-replacement');

export interface StoredObjectMeta {
    metaData: unknown;
    size: number;
    etag: string;
}

function isMissingUploadSource(file: string | Buffer | Readable, error: unknown): boolean {
    if (typeof file !== 'string' || !error || typeof error !== 'object') return false;
    if ((error as { code?: unknown }).code === 'ENOENT') return true;
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' && message.startsWith('ENOENT:');
}

/**
 * Write and register the replacement object before retiring the previous live rows.
 * Any failure in readMeta, metadata validation, or insertOne cleans up the new orphan
 * blob and leaves existing live rows untouched.
 */
export async function replaceStoredObject(
    file: string | Buffer | Readable,
    writeBlob: () => Promise<void>,
    readMeta: () => Promise<StoredObjectMeta>,
    insert: (meta: StoredObjectMeta) => Promise<void>,
    retirePrevious: () => Promise<void>,
    cleanupBlob?: () => Promise<unknown>,
): Promise<void> {
    try {
        await writeBlob();
    } catch (error) {
        if (isMissingUploadSource(file, error)) {
            throw new ValidationError('file', null, localizedErrorText`The uploaded file is no longer available. Choose it again and retry.`);
        }
        throw error;
    }
    try {
        const meta = await readMeta();
        await insert(meta);
    } catch (error) {
        if (cleanupBlob) {
            try {
                await cleanupBlob();
            } catch (cleanupError) {
                logger.error('Failed to remove orphan storage blob after replacement error: %s', cleanupError);
            }
        }
        throw error;
    }
    await retirePrevious();
}
