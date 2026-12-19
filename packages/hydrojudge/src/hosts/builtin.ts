// Hydro Integration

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
            const target = path.join(getConfig('tmp_dir'), name.replace(/\//g, '_'));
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
    const handle = async (t) => {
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
    const parallelism = Math.max(1, getConfig('parallelism') || 1);
    async function collectInfo() {
        const coll = db.collection('status');
        const [compilers, size] = await Promise.all([compilerVersions(langs), stackSize()]);
        await coll.updateOne({ mid: info.mid, type: 'server' }, { $set: { compilers, stackSize: size } }, { upsert: true });
    }
    ctx.effect(() => {
        const taskConsumer = TaskModel.consume({ type: 'judge' }, handle, false, parallelism);
        collectInfo();
        const disposeSettingListener = ctx.on('system/setting', (args?: Record<string, any>) => {
            if (!args || typeof args !== 'object') return;
            if (Object.hasOwn(args, 'hydrooj.langs')) {
                collectInfo();
            }
        });
        const disposeConfigListener = typeof onConfigChange === 'function'
            ? onConfigChange(() => {
                taskConsumer.setConcurrency?.(Math.max(1, getConfig('parallelism') || 1));
                collectInfo();
            })
            : undefined;
        return () => {
            taskConsumer.destroy();
            disposeSettingListener();
            disposeConfigListener?.();
        };
    });
    ctx.effect(() => {
        const generateConsumer = TaskModel.consume({ type: 'generate' }, handle, false);
        return () => generateConsumer.destroy();
    });
    collectInfo();
}
