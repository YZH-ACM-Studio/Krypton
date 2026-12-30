import path from 'path';
import { SpanStatusCode } from '@opentelemetry/api';
import PQueue from 'p-queue';
import superagent from 'superagent';
import WebSocket from 'ws';
import type { LangConfig } from '@hydrooj/common';
import { fs, pipeRequest } from '@hydrooj/utils';
import * as sysinfo from '@hydrooj/utils/lib/sysinfo';
import type { JudgeResultBody } from 'hydrooj';
import { getConfig } from '../config';
import { FormatError, SystemError } from '../error';
import { compilerVersions, stackSize as getStackSize } from '../info';
import { Session } from '../interface';
import log from '../log';
import { JudgeTask } from '../task';
import { extractSid, mergeCookieHeader } from './cookie';

export { extractSid, mergeCookieHeader } from './cookie';

function removeNixPath(text: string) {
    return text.replace(/\/nix\/store\/[a-z0-9]{32}-/g, '/nix/');
}

export default class Hydro implements Session {
    ws: WebSocket | null = null;
    language: Record<string, LangConfig>;
    private retryTimer: NodeJS.Timeout | null = null;
    private cookieInterval: NodeJS.Timeout | null = null;
    private statusInterval: NodeJS.Timeout | null = null;
    private disposed = false;
    private taskConnections = new WeakMap<JudgeTask, WebSocket>();

    constructor(public config) {
        this.config.detail ??= true;
        this.config.cookie ||= '';
        this.config.last_update_at ||= 0;
        if (!this.config.server_url.startsWith('http')) this.config.server_url = `http://${this.config.server_url}`;
        if (!this.config.server_url.endsWith('/')) this.config.server_url = `${this.config.server_url}/`;
        this.getLang = this.getLang.bind(this);
    }

    private isSameOrigin(targetUrl: URL): boolean {
        return targetUrl.origin === new URL(this.config.server_url).origin;
    }

    get(url: string) {
        const resolved = new URL(url, this.config.server_url);
        const req = superagent.get(resolved.toString());
        if (this.config.cookie && this.isSameOrigin(resolved)) req.set('Cookie', this.config.cookie);
        return req;
    }

    post(url: string, data?: any) {
        const resolved = new URL(url, this.config.server_url);
        const t = superagent.post(resolved.toString()).set('Accept', 'application/json');
        if (this.config.cookie && this.isSameOrigin(resolved)) t.set('Cookie', this.config.cookie);
        return data ? t.send(data) : t;
    }

    async init() {
        await this.setCookie(this.config.cookie || '');
        await this.ensureLogin();
        if (this.cookieInterval) clearInterval(this.cookieInterval);
        this.cookieInterval = setInterval(() => {
            this.get('')
                .then((res) => this.updateCookieFromHeaders(res?.headers))
                .catch((e) => log.error(e));
        }, 30000000); // Cookie refresh only
    }

    private stopStatusInterval() {
        if (this.statusInterval) {
            clearInterval(this.statusInterval);
            this.statusInterval = null;
        }
    }

