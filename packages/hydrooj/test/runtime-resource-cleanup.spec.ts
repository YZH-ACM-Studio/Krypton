import { EventEmitter } from 'node:events';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { Context } from 'cordis';
import Koa from 'koa';
import { streamToBuffer } from '@hydrooj/utils/lib/utils';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {}, script: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.module ||= {};
(global as any).Hydro.ui ||= {};
(global as any).Hydro.script ||= {};
const baseMiddlewareFactory = require('../../../framework/framework/base').default;

describe('MEM-043 ApiMixin.setImmediate self-cleaning disposable', () => {
    it('removes one-shot disposables from fiber after execution, on manual cancel, and on fiber disposal', async () => {
        const { ApiMixin } = require('../src/context') as typeof import('../src/context');
        const app = new Context();
        await app.plugin(ApiMixin);

        const baselineDisposables = (app.fiber as any)._disposables.length;
        const baselineEffects = app.fiber.getEffects().length;

        // 1. Repeated normal executions must not accumulate disposables or effects
        const results: number[] = [];
        await Promise.all(
            Array.from({ length: 100 }, (_, i) =>
                new Promise<void>((resolve) => {
                    app.setImmediate((val: number, tag: string) => {
                        expect(tag).to.equal(`item-${val}`);
                        results.push(val);
                        resolve();
                    }, i, `item-${i}`);
                }),
            ),
        );
        expect(results).to.have.lengthOf(100);
        expect((app.fiber as any)._disposables.length).to.equal(baselineDisposables);
        expect(app.fiber.getEffects().length).to.equal(baselineEffects);

        // 2. Manual cancel handle prevents execution and immediately removes disposable (idempotent)
        let manualRan = false;
        const cancel = app.setImmediate(() => {
            manualRan = true;
        });
        expect((app.fiber as any)._disposables.length).to.equal(baselineDisposables + 1);
        cancel();
        cancel();
        expect((app.fiber as any)._disposables.length).to.equal(baselineDisposables);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(manualRan).to.equal(false);

        // 3. Disposing a child plugin fiber cancels pending setImmediate before it fires
        let childRan = false;
        let childFiber: any = null;
        let injectFork: any = null;
        const apiCtx = await new Promise<Context>((resolve) => {
            injectFork = app.inject(['$api'], (c) => resolve(c));
        });
        const fork = apiCtx.plugin((childCtx) => {
            childFiber = childCtx.fiber;
            childCtx.setImmediate(() => {
                childRan = true;
            });
        });
        await fork;
        expect(childFiber).to.not.equal(null);
        await fork.dispose();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(childRan).to.equal(false);
        expect(childFiber._disposables.length).to.equal(0);
        await injectFork.dispose();
        expect((app.fiber as any)._disposables.length).to.equal(baselineDisposables);

        // 4. Throwing inside callback still leaves fiber._disposables clean (disposed before invoking callback)
        let disposableCountInsideCallback = -1;
        await new Promise<void>((resolve) => {
            app.setImmediate(() => {
                disposableCountInsideCallback = (app.fiber as any)._disposables.length;
                resolve();
            });
        });
        expect(disposableCountInsideCallback).to.equal(baselineDisposables);
        expect((app.fiber as any)._disposables.length).to.equal(baselineDisposables);
    });
});

