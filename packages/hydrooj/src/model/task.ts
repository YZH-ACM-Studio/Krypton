import { hostname } from 'os';
import cac from 'cac';
import { BSON, Filter, ObjectId } from 'mongodb';
import { nanoid } from 'nanoid';
import { Context } from '../context';
import { EventDoc, Task } from '../interface';
import { Logger } from '../logger';
import bus from '../service/bus';
import db from '../service/db';

const logger = new Logger('model/task');
const coll = db.collection('task');
const collEvent = db.collection('event');
const argv = cac().parse();

const IDLE_POLL_INITIAL_MS = 250;
const IDLE_POLL_MAX_MS = 1000;
const activeConsumers = new Set<Consumer>();

export function wakeActiveConsumers() {
    for (const consumer of activeConsumers) {
        consumer.wake();
    }
}

async function getFirst(query: Filter<Task>) {
    if (process.env.CI) return null;
    try {
        const q = { ...query };
        const res = await coll.findOneAndDelete(q, { sort: { priority: -1 } });
        if (res) {
            logger.debug('%o', res);
            return res;
        }
        return null;
    } catch (e) {
        // Usually caused by the database being down
        // Should recover once it is back
        logger.error(e);
        return null;
    }
}

export class Consumer {
    consuming: boolean;
    processing: Set<Task> = new Set();
    running?: any;
    notify?: (res?: any) => void;
    private idlePollMs = IDLE_POLL_INITIAL_MS;
    private pendingWake = false;
    private disposeExit?: () => void;
    private readonly onAppExit = () => {
        void this.destroy();
    };

    constructor(
        public filter: any,
        public func: (t: Task) => Promise<void>,
        public destroyOnError = true,
        private concurrency = 1,
    ) {
        this.concurrency = Number.isFinite(concurrency) && concurrency >= 0 ? Math.trunc(concurrency) : 1;
        this.consuming = true;
        activeConsumers.add(this);
        const dispose = bus.on('app/exit', this.onAppExit);
        if (typeof dispose === 'function') this.disposeExit = dispose;
        this.consume();
    }

    private waitForWake(timeoutMs?: number): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const done = (woken: boolean) => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                if (this.notify === wakeFn) this.notify = undefined;
                resolve(woken);
            };
            const wakeFn = () => done(true);
            this.notify = wakeFn;
            if (timeoutMs !== undefined) {
                timer = setTimeout(() => done(false), timeoutMs);
            }
        });
    }

    wake() {
        this.idlePollMs = IDLE_POLL_INITIAL_MS;
        this.pendingWake = true;
        const notify = this.notify;
        this.notify = undefined;
        notify?.();
    }

    async consume() {
        while (this.consuming) {
            try {
                if (this.processing.size >= this.concurrency) {
                    await this.waitForWake();
                    continue;
                }
                this.pendingWake = false;
                const res = await getFirst(this.filter);
                if (!this.consuming) {
                    if (res) {
                        try {
                            await coll.insertOne(res);
                            wakeActiveConsumers();
                        } catch (err) {
                            logger.error(err);
                        }
                    }
                    break;
                }
                if (!res) {
                    if (this.pendingWake) {
                        this.pendingWake = false;
                        this.idlePollMs = IDLE_POLL_INITIAL_MS;
                        continue;
                    }
                    const delay = this.idlePollMs;
                    const woken = await this.waitForWake(delay);
                    if (woken) {
                        this.idlePollMs = IDLE_POLL_INITIAL_MS;
                    } else {
                        this.idlePollMs = Math.min(IDLE_POLL_MAX_MS, this.idlePollMs * 2);
                    }
                    continue;
                }
                this.idlePollMs = IDLE_POLL_INITIAL_MS;
                this.processing.add(res);
                this.func(res)
                    .catch((err) => {
                        logger.error(err);
                        if (this.destroyOnError) this.destroy();
                    })
                    .finally(() => {
                        this.processing.delete(res);
                        this.wake();
                    });
            } catch (err) {
                logger.error(err);
                if (this.destroyOnError) this.destroy();
            }
        }
    }

    async destroy() {
        this.consuming = false;
        activeConsumers.delete(this);
        if (this.disposeExit) {
            const dispose = this.disposeExit;
            this.disposeExit = undefined;
            dispose();
        } else if (typeof (bus as { off?: unknown }).off === 'function') {
            (bus as unknown as { off: (event: string, listener: () => void) => void }).off('app/exit', this.onAppExit);
        } else if (typeof (bus as { removeListener?: unknown }).removeListener === 'function') {
            (bus as unknown as { removeListener: (event: string, listener: () => void) => void }).removeListener('app/exit', this.onAppExit);
        }
        this.wake();
    }

    setConcurrency(concurrency: number) {
        if (!Number.isFinite(concurrency) || concurrency < 0) return;
        this.concurrency = Math.trunc(concurrency);
        this.wake();
    }

    setQuery(query: any) {
        this.filter = query;
        this.wake();
    }
}

class TaskModel {
    static coll = coll;

