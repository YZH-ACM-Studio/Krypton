import { resolve } from 'path';
import cac from 'cac';
import fs from 'fs-extra';
import cache from 'koa-static-cache';
import { type FindCursor, ObjectId } from 'mongodb';
import {
    applyApiHandler,
    ConnectionHandler as ConnectionHandlerOriginal,
    type ErrorSurface,
    fitWebSocketCloseReason,
    Handler as HandlerOriginal,
    HydroError,
    lookupErrorMessageTranslation as lookupCoreErrorMessageTranslation,
    NotFoundError,
    resolveErrorLocale,
    resolveErrorTransport,
    UserFacingError,
    WebService,
} from '@hydrooj/framework';
import { Time } from '@hydrooj/utils';
import { Context } from '../context';
import { PermissionError, PrivilegeError } from '../error';
import type { DomainDoc } from '../interface';
import { classifyPermissionErrorRoute } from '../lib/permission-error-routing';
import { Logger } from '../logger';
import { PERM, PRIV } from '../model/builtin';
import * as opcount from '../model/opcount';
import * as OplogModel from '../model/oplog';
import system from '../model/system';
import db from './db';
import baseLayer from './layers/base';
import domainLayer from './layers/domain';
import userLayer from './layers/user';

const argv = cac().parse();
const ignoredLimit = `,${argv.options.ignoredLimit},`;

const logger = new Logger('server');

declare module '@hydrooj/framework' {
    export interface HandlerCommon {
        domain: DomainDoc;

        paginate<T>(cursor: FindCursor<T>, page: number, key: string): Promise<[docs: T[], numPages: number, count: number]>;
        paginate<T>(cursor: FindCursor<T>, page: number, limit: number): Promise<[docs: T[], numPages: number, count: number]>;
        progress(message: string, params: any[]): void;
        limitRate(op: string, periodSecs: number, maxOperations: number, defaultKey?: string): Promise<void>;
        renderTitle(str: string): string;
    }
}

export { Mutation, Query } from '@hydrooj/framework/api';
export * from '@hydrooj/framework/decorators';
export * from '@hydrooj/framework/validator';

/*
 * For security concern, some API requires sudo privilege to access.
 * And for some superadmin operations,
 * we do not allow them using a password to perform the sudo operation,
 * as most user choose to use "remember password" option.
 * When teachers are using a superuser account, accessing from classrooms,
 * it may lead to serious security issues.
 * !!! Please make sure that all superuser accounts have two factor authentication enabled. !!!
 */
export function requireSudo(target: any, funcName: string, obj: any) {
    const originalMethod = obj.value;
    obj.value = function sudo(this: Handler, ...args: any[]) {
        if (this.session.sudo && Date.now() - this.session.sudo < Time.hour) {
            if (this.session.sudoArgs?.referer) this.request.headers.referer = this.session.sudoArgs.referer;
            this.session.sudoArgs = null;
            return originalMethod.call(this, ...args);
        }
        this.session.sudoArgs = {
            method: this.request.method,
            referer: this.request.headers.referer,
            args: this.args,
            redirect: this.request.originalPath,
        };
        this.response.redirect = this.url('user_sudo');
        return 'cleanup';
    };
    return obj;
}

export class Handler extends HandlerOriginal {
    domain: DomainDoc;
}
export class ConnectionHandler extends ConnectionHandlerOriginal {
    domain: DomainDoc;
}

