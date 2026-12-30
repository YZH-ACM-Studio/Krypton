import { exec } from 'child_process';
import { inspect } from 'util';
import * as yaml from 'js-yaml';
import { isEqual } from 'lodash';
import Schema from 'schemastery';
import { localizeErrorParameter, NotLaunchedByPM2Error, ValidationError } from '../error';
import { Logger } from '../logger';
import { PRIV, STATUS } from '../model/builtin';
import record from '../model/record';
import * as setting from '../model/setting';
import system from '../model/system';
import { ConnectionHandler, Handler, param, requireSudo, Types } from '../service/server';
import { JudgeResultCallbackContext } from './judge';

const logger = new Logger('manage');

function set(key: string, value: any) {
    if (setting.SYSTEM_SETTINGS_BY_KEY[key]) {
        const s = setting.SYSTEM_SETTINGS_BY_KEY[key];
        if (s.flag & (setting.FLAG_DISABLED | setting.FLAG_HIDDEN)) return undefined;
        if (s.flag & setting.FLAG_SECRET && !value) return undefined;
        let converted = value;
        if (s.type === 'boolean') {
            converted = value === 'on';
        } else if (s.type === 'number') {
            if (typeof value === 'string' && !value.trim()) throw new ValidationError(key);
            if (!Number.isSafeInteger(+value)) throw new ValidationError(key);
            converted = +value;
        } else if (s.type === 'float') {
            if (typeof value === 'string' && !value.trim()) throw new ValidationError(key);
            if (Number.isNaN(+value)) throw new ValidationError(key);
            converted = +value;
        } else if (s.subType === 'yaml') {
            try {
                yaml.load(value);
            } catch (e) {
                throw new ValidationError(key);
            }
        } else if (s.subType === 'json') {
            try {
                JSON.parse(value);
            } catch (e) {
                throw new ValidationError(key);
            }
        }
        if (s.validation && !s.validation(converted)) throw new ValidationError(key);
        return converted;
    }
    return undefined;
}

class SystemHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }
}

class SystemMainHandler extends SystemHandler {
    async get() {
        this.response.redirect = this.url('manage_dashboard');
    }
}

export class SystemCheckConnHandler extends ConnectionHandler {
    id = '';

    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        await this.check();
    }

    async check() {
        const log = (payload: any) => this.send({ type: 'log', payload });
        const warn = (payload: any) => this.send({ type: 'warn', payload });
        const error = (payload: any) => this.send({ type: 'error', payload });
        try {
            await this.ctx.check.run(this, log, warn, error, (id) => {
                this.id = id;
            });
        } finally {
            this.id = '';
        }
    }

    async cleanup() {
        if (this.id) {
            const id = this.id;
            this.id = '';
            await this.ctx.check.cancel(id);
        }
    }
}

class SystemDashboardHandler extends SystemHandler {
    async get() {
        this.response.template = 'manage_dashboard.html';
    }

    async postRestart() {
        if (!process.env.pm_cwd) throw new NotLaunchedByPM2Error();
        exec(`pm2 reload "${process.env.name}"`);
        this.back();
    }
}

class SystemScriptHandler extends SystemHandler {
    @requireSudo
    async get() {
        this.response.template = 'manage_script.html';
        this.response.body.scripts = global.Hydro.script;
    }