    private scheduleRetry(queue: PQueue) {
        if (this.disposed || this.retryTimer) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.disposed) this.retry(queue);
        }, 30000);
    }

    async fetchFile<T extends string | null>(namespace: T, files: Record<string, string>, ctx: JudgeTask): Promise<T extends null ? string : null> {
        if (!namespace) {
            // record-related resource (code)
            const name = Object.keys(files)[0].split('#')[0];
            const res = await this.post('judge/files', { id: name });
            const target = Object.values(files)[0] || path.join(getConfig('tmp_dir'), Math.random().toString(36).substring(2));
            await pipeRequest(this.get(res.body.url), fs.createWriteStream(target), 60000, name);
            return target as any;
        }
        const [domainId, pid] = namespace.split('/');
        await this.ensureLogin();
        const res = await this.post(`/d/${domainId}/judge/files`, {
            pid: +pid,
            files: Object.keys(files),
        });
        if (!res.body.links) throw new FormatError('problem not exist');
        const queue = new PQueue({ concurrency: 10 });
        const errorState: { first: unknown } = { first: null };
        const captureError = (e: unknown) => {
            if (!errorState.first) errorState.first = e;
            queue.clear();
        };
        queue.on('error', captureError);
        for (const name in res.body.links) {
            queue.add(async () => {
                if (errorState.first) return;
                using span = ctx.startChildSpan('judge.fetchFile', { name });
                if (name.includes('/')) await fs.ensureDir(path.dirname(files[name]));
                const req = this.get(res.body.links[name]);
                const w = fs.createWriteStream(files[name]);
                try {
                    await pipeRequest(req, w, 60000, name);
                } catch (e) {
                    w.destroy();
                    throw e;
                }
                span.setStatus({ code: SpanStatusCode.OK });
            }).catch(captureError);
        }
        await queue.onIdle();
        if (errorState.first) throw errorState.first;
        return null;
    }

    async postFile(target: string, filename: string, file: string, retry = 3) {
        try {
            await this.post('judge/upload')
                .field('rid', target)
                .field('name', filename)
                .attach('file', await fs.readFile(file));
        } catch (e) {
            if (!retry) {
                log.error('PostFile Fail: %s %s %o', target, filename, e);
                throw e;
            }
            await new Promise((resolve) => {
                setTimeout(resolve, 1000);
            });
            await this.postFile(target, filename, file, retry - 1);
        }
    }

    getLang(name: string, doThrow = true) {
        if (this.language[name]) return this.language[name];
        if (name === 'cpp' && this.language.cc) return this.language.cc;
        if (doThrow) throw new SystemError('Unsupported language {0}', [name]);
        return null;
    }

    send(rid: string, key: 'next' | 'end', data: Partial<JudgeResultBody>, targetWs?: WebSocket | null) {
        if (data.case && typeof data.case.message === 'string') data.case.message = removeNixPath(data.case.message);
        if (typeof data.message === 'string') data.message = removeNixPath(data.message);
        if (typeof data.compilerText === 'string') data.compilerText = removeNixPath(data.compilerText);
        const ws = targetWs !== undefined ? targetWs : this.ws;
        if (this.disposed || !ws || ws !== this.ws || ws.readyState !== WebSocket.OPEN) {
            log.warn('[%s] Skipping %s for rid=%s: WebSocket is not open or connection changed', this.config.host, key, rid);
            return false;
        }
        ws.send(JSON.stringify({ ...data, rid, key }));
        return true;
    }

    getReporter(t: JudgeTask) {
        const boundWs = this.taskConnections.get(t);
        const targetWs = boundWs !== undefined ? boundWs : this.ws;
        const next = (data: Partial<JudgeResultBody>) => {
            log.debug('Next: %o', data);
            const performanceMode = !t.meta?.hackRejudge && (getConfig('performance') || t.meta?.rejudge);
            if (performanceMode && data.case && !data.compilerText && !data.message) {
                t.callbackCache ||= [];
                t.callbackCache.push(data.case);
                // TODO use rate-limited send
                // FIXME handle fields like score, time, memory, etc
            } else {
                this.send(t.request.rid, 'next', data, targetWs);
            }
        };
        const end = (data: Partial<JudgeResultBody>) => {
            log.info('End: %o', data);
            if (t.callbackCache) data.cases = t.callbackCache;
            this.send(t.request.rid, 'end', data, targetWs);
        };
        return { next, end };
    }

    async consume(queue: PQueue) {
        if (this.disposed) return;
        log.info('正在连接 %sjudge/conn', this.config.server_url);
        this.stopStatusInterval();
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        const sid = extractSid(this.config.cookie);
        if (!sid) {
            throw new Error(`[${this.config.host}] Missing or malformed sid cookie`);
        }
        if (this.disposed) return;
        const ws = new WebSocket(`${this.config.server_url.replace(/^http/i, 'ws')}judge/conn`, {
            headers: {
                Authorization: `Bearer ${sid}`,
            },
        });
        this.ws = ws;
        const config: { prio?: number; concurrency?: number; lang?: string[] } = {};
        if (this.config.minPriority !== undefined) config.prio = this.config.minPriority;
        if (this.config.concurrency !== undefined) config.concurrency = this.config.concurrency;
        if (this.config.lang?.length) config.lang = this.config.lang;
        const content = Object.keys(config).length ? JSON.stringify({ key: 'config', ...config }) : '{"key":"ping"}';
        let compilers = {};
        let sendStatus = () => {};
        let stackSize = 0;
        ws.on('message', (data) => {
            if (this.disposed || this.ws !== ws) return;
            if (data.toString() === 'ping') {
                if (ws.readyState === WebSocket.OPEN) ws.send('pong');
                return;
            }
            const request = JSON.parse(data.toString());
            if (request.language) {
                this.language = request.language;
                Promise.allSettled([compilerVersions(this.language), getStackSize()]).then(([compiler, stack]) => {
                    compilers = compiler.status === 'fulfilled' ? compiler.value : {};
                    stackSize = stack.status === 'fulfilled' ? stack.value : 0;
                    sendStatus();
                });
            }
            if (request.task) {
                queue.add(() => {
                    if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                    const task = new JudgeTask(this, request.task);
                    this.taskConnections.set(task, ws);
                    return task.handle().catch((e) => log.error(e));
                });
            }
        });
        await new Promise<void>((resolve, reject) => {
            let opened = false;
            const handleDisconnect = (err?: unknown) => {
                const isCurrent = this.ws === ws;
                if (isCurrent) {
                    this.stopStatusInterval();
                    this.ws = null;
                }
                if (!opened) {
                    reject(err instanceof Error ? err : new Error('WebSocket closed before opening'));
                } else if (isCurrent) {
                    this.scheduleRetry(queue);
                }
            };
            ws.on('close', (data, reason) => {
                log.warn(`[${this.config.host}] Websocket 断开:`, data, reason.toString());
                handleDisconnect();
            });
            ws.on('error', (e) => {
                log.error(`[${this.config.host}] Websocket 错误:`, e);
                handleDisconnect(e);
            });
            ws.once('open', async () => {
                if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                    try {
                        ws.close();
                    } catch {
                        /* ignore */
                    }
                    resolve();
                    return;
                }
                opened = true;
                ws.send(content);
                ws.send('{"key":"start"}');
                if (!this.config.noStatus) {
                    let info: Awaited<ReturnType<typeof sysinfo.get>>;
                    try {
                        info = await sysinfo.get();
                    } catch (err) {
                        log.error(`[${this.config.host}] Failed to collect sysinfo:`, err);
                        if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                            try {
                                ws.close();
                            } catch {
                                /* ignore */
                            }
                        }
                        resolve();
                        return;
                    }
                    if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                        try {
                            ws.close();
                        } catch {
                            /* ignore */
                        }
                        resolve();
                        return;
                    }
                    ws.send(JSON.stringify({ key: 'status', info: { ...info, stackSize } }));
                    sendStatus = () => {
                        if (!this.disposed && this.ws === ws && ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({ key: 'status', info: { ...info, compilers, stackSize } }));
                        }
                    };
                    this.stopStatusInterval();
                    this.statusInterval = setInterval(async () => {
                        if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
                            if (this.disposed || this.ws === ws) this.stopStatusInterval();
                            return;
                        }
                        const [mid, inf] = await sysinfo.update();
                        if (this.disposed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
                        ws.send(
                            JSON.stringify({
                                key: 'status',
                                info: {
                                    mid,
                                    ...inf,
                                    compilers,
                                    stackSize,
                                },
                            }),
                        );
                    }, 1200000);
                }
                resolve();
            });
        });
        if (!this.disposed && this.ws === ws) {
            log.info(`[${this.config.host}] 已连接`);
        }
    }

    dispose() {
        this.disposed = true;
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.stopStatusInterval();
        if (this.cookieInterval) {
            clearInterval(this.cookieInterval);
            this.cookieInterval = null;
        }
        const ws = this.ws;
        this.ws = null;
        ws?.close?.();
    }

    async setCookie(cookie: string) {
        this.config.cookie = typeof cookie === 'string' ? cookie : '';
    }

    private async updateCookieFromHeaders(headers?: Record<string, any>) {
        const setCookie = headers?.['set-cookie'];
        if (!setCookie || (Array.isArray(setCookie) && !setCookie.length)) return;
        const merged = mergeCookieHeader(this.config.cookie, setCookie);
        if (merged !== this.config.cookie) {
            await this.setCookie(merged);
        }
    }

    async login() {
        log.info('[%s] Updating session', this.config.host);
        const res = await this.post('login', {
            uname: this.config.uname,
            password: this.config.password,
            rememberme: 'on',
            judge: 'on',
        });
        const setCookie = res.headers?.['set-cookie'];
        await this.setCookie(mergeCookieHeader('', setCookie));
    }

    async ensureLogin() {
        if (!extractSid(this.config.cookie)) {
            await this.login();
            return;
        }
        try {
            const res = await this.get('judge/files').set('Accept', 'application/json');
            await this.updateCookieFromHeaders(res?.headers);
            // Redirected to /login
            if (res.body?.url || !extractSid(this.config.cookie)) await this.login();
        } catch (e) {
            await this.login();
        }
    }

    async retry(queue: PQueue) {
        if (this.disposed) return;
        try {
            await this.ensureLogin();
            if (this.disposed) return;
            await this.consume(queue);
        } catch (e) {
            log.error(`[${this.config.host}] 重连失败:`, e);
            this.scheduleRetry(queue);
        }
    }
}