export async function apply(ctx: Context) {
    ctx.plugin(WebService, {
        keys: system.get('session.keys'),
        proxy: !!system.get('server.xproxy') || !!system.get('server.xff'),
        cors: system.get('server.cors') || '',
        upload: system.get('server.upload') || '10g',
        port: argv.options.port || system.get('server.port'),
        host: argv.options.host || system.get('server.host'),
        xff: system.get('server.xff'),
        xhost: system.get('server.xhost'),
    });
    if (process.env.HYDRO_CLI) return;
    await ctx.inject(['server', 'oauth', 'setting'], (childContext) => {
        const { server, on, oauth } = childContext;
        server.addHandlerLayer('init', async (c, next) => {
            const init = Date.now();
            try {
                await next();
            } finally {
                const finish = Date.now();
                if (finish - init > 5000) {
                    const method = c.request.method;
                    const id = await OplogModel.log(c.handler, 'slow_request', { method, processtime: finish - init });
                    logger.warn(`Slow handler: ID=${id}, `, method, c.path, `${finish - init}ms`);
                }
                // TODO metrics: calc avg response time
            }
        });

        applyApiHandler(childContext, 'api', '/api/:op');
        server.setDefaultContext(childContext);

        for (const addon of [...Object.values(global.addons)].reverse()) {
            const dir = resolve(addon, 'public');
            if (!fs.existsSync(dir)) continue;
            server.addServerLayer(
                `${addon}_public`,
                cache(dir, {
                    maxAge: argv.options.public ? 0 : 24 * 3600,
                }),
            );
        }

        server.addServerLayer('healthz', async (c, next) => {
            const method = String(c.method || '').toUpperCase();
            if ((method === 'GET' || method === 'HEAD') && (c.path === '/healthz' || /^\/d\/[^/]+\/healthz$/.test(c.path))) {
                c.status = 200;
                c.type = 'application/json; charset=utf-8';
                c.set('Cache-Control', 'no-store');
                c.body = method === 'HEAD' ? '' : '{"ok":true}';
                return;
            }
            await next();
        });
        server.addServerLayer('domain', domainLayer);
        server.addWSLayer('domain', domainLayer);
        server.addLayer('base', baseLayer);
        server.addLayer('user', userLayer);

        const cachedTranslate = ctx.i18n.translate;

        server.setEarlyErrorTransportResolver((error, surface) =>
            resolveErrorTransport(error, {
                locale: resolveErrorLocale({
                    surface,
                    authenticated: false,
                    domainLocale: system.get('server.language'),
                }),
                lookup: (template, locale) =>
                    lookupCoreErrorMessageTranslation(template, locale, (source, requestedLocale) => cachedTranslate(source, [requestedLocale])),
            }),
        );

        server.handlerMixin({
            url(name: string, ...kwargsList: Record<string, any>[]) {
                if (name === '#') return '#';
                let res = '#';
                const args: any = Object.create(null);
                const query: any = Object.create(null);
                for (const kwargs of kwargsList) {
                    for (const key in kwargs) {
                        if (kwargs[key] instanceof ObjectId) args[key] = kwargs[key].toHexString();
                        else if (key !== 'query') args[key] = kwargs[key].toString().replace(/\//g, '%2F');
                    }
                    for (const key in kwargs.query || {}) {
                        if (query[key] instanceof ObjectId) query[key] = kwargs.query[key].toHexString();
                        else query[key] = kwargs.query[key].toString();
                    }
                }
                try {
                    const { anchor } = args;
                    const host = this.domain?.host;
                    const target = args.domainId || this.args.domainId;
                    const matchesCustomHost = Boolean(
                        this.request.host &&
                        (Array.isArray(host) ? host.includes(this.request.host) : Boolean(host) && this.request.host === host),
                    );
                    const rootDomainId = matchesCustomHost ? this.args.domainId : 'system';
                    delete args.query;
                    res = server.router.url(name, args, { query }).toString();
                    if (anchor) res = `${res}#${anchor}`;
                    if (target && target !== rootDomainId) res = `/d/${target}${res}`;
                } catch (e) {
                    logger.warn(e.message);
                    logger.info('%s %o', name, args);
                    if (!e.message.includes('Expected') || !e.message.includes('to match')) logger.info('%s', e.stack);
                }
                return res;
            },
            translate(str: string) {
                if (!str) return '';
                const lang = this.user?.viewLang || this.session?.viewLang;
                const langs = lang ? [lang, ...this.context.acceptsLanguages()] : [...this.context.acceptsLanguages(), system.get('server.language')];
                return cachedTranslate(str.toString(), langs);
            },
            resolveErrorLocale(surface: ErrorSurface) {
                return resolveErrorLocale({
                    surface,
                    authenticated: !!this.user?._id,
                    userLocale: this.user?.viewLang,
                    sessionLocale: this.session?.viewLang,
                    requestLocales: this.context.acceptsLanguages(),
                    domainLocale: system.get('server.language'),
                });
            },
            lookupErrorMessageTranslation(template: string, locale: string) {
                return lookupCoreErrorMessageTranslation(template, locale, (source, requestedLocale) => cachedTranslate(source, [requestedLocale]));
            },
            paginate<T>(cursor: FindCursor<T>, page: number, key: string | number) {
                return db.paginate(cursor, page, typeof key === 'number' ? key : this.ctx.setting.get(`pagination.${key}`) || 20);
            },
            checkPerm(...args: bigint[]) {
                if (!this.user.hasPerm(...args)) {
                    if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new PermissionError(...args);
                    throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
                }
            },
            checkPriv(...args: number[]) {
                if (!this.user.hasPriv(...args)) throw new PrivilegeError(...args);
            },
            progress(message: string, params: any[] = []) {
                Hydro.model.message.sendInfo(this.user._id, JSON.stringify({ message, params }));
            },
            async limitRate(
                op: string,
                periodSecs: number,
                maxOperations: number,
                defaultKey = system.get('limit.by_user') ? '{{ip}}@{{user}}' : '{{ip}}',
            ) {
                if (ignoredLimit.includes(op)) return;
                if (this.user && this.user.hasPriv(PRIV.PRIV_UNLIMITED_ACCESS)) return;
                const overrideLimit = system.get(`limit.${op}`);
                if (overrideLimit) maxOperations = overrideLimit;
                // deprecated: remove boolean support in future
                if (typeof defaultKey === 'boolean') defaultKey = defaultKey ? '{{user}}' : '{{ip}}';
                const id = defaultKey.replace('{{ip}}', this.request.ip).replace('{{user}}', this.user?._id?.toString() || '0');
                await opcount.inc(op, id, periodSecs, maxOperations);
            },
            renderTitle(str: string) {
                const name = this.ctx.get('setting')?.get('server.name') || system.get('server.name');
                if (this.UiContext.extraTitleContent) return `${this.UiContext.extraTitleContent} - ${this.translate(str)} - ${name}`;
                return `${this.translate(str)} - ${name}`;
            },
        });
        server.httpHandlerMixin({
            async onerror(error: HydroError) {
                error.msg ||= () => error.message;
                const transport = this.resolveErrorTransport(error, this.request.json ? 'api' : 'legacy-ui');
                if (error instanceof UserFacingError && !process.env.DEV) error.stack = '';
                if (!(error instanceof NotFoundError) && !('nolog' in error)) {
                    logger.error(
                        `User: ${this.user._id}(${this.user.uname}) ${this.request.method}: /d/${this.domain._id}${this.request.path}`,
                        transport.error.message,
                        error.params,
                    );
                    if (error.stack) logger.error(error.stack);
                }
                const permissionErrorRoute = classifyPermissionErrorRoute(this.user, error);
                if (permissionErrorRoute === 'login') {
                    this.response.redirect = this.url('user_login', {
                        query: {
                            redirect: (this.context.originalPath || this.request.path) + this.context.search,
                        },
                    });
                } else if (permissionErrorRoute === 'domain_join') {
                    this.response.redirect = this.url('domain_join', {
                        domainId: 'system',
                        query: {
                            redirect: (this.context.originalPath || this.request.path) + this.context.search,
                            target: this.domain._id,
                        },
                    });
                } else {
                    if (transport.traceId) {
                        logger.error(
                            `[${transport.traceId}] Error transport diagnostic User: ${this.user._id}(${this.user.uname}) ${this.request.method}: /d/${this.domain._id}${this.request.path}`,
                            transport.internalError,
                        );
                    }
                    this.response.status = transport.status;
                    this.response.template = transport.template;
                    this.response.body = {
                        UserFacingError,
                        error: transport.error,
                    };
                }
            },
        });
        server.wsHandlerMixin({
            async onerror(err: HydroError) {
                const transport = this.resolveErrorTransport(err, 'websocket');
                if (![NotFoundError, PrivilegeError, PermissionError].some((i) => err instanceof i) || this.user?._id !== 0) {
                    logger.error(`Path:${this.request.path}, User:${this.user?._id}(${this.user?.uname})`, transport.error.message, err.params);
                    logger.error(err);
                }
                if (transport.traceId) {
                    logger.error(
                        `[${transport.traceId}] WebSocket error transport diagnostic User: ${this.user?._id}(${this.user?.uname}) Path:${this.request.path}`,
                        transport.internalError,
                    );
                }
                if (err instanceof UserFacingError) err.stack = this.request.path;
                this.send({
                    error: transport.error,
                });
                this.close(4000, fitWebSocketCloseReason(transport.error.message));
            },
        });

        on('handler/create', async (h) => {
            h.user = h.context.HydroContext.user as any;
            h.domain = h.context.HydroContext.domain as any;
            h.translate = h.translate.bind(h);
            h.url = h.url.bind(h);
            h.ctx = h.ctx.extend({ domain: h.domain });
        });
        on('handler/create/http', async (h) => {
            if (!argv.options.benchmark && !h.notUsage) await h.limitRate('global', 5, 100);
            h.loginMethods = Object.entries(oauth.providers)
                .filter(([_, v]) => !v.hidden)
                .map(([k, v]) => ({
                    id: k,
                    icon: v.icon,
                    text: v.text,
                    name: v.name,
                }));
            if ((!('noCheckPermView' in h) || !h.noCheckPermView) && !h.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) h.checkPerm(PERM.PERM_VIEW);
            if (h.context.pendingError) throw h.context.pendingError;
        });
        on('handler/create/ws', async (h) => {
            if (h.context.pendingError) throw h.context.pendingError;
        });
    });
}
