import os from 'os';
import { LangConfig, STATUS } from '@hydrooj/common';
import {
    Context,
    db,
    DomainModel,
    JudgeResultCallbackContext,
    Logger,
    ProblemModel,
    RecordModel,
    Service,
    SettingModel,
    sleep,
    SolutionModel,
    SystemModel,
    TaskModel,
    Time,
    yaml,
} from 'hydrooj';
import { DEFAULT_JUDGE_WAIT_TIMEOUT_MS } from './fetch';
import { BasicProvider, IBasicProvider, RemoteAccount } from './interface';
import providers from './providers/index';

const coll = db.collection('vjudge');
const collMount = db.collection('vjudge.mount');
const logger = new Logger('vjudge');
const syncing = {};

export class AccountService {
    api: IBasicProvider;
    problemLists: Set<string>;
    syncing = false;
    listUpdated = false;
    stopped = false;
    working = false;
    error = '';
    private loginInterval?: ReturnType<typeof setInterval>;
    private taskConsumer?: ReturnType<typeof TaskModel.consume>;

    constructor(
        public Provider: BasicProvider,
        public account: RemoteAccount,
        public ctx: Context,
    ) {
        this.api = new Provider(account, async (data) => {
            await coll.updateOne({ _id: account._id }, { $set: data });
        });
        this.problemLists = new Set(this.api.entryProblemLists || ['main']).union(new Set(this.account.problemLists || []));
        this.main().catch((e) => {
            logger.error(`Error occured in ${account.type}/${account.handle}`);
            this.working = false;
            this.error = e.message;
            console.error(e);
        });
    }

    async addProblemList(name: string) {
        if (this.problemLists.has(name)) return;
        this.problemLists.add(name);
        this.listUpdated = true;
        logger.info(`Discovered new problem list: ${name}`);
        await coll.updateOne({ _id: this.account._id }, { $push: { problemLists: name } });
    }

    async judge(task) {
        const context = new JudgeResultCallbackContext(this.ctx, task);
        const next = (payload) => context.next(payload);
        const end = (payload) => {
            if (!payload || typeof payload !== 'object') return context.end(payload);
            if (typeof payload.status === 'number' && payload.status !== STATUS.STATUS_SYSTEM_ERROR) {
                return context.end({
                    ...payload,
                    judgeMaxScore:
                        typeof payload.judgeMaxScore === 'number' && Number.isFinite(payload.judgeMaxScore) && payload.judgeMaxScore > 0
                            ? payload.judgeMaxScore
                            : 100,
                });
            }
            if ('judgeMaxScore' in payload) {
                const sanitized = { ...payload };
                delete sanitized.judgeMaxScore;
                return context.end(sanitized);
            }
            return context.end(payload);
        };
        try {
            await next({ status: STATUS.STATUS_FETCHED });
            const langConfig = SettingModel.langs[task.lang];
            if (this.Provider.Langs && !langConfig?.validAs?.[this.account.type]) {
                await end({ status: STATUS.STATUS_COMPILE_ERROR, message: `Language not supported: ${task.lang}` });
            } else {
                if (langConfig?.validAs?.[this.account.type]) task.lang = langConfig.validAs[this.account.type];
                const comment = langConfig?.comment;
                if (comment && !this.Provider.noComment) {
                    const msg = `Hydro submission #${task.rid}@${Date.now()}`;
                    if (typeof comment === 'string') task.code = `${comment} ${msg}\n${task.code}`;
                    else if (comment instanceof Array) task.code = `${comment[0]} ${msg} ${comment[1]}\n${task.code}`;
                }
                const rid = await this.api.submitProblem(task.target, task.lang, task.code, task, next, end);
                if (!rid) {
                    if (context.awaitingEnd) {
                        await end({ status: STATUS.STATUS_SYSTEM_ERROR, message: 'Submit to remote failed' });
                    }
                } else {
                    await next({ status: STATUS.STATUS_JUDGING, message: `ID = ${rid}` });
                    const nextFunction = (data) => {
                        if (data.case) delete data.case.message;
                        if (data.cases) for (const x of data.cases) delete x.message;
                        return next(data);
                    };
                    const accountWaitTimeoutMs = (this.account as { waitTimeoutMs?: number }).waitTimeoutMs;
                    const waitTimeoutMs =
                        typeof accountWaitTimeoutMs === 'number' && Number.isFinite(accountWaitTimeoutMs) && accountWaitTimeoutMs > 0
                            ? accountWaitTimeoutMs
                            : DEFAULT_JUDGE_WAIT_TIMEOUT_MS;
                    let timedOut = false;
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    const guardedNext = (data) => {
                        if (timedOut || !context.awaitingEnd) return;
                        return (task.config?.detail === false ? nextFunction : next)(data);
                    };
                    const guardedEnd = (data) => {
                        if (timedOut || !context.awaitingEnd) return;
                        return end(data);
                    };
                    const waitPromise = Promise.resolve(this.api.waitForSubmission(rid, guardedNext, guardedEnd));
                    waitPromise.catch((err) => {
                        if (timedOut) {
                            logger.warn(
                                'Remote judge %s/%s rid=%s rejected after timeout: %s',
                                this.account.type,
                                this.account.handle,
                                rid,
                                err?.message || err,
                            );
                        }
                    });
                    const timeoutPromise = new Promise<'timeout'>((resolve) => {
                        timer = setTimeout(() => {
                            timedOut = true;
                            resolve('timeout');
                        }, waitTimeoutMs);
                        if (typeof (timer as { unref?: () => void }).unref === 'function') {
                            (timer as { unref: () => void }).unref();
                        }
                    });
                    try {
                        const outcome = await Promise.race([waitPromise.then(() => 'done' as const), timeoutPromise]);
                        if (outcome === 'timeout' && context.awaitingEnd) {
                            await end({
                                status: STATUS.STATUS_SYSTEM_ERROR,
                                message: `Remote judge timed out after ${waitTimeoutMs}ms`,
                            });
                        } else if (context.awaitingEnd) {
                            await end({ status: STATUS.STATUS_SYSTEM_ERROR, message: 'Remote judge finished without terminal result' });
                        }
                    } finally {
                        if (timer !== undefined) clearTimeout(timer);
                    }
                }
            }
            await context;
        } catch (e) {
            if (process.env.DEV) {
                logger.error(e);
                if (e.response) console.error(e.response);
            }
            if (context.awaitingEnd) {
                try {
                    await end({ status: STATUS.STATUS_SYSTEM_ERROR, message: e.message });
                    await context;
                    return;
                } catch (writeError) {
                    await context.markWriteFailed();
                    throw writeError;
                }
            }
            try {
                await context;
            } catch (writeError) {
                await context.markWriteFailed();
                throw writeError;
            }
        }
    }

