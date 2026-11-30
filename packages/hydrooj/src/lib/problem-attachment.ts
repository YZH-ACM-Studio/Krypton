import { lookup } from 'mime-types';
import { localizeError, NotFoundError } from '../error';
import * as oplog from '../model/oplog';
import storage, { encodeRFC5987ValueChars } from '../model/storage';
import type { Handler } from '../service/server';

export async function sendProblemAttachment(handler: Handler, target: string, filename: string, noDisposition: boolean) {
    let meta: { size?: number };
    let body: unknown;
    try {
        meta = await storage.getMeta(target);
        body = await storage.get(target);
    } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message.includes('Invalid path') || message.startsWith('File not found:')) {
            throw localizeError(new NotFoundError(filename), 'Resource {0} not found.', filename);
        }
        throw error;
    }
    await oplog.log(handler, 'download.problem.single', {
        target,
        size: meta?.size || 0,
    });
    const lookedUp = lookup(filename);
    const contentType = typeof lookedUp === 'string' ? lookedUp : 'application/octet-stream';
    handler.response.body = body;
    handler.response.type = contentType;
    // SVG is an image type that can carry script. Keep it as a download.
    const inline =
        contentType === 'image/png' ||
        contentType === 'image/jpeg' ||
        contentType === 'image/gif' ||
        contentType === 'image/webp' ||
        contentType === 'image/bmp' ||
        contentType === 'application/pdf';
    if (!noDisposition && !inline) {
        handler.response.disposition = `attachment; filename="${encodeRFC5987ValueChars(filename)}"`;
    }
    handler.response.addHeader('X-Content-Type-Options', 'nosniff');
    handler.response.addHeader('Cache-Control', 'private, max-age=300');
}