describe('MEM-052 WorkerService.consume explicit timeout cleanup', () => {
    function loadWorkerService() {
        const workerPath = require.resolve('../src/service/worker.ts');
        const originalLoad = Module._load;
        class ServiceStub {
            ctx: any;
            constructor(ctx: any) {
                this.ctx = ctx;
            }
        }
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === workerPath && request === '../context') {
                return { Context: class {}, Service: ServiceStub };
            }
            if (parent?.filename === workerPath && request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[workerPath];
            return require(workerPath).default as typeof import('../src/service/worker').default;
        } finally {
            Module._load = originalLoad;
            delete require.cache[workerPath];
        }
    }

    it('clears and unrefs the 1200000ms timer immediately when tasks resolve or reject', async () => {
        const WorkerService = loadWorkerService();
        const errors: unknown[][] = [];
        const worker = new WorkerService({
            logger: {
                debug: () => undefined,
                warn: () => undefined,
                error: (...args: unknown[]) => errors.push(args),
            },
        } as any);

        const scheduled: Array<{ delay: number; unreffed: boolean; cleared: boolean; handle: any }> = [];
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        (global as any).setTimeout = (fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
            const real = origSetTimeout(fn, delay, ...args);
            const entry = { delay: Number(delay), unreffed: false, cleared: false, handle: real };
            if (entry.delay === 1200000) {
                const origUnref = real.unref?.bind(real);
                real.unref = () => {
                    entry.unreffed = true;
                    return origUnref ? origUnref() : real;
                };
                scheduled.push(entry);
            }
            return real;
        };
        (global as any).clearTimeout = (handle: any) => {
            for (const entry of scheduled) {
                if (entry.handle === handle) entry.cleared = true;
            }
            return origClearTimeout(handle);
        };

        try {
            const docs = [
                { _id: 'ok-1', subType: 'ok' },
                { _id: 'err-1', subType: 'failAsync' },
                { _id: 'sync-1', subType: 'failSync' },
            ];
            let idx = 0;
            worker.getFirst = (async () => {
                const doc = docs[idx++];
                if (idx >= docs.length) worker.consuming = false;
                return doc || null;
            }) as any;
            (worker as any).handlers = {
                ok: async () => 'done',
                failAsync: async () => {
                    throw new Error('async boom');
                },
                failSync: () => {
                    throw new Error('sync boom');
                },
            };

            await worker.consume();

            expect(scheduled).to.have.lengthOf(3);
            for (const entry of scheduled) {
                expect(entry.delay).to.equal(1200000);
                expect(entry.unreffed).to.equal(true);
                expect(entry.cleared).to.equal(true);
            }
            expect(worker.promise).to.equal(null);
            expect(worker.running).to.equal(null);
            expect(errors.length).to.be.greaterThan(0);
        } finally {
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
            for (const entry of scheduled) origClearTimeout(entry.handle);
        }
    });

    it('enforces timeout semantics when a worker task hangs beyond taskTimeoutMs', async () => {
        const WorkerService = loadWorkerService();
        const worker = new WorkerService({
            logger: { debug: () => undefined, warn: () => undefined, error: () => undefined },
        } as any);
        worker.taskTimeoutMs = 25;

        let delivered = false;
        let rejectLater!: (err: Error) => void;
        worker.getFirst = (async () => {
            if (delivered) return null;
            delivered = true;
            worker.consuming = false;
            return { _id: 'hang-1', subType: 'hang' };
        }) as any;
        (worker as any).handlers = {
            hang: () =>
                new Promise<void>((_resolve, reject) => {
                    rejectLater = reject;
                }),
        };

        const start = Date.now();
        await worker.consume();
        const elapsed = Date.now() - start;

        expect(elapsed).to.be.at.least(15);
        expect(elapsed).to.be.below(1000);
        expect(worker.running).to.equal(null);
        expect(worker.promise).to.equal(null);

        // Late rejection after timeout must not cause an unhandled rejection
        rejectLater(new Error('late rejection'));
        await new Promise((resolve) => setTimeout(resolve, 10));
    });
});

