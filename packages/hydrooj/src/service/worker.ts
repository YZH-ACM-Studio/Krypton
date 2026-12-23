import cac from 'cac';
import { sleep } from '@hydrooj/utils';
import { Context, Service } from '../context';
import type ScheduleModelType from '../model/schedule';
import db from './db';

declare module 'cordis' {
    interface Context {
        worker: WorkerService;
    }
}

const argv = cac().parse();

export default class WorkerService extends Service {
    private handlers: Record<string, Function> = {};
    consuming = true;
    running = null;
    promise: Promise<any> = null;
    taskTimeoutMs = 1200000;
    coll = db.collection('schedule');

    constructor(ctx: Context) {
        super(ctx, 'worker');
    }

    *[Service.init]() {
        if (argv.options.disableWorker || process.env.HYDRO_CLI) {
            this.consuming = false;
            return;
        }
        this.consume();
        yield () => {
            this.consuming = false;
            return this.promise;
        };
    }

    async getFirst() {
        if (process.env.CI) return null;
        const subTypes = Object.keys(this.handlers);
        if (!subTypes.length) return null;
        const ScheduleModel = require('../model/schedule').default as typeof ScheduleModelType;
        return await ScheduleModel.getFirst(
            {
                executeAfter: { $lt: new Date() },
                type: 'schedule',
                subType: { $in: subTypes },
            },
            {
                coll: this.coll,
                logger: this.ctx?.logger,
            },
        );
    }

    async consume() {
        if (process.env.HYDRO_CLI) {
            this.consuming = false;
            return;
        }
        let errorBackoffMs = 1000;
        while (this.consuming) {
            try {
                const doc = await this.getFirst();
                errorBackoffMs = 1000;
                if (!doc) {
                    await sleep(1000);
                    continue;
                }
                this.running = doc;
                this.ctx.logger.debug('Worker task: %o', doc);
                const start = Date.now();
                let timer: ReturnType<typeof setTimeout> | null = null;
                try {
                    const timeoutPromise = new Promise<void>((resolve) => {
                        timer = setTimeout(resolve, this.taskTimeoutMs);
                        timer.unref?.();
                    });
                    const taskPromise = Promise.resolve(this.handlers[doc.subType](doc)).catch((e) => {
                        this.ctx.logger.error('Worker task fail: ', e);
                        this.ctx.logger.error('%o', doc);
                    });
                    this.promise = Promise.race([taskPromise, timeoutPromise]);
                    await this.promise;
                } finally {
                    if (timer !== null) {
                        clearTimeout(timer);
                        timer = null;
                    }
                    this.promise = null;
                }
                const spent = Date.now() - start;
                if (spent > 500) this.ctx.logger.warn('Slow worker task (%d ms): %o', spent, doc);
                this.running = null;
            } catch (err) {
                this.running = null;
                this.ctx.logger.error(err);
                await sleep(errorBackoffMs);
                errorBackoffMs = Math.min(errorBackoffMs * 2, 30000);
            }
        }
    }

    public addHandler(type: string, handler: Function) {
        this.ctx.effect(() => {
            this.handlers[type] = handler;
            return () => {
                delete this.handlers[type];
            };
        });
    }
}
