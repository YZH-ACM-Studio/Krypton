import yaml from 'js-yaml';
import Schema from 'schemastery';
import { Context, Service } from './context';
import { Logger } from './logger';
import { AccountSetting, DomainSetting, DomainUserSetting, PreferenceSetting, SystemSetting } from './model/setting';

const logger = new Logger('settings');

declare module 'cordis' {
    interface Context {
        setting: SettingService;
    }
}

const T = <F extends (...args: any[]) => any>(origFunc: F, disposeFunc?) =>
    function method(this: Service, ...args: Parameters<F>) {
        this.ctx.effect(() => {
            const res = origFunc(...args);
            return () => (disposeFunc ? disposeFunc(res) : res());
        });
    };

export class SettingService extends Service {
    static inject = ['db'];
    static name = 'setting';
    static blacklist = ['__proto__', 'prototype', 'constructor'];

    settings: Schema[] = [];
    private systemConfig: any = {};
    configSource: string = '';
    private applied: any = {};

    PreferenceSetting = T(PreferenceSetting);
    AccountSetting = T(AccountSetting);
    DomainSetting = T(DomainSetting);
    DomainUserSetting = T(DomainUserSetting);
    SystemSetting = T(SystemSetting);

    constructor(ctx: Context) {
        super(ctx, 'setting');
    }

    async [Service.init]() {
        await this.loadConfig();
        return this.ctx.on('system/setting', (args) => {
            if (!args || typeof args !== 'object' || !Object.hasOwn(args, 'config') || typeof args.config !== 'string') return;
            if (args.config === this.configSource) return;
            try {
                this._applyConfigSource(args.config);
                logger.info('Synchronized config from broadcast');
            } catch (e) {
                logger.error('Failed to apply broadcast config', e.message);
            }
        });
    }

    _applySchema() {
        this.applied = this.settings.length ? Schema.intersect(this.settings)(this.systemConfig) : this.systemConfig;
    }

    private _applyConfigSource(source: string) {
        const nextSource = source || '{}';
        const parsed = yaml.load(nextSource) ?? {};
        const nextApplied = this.settings.length ? Schema.intersect(this.settings)(parsed) : parsed;
        this.configSource = nextSource;
        this.systemConfig = parsed;
        this.applied = nextApplied;
    }

    async loadConfig(broadcast = false) {
        const config = await this.ctx.db.collection('system').findOne(
            { _id: 'config' },
            {
                readPreference: 'primary',
                readConcern: 'majority',
            },
        );
        try {
            this._applyConfigSource(config?.value || '{}');
            if (broadcast) this.ctx.broadcast('system/setting', { config: this.configSource });
            else this.ctx.emit('system/setting', { config: this.configSource });
            logger.info('Successfully loaded config');
        } catch (e) {
            logger.error('Failed to load config', e.message);
        }
    }

    applyDelta(source: any, key: string, value: any) {
        const path = key.split('.');
        if (path.some((i) => SettingService.blacklist.includes(i))) return false;
        const t = path.pop();
        const root = JSON.parse(JSON.stringify(source));
        let cursor = root;
        for (const p of path) {
            cursor[p] ??= {};
            cursor = cursor[p];
        }
        cursor[t] = value;
        return root;
    }

    isPatchValid(key: string, value: any) {
        const root = this.applyDelta(this.systemConfig, key, value);
        try {
            Schema.intersect(this.settings)(root);
        } catch (e) {
            return false;
        }
        return true;
    }

    async saveConfig(config: any) {
        Schema.intersect(this.settings)(config);
        const value = yaml.dump(config);
        await this.ctx.db.collection('system').updateOne({ _id: 'config' }, { $set: { value } }, { upsert: true });
        await this.loadConfig(true);
    }

    _get(key: string) {
        const parts = key.split('.');
        if (parts.some((p) => SettingService.blacklist.includes(p.toString()))) throw new Error('Invalid path');
        let currentValue = this.applied;
        for (const p of parts) {
            if (!currentValue) return undefined;
            currentValue = currentValue[p];
        }
        return currentValue;
    }

    get(key: string) {
        return (this.ctx ? this.ctx.domain?.config?.[key.replace(/\./g, '$')] : null) ?? this._get(key) ?? global.Hydro?.model?.system?.get?.(key);
    }

    async setConfig(key: string, value: any) {
        const newConfig = this.applyDelta(this.systemConfig, key, value);
        await this.saveConfig(newConfig);
    }

    requestConfig<T, S>(s: Schema<T, S>): S {
        if (!this.settings.includes(s)) {
            this.ctx.effect(() => {
                logger.debug('Loading config', s);
                this.settings.push(s);
                this._applySchema();
                return () => {
                    logger.debug('Unloading config', s);
                    this.settings = this.settings.filter((v) => v !== s);
                    this._applySchema();
                };
            });
        }
        return s(this.systemConfig);
    }
}