    @requireSudo
    @param('id', Types.Name)
    @param('args', Types.Content, true)
    async post(domainId: string, id: string, raw = '{}') {
        if (!global.Hydro.script[id]) throw new ValidationError('id');
        let args = JSON.parse(raw);
        if (typeof global.Hydro.script[id].validate === 'function') {
            args = global.Hydro.script[id].validate(args);
        }
        const rid = await record.add(domainId, -1, this.user._id, '-', id, false, { input: [raw], type: 'pretest' });
        const c = new JudgeResultCallbackContext(this.ctx, { type: 'judge', domainId, rid });
        c.next({ message: `Running script: ${id} `, status: STATUS.STATUS_JUDGING });
        const start = Date.now();
        // Maybe async?
        global.Hydro.script[id]
            .run(args, (data) => c.next(data))
            .then((ret: any) =>
                c.end({
                    status: STATUS.STATUS_ACCEPTED,
                    message: inspect(ret, false, 10, true),
                    judger: 1,
                    time: Date.now() - start,
                    memory: 0,
                }),
            )
            .catch((err: Error) => {
                logger.error(err);
                c.end({
                    status: STATUS.STATUS_SYSTEM_ERROR,
                    message: `${err.message} \n${(err as any).params || []} \n${err.stack} `,
                    judger: 1,
                    time: Date.now() - start,
                    memory: 0,
                });
            });
        this.response.body = { rid };
        this.response.redirect = this.url('record_detail', { rid });
    }
}

export class SystemSettingHandler extends SystemHandler {
    @requireSudo
    async get() {
        this.response.template = 'manage_setting.html';
        this.response.body.current = {};
        this.response.body.settings = setting.SYSTEM_SETTINGS.filter((s) => !(s.flag & setting.FLAG_HIDDEN));
        for (const s of this.response.body.settings) {
            if (s.flag & setting.FLAG_SECRET) continue;
            this.response.body.current[s.key] = system.get(s.key);
        }
    }

    @requireSudo
    async post(args: any) {
        const booleanKeys = args.booleanKeys || {};
        delete args.booleanKeys;
        const nextValues = new Map<string, any>();
        const collectValues = (obj: Record<string, any>, prefix = '') => {
            for (const key of Object.keys(obj)) {
                const raw = obj[key];
                const fullKey = prefix ? `${prefix}.${key}` : key;
                if (raw && typeof raw === 'object' && !Array.isArray(raw) && !setting.SYSTEM_SETTINGS_BY_KEY[fullKey]) {
                    collectValues(raw, fullKey);
                } else if (prefix || setting.SYSTEM_SETTINGS_BY_KEY[fullKey]) {
                    const val = set(fullKey, raw);
                    if (val !== undefined) nextValues.set(fullKey, val);
                }
            }
        };
        const hasSubmitted = (obj: any, fullKey: string) => {
            if (obj && typeof obj === 'object' && Object.hasOwn(obj, fullKey) && obj[fullKey]) return true;
            let cursor = obj;
            for (const part of fullKey.split('.')) {
                if (!cursor || typeof cursor !== 'object') return false;
                cursor = cursor[part];
            }
            return Boolean(cursor);
        };
        const collectBooleanKeys = (obj: Record<string, any>, prefix = '') => {
            for (const key of Object.keys(obj)) {
                const raw = obj[key];
                const fullKey = prefix ? `${prefix}.${key}` : key;
                if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                    collectBooleanKeys(raw, fullKey);
                } else {
                    const def = setting.SYSTEM_SETTINGS_BY_KEY[fullKey];
                    if (
                        def?.type === 'boolean' &&
                        !(def.flag & (setting.FLAG_DISABLED | setting.FLAG_HIDDEN | setting.FLAG_SECRET)) &&
                        !hasSubmitted(args, fullKey)
                    ) {
                        if (def.validation && !def.validation(false)) throw new ValidationError(fullKey);
                        nextValues.set(fullKey, false);
                    }
                }
            }
        };
        if (args && typeof args === 'object') collectValues(args);
        if (booleanKeys && typeof booleanKeys === 'object') collectBooleanKeys(booleanKeys);

        const updates: Array<[string, any]> = [];
        for (const [fullKey, val] of nextValues) {
            const current = system.get(fullKey);
            const effectiveCurrent = current !== undefined ? current : setting.SYSTEM_SETTINGS_BY_KEY[fullKey]?.value;
            if (!isEqual(effectiveCurrent, val)) {
                updates.push([fullKey, val]);
            }
        }
        if (updates.length) {
            const persisted = await Promise.all(
                updates.map(async ([fullKey, val]) => [fullKey, await system.set(fullKey, val, false)] as const),
            );
            const diff: Record<string, any> = {};
            for (const [fullKey, val] of persisted) diff[fullKey] = val;
            this.ctx.broadcast('system/setting', diff);
        }
        this.back();
    }
}

