import { hostname } from 'os';
import { AggregatorRegistry, MetricObjectWithValues, MetricValue } from 'prom-client';
import { Context, Handler, Schema, superagent, SystemModel } from 'hydrooj';
import { createRegistry } from './metrics';

declare module 'hydrooj' {
    interface EventMap {
        metrics: (id: string, metrics: any) => void;
    }
    interface SystemKeys {
        'prom-client.name': string;
        'prom-client.password': string;
        'prom-client.gateway': string;
        'prom-client.collect_rate': number;
    }
}

export interface InstanceMetricsEntry {
    metrics: MetricObjectWithValues<MetricValue<string>>[];
    updatedAt: number;
}

export const PUSH_GATEWAY_TIMEOUT = { response: 4000, deadline: 4500 } as const;

export const instances: Record<string, InstanceMetricsEntry> = {};
let activeCollectIntervalMs = 5000;

export function getCollectIntervalMs(): number {
    const rate = +SystemModel.get('prom-client.collect_rate') || 1;
    return 5000 * (Number.isFinite(rate) && rate > 0 ? rate : 1);
}

export function getInstanceTtlMs(collectIntervalMs = activeCollectIntervalMs): number {
    return Math.max(3 * collectIntervalMs, 60000);
}

export function evictStaleInstances(now = Date.now(), collectIntervalMs = activeCollectIntervalMs): string[] {
    const ttlMs = getInstanceTtlMs(collectIntervalMs);
    const evicted: string[] = [];
    for (const [id, entry] of Object.entries(instances)) {
        if (!entry || typeof entry.updatedAt !== 'number' || now - entry.updatedAt > ttlMs) {
            delete instances[id];
            evicted.push(id);
        }
    }
    return evicted;
}

export class MetricsHandler extends Handler {
    noCheckPermView = true;
    notUsage = true;

    async get() {
        if (!this.request.headers.authorization) {
            this.response.status = 401;
            this.response.body = {};
            this.response.addHeader('WWW-Authenticate', 'Basic');
            return;
        }
        const [name, password] = SystemModel.getMany(['prom-client.name', 'prom-client.password']);
        const key = this.request.headers.authorization.split('Basic ')?.[1];
        if (!key || key !== Buffer.from(`${name}:${password}`).toString('base64')) {
            this.response.status = 403;
            this.response.body = {};
            return;
        }
        evictStaleInstances(Date.now(), activeCollectIntervalMs);
        this.response.body = await AggregatorRegistry.aggregate(Object.values(instances).map((entry) => entry.metrics)).metrics();
        this.response.type = 'text/plain';
    }
}

export function apply(ctx: Context) {
    ctx.setting.SystemSetting(
        Schema.object({
            'prom-client': Schema.object({
                name: Schema.string().description('basic auth username while requesting metrics').default('admin'),
                password: Schema.string().role('password').description('basic auth password while requesting metrics').default('admin'),
                gateway: Schema.string().role('gateway').description('Leave blank to disable push gateway').default(''),
                collect_rate: Schema.number().role('collect_rate').default(1).description('Collect rate'),
            }),
        }),
    );
    if (process.env.HYDRO_CLI) return;
    const registry = createRegistry(ctx);
    const collectIntervalMs = getCollectIntervalMs();
    activeCollectIntervalMs = collectIntervalMs;
    const clearInstances = () => {
        for (const key of Object.keys(instances)) delete instances[key];
    };
    ctx.on('dispose', clearInstances);
    if (typeof (ctx as { effect?: unknown }).effect === 'function') {
        ctx.effect(() => clearInstances);
    }
    ctx.on('metrics', (id, metrics) => {
        instances[id] = { metrics, updatedAt: Date.now() };
    });
    let pushError = '';
    let collecting = false;
    ctx.interval(
        async () => {
            if (collecting) return;
            collecting = true;
            try {
                evictStaleInstances(Date.now(), collectIntervalMs);
                const [gateway, name, pass] = SystemModel.getMany(['prom-client.gateway', 'prom-client.name', 'prom-client.password']);
                const instanceId = process.env.NODE_APP_INSTANCE || '0';
                if (gateway) {
                    const prefix = gateway.endsWith('/') ? gateway : `${gateway}/`;
                    const endpoint = `${prefix}metrics/job/hydro-web/instance/${encodeURIComponent(hostname())}:${instanceId}`;
                    let req = superagent.post(endpoint).timeout(PUSH_GATEWAY_TIMEOUT);
                    if (name) req = req.auth(name, pass, { type: 'basic' });
                    await req.send(await registry.metrics());
                } else {
                    const id = `${hostname()}/${instanceId}`;
                    const metrics = await registry.getMetricsAsJSON();
                    instances[id] = { metrics, updatedAt: Date.now() };
                    ctx.broadcast('metrics', id, metrics);
                }
                pushError = '';
            } catch (e) {
                pushError = e.message;
            } finally {
                collecting = false;
            }
        },
        collectIntervalMs,
    );
    ctx.inject(['check'], (c) => {
        const gateway = SystemModel.get('prom-client.gateway');
        c.check.addChecker('prom-client', async (_, log, warn, error) => {
            if (pushError) error(`Prometheus push error: ${pushError}`);
            else if (gateway) log(`Prometheus pushed to gateway: ${gateway}`);
            else log('Prometheus metrics server running.');
        });
    });
    ctx.Route('metrics', '/metrics', MetricsHandler);
}