    async sync(target: string, fromPage = 0, list: string, knowledgeMapId?: string) {
        let page = Math.max(fromPage, 1);
        let pids: string[] = [];
        const [domainId, namespaceId] = target.split('.');
        const knowledge = await ProblemModel.resolveProgrammingKnowledgeMap(knowledgeMapId);
        do {
            pids = await this.api.listProblem(page, fromPage, list);
            logger.info(`${target}: Syncing page ${page}`);
            for (const id of pids) {
                if (id.startsWith('LIST::')) {
                    await this.addProblemList(id.split('::')[1]);
                    continue;
                }
                if (id.search('\\\\#') !== -1) continue;
                const [pid, metastr = '{}'] = id.split('#');
                const normalizedPid = pid.replace(/[_-]/g, '');
                const meta = JSON.parse(metastr);
                const targetPid = namespaceId ? `${namespaceId}-${normalizedPid}` : normalizedPid;
                if ((await ProblemModel.get(domainId, targetPid)) || syncing[`${domainId}/${pid}`]) continue;
                syncing[`${domainId}/${pid}`] = true;
                try {
                    const res = await this.api.getProblem(pid, meta);
                    if (!res) continue;
                    const docId = await ProblemModel.addTrustedProgrammingProblem(domainId, targetPid, res.title, res.content, 1, res.tag, {
                        knowledgeMapId: knowledge.mapId,
                        knowledgeNodeIds: [],
                        ...(res.difficulty ? { difficulty: res.difficulty } : {}),
                    });
                    for (const key in res.files) {
                        await ProblemModel.addAdditionalFile(domainId, docId, key, res.files[key]);
                    }
                    for (const key in res.data) {
                        await ProblemModel.addTestdata(domainId, docId, key, res.data[key]);
                    }
                    if (res.solution) await SolutionModel.add(domainId, docId, 1, res.solution);
                    logger.info(`${domainId}: problem ${pid} sync done -> ${targetPid}(${docId})`);
                } finally {
                    delete syncing[`${domainId}/${pid}`];
                }
                await sleep(5000);
            }
            page++;
            if (this.stopped) return page - 1;
        } while (pids.length);
        return page - 2;
    }