    static async add(task: Partial<Task> & { type: string }) {
        const t: Task = {
            ...task,
            priority: task.priority ?? 0,
            _id: new ObjectId(),
        };
        const res = await coll.insertOne(t);
        wakeActiveConsumers();
        return res.insertedId;
    }

    static async addMany(tasks: Task[]) {
        const res = await coll.insertMany(tasks);
        if (tasks.length) wakeActiveConsumers();
        return res.insertedIds;
    }

    static get(_id: ObjectId) {
        return coll.findOne({ _id });
    }

    static count(query: Filter<Task>) {
        return coll.countDocuments(query);
    }

    static del(_id: ObjectId) {
        return coll.deleteOne({ _id });
    }

    static deleteMany(query: Filter<Task>) {
        return coll.deleteMany(query);
    }

    static getFirst = getFirst;

    static consume(query: any, cb: (t: Task) => Promise<void>, destroyOnError = true, concurrency = 1) {
        return new Consumer(query, cb, destroyOnError, concurrency);
    }
}

const id = process.env.exec_mode === 'cluster_mode' ? hostname() : nanoid();

export async function apply(ctx: Context) {
    ctx.on('domain/delete', (domainId) => coll.deleteMany({ domainId }));
    ctx.on('bus/broadcast', (event, payload, trace) => {
        try {
            void Promise.resolve(
                collEvent.insertOne({
                    ack: [id],
                    event,
                    payload: BSON.EJSON.stringify(payload),
                    expire: new Date(Date.now() + 10000),
                    trace,
                }),
            ).catch((err) => {
                logger.error('Failed to persist broadcast event %s: %o', String(event), err);
            });
        } catch (err) {
            logger.error('Failed to serialize broadcast event %s: %o', String(event), err);
        }
    });

    if (process.env.NODE_APP_INSTANCE !== '0') return;
    let stopped = false;
    let polling = false;
    let wakeSleep: (() => void) | undefined;
    const waitOrStop = (ms: number) =>
        new Promise<void>((resolve) => {
            if (stopped) {
                resolve();
                return;
            }
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (wakeSleep === finish) wakeSleep = undefined;
                resolve();
            };
            const timer = setTimeout(finish, ms);
            wakeSleep = finish;
        });

    const stream = collEvent.watch();
    const cleanup = () => {
        if (stopped) return;
        stopped = true;
        wakeSleep?.();
        if (typeof stream?.close === 'function') {
            try {
                void Promise.resolve(stream.close()).catch((err) => {
                    logger.error('Failed to close event change stream: %o', err);
                });
            } catch (err) {
                logger.error('Failed to close event change stream: %o', err);
            }
        }
    };
    ctx.on('dispose', cleanup);
    ctx.on('app/exit', cleanup);
    if (typeof (ctx as { effect?: unknown }).effect === 'function') {
        ctx.effect(() => cleanup);
    }

    const handleEvent = async (doc: EventDoc) => {
        process.send?.({ type: 'hydro:broadcast', data: doc });
        const payload = BSON.EJSON.parse(doc.payload);
        await (bus.parallel as any)(doc.event, ...payload);
    };
    stream.on('change', async (change) => {
        if (stopped || polling) return;
        if (change.operationType !== 'insert') return;
        if (!change.fullDocument || change.fullDocument.ack?.includes(id)) return;
        try {
            await handleEvent(change.fullDocument);
        } catch (err) {
            logger.error('Failed to handle change stream event %s: %o', change.fullDocument?.event, err);
        }
    });
    stream.on('error', async () => {
        if (stopped || polling) return;
        polling = true;
        // The $changeStream stage is only supported on replica sets
        logger.info('No replica set found.');
        try {
            while (!stopped) {
                let res: EventDoc | null;
                try {
                    res = await collEvent.findOneAndUpdate(
                        { expire: { $gt: new Date() }, ack: { $nin: [id] } },
                        { $push: { ack: id } },
                    );
                } catch (e) {
                    logger.error(e);

                    await waitOrStop(50); // This allows exiting when shutting down
                    continue;
                }
                if (stopped) break;
                if (argv.options.showEvent) logger.info('Event: %o', res);

                if (res) {
                    try {
                        await handleEvent(res);
                    } catch (e) {
                        logger.error('Failed to handle polled event %s: %o', res.event, e);
                    }
                } else {
                    await waitOrStop(500);
                }
            }
        } finally {
            polling = false;
        }
    });
    await db.ensureIndexes(collEvent, { name: 'expire', key: { expire: 1 }, expireAfterSeconds: 0 });
    await db.ensureIndexes(
        coll,
        { name: 'task', key: { type: 1, subType: 1, priority: -1 } },
        { name: 'taskTypePriority', key: { type: 1, priority: -1 } },
        { name: 'taskDomainRid', key: { domainId: 1, rid: 1 } },
        { name: 'taskRid', key: { rid: 1 }, partialFilterExpression: { rid: { $exists: true } } },
    );
}

export default TaskModel;
global.Hydro.model.task = TaskModel;
