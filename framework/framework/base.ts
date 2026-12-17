import { PassThrough, Readable, Stream } from 'stream';
import type { Next } from 'koa';
import { HydroRequest, HydroResponse, KoaContext, lookupErrorMessageTranslation, resolveErrorTransport, serializer } from '@hydrooj/framework';
import { SystemError, UserFacingError } from './error';

const pick = <T extends object, K extends keyof T>(obj: T, keys: K[]): Pick<T, K> => {
    const result: Partial<Pick<T, K>> = {};
    for (const key of keys) result[key] = obj[key];
    return result as Pick<T, K>;
};

function safeDestroyStream(target: any, err?: Error) {
    if (!target || typeof target !== 'object') return;
    if (typeof target.abort === 'function') {
        try {
            target.abort();
        } catch {}
    }
    if (typeof target.destroy === 'function' && !target.destroyed) {
        if (typeof target.listenerCount === 'function' && target.listenerCount('error') === 0) {
            target.once('error', () => {});
        }
        if (err) target.destroy(err);
        else target.destroy();
    }
}

function isNativeReadableStream(value: unknown): value is Readable {
    return (
        value instanceof Readable
        || (value instanceof Stream && typeof (value as { pipe?: unknown }).pipe === 'function')
    );
}

function bridgePipeableToPassThrough(source: any): { stream: PassThrough; teardown: (err?: Error) => void } {
    const pass = new PassThrough();
    let tornDown = false;
    let sourceEnded = false;
    const detach = () => {
        source.off?.('error', onSourceError);
        source.off?.('close', onSourceClose);
        source.off?.('end', onSourceEnd);
        pass.off('close', onPassClose);
        pass.off('error', onPassError);
    };
    const teardown = (err?: Error) => {
        if (tornDown) return;
        tornDown = true;
        detach();
        if (typeof source.unpipe === 'function') {
            try {
                source.unpipe(pass);
            } catch {}
        }
        if (!sourceEnded) safeDestroyStream(source);
        safeDestroyStream(pass, err);
    };
    const onSourceError = (err: Error) => {
        teardown(err);
    };
    const onSourceClose = () => {
        if (!pass.writableEnded && !pass.destroyed) teardown();
        else detach();
    };
    const onSourceEnd = () => {
        sourceEnded = true;
        source.off?.('error', onSourceError);
        source.off?.('close', onSourceClose);
        source.off?.('end', onSourceEnd);
    };
    const onPassClose = () => {
        teardown();
    };
    const onPassError = () => {
        teardown();
    };
    source.on?.('error', onSourceError);
    source.once?.('close', onSourceClose);
    source.once?.('end', onSourceEnd);
    pass.once('close', onPassClose);
    pass.once('error', onPassError);
    try {
        source.pipe(pass);
    } catch (err) {
        teardown(err instanceof Error ? err : new Error(String(err)));
    }
    return { stream: pass, teardown };
}

function attachStreamAbortGuard(
    ctx: KoaContext,
    stream: Readable,
    logger: any,
    extraTeardown?: (err?: Error) => void,
): { alreadyClosed: boolean; dispose: () => void } {
    const res = ctx.res as any;
    const req = ctx.req as any;
    let disposed = false;

    const detach = () => {
        res?.off?.('close', onResClose);
        req?.off?.('aborted', onReqAborted);
        stream.off('close', onStreamFinish);
        stream.off('end', onStreamFinish);
        stream.off('error', onStreamError);
    };

    const dispose = (err?: Error) => {
        if (disposed) return;
        disposed = true;
        detach();
        if (extraTeardown) extraTeardown(err);
        else safeDestroyStream(stream, err);
    };

    const onResClose = () => {
        if (!res?.writableFinished) dispose();
        else detach();
    };
    const onReqAborted = () => {
        dispose();
    };
    const onStreamFinish = () => {
        detach();
    };
    const onStreamError = (err: Error) => {
        // When no downstream consumer (such as Koa's Stream.pipeline) is attached yet,
        // swallow the uncaught-error crash and tear down the stream cleanly.
        const isSoleListener = stream.listenerCount('error') <= 1;
        if (isSoleListener) {
            logger?.error?.('Attachment stream error before response pipeline', err);
            dispose();
        } else {
            detach();
            if (extraTeardown && !disposed) {
                disposed = true;
                extraTeardown();
            }
        }
    };

    if (res?.destroyed || res?.writableEnded || res?.closed || req?.aborted) {
        dispose();
        return { alreadyClosed: true, dispose };
    }

    res?.once?.('close', onResClose);
    req?.once?.('aborted', onReqAborted);
    stream.once('close', onStreamFinish);
    stream.once('end', onStreamFinish);
    stream.on('error', onStreamError);
    return { alreadyClosed: false, dispose };
}

