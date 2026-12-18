import { Readable } from 'stream';
import { lookup } from 'mime-types';
import { localizeError, NotFoundError } from '../error';
import * as oplog from '../model/oplog';
import storage, { encodeRFC5987ValueChars } from '../model/storage';
import type { Handler } from '../service/server';

function destroyStreamSafely(stream: unknown) {
    if (stream instanceof Readable && !stream.destroyed) {
        if (stream.listenerCount('error') === 0) stream.once('error', () => {});
        stream.destroy();
    }
}

function attachStreamAbortCleanup(handler: Handler, stream: unknown): boolean {
    if (!(stream instanceof Readable)) return true;
    const res = handler.context?.res;
    const req = handler.context?.req;
    if (res?.destroyed || res?.writableEnded || res?.closed || req?.aborted) {
        destroyStreamSafely(stream);
        handler.response.body = null;
        return false;
    }
    const onResClose = () => {
        if (!res?.writableFinished) destroyStreamSafely(stream);
    };
    const onReqAborted = () => {
        destroyStreamSafely(stream);
    };
    const detach = () => {
        res?.off?.('close', onResClose);
        req?.off?.('aborted', onReqAborted);
    };
    res?.once?.('close', onResClose);
    req?.once?.('aborted', onReqAborted);
    stream.once('close', detach);
    stream.once('end', detach);
    stream.once('error', detach);
    return true;
}

export async function sendProblemAttachment(handler: Handler, target: string, filename: string, noDisposition: boolean) {
    let meta: { size?: number } | null;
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
    try {
        await oplog.log(handler, 'download.problem.single', {
            target,
            size: meta?.size || 0,
        });
        const lookedUp = lookup(filename);
        const contentType = typeof lookedUp === 'string' ? lookedUp : 'application/octet-stream';
        if (!attachStreamAbortCleanup(handler, body)) return;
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
        handler.response.body = body;
    } catch (error) {
        destroyStreamSafely(body);
        throw error;
    }
}