class SystemConfigHandler extends SystemHandler {
    @requireSudo
    async get() {
        this.response.template = 'manage_config.html';
        let value = this.ctx.setting.configSource;

        const processNode = (node: any, schema: Schema<any, any>, parent?: any, accessKey?: string) => {
            if (!node) return;
            if (['union', 'intersect'].includes(schema.type)) {
                for (const item of schema.list) processNode(node, item, parent, accessKey);
            }
            if (parent && (schema.meta.secret === true || schema.meta.role === 'secret')) {
                if (schema.type === 'string') parent[accessKey] = '[hidden]';
                // TODO support more types
            }
            if (schema.type === 'object') {
                for (const key in schema.dict) processNode(node[key], schema.dict[key], node, key);
            }
        };

        try {
            const temp = yaml.load(this.ctx.setting.configSource);
            for (const schema of this.ctx.setting.settings) processNode(temp, schema);
            value = yaml.dump(temp);
        } catch (e) {
            logger.error('Failed to process config', e.message);
        }
        this.response.body = {
            schema: Schema.intersect(this.ctx.setting.settings).toJSON(),
            value,
        };
    }

    @requireSudo
    @param('value', Types.String)
    async post({}, value: string) {
        const oldConfig = yaml.load(this.ctx.setting.configSource);
        let config;
        const processNode = (node: any, old: any, schema: Schema<any, any>, parent?: any, accessKey?: string) => {
            if (!node) return;
            if (['union', 'intersect'].includes(schema.type)) {
                for (const item of schema.list) processNode(node, old, item, parent, accessKey);
            }
            if (parent && (schema.meta.secret === true || schema.meta.role === 'secret')) {
                if (node === '[hidden]') parent[accessKey] = old;
                // TODO support more types
            }
            if (schema.type === 'object' && typeof node === 'object') {
                for (const key in schema.dict) {
                    const nextOld = old && typeof old === 'object' ? old[key] : undefined;
                    processNode(node[key], nextOld, schema.dict[key], node, key);
                }
            }
        };

        try {
            config = yaml.load(value);
            for (const schema of this.ctx.setting.settings) processNode(config, oldConfig, schema, null, '');
        } catch (e) {
            throw localizeErrorParameter(
                new ValidationError('value', '', e.message),
                2,
                'The server configuration could not be parsed: {0}',
                e.message,
            );
        }
        await this.ctx.setting.saveConfig(config);
        this.back();
    }
}

class SystemUserImportHandler extends SystemHandler {
    async get() {
        this.response.redirect = this.url('admin_accounts', { query: { view: 'import' } });
    }

    async post() {
        this.response.redirect = this.url('admin_accounts', { query: { view: 'import' } });
    }
}

class SystemUserPrivHandler extends SystemHandler {
    async get() {
        this.response.redirect = this.url('admin_accounts', { query: { view: 'permissions' } });
    }

    async post() {
        this.response.redirect = this.url('admin_accounts', { query: { view: 'permissions' } });
    }
}

export const inject = ['setting', 'check'];
export async function apply(ctx) {
    ctx.Route('manage', '/manage', SystemMainHandler);
    ctx.Route('manage_dashboard', '/manage/dashboard', SystemDashboardHandler);
    ctx.Route('manage_script', '/manage/script', SystemScriptHandler);
    ctx.Route('manage_setting', '/manage/setting', SystemSettingHandler);
    ctx.Route('manage_config', '/manage/config', SystemConfigHandler);
    ctx.Route('manage_user_import', '/manage/userimport', SystemUserImportHandler);
    ctx.Route('manage_user_priv', '/manage/userpriv', SystemUserPrivHandler);
    ctx.Connection('manage_check', '/manage/check-conn', SystemCheckConnHandler);
}