    async login() {
        const login = await this.api.ensureLogin();
        if (login === true) {
            logger.info(`${this.account.type}/${this.account.handle}: logged in`);
            return true;
        }
        logger.warn(`${this.account.type}/${this.account.handle}: login fail`, login || '');
        return false;
    }

    async handleSync() {
        if (this.syncing) return;
        this.syncing = true;
        try {
            const mounts = await collMount.find({ mount: this.account.type.split('.')[0] }).toArray();
            do {
                this.listUpdated = false;
                for (const listName of this.problemLists) {
                    if (this.stopped) break;
                    for (const mount of mounts) {
                        if (this.stopped) break;
                        const from = typeof mount.syncDone?.[listName] === 'number' ? mount.syncDone?.[listName] : 0;
                        const page = await this.sync(mount._id, from, listName, mount.knowledgeMapId);
                        await collMount.updateOne({ _id: mount._id }, { $set: { [`syncDone.${listName}`]: page } });
                        mount.syncDone ||= {};
                        mount.syncDone[listName] = page;
                    }
                }
            } while (this.listUpdated);
        } catch (e) {
            this.error = e;
            logger.error('%s sync failed', this.account.handle);
            logger.error(e);
        }
        this.syncing = false;
    }

    async stop() {
        if (this.stopped) return;
        this.stopped = true;
        this.working = false;
        if (this.loginInterval !== undefined) {
            clearInterval(this.loginInterval);
            this.loginInterval = undefined;
        }
        if (this.taskConsumer) {
            this.taskConsumer.destroy();
            this.taskConsumer = undefined;
        }
        await this.api?.stop?.();
    }

    async main() {
        const res = await this.login();
        if (!res || this.stopped) return;
        this.loginInterval = setInterval(() => {
            if (this.stopped) return;
            this.login().catch((err) => {
                logger.warn('Periodic login failed for %s/%s: %s', this.account.type, this.account.handle, err?.message || err);
            });
        }, Time.hour);
        if (typeof (this.loginInterval as { unref?: () => void }).unref === 'function') {
            (this.loginInterval as { unref: () => void }).unref();
        }
        this.taskConsumer = TaskModel.consume(
            { type: 'remotejudge', subType: this.account.type.split('.')[0] },
            this.judge.bind(this),
            false,
        );
        this.working = true;
        this.handleSync();
    }
}

declare module 'cordis' {
    interface Context {
        vjudge: VJudgeService;
    }
}

export class VJudgeService extends Service {
    constructor(ctx: Context) {
        super(ctx, 'vjudge');
    }

    accounts: RemoteAccount[] = [];
    private providers: Record<string, any> = {};
    private pool: Record<string, AccountService> = {};
    private langUpdateQueue: Promise<void> = Promise.resolve();
    async [Service.init]() {
        if (process.env.NODE_APP_INSTANCE !== '0') return;
        if (process.env.HYDRO_CLI) return;
        this.accounts = await coll.find().toArray();
        this.ctx.interval(this.sync.bind(this), Time.week);
    }

    addProvider(type: string, provider: BasicProvider, override = false) {
        if (process.env.VJUDGE_DEBUG && !`,${process.env.VJUDGE_DEBUG},`.includes(`,${type},`)) return;
        if (!override && this.providers[type]) throw new Error(`duplicate provider ${type}`);
        this.ctx.effect(() => {
            this.providers[type] = provider;
            const services: Array<[string, AccountService]> = [];
            for (const account of this.accounts.filter((a) => a.type === type)) {
                if (account.enableOn && !account.enableOn.includes(os.hostname())) continue;
                const service = new AccountService(provider, account, this.ctx);
                const key = `${account.type}/${account.handle}`;
                services.push([key, service]);
                this.pool[key] = service;
            }
            return () => {
                for (const [key, service] of services) {
                    if (this.pool[key] === service) delete this.pool[key];
                    void Promise.resolve(service.stop()).catch((err) => {
                        logger.warn('Failed to stop vjudge account service %s: %s', key, err?.message || err);
                    });
                }
                delete this.providers[type];
            };
        });
        if (provider.Langs) {
            void this.updateLangs(type, provider.Langs).catch(() => {
                // Error already logged in updateLangs queue tail
            });
        }
        // TODO dispose session
    }

