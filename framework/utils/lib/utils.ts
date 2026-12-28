import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { Duplex, PassThrough, type Readable } from 'stream';
import { inspect } from 'util';
import type { Entry, ZipReader } from '@zip.js/zip.js';
import fs from 'fs-extra';
import type { Moment } from 'moment';
import { Exporter, Factory, Logger as Reggol } from 'reggol';
import type * as superagent from 'superagent';

// @ts-ignore
export * from '@hydrooj/utils/lib/common.ts';
export * as fs from 'fs-extra';

Factory.formatters['d'] = (value, exporter) => Reggol.color(exporter, 3, value);

const factory = new Factory();

factory.addExporter(
    new Exporter.Console({
        showDiff: false,
        showTime: 'dd hh:mm:ss',
        label: {
            align: 'right',
            width: 9,
            margin: 1,
        },
        timestamp: Date.now(),
        levels: { default: process.env.DEV ? 3 : 2 },
    }),
);

function createLogger(name: string) {
    return factory.createLogger(name);
}

export type Logger = Reggol & { new (name: string): Reggol & Logger };
export const Logger = createLogger as any as Logger;

const encrypt = (algorithm: string, content: string) => crypto.createHash(algorithm).update(content).digest('hex');
export const sha1 = (content: string) => encrypt('sha1', content);
export const sha256 = (content: string) => encrypt('sha256', content);
export const md5 = (content: string) => encrypt('md5', content);
export const hmac = (algorithm: string, content: string, key: string) => crypto.createHmac(algorithm, key).update(content).digest('hex');

export function folderSize(folderPath: string) {
    let size = 0;
    const _next = function a(p: string) {
        if (p) {
            const stats = fs.statSync(p);
            if (!stats.isDirectory() || stats.isSymbolicLink()) {
                if (!stats.isSymbolicLink()) size += stats.size;
            } else {
                size += stats.size;
                const files = fs.readdirSync(p);
                if (Array.isArray(files)) {
                    for (const file of files) _next(path.join(p, file));
                }
            }
        }
    };
    _next(folderPath);
    return size;
}

String.prototype.format = function formatStr(...args) {
    let result = this;
    if (args.length) {
        if (args.length === 1 && typeof args[0] === 'object') {
            const t = args[0];
            for (const key in t) {
                if (!key.startsWith('_') && t[key] !== undefined) {
                    if (t._inspect && typeof t[key] === 'object') {
                        t[key] = inspect(t[key], { colors: process?.stderr?.isTTY });
                    }
                    const reg = new RegExp(`(\\{${key}\\})`, 'g');
                    result = result.replace(reg, t[key]);
                }
            }
        } else return this.formatFromArray(args);
    }
    return result.toString();
};