describe('MEM-054 framework/framework/base.ts response.attachment', () => {
    function createKoaCtx(headers: Record<string, string> = {}) {
        const app = new Koa();
        const socket = Object.assign(new EventEmitter(), {
            remoteAddress: '127.0.0.1',
            writable: true,
            destroyed: false,
            destroy() {
                this.destroyed = true;
            },
        });
        const req = new http.IncomingMessage(socket as any);
        req.url = '/download';
        req.method = 'GET';
        req.headers = headers;
        const res = new http.ServerResponse(req);
        const ctx: any = app.createContext(req, res);
        ctx.handler = { renderHTML: async () => '' };
        return { app, req, res, ctx };
    }

    it('preserves Buffer ctx.body and Content-Type without serializing null as JSON', async () => {
        const logger = { error: () => undefined };
        const middleware = baseMiddlewareFactory(logger);
        const payload = Buffer.from('col1,col2\n1,2\n');

        // 1. Known extension (.csv) with Accept: application/json
        const { ctx } = createKoaCtx({ accept: 'application/json' });
        await middleware(ctx, async () => {
            ctx.HydroContext.response.attachment('report.csv', payload);
        });
        expect(ctx.body).to.equal(payload);
        expect(ctx.HydroContext.response.body).to.equal(null);
        expect(ctx.HydroContext.response.type).to.equal('text/csv');
        expect(ctx.response.get('Content-Type')).to.include('text/csv');
        expect(ctx.response.get('Content-Disposition')).to.include('report.csv');

        // 2. Unknown/no extension falls back to application/octet-stream
        const { ctx: ctxBin } = createKoaCtx({ accept: 'application/json' });
        await middleware(ctxBin, async () => {
            ctxBin.HydroContext.response.attachment('datafile', payload);
        });
        expect(ctxBin.body).to.equal(payload);
        expect(ctxBin.HydroContext.response.type).to.equal('application/octet-stream');
        expect(ctxBin.response.get('Content-Type')).to.equal('application/octet-stream');

        // 3. Explicit response.type set BEFORE or AFTER attachment() is respected
        const { ctx: ctxBefore } = createKoaCtx();
        await middleware(ctxBefore, async () => {
            ctxBefore.HydroContext.response.type = 'text/plain';
            ctxBefore.HydroContext.response.attachment('report.csv', payload);
        });
        expect(ctxBefore.body).to.equal(payload);
        expect(ctxBefore.response.get('Content-Type')).to.include('text/plain');

        const { ctx: ctxAfter } = createKoaCtx();
        await middleware(ctxAfter, async () => {
            ctxAfter.HydroContext.response.attachment('report.bin', payload);
            ctxAfter.HydroContext.response.type = 'application/pdf';
        });
        expect(ctxAfter.body).to.equal(payload);
        expect(ctxAfter.response.get('Content-Type')).to.include('application/pdf');
    });

    it('passes native Readable directly to ctx.body and destroys it on early close, error, or handler throw', async () => {
        const logged: unknown[][] = [];
        const logger = { error: (...args: unknown[]) => logged.push(args) };
        const middleware = baseMiddlewareFactory(logger);

        // 1. Native Readable passed directly (no bare PassThrough) & destroyed on early res close
        const { ctx, res } = createKoaCtx();
        const stream = new Readable({ read() {} });
        await middleware(ctx, async () => {
            ctx.HydroContext.response.attachment('archive.zip', stream);
        });
        expect(ctx.body).to.equal(stream);
        expect(ctx.HydroContext.response.type).to.equal('application/zip');
        expect(stream.destroyed).to.equal(false);
        res.emit('close');
        expect(stream.destroyed).to.equal(true);

        // 2. Already-closed res immediately destroys stream and does not turn ctx.body into 'null'
        const { ctx: ctxClosed } = createKoaCtx();
        ctxClosed.res = Object.assign(new EventEmitter(), {
            destroyed: true,
            closed: true,
            writableEnded: true,
            writableFinished: false,
            setHeader() {},
            getHeader() {},
            removeHeader() {},
        });
        const streamClosed = new Readable({ read() {} });
        await middleware(ctxClosed, async () => {
            ctxClosed.HydroContext.response.attachment('archive.zip', streamClosed);
        });
        expect(streamClosed.destroyed).to.equal(true);
        expect(ctxClosed.body).to.equal(null);

        // 3. Stream error before pipeline does not crash with unhandled 'error'
        const { ctx: ctxErr } = createKoaCtx();
        const streamErr = new Readable({ read() {} });
        await middleware(ctxErr, async () => {
            ctxErr.HydroContext.response.attachment('data.bin', streamErr);
            streamErr.emit('error', new Error('disk fail'));
        });
        expect(streamErr.destroyed).to.equal(true);
        expect(logged.length).to.be.greaterThan(0);

        // 4. Handler throwing after attachment() tears down stream cleanly and clears Content-Disposition
        const { ctx: ctxThrow } = createKoaCtx({ accept: 'application/json' });
        const streamThrow = new Readable({ read() {} });
        await middleware(ctxThrow, async () => {
            ctxThrow.HydroContext.response.attachment('data.bin', streamThrow);
            throw new Error('handler boom');
        });
        expect(streamThrow.destroyed).to.equal(true);
        expect(ctxThrow.response.status).to.equal(500);
        expect(ctxThrow.response.get('Content-Type')).to.include('application/json');
        expect(ctxThrow.response.has('Content-Disposition')).to.equal(false);
    });

    it('recovers cleanly when handleHttp->onerror, redirect, or 304 overrides an attachment()', async () => {
        const logger = { error: () => undefined };
        const middleware = baseMiddlewareFactory(logger);

        // 1. Simulate WebService.handleHttp -> h.onerror(e) on HTML request (returns normally to base.ts)
        const { ctx: ctxHtmlErr } = createKoaCtx();
        let renderedTemplate = '';
        ctxHtmlErr.handler = {
            renderHTML: async (tpl: string, body: any) => {
                renderedTemplate = tpl;
                return `<html>${body.error.message}</html>`;
            },
        };
        const htmlErrStream = new Readable({ read() {} });
        await middleware(ctxHtmlErr, async () => {
            ctxHtmlErr.HydroContext.response.attachment('archive.zip', htmlErrStream);
            ctxHtmlErr.HydroContext.response.type = 'application/pdf';
            // Emulate h.onerror(e) caught inside handleHttp without rethrowing to base.ts
            ctxHtmlErr.HydroContext.response.status = 404;
            ctxHtmlErr.HydroContext.response.template = 'error.html';
            ctxHtmlErr.HydroContext.response.body = { error: { message: 'not found' } };
        });
        expect(htmlErrStream.destroyed).to.equal(true);
        expect(renderedTemplate).to.equal('error.html');
        expect(ctxHtmlErr.body).to.equal('<html>not found</html>');
        expect(ctxHtmlErr.response.status).to.equal(404);
        expect(ctxHtmlErr.response.get('Content-Type')).to.include('text/html');
        expect(ctxHtmlErr.response.has('Content-Disposition')).to.equal(false);

        // 2. Simulate WebService.handleHttp -> h.onerror(e) on JSON request
        const { ctx: ctxJsonErr } = createKoaCtx({ accept: 'application/json' });
        const jsonErrStream = new Readable({ read() {} });
        await middleware(ctxJsonErr, async () => {
            ctxJsonErr.HydroContext.response.attachment('archive.zip', jsonErrStream);
            ctxJsonErr.HydroContext.response.status = 403;
            ctxJsonErr.HydroContext.response.template = 'error.html';
            ctxJsonErr.HydroContext.response.body = { error: { message: 'forbidden' } };
        });
        expect(jsonErrStream.destroyed).to.equal(true);
        expect(ctxJsonErr.response.status).to.equal(403);
        expect(ctxJsonErr.response.get('Content-Type')).to.include('application/json');
        expect(ctxJsonErr.response.has('Content-Disposition')).to.equal(false);
        expect(JSON.parse(String(ctxJsonErr.body))).to.deep.equal({ error: { message: 'forbidden' } });

        // 3. attachment() followed by response.redirect on Accept: application/json
        const { ctx: ctxJsonRedir } = createKoaCtx({ accept: 'application/json' });
        const jsonRedirStream = new Readable({ read() {} });
        await middleware(ctxJsonRedir, async () => {
            ctxJsonRedir.HydroContext.response.attachment('archive.zip', jsonRedirStream);
            ctxJsonRedir.HydroContext.response.redirect = '/login';
        });
        expect(jsonRedirStream.destroyed).to.equal(true);
        expect(ctxJsonRedir.response.get('Content-Type')).to.include('application/json');
        expect(ctxJsonRedir.response.has('Content-Disposition')).to.equal(false);
        expect(JSON.parse(String(ctxJsonRedir.body))).to.deep.equal({ url: '/login' });

        // 4. attachment() followed by response.redirect on HTML request
        const { ctx: ctxHtmlRedir } = createKoaCtx();
        const htmlRedirStream = new Readable({ read() {} });
        await middleware(ctxHtmlRedir, async () => {
            ctxHtmlRedir.HydroContext.response.attachment('archive.zip', htmlRedirStream);
            ctxHtmlRedir.HydroContext.response.redirect = '/login';
        });
        expect(htmlRedirStream.destroyed).to.equal(true);
        expect(ctxHtmlRedir.response.status).to.equal(302);
        expect(ctxHtmlRedir.response.get('Location')).to.equal('/login');
        expect(ctxHtmlRedir.response.has('Content-Disposition')).to.equal(false);

        // 5. attachment() followed by 304 Not Modified via ETag
        const { ctx: ctx304 } = createKoaCtx({ 'if-none-match': '"v1"' });
        const stream304 = new Readable({ read() {} });
        await middleware(ctx304, async () => {
            ctx304.HydroContext.response.attachment('archive.zip', stream304);
            ctx304.HydroContext.response.etag = '"v1"';
        });
        expect(stream304.destroyed).to.equal(true);
        expect(ctx304.response.status).to.equal(304);
        expect(ctx304.body).to.equal(null);
        expect(ctx304.response.has('Content-Disposition')).to.equal(false);

        // 6. Overriding response.body + explicit response.disposition preserves the new disposition
        const { ctx: ctxOverride } = createKoaCtx();
        const streamOverride = new Readable({ read() {} });
        await middleware(ctxOverride, async () => {
            ctxOverride.HydroContext.response.attachment('archive.zip', streamOverride);
            ctxOverride.HydroContext.response.body = 'inline text';
            ctxOverride.HydroContext.response.type = 'text/plain';
            ctxOverride.HydroContext.response.disposition = 'inline; filename="note.txt"';
        });
        expect(streamOverride.destroyed).to.equal(true);
        expect(ctxOverride.body).to.equal('inline text');
        expect(ctxOverride.response.get('Content-Type')).to.include('text/plain');
        expect(ctxOverride.response.get('Content-Disposition')).to.equal('inline; filename="note.txt"');
    });

    it('wires bidirectional teardown for non-Stream pipeables without crashing or leaking', async () => {
        const logger = { error: () => undefined };
        const middleware = baseMiddlewareFactory(logger);

        // Case A: client disconnect destroys PassThrough AND aborts/destroys pipeable source
        const { ctx, res } = createKoaCtx();
        let aborted = false;
        let destroyed = false;
        let unpiped = false;
        const fakePipeable = Object.assign(new EventEmitter(), {
            pipe(dest: PassThrough) {
                return dest;
            },
            unpipe() {
                unpiped = true;
            },
            abort() {
                aborted = true;
            },
            destroy() {
                destroyed = true;
            },
        });
        await middleware(ctx, async () => {
            ctx.HydroContext.response.attachment('remote.bin', fakePipeable);
        });
        expect(ctx.body).to.be.instanceOf(PassThrough);
        res.emit('close');
        expect(aborted).to.equal(true);
        expect(destroyed).to.equal(true);
        expect(unpiped).to.equal(true);
        expect((ctx.body as PassThrough).destroyed).to.equal(true);

        // Case B: upstream error tears down both source and PassThrough without uncaught crash
        const { ctx: ctxErr } = createKoaCtx();
        let errAborted = false;
        const failingPipeable = Object.assign(new EventEmitter(), {
            pipe(dest: PassThrough) {
                return dest;
            },
            abort() {
                errAborted = true;
            },
            destroy() {},
        });
        await middleware(ctxErr, async () => {
            ctxErr.HydroContext.response.attachment('remote.bin', failingPipeable);
            failingPipeable.emit('error', new Error('upstream reset'));
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(errAborted).to.equal(true);
        expect((ctxErr.body as PassThrough).destroyed).to.equal(true);
    });
});

describe('MEM-056 streamToBuffer single-settlement, cleanup, and superagent error forwarding', () => {
    it('resolves normal streams and removes all listeners', async () => {
        const stream = Readable.from([Buffer.from('hello '), Buffer.from('world')]);
        const result = await streamToBuffer(stream, 64);
        expect(result.toString('utf8')).to.equal('hello world');
        expect(stream.listenerCount('data')).to.equal(0);
        expect(stream.listenerCount('end')).to.equal(0);
        expect(stream.listenerCount('error')).to.equal(0);
        expect(stream.listenerCount('close')).to.equal(0);
    });

    it('destroys underlying stream, clears listeners, and rejects once when maxSize is exceeded', async () => {
        let pulls = 0;
        const stream = new Readable({
            read() {
                pulls += 1;
                this.push(Buffer.alloc(10, 0x61));
            },
        });

        let caught: unknown = null;
        try {
            await streamToBuffer(stream, 15);
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.equal('buffer length exceeded');
        expect(stream.destroyed).to.equal(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stream.listenerCount('data')).to.equal(0);
        expect(stream.listenerCount('end')).to.equal(0);
        expect(stream.listenerCount('error')).to.equal(0);
        expect(stream.listenerCount('close')).to.equal(0);
        expect(pulls).to.be.lessThan(10);
    });

    it('does not crash with uncaughtException when async _destroy or superagent abort() emits an async error', async () => {
        const uncaught: unknown[] = [];
        const onUncaught = (err: unknown) => uncaught.push(err);
        process.prependListener('uncaughtException', onUncaught);

        try {
            // 1. Readable with async _destroy error after maxSize overflow
            const asyncDestroyStream = new Readable({
                read() {
                    this.push(Buffer.alloc(32, 0x78));
                },
                destroy(_err, cb) {
                    setImmediate(() => cb(new Error('async destroy boom')));
                },
            });
            let caught1: unknown = null;
            try {
                await streamToBuffer(asyncDestroyStream, 16);
            } catch (err) {
                caught1 = err;
            }
            expect((caught1 as Error)?.message).to.equal('buffer length exceeded');
            await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
            expect(uncaught).to.have.lengthOf(0);
            expect(asyncDestroyStream.listenerCount('data')).to.equal(0);
            expect(asyncDestroyStream.listenerCount('end')).to.equal(0);
            expect(asyncDestroyStream.listenerCount('error')).to.equal(0);
            expect(asyncDestroyStream.listenerCount('close')).to.equal(0);

            // 2. Superagent request whose abort() emits ECONNRESET asynchronously
            const asyncAbortReq: any = Object.assign(new EventEmitter(), {
                req: {},
                pipe(dest: PassThrough) {
                    setImmediate(() => {
                        if (!dest.destroyed) dest.write(Buffer.alloc(32, 0x79));
                    });
                    return dest;
                },
                abort() {
                    setImmediate(() => {
                        asyncAbortReq.emit('error', new Error('ECONNRESET'));
                    });
                },
            });
            let caught2: unknown = null;
            try {
                await streamToBuffer(asyncAbortReq, 16);
            } catch (err) {
                caught2 = err;
            }
            expect((caught2 as Error)?.message).to.equal('buffer length exceeded');
            await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
            expect(uncaught).to.have.lengthOf(0);
            expect(asyncAbortReq.listenerCount('error')).to.equal(0);
            expect(asyncAbortReq.listenerCount('close')).to.equal(0);
        } finally {
            process.removeListener('uncaughtException', onUncaught);
        }
    });

    it('rejects cleanly when a stream closes prematurely without end', async () => {
        const stream = new Readable({ read() {} });
        const pending = streamToBuffer(stream);
        stream.destroy();

        let caught: unknown = null;
        try {
            await pending;
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.equal('stream closed prematurely');
        expect(stream.listenerCount('data')).to.equal(0);
        expect(stream.listenerCount('end')).to.equal(0);
        expect(stream.listenerCount('error')).to.equal(0);
        expect(stream.listenerCount('close')).to.equal(0);
    });

    it('forwards superagent request errors and aborts superagent request on maxSize overflow', async () => {
        // Case 1: superagent error forwarding
        let abortedOnErr = false;
        let pipedDest: PassThrough | null = null;
        const errReq: any = Object.assign(new EventEmitter(), {
            req: {},
            pipe(dest: PassThrough) {
                pipedDest = dest;
                return dest;
            },
            abort() {
                abortedOnErr = true;
            },
        });
        const pendingErr = streamToBuffer(errReq);
        errReq.emit('error', new Error('ECONNRESET'));

        let caughtErr: unknown = null;
        try {
            await pendingErr;
        } catch (err) {
            caughtErr = err;
        }
        expect(caughtErr).to.be.instanceOf(Error);
        expect((caughtErr as Error).message).to.equal('ECONNRESET');
        expect(abortedOnErr).to.equal(true);
        expect(pipedDest!.destroyed).to.equal(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(pipedDest!.listenerCount('error')).to.equal(0);
        expect(pipedDest!.listenerCount('close')).to.equal(0);
        errReq.emit('close');
        expect(errReq.listenerCount('error')).to.equal(0);

        // Case 2: superagent maxSize overflow aborts request and destroys PassThrough
        let abortedOnMax = false;
        let overflowDest: PassThrough | null = null;
        const bigReq: any = Object.assign(new EventEmitter(), {
            req: {},
            pipe(dest: PassThrough) {
                overflowDest = dest;
                setImmediate(() => {
                    if (!dest.destroyed) dest.write(Buffer.alloc(32, 0x62));
                });
                return dest;
            },
            abort() {
                abortedOnMax = true;
            },
        });

        let caughtMax: unknown = null;
        try {
            await streamToBuffer(bigReq, 16);
        } catch (err) {
            caughtMax = err;
        }
        expect(caughtMax).to.be.instanceOf(Error);
        expect((caughtMax as Error).message).to.equal('buffer length exceeded');
        expect(abortedOnMax).to.equal(true);
        expect(overflowDest!.destroyed).to.equal(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        bigReq.emit('close');
        expect(bigReq.listenerCount('error')).to.equal(0);
        expect(overflowDest!.listenerCount('data')).to.equal(0);
        expect(overflowDest!.listenerCount('end')).to.equal(0);
        expect(overflowDest!.listenerCount('error')).to.equal(0);
        expect(overflowDest!.listenerCount('close')).to.equal(0);
    });
});