    updateLangs(provider: string, mapping: Record<string, Partial<LangConfig>>) {
        const run = async () => {
            const raw = SystemModel.get('hydrooj.langs');
            const config = ((raw ? yaml.load(raw) : {}) || {}) as Record<string, Partial<LangConfig>>;
            const old = yaml.dump(config);
            const existingMappings: Set<string> = new Set();
            for (const key in config) {
                const target = config[key]?.validAs?.[provider];
                if (target) existingMappings.add(target);
            }
            for (const key in mapping) {
                if (existingMappings.has(mapping[key].key)) continue;
                config[key] ||= {
                    execute: '/bin/echo For remote judge only',
                    hidden: true,
                    ...mapping[key],
                };
                config[key].validAs ||= {};
                config[key].validAs[provider] = mapping[key].key;
            }
            const newConfig = yaml.dump(config);
            if (old !== newConfig) await SystemModel.set('hydrooj.langs', newConfig);
        };
        const task = this.langUpdateQueue.then(run, run);
        this.langUpdateQueue = task.catch((err) => {
            logger.error('Failed to update hydrooj.langs for provider %s: %o', provider, err);
        });
        return task;
    }

    async sync() {
        for (const key in this.pool) {
            const account = this.pool[key];
            if (!account.working) continue;
            await account.handleSync();
        }
    }

    async checkStatus(onCheckFunc = false) {
        const res: Record<string, { working: boolean; error?: string; status?: any }> = {};
        for (const [k, v] of Object.entries(this.pool)) {
            res[k] = {
                working: v.working,
                error: v.error,
                status: 'checkStatus' in v.api ? await v.api.checkStatus(onCheckFunc) : null,
            };
        }
        return res;
    }
}

export { BasicFetcher } from './fetch';
export * from './interface';
export { VERDICT } from './verdict';

export const name = 'vjudge';
export async function apply(ctx: Context) {
    ctx.plugin(VJudgeService);
    if (process.env.NODE_APP_INSTANCE !== '0') return;
    if (process.env.HYDRO_CLI) return;
    ctx.inject(['migration'], async (c) => {
        c.migration.registerChannel('vjudge', [
            async function init() {}, // eslint-disable-line
            c.migration.dontWait(async () => {
                const rewrite = (from: string[], to: string) => RecordModel.coll.updateMany({ lang: { $in: from } }, { $set: { lang: to } });
                await Promise.all([
                    rewrite(['csgoj.0', 'poj.1', 'poj.5'], 'c'),
                    rewrite(['csgoj.1'], 'cc.cc17o2'),
                    rewrite(['csgoj.3', 'poj.2'], 'java'),
                    rewrite(['csgoj.6'], 'py.py3'),
                    rewrite(['csgoj.17'], 'go'),
                    rewrite(['poj.0', 'poj.4'], 'cc.cc98'),
                ]);
            }, 'update csgoj and poj langs in record collection'),
            async () => {
                const ddocs = await DomainModel.coll.find({ mount: { $exists: true, $ne: null } }).toArray();
                for (const ddoc of ddocs) {
                    const syncDone = typeof ddoc.syncDone === 'object' ? ddoc.syncDone : { main: !!ddoc.syncDone };
                    await collMount.updateOne({ _id: ddoc._id }, { $set: { mount: ddoc.mount, syncDone } }, { upsert: true });
                }
                await DomainModel.coll.updateMany({}, { $unset: { mount: '', mountInfo: '', syncDone: '' } });
                return true;
            },
        ]);
    });
    ctx.inject(['vjudge'], async (c) => {
        for (const [k, v] of Object.entries(providers)) {
            try {
                if (!SystemModel.get(`vjudge.builtin-${k}-disable`)) c.vjudge.addProvider(k, v);
            } catch (e) {
                logger.error(`Error adding provider ${k}: ${e}`);
            }
        }
        c.inject(['check'], ({ check }) => {
            check.addChecker('Vjudge', async (_ctx, log, warn, error) => {
                const working = [];
                const pool = await c.vjudge.checkStatus(true);
                for (const [k, v] of Object.entries(pool)) {
                    if (!v.working) error(`vjudge worker ${k}: ${v.error}`);
                    else working.push(k);
                    if (v.status) log(`vjudge worker ${k}: ${v.status}`);
                }
                if (!working.length) warn('no vjudge worker is working');
                log(`vjudge working workers: ${working.join(', ')}`);
            });
        });
    });
}
