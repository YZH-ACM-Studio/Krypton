// Hydro Integration

import { randomUUID } from 'node:crypto';
import path from 'path';
import { fs } from '@hydrooj/utils';
import * as sysinfo from '@hydrooj/utils/lib/sysinfo';
import {
    Context as HydroContext,
    db,
    JudgeHandler,
    JudgeResultCallbackContext,
    ObjectId,
    RecordModel,
    SettingModel,
    StorageModel,
    TaskModel,
} from 'hydrooj';
import { langs } from 'hydrooj/src/model/setting';
import { getConfig, onConfigChange } from '../config';
import { SystemError } from '../error';
import { compilerVersions, stackSize } from '../info';
import { JudgeRequest, Session } from '../interface';
import logger from '../log';
import { versionCheck } from '../sandbox';
import { JudgeTask } from '../task';
import { initTracing } from '../tracing';

export const session: Omit<Session, 'getReporter'> = {
    config: {
        get detail() {
            return getConfig('detail');
        },
    },
    async fetchFile(namespace, files) {
        if (namespace === null) {
            const name = Object.keys(files)[0].split('#')[0];
            const target = path.join(getConfig('tmp_dir'), `${randomUUID()}_${name.replace(/\//g, '_')}`);
            await StorageModel.get(`submission/${name}`, target);
            return target as any;
        }
        for (const key in files) {
            const target = files[key];
            await StorageModel.get(`problem/${namespace}/testdata/${key}`, target);
        }
        return null;
    },
    getLang(lang: string, doThrow = true) {
        if (SettingModel.langs[lang]) return SettingModel.langs[lang];
        if (lang === 'cpp' && SettingModel.langs['cc']) return SettingModel.langs['cc'];
        if (doThrow) throw new SystemError('Unsupported language {0}.', [lang]);
        return null;
    },
    async postFile(target: string, filename: string, filepath: string) {
        return await JudgeHandler.processJudgeFileCallback(new ObjectId(target), filename, filepath);
    },
};

export async function apply(ctx: HydroContext) {
    ctx.inject(['check'], (c) => {
        c.check.addChecker('Judge', async (_ctx, log, warn, error) => {
            await versionCheck(warn, error);
        });
    });
    const tracing = getConfig('tracing');
    if (tracing?.endpoint && tracing?.samplePercentage) {
        ctx.effect(() => {
            const sdk = initTracing(tracing.endpoint, tracing.samplePercentage);
            return () => sdk.shutdown();
        });
    }
    await fs.ensureDir(getConfig('tmp_dir'));
    const info = await sysinfo.get();
    const ridChains = new Map<string, Promise<void>>();
    const runTask = async (t: any) => {
        const rdoc = await RecordModel.get(t.domainId, t.rid);
        if (!rdoc) {
            logger.debug('Record not found: %o', t);
            return;
        }
        const request: JudgeRequest = JSON.parse(JSON.stringify({ ...rdoc, ...t }));
        const reporter = new JudgeResultCallbackContext(ctx, request);
        const job = new JudgeTask({
            ...session,
            getReporter: () => ({
                next: (body) => { reporter.next(body); },
                end: (body) => { reporter.end(body.nop ? undefined : body); },
            }),
        }, request);
        await job.handle();
        try {
            await reporter;
        } catch (error) {
            await reporter.markWriteFailed();
            throw error;
        }
    };
    const handle = async (t: any) => {
        const ridKey = t?.rid !== undefined && t?.rid !== null ? String(t.rid) : '';
        if (!ridKey) {
            await runTask(t);
            return;
        }
        const prev = ridChains.get(ridKey) ?? Promise.resolve();
        const next = prev.catch(() => undefined).then(() => runTask(t));
        const settled = next.catch(() => undefined);
        ridChains.set(ridKey, settled);
        try {
            await next;
        } finally {
            if (ridChains.get(ridKey) === settled) ridChains.delete(ridKey);
        }
    };
    const parallelism = Math.max(1, getConfig('parallelism') || 1);
    let disposed = false;
    let collectingInfo: Promise<void> | null = null;
    let collectInfoPending = false;
    async function collectInfo(): Promise<void> {
        if (disposed) return;
        if (collectingInfo) {
            collectInfoPending = true;
            return collectingInfo;
        }
        collectingInfo = (async () => {
            do {
                collectInfoPending = false;
                if (disposed) return;
                try {
                    const coll = db.collection('status');
                    const [compilers, size] = await Promise.all([compilerVersions(langs), stackSize()]);
                    if (disposed) return;
                    await coll.updateOne({ mid: info.mid, type: 'server' }, { $set: { compilers, stackSize: size } }, { upsert: true });
                } catch (error) {
                    logger.error('Failed to collect judge info: %o', error);
                }
            } while (collectInfoPending && !disposed);
        })().finally(() => {
            collectingInfo = null;
        });
        return collectingInfo;
    }
    ctx.effect(() => {
        disposed = false;
        const taskConsumer = TaskModel.consume({ type: 'judge' }, handle, false, parallelism);
        void collectInfo();
        const disposeSettingListener = ctx.on('system/setting', (args?: Record<string, any>) => {
            if (!args || typeof args !== 'object') return;
            if (Object.hasOwn(args, 'hydrooj.langs')) {
                void collectInfo();
            }
        });
        const disposeConfigListener = typeof onConfigChange === 'function'
            ? onConfigChange(() => {
                taskConsumer.setConcurrency?.(Math.max(1, getConfig('parallelism') || 1));
                void collectInfo();
            })
            : undefined;
        return () => {
            disposed = true;
            taskConsumer?.destroy?.();
            disposeSettingListener();
            disposeConfigListener?.();
        };
    });
    ctx.effect(() => {
        const generateConsumer = TaskModel.consume({ type: 'generate' }, handle, false);
        return () => generateConsumer?.destroy?.();
    });
}