export function isClass(obj: any, strict = false): obj is new (...args: any) => any {
    if (typeof obj !== 'function') return false;
    if (obj.prototype === undefined) return false;
    // FIXME cordis proxies the object and make this assertion fail
    // if (obj.prototype.constructor !== obj) return false;
    if (Object.getOwnPropertyNames(obj.prototype).length >= 2) return true;
    const str = obj.toString();
    if (str.slice(0, 5) === 'class') return true;
    if (/^function\s+\(|^function\s+anonymous\(/.test(str)) return false;
    if (strict && /^function\s+[A-Z]/.test(str)) return true;
    if (/\b\(this\b|\bthis[.[]\b/.test(str)) {
        if (!strict || /classCallCheck\(this/.test(str)) return true;
        return /^function\sdefault_\d+\s*\(/.test(str);
    }
    return false;
}

function isSuperagentRequest(t: NodeJS.ReadableStream | superagent.Request): t is superagent.Request {
    return typeof t === 'object' && t !== null && 'req' in t;
}
export function streamToBuffer(input: NodeJS.ReadableStream | superagent.Request, maxSize = 0): Promise<Buffer> {
    const isRequest = isSuperagentRequest(input);
    const passThrough = isRequest ? new PassThrough() : null;
    const stream: NodeJS.ReadableStream = isRequest ? passThrough! : input;

    return new Promise((resolve, reject) => {
        const buffers: Buffer[] = [];
        let length = 0;
        let settled = false;

        const cleanupListeners = () => {
            stream.removeListener('data', onData);
            stream.removeListener('end', onEnd);
            stream.removeListener('error', onError);
            stream.removeListener('close', onClose);
            if (isRequest) {
                (input as any).removeListener?.('error', onRequestError);
                (input as any).removeListener?.('abort', onRequestAbort);
                (input as any).removeListener?.('close', onRequestClose);
            }
        };

        const attachTeardownErrorGuard = (target: any) => {
            if (!target || typeof target.once !== 'function') return;
            if (typeof target.listenerCount === 'function' && target.listenerCount('error') > 0) return;
            const swallowTeardownError = () => {
                target.removeListener?.('close', cleanupGuard);
            };
            const cleanupGuard = () => {
                target.removeListener?.('error', swallowTeardownError);
            };
            target.once('error', swallowTeardownError);
            target.once('close', cleanupGuard);
        };

        const destroyUnderlying = () => {
            if (isRequest) {
                const reqInput = input as any;
                try {
                    reqInput.unpipe?.(passThrough);
                } catch {}
                attachTeardownErrorGuard(reqInput);
                try {
                    if (typeof reqInput.abort === 'function') reqInput.abort();
                    if (typeof reqInput.destroy === 'function' && !reqInput.destroyed) reqInput.destroy();
                } catch {
                    // ignore teardown errors
                }
            }
            const destroyable = stream as NodeJS.ReadableStream & {
                destroy?: () => void;
                destroyed?: boolean;
                listenerCount?: (event: string) => number;
            };
            if (typeof destroyable.destroy === 'function' && !destroyable.destroyed) {
                attachTeardownErrorGuard(destroyable);
                try {
                    destroyable.destroy();
                } catch {
                    // ignore teardown errors
                }
            }
        };

        const settleError = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            buffers.length = 0;
            destroyUnderlying();
            reject(err);
        };

        const settleSuccess = () => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            const result = Buffer.concat(buffers, length);
            buffers.length = 0;
            resolve(result);
        };

        function onData(chunk: Buffer | Uint8Array | string) {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            length += buf.length;
            if (maxSize > 0 && length > maxSize) {
                settleError(new Error('buffer length exceeded'));
                return;
            }
            buffers.push(buf);
        }

        function onEnd() {
            settleSuccess();
        }

        function onError(err: unknown) {
            settleError(err);
        }

        function onClose() {
            if (!settled) {
                settleError(new Error('stream closed prematurely'));
            }
        }

        function onRequestError(err: unknown) {
            if (settled) return;
            if (passThrough && !passThrough.destroyed) {
                passThrough.emit('error', err);
            } else {
                settleError(err);
            }
        }

        function onRequestAbort() {
            settleError(new Error('request aborted'));
        }

        function onRequestClose() {
            if (!settled && passThrough && !passThrough.writableEnded) {
                settleError(new Error('stream closed prematurely'));
            }
        }

        stream.on('error', onError);
        stream.on('data', onData);
        stream.on('end', onEnd);
        stream.on('close', onClose);

        if (isRequest && passThrough) {
            (input as any).on?.('error', onRequestError);
            (input as any).once?.('abort', onRequestAbort);
            (input as any).once?.('close', onRequestClose);
            try {
                input.pipe(passThrough);
            } catch (err) {
                settleError(err);
                return;
            }
        }

        const readableState = (stream as any)._readableState;
        if (!settled) {
            if ((stream as any).errored && (!readableState || readableState.errorEmitted)) {
                settleError((stream as any).errored);
            } else if ((stream as any).readableEnded) {
                settleSuccess();
            } else if ((stream as any).destroyed && (!readableState || readableState.closeEmitted)) {
                settleError(new Error('stream closed prematurely'));
            }
        }
    });
}

export function bufferToStream(buffer: Buffer): NodeJS.ReadableStream {
    const stream = new Duplex();
    stream.push(buffer);
    stream.push(null);
    return stream;
}

let ObjectId: typeof import('bson').ObjectId;
let isMoment: (x: any) => x is Moment;

export const Time = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    week: 7 * 24 * 60 * 60 * 1000,

    formatTimeShort(ms: number) {
        const abs = Math.abs(ms);
        if (abs >= Time.day - Time.hour / 2) return `${Math.round(ms / Time.day)}d`;
        if (abs >= Time.hour - Time.minute / 2) return `${Math.round(ms / Time.hour)}h`;
        if (abs >= Time.minute - Time.second / 2) return `${Math.round(ms / Time.minute)}m`;
        if (abs >= Time.second) return `${Math.round(ms / Time.second)}s`;
        return `${ms}ms`;
    },

    getObjectID(timestamp: string | Date | Moment, allZero = true) {
        try {
            ObjectId ||= require('bson').ObjectId;
        } catch (e) {
            throw new Error('No bson module found');
        }
        try {
            isMoment ||= require('moment').isMoment;
        } catch (e) {
            throw new Error('No moment module found');
        }
        let _timestamp: number;
        if (typeof timestamp === 'string') _timestamp = new Date(timestamp).getTime();
        else if (isMoment(timestamp)) _timestamp = timestamp.toDate().getTime();
        else _timestamp = timestamp.getTime();
        const hexSeconds = Math.floor(_timestamp / 1000).toString(16);
        return new ObjectId(`${hexSeconds}${allZero ? '0000000000000000' : new ObjectId().toHexString().substring(8)}`);
    },
};

export function unwrapAggregateError(error: any): any {
    return error instanceof Error && Array.isArray((error as any).errors) && (error as any).errors.length
        ? unwrapAggregateError((error as any).errors[0])
        : error;
}

export function errorMessage(err: Error | string) {
    err = unwrapAggregateError(err);
    const t = typeof err === 'string' ? err : err.stack || err.message || String(err);
    const lines = t.split('\n').filter((i) => !i.includes(' (node:') && !i.includes('(internal'));
    let cursor = 1;
    let count = 0;
    while (cursor < lines.length) {
        if (lines[cursor] !== lines[cursor - 1]) {
            if (count) {
                lines[cursor - 1] += ` [+${count}]`;
                count = 0;
            }
            cursor++;
        } else {
            count++;
            lines.splice(cursor, 1);
        }
    }
    const parsed = lines
        .join('\n')
        .replace(/[A-Z]:\\.+\\@hydrooj\\/g, '@hydrooj\\')
        .replace(/\/.+\/@hydrooj\//g, '\\')
        .replace(/[A-Z]:\\.+\\hydrooj\\/g, 'hydrooj\\')
        .replace(/\/.+\/hydrooj\//g, 'hydrooj/')
        .replace(/[A-Z]:\\.+\\node_modules\\/g, '')
        .replace(/\/.+\/node_modules\//g, '')
        .replace(/\\/g, '/');
    if (typeof err === 'string') return parsed;
    err.stack = parsed;
    return err;
}

export function changeErrorType(err: any, Err: any) {
    const e = new Err(err.message);
    e.stack = err.stack;
    if (err.params) e.params = err.params;
    return e;
}

export async function findFile(pathname: string, doThrow = true) {
    if (await fs.pathExists(path.resolve(pathname))) return path.resolve(pathname);
    if (await fs.pathExists(path.resolve(process.cwd(), pathname))) return path.resolve(process.cwd(), pathname);
    if (await fs.pathExists(path.resolve(__dirname, pathname))) return path.resolve(__dirname, pathname);
    try {
        return require.resolve(pathname);
    } catch (e) {}
    if (pathname.includes('/')) {
        const eles = pathname.split('/');
        let pkg = eles.shift();
        if (pkg.startsWith('@')) pkg = `${pkg}/${eles.shift()}`;
        const rest = eles.join('/');
        try {
            const p = path.dirname(require.resolve(path.join(pkg, 'package.json')));
            if (await fs.pathExists(path.resolve(p, rest))) return path.resolve(p, rest);
        } catch (e) {}
    }
    if (await fs.pathExists(path.resolve(os.homedir(), pathname))) return path.resolve(os.homedir(), pathname);
    if (await fs.pathExists(path.resolve(os.homedir(), '.hydro', pathname))) return path.resolve(os.homedir(), '.hydro', pathname);

    if (await fs.pathExists(path.resolve(os.homedir(), '.config', 'hydro', pathname))) {
        return path.resolve(os.homedir(), '.config', 'hydro', pathname);
    }
    if (doThrow) throw new Error(`File ${pathname} not found`);
    return null;
}

export function findFileSync(pathname: string, doThrow: boolean | Error = true) {
    if (fs.pathExistsSync(path.resolve(pathname))) return path.resolve(pathname);
    if (fs.pathExistsSync(path.resolve(process.cwd(), pathname))) return path.resolve(process.cwd(), pathname);
    if (fs.pathExistsSync(path.resolve(__dirname, pathname))) return path.resolve(__dirname, pathname);
    try {
        return require.resolve(pathname);
    } catch (e) {}
    if (pathname.includes('/')) {
        const eles = pathname.split('/');
        let pkg = eles.shift();
        if (pkg.startsWith('@')) pkg = `${pkg}/${eles.shift()}`;
        const rest = eles.join('/');
        try {
            const p = path.dirname(require.resolve(path.join(pkg, 'package.json')));
            if (fs.statSync(path.resolve(p, rest))) return path.resolve(p, rest);
        } catch (e) {}
    }
    if (fs.pathExistsSync(path.resolve(os.homedir(), pathname))) return path.resolve(os.homedir(), pathname);
    if (fs.pathExistsSync(path.resolve(os.homedir(), '.hydro', pathname))) return path.resolve(os.homedir(), '.hydro', pathname);
    if (fs.pathExistsSync(path.resolve(os.homedir(), '.config', 'hydro', pathname))) return path.resolve(os.homedir(), '.config', 'hydro', pathname);
    if (doThrow) throw typeof doThrow !== 'boolean' ? doThrow : new Error(`File ${pathname} not found`);
    return null;
}

export const htmlEncode = (str: string) =>
    str.replace(
        /[&<>'"]/g,
        (tag: string) =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                "'": '&#39;',
                '"': '&quot;',
            })[tag],
    );

export function Counter<T extends string | number = string>() {
    return new Proxy(
        {},
        {
            get: (target, prop) => {
                if (target[prop] === undefined) return 0;
                return target[prop];
            },
        },
    ) as Record<T, number>;
}

function canonical(p: string) {
    if (!p) return '';
    const safeSuffix = path.posix.normalize(`/${p.split('\\').join('/')}`);
    return path.join('.', safeSuffix);
}

function sanitize(prefix: string, name: string) {
    prefix = path.resolve(path.normalize(prefix));
    const parts = name.split('/');
    for (let i = 0, l = parts.length; i < l; i++) {
        const p = path.normalize(path.join(prefix, parts.slice(i, l).join(path.sep)));
        if (p.indexOf(prefix) === 0) {
            return p;
        }
    }
    return path.normalize(path.join(prefix, path.basename(name)));
}

export function sanitizePath(pathname: string) {
    const parts = pathname
        .replace(/\\/g, '/')
        .split('/')
        .filter((i) => i && i !== '.' && i !== '..');
    return parts.join(path.sep);
}

export const DEFAULT_EXTRACT_ZIP_MAX_ENTRIES = 10000;
export const DEFAULT_EXTRACT_ZIP_MAX_FILE_SIZE = 512 * 1024 * 1024;
export const DEFAULT_EXTRACT_ZIP_MAX_TOTAL_SIZE = 2 * 1024 * 1024 * 1024;

export interface ExtractZipConfig {
    overwrite?: boolean;
    duplicateError?: (name: string) => Error;
    strip?: boolean;
    signal?: AbortSignal;
    parseError?: (err: Error) => Error;
    maxEntries?: number;
    maxFileSize?: number;
    maxTotalSize?: number;
}

export async function extractZip<T>(zipOrEntries: ZipReader<T> | Entry[], dest: string, config: ExtractZipConfig = {}) {
    const {
        overwrite = false,
        strip = false,
        signal,
        maxEntries = DEFAULT_EXTRACT_ZIP_MAX_ENTRIES,
        maxFileSize = DEFAULT_EXTRACT_ZIP_MAX_FILE_SIZE,
        maxTotalSize = DEFAULT_EXTRACT_ZIP_MAX_TOTAL_SIZE,
    } = config;
    let entries: Entry[];
    if (Array.isArray(zipOrEntries)) entries = zipOrEntries;
    else {
        try {
            entries = await zipOrEntries.getEntries();
        } catch (e) {
            if (config.parseError) throw config.parseError(e);
            throw e;
        }
    }
    if (entries.length > maxEntries) {
        throw new Error(`Zip archive has too many entries: ${entries.length} exceeds limit ${maxEntries}`);
    }
    const first = entries[0];
    const shouldStrip = Boolean(
        strip &&
            first &&
            first.directory === true &&
            first.filename.endsWith('/') &&
            entries.every((i) => i.filename.startsWith(first.filename)),
    );
    const extractionState = { totalSize: 0 };
    for (const entry of entries) {
        const name = shouldStrip ? entry.filename.substring(first.filename.length) : entry.filename;
        const d = sanitize(dest, canonical(name));
        if (entry.directory === true) {
            await fs.mkdir(d, { recursive: true });
            continue;
        }
        if (fs.existsSync(d) && !overwrite) {
            if (config.duplicateError) throw config.duplicateError(name);
            continue;
        }
        if (typeof entry.uncompressedSize === 'number') {
            if (entry.uncompressedSize > maxFileSize) {
                throw new Error(`Zip entry too large: ${name} exceeds ${maxFileSize} bytes`);
            }
            if (extractionState.totalSize + entry.uncompressedSize > maxTotalSize) {
                throw new Error(`Zip archive too large: exceeds ${maxTotalSize} bytes`);
            }
        }
        const dir = path.dirname(d);
        if (!fs.existsSync(dir)) await fs.mkdir(dir, { recursive: true });
        const writeStream = fs.createWriteStream(d);
        let streamError: Error | null = null;
        writeStream.on('error', (err) => {
            streamError = err;
        });
        let entryBytes = 0;
        const countingWritable = new WritableStream<Uint8Array>({
            write(chunk) {
                if (streamError) return Promise.reject(streamError);
                entryBytes += chunk.byteLength;
                extractionState.totalSize += chunk.byteLength;
                if (entryBytes > maxFileSize) {
                    return Promise.reject(new Error(`Zip entry too large: ${name} exceeds ${maxFileSize} bytes`));
                }
                if (extractionState.totalSize > maxTotalSize) {
                    return Promise.reject(new Error(`Zip archive too large: exceeds ${maxTotalSize} bytes`));
                }
                return new Promise<void>((resolve, reject) => {
                    const onError = (err: Error) => {
                        writeStream.removeListener('drain', onDrain);
                        reject(err);
                    };
                    const onDrain = () => {
                        writeStream.removeListener('error', onError);
                        resolve();
                    };
                    writeStream.once('error', onError);
                    if (writeStream.write(chunk)) {
                        writeStream.removeListener('error', onError);
                        resolve();
                    } else {
                        writeStream.once('drain', onDrain);
                    }
                });
            },
            close() {
                if (streamError) return Promise.reject(streamError);
                return new Promise<void>((resolve, reject) => {
                    writeStream.once('error', reject);
                    writeStream.once('finish', () => {
                        writeStream.removeListener('error', reject);
                        resolve();
                    });
                    writeStream.end();
                });
            },
            abort() {
                if (!writeStream.destroyed) writeStream.destroy();
            },
        });
        try {
            const content = await entry.getData(countingWritable, { signal });
            if (!content) throw new Error('CANT_EXTRACT_FILE');
        } catch (err) {
            if (!writeStream.destroyed) writeStream.destroy();
            if (!writeStream.closed) {
                await new Promise<void>((resolve) => {
                    const done = () => resolve();
                    writeStream.once('close', done);
                    setTimeout(done, 100).unref?.();
                });
            }
            await fs.remove(d).catch(() => {});
            throw err;
        }
        await fs.utimes(d, entry.lastModDate, entry.lastModDate);
    }
    return {
        [Symbol.asyncDispose]: () => fs.remove(dest),
    };
}

export async function pipeRequest(req: superagent.Request, w: fs.WriteStream, timeout?: number, name?: string) {
    const effectiveTimeout = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? timeout : 60000;
    // SuperAgent passes the Node response to its parser but only declares the base stream methods.
    type DownloadResponse = superagent.Response & Partial<Pick<Readable, 'resume' | 'unpipe' | 'destroy'>>;
    let activeResp: DownloadResponse | null = null;
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const cleanupStreams = () => {
        if (activeResp) {
            try {
                activeResp.unpipe?.(w);
            } catch {}
            try {
                // fail() already rejects with the cause. Passing it to destroy would emit a second error.
                activeResp.destroy?.();
            } catch {}
            activeResp = null;
        }
        try {
            req.abort?.();
        } catch {}
        try {
            if (!w.destroyed) w.destroy();
        } catch {}
    };

    const removePartialFile = async () => {
        const targetPath = typeof w.path === 'string' ? w.path : Buffer.isBuffer(w.path) ? w.path.toString() : '';
        if (!targetPath) return;
        try {
            await fs.remove(targetPath);
        } catch {}
    };

    try {
        await new Promise<void>((resolve, reject) => {
            const fail = (err: unknown) => {
                if (settled) return;
                settled = true;
                reject(err);
            };
            const succeed = () => {
                if (settled) return;
                settled = true;
                resolve();
            };

            w.once('finish', succeed);
            w.on('error', fail);

            // Unbuffered SuperAgent completes its request at headers and forwards stream errors to a second emitter.
            deadline = setTimeout(() => {
                fail(Object.assign(new Error(`Timeout of ${effectiveTimeout}ms exceeded`), { timeout: effectiveTimeout }));
            }, effectiveTimeout);
            req.once('response', (response: superagent.Response) => response.on('error', fail));
            req.buffer(false)
                .timeout({
                    response: Math.min(10000, effectiveTimeout),
                    deadline: effectiveTimeout,
                })
                .parse((resp, cb) => {
                    activeResp = resp;
                    resp.on('error', fail);
                    resp.once('aborted', () => fail(new Error('aborted')));
                    if (resp.statusCode !== 200) {
                        activeResp.resume?.();
                        fail(new Error(`${resp.statusCode}`));
                        return;
                    }
                    resp.once('end', () => {
                        if (!settled) cb(null, undefined);
                    });
                    resp.pipe(w);
                })
                .catch(fail);
        });
    } catch (e: any) {
        cleanupStreams();
        if (!w.closed) {
            await new Promise<void>((resolve) => {
                const done = () => resolve();
                w.once('close', done);
                setTimeout(done, 100).unref?.();
            });
        }
        await removePartialFile();
        const isTimedOut = e?.errno === 'ETIMEDOUT' || e?.timeout !== undefined;
        throw new Error(`Download${isTimedOut ? 'Timedout' : 'Error'}(${name ? `${name}, ` : ''}${e?.message ?? e})`);
    } finally {
        clearTimeout(deadline);
    }
}

export * as yaml from 'js-yaml';
