import { Readable } from 'stream';
import { lookup } from 'mime-types';
import { localizeError, NotFoundError, ProblemStructureConflictError } from '../error';
import * as oplog from '../model/oplog';
import storage, { encodeRFC5987ValueChars } from '../model/storage';
import type { Handler } from '../service/server';
import type { FileSource } from './issued-paper-files';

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

const ACTIVE_SCRIPT_MIME_TYPES = new Set([
    'image/svg+xml',
    'text/html',
    'application/xhtml+xml',
    'application/xml',
    'text/xml',
    'text/javascript',
    'application/javascript',
    'application/x-javascript',
    'application/ecmascript',
    'text/ecmascript',
]);
const ACTIVE_SCRIPT_EXTENSION_RE = /\.(?:svg|svgz|html|htm|xhtml|xml|js|mjs|cjs)$/i;

export function isActiveScriptAttachment(filename: string, contentType: string): boolean {
    const normalizedType = contentType.split(';')[0].trim().toLowerCase();
    if (ACTIVE_SCRIPT_MIME_TYPES.has(normalizedType) || normalizedType.includes('javascript')) return true;
    return ACTIVE_SCRIPT_EXTENSION_RE.test(filename.trim());
}

export function attachmentVersionConflict(pid: number) {
    return localizeError(new ProblemStructureConflictError(pid), '题目 {0} 的原卷图片已变更或缺少版本信息，无法读取。', pid);
}

/** Both the student's paper and Word resolve the version against the authorized source, then open that exact object. */
export async function sendPaperAttachment(
    handler: Handler, source: FileSource, pid: number, filename: string, edition?: string, noDisposition = false,
) {
    const { paperFileEdition, paperFilePath } = require('./issued-paper-files') as typeof import('./issued-paper-files');
    const file = source.additional_file?.find((item) => item.name === filename);
    if (!file) {
        if (edition !== undefined) throw attachmentVersionConflict(pid);
        throw localizeError(new NotFoundError(filename), 'File {0} not found.', filename);
    }
    const path = paperFilePath(source, filename);
    let version: { pid: number; etag: string } | undefined;
    if (edition !== undefined) {
        if (!file.etag?.trim() || !/^[a-f0-9]{64}$/.test(edition)) throw attachmentVersionConflict(pid);
        let etag = file.etag;
        if (paperFileEdition(source, filename, etag) !== edition) {
            const stored = await storage.getMeta(path);
            if (!stored?.etag || paperFileEdition(source, filename, etag, stored.etag) !== edition) throw attachmentVersionConflict(pid);
            etag = stored.etag;
        }
        version = { pid, etag };
    }
    await sendProblemAttachment(handler, path, filename, noDisposition, version);
    handler.response.addHeader('Cache-Control', 'private, no-store');
}

export async function sendProblemAttachment(
    handler: Handler, target: string, filename: string, noDisposition: boolean, version?: { pid: number; etag: string },
) {
    let meta: { size?: number } | null;
    let body: unknown;
    try {
        if (version) {
            const file = await storage.getByEtag(target, version.etag);
            if (!file) throw attachmentVersionConflict(version.pid);
            meta = file;
            body = file.body;
        } else {
            meta = await storage.getMeta(target);
            body = await storage.get(target);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message.includes('Invalid path') || message.startsWith('File not found:')) {
            if (version) throw attachmentVersionConflict(version.pid);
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
        const activeScript = isActiveScriptAttachment(filename, contentType);
        if (activeScript) {
            handler.response.type = 'application/octet-stream';
            handler.response.disposition = `attachment; filename="${encodeRFC5987ValueChars(filename)}"`;
            handler.response.addHeader('Content-Security-Policy', 'sandbox');
        } else {
            handler.response.type = contentType;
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
        }
        handler.response.addHeader('X-Content-Type-Options', 'nosniff');
        handler.response.addHeader('Cache-Control', 'private, max-age=300');
        handler.response.body = body;
    } catch (error) {
        destroyStreamSafely(body);
        throw error;
    }
}
