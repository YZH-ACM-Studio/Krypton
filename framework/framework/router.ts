import { IncomingMessage } from 'http';
import KoaRouter, { type RouterInstance } from '@koa/router';
import { Keys, pathToRegexp } from 'path-to-regexp';
import type WebSocket from 'ws';
import type { KoaContext } from './server';

type WebSocketCallback = (socket: WebSocket, request: IncomingMessage, ctx: KoaContext) => void | Promise<void>;
function remove<T>(list: T[], item: T) {
    const index = list.indexOf(item);
    if (index >= 0) list.splice(index, 1);
}

function parseRequestPathname(request: IncomingMessage): string | null {
    const rawUrl = request?.url;
    if (typeof rawUrl !== 'string' || !rawUrl) return null;
    try {
        return new URL(rawUrl, 'http://localhost').pathname;
    } catch {
        return null;
    }
}

export class WebSocketLayer {
    clients = new Set<WebSocket>();
    regexp: RegExp;
    keys: Keys;

    constructor(
        path: Parameters<typeof pathToRegexp>[0],
        public callback?: WebSocketCallback,
    ) {
        const r = pathToRegexp(path);
        this.regexp = r.regexp;
        this.keys = r.keys;
    }

    accept(socket: WebSocket, request: IncomingMessage, ctx: KoaContext): boolean | Promise<boolean> {
        const pathname = parseRequestPathname(request);
        if (!pathname) return false;
        const match = this.regexp.exec(pathname);
        if (!match) return false;
        if (typeof socket.readyState === 'number' && socket.readyState >= 2) return false;
        ctx.params ||= {};
        for (let i = 0; i < this.keys.length; i++) {
            ctx.params[this.keys[i].name] = match[i + 1];
            ctx.HydroContext.args[this.keys[i].name] = match[i + 1];
        }
        this.clients.add(socket);
        socket.once('close', () => {
            this.clients.delete(socket);
        });
        let result: void | Promise<void>;
        try {
            result = this.callback?.(socket, request, ctx);
        } catch (err) {
            this.clients.delete(socket);
            throw err;
        }
        if (result && typeof (result as PromiseLike<void>).then === 'function') {
            return Promise.resolve(result).then(
                () => {
                    if (typeof socket.readyState === 'number' && socket.readyState >= 2) {
                        this.clients.delete(socket);
                    }
                    return true;
                },
                (err) => {
                    this.clients.delete(socket);
                    throw err;
                },
            );
        }
        return true;
    }

    close() {
        for (const socket of this.clients) {
            socket.close();
        }
    }
}

export class Router extends KoaRouter {
    wsStack: WebSocketLayer[] = [];
    disposeLastOp = () => null;

    /**
     * hack into router methods to make sure that koa middlewares are disposable
     */
    register(...args: Parameters<RouterInstance['register']>) {
        const layer = super.register(...args);
        this.disposeLastOp = () => remove(this.stack, layer);
        return layer;
    }

    ws(path: Parameters<typeof pathToRegexp>[0], callback?: WebSocketCallback) {
        const layer = new WebSocketLayer(path, callback);
        this.wsStack.push(layer);
        this.disposeLastOp = () => {
            layer.close();
            remove(this.wsStack, layer);
        };
        return layer;
    }
}
