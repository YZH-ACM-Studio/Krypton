import assert from 'assert';
import fs from 'fs-extra';
import yaml from 'js-yaml';
import { omit } from 'lodash';
import { ObjectId } from 'mongodb';
import sanitize from 'sanitize-filename';
import { addJudgeScores, JudgeMeta, JudgeResultBody, ProblemConfigFile, SubtaskResult, TestCase, truncateJudgeScore } from '@hydrooj/common';
import { sleep } from '@hydrooj/utils';
import { Context } from '../context';
import { localizedErrorText, BadRequestError, FileLimitExceededError, ForbiddenError, ProblemIsReferencedError, ValidationError } from '../error';
import { RecordDoc, Task } from '../interface';
import { filterRejudgeRecords, type RejudgeRecordCandidate } from '../lib/rejudge-eligibility';
import { Logger } from '../logger';
import * as builtin from '../model/builtin';
import { STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import domain from '../model/domain';
import problem from '../model/problem';
import record from '../model/record';
import * as setting from '../model/setting';
import storage from '../model/storage';
import system from '../model/system';
import task, { Consumer } from '../model/task';
import user from '../model/user';
import bus from '../service/bus';
import { updateJudge } from '../service/monitor';
import { ConnectionHandler, Handler, post, subscribe, Types } from '../service/server';

const logger = new Logger('judge');
const MAX_JUDGE_CONCURRENCY = 256;

export function clampJudgeConcurrency(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    return Math.max(1, Math.min(MAX_JUDGE_CONCURRENCY, Math.trunc(value)));
}

function parseCaseResult(body: TestCase): Required<TestCase> {
    return {
        ...body,
        id: body.id || 0,
        subtaskId: body.subtaskId || 0,
        score: body.score || 0,
        message: body.message || '',
    };
}

const FORBIDDEN_SUBTASK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeSubtasks(raw: unknown): Record<number, SubtaskResult> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const normalizedSubtasks: Record<number, SubtaskResult> = {};
    for (const [key, item] of Object.entries(raw)) {
        if (FORBIDDEN_SUBTASK_KEYS.has(key)) continue;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = { ...(item as SubtaskResult) };
        if ('maxScore' in entry && (typeof entry.maxScore !== 'number' || !Number.isFinite(entry.maxScore) || entry.maxScore < 0)) {
            delete entry.maxScore;
        }
        Object.defineProperty(normalizedSubtasks, key, {
            value: entry,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return normalizedSubtasks;
}

function processPayload(body: Partial<JudgeResultBody>, options: { includeJudgeMaxScore?: boolean } = {}) {
    const $set: Partial<RecordDoc> = {};
    const $push: any = {};
    const $unset: any = {};
    const $inc: any = {};
    if (body.cases?.length) {
        const c = body.cases.map(parseCaseResult);
        $push.testCases = { $each: c };
    } else if (body.case) {
        const c = parseCaseResult(body.case);
        $push.testCases = c;
    }
    if (body.message) {
        $push.judgeTexts = body.message;
    }
    if (body.compilerText) {
        $push.compilerTexts = body.compilerText;
    }
    if (body.status) $set.status = body.status;
    const normalizedSubtasks = sanitizeSubtasks(body.subtasks);
    if (Number.isFinite(body.score)) {
        // Paper scaling needs the same precision as the sum of the configured subtask maxima.
        $set.score = normalizedSubtasks && Object.keys(normalizedSubtasks).length ? addJudgeScores(0, body.score) : truncateJudgeScore(body.score);
    }
    if (
        options.includeJudgeMaxScore === true
        && typeof body.judgeMaxScore === 'number'
        && Number.isFinite(body.judgeMaxScore)
        && body.judgeMaxScore > 0
    ) {
        $set.judgeMaxScore = addJudgeScores(0, body.judgeMaxScore);
    }
    if (Number.isFinite(body.time)) $set.time = body.time;
    if (Number.isFinite(body.memory)) $set.memory = body.memory;
    if (body.progress !== undefined) $set.progress = body.progress;
    if (normalizedSubtasks !== undefined) {
        $set.subtasks = normalizedSubtasks;
    }
    if (Number.isFinite(body.addProgress)) $inc.progress = body.addProgress;
    return {
        $set,
        $push,
        $unset,
        $inc,
    };
}

export class JudgeResultCallbackContext {
    private readonly completion = Promise.withResolvers<RecordDoc | null>();
    private pending = Promise.resolve();
    private closing = false;
    private stage: 'next' | 'end' | 'postJudge' | 'reset';
    private relatedId = new ObjectId();
    private meta: { rejudge?: JudgeMeta['rejudge']; hackRejudge?: JudgeMeta['hackRejudge'] };

    constructor(
        public ctx: Context,
        // This public API name intentionally matches Hydro's imported task model.
        // eslint-disable-next-line ts/no-shadow
        public readonly task: Omit<Task, '_id'> & { type: string },
    ) {
        this.meta = (task.meta as JudgeMeta) || {};
        // Individual writes can fail before the consumer awaits completion.
        this.completion.promise.catch((error) => {
            logger.error('Judge callback failed domain=%s rid=%s stage=%s error=%o', task.domainId, String(task.rid), this.stage, error);
        });
    }

    private enqueue(stage: 'next' | 'end' | 'reset', write: () => Promise<void>) {
        if (this.closing) return this.pending;
        this.closing = stage !== 'next';
        this.pending = this.pending.then(() => {
            this.stage = stage;
            return write();
        });
        this.pending.catch(this.completion.reject);
        return this.pending;
    }

    async _next(body: Partial<JudgeResultBody>) {
        const { $set, $push, $unset, $inc } = processPayload(body, { includeJudgeMaxScore: false });
        if (this.meta?.rejudge === 'controlled') {
            await record.collHistory.updateOne(
                {
                    _id: this.relatedId,
                },
                {
                    $set,
                    $push,
                    $unset,
                    $inc,
                },
                { upsert: true },
            );
        } else {
            const rdoc = await record.update(
                this.task.domainId,
                new ObjectId(this.task.rid as string),
                $set,
                $push,
                $unset,
                $inc,
                this.task.setPractice ? { judgeRun: this.task.setPractice.run ?? null } : {},
            );
            body.key = 'next';
            if (rdoc) this.ctx.broadcast('record/change', rdoc, $set, $push, body);
        }
    }

    static async next(domainId: string, rid: ObjectId, body: Partial<JudgeResultBody>) {
        const { $set, $push, $unset, $inc } = processPayload(body, { includeJudgeMaxScore: false });
        body.key = 'next';
        const rdoc = await record.update(domainId, rid, $set, $push, $unset, $inc, { judgeRun: null });
        if (rdoc) app.broadcast('record/change', rdoc, $set, $push, body);
    }

    next(body: Partial<JudgeResultBody>) {
        return this.enqueue('next', () => this._next(body));
    }

    static async postJudge(rdoc: RecordDoc, context?: JudgeResultCallbackContext) {
        if (rdoc.contest?.toString().startsWith('0'.repeat(23))) return;
        if (rdoc.setPractice) {
            logger.info('practice graded domain=%s tid=%s paper=%s uid=%d pid=%d rid=%s status=%d score=%d',
                rdoc.domainId, rdoc.setPractice.tid, rdoc.setPractice.paperKey, rdoc.uid, rdoc.pid, rdoc._id, rdoc.status, rdoc.score);
        }
        const accept = rdoc.status === builtin.STATUS.STATUS_ACCEPTED;
        const { updated, firstAccepted } = await problem.updateStatus(rdoc.domainId, rdoc.pid, rdoc.uid, rdoc._id, rdoc.status, rdoc.score);
        if (rdoc.virtualAttemptId) {
            const virtualContest = global.Hydro?.model?.virtualContest?.virtualContestService;
            if (!virtualContest?.updateStatus) throw new TypeError('virtualContestService.updateStatus is unavailable');
            await virtualContest.updateStatus({
                domainId: rdoc.domainId,
                attemptId: rdoc.virtualAttemptId,
                uid: rdoc.uid,
                rid: rdoc._id,
                pid: rdoc.pid,
                result: rdoc,
            });
        } else if (rdoc.contest) await contest.updateStatus(rdoc.domainId, rdoc.contest, rdoc.uid, rdoc._id, rdoc.pid, rdoc);
        if (accept && firstAccepted) await domain.incUserInDomain(rdoc.domainId, rdoc.uid, 'nAccept', 1);
        const isNormalSubmission = ![
            STATUS.STATUS_ETC,
            STATUS.STATUS_HACK_SUCCESSFUL,
            STATUS.STATUS_HACK_UNSUCCESSFUL,
            STATUS.STATUS_FORMAT_ERROR,
            STATUS.STATUS_SYSTEM_ERROR,
            STATUS.STATUS_CANCELED,
        ].includes(rdoc.status);
        const incs: Record<string, number> = {};
        if (accept && firstAccepted) incs.nAccept = 1;
        // STATUS_SHORT_TEXTS 无 WAITING 等键——含主观题的待阅记录不计入
        // 题目 stats，防止 `stats.undefined` 污染（对抗审查 MINOR）。
        const shortText = isNormalSubmission ? builtin.STATUS_SHORT_TEXTS[rdoc.status] : undefined;
        if (shortText) {
            incs[`stats.${shortText}`] = 1;
            incs[`stats.s${Math.floor(rdoc.score)}`] = 1;
        }
        if (Object.keys(incs).length) {
            await problem.incMany(rdoc.domainId, rdoc.pid, incs, false);
        }
        const pdoc =
            rdoc.status === STATUS.STATUS_HACK_SUCCESSFUL && !rdoc.contest && !rdoc.virtualAttemptId
                ? await problem.get(rdoc.domainId, rdoc.pid, undefined, true)
                : null;
        await app.parallel('record/judge', rdoc, updated, pdoc, context);
    }

    get awaitingEnd() {
        return !this.closing;
    }

    get writingEnd() {
        return this.closing && this.stage !== 'postJudge';
    }

    async markWriteFailed() {
        if (this.stage !== 'next' && this.stage !== 'end') return;
        this.closing = true;
        await this._end({ status: STATUS.STATUS_SYSTEM_ERROR, score: 0, message: 'Failed to persist judge result' }, true);
    }

    async _end(body: Partial<JudgeResultBody>, onlyIfUnjudged = false) {
        const { $set, $push } = processPayload(body, { includeJudgeMaxScore: true });
        const $unset: any = { progress: '', ...($set.judgeMaxScore === undefined ? { judgeMaxScore: '' } : {}) };
        $set.judgeAt = new Date();
        $set.judger = body.judger ?? 1;

        if (this.meta?.rejudge === 'controlled') {
            await record.collHistory.updateOne(
                {
                    _id: this.relatedId,
                    ...(onlyIfUnjudged ? { judgeAt: null } : {}),
                },
                {
                    $set,
                    $push,
                    $unset,
                },
                { upsert: !onlyIfUnjudged },
            );
            return null;
        }

        const rdoc = await record.update(this.task.domainId, new ObjectId(this.task.rid as string), $set, $push, $unset, undefined, {
            ...(this.task.setPractice ? { judgeRun: this.task.setPractice.run ?? null } : {}),
            onlyIfUnjudged,
        });
        if (rdoc) {
            this.stage = 'postJudge';
            body.key = 'end';
            bus.broadcast('record/change', rdoc, null, null, body); // trigger a full update
            await JudgeResultCallbackContext.postJudge(rdoc, this);
        }
        return rdoc;
    }

    static async end(domainId: string, rid: ObjectId, body: Partial<JudgeResultBody>) {
        const { $set, $push } = processPayload(body, { includeJudgeMaxScore: true });
        const $unset: any = { progress: '', ...($set.judgeMaxScore === undefined ? { judgeMaxScore: '' } : {}) };
        $set.judgeAt = new Date();
        $set.judger = body.judger ?? 1;
        const rdoc = await record.update(domainId, rid, $set, $push, $unset, undefined, { judgeRun: null });
        if (rdoc) {
            body.key = 'end';
            app.broadcast('record/change', rdoc, null, null, body); // trigger a full update
            await JudgeResultCallbackContext.postJudge(rdoc);
        }
    }

    end(body?: Partial<JudgeResultBody>, onlyIfUnjudged = false) {
        return this.enqueue('end', async () => {
            const deferredBalloons: contest.PendingBalloonTask[] = [];
            const execute = () => (body ? this._end(body, onlyIfUnjudged) : Promise.resolve(null));
            try {
                const rdoc = typeof contest.runWithBalloonScheduler === 'function'
                    ? await contest.runWithBalloonScheduler((job) => deferredBalloons.push(job), execute)
                    : await execute();
                this.completion.resolve(rdoc);
            } finally {
                if (deferredBalloons.length && typeof contest.enqueueBalloonTask === 'function') {
                    for (const job of deferredBalloons) contest.enqueueBalloonTask(job);
                }
            }
        });
    }

    reset() {
        return this.enqueue('reset', async () => {
            if (this.meta?.hackRejudge) {
                const existing = typeof record.get === 'function'
                    ? await record.get(this.task.domainId, this.task.rid)
                    : true;
                if (existing) await task.add(this.task);
                this.completion.resolve(null);
                return;
            }
            const rdoc = await record.reset(this.task.domainId, this.task.rid, false, this.task.setPractice ? this.task.setPractice.run ?? null : undefined);
            if (rdoc) {
                this.ctx.broadcast('record/change', rdoc);
                await task.add(this.task);
            }
            this.completion.resolve(null);
        });
    }

    then(onfulfilled?: (value: any) => void, onrejected?: (reason: any) => void) {
        return this.completion.promise.then(onfulfilled, onrejected);
    }
}

/** @deprecated use JudgeResultCallbackContext.postJudge instead */
export const postJudge = (rdoc: RecordDoc) => JudgeResultCallbackContext.postJudge(rdoc);

export class JudgeFilesDownloadHandler extends Handler {
    noCheckPermView = true;
    notUsage = true;

    async get() {
        this.response.body = 'ok';
    }

    @post('id', Types.String, true)
    @post('files', Types.Set, true)
    @post('pid', Types.UnsignedInt, true)
    async post(domainId: string, id: string, files: Set<string>, pid: number) {
        if (id) {
            this.response.body = { url: await storage.signDownloadLink(`submission/${id}`, 'code', true, 'judge') };
            return;
        }
        const pdoc = await problem.get(domainId, pid);
        if (!pdoc) {
            this.response.body.links = null;
            return;
        }
        const fileList = Array.from(files || []);
        const signed = await storage.signDownloadLinks(
            fileList.map((file) => ({ path: `problem/${pdoc.domainId}/${pdoc.docId}/testdata/${file}`, filename: file })),
            true,
            'judge',
        );
        const links: Record<string, string> = {};
        for (let i = 0; i < fileList.length; i++) {
            links[fileList[i]] = signed[i];
        }
        this.response.body.links = links;
    }
}

export async function processJudgeFileCallback(rid: ObjectId, filename: string, filePath: string) {
    const rdoc = await record.get(rid);
    // `/judge/upload` is a privileged callback, but the judger must not be
    // allowed to turn an arbitrary ordinary/pretest/hack Record into delegated
    // authority from that Record's owner. Only the sentinel written by
    // RecordModel.add(..., { type: 'generate' }) is a generation callback.
    if (!rdoc || String(rdoc.contest) !== String(record.RECORD_GENERATE)) {
        throw new ForbiddenError();
    }
    const udoc = await user.getById(rdoc.domainId, rdoc.uid);
    if (!udoc) throw new ForbiddenError();
    let preflightError: unknown;
    await problem.withAuthorizedDataWriteClaim(
        rdoc.domainId,
        rdoc.pid,
        udoc,
        'generate-testdata-callback',
        async (claim) => {
            try {
                const pdoc = await problem.get(rdoc.domainId, rdoc.pid);
                if (!pdoc) throw new ForbiddenError();
                if (pdoc.reference) throw new ProblemIsReferencedError(localizedErrorText`edit files`);
                const stat = await fs.stat(filePath);
                if ((pdoc.data?.length || 0) + (pdoc.additional_file?.length || 0) >= system.get('limit.problem_files_max')) {
                    throw new FileLimitExceededError('count');
                }
                const size = Math.sum(
                    (pdoc.data || []).map((i) => i.size),
                    (pdoc.additional_file || []).map((i) => i.size),
                    stat.size,
                );
                if (size >= system.get('limit.problem_files_max_size')) {
                    throw new FileLimitExceededError('size');
                }
            } catch (error) {
                // Preflight is read-only. Release the claim cleanly and throw
                // after the critical section; write failures still retain ERROR.
                preflightError = error;
                return;
            }
            await problem.addTestdataWithClaim(claim, sanitize(filename), fs.createReadStream(filePath), udoc._id);
        },
        {
            activeContainerConfirmation: rdoc.dataWriteActiveContainerConfirmation,
            confirmationOperation: 'generate-testdata-request',
        },
    );
    if (preflightError) throw preflightError;
}

export class JudgeFileUpdateHandler extends Handler {
    notUsage = true;

    @post('rid', Types.ObjectId)
    @post('name', Types.Filename)
    async post(domainId: string, rid: ObjectId, filename: string) {
        if (!this.request.files.file) throw new ValidationError('file');
        await processJudgeFileCallback(rid, filename, this.request.files.file.filepath);
        this.response.body = { ok: 1 };
    }
}

export class JudgeConnectionHandler extends ConnectionHandler {
    static readonly DRAIN_TTL_MS = 300_000;
    static readonly DRAIN_MAX_SIZE = 10_000;
    static readonly DRAIN_SWEEP_INTERVAL_MS = 60_000;

    category = '#judge';
    query: any = { type: { $in: ['judge', 'generate'] } };
    concurrency = 1;
    consumer: Consumer = null;
    tasks: Record<string, JudgeResultCallbackContext> = {};
    private disconnected = false;
    // The daemon echoes only the record ID. Drain a failed run before reusing it on this socket,
    // bounded by a TTL matching the wait window and a max size cap so lost daemon tasks cannot leak forever.
    private readonly draining = new Map<string, number>();
    private drainSweepTimer?: ReturnType<typeof setInterval>;

    private stopDrainSweepIfEmpty(): void {
        if (!this.draining.size && this.drainSweepTimer) {
            clearInterval(this.drainSweepTimer);
            this.drainSweepTimer = undefined;
        }
    }

    private pruneDraining(now = Date.now()): void {
        for (const [rid, expiresAt] of this.draining) {
            if (expiresAt <= now) this.draining.delete(rid);
        }
        this.stopDrainSweepIfEmpty();
    }

    private isDraining(rid: string, now = Date.now()): boolean {
        const expiresAt = this.draining.get(rid);
        if (expiresAt === undefined) return false;
        if (expiresAt <= now) {
            this.draining.delete(rid);
            this.stopDrainSweepIfEmpty();
            return false;
        }
        return true;
    }

    private markDraining(rid: string, now = Date.now()): void {
        this.pruneDraining(now);
        // Refresh insertion order so high-water eviction drops the oldest entry first.
        this.draining.delete(rid);
        while (this.draining.size >= JudgeConnectionHandler.DRAIN_MAX_SIZE) {
            const oldest = this.draining.keys().next().value;
            if (oldest === undefined) break;
            this.draining.delete(oldest);
        }
        this.draining.set(rid, now + JudgeConnectionHandler.DRAIN_TTL_MS);
        if (!this.drainSweepTimer && !this.disconnected) {
            this.drainSweepTimer = setInterval(() => this.pruneDraining(), JudgeConnectionHandler.DRAIN_SWEEP_INTERVAL_MS);
            this.drainSweepTimer.unref?.();
        }
    }

    private clearDraining(rid: string): void {
        this.draining.delete(rid);
        this.stopDrainSweepIfEmpty();
    }

    async prepare() {
        logger.info('Judge daemon connected from ', this.request.ip);
        this.sendLanguageConfig();
    }

    @subscribe('system/setting')
    sendLanguageConfig(args?: Record<string, any>) {
        if (args && !Object.hasOwn(args, 'hydrooj.langs')) return;
        this.send({ language: setting.langs });
    }

    async newTask(t: Task) {
        const rid = t.rid.toHexString();
        const context = new JudgeResultCallbackContext(this.ctx, t);
        for (let i = 0; !this.disconnected && (this.tasks[rid] || this.isDraining(rid)); i++) {
            if (i === 300) {
                const previous = this.tasks[rid];
                const sameRun = previous && previous.task.setPractice?.run === t.setPractice?.run;
                logger.error('Judge dispatch timed out domain=%s rid=%s draining=%s awaitingEnd=%s',
                    t.domainId, rid, this.isDraining(rid), previous?.awaitingEnd);
                // Never race a queued end. During postJudge a teacher may already have reset the record.
                if (sameRun && previous.writingEnd) return;
                const drain = sameRun && previous.awaitingEnd;
                if (drain) this.markDraining(rid);
                const reporter = drain ? previous : context;
                await reporter.end({ message: 'Wait for previous judge timeout', status: STATUS.STATUS_SYSTEM_ERROR, score: 0 }, true);
                return;
            }
            await sleep(1000);
        }
        if (this.disconnected) {
            await task.add(t);
            return;
        }
        try {
            this.send({ task: t });
        } catch (error) {
            logger.error('Judge dispatch failed domain=%s rid=%s error=%o', t.domainId, rid, error);
            this.consumer?.destroy();
            await task.add(t);
            throw error;
        }
        this.tasks[rid] = context;
        try {
            context.next({ status: STATUS.STATUS_FETCHED });
            await context;
        } catch (error) {
            if (context.awaitingEnd && !this.disconnected) this.markDraining(rid);
            await context.markWriteFailed();
            throw error;
        } finally {
            delete this.tasks[rid];
        }
    }

    async message(msg) {
        if (!['ping', 'prio', 'config', 'start'].includes(msg.key)) {
            const method = ['status', 'next'].includes(msg.key) ? 'debug' : 'info';
            const keys = method === 'debug' ? ['key'] : ['key', 'subtasks', 'cases'];
            logger[method]('%o', omit(msg, keys));
        }
        if (['next', 'end'].includes(msg.key)) {
            if (this.isDraining(msg.rid)) {
                if (msg.key === 'end') this.clearDraining(msg.rid);
                return;
            }
            const t = this.tasks[msg.rid];
            if (!t) {
                logger.warn('Unknown judge rid reported: %s', msg.rid);
                return;
            }
            if (msg.key === 'next') t.next(msg);
            if (msg.key === 'end') t.end(msg.nop ? undefined : { judger: this.user._id, ...msg });
        } else if (msg.key === 'status') {
            await updateJudge(msg.info);
        } else if (msg.key === 'config') {
            if (Number.isSafeInteger(msg.prio)) {
                this.query.priority = { $gt: msg.prio };
                this.consumer?.setQuery(this.query);
            }
            const clampedConcurrency = clampJudgeConcurrency(msg.concurrency);
            if (clampedConcurrency !== null) {
                this.concurrency = clampedConcurrency;
                this.consumer?.setConcurrency(clampedConcurrency);
            }
            if (msg.lang instanceof Array && msg.lang.every((i) => typeof i === 'string')) {
                this.query.lang = { $in: msg.lang };
                this.consumer?.setQuery(this.query);
            }
            if (msg.type instanceof Array && msg.type.every((i) => typeof i === 'string')) {
                this.query.type = { $in: msg.type };
                this.consumer?.setQuery(this.query);
            }
        } else if (msg.key === 'start') {
            if (this.consumer) throw new BadRequestError(localizedErrorText`Judge daemon already started`);
            this.concurrency = clampJudgeConcurrency(this.concurrency) ?? 1;
            this.consumer = task.consume(this.query, this.newTask.bind(this), false, this.concurrency);
            logger.info('Judge daemon started');
        }
    }

    async cleanup() {
        this.disconnected = true;
        if (this.drainSweepTimer) {
            clearInterval(this.drainSweepTimer);
            this.drainSweepTimer = undefined;
        }
        this.draining.clear();
        this.consumer?.destroy();
        logger.info('Judge daemon disconnected from ', this.request.ip);
        await Promise.all(Object.values(this.tasks).map((cb) => cb.reset()));
    }
}

export async function apply(ctx: Context) {
    ctx.Route('judge_files_download', '/judge/files', JudgeFilesDownloadHandler, builtin.PRIV.PRIV_JUDGE);
    ctx.Route('judge_files_upload', '/judge/upload', JudgeFileUpdateHandler, builtin.PRIV.PRIV_JUDGE);
    ctx.Connection('judge_conn', '/judge/conn', JudgeConnectionHandler, builtin.PRIV.PRIV_JUDGE);
    ctx.on('record/judge', async (rdoc, updated, pdoc, _t) => {
        if (!pdoc || rdoc.status !== STATUS.STATUS_HACK_SUCCESSFUL) return;
        if (rdoc.contest || rdoc.virtualAttemptId) return;
        try {
            const config = yaml.load(pdoc.config as string) as ProblemConfigFile;
            assert(Array.isArray(config.subtasks));
            const file = await storage.get(`submission/${rdoc.files.hack.split('#')[0]}`);
            assert(file);
            const hackSubtask = config.subtasks.at(-1);
            assert(hackSubtask, 'No subtasks available for hack testdata');
            hackSubtask.cases ||= [];
            const input = `hack-${rdoc._id}-${hackSubtask.cases.length + 1}.in`;
            hackSubtask.cases.push({ input, output: '/dev/null' });
            await Promise.all([
                problem.addTestdata(rdoc.domainId, rdoc.pid, input, file),
                problem.addTestdata(rdoc.domainId, rdoc.pid, 'config.yaml', Buffer.from(yaml.dump(config))),
            ]);
            // trigger rejudge (respecting ended-contest & locked-legacy rejudge guards)
            const candidates = (await record
                .getMulti(rdoc.domainId, {
                    pid: rdoc.pid,
                    status: STATUS.STATUS_ACCEPTED,
                    contest: { $nin: [record.RECORD_GENERATE, record.RECORD_PRETEST, record.RECORD_VERIFY] },
                    virtualAttemptId: { $exists: false },
                })
                .project({ _id: 1, contest: 1, setRoundId: 1 })
                .toArray()) as RejudgeRecordCandidate[];
            const { eligible: rdocs, skippedEndedContest, skippedLockedLegacy } = await filterRejudgeRecords(
                rdoc.domainId,
                candidates,
                { skipEndedContests: true },
            );
            if (skippedEndedContest || skippedLockedLegacy) {
                logger.info(
                    'Hack rejudge filtered protected records domain=%s pid=%d rid=%s eligible=%d skippedEndedContest=%d skippedLockedLegacy=%d',
                    rdoc.domainId,
                    rdoc.pid,
                    rdoc._id,
                    rdocs.length,
                    skippedEndedContest,
                    skippedLockedLegacy,
                );
            }
            if (rdocs.length) {
                const priority = await record.submissionPriority(rdoc.uid, -5000 - rdocs.length * 5 - 50);
                await record.judge(
                    rdoc.domainId,
                    rdocs.map((r) => r._id),
                    priority,
                    {},
                    { hackRejudge: input },
                );
            }
        } catch (e) {
            const errMessage = e instanceof Error ? e.message : String(e);
            logger.error('Failed to apply hack domain=%s pid=%d rid=%s error=%o', rdoc.domainId, rdoc.pid, rdoc._id, e);
            await JudgeResultCallbackContext.next(
                rdoc.domainId,
                rdoc._id instanceof ObjectId ? rdoc._id : new ObjectId(rdoc._id),
                { message: { message: 'Unable to apply hack: {0}', params: [errMessage] } },
            );
        }
    });
}

/** @deprecated use JudgeResultCallbackContext.next instead */
export const next = (payload: any) => JudgeResultCallbackContext.next(payload.domainId, payload.rid, payload);
/** @deprecated use JudgeResultCallbackContext.end instead */
export const end = (payload: any) => JudgeResultCallbackContext.end(payload.domainId, payload.rid, payload);
/** @deprecated use JudgeResultCallbackContext.next instead */
apply.next = next;
/** @deprecated use JudgeResultCallbackContext.end instead */
apply.end = end;