export default (logger, xff, xhost) => async (ctx: KoaContext, next: Next) => {
    // Base Layer
    const request: HydroRequest = {
        method: ctx.request.method.toLowerCase(),
        host: (ctx.request.headers[xhost?.toLowerCase() || ''] as string) || ctx.request.host,
        ip: ((ctx.request.headers[xff?.toLowerCase() || ''] as string) || ctx.request.ip).split(',')[0].trim(),
        ...pick(ctx, ['cookies', 'query', 'path', 'originalPath', 'querystring']),
        ...pick(ctx.request, ['headers', 'body', 'hostname']),
        files: ctx.request.files as any,
        referer: ctx.request.headers.referer || '',
        json: (ctx.request.headers.accept || '').includes('application/json'),
        websocket: ctx.request.headers.upgrade === 'websocket',
        get params() {
            return ctx.params;
        },
    };
    let attachmentHandled = false;
    let initialAttachmentType = '';
    let initialAttachmentDisposition = '';
    let activeAttachmentCleanup: (() => void) | null = null;
    const clearActiveAttachment = () => {
        if (activeAttachmentCleanup) {
            const cleanup = activeAttachmentCleanup;
            activeAttachmentCleanup = null;
            cleanup();
        }
    };
    const removeAttachmentDisposition = () => {
        if (!initialAttachmentDisposition) return;
        const currentDisp = ctx.response?.get?.('Content-Disposition');
        if (currentDisp === initialAttachmentDisposition && !response.disposition) {
            ctx.response?.remove?.('Content-Disposition');
        }
        initialAttachmentDisposition = '';
    };
    const abandonAttachment = (forceClearType = false) => {
        clearActiveAttachment();
        removeAttachmentDisposition();
        if (attachmentHandled && (forceClearType || response.type === initialAttachmentType)) {
            response.type = '';
        }
        attachmentHandled = false;
        initialAttachmentType = '';
    };
    const response: HydroResponse = {
        body: {},
        type: '',
        status: null,
        template: null,
        redirect: null,
        attachment: (name, streamOrBuffer) => {
            if (streamOrBuffer == null) {
                if (name) ctx.attachment(name);
                return;
            }
            clearActiveAttachment();
            removeAttachmentDisposition();
            if (response.type) ctx.type = response.type;
            if (name) ctx.attachment(name);
            initialAttachmentDisposition = name ? String(ctx.response?.get?.('Content-Disposition') || '') : '';
            response.body = null;
            attachmentHandled = true;
            if (Buffer.isBuffer(streamOrBuffer) || streamOrBuffer instanceof Uint8Array) {
                ctx.body = Buffer.isBuffer(streamOrBuffer) ? streamOrBuffer : Buffer.from(streamOrBuffer);
            } else if (isNativeReadableStream(streamOrBuffer)) {
                const guard = attachStreamAbortGuard(ctx, streamOrBuffer, logger);
                if (guard.alreadyClosed) {
                    ctx.body = null;
                } else {
                    activeAttachmentCleanup = guard.dispose;
                    ctx.body = streamOrBuffer;
                }
            } else if (typeof streamOrBuffer.pipe === 'function') {
                const bridged = bridgePipeableToPassThrough(streamOrBuffer);
                const guard = attachStreamAbortGuard(ctx, bridged.stream, logger, bridged.teardown);
                if (guard.alreadyClosed) {
                    ctx.body = null;
                } else {
                    activeAttachmentCleanup = guard.dispose;
                    ctx.body = bridged.stream;
                }
            } else {
                ctx.body = streamOrBuffer;
            }
            if (!response.type) {
                response.type = ctx.type || 'application/octet-stream';
            }
            initialAttachmentType = response.type;
        },
        addHeader: (name: string, value: string) => ctx.set(name, value),
        disposition: null,
    };
    const args = {
        ...ctx.params,
        ...ctx.query,
        ...ctx.request.body,
        __start: Date.now(),
    };
    ctx.HydroContext = { request, response, args } as any;
    try {
        await next();
        if (request.websocket) return;
        const handler = ctx.handler;
        if (!handler) {
            logger.error('No handler found on request', request);
            ctx.response.status = 500;
            return;
        }
        const { UiContext, user } = ctx.HydroContext;
        if (attachmentHandled && (response.body !== null || response.redirect)) {
            const isErrorOrRedirectOverride =
                Boolean(response.redirect)
                || Boolean(response.template)
                || (Number.isSafeInteger(response.status) && response.status >= 400);
            abandonAttachment(isErrorOrRedirectOverride);
        }
        if (response.redirect) {
            response.body ||= {};
            response.body.url = response.redirect;
        }
        if (!response.type && !attachmentHandled) {
            if (response.pjax && args.pjax) {
                const pjax = typeof response.pjax === 'string' ? [[response.pjax, {}]] : response.pjax;
                response.body = {
                    fragments: (
                        await Promise.all(pjax.map(async ([template, extra]) => handler.renderHTML(template, { ...response.body, ...extra })))
                    ).map((i) => ({ html: i })),
                };
                response.type = 'application/json';
            } else if (request.json || response.redirect || request.query.noTemplate || !response.template) {
                // Send raw data
                try {
                    if (typeof response.body === 'object' && request.headers['x-hydro-inject']) {
                        const inject = request.headers['x-hydro-inject']
                            .toString()
                            .toLowerCase()
                            .split(',')
                            .map((i) => i.trim());
                        if (inject.includes('uicontext')) response.body.UiContext = UiContext;
                        if (inject.includes('usercontext')) response.body.UserContext = user;
                    }
                    response.body = JSON.stringify(response.body, serializer(false, handler));
                } catch (e) {
                    throw new SystemError('Serialize failure', e instanceof Error ? e.message : String(e));
                }
                response.type = 'application/json';
            } else if (response.template) {
                response.body = await handler.renderHTML(response.template, response.body || {});
                response.type = 'text/html';
            }
        }
        if (response.disposition) ctx.set('Content-Disposition', response.disposition);
        if (response.etag) {
            ctx.set('ETag', response.etag);
            ctx.set('Cache-Control', 'public');
        }
    } catch (err) {
        abandonAttachment(true);
        const existingClientMessage =
            !request.json && Number.isSafeInteger(response.status) && response.status >= 400 && response.status <= 499
                ? response.body?.error?.message
                : undefined;
        if (typeof existingClientMessage === 'string' && existingClientMessage) {
            logger.error('Error-page rendering failed after a user-facing error', err);
            response.body = existingClientMessage;
            response.type = 'text/plain';
        } else {
            const transport =
                typeof ctx.handler?.resolveErrorTransport === 'function'
                    ? ctx.handler.resolveErrorTransport(err, request.json ? 'api' : 'legacy-ui')
                    : resolveErrorTransport(err, {
                          locale: 'zh-CN',
                          lookup: lookupErrorMessageTranslation,
                      });
            if (transport.traceId) {
                logger.error(`[${transport.traceId}] Unhandled error at the response boundary`, err, transport.internalError);
            }
            response.status = transport.status;
            if (request.json) {
                response.body = { error: transport.error };
                response.type = 'application/json';
            } else {
                try {
                    response.body = await ctx.handler.renderHTML(transport.template, {
                        UserFacingError,
                        error: transport.error,
                    });
                    response.type = 'text/html';
                } catch (renderError) {
                    if (transport.status >= 400 && transport.status <= 499) {
                        logger.error('Error-page rendering failed after a user-facing error', err, renderError);
                        response.status = transport.status;
                        response.template = transport.template;
                        response.body = transport.error.message;
                        response.type = 'text/plain';
                    } else {
                        const renderFailure = new AggregateError(
                            [
                                err instanceof Error ? err : new Error('Non-error value reached the response boundary', { cause: err }),
                                renderError instanceof Error
                                    ? renderError
                                    : new Error('Non-error value interrupted error-page rendering', { cause: renderError }),
                            ],
                            'Error-page rendering failed',
                        );
                        const fallback =
                            typeof ctx.handler?.resolveErrorTransport === 'function'
                                ? ctx.handler.resolveErrorTransport(renderFailure, request.json ? 'api' : 'legacy-ui')
                                : resolveErrorTransport(renderFailure, {
                                      locale: 'zh-CN',
                                      lookup: lookupErrorMessageTranslation,
                                  });
                        logger.error(
                            `[${fallback.traceId || fallback.error.errorCode}] Error-page rendering failed`,
                            err,
                            renderError,
                            fallback.internalError,
                        );
                        response.status = fallback.status;
                        response.template = fallback.template;
                        response.body = fallback.error.message;
                        response.type = 'text/plain';
                    }
                }
            }
        }
    } finally {
        if (!request.websocket) {
            if (ctx.handler) ctx.vary('Accept');
            if (response.etag && request.headers['if-none-match'] === response.etag) {
                abandonAttachment(true);
                ctx.body = null;
                ctx.response.status = 304;
            } else if (response.redirect && !request.json) {
                abandonAttachment(true);
                ctx.body = null;
                ctx.response.type = 'application/octet-stream';
                ctx.response.status = 302;
                ctx.redirect(response.redirect);
            } else if (response.body) {
                if (response.body !== ctx.body) clearActiveAttachment();
                ctx.body = response.body instanceof Blob ? Buffer.from(await response.body.arrayBuffer()) : response.body;
                ctx.response.status = response.status || 200;
                ctx.response.type = response.type || (request.json ? 'application/json' : ctx.response.type);
            } else if (attachmentHandled) {
                if (response.status) ctx.response.status = response.status;
                if (response.type && (response.type !== initialAttachmentType || !ctx.type)) {
                    ctx.response.type = response.type;
                }
            }
        }
    }
};
